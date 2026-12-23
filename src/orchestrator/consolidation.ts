import { aspectNames, checksFor } from "./aspects.ts";
import { z } from "zod";
import { stableId, type Page } from "../product/model.ts";
import type { Result } from "./contracts.ts";
import type { MappingInput, Structure } from "./mapping.ts";
import type { Decision } from "./decisions.ts";

const text = z.string().trim().min(1);
const id = z.string().regex(/^[A-Za-z0-9][\w-]*$/);
const refs = z.array(id).refine(a => a.length === new Set(a).size);
const evidence = {
  nodeId: id, claimIds: refs, observationIds: refs, decisionIds: refs,
  aspects: z.array(z.enum(aspectNames)).optional(),
};
export const rules = z.array(z.strictObject({
  ...evidence, id, statement: text,
  comparison: z.enum(["consistent", "conflict", "not-found", "unclear", "definition"]),
}));
export const issues = z.array(z.strictObject({
  ...evidence, id, page: id, rule: id, question: text, impact: z.enum(["low", "medium", "high"]),
  kind: z.enum(["conflict", "undocumented", "missing", "ambiguous", "reconsider"]),
  alternatives: z.array(text),
}));
type Claim = MappingInput["claims"][number] & { nodeId: string; release: unknown; gaps: string[] };
export type Bundle = {
  id: string; nodes: { id: string; title: string; kind: string; parentId?: string; type?: string }[];
  checks?: Record<string, string[]>;
  applications?: { claimId: string; nodeIds: string[] }[];
  claims: Claim[]; observations: Page["observations"];
  decisions: (Decision & { changed: boolean })[];
};

export function bundles(pages: Structure[], observations: Map<string, Page["observations"]>,
    packets: Map<string, MappingInput>, results: Map<string, Result>, releases: Map<string, unknown>) {
  const byNode = new Map<string, Bundle>();
  const all: Bundle[] = [];
  function add(bundle: Bundle) {
    all.push(bundle);
    for (const n of bundle.nodes) {
      if (byNode.has(n.id)) throw new Error("Duplicate consolidation node " + n.id);
      byNode.set(n.id, bundle);
    }
  }
  for (const p of pages) {
    const types = new Set([p.kind, ...p.elements.map(e => e.type)]);
    const checks = Object.fromEntries([...types].map(type => [type, checksFor(type)] as const).filter(([, list]) => list.length));
    add({ id: p.id, checks, nodes: [{ id: p.id, title: p.title, kind: p.kind },
      ...p.elements.map(e => ({ id: e.id, title: e.title, kind: "element", parentId: e.parentId, type: e.type }))],
      observations: observations.get(p.id) ?? [], claims: [], decisions: [] });
  }
  const gaps = new Map([...results.values()].flatMap(r => r.assessments?.map(a => [a.ticketId, a.gaps] as const) ?? []));
  for (const [key, packet] of packets) {
    const claims = new Map(packet.claims.map(c => [c.id, c]));
    for (const mapping of results.get(key)?.mappings ?? []) {
      if (mapping.status !== "mapped") continue;
      const claim = claims.get(mapping.claimId)!;
      const nodeIds = mapping.targets.flatMap(t => t.kind === "node" ? [t.nodeId] : []);
      for (const target of mapping.targets) {
        const nodeId = target.kind === "node" ? target.nodeId : target.nodeId ?? stableId(target.kind, target.name);
        if (!byNode.has(nodeId) && target.kind !== "node") {
          add({ id: nodeId, nodes: [{ id: nodeId, title: target.name, kind: target.kind }],
            claims: [], observations: [], decisions: [] });
        }
        const bundle = byNode.get(nodeId);
        if (!bundle) throw new Error("Missing mapped node " + nodeId);
        if ((target.kind === "concept" || target.kind === "workflow") && nodeIds.length) {
          (bundle.applications ??= []).push({ claimId: claim.id, nodeIds });
        }
        bundle.claims.push({ ...claim, nodeId, release: releases.get(claim.ticketId), gaps: gaps.get(claim.ticketId) ?? [] });
      }
    }
  }
  return all;
}

type Rule = z.infer<typeof rules>[number];
type Question = z.infer<typeof issues>[number];

// A node may contain unrelated decisions. Keep the rule and its evidence together.
export function inDecisionScope(decision: Decision, item: Rule | Question) {
  if (decision.scope !== item.nodeId) return false;
  const ruleId = "statement" in item ? item.id : item.rule;
  return decision.evidence.some(q => {
    const rule = decision.relatedRules.find(r => r.id === q.rule);
    if (rule && rule.id !== ruleId) return false;
    const claims = [...q.claimIds, ...(rule?.claimIds ?? [])];
    const observations = [...q.observationIds, ...(rule?.observationIds ?? [])];
    if (!item.claimIds.every(key => claims.includes(key)) ||
        !item.observationIds.every(key => observations.includes(key))) return false;
    if (item.claimIds.length || item.observationIds.length || rule) return true;
    if ("statement" in item) return item.statement === decision.text.trim();
    return item.id === q.id || (item.kind === "reconsider" && item.decisionIds.includes(decision.id));
  });
}

