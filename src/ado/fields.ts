import type { Project } from "../config.ts";
import type { RawRow } from "./csv.ts";

const standard = ["Description", "Acceptance Criteria", "Repro Steps", "System Info", "Resolution", "History"];
const structural = ["ID", "Work Item Type", "Title", "Parent", "State", "Reason",
  "Related", "Related IDs", "Related Work Items"];
const metadata = ["Assigned To", "Tags", "Area Path", "Iteration Path", "Created Date", "Changed Date",
  "Closed Date", "Priority", "Severity"];

export function reservedField(name: string) {
  return structural.includes(name) || standard.includes(name);
}

export function additionalEvidence(config: Project) {
  return [...new Set(["Assumptions", ...(config.adoFields?.additionalEvidence ?? [])])].sort();
}

export function evidenceFields(config: Project, legacy = false) {
  return legacy ? standard : [...standard, ...additionalEvidence(config)];
}

export function columnStats(headers: string[], rows: RawRow[]) {
  return [...new Set(headers)].map(field => {
    let present = 0, filled = 0;
    for (const { rawFields } of rows) {
      if (!Object.hasOwn(rawFields, field)) continue;
      present++;
      if (rawFields[field]!.trim()) filled++;
    }
    return { field, present, filled };
  });
}

export function fieldReport(config: Project, columns: ReturnType<typeof columnStats>, legacy = false) {
  const known = new Set([...structural, ...metadata, ...evidenceFields(config, legacy), config.releaseField]);
  const unknownColumns = columns.filter(c => c.filled && !known.has(c.field));
  const evidenceColumns = (legacy ? [] : additionalEvidence(config)).map(field =>
    columns.find(c => c.field === field) ?? { field, present: 0, filled: 0 });
  return { evidenceColumns, unknownColumns };
}
