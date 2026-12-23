import { preserveIds, readPublication, remember, retainedTrace, type Continuity } from "./continuity.ts";
import { bundles, type Bundle } from "./consolidation.ts";
import { loadDecisions, type Decision } from "./decisions.ts";
import type { Page } from "../product/model.ts";
import { loadHints, saveHints, type Hint } from "./git.ts";
import { mappingId, mappingInput, structuralPage, type MappingInput, type Structure } from "./mapping.ts";
import { buildIndexes, functionalPage } from "../product/model.ts";
import { contextResolver, type Extra } from "./context.ts";
import { currentProduct, readProduct } from "../product/discover.ts";
import { writeJson } from "../files.ts";
import { activeImport, currentSnapshot } from "../ado/snapshot.ts";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Profile } from "../config.ts";
import {
  instructions, newBatch, orderedTasks, formatFor, schemaFor, skillFiles, stateSchema,
  type RecordState, type Result, type State, type Task,
} from "./contracts.ts";

const damagedPublication = "Published file missing or modified";

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function read(path: string): string {
  if (!existsSync(path)) throw new Error(`Missing file: ${path}`);
  return readFileSync(path, "utf8");
}

// Read the current product projection without opening any ADO snapshots or ticket results.
export function productView(root: string, profile: Profile, pageId?: string) {
  const product = readProduct(root, profile, pageId);
  if (profile === "pilot") return product;
  const { results } = prepareQueue(root, profile, true, { pageId });
  const analyses = [...results.values()].flatMap(result => result.analysis ? [result.analysis] : []);
  if (pageId) return { ...product, analysis: analyses.find(a => a.pageId === pageId) ?? null };
  const pages = analyses.map(a => functionalPage(readProduct(root, profile, a.pageId), a));
  const terms = analyses.flatMap(a => a.terms.map(term => ({ ...term, pageId: a.pageId, status: "candidate" })));
  const pending = product.nodes.filter((n: {kind: string; id: string}) =>
    n.kind !== "element" && !pages.some(p => p.page.id === n.id)).map((n: {id: string}) => n.id);
  const unresolved = analyses.flatMap(a => a.omitted.filter(o => o.status === "unresolved")
    .map(item => ({ pageId: a.pageId, ...item })));
  return { profile, stage: "code-observed", pending, unresolved, terms, ...buildIndexes(pages, []) };
}

export function loadQueue(root: string, profile: Profile, planning: boolean) {
  return prepareQueue(root, profile, planning);
}

