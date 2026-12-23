import { issues } from "../orchestrator/consolidation.ts";
import type { Result } from "../orchestrator/contracts.ts";
import type { Sources } from "./source.ts";
import { stableId } from "../product/model.ts";

const folders: Record<string, string> = {
  page: "pages", shell: "shell", concept: "concepts", workflow: "workflows", planned: "planned",
};

export function model(source: Sources) {
  const { queue } = source;
  const analyses = new Map([...queue.results.values()].flatMap(r => r.analysis ? [[r.analysis.pageId, r.analysis] as const] : []));
  const scopes = Array.from(queue.consolidation, ([taskId, input]) => {
    const result = queue.results.get(taskId);
    const top = input.nodes[0]!;
    if (!/^[\w-]+$/.test(input.id) || !Object.hasOwn(folders, top.kind)) throw new Error("Invalid documentation scope");
    const file = folders[top.kind] + "/" + input.id + ".md";
    const page = queue.pages.find(p => p.id === input.id);
    return { ...input, top, file, page, result, rules: result?.rules ?? [], questions: issues.parse(result?.questions ?? []) };
  });
  type Scope = typeof scopes[number];
  const locations = new Map<string, { scope: Scope; nodeId: string }[]>();
  for (const scope of scopes) {
    for (const c of scope.claims) {
      const list = locations.get(c.id) ?? [];
      list.push({ scope, nodeId: c.nodeId });
      locations.set(c.id, list);
    }
  }
  const endpoints = Map.groupBy(scopes.flatMap(scope => scope.observations.flatMap(obs =>
    obs.endpoint ? [{ scope, obs, endpoint: obs.endpoint }] : [])), u => u.endpoint);
  const assessments = new Map<string, NonNullable<Result["assessments"]>[number]>();
  const mappings = new Map<string, NonNullable<Result["mappings"]>[number]>();
  const upstream = [];
  for (const r of queue.results.values()) {
    for (const a of r.assessments ?? []) assessments.set(a.ticketId, a);
    for (const m of r.mappings ?? []) mappings.set(m.claimId, m);
    if (!r.rules) {
      for (const q of r.questions) upstream.push({ ...q, taskId: r.taskId,
        id: stableId("issue", r.taskId, q.page, q.rule, q.question) });
    }
  }
  const open = [...new Map(upstream.map(q => [q.id, q])).values()];
  // Keep candidates separate from accepted locations and coverage.
  const nodes = new Map(scopes.flatMap(scope => scope.nodes.map(node => [node.id, { scope, node }] as const)));
  const alternatives = [...assessments.values()].flatMap(a => a.claims.flatMap(c => {
    const mapping = mappings.get(c.id);
    if (mapping?.status !== "ambiguous") return [];
    return mapping.targets.map(target => {
      const key = target.kind === "node" ? target.nodeId : stableId(target.kind, target.name);
      const location = nodes.get(target.kind === "node" ? key : queue.state.continuity?.aliases[key] ?? key);
      if (!location && target.kind === "node") throw new Error("Missing mapping candidate " + key);
      const title = target.kind === "node" ? location!.node.title : target.name;
      return { ticketId: a.ticketId, claimId: c.id, title, location };
    });
  }));
  const candidatesByClaim = Map.groupBy(alternatives, a => a.claimId);
  const candidatesByNode = Map.groupBy(alternatives, a => a.location?.node.id);
  const navigation = scopes.flatMap(scope => {
    const elements = analyses.get(scope.id)?.elements ??
      source.product.pages.find(p => p.synthetic && p.page.id === scope.id)?.elements ?? [];
    return elements.flatMap(e => e.href ? [{ from: scope, id: e.id, title: e.title, href: e.href }] : []);
  });
  const upstreamByScope = new Map(scopes.map(s => [s.id, open.filter(q =>
    s.nodes.some(n => n.id === q.page) || s.claims.some(c => c.id === q.rule || c.ticketId === q.page) ||
    candidatesByClaim.get(q.rule)?.some(a => a.location?.scope === s))]));
  const pendingTasks = Array.from(queue.records.values()).filter(r => r.status !== "completed");
  return { ...source, scopes, navigation, upstreamByScope, candidatesByClaim, candidatesByNode, locations, endpoints, assessments, mappings, open, pendingTasks };
}

export type Model = ReturnType<typeof model>;
export type Scope = Model["scopes"][number];
export const apiId = (endpoint: string) => stableId("endpoint", endpoint);
