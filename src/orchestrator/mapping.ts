import type { Hint } from "./git.ts";
import { z } from "zod";
import type { Result } from "./contracts.ts";
import type { Page, Analysis } from "../product/model.ts";

const text = z.string().trim().min(1);
const target = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("node"), nodeId: text }),
  z.strictObject({ kind: z.enum(["concept", "workflow", "planned"]), name: text,
    nodeId: text.optional(), newTarget: z.boolean().optional() }),
]);
export const mappings = z.array(z.strictObject({
  claimId: text, status: z.enum(["mapped", "ambiguous", "unmapped"]),
  targets: z.array(target), reason: text,
  git: z.array(z.strictObject({
    diffId: text, verdict: z.enum(["supports", "suspicious", "irrelevant"]), reason: text,
  })).optional(),
}));

// Whitelist structural data. Observations, source locations and API behavior stay outside mapping.
export function structuralPage({ page, elements }: Page, terms: Analysis["terms"] = []) {
  return {
    id: page.id, title: page.title, route: page.route, kind: page.kind, aliases: page.aliases,
    elements: elements.map(({ id, title, type, parentId, aliases }) =>
      ({ id, title, type, parentId: parentId ?? page.id, aliases })),
    terms: terms.map(({ term, kind, nodeId }) => ({ term, kind, nodeId })),
  };
}
export type Structure = ReturnType<typeof structuralPage>;

function words(value: string) {
  return new Set(value.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
}

export const mappingId = (taskId: string) => "map-" + taskId.replace(/^inspect-/, "");

export function traceTicket(result: Result, id: string, input?: MappingInput, published?: Result) {
  const assessment = result.assessments!.find(a => a.ticketId === id)!;
  const claims = assessment.claims.map(claim => ({
    ...claim, mapping: published?.mappings?.find(m => m.claimId === claim.id) ?? null,
  }));
  const targets = new Map(claims.flatMap(c => c.mapping?.status === "mapped"
    ? c.mapping.targets.map(t => [JSON.stringify(t), t] as const) : []));
  const ticketMapping = {
    candidates: input?.candidates.map(p => p.id) ?? [],
    targets: [...targets.values()],
    unresolved: claims.filter(c => c.mapping?.status !== "mapped").map(c => c.id),
  };
  return { ticketId: id, gaps: assessment.gaps, ticketMapping, claims };
}

const wordIndex = new WeakMap<Structure, Set<string>>();
function vocabulary(page: Structure) {
  let index = wordIndex.get(page);
  if (!index) {
    index = words([page.title, page.route, ...page.aliases, ...page.terms.map(t => t.term),
      ...page.elements.flatMap(e => [e.title, ...e.aliases])].join(" "));
    wordIndex.set(page, index);
  }
  return index;
}

export function mappingInput(result: Result, context: {targetIds: string[]; tickets: {id: string; title: string; type: string}[]},
    pages: Structure[], selected: string[]) {
  const tickets = context.tickets.map(({ id, title, type }) => ({ id, title, type, target: context.targetIds.includes(id) }));
  const claims = result.assessments!.flatMap(a => a.claims.map(c => ({ ticketId: a.ticketId, ...c })));
  const query = words([...tickets.map(t => t.title), ...claims.map(c => c.statement + " " + c.quote)].join(" "));
  const ranked = pages.map(page => {
    const terms = vocabulary(page);
    let score = 0;
    for (const word of query) if (terms.has(word)) score++;
    return { page, score };
  }).sort((a, b) => b.score - a.score || a.page.id.localeCompare(b.page.id));
  const candidates = ranked.filter(({ page, score }, i) => selected.includes(page.id) || i < 4 && score > 0)
    .map(r => r.page);
  return { tickets, claims, candidates, hints: [] as Hint[] };
}

export type MappingInput = ReturnType<typeof mappingInput>;

export function validateMapping(input: MappingInput, result: Result) {
  const pending = new Set(input.claims.map(c => c.id));
  const nodes = new Set(input.candidates.flatMap(p => [p.id, ...p.elements.map(e => e.id)]));
  for (const m of result.mappings!) {
    if (!pending.delete(m.claimId)) throw new Error("Unexpected or duplicate claim: " + m.claimId);
    if (m.status === "mapped" && !m.targets.length || m.status === "unmapped" && m.targets.length) {
      throw new Error("Targets disagree with mapping status for " + m.claimId);
    }
    if (m.status !== "mapped" && !result.questions.some(q => q.rule === m.claimId)) {
      throw new Error("Missing mapping question for " + m.claimId);
    }
    const expected = new Set(input.hints.filter(h => h.claimIds.includes(m.claimId)).map(h => h.diffId));
    for (const check of m.git ?? []) {
      if (!expected.delete(check.diffId)) throw new Error("Unexpected diff reference");
      if (check.verdict === "suspicious" && !result.questions.some(q => q.rule === m.claimId)) {
        throw new Error("Missing suspicious Git reference question");
      }
    }
    if (expected.size) throw new Error("Compare every supplied diff summary against the claim");
    const seen = new Set<string>();
    for (const t of m.targets) {
      if (t.kind === "node" && !nodes.has(t.nodeId)) throw new Error("Unknown mapping node: " + t.nodeId);
      const key = t.nodeId ?? JSON.stringify(t);
      if (seen.has(key)) throw new Error("Duplicate mapping target for " + m.claimId);
      seen.add(key);
    }
  }
  if (pending.size) throw new Error("Missing mappings: " + [...pending].join(", "));
}
