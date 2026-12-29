import { continuitySchema } from "./continuity.ts";
import { rules, issues } from "./consolidation.ts";
import { mappings } from "./mapping.ts";
import { assessments } from "../ado/assessment.ts";
import { analysisSchema } from "../product/model.ts";
import { z } from "zod";
import { profileSchema } from "../config.ts";

export const skillFiles = {
  consolidate: ".github/skills/consolidate/SKILL.md",
  "map-requirements": ".github/skills/map-requirements/SKILL.md",
  "assess-ado": ".github/skills/assess-ado/SKILL.md",
  "observe-page": ".github/skills/discover-product/SKILL.md",
};
export const instructions = {
  consolidate: `Follow ${skillFiles.consolidate}. Reconcile mapped claims, observations and decisions in both directions.`,
  "map-requirements": `Follow ${skillFiles["map-requirements"]}. Map every claim once. Use only the supplied claims, structural candidates and optional blind diff summaries.`,
  "assess-ado": `Follow ${skillFiles["assess-ado"]}. Assess and extract claims for every targetId once using only ADO. Context tickets are not additional targets.`,
  "inspect-ticket": "Summarize the target story and its ADO context. Preserve conditions, IDs and competing claims. Distinguish the reporter's expectation from a requirement.",
  "observe-page": `Follow ${skillFiles["observe-page"]}. Build the functional hierarchy from code. Review all candidates. Expand through extend when needed. Return structured analysis. Never read ADO or claim runtime verification.`,
  "inspect-code": "Summarize the supplied static observations for this page. Preserve observation IDs and endpoints. Do not infer requirements or runtime verification.",
  compare: "Compare the supplied summaries. Cite both sources. Keep conflicting limits and undocumented behavior separate and ask open questions. Do not choose a winner.",
};

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const version = z.string().regex(/^[0-9a-f]{64}$/);
const text = z.string().trim().min(1);
const unique = (items: string[]) => new Set(items).size === items.length;
const task = z.strictObject({
  id,
  operation: z.enum(["assess-ado", "inspect-ticket", "inspect-code", "observe-page", "compare"]),
  inputs: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/)).refine(unique),
  dependsOn: z.array(id).refine(unique),
});
// Only the queue can construct mapping inputs from verified results.
export type Task = Omit<z.infer<typeof task>, "operation"> & { operation: keyof typeof instructions };

export function orderedTasks(raw: unknown): Task[] {
  const tasks = z.array(task).parse(raw);
  const byId = new Map(tasks.map(t => [t.id, t]));
  if (!unique(tasks.map(t => t.id.toLowerCase()))) throw new Error("Duplicate task ID");
  const visiting = new Set<string>();
  const done = new Set<string>();
  const ordered: Task[] = [];
  function visit(t: Task) {
    if (done.has(t.id)) return;
    if (visiting.has(t.id)) throw new Error(`Cycle at ${t.id}`);
    visiting.add(t.id);
    const validSources = t.operation === "compare"
      ? t.dependsOn.length >= 2 && t.inputs.length === 0
      : t.inputs.length > 0 && t.dependsOn.length === 0;
    if (t.operation === "assess-ado" && (t.inputs.length !== 1 || !/^(story|group)-[1-9]\d*\.json$/.test(t.inputs[0]!))) {
      throw new Error("Expected a single ADO packet");
    }
    if (t.operation === "observe-page" && (t.inputs.length !== 1 || !/^page-[\w-]+\.json$/.test(t.inputs[0]!))) {
      throw new Error("Expected a single page packet");
    }
    if (!validSources) {
      throw new Error(`Invalid inputs or dependencies for ${t.id}`);
    }
    for (const dependency of t.dependsOn) {
      const parent = byId.get(dependency);
      if (!parent) throw new Error(`Missing dependency ${dependency} for ${t.id}`);
      visit(parent);
    }
    visiting.delete(t.id);
    done.add(t.id);
    ordered.push(t);
  }
  tasks.forEach(visit);
  return ordered;
}

const question = z.strictObject({
  page: text, rule: text, impact: z.enum(["low", "medium", "high"]), question: text,
});
export const resultSchema = z.strictObject({
  taskId: id,
  inputVersion: version,
  summary: text,
  references: z.array(text).min(1),
  questions: z.array(question),
});
const consolidated = resultSchema.extend({ rules, questions: issues });
const mappingResult = resultSchema.extend({ mappings });
const pageResult = resultSchema.extend({ analysis: analysisSchema });
const adoResult = resultSchema.extend({ assessments });
export type Result = z.infer<typeof resultSchema> & {
  rules?: z.infer<typeof rules>;
  analysis?: z.infer<typeof analysisSchema>;
  mappings?: z.infer<typeof mappings>;
  assessments?: z.infer<typeof assessments>;
};
export const schemaFor = (operation: Task["operation"]) => {
  if (operation === "consolidate") return consolidated;
  if (operation === "map-requirements") return mappingResult;
  if (operation === "observe-page") return pageResult;
  if (operation === "assess-ado") return adoResult;
  return resultSchema;
};
const formats = new Map(Object.keys(instructions).map(key => [key, z.toJSONSchema(schemaFor(key as Task["operation"]))]));
export const formatFor = (operation: Task["operation"]) => formats.get(operation)!;

const record = z.strictObject({
  id,
  inputVersion: version.nullable(),
  status: z.enum(["blocked", "ready", "running", "completed", "failed"]),
  attempts: z.number().int().nonnegative(),
  error: z.string().optional(),
  published: version.optional(),
  publishedVersion: version.optional(),
  git: z.strictObject({ base: version, key: version }).optional(),
  extra: z.array(text).default([]),
});
export type RecordState = z.infer<typeof record>;

export const batchLimit = 5;
export const batchBytes = 64 * 1024;
export const stateSchema = z.strictObject({
  format: z.literal(1),
  profile: profileSchema,
  records: z.array(record),
  continuity: continuitySchema.optional(),
  adoResults: z.record(version, version).optional(),
  adoLegacy: z.record(version, version).optional(),
  batch: z.strictObject({
    number: z.number().int().positive(),
    operation: z.enum(["assess-ado", "observe-page", "map-requirements", "consolidate"]).optional(),
    bytes: z.number().int().nonnegative().default(0),
    carried: z.strictObject({ bytes: z.number().int().nonnegative(), tasks: z.number().int().nonnegative() }).optional(),
    bundle: z.array(id).min(2).max(batchLimit).optional(),
    started: z.array(id).max(batchLimit),
    completed: z.array(id),
    failed: z.array(id),
  }),
});
export type State = z.infer<typeof stateSchema>;

export function newBatch(number: number): State["batch"] {
  return { number, bytes: 0, started: [], completed: [], failed: [] };
}
