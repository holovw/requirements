import { decide, loadDecisions } from "./decisions.ts";
import { nodeTrace, validateConsolidation } from "./consolidation.ts";
import { lookup, readSummaries } from "./git.ts";
import type { Project } from "../config.ts";
import { mappingId, traceTicket, validateMapping } from "./mapping.ts";
import { validateAssessments } from "../ado/assessment.ts";
import { validateAnalysis } from "../product/model.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Profile } from "../config.ts";
import { batchBytes, batchLimit, newBatch, schemaFor, type Task, type Result, type RecordState } from "./contracts.ts";
import { loadQueue } from "./queue.ts";

export const commands = ["plan", "status", "next", "resume", "submit", "review", "retry", "batch", "extend", "mapping-pages", "trace", "git-lookup", "git-attach", "node-trace", "decide", "decisions"] as const;
export type Command = typeof commands[number];

function review(results: Map<string, Result>) {
  const questions = [...results.values()].flatMap(result =>
    result.questions.map(q => ({ ...q, taskId: result.taskId })));
  const groups = Map.groupBy(questions, q => JSON.stringify([q.page, q.rule, q.impact]));
  return [...groups.values()].map(group => {
    const { page, rule, impact } = group[0]!;
    return { page, rule, impact, questions: group.map(({ page, rule, impact, ...details }) => details) };
  });
}

function validateDraft(file: string, id: string, version: string, refs: string[], operation: Task["operation"]): Result {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("Missing or invalid result.json");
  }
  const parsed = schemaFor(operation).safeParse(raw);
  if (!parsed.success) {
    throw new Error("Invalid fields: " + parsed.error.issues.map(i => i.path.join(".") || "root").join(", "));
  }
  const result = parsed.data;
  if (result.taskId !== id) throw new Error("Wrong taskId");
  if (result.inputVersion !== version) throw new Error("Stale inputVersion");
  if (result.references.length !== refs.length || !refs.every(ref => result.references.includes(ref))) {
    throw new Error("Expected each input reference exactly once: " + refs.join(", "));
  }
  return result;
}

export function claimTask(queue: ReturnType<typeof loadQueue>, ready: RecordState, nextBytes: number) {
  const packet = queue.packet(ready);
  if (packet.operation === "assess-ado" || packet.operation === "observe-page" || packet.operation === "map-requirements" || packet.operation === "consolidate") {
    queue.state.batch.operation = packet.operation;
  }
  ready.status = "running";
  queue.state.batch.started.push(ready.id);
  queue.state.batch.bytes += nextBytes;
  queue.save();
  return packet;
}

