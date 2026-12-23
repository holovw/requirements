import { z } from "zod";

const text = z.string().trim().min(1);
const claim = z.strictObject({
  id: z.string().regex(/^C-[1-9]\d*-[a-z][a-z0-9-]*$/),
  fragmentId: text, quote: text, statement: text,
  kind: z.enum(["requirement", "defect", "reporter-expectation", "team-decision"]),
  conditions: z.array(text), exceptions: z.array(text),
});

export const assessments = z.array(z.strictObject({
  ticketId: text,
  relevance: z.enum(["functional", "mixed", "technical", "context", "unclear"]),
  quality: z.enum(["sufficient", "partial", "ambiguous", "missing"]),
  reason: text,
  scopeNote: text.optional(),
  claims: z.array(claim), gaps: z.array(text),
  evidence: z.array(z.strictObject({ field: text, quote: text })),
}));

const context = z.object({
  targetIds: z.array(text),
  tickets: z.array(z.object({
    id: text, type: text, title: z.string(), release: z.object({ basis: text, scope: text }),
    fragments: z.array(z.object({ id: text, field: text, text: z.string() })),
  })),
});

export function validateAssessments(data: unknown, items: z.infer<typeof assessments>) {
  const input = context.parse(data);
  const pending = new Set(input.targetIds);
  const ids = new Set<string>();
  const tickets = new Map(input.tickets.map(t => [t.id, t]));
  for (const item of items) {
    const ticket = tickets.get(item.ticketId);
    if (!ticket || !pending.delete(item.ticketId)) throw new Error("Unexpected or duplicate assessment: " + item.ticketId);
    if (ticket.release.basis !== "explicit" || ticket.release.scope === "unknown") {
      if (!item.scopeNote) throw new Error("Explain uncertain release scope for " + ticket.id);
    }
    if (!item.evidence.length && (item.quality !== "missing" || item.relevance !== "unclear")) {
      throw new Error("Missing evidence for " + ticket.id);
    }
    if (!item.claims.length && ["functional", "mixed"].includes(item.relevance) && !item.gaps.length) {
      throw new Error("Expected claims or an explicit gap for " + ticket.id);
    }
    for (const c of item.claims) {
      if (!c.id.startsWith("C-" + ticket.id + "-") || ids.has(c.id)) throw new Error("Invalid or duplicate claim ID: " + c.id);
      ids.add(c.id);
      const value = c.fragmentId === ticket.id + "/Title" ? ticket.title
        : ticket.fragments.find(f => f.id === c.fragmentId)?.text;
      if (!value?.includes(c.quote)) throw new Error("Unsupported claim quote for " + c.id);
      if (ticket.type === "Bug" && c.kind === "requirement") {
        throw new Error("Separate Bug evidence from requirements, label explicit team decisions");
      }
    }
    for (const { field, quote } of item.evidence) {
      const value = field === "Title" ? ticket.title : ticket.fragments.find(f => f.field === field)?.text;
      if (!value?.includes(quote)) throw new Error("Unsupported quote for " + ticket.id);
    }
  }
  if (pending.size) throw new Error("Missing assessments: " + [...pending].join(", "));
}
