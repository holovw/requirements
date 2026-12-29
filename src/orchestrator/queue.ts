import { preserveIds, readPublication, remember, retainedTrace, type Continuity } from "./continuity.ts";
import { bundles, type Bundle } from "./consolidation.ts";
import { loadDecisions, type Decision } from "./decisions.ts";
import type { Page } from "../product/model.ts";
import { loadHints, saveHints, type Hint } from "./git.ts";
import { mappingId, mappingInput, structuralPage, type MappingInput, type Structure } from "./mapping.ts";
import { buildIndexes, functionalPage } from "../product/model.ts";
import { contextResolver, type Extra } from "./context.ts";
import { currentProduct, readProduct } from "../product/discover.ts";
import { compareIds, extraTicket, normalizeContext, semanticHash, visibleContext, type Context } from "../ado/context.ts";
import { compactJson, writeJson } from "../files.ts";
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

export function taskFingerprint(root: string, profile: Profile) {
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

  const fingerprint = (task: Task, inputs: unknown, dependencies: (string | undefined)[], extra: Pick<Extra, "ref" | "revision">[]) =>
    digest(JSON.stringify({
      profile, task, definition: definitionVersion(task.operation), inputs, dependencies,
      extra: extra.length ? extra.map(e => [e.ref, e.revision]) : undefined,
    }));
  return Object.assign(fingerprint, { definitionVersion });
}