function prepareQueue(root: string, profile: Profile, planning: boolean, view?: { pageId: string | undefined }) {
  const snapshot = view ? undefined : currentSnapshot(root, profile);
  const local = "config/tasks.local.json";
  const product = currentProduct(root, profile);
  const context = contextResolver(root, product, snapshot);
  const extensions = new Map<string, Extra[]>();
  const manifests = profile === "pilot" ? [snapshot ? snapshot + "/tasks.json" : "pilot/tasks.json"]
    : existsSync(join(root, local)) || (!snapshot && !product) ? [local]
    : [product, snapshot].flatMap(dir => dir ? [dir + "/tasks.json"] : []);
  const definitions = manifests.flatMap(path => {
    const list: unknown = JSON.parse(read(join(root, path)));
    if (!Array.isArray(list)) throw new Error("Expected a task list");
    return list;
  });
  const tasks = orderedTasks(definitions);
  const file = join(root, "state", profile, "queue.json");
  if (!planning && !existsSync(file)) throw new Error(`Run plan ${profile} first`);
  const state: State = existsSync(file)
    ? stateSchema.parse(JSON.parse(read(file)))
    : { format: 1, profile, records: [], batch: newBatch(1) };
  if (state.profile !== profile) throw new Error("Queue belongs to a different profile");
  const missing = snapshot ? activeImport(root, profile)!.missing : [];
  const index: Continuity = state.continuity ?? { tickets: {}, latest: {}, aliases: {} };
  const cache = new Map<string, Result>();
  function load(ref: { taskId: string; digest: string }) {
    if (!cache.has(ref.digest)) {
      const result = readPublication(root, profile, ref);
      if (result) cache.set(ref.digest, result);
    }
    const value = cache.get(ref.digest);
    return value?.taskId === ref.taskId ? value : undefined;
  }
  if (!view && !state.continuity) {
    // Upgrade existing queue files before dropping tasks from an earlier export.
    for (const r of state.records) {
      if (!r.published) continue;
      const value = load({ taskId: r.id, digest: r.published });
      if (value) remember(index, value, r.published);
    }
    state.continuity = index;
  }
  const prior = new Map(state.records.map(record => [record.id, record]));
  const records = new Map<string, RecordState>();
  const results = new Map<string, Result>();
  const byId = new Map(tasks.map(t => [t.id, t]));
  const packets = new Map<string, MappingInput>();
  const pages: Structure[] = [];
  const revisions = new Map<string, string>();
  const observations = new Map<string, Page["observations"]>();
  const releases = new Map<string, unknown>();
  const consolidation = new Map<string, Bundle>();
  let history: Decision[] = [];
  function includePage(page: Page, terms?: Parameters<typeof structuralPage>[1]) {
    pages.push(structuralPage(page, terms));
    revisions.set(page.page.id, page.revision);
    observations.set(page.page.id, page.observations);
  }
  function sourcePath(name: string) {
    if (product && /^page-[\w-]+\.json$/.test(name)) return product + "/" + name;
    if (snapshot && /^(story|group)-[1-9]\d*\.json$/.test(name)) return snapshot + "/contexts/" + name;
    return (profile === "pilot" ? "pilot/" : "input/local/") + name;
  }
  const published = (id: string, hash: string) => `data/${profile}/results/${id}/${hash}.json`;

  function inputs(task: Task) {
    if (task.operation === "consolidate") {
      const input = consolidation.get(task.id)!;
      const path = `work/${profile}/${task.id}/${records.get(task.id)!.inputVersion}/consolidation.json`;
      writeJson(join(root, path), input);
      return [{ ref: "scope:" + input.id, path }];
    }
    if (task.operation === "map-requirements") {
      const path = `work/${profile}/${task.id}/${records.get(task.id)!.inputVersion}/mapping.json`;
      writeJson(join(root, path), packets.get(task.id)!);
      return [{ ref: "claims:" + task.dependsOn[0], path }];
    }
    return [
      ...task.inputs.map(name => ({ ref: "input:" + name, path: sourcePath(name) })),
      ...task.dependsOn.map(id => {
        const hash = records.get(id)?.published;
        if (!hash || !results.has(id)) throw new Error(`Dependency ${id} is not ready`);
        return { ref: "task:" + id, path: published(id, hash) };
      }),
    ];
  }

  // Fingerprint each source once per invocation, even when several tasks share it.
  const sources = new Map<string, string>();
  function sourceDigest(name: string) {
    const path = join(root, sourcePath(name));
    if (!sources.has(name)) {
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
      sources.set(name, digest(read(path)));
    }
    return sources.get(name);
  }

  const definitionsByOperation = new Map<string, string>();
  function definitionVersion(operation: Task["operation"]) {
    if (!definitionsByOperation.has(operation)) {
      const file = operation === "consolidate" || operation === "observe-page" || operation === "assess-ado" || operation === "map-requirements"
        ? join(root, skillFiles[operation]) : undefined;
      definitionsByOperation.set(operation, digest(JSON.stringify({
        instruction: instructions[operation], schema: formatFor(operation),
        skill: file && existsSync(file) ? read(file) : undefined,
      })));
    }
    return definitionsByOperation.get(operation);
  }

  function version(task: Task, extra: Extra[]) {
    return digest(JSON.stringify({
      profile, task, definition: definitionVersion(task.operation),
      inputs: consolidation.get(task.id) ?? packets.get(task.id) ?? task.inputs.map(sourceDigest),
      dependencies: packets.has(task.id) ? [] : task.dependsOn.map(id => records.get(id)?.published),
      extra: extra.length ? extra.map(e => [e.ref, e.revision]) : undefined,
    }));
  }

  function buildMapping(task: Task, keys: string[]) {
    const parent = byId.get(task.dependsOn[0]!)!;
    const data = JSON.parse(read(join(root, sourcePath(parent.inputs[0]!))));
    for (const ticket of data.tickets) releases.set(ticket.id, ticket.release);
    return mappingInput(results.get(parent.id)!, data, pages, keys);
  }

  // Traverse parents first. A changed ancestor blocks all consumers until revalidated.
  function register(task: Task) {
    if (view && (task.operation !== "observe-page" ||
        (view.pageId && task.inputs[0] !== "page-" + view.pageId + ".json"))) return;
    const priorRecord = prior.get(task.id);
    const unavailable = task.inputs.find(name => !sourceDigest(name));
    const blocked = task.dependsOn.some(id => !results.has(id));
    const keys = priorRecord?.extra ?? [];
    const retained: string[] = [];
    const extra: Extra[] = [];
    if (task.operation === "map-requirements") {
      retained.push(...keys);
      packets.set(task.id, buildMapping(task, retained));
      const git = priorRecord?.git;
      if (profile === "local" && git && git.base === version(task, [])) {
        packets.get(task.id)!.hints = loadHints(root, task.id, git.key);
      }
    } else {
      for (const key of keys) {
        const entry = context.resolve(task, key);
        if (entry) {
          retained.push(key);
          extra.push(entry);
        }
      }
    }
    extensions.set(task.id, extra);
    const inputVersion = blocked || unavailable ? null : version(task, extra);
    const record: RecordState = inputVersion && priorRecord?.inputVersion === inputVersion
      ? priorRecord
      : { id: task.id, inputVersion, status: inputVersion ? "ready" : "blocked", attempts: 0,
          extra: retained };
    if (unavailable) record.error = "Missing or unsupported input: " + unavailable;
    if (priorRecord?.published) {
      record.published = priorRecord.published;
      // Results can disappear temporarily while their upstream analysis is being refreshed.
      if ((task.operation === "map-requirements" || task.operation === "consolidate") && record !== priorRecord) {
        if (priorRecord.git && priorRecord.git.base !== inputVersion) record.git = priorRecord.git;
        if (priorRecord.publishedVersion) {
          record.publishedVersion = priorRecord.publishedVersion;
          if (inputVersion === record.publishedVersion) record.status = "completed";
        }
      }
    }
    // A dynamic task may vanish for a run. Keep its publication pointer even if
    // the bytes are missing, so a partial preview cannot replace verified docs.
    if (record.status === "ready" && inputVersion && (task.operation === "map-requirements" || task.operation === "consolidate")) {
      const latest = index.latest[task.id];
      if (latest && (!record.published || (record.published === latest.digest && record.error === damagedPublication))) {
        if (latest.taskId !== task.id) throw new Error("Invalid publication reference for " + task.id);
        const saved = load(latest);
        record.published = latest.digest;
        if (!saved) record.error = damagedPublication;
        else {
          delete record.error;
          record.publishedVersion = saved.inputVersion;
          if (saved.inputVersion === inputVersion) record.status = "completed";
        }
      }
    }
    if (record.status === "completed") {
      if (!record.published) throw new Error(`No published result for ${task.id}`);
      const path = join(root, published(task.id, record.published));
      const data = existsSync(path) ? read(path) : "";
      if (digest(data) !== record.published) {
        record.status = "ready";
        record.attempts = 0;
        record.error = damagedPublication;
      } else {
        const value: Result = schemaFor(task.operation).parse(JSON.parse(data));
        if (value.taskId !== task.id || value.inputVersion !== inputVersion) {
          throw new Error(`Invalid published result for ${task.id}`);
        }
        results.set(task.id, value);
        if (record !== priorRecord && (value.mappings || value.rules)) remember(index, value, record.published);
      }
    }
    records.set(task.id, record);
  }
  tasks.forEach(register);
  if (!view && product && snapshot && (profile === "pilot" || !existsSync(join(root, local)))) {
    if (profile === "pilot") {
      for (const node of readProduct(root, profile).nodes) {
        if (node.kind !== "element") includePage(readProduct(root, profile, node.id));
      }
    } else {
      for (const { analysis } of results.values()) {
        if (analysis) includePage(functionalPage(readProduct(root, profile, analysis.pageId), analysis), analysis.terms);
      }
    }
    for (const parent of tasks) {
      if (!results.get(parent.id)?.assessments?.some(a => a.claims.length)) continue;
      const task: Task = { id: mappingId(parent.id),
        operation: "map-requirements", inputs: [], dependsOn: [parent.id] };
      byId.set(task.id, task);
      register(task);
    }
    for (const input of bundles(pages, observations, packets, results, releases)) {
      consolidation.set("consolidate-" + input.id, input);
    }
    history = loadDecisions(root, profile, consolidation);
    for (const id of consolidation.keys()) {
      const task: Task = { id, operation: "consolidate", inputs: [], dependsOn: [] };
      byId.set(id, task);
      register(task);
    }
  }
  state.records = [...records.values()];
  if (state.records.filter(r => r.status === "running").length > 1) {
    throw new Error("Queue contains multiple active tasks");
  }

  function save() {
    if (view) throw new Error("Read-only product view");
    writeJson(file, stateSchema.parse(state));
  }

  function previousTargets(task: Task) {
    const previous = index.latest[task.id];
    if (task.operation !== "map-requirements" || !previous) return [];
    const current = new Set(packets.get(task.id)?.claims.map(c => c.id));
    return load(previous)?.mappings?.flatMap(m => m.status === "mapped" && current.has(m.claimId)
      ? m.targets.flatMap(t => t.kind === "node" ? [] : [{ claimId: m.claimId, ...t }]) : []) ?? [];
  }

  function packet(record: RecordState) {
    const task = byId.get(record.id)!;
    const folder = `work/${profile}/${task.id}/${record.inputVersion}`;
    mkdirSync(join(root, folder), { recursive: true });
    const schema = folder + "/schema.json";
    writeJson(join(root, schema), formatFor(task.operation));
    const targets = previousTargets(task);
    return {
      ...(targets.length ? { previousTargets: targets } : {}),
      operation: task.operation, taskId: task.id, inputVersion: record.inputVersion,
      instruction: instructions[task.operation], inputs: inputs(task),
      extra: extensions.get(task.id) ?? [],
      schema, output: folder + "/result.json",
    };
  }

  function estimatedBytes(record: RecordState) {
    const task = byId.get(record.id)!;
    const mapping = consolidation.get(task.id) ?? packets.get(task.id);
    if (mapping) {
      const targets = previousTargets(task);
      return Buffer.byteLength(JSON.stringify(mapping, null, 2)) + 1 +
        (targets.length ? Buffer.byteLength(JSON.stringify(targets, null, 2)) : 0);
    }
    return context.estimate(task, inputs(task).map(input => input.path))
      + (extensions.get(record.id) ?? []).reduce((total, e) => total + e.bytes, 0);
  }

  function extend(record: RecordState, key: string) {
    const task = byId.get(record.id)!;
    const mapping = packets.get(record.id);
    if (mapping) {
      const page = pages.find(p => p.id === key);
      if (!page) throw new Error("Unknown reviewed page");
      if (mapping.candidates.some(p => p.id === key)) return packet(record);
      record.extra.push(key);
      delete record.git;
      packets.set(task.id, buildMapping(task, record.extra));
      record.inputVersion = version(task, []);
      state.batch.bytes += Buffer.byteLength(JSON.stringify(page, null, 2));
      save();
      return packet(record);
    }
    if (record.extra.includes(key)) return packet(record);
    const entry = context.resolve(task, key);
    if (!entry) throw new Error("Source not in this task's code index or ADO snapshot");
    const base = JSON.parse(read(join(root, sourcePath(task.inputs[0]!))));
    if (base.sources?.includes(key) || base.tickets?.some((t: { id: string }) => t.id === key)) {
      throw new Error("Source already in the base packet");
    }
    const extra = extensions.get(record.id)!;
    extra.push(entry);
    record.extra.push(key);
    record.inputVersion = version(task, extra);
    state.batch.bytes += entry.bytes;
    save();
    return packet(record);
  }

  function attach(record: RecordState, hints: Hint[]) {
    const input = packets.get(record.id);
    if (profile !== "local" || !input || !record.inputVersion || input.hints.length) throw new Error("Expected local mapping without Git hints");
    const key = saveHints(root, record.id, hints);
    record.git = { base: record.inputVersion, key };
    input.hints = hints;
    record.inputVersion = version(byId.get(record.id)!, []);
    state.batch.bytes += Buffer.byteLength(JSON.stringify(hints, null, 2));
    save();
    return packet(record);
  }

  // Publish the immutable result before switching the state pointer.
  function publish(record: RecordState, result: Result) {
    const hash = digest(JSON.stringify(result, null, 2) + "\n");
    writeJson(join(root, published(record.id, hash)), result);
    remember(index, result, hash, snapshot?.split("/").at(-1));
    record.published = hash;
    if (result.mappings || result.rules) {
      record.publishedVersion = result.inputVersion;
      if (!packets.get(record.id)?.hints.length) delete record.git;
    }
    record.status = "completed";
    delete record.error;
    state.batch.completed.push(record.id);
    save();
  }

  const stabilize = (result: Result) => preserveIds(index, byId.get(result.taskId)!.operation, result, load);
  const retained = (id: string) => retainedTrace(index, id, load);
  const operation = (record: RecordState) => byId.get(record.id)!.operation;
  return { state, records, results, missing, retained, stabilize, snapshot, packets, pages, revisions, consolidation, history, attach, save, packet, publish, extend, estimatedBytes, operation };
}
