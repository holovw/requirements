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

// Each substitution preserves UTF-16 offsets. Never fold minus signs, dashes,
// whitespace or Markdown escapes. Only the original source slice is publishable.
function typography(value: string) {
  return value.replace(/[‐‑]/g, "-").replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
}

export function validateAssessments(data: unknown, items: z.infer<typeof assessments>, mode: "strict" | "draft" = "strict") {
  const input = context.parse(data);
  const pending = new Set(input.targetIds);
  const ids = new Set<string>();
  const tickets = new Map(input.tickets.map(t => [t.id, t]));
  const errors: string[] = [];
  const repairs: { target: { quote: string }; original: string }[] = [];

  function checkQuote(source: string | undefined, target: { quote: string }, path: string, message: string) {
    if (source?.includes(target.quote)) return;
    if (mode === "draft" && source) {
      const field = typography(source);
      const quote = typography(target.quote);
      const offset = field.indexOf(quote);
      if (offset >= 0) {
        if (field.indexOf(quote, offset + 1) >= 0) {
          errors.push(path + ": " + message + " (ambiguous typography match)");
          return;
        }
        repairs.push({ target, original: source.slice(offset, offset + quote.length) });
        return;
      }
    }
    errors.push(path + ": " + message + (source === undefined ? " (unknown source)" : " (no exact match)"));
  }

  for (const [i, item] of items.entries()) {
    const path = "assessments[" + i + "]";
    const ticket = tickets.get(item.ticketId);
    if (!ticket || !pending.delete(item.ticketId)) {
      errors.push(path + ".ticketId: Unexpected or duplicate assessment: " + item.ticketId);
      continue;
    }
    if ((ticket.release.basis !== "explicit" || ticket.release.scope === "unknown") && !item.scopeNote) {
      errors.push(path + ".scopeNote: Explain uncertain release scope for " + ticket.id);
    }
    if (!item.evidence.length && (item.quality !== "missing" || item.relevance !== "unclear")) {
      errors.push(path + ".evidence: Missing evidence for " + ticket.id);
    }
    if (!item.claims.length && ["functional", "mixed"].includes(item.relevance) && !item.gaps.length) {
      errors.push(path + ".claims: Expected claims or an explicit gap for " + ticket.id);
    }
    for (const [j, c] of item.claims.entries()) {
      const claimPath = path + ".claims[" + j + "]";
      if (!c.id.startsWith("C-" + ticket.id + "-") || ids.has(c.id)) {
        errors.push(claimPath + ".id: Invalid or duplicate claim ID: " + c.id);
      }
      ids.add(c.id);
      const value = c.fragmentId === ticket.id + "/Title" ? ticket.title
        : ticket.fragments.find(f => f.id === c.fragmentId)?.text;
      checkQuote(value, c, claimPath + ".quote", "Unsupported claim quote for " + c.id);
      if (ticket.type === "Bug" && c.kind === "requirement") {
        errors.push(claimPath + ".kind: Separate Bug evidence from requirements, label explicit team decisions");
      }
    }
    for (const [j, evidence] of item.evidence.entries()) {
      const value = evidence.field === "Title" ? ticket.title : ticket.fragments.find(f => f.field === evidence.field)?.text;
      checkQuote(value, evidence, path + ".evidence[" + j + "].quote", "Unsupported quote for " + ticket.id);
    }
  }
  if (pending.size) errors.push("Missing assessments: " + [...pending].join(", "));
  if (errors.length) throw new Error(errors.join("\n"));
  for (const { target, original } of repairs) target.quote = original;
  return repairs.length;
}
