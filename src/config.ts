import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { reservedField } from "./ado/fields.ts";
import { z } from "zod";

export const profileSchema = z.enum(["pilot", "local"]);
export type Profile = z.infer<typeof profileSchema>;

const text = z.string().trim().min(1);
const urlTemplate = z.url({ protocol: /^https?$/ }).refine(
  value => value.includes("{id}"),
  "ADO URL must include {id}",
);

const adoFields = z.strictObject({
  additionalEvidence: z.array(text.refine(name => !reservedField(name) && !/[\r\n\0]/.test(name)))
    .refine(names => new Set(names).size === names.length),
}).optional();

const fields = {
  adoFields,
  releaseField: text,
  targetRelease: text,
  adoUrlTemplate: urlTemplate,
  csvDelimiter: z.enum([",", ";", "\t"]),
};

export const projectSchema = z.discriminatedUnion("profile", [
  z.strictObject({ profile: z.literal("pilot"), ...fields }),
  z.strictObject({
    profile: z.literal("local"),
    adoFields,
    releaseField: fields.releaseField.nullish(),
    targetRelease: fields.targetRelease.nullish(),
    adoUrlTemplate: fields.adoUrlTemplate.nullish(),
    csvDelimiter: fields.csvDelimiter,
    repositories: z.strictObject({
      frontend: text.nullish(),
      backend: text.nullish(),
    }),
  }),
]).refine(config => !config.releaseField || (config.releaseField !== "Assumptions" &&
  !config.adoFields?.additionalEvidence.includes(config.releaseField)), {
  path: ["releaseField"], message: "Release and additional evidence fields must be distinct",
});

const configFiles = { pilot: "pilot/config.json", local: "config/project.local.json" };

export async function loadProject(profile: Profile, root = process.cwd()) {
  const file = configFiles[profile];
  const raw = await readFile(resolve(root, file), "utf8");
  const parsed = projectSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    const paths = parsed.error.issues.map(issue => issue.path.join(".") || "root");
    throw new Error(`Invalid fields in ${file}: ${paths.join(", ")}`);
  }
  const config = parsed.data;
  if (config.profile !== profile) throw new Error(`Wrong profile in ${file}`);

  const warnings: string[] = [];
  if (!config.releaseField) warnings.push("Missing releaseField. Release values are unknown.");
  if (!config.targetRelease) warnings.push("Missing targetRelease. Release scope is unknown.");
  if (!config.adoUrlTemplate) warnings.push("Missing adoUrlTemplate. Use ticket IDs without URLs.");
  if (config.profile === "local") {
    for (const repo of ["frontend", "backend"] as const) {
      if (!config.repositories[repo]) warnings.push(`Missing repositories.${repo}.`);
    }
  }
  return { config, warnings };
}

export type Project = z.infer<typeof projectSchema>;
