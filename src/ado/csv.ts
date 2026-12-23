import { parse } from "csv-parse/sync";
import type { Project } from "../config.ts";

export type Source = { file: string; row: number };
export type RawRow = Source & { rawFields: Record<string, string> };
export type Issue = { code: string; ticketId?: string; detail?: string; file?: string; row?: number };

function decode(bytes: Buffer, file: string) {
  const bom = bytes.subarray(0, 2).toString("hex");
  const encoding = bom === "fffe" ? "utf-16le" : bom === "feff" ? "utf-16be" : "utf-8";
  let text: string;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${file}: invalid ${encoding} encoding`);
  }
  if (text.includes("\0")) throw new Error(`${file}: unsupported encoding, use UTF-8 or UTF-16 with BOM`);
  return { text, encoding };
}

export function counts(values: string[]) {
  return Object.fromEntries([...Map.groupBy(values, value => value)].map(([key, list]) => [key, list.length]));
}

export function parseExport(bytes: Buffer, file: string, config: Project, issues: Issue[]) {
  const { text, encoding } = decode(bytes, file);
  let records: string[][];
  try {
    records = parse(text, {
      delimiter: config.csvDelimiter, record_delimiter: ["\r\n", "\n", "\r"],
      relax_column_count: true,
    });
  } catch (error) {
    const line = error instanceof Error && "lines" in error ? error.lines : "?";
    throw new Error(`${file}: invalid CSV near line ${line}. Check quotes and csvDelimiter.`);
  }
  const headers = records.shift()?.map(h => h.trim()) ?? [];
  if (headers.some(h => !h) || new Set(headers).size !== headers.length) {
    throw new Error(`${file}: blank or duplicate column names`);
  }
  for (const name of ["ID", "Work Item Type"]) {
    if (!headers.includes(name)) throw new Error(`${file}: missing "${name}". Check headers and csvDelimiter.`);
  }
  for (const name of ["Title", "Parent", "State", "Description", "Acceptance Criteria", "Reason"]) {
    if (!headers.includes(name)) issues.push({ code: "missing-column", file, detail: name });
  }
  const field = config.releaseField;
  if (field && !headers.includes(field)) issues.push({ code: "missing-release-column", file, detail: field });
  const rows: RawRow[] = [];
  for (const [index, cells] of records.entries()) {
    const row = index + 2; // Logical CSV record, including the header and blank records.
    if (cells.every(value => !value.trim())) continue;
    if (cells.length !== headers.length) {
      throw new Error(`${file}, record ${row}: expected ${headers.length} columns, found ${cells.length}`);
    }
    const rawFields = Object.fromEntries(headers.map((name, i) => [name, cells[i]!]));
    rows.push({ file, row, rawFields });
  }
  const report = {
    file, encoding, headers, rows: rows.length,
    byType: counts(rows.map(r => r.rawFields["Work Item Type"]!.trim())),
    releases: field && headers.includes(field) ? counts(rows.map(r => r.rawFields[field]!.trim())) : null,
  };
  return { rows, report };
}