export function execute(root: string, profile: Profile, command: Command, id?: string, key?: string, project?: Project) {
  const queue = loadQueue(root, profile, command === "plan");
  const { state, records, results } = queue;
  const running = state.records.filter(r => r.status === "running");
  const active = command === "submit" || command === "extend" ? running.find(r => r.id === id) : running[0];
  const ready = state.records.find(r => r.status === "ready");
  const nextBytes = ready && !active ? queue.estimatedBytes(ready) : 0;
  const nextOperation = ready ? queue.operation(ready) : undefined;
  function boundary() {
    if (!ready || active || !state.batch.started.length) return;
    if (state.batch.operation && state.batch.operation !== nextOperation) return "change-session";
    if (state.batch.started.length >= batchLimit) return "task-limit";
    if (state.batch.bytes + nextBytes > batchBytes) return "byte-limit";
  }
  const batch = () => ({ ...state.batch, limit: batchLimit, byteLimit: batchBytes });
  function status() {
    const action = active ? "resume" : ready ? (boundary() ? "batch" : "next")
      : state.records.some(r => r.status === "failed") ? "retry"
      : state.records.some(r => r.status === "blocked") ? "restore-input" : "done";
    return {
      profile, action, nextBytes, nextOperation, batchReason: boundary(), batch: batch(), total: records.size, completed: results.size,
      missingCount: queue.missing.length,
      openQuestions: queue.missing.length + [...results.values()].reduce((n, r) => n + r.questions.length, 0),
      tasks: state.records.map(({ id, status, attempts, error, published }) =>
        ({ id, status, attempts, error, outdated: Boolean(published && status !== "completed") })),
    };
  }

  switch (command) {
    case "plan":
      queue.save();
      return status();
    case "status":
      return status();
    case "git-lookup":
    case "git-attach": {
      if (profile !== "local" || project?.profile !== profile || !active || id !== active.id || !active.inputVersion || queue.packets.get(active.id)?.hints.length) {
        throw new Error("Expected an active local mapping without Git hints");
      }
      const input = queue.packets.get(id);
      if (!input) throw new Error("Git is available only for mapping");
      const packet = queue.packet(active);
      const draft = validateDraft(join(root, packet.output), id, active.inputVersion, packet.inputs.map(i => i.ref), packet.operation);
      validateMapping(input, draft);
      const claimIds = draft.mappings!.filter(m => m.status === "ambiguous").map(m => m.claimId);
      if (!claimIds.length) throw new Error("Git requires an ambiguous mapping");
      const ids = input.tickets.filter(t => t.type === "User Story" || t.type === "Task")
        .filter(t => t.target).map(t => t.id);
      const candidates = lookup(root, project, ids);
      if (command === "git-lookup") return { candidates };
      const hints = readSummaries(root, candidates, claimIds);
      if (!hints.length) throw new Error("No matching diff summaries");
      return queue.attach(active, hints);
    }
    case "mapping-pages":
      if (!active || !queue.packets.has(active.id)) throw new Error("Expected an active mapping task");
      return { pages: queue.pages.map(({ id, title, route }) => ({ id, title, route })) };
    case "decide":
      return { decision: decide(root, profile, id ?? "", queue.consolidation, results, queue.history) };
    case "decisions":
      return { profile, history: loadDecisions(root, profile, new Map()) };
    case "node-trace":
      for (const [taskId, input] of queue.consolidation) {
        if (id && input.nodes.some(n => n.id === id)) {
          const result = results.get(taskId);
          return { profile, consolidationTask: taskId, snapshotId: queue.snapshot?.split("/").at(-1),
            revision: queue.revisions.get(input.id), inputVersion: result?.inputVersion, ...nodeTrace(input, id, result) };
        }
      }
      throw new Error("Unknown consolidation node");
    case "trace": {
      if (!id || !/^[1-9]\d*$/.test(id)) throw new Error("Expected numeric ticket ID");
      const absent = queue.missing.find(item => item.id === id);
      if (absent) return { profile, ticketId: id, snapshotId: absent.lastSeen, status: absent.status, ...queue.retained(id) };
      for (const result of results.values()) {
        const assessment = result.assessments?.find(a => a.ticketId === id);
        if (!assessment) continue;
        const key = mappingId(result.taskId);
        return { profile, snapshotId: queue.snapshot?.split("/").at(-1),
          ...traceTicket(result, id, queue.packets.get(key), results.get(key)),
          rules: [...queue.consolidation.keys()].flatMap(taskId =>
            (results.get(taskId)?.rules ?? []).filter(rule => assessment.claims.some(c => rule.claimIds.includes(c.id)))
              .map(rule => ({ taskId, ...rule }))) };
      }
      throw new Error("No current assessment for ticket " + id);
    }
    case "review":
      return { profile, groups: [...review(results), ...queue.missing.map(item => ({
        page: item.id, rule: item.status, impact: "high",
        questions: [{ ticketId: item.id, snapshotId: item.lastSeen, question: "Ticket missing from export. Confirm its scope before retiring any rules." }],
      }))] };
    case "batch":
      if (!boundary()) throw new Error("New batch requires a batch boundary, no active task and ready work");
      state.batch = newBatch(state.batch.number + 1);
      queue.save();
      return status();
    case "next":
    case "resume": {
      if (active) return queue.packet(active);
      if (command === "resume" || !ready || boundary()) return status();
      return claimTask(queue, ready, nextBytes);
    }
    case "extend": {
      if (!active || id !== active.id || !key) throw new Error("Expected active task ID and source key");
      return queue.extend(active, key);
    }
    case "retry": {
      const record = records.get(id ?? "");
      if (!record || record.status !== "failed") throw new Error("Only failed tasks can be retried");
      record.attempts = 0;
      delete record.error;
      record.status = "ready";
      queue.save();
      return status();
    }
    case "submit": {
      if (!id || !records.has(id)) throw new Error("Unknown task ID");
      if (results.has(id)) return { id, status: "already-completed", batch: batch() };
      if (!active || id !== active.id || !active.inputVersion) {
        throw new Error("Task is not active or inputs changed. Check status before next.");
      }
      const packet = queue.packet(active);
      let restoredQuotes = 0;
      let result: Result;
      try {
        result = validateDraft(join(root, packet.output), id, active.inputVersion, [...packet.inputs, ...packet.extra].map(i => i.ref), packet.operation);
        if (result.assessments) {
          const data = JSON.parse(readFileSync(join(root, packet.inputs[0]!.path), "utf8"));
          restoredQuotes = validateAssessments(data, result.assessments, "draft");
        }
        queue.stabilize(result);
        if (result.rules) validateConsolidation(queue.consolidation.get(id)!, result);
        if (result.mappings) validateMapping(queue.packets.get(id)!, result);
        if (result.analysis) {
          const data = JSON.parse(readFileSync(join(root, packet.inputs[0]!.path), "utf8"));
          validateAnalysis(data, result.analysis,
            Object.fromEntries(packet.extra.map(e => [e.path, e.lines!])));
        }
      } catch (error) {
        active.attempts++;
        active.error = error instanceof Error ? error.message : "Invalid draft";
        if (active.attempts >= 2) {
          active.status = "failed";
          state.batch.failed.push(id);
        }
        queue.save();
        throw new Error(`${id} (${active.status}): ${active.error}`);
      }
      queue.publish(active, result);
      return { id, status: active.status, openQuestions: result.questions.length, ...(restoredQuotes && { restoredQuotes }), batch: batch() };
    }
  }
}
