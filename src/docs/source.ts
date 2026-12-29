import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Project } from "../config.ts";
import { additionalEvidence } from "../ado/fields.ts";
import { analyzeExport } from "../ado/snapshot.ts";
import { validateAssessments } from "../ado/assessment.ts";
import { currentProduct, observationTasks, readProduct } from "../product/discover.ts";
import { hash, pageSchema, routeKey, type Handler, type Page } from "../product/model.ts";
import { loadQueue } from "../orchestrator/queue.ts";
import { validateMapping } from "../orchestrator/mapping.ts";
import { validateConsolidation } from "../orchestrator/consolidation.ts";

function json(dir: string, name: string) {
  return JSON.parse(readFileSync(join(dir, name), "utf8"));
}

function productSnapshot(root: string, config: Project) {
  const { profile } = config;
  const path = currentProduct(root, profile);
  if (!path) throw new Error("Run discover " + profile + " first");
  const { revision, profile: owner, stage, warnings, ...indexes } = readProduct(root, profile);
  const pages: Page[] = [];
  const catalog = Object.entries(json(join(root, path), "catalog.json"));
  const handlers = new Map<string, Handler[]>(indexes.api.map((a: {key: string; handlerCandidates: Handler[]}) =>
    [a.key, a.handlerCandidates]));
  for (const node of indexes.nodes) {
    if (node.kind === "element") continue;
    const { handlerCandidates, ...page } = readProduct(root, profile, node.id);
    const parsed = pageSchema.parse(page);
    // The snapshot hash covers the global API index. Also verify the derived
    // per-page list, whose order across different route keys is immaterial.
    const keys = new Set(parsed.observations.flatMap(o => o.endpoint ? [routeKey(o.endpoint)] : []));
    const expected = [...keys].flatMap(key => handlers.get(key) ?? []);
    const byRoute = (list: Handler[]) => Map.groupBy(list, h => routeKey(h.endpoint));
    if (!Array.isArray(handlerCandidates) || !isDeepStrictEqual(byRoute(handlerCandidates), byRoute(expected))) {
      throw new Error("Invalid handler candidates for " + node.id);
    }
    if (page.page.id !== node.id) throw new Error("Invalid product page identity");
    pages.push(page);
  }
  if (owner !== profile || stage !== (profile === "pilot" ? "fixture" : "candidates") ||
      !isDeepStrictEqual(json(join(root, path), "tasks.json"), observationTasks(pages)) || !path.endsWith("/" + revision) ||
      hash(JSON.stringify({ profile, pages, indexes, warnings, catalog })) !== revision) {
    throw new Error("Product snapshot integrity check failed");
  }
  return { revision: String(revision), pages, warnings: warnings as string[] };
}

export function sources(root: string, config: Project) {
  const { profile } = config;
  const queue = loadQueue(root, profile, false);
  if (!queue.snapshot) throw new Error("Run import " + profile + " first");
  for (const r of queue.records.values()) {
    if (r.status === "blocked" || r.published && r.status !== "completed") {
      throw new Error("Unavailable or outdated result: " + r.id + ". Check status before publication.");
    }
  }
  const dir = join(root, queue.snapshot);
  const { capturedAt, snapshotId, ...identity } = json(dir, "manifest.json");
  const legacy = identity.format === 3;
  const evidence = additionalEvidence(config);
  if ((legacy ? evidence.length !== 1 : identity.format !== 4 || !isDeepStrictEqual(identity.additionalEvidence, evidence)) ||
      !queue.snapshot.endsWith("/" + snapshotId) || hash(JSON.stringify(identity)) !== snapshotId ||
      identity.profile !== profile || identity.targetRelease !== (config.targetRelease ?? null) ||
      identity.releaseField !== (config.releaseField ?? null) || identity.csvDelimiter !== config.csvDelimiter) {
    throw new Error("ADO configuration or manifest changed. Repeat import.");
  }
  const files = identity.sources.map(({ file, sha256 }: {file: string; sha256: string}) => {
    if (posix.isAbsolute(file) || posix.normalize(file) !== file || file.startsWith("../")) throw new Error("Invalid source path");
    const bytes = readFileSync(join(dir, "raw", file));
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error("Damaged CSV snapshot");
    return { file, bytes };
  });
  const { audit, tasks, tickets, issues, columns } = analyzeExport(files, config, snapshotId, legacy);
  if (legacy && columns.some(c => c.field === "Assumptions" && c.filled)) {
    throw new Error("Repeat import to include Assumptions in ADO evidence.");
  }
  if (!isDeepStrictEqual(json(dir, "audit.json"), audit) || !isDeepStrictEqual(json(dir, "tasks.json"), tasks)) {
    throw new Error("Inconsistent ADO audit or task list");
  }
  for (const t of tickets.values()) {
    if (!isDeepStrictEqual(json(dir, "tickets/" + t.id + ".json"), { snapshotId, ...t })) {
      throw new Error("Damaged source for ticket " + t.id);
    }
  }
  const assessed = new Set<string>();
  const owners = Map.groupBy(audit.tickets, t => t.taskId);
  for (const result of queue.results.values()) {
    if (result.assessments) {
      const targetIds = owners.get(result.taskId)?.map(t => t.id);
      if (!targetIds) throw new Error("Invalid assessment owner " + result.taskId);
      for (const id of targetIds) assessed.add(id);
      validateAssessments({ targetIds, tickets: targetIds.map(id => tickets.get(id)) }, result.assessments);
    }
    if (result.mappings) validateMapping(queue.packets.get(result.taskId)!, result);
    if (result.rules) validateConsolidation(queue.consolidation.get(result.taskId)!, result);
  }
  const product = productSnapshot(root, config);
  const pending = product.pages.filter(p => !queue.pages.some(s => s.id === p.page.id)).map(p => p.page.id);
  return { queue, tickets, assessed, snapshotId: String(snapshotId), product, pending, issues };
}
export type Sources = ReturnType<typeof sources>;