export function validateConsolidation(input: Bundle, result: Result) {
  const pending = new Set(input.nodes.filter(n => n.kind === "element").map(n => n.id));
  const claims = new Set(input.claims.map(c => c.nodeId + "/" + c.id));
  const observations = new Set(input.observations.map(o => o.id));
  const decisions = new Set(input.decisions.map(d => d.id));
  const questions = issues.parse(result.questions);
  const ids = new Set<string>();
  const statements = new Set<string>();
  for (const item of [...result.rules!, ...questions]) {
    if (ids.has(item.id)) throw new Error("Duplicate consolidation ID " + item.id);
    ids.add(item.id);
    const node = item.nodeId;
    const target = input.nodes.find(n => n.id === node);
    if (!target) throw new Error("Unknown node " + node);
    if (item.aspects?.some(key => !input.checks?.[target.type ?? target.kind]?.includes(key))) {
      throw new Error("Unexpected aspect on " + node);
    }
    pending.delete(node);
    let supported = false;
    for (const key of item.claimIds) {
      const c = input.claims.find(c => c.id === key && c.nodeId === node);
      if (!c) throw new Error("Unknown or misplaced claim " + key);
      if (c.kind === "requirement" || c.kind === "team-decision") supported = true;
      else if ("statement" in item) throw new Error("Bug evidence belongs in a question");
      claims.delete(node + "/" + key);
    }
    for (const key of item.observationIds) {
      if (!input.observations.some(o => o.id === key && o.elementId === node)) throw new Error("Unknown or misplaced observation " + key);
      observations.delete(key);
    }
    for (const key of item.decisionIds) {
      const decision = input.decisions.find(d => d.id === key && d.scope === node);
      if (!decision) throw new Error("Unknown or misplaced decision " + key);
      if (!inDecisionScope(decision, item)) throw new Error("Evidence outside decision scope: " + key);
      if ("statement" in item && !item.claimIds.length && item.statement !== decision.text.trim()) {
        throw new Error("Decision-only rule must preserve the approved text: " + key);
      }
      if (decision.changed && !questions.some(q => q.kind === "reconsider" && q.decisionIds.includes(key))) {
        throw new Error("Changed evidence requires reconsideration for " + key);
      }
      supported = true;
      decisions.delete(key);
    }
    if ("statement" in item) {
      if (!supported) throw new Error("Rule requires normative ADO evidence or an explicit decision");
      const key = node + "/" + item.statement.toLowerCase().replace(/\s+/g, " ");
      if (statements.has(key)) throw new Error("Duplicate rule statement on " + node);
      statements.add(key);
      const hasObservations = item.observationIds.length > 0;
      if (item.comparison === "definition") {
        const kind = input.nodes[0]?.kind;
        if ((kind !== "concept" && kind !== "workflow") || node !== input.id || hasObservations ||
            !item.claimIds.length || !item.claimIds.every(key => input.applications?.some(a => a.claimId === key && a.nodeIds.length))) {
          throw new Error("Shared definition requires mapped product applications for every claim");
        }
        continue;
      }
      if ((item.comparison === "not-found" && hasObservations) ||
          (item.comparison === "consistent" && !hasObservations)) {
        throw new Error("Comparison disagrees with observation coverage");
      }
      if (item.comparison !== "consistent" && !questions.some(q => q.rule === item.id && q.nodeId === node
        && (item.comparison !== "conflict" || q.kind === "conflict"))) throw new Error("Missing question for " + item.id);
    } else {
      if (item.page !== input.id || item.rule !== node && !result.rules!.some(r => r.id === item.rule && r.nodeId === node)) {
        throw new Error("Invalid question scope");
      }
      if (item.kind === "undocumented" && !item.observationIds.length) throw new Error("Missing undocumented observation");
      if (item.kind === "conflict" && new Set(item.alternatives).size < 2) throw new Error("Preserve competing alternatives");
    }
  }
  const missing = [...claims, ...observations, ...pending, ...decisions];
  if (missing.length) throw new Error("Unaccounted evidence or elements: " + missing.join(", "));
}

export function nodeTrace(input: Bundle, node: string, result?: Result) {
  const claims = input.claims.filter(c => c.nodeId === node);
  return { page: input.id, nodeId: node, ticketIds: [...new Set(claims.map(c => c.ticketId))], claims,
    observations: input.observations.filter(o => o.elementId === node),
    decisions: input.decisions.filter(d => d.scope === node),
    status: result ? "completed" : "pending",
    rules: result?.rules?.filter(r => r.nodeId === node) ?? [],
    questions: result ? issues.parse(result.questions).filter(q => q.nodeId === node) : [] };
}
