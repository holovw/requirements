import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Profile } from "../config.ts";
import { writeJson } from "../files.ts";
import { hash } from "../product/model.ts";
import { inDecisionScope, issues, rules, type Bundle } from "./consolidation.ts";
import type { Result } from "./contracts.ts";

const id = z.string().regex(/^D-[a-z0-9][a-z0-9-]*$/);
const request = z.strictObject({
  id, profile: z.enum(["pilot", "local"]), taskId: z.string().min(1),
  inputVersion: z.string().regex(/^[a-f0-9]{64}$/),
  scope: z.string().min(1), author: z.string().trim().min(1), text: z.string().regex(/\S/),
  questionIds: z.array(z.string()).min(1).refine(a => new Set(a).size === a.length),
  supersedes: id.optional(),
});
const stored = request.extend({ recordedAt: z.iso.datetime(), evidence: issues, relatedRules: rules, fingerprint: z.string().length(64) });
export type Decision = z.infer<typeof stored>;

function fingerprint(input: Bundle, scope: string, refs: { claimIds: string[]; observationIds: string[] }[]) {
  const claims = new Set(refs.flatMap(r => r.claimIds));
  const observations = new Set(refs.flatMap(r => r.observationIds));
  const wholeNode = !claims.size && !observations.size;
  return hash(JSON.stringify({
    claims: input.claims.filter(c => c.nodeId === scope && (wholeNode || claims.has(c.id))),
    observations: input.observations.filter(o => o.elementId === scope && (wholeNode || observations.has(o.id))),
  }));
}

export function loadDecisions(root: string, profile: Profile, inputs: Map<string, Bundle>) {
  const dir = join(root, "decisions", profile);
  if (!existsSync(dir)) return [];
  const history = readdirSync(dir).filter(f => f.endsWith(".json")).sort().map(file => {
    const { decision, checksum } = JSON.parse(readFileSync(join(dir, file), "utf8"));
    const entry = stored.parse(decision);
    if (entry.profile !== profile || file !== entry.id + ".json" || checksum !== hash(JSON.stringify(entry))) {
      throw new Error("Invalid decision record " + file);
    }
    return entry;
  });
  const replaced = new Set(history.map(d => d.supersedes));
  for (const d of history) {
    const input = inputs.get(d.taskId);
    if (!replaced.has(d.id) && input?.nodes.some(n => n.id === d.scope)) {
      input.decisions.push({ ...d, changed: fingerprint(input, d.scope, [...d.evidence, ...d.relatedRules]) !== d.fingerprint });
    }
  }
  return history;
}

export function decide(root: string, profile: Profile, key: string, inputs: Map<string, Bundle>,
    results: Map<string, Result>, history: Decision[]) {
  const file = id.parse(key) + ".json";
  const draft = request.parse(JSON.parse(readFileSync(join(root, "input", profile, file), "utf8")));
  if (draft.profile !== profile || draft.id !== key) throw new Error("Wrong decision ID or profile");
  const existing = history.find(d => d.id === key);
  if (existing) {
    if (JSON.stringify(request.strip().parse(existing)) !== JSON.stringify(draft)) throw new Error("Decision ID already used");
    return existing;
  }
  const input = inputs.get(draft.taskId);
  const result = results.get(draft.taskId);
  if (!input || !result || result.inputVersion !== draft.inputVersion) throw new Error("Expected current consolidation result");
  const evidence = issues.parse(result.questions).filter(q => draft.questionIds.includes(q.id) && q.nodeId === draft.scope);
  if (evidence.length !== draft.questionIds.length) throw new Error("Unknown question or incorrect decision scope");
  if (draft.supersedes && !input.decisions.some(d => d.id === draft.supersedes && evidence.every(q => inDecisionScope(d, q)))) {
    throw new Error("Expected active decision for the same question or rule evidence");
  }
  const relatedRules = result.rules!.filter(r => evidence.some(q => q.rule === r.id));
  const decision = stored.parse({ ...draft, evidence, relatedRules, recordedAt: new Date().toISOString(),
    fingerprint: fingerprint(input, draft.scope, [...evidence, ...relatedRules]) });
  writeJson(join(root, "decisions", profile, file), { decision, checksum: hash(JSON.stringify(decision)) });
  return decision;
}
