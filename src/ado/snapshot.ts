import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Profile, Project } from "../config.ts";
import { writeJson } from "../files.ts";
import { additionalEvidence, columnStats, fieldReport } from "./fields.ts";
import { counts, parseExport, type Issue } from "./csv.ts";
import { compactTicket, indexTickets, ticketContext, ticketGroups } from "./tickets.ts";

function hash(input: string | Buffer) {
  return createHash("sha256").update(input).digest("hex");
}

export function inputFiles(root: string, profile: Profile, args: string[]) {
  if (profile === "pilot") {
    if (args.length) throw new Error("pilot reads only pilot/ado.csv");
    return ["pilot/ado.csv"];
  }
  if (!args.length) throw new Error("Specify a directory or CSV files inside input/ado/");
  const base = resolve(root, "input/ado");
  const files = new Set<string>();
  for (const arg of args) {
    const path = resolve(root, arg);
    if (!(path === base || path.startsWith(base + sep)) || !existsSync(path) || realpathSync(path) !== resolve(realpathSync(root), relative(root, path))) {
      throw new Error("Expected an existing path inside input/ado/ without symlinks");
    }
    const candidates = lstatSync(path).isDirectory()
      ? readdirSync(path).filter(f => /\.csv$/i.test(f)).map(f => join(path, f)) : [path];
    if (!candidates.length) throw new Error("No CSV files in the supplied directory");
    for (const name of candidates) {
      if (!/\.csv$/i.test(name) || !lstatSync(name).isFile()) throw new Error("Expected regular CSV files");
      files.add(relative(root, name).split(sep).join("/"));
    }
  }
  return [...files].sort();
}

function adoDir(profile: Profile) {
  return `data/${profile}/ado`;
}

const version = z.string().regex(/^[a-f0-9]{64}$/);
const pointerSchema = z.strictObject({
  snapshotId: version,
  missing: z.array(z.strictObject({
    id: z.string().regex(/^[1-9]\d*$/), lastSeen: version,
    status: z.literal("missing-from-export"),
  })).default([]),
});

export function activeImport(root: string, profile: Profile) {
  const pointer = join(root, adoDir(profile), "current.json");
  if (!existsSync(pointer)) return undefined;
  return pointerSchema.parse(JSON.parse(readFileSync(pointer, "utf8")));
}

export function currentSnapshot(root: string, profile: Profile) {
  const active = activeImport(root, profile);
  if (active) return `${adoDir(profile)}/snapshots/${active.snapshotId}`;
}

// This is a transition, not a property of an immutable snapshot. Reusing an
// older export must run the same comparison as publishing a new one.
export function compareImport(root: string, profile: Profile, ids: string[], prior = activeImport(root, profile)) {
  const present = new Set(ids);
  const missing = prior?.missing.filter(item => !present.has(item.id)) ?? [];
  const inherited = missing.length;
  const previous = new Set<string>();
  const included = new Set<string>();
  if (prior) {
    const file = join(root, adoDir(profile), "snapshots", prior.snapshotId, "audit.json");
    const audit = JSON.parse(readFileSync(file, "utf8"));
    if (audit.snapshotId !== prior.snapshotId || audit.tickets.length !== audit.uniqueTickets) {
      throw new Error("Invalid previous audit");
    }
    for (const ticket of audit.tickets) {
      if (!/^[1-9]\d*$/.test(ticket.id) || previous.has(ticket.id)) throw new Error("Invalid previous audit");
      previous.add(ticket.id);
      if (ticket.status === "included") included.add(ticket.id);
      if (ticket.status === "included" && !present.has(ticket.id)) {
        missing.push({ id: ticket.id, lastSeen: prior.snapshotId, status: "missing-from-export" });
      }
    }
    if (included.size !== audit.assignedTickets) throw new Error("Invalid previous audit");
  }
  return { prior, missing, inherited, previous, included };
}

export function readArtifact(root: string, profile: Profile, storyId?: string) {
  const snapshot = currentSnapshot(root, profile);
  if (!snapshot) throw new Error(`Run import ${profile} first`);
  if (storyId !== undefined && !/^[1-9]\d*$/.test(storyId)) throw new Error("Expected a numeric Story ID");
  const path = join(root, snapshot, storyId ? `contexts/story-${storyId}.json` : "audit.json");
  if (!existsSync(path)) throw new Error(storyId ? "No unambiguous User Story for this ID" : "Missing audit report");
  const data = JSON.parse(readFileSync(path, "utf8"));
  return storyId === undefined ? { ...data, missing: activeImport(root, profile)!.missing } : data;
}

