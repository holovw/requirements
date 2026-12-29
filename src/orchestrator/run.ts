import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { activeImport, exportInputs, importAdo, ImportStopped, inputFiles } from "../ado/snapshot.ts";
import { profileSchema, type Project } from "../config.ts";
import { documentation } from "../docs/publish.ts";
import { writeJson } from "../files.ts";
import { currentProduct, discover } from "../product/discover.ts";
import { hash } from "../product/model.ts";
import { batchBytes, batchLimit, newBatch } from "./contracts.ts";
import { bundlePacket, selectBundle } from "./bundle.ts";
import { claimTask } from "./controller.ts";
import { loadQueue } from "./queue.ts";

const operations = ["assess-ado", "observe-page", "map-requirements", "consolidate"] as const;
const revision = z.string().regex(/^[0-9a-f]{64}$/);
const runSchema = z.strictObject({
  format: z.literal(1), profile: profileSchema, inputs: z.array(z.string().min(1)),
  stage: z.enum(["preflight", "confirmation-required", ...operations, "discover", "ready-to-build",
    "audit", "completed", "completed-with-gaps"]),
  snapshotId: revision.optional(), product: z.string().optional(), repositories: revision.optional(),
  confirmationId: revision.optional(), bundleSize: z.literal([1, 3, 5]).optional(),
});
type Run = z.infer<typeof runSchema>;
type Options = { bundleSize?: 1 | 3 | 5; inputs?: string[]; freshSession?: boolean; confirmation?: string };
const sessionTasks = 3 * batchLimit;

function selectInputs(root: string, config: Project, paths: string[]) {
  if (config.profile === "pilot") {
    if (paths.length) throw new Error("pilot reads only pilot/ado.csv");
    return [];
  }
  if (paths.length) {
    inputFiles(root, config.profile, paths);
    return paths.map(path => relative(root, resolve(root, path)).split(sep).join("/"));
  }
  const base = join(root, "input/ado");
  if (!lstatSync(base, { throwIfNoEntry: false })?.isDirectory()) return [];
  const entries = readdirSync(base, { withFileTypes: true });
  const candidates = entries.filter(d => d.isDirectory() && readdirSync(join(base, d.name))
    .some(name => /\.csv$/i.test(name))).map(d => "input/ado/" + d.name);
  if (entries.some(d => d.isFile() && /\.csv$/i.test(d.name))) candidates.push("input/ado");
  return candidates.length === 1 ? candidates : [];
}

