import { z } from "zod";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hash, stableId } from "../product/model.ts";
import type { Profile } from "../config.ts";
import type { Result, Task } from "./contracts.ts";

const ref = z.strictObject({
  taskId: z.string().regex(/^[a-zA-Z0-9][\w-]*$/),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
type Ref = z.infer<typeof ref>;
const entry = z.strictObject({
  assessedIn: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  assessment: ref, mapping: ref.optional(), rules: z.array(ref),
});
export const continuitySchema = z.strictObject({
  tickets: z.record(z.string().regex(/^[1-9]\d*$/), entry),
  latest: z.record(z.string(), ref),
  aliases: z.record(z.string(), z.string()),
});
export type Continuity = z.infer<typeof continuitySchema>;

export function readPublication(root: string, profile: Profile, ref: Ref) {
  const file = join(root, "data", profile, "results", ref.taskId, ref.digest + ".json");
  if (!existsSync(file)) return;
  const data = readFileSync(file, "utf8");
  if (hash(data) !== ref.digest) return;
  const result: Result = JSON.parse(data);
  if (result.taskId === ref.taskId) return result;
}

function ticketId(claimId: string) {
  return /^C-([1-9]\d*)-/.exec(claimId)?.[1];
}

// Keep only references to immutable publications. Reassessment of a surviving
// Story must not overwrite its absent child's last known evidence.
export function remember(index: Continuity, result: Result, digest: string, assessedIn?: string) {
  const ref = { taskId: result.taskId, digest };
  if (result.mappings || result.rules) index.latest[result.taskId] = ref;
  for (const a of result.assessments ?? []) {
    index.tickets[a.ticketId] = { assessment: ref, assessedIn, rules: [] };
  }
  for (const m of result.mappings ?? []) {
    const ticket = index.tickets[ticketId(m.claimId)!];
    if (ticket) ticket.mapping = ref;
    if (m.status === "mapped") {
      for (const t of m.targets) {
        if (t.kind !== "node" && t.nodeId) index.aliases[stableId(t.kind, t.name)] = t.nodeId;
      }
    }
  }
  const tickets = new Set(result.rules?.flatMap(r => r.claimIds.map(ticketId)));
  for (const id of tickets) {
    const ticket = id && index.tickets[id];
    if (ticket) ticket.rules = [...ticket.rules.filter(r => r.taskId !== ref.taskId), ref];
  }
}

export function retainedTrace(index: Continuity, id: string, load: (ref: Ref) => Result | undefined) {
  const entry = index.tickets[id];
  if (!entry) return { claims: [], rules: [], gaps: [], coverage: "unassessed" };
  function checked(ref: Ref) {
    const result = load(ref);
    if (!result) throw new Error("Missing or damaged retained publication: " + ref.taskId);
    return result;
  }
  const assessment = checked(entry.assessment).assessments?.find(a => a.ticketId === id);
  if (!assessment) throw new Error("Missing retained assessment: " + id);
  const mappings = entry.mapping ? checked(entry.mapping).mappings : [];
  const claims = assessment.claims.map(c => ({ ...c, mapping: mappings?.find(m => m.claimId === c.id) ?? null }));
  const rules = entry.rules.flatMap(ref => (checked(ref).rules ?? [])
    .filter(r => r.claimIds.some(key => claims.some(c => c.id === key)))
    .map(r => ({ taskId: ref.taskId, ...r })));
  return { claims, rules, assessedIn: entry.assessedIn, gaps: assessment.gaps, coverage: "retained" };
}

type Claim = NonNullable<Result["assessments"]>[number]["claims"][number];
type Rule = NonNullable<Result["rules"]>[number];
const source = (c: Claim) => JSON.stringify([c.fragmentId, c.quote, c.kind]);
function sharesAuthority(a: Rule, b: Rule) {
  return a.nodeId === b.nodeId && (a.claimIds.some(id => b.claimIds.includes(id)) ||
    a.decisionIds.some(id => b.decisionIds.includes(id)));
}
const authority = (r: Rule) => JSON.stringify([r.nodeId, [...r.claimIds].sort(), [...r.decisionIds].sort()]);

// Match by evidence, never by display order or by the generated statement.
// Ambiguous splits need explicit IDs, not a guessed correspondence.
function reconcile<T extends { id: string }>(previous: T[], current: T[], key: (item: T) => string) {
  if (new Set(current.map(c => c.id)).size !== current.length) throw new Error("Duplicate draft ID");
  const old = Map.groupBy(previous, key);
  const ids = new Set<string>();
  for (const [anchor, items] of Map.groupBy(current, key)) {
    const matches = old.get(anchor) ?? [];
    if (matches.length === 1 && items.length === 1) items[0]!.id = matches[0]!.id;
    else if (matches.length && items.filter(item => matches.some(m => m.id === item.id)).length < Math.min(items.length, matches.length)) {
      throw new Error("Ambiguous evidence. Preserve the applicable IDs: " + matches.map(m => m.id).join(", "));
    }
    for (const item of items) {
      if (ids.has(item.id)) throw new Error("Conflicting stable ID: " + item.id);
      ids.add(item.id);
    }
  }
}

export function preserveIds(index: Continuity, task: Task["operation"], result: Result, load: (ref: Ref) => Result | undefined) {
  if (task === "assess-ado") {
    for (const a of result.assessments!) {
      const ref = index.tickets[a.ticketId]?.assessment;
      const previous = ref && load(ref)?.assessments?.find(p => p.ticketId === a.ticketId);
      if (previous) reconcile(previous.claims, a.claims, source);
    }
    return;
  }
  if (task !== "consolidate" && task !== "map-requirements") return;
  const ref = index.latest[result.taskId];
  const previous = ref && load(ref);
  if (result.rules && previous?.rules) {
    const original = result.rules.map(r => r.id);
    reconcile(previous.rules, result.rules, authority);
    for (const rule of result.rules) {
      const candidates = previous.rules.filter(old => sharesAuthority(rule, old));
      if (candidates.length === 1) {
        const old = candidates[0]!;
        const uses = result.rules.filter(r => sharesAuthority(r, old));
        if (uses.length === 1) rule.id = old.id;
      }
    }
    const renamed = new Map(result.rules.map((r, i) => [original[i]!, r.id]));
    for (const q of result.questions) q.rule = renamed.get(q.rule) ?? q.rule;
  }
  const assigned = new Map<string, string>();
  for (const m of result.mappings ?? []) {
    if (m.status !== "mapped") continue;
    const prior = previous?.mappings?.find(p => p.claimId === m.claimId && p.status === "mapped");
    for (const t of m.targets) {
      if (t.kind === "node") continue;
      const candidates = prior?.targets.filter(p => p.kind === t.kind) ?? [];
      const named = candidates.find(p => p.kind !== "node" && p.name === t.name);
      const single = candidates.length === 1 && m.targets.filter(p => p.kind === t.kind).length === 1;
      const explicit = candidates.find(p => p.kind !== "node" && t.nodeId &&
        (p.nodeId ?? stableId(p.kind, p.name)) === t.nodeId);
      const match = explicit ?? named ?? (single && !t.newTarget ? candidates[0] : undefined);
      const label = stableId(t.kind, t.name);
      const existing = assigned.get(label) ?? index.aliases[label];
      if (candidates.length && !match && !existing && !t.newTarget) {
        throw new Error("Ambiguous rename. Supply the previous nodeId or newTarget");
      }
      const key = match && match.kind !== "node" ? match.nodeId ?? stableId(match.kind, match.name)
        : existing ?? label;
      if ((t.nodeId && t.nodeId !== key) || (existing && existing !== key)) throw new Error("Conflicting virtual node ID");
      assigned.set(label, key);
      t.nodeId = key;
      delete t.newTarget;
    }
  }
}