export function analyzeExport(files: {file: string; bytes: Buffer}[], config: Project, snapshotId: string, legacy = false) {
  const { releaseField, targetRelease } = config;
  const path = `${adoDir(config.profile)}/snapshots/${snapshotId}`;
  const issues: Issue[] = [];
  if (!releaseField) issues.push({ code: "release-field-unconfigured" });
  if (!targetRelease) issues.push({ code: "target-release-unconfigured" });
  const parsed = files.map(f => parseExport(f.bytes, f.file, config, issues));
  const rows = parsed.flatMap(p => p.rows);
  const columns = columnStats(parsed.flatMap(p => p.report.headers), rows);
  const fields = fieldReport(config, columns, legacy);
  if (!legacy) {
    for (const { field } of fields.unknownColumns) issues.push({ code: "unknown-nonempty-column", detail: field });
    for (const { field, present } of fields.evidenceColumns) {
      if (!present && field !== "Assumptions") issues.push({ code: "missing-evidence-column", detail: field });
    }
  }
  const tickets = indexTickets(rows, config, issues, legacy);
  if (!tickets.size) throw new Error("No valid ticket IDs. Check the export before replacing the active snapshot.");
  const values = [...tickets.values()];
  const stories = values.filter(t => t.type === "User Story" && t.status === "included");
  const groups = ticketGroups(tickets);
  const owners = new Map<string, string>();
  const tasks = Array.from(groups, ([id, group]) => {
    const story = tickets.get(id)!.type === "User Story";
    const taskId = (story ? "inspect-US-" : "inspect-item-") + id;
    for (const t of group) owners.set(t.id, taskId);
    return { id: taskId, operation: "assess-ado", inputs: [(story ? "story-" : "group-") + id + ".json"], dependsOn: [] };
  });
  const summary = {
    ...(legacy ? {} : fields),
    assignedTickets: owners.size, analysisTasks: tasks.length,
    snapshotId, path, files: parsed.map(p => p.report),
    rows: rows.length, uniqueTickets: tickets.size, stories: stories.length,
    byStatus: counts(values.map(t => t.status)),
    byScope: counts(values.filter(t => t.status === "included").map(t => t.release.scope)),
    issueCounts: counts(issues.map(i => i.code)),
  };
  const audit = {
    ...summary, issues,
    tickets: values.map(t => ({ id: t.id, type: t.type, status: t.status, release: t.release, taskId: owners.get(t.id) ?? null })),
  };
  return { summary, audit, tasks, tickets, groups, issues, columns, fields };
}

export function exportInputs(root: string, config: Project, args: string[], legacy = false) {
  const { profile, csvDelimiter, releaseField, targetRelease } = config;
  const files = inputFiles(root, profile, args).map(file => {
    const bytes = readFileSync(join(root, file));
    return { file, bytes, sha256: hash(bytes) };
  });
  const settings = { format: legacy ? 3 : 4, profile, csvDelimiter,
    releaseField: releaseField ?? null, targetRelease: targetRelease ?? null,
    ...(legacy ? {} : { additionalEvidence: additionalEvidence(config) }) };
  const identity = { ...settings, sources: files.map(({ file, sha256 }) => ({ file, sha256 })) };
  const snapshotId = hash(JSON.stringify(identity));
  return { files, identity, snapshotId };
}

type Analysis = ReturnType<typeof analyzeExport>;
type Inputs = ReturnType<typeof exportInputs>;

// Rebuild the expected files from source for both cached and fresh candidates.
function* artifacts({ summary, audit, tasks, tickets, groups, issues }: Analysis) {
  yield ["audit.json", audit] as const;
  yield ["tasks.json", tasks] as const;
  const byId = Map.groupBy(issues, issue => issue.ticketId);
  for (const ticket of tickets.values()) {
    yield ["tickets/" + ticket.id + ".json", { snapshotId: summary.snapshotId, ...ticket }] as const;
    if (ticket.status === "included") {
      yield ["context-items/" + ticket.id + ".json", compactTicket(ticket, byId)] as const;
    }
  }
  for (const [id, group] of groups) {
    const context = ticketContext(tickets.get(id)!, group, tickets, byId);
    yield ["contexts/" + (context.storyId ? "story-" : "group-") + id + ".json", context] as const;
  }
}

function verifyCandidate(dir: string, inputs: Inputs, analysis: Analysis) {
  const { capturedAt, ...manifest } = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  if (!isDeepStrictEqual(manifest, { ...inputs.identity, snapshotId: inputs.snapshotId }) ||
      inputs.files.some(f => hash(readFileSync(join(dir, "raw", f.file))) !== f.sha256)) {
    throw new Error("Snapshot source integrity check failed");
  }
  for (const [name, value] of artifacts(analysis)) {
    if (readFileSync(join(dir, name), "utf8") !== JSON.stringify(value, null, 2) + "\n") {
      throw new Error("Snapshot artifact integrity check failed: " + name);
    }
  }
}

