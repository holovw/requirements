import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { projectSchema, type Project } from "../config.ts";
import { hash } from "../product/model.ts";
import { orderedTasks, schemaFor, stateSchema } from "../orchestrator/contracts.ts";
import { readPublication } from "../orchestrator/continuity.ts";
import { adoVersion, taskFingerprint } from "../orchestrator/queue.ts";
import { extraTicket, normalizeContext, semanticHash, visibleContext } from "./context.ts";
import { compactJson } from "../files.ts";
import { counts } from "./csv.ts";
import { activeImport, analyzeExport, compareImport, exportInputs } from "./snapshot.ts";
import { compactTicket, ticketContext } from "./tickets.ts";

function inputs(root: string, config: Project, args: string[]) {
  if (config.profile === "pilot" || args.length) return { config, ...exportInputs(root, config, args) };
  const active = activeImport(root, config.profile);
  if (!active) throw new Error("Specify a CSV or directory inside input/ado/ when no snapshot is active");
  const dir = join(root, "data/local/ado/snapshots", active.snapshotId);
  const { capturedAt, snapshotId, ...manifest } = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  if (snapshotId !== active.snapshotId || hash(JSON.stringify(manifest)) !== snapshotId) {
    throw new Error("Snapshot manifest integrity check failed");
  }
  const { csvDelimiter, releaseField, targetRelease } = manifest;
  const legacy = manifest.format === 3;
  const settings = projectSchema.parse({ ...config, csvDelimiter, releaseField, targetRelease,
    adoFields: legacy ? undefined : { additionalEvidence: manifest.additionalEvidence } });
  const paths = z.array(z.object({ file: z.string() })).nonempty().parse(manifest.sources);
  const source = exportInputs(join(dir, "raw"), settings, paths.map(s => s.file), legacy);
  if (source.snapshotId !== active.snapshotId) throw new Error("Snapshot source integrity check failed");
  return { config: settings, ...source };
}

// Only the last confirmed presence is available for historical absences.
function missingTypes(root: string, profile: Project["profile"], missing: ReturnType<typeof compareImport>["missing"]) {
  const types: string[] = [];
  for (const [snapshot, items] of Map.groupBy(missing, item => item.lastSeen)) {
    const path = join(root, "data", profile, "ado/snapshots", snapshot, "audit.json");
    const audit = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
    const byId = new Map<string, string>();
    if (audit?.snapshotId === snapshot) {
      for (const ticket of audit.tickets) if (ticket.status === "included") byId.set(ticket.id, ticket.type);
    }
    for (const item of items) types.push(byId.get(item.id) ?? "unknown");
  }
  return counts(types);
}


export function diagnoseAdo(root: string, project: Project, args: string[]) {
  const { config, files, snapshotId, identity } = inputs(root, project, args);
  const { profile } = config;
  const { summary, tickets, tasks, groups, issues, columns, fields } = analyzeExport(files, config, snapshotId, identity.format === 3);
  const { prior, previous, missing, inherited } = compareImport(root, profile, [...tickets.keys()]);
  const returned = (prior?.missing.length ?? 0) - inherited;
  const common = [...tickets.keys()].filter(id => previous.has(id)).length;
  const manual = profile === "local" && existsSync(join(root, "config/tasks.local.json"));
  const queue = join(root, "state", profile, "queue.json");
  const state = !manual && existsSync(queue) ? stateSchema.parse(JSON.parse(readFileSync(queue, "utf8"))) : undefined;
  if (state && state.profile !== profile) throw new Error("Queue belongs to a different profile");
  const records = new Map(state?.records.map(r => [r.id, r]));
  const fingerprint = taskFingerprint(root, profile);
  const byId = Map.groupBy(issues, issue => issue.ticketId);
  const targets = new Set<string>();
  let bytes = 0, snapshotBytes = 0, maxBytes = 0, appearances = 0, repeatedTicketBytes = 0;
  let withoutTargetFragments = 0, withoutAnyFragments = 0;
  let reusable = 0, changed = 0, damaged = 0, pending = 0, newTasks = 0;
  for (const task of orderedTasks(tasks)) {
    const id = task.id.split("-").at(-1)!;
    const group = groups.get(id)!;
    const raw = ticketContext(tickets.get(id)!, group, tickets, byId);
    snapshotBytes += Buffer.byteLength(JSON.stringify(raw, null, 2)) + 1;
    const context = normalizeContext(raw, id);
    const visible = visibleContext(context);
    for (const key of context.targetIds) {
      if (targets.has(key)) throw new Error("Duplicate ADO target");
      targets.add(key);
    }
    if (group.every(t => !t.fragments.length)) withoutTargetFragments++;
    if (context.tickets.every(t => !t.fragments.length)) withoutAnyFragments++;
    appearances += context.tickets.length;
    const targetIds = new Set(context.targetIds);
    for (const item of visible.tickets) {
      if (!targetIds.has(item.id)) repeatedTicketBytes += Buffer.byteLength(JSON.stringify(item));
    }
    const data = compactJson(visible);
    const length = Buffer.byteLength(data);
    bytes += length;
    maxBytes = Math.max(maxBytes, length);
    if (manual) continue;
    const record = records.get(task.id);
    const extra = (record?.extra ?? []).flatMap(key => {
      const t = tickets.get(key);
      return t?.status === "included" ? [{ ref: "ticket:" + key, revision: extraTicket(compactTicket(t, byId)).revision }] : [];
    });
    const version = adoVersion(root, profile, state, record, fingerprint, task, semanticHash(context), extra);
    const published = record?.inputVersion === version && record.status === "completed" ? record.published
      : state?.adoResults?.[version];
    if (!published) {
      if (!record) newTasks++;
      else if (record.inputVersion !== version) changed++;
      else pending++;
      continue;
    }
    const result = readPublication(root, profile, { taskId: task.id, digest: published });
    if (result?.inputVersion === version && schemaFor(task.operation).safeParse(result).success) reusable++;
    else damaged++;
  }
  if (targets.size !== (summary.byStatus.included ?? 0)) throw new Error("Incomplete ADO target coverage");
  return {
    profile, snapshotId, fileCount: files.length, rows: summary.rows, uniqueTickets: tickets.size,
    byType: counts([...tickets.values()].map(t => t.status === "included" ? t.type : t.status)),
    byStatus: summary.byStatus, byScope: summary.byScope, issueCounts: summary.issueCounts, columns, ...fields,
    comparison: {
      activeSnapshotId: prior?.snapshotId ?? null, previousTickets: previous.size, common,
      added: tickets.size - common - returned, returned,
      missingCount: missing.length, newlyMissing: missing.length - inherited, inherited,
      missingByType: missingTypes(root, profile, missing), missingByLastSeen: counts(missing.map(item => item.lastSeen)),
    },
    groups: { total: groups.size, targets: targets.size, bySize: counts([...groups.values()].map(g => String(g.length))),
      withoutTargetFragments, withoutAnyFragments },
    context: { bytes, snapshotBytes, savedBytes: snapshotBytes - bytes, maxBytes, appearances, repeatedTickets: appearances - targets.size, repeatedTicketBytes },
    workload: manual ? { mode: "manual" } : { mode: "automatic", reusable, changed, damaged, pending, newTasks,
      remaining: tasks.length - reusable },
  };
}