// Reuse a pre-5.4 draft or publication only if the historical byte hash and
// today's normalized inputs (including extensions and contract) both agree.
export function adoVersion(root: string, profile: Profile, state: State | undefined, previous: RecordState | undefined,
    fingerprint: ReturnType<typeof taskFingerprint>, task: Task, revision: string,
    extra: Pick<Extra, "ref" | "revision">[]) {
  const ordered = extra.toSorted((a, b) => compareIds(a.ref, b.ref));
  const current = fingerprint(task, [revision], [], ordered);
  const migrated = state?.adoLegacy?.[current];
  if (!state || previous?.inputVersion === current || state.adoResults?.[current]) return current;
  if (!migrated && (!previous?.inputVersion || state.adoResults?.[previous.inputVersion])) return current;
  const name = task.inputs[0]!;
  const id = name.match(/\d+/)![0];
  const snapshot = migrated ?? state.continuity?.tickets[id]?.assessedIn ?? activeImport(root, profile)?.snapshotId;
  if (!snapshot) return current;
  const base = join(root, "data", profile, "ado/snapshots", snapshot);
  const path = join(base, "contexts", name);
  if (!existsSync(path)) return current;
  const data = read(path);
  const legacy = [];
  const normalized = [];
  for (const key of previous?.extra ?? []) {
    if (!/^[1-9]\d*$/.test(key)) return current;
    const file = join(base, "context-items", key + ".json");
    if (!existsSync(file)) return current;
    const raw = read(file);
    const ref = "ticket:" + key;
    legacy.push({ ref, revision: digest(raw) });
    normalized.push({ ref, revision: extraTicket(JSON.parse(raw)).revision });
  }
  const oldVersion = fingerprint(task, [digest(data)], [], legacy);
  if (oldVersion !== previous?.inputVersion && !state.adoResults?.[oldVersion]) return current;
  const oldRevision = semanticHash(normalizeContext(JSON.parse(data), id));
  const equivalent = fingerprint(task, [oldRevision], [], normalized.sort((a, b) => compareIds(a.ref, b.ref)));
  if (previous?.inputVersion === oldVersion) {
    // Keep the original version for old drafts and immutable publications.
    (state.adoLegacy ??= {})[equivalent] = snapshot;
    if (previous.status === "completed" && previous.published) {
      (state.adoResults ??= {})[oldVersion] = previous.published;
    }
  }
  return equivalent === current ? oldVersion : current;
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
    if (task.operation === "assess-ado") {
      const name = task.inputs[0]!;
      const path = `work/${profile}/${task.id}/${records.get(task.id)!.inputVersion}/contexts/${name}`;
      writeJson(join(root, path), visibleContext(adoInputs.get(name)!), true);
      return [{ ref: "input:" + name, path }];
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
  const adoInputs = new Map<string, Context>();
  const sources = new Map<string, string>();
  function adoSource(name: string) {
    if (!adoInputs.has(name)) {
      const path = join(root, sourcePath(name));
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
      adoInputs.set(name, normalizeContext(JSON.parse(read(path)), name.match(/\d+/)![0]));
    }
    return adoInputs.get(name);
  }
  function sourceDigest(name: string) {
    const path = join(root, sourcePath(name));
    if (!sources.has(name)) {
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
      sources.set(name, digest(read(path)));
    }
    return sources.get(name);
  }

  const fingerprint = taskFingerprint(root, profile);
  function version(task: Task, extra: Extra[]) {
    if (task.operation === "assess-ado") {
      const name = task.inputs[0]!;
      return adoVersion(root, profile, state, prior.get(task.id), fingerprint, task, semanticHash(adoInputs.get(name)!), extra);
    }
    return fingerprint(task, consolidation.get(task.id) ?? packets.get(task.id) ?? task.inputs.map(sourceDigest),
      packets.has(task.id) ? [] : task.dependsOn.map(id => records.get(id)?.published), extra);
  }

  function buildMapping(task: Task, keys: string[]) {
    const parent = byId.get(task.dependsOn[0]!)!;
    const data = adoInputs.get(parent.inputs[0]!)!;
    for (const ticket of data.tickets) releases.set(ticket.id, ticket.release);
    return mappingInput(results.get(parent.id)!, data, pages, keys);
  }

  // Traverse parents first. A changed ancestor blocks all consumers until revalidated.
  function register(task: Task) {
    if (view && (task.operation !== "observe-page" ||
        (view.pageId && task.inputs[0] !== "page-" + view.pageId + ".json"))) return;
    const priorRecord = prior.get(task.id);
    const unavailable = task.inputs.find(name => task.operation === "assess-ado" ? !adoSource(name) : !sourceDigest(name));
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
    if (task.operation === "assess-ado" && inputVersion && record.status === "ready") {
      const saved = state.adoResults?.[inputVersion];
      if (saved) {
        record.published = saved;
        record.status = "completed";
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
        if (value.assessments && record !== priorRecord) {
          remember(index, value, record.published, snapshot?.split("/").at(-1));
        }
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
    // Stable aggregation order keeps downstream bundles independent of CSV row order.
    const assessed = tasks.filter(task => results.get(task.id)?.assessments?.some(a => a.claims.length));
    const rootId = (task: Task) => task.inputs[0]!.match(/\d+/)![0];
    for (const parent of assessed.sort((a, b) => compareIds(rootId(a), rootId(b)))) {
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
  const running = state.records.filter(r => r.status === "running");
  if (running.length < 2) delete state.batch.bundle;
  else if (state.batch.operation !== "assess-ado" || running.some(r =>
    !state.batch.bundle?.includes(r.id) || !state.batch.started.includes(r.id) || byId.get(r.id)?.operation !== "assess-ado")) {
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
    const contractVersion = fingerprint.definitionVersion(task.operation)!;
    const schema = `work/${profile}/schemas/${task.operation}-${contractVersion}.json`;
    const schemaPath = join(root, schema);
    const format = formatFor(task.operation);
    if (!existsSync(schemaPath) || read(schemaPath) !== compactJson(format)) writeJson(schemaPath, format, true);
    const extra = (extensions.get(task.id) ?? []).map(entry => {
      if (task.operation !== "assess-ado") return entry;
      const path = folder + "/context-items/" + entry.ref.slice("ticket:".length) + ".json";
      const item = extraTicket(JSON.parse(read(join(root, entry.path))));
      if (item.revision !== entry.revision) throw new Error("ADO extension changed");
      writeJson(join(root, path), item.value, true);
      return { ...entry, path };
    });
    const targets = previousTargets(task);
    return {
      ...(targets.length ? { previousTargets: targets } : {}),
      operation: task.operation, taskId: task.id, inputVersion: record.inputVersion,
      instruction: instructions[task.operation], inputs: inputs(task),
      extra,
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
    const base = task.operation === "assess-ado"
      ? Buffer.byteLength(compactJson(visibleContext(adoInputs.get(task.inputs[0]!)!)))
      : context.estimate(task, inputs(task).map(input => input.path));
    return base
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
    const name = task.inputs[0]!;
    const alreadyIncluded = task.operation === "assess-ado" ? adoInputs.get(name)!.tickets.some(t => t.id === key)
      : JSON.parse(read(join(root, sourcePath(name)))).sources?.includes(key);
    if (alreadyIncluded) {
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
    if (result.assessments) (state.adoResults ??= {})[result.inputVersion] = hash;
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
  const assessmentContext = (record: RecordState) => adoInputs.get(byId.get(record.id)!.inputs[0]!)!;
  return { assessmentContext, state, records, results, missing, retained, stabilize, snapshot, packets, pages, revisions, consolidation, history, attach, save, packet, publish, extend, estimatedBytes, operation };
}