function stageCandidate(destination: string, inputs: Inputs, analysis: Analysis) {
  mkdirSync(dirname(destination), { recursive: true });
  const staging = mkdtempSync(join(dirname(destination), ".import-"));
  try {
    for (const { file, bytes } of inputs.files) {
      const copy = join(staging, "raw", file);
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, bytes);
    }
    writeJson(join(staging, "manifest.json"), {
      ...inputs.identity, snapshotId: inputs.snapshotId, capturedAt: new Date().toISOString(),
    });
    for (const [name, value] of artifacts(analysis)) writeJson(join(staging, name), value);
    verifyCandidate(staging, inputs, analysis);
    renameSync(staging, destination);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function prepareImport(root: string, config: Project, args: string[]) {
  const inputs = exportInputs(root, config, args);
  const { snapshotId } = inputs;
  const analysis = analyzeExport(inputs.files, config, snapshotId);
  const { summary, tickets } = analysis;
  const destination = join(root, summary.path);
  const reused = existsSync(destination);
  if (reused) verifyCandidate(destination, inputs, analysis);
  const { prior, missing, inherited, included } = compareImport(root, config.profile, [...tickets.keys()]);
  const newlyMissing = missing.length - inherited;
  let noLongerIncluded = 0;
  const before = new Set<string>();
  const after = new Set<string>();
  // Compare only surviving targets. A removed ticket is already covered by missing.
  if (prior && prior.snapshotId !== snapshotId) {
    const base = join(root, adoDir(config.profile), "snapshots", prior.snapshotId, "context-items");
    for (const id of included) {
      const ticket = tickets.get(id);
      if (!ticket) continue;
      if (ticket.status !== "included") { noLongerIncluded++; continue; }
      const old = JSON.parse(readFileSync(join(base, id + ".json"), "utf8"));
      if (old.id !== id) throw new Error("Invalid previous context");
      if (old.title) before.add("Title");
      if (ticket.title) after.add("Title");
      for (const f of old.fragments) before.add(f.field);
      for (const f of ticket.fragments) after.add(f.field);
    }
  }
  const lostFields = [...before].filter(field => !after.has(field)).sort();
  const reasons: string[] = [];
  if (newlyMissing) reasons.push("newly-missing");
  if (noLongerIncluded) reasons.push("no-longer-included");
  if (lostFields.length) reasons.push("lost-evidence-fields");
  if (!summary.assignedTickets) reasons.push("no-included-tickets");
  const status = !summary.assignedTickets ? "blocked" : reasons.length ? "confirmation-required"
    : analysis.issues.length || inherited ? "ready-with-warnings" : "ready";
  const confirmationId = status === "confirmation-required"
    ? hash(JSON.stringify({ policy: 1, snapshotId, prior, reasons, lostFields, noLongerIncluded })) : undefined;
  const report = {
    ...analysis.fields, status, snapshotId, activeSnapshotId: prior?.snapshotId ?? null, confirmationId, reasons,
    previousIncluded: included.size, assignedTickets: summary.assignedTickets, analysisTasks: summary.analysisTasks,
    newlyMissing, inherited, missingCount: missing.length, noLongerIncluded, lostFields, issueCounts: summary.issueCounts,
  };
  return { inputs, analysis, destination, reused, prior, missing, report };
}

export function preflightAdo(root: string, config: Project, args: string[]) {
  return prepareImport(root, config, args).report;
}

export class ImportStopped extends Error {
  report: ReturnType<typeof preflightAdo>;
  constructor(report: ReturnType<typeof preflightAdo>) {
    super(report.status);
    this.report = report;
  }
}

export function importAdo(root: string, config: Project, args: string[], confirmation?: string) {
  const { inputs, analysis, destination, reused, prior, missing, report } = prepareImport(root, config, args);
  if (report.status === "blocked") throw new ImportStopped(report);
  if (confirmation !== undefined && confirmation !== report.confirmationId) {
    throw new Error("Stale or unexpected confirmation. Repeat ado-preflight.");
  }
  if (!reused) stageCandidate(destination, inputs, analysis);
  if (report.confirmationId && !confirmation) throw new ImportStopped(report);
  if (!isDeepStrictEqual(prior, activeImport(root, config.profile))) {
    throw new Error("Active snapshot changed. Repeat ado-preflight.");
  }
  if (prior?.snapshotId !== inputs.snapshotId) {
    writeJson(join(root, adoDir(config.profile), "current.json"),
      pointerSchema.parse({ snapshotId: inputs.snapshotId, missing }));
  }
  return { ...analysis.summary, missingCount: missing.length, reused, activated: true, preflight: report.status,
    confirmed: confirmation !== undefined };
}
