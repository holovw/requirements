import { createHash } from "node:crypto";
import { z } from "zod";

const id = z.string().regex(/^[a-zA-Z0-9][\w-]*$/);
const text = z.string().trim().min(1);
const route = z.string().regex(/^\/[^?#\s]*$/);
const endpoint = z.string().regex(/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \/[^?#\s]*$/);
const names = { id, title: text, aliases: z.array(text).default([]) };
export const observation = z.strictObject({
  id, elementId: id, behavior: text, source: text, endpoint: endpoint.optional(),
  trigger: text.optional(), parameters: z.array(text).optional(), fields: z.array(text).optional(),
  effects: z.array(text).optional(), errors: z.array(text).optional(),
  evidence: z.enum(["static-candidate", "code-observed"]).default("code-observed"),
});

const element = z.strictObject({
  ...names, type: text.default("unknown"), parentId: id.optional(),
  source: text.optional(), href: route.optional(),
});

export const pageSchema = z.strictObject({
  synthetic: z.boolean(), revision: text,
  page: z.strictObject({
    ...names, route, kind: z.enum(["page", "shell"]).default("page"), source: text.optional(),
  }),
  elements: z.array(element.extend({ pageId: id })),
  observations: z.array(observation),
  sources: z.array(text).default([]),
  lineCounts: z.record(text, z.number().int().positive()).default({}),
  warnings: z.array(text).default([]),
}).superRefine((page, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: "custom", message });
  const nodes = new Map(page.elements.map(e => [e.id, e]));
  if (nodes.size !== page.elements.length || nodes.has(page.page.id)) fail("Duplicate element ID");
  const checked = new Set<string>();
  for (const el of page.elements) {
    if (el.pageId !== page.page.id) fail("Wrong page reference");
    const path = new Set<string>();
    let key: string | undefined = el.id;
    while (key && key !== page.page.id && !checked.has(key)) {
      if (path.has(key)) return fail("Parent cycle");
      path.add(key);
      const parent = nodes.get(key);
      if (!parent) return fail("Unknown parent");
      key = parent.parentId;
    }
    path.forEach(k => checked.add(k));
  }
  const seen = new Set<string>();
  for (const obs of page.observations) {
    if (seen.has(obs.id)) fail("Duplicate observation ID");
    seen.add(obs.id);
    if (!nodes.has(obs.elementId) && obs.elementId !== page.page.id) fail("Unknown observation target");
  }
});
export type Page = z.infer<typeof pageSchema>;
export type Handler = { endpoint: string; source: string; revision: string };

export function hash(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function stableId(prefix: string, ...parts: string[]) {
  return prefix + "-" + hash(JSON.stringify(parts)).slice(0, 16);
}

// Match route shapes, preserving every candidate when constraints or services differ.
export function routeKey(endpoint: string) {
  return endpoint.toLowerCase().replace(/\{[^}]+\}/g, "{}").replace(/\/$/, "");
}

export function buildIndexes(pages: Page[], handlers: Handler[]) {
  const ids = new Set<string>();
  const nodes = [];
  const usages = [];
  for (const { page, elements, observations } of pages) {
    for (const node of [page, ...elements]) {
      if (ids.has(node.id)) throw new Error("Duplicate product node: " + node.id);
      ids.add(node.id);
    }
    nodes.push({ ...page, parentId: null });
    for (const element of elements) {
      nodes.push({ ...element, kind: "element", parentId: element.parentId ?? page.id });
    }
    for (const o of observations) {
      if (!o.endpoint) continue;
      usages.push({ endpoint: o.endpoint, pageId: page.id, nodeId: o.elementId, observationId: o.id,
        source: o.source, evidence: o.evidence });
    }
  }

  const glossary = nodes.flatMap(node => [node.title, ...node.aliases].map(term =>
    ({ term, nodeId: node.id, status: "candidate" })));
  const byUse = Map.groupBy(usages, u => routeKey(u.endpoint));
  const byHandler = Map.groupBy(handlers, h => routeKey(h.endpoint));
  const api = [...new Set([...byUse.keys(), ...byHandler.keys()])].sort().map(key => ({
    id: stableId("API", key), key, usages: byUse.get(key) ?? [], handlerCandidates: byHandler.get(key) ?? [],
  }));
  const navigation = pages.flatMap(({ page, elements }) => elements.flatMap(el => el.href ? [{
    from: page.id, nodeId: el.id, href: el.href,
    candidates: pages.filter(p => p.page.kind === "page" && p.page.route === el.href).map(p => p.page.id),
  }] : []));
  return { nodes, glossary, api, navigation };
}

export const analysisSchema = z.strictObject({
  pageId: id, revision: text,
  title: text,
  elements: z.array(element.extend({ parentId: id, source: text, type: text })),
  omitted: z.array(z.strictObject({
    id, status: z.enum(["unresolved", "excluded"]), reason: text,
  })),
  observations: z.array(observation.extend({ evidence: z.literal("code-observed") })),
  terms: z.array(z.strictObject({
    kind: z.enum(["concept", "workflow", "alias"]),
    term: text, nodeId: id, source: text,
  })),
});

export type Analysis = z.infer<typeof analysisSchema>;

export function functionalPage(candidate: Page, analysis: Analysis) {
  return pageSchema.parse({
    synthetic: false, revision: candidate.revision,
    page: { ...candidate.page, title: analysis.title },
    elements: analysis.elements.map(el => ({ ...el, pageId: candidate.page.id })),
    observations: analysis.observations,
  });
}

export function validateAnalysis(data: unknown, analysis: Analysis, extraLines: Record<string, number> = {}) {
  const page = pageSchema.safeExtend({
    handlerCandidates: z.array(z.strictObject({ endpoint: text, source: text, revision: text })),
  }).parse(data);
  if (page.page.id !== analysis.pageId || page.revision !== analysis.revision) throw new Error("Wrong page or revision");
  const nodes = new Set([page.page.id, ...analysis.elements.map(e => e.id)]);
  const lines = { ...page.lineCounts, ...extraLines };
  for (const item of [...analysis.observations, ...analysis.terms, ...analysis.elements]) {
    const ref = /^(.+):([1-9]\d*)$/.exec(item.source);
    if (!ref || !Object.hasOwn(lines, ref[1]!)) throw new Error("Expected a listed source with line number");
    if (Number(ref[2]) > lines[ref[1]!]!) throw new Error("Line outside source range");
  }
  for (const term of analysis.terms) {
    if (!nodes.has(term.nodeId)) throw new Error("Unknown term target");
  }
  const elements = new Set(page.elements.map(e => e.id));
  const calls = new Set(page.observations.map(o => o.id));
  for (const el of analysis.elements) {
    if (!elements.delete(el.id) && !el.id.startsWith(page.page.id + "-")) {
      throw new Error("New element IDs must start with " + page.page.id + "-");
    }
  }
  for (const obs of analysis.observations) {
    if (calls.delete(obs.id) && !obs.endpoint) throw new Error("Missing endpoint for " + obs.id);
  }
  for (const item of analysis.omitted) {
    if (!elements.delete(item.id) && !calls.delete(item.id)) throw new Error("Unexpected omission: " + item.id);
  }
  if (elements.size || calls.size) throw new Error("Unreviewed candidates: " + [...elements, ...calls].join(", "));
  // The functional hierarchy can differ from JSX. All parents and evidence must still resolve.
  functionalPage(page, analysis);
}