export async function advanceRun(root: string, config: Project, command: "start" | "continue", options: Options = {}) {
  const { profile } = config;
  const path = join(root, "state", profile, "run.json");
  if (profile === "local" && existsSync(join(root, "config/tasks.local.json"))) {
    return { profile, action: "manual-manifest" } as const;
  }
  if (command === "continue" && !existsSync(path)) return { profile, action: "start-required" } as const;
  const run: Run = command === "start"
    ? { format: 1, profile, bundleSize: options.bundleSize ?? 1, inputs: selectInputs(root, config, options.inputs ?? []), stage: "preflight" }
    : runSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  if (run.profile !== profile) throw new Error("Run belongs to a different profile");
  if (profile === "local" && !run.inputs.length) return { profile, action: "input-required" } as const;
  if (command === "continue" && options.inputs?.length) throw new Error("Use start to select new inputs");
  const save = (stage: Run["stage"]) => {
    run.stage = stage;
    writeJson(path, run);
  };
  if (options.confirmation !== undefined && options.confirmation !== run.confirmationId) {
    throw new Error("Unexpected confirmation. Review the current candidate first.");
  }
  const currentImport = activeImport(root, profile);
  if (run.snapshotId && currentImport?.snapshotId !== run.snapshotId) {
    return { profile, action: "snapshot-changed" } as const;
  }
  const unchanged = run.snapshotId && exportInputs(root, config, run.inputs).snapshotId === run.snapshotId;
  let preflight;
  if (!unchanged || run.stage === "confirmation-required" || run.stage === "preflight" || options.confirmation) {
    save("preflight");
    try {
      const result = importAdo(root, config, run.inputs, options.confirmation);
      run.snapshotId = result.snapshotId;
      delete run.confirmationId;
      delete run.product;
      preflight = { status: result.preflight, confirmed: result.confirmed, tickets: result.assignedTickets,
        groups: result.analysisTasks, issueCounts: result.issueCounts, unknownColumns: result.unknownColumns,
        evidenceColumns: result.evidenceColumns, missingCount: result.missingCount };
      save("assess-ado");
    } catch (error) {
      if (!(error instanceof ImportStopped)) throw error;
      if (error.report.confirmationId) {
        if (error.report.activeSnapshotId) run.snapshotId = error.report.activeSnapshotId;
        run.confirmationId = error.report.confirmationId;
        save("confirmation-required");
      }
      return { profile, action: error.report.status, preflight: error.report } as const;
    }
  }

  let queue = loadQueue(root, profile, true);
  const unfinished = (operation: typeof operations[number]) => queue.state.records.filter(r =>
    queue.operation(r) === operation && r.status !== "completed");
  const repositories = hash(JSON.stringify(profile === "pilot" ? profile : config.repositories));
  if (!unfinished("assess-ado").length) {
    // Discovery is deterministic. Do not expose paths, candidates or code in an ADO response.
    const refresh = !run.product || run.product !== currentProduct(root, profile) || run.repositories !== repositories
      || run.stage === "discover" || options.freshSession || queue.results.size === queue.records.size;
    if (refresh) {
      save("discover");
      if (profile === "local" && !config.repositories.frontend) {
        return { profile, action: "configuration-required", field: "repositories.frontend" } as const;
      }
      if (profile === "pilot" && !existsSync(join(root, "pilot/observations.json"))) {
        return { profile, action: "observations-required" } as const;
      }
      if (profile === "local" && queue.state.batch.operation === "assess-ado" && !options.freshSession) {
        queue.save();
        return { profile, action: "new-session", stage: "observe-page", reason: "change-session" } as const;
      }
      const product = await discover(root, config);
      run.product = product.path;
      run.repositories = repositories;
      queue = loadQueue(root, profile, true);
    }
  }
  const { state, results, records } = queue;
  const stage = operations.find(op => unfinished(op).length);
  const progress = { completed: results.size, total: records.size, remaining: records.size - results.size };
  if (!stage) {
    if (!run.product || !queue.pages.length || progress.remaining) throw new Error("Incomplete automatic plan");
    if (options.freshSession && state.batch.started.length) state.batch = newBatch(state.batch.number + 1);
    queue.save();
    save("ready-to-build");
    const build = documentation(root, config, "build", true);
    save("audit");
    const audit = documentation(root, config, "audit", true);
    const gaps = audit.openQuestions || audit.missing || audit.coverage.partial || audit.coverage.unmapped ||
      [...results.values()].some(r => r.analysis?.omitted.some(o => o.status === "unresolved"));
    const outcome = gaps ? "completed-with-gaps" : "completed";
    save(outcome);
    return { profile, action: outcome, readyToBuild: true, reused: "reused" in build && build.reused, audit, progress, preflight } as const;
  }

  save(stage);
  const pending = unfinished(stage);
  const active = state.records.filter(r => r.status === "running");
  const running = active[0];
  const task = pending.find(r => r.status === "running") ?? pending.find(r => r.status === "ready");
  if (!task) {
    queue.save();
    const failed = pending.filter(r => r.status === "failed");
    return { profile, stage, action: failed.length ? "retry" : "restore-input", progress,
      errors: (failed.length ? failed : pending).slice(0, 5).map(r => ({ id: r.id, error: r.error })) } as const;
  }
  const bytes = queue.estimatedBytes(task);
  const batch = state.batch;
  const used = { tasks: (batch.carried?.tasks ?? 0) + batch.started.length,
    bytes: (batch.carried?.bytes ?? 0) + batch.bytes };
  const change = batch.operation !== undefined && batch.operation !== stage;
  const limit = task !== running && used.tasks > 0 && (used.tasks >= sessionTasks || used.bytes + bytes > batchBytes);
  if ((change || limit) && !options.freshSession) {
    queue.save();
    return { profile, stage, action: "new-session", reason: change ? "change-session" : "session-limit",
      progress, used, preflight } as const;
  }
  if (running && running !== task) running.status = "ready"; // Preserve the draft for the later stage.
  if (options.freshSession && batch.started.length) {
    state.batch = newBatch(batch.number + 1);
    if (running === task) {
      state.batch.operation = stage;
      state.batch.started = active.map(r => r.id);
      if (active.length > 1) state.batch.bundle = [...state.batch.started];
      state.batch.bytes = active.reduce((sum, r) => sum + queue.estimatedBytes(r), 0);
    }
  } else if (task !== running && batch.started.length >= batchLimit) {
    state.batch = { ...newBatch(batch.number + 1), carried: used };
  }
  const size = run.bundleSize ?? 1;
  if (stage === "assess-ado" && size > 1) {
    const members = task === running ? active : selectBundle(queue, pending, size, sessionTasks);
    if (members.length > 1 && members.length <= size && members.every(r => !r.extra.length && !r.attempts)) {
      const bundle = bundlePacket(root, queue, members);
      const current = state.batch;
      const charge = Math.max(bundle.bytes, bundle.separateBytes);
      if (task === running || (current.carried?.bytes ?? 0) + current.bytes + charge <= batchBytes) {
        if (task !== running) {
          current.operation = stage;
          current.bundle = members.map(r => r.id);
          current.started.push(...current.bundle);
          current.bytes += charge;
          for (const member of members) member.status = "running";
        } else if (options.freshSession) current.bytes = charge;
        queue.save();
        return { profile, stage, action: task === running ? "resume-bundle" : "bundle",
          progress, batch: current.number, bundle, preflight } as const;
      }
    }
  }
  const packet = task === running ? queue.packet(task) : claimTask(queue, task, bytes);
  if (task === running) queue.save();
  return { profile, stage, action: task === running ? "resume" : "analyze", progress,
    batch: state.batch.number, packet, preflight: stage === "assess-ado" ? preflight : undefined } as const;
}
