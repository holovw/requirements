import { z } from "zod";
import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Profile, Project } from "../config.ts";
import { writeJson } from "../files.ts";
import { counts, parseExport, type Issue } from "./csv.ts";
import { compactTicket, indexTickets, ticketContext, ticketGroups } from "./tickets.ts";

function hash(input: string | Buffer) {
  return createHash("sha256").update(input).digest("hex");
}

function inputFiles(root: string, profile: Profile, args: string[]) {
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
function activate(root: string, profile: Profile, snapshotId: string, ids: string[]) {
  const prior = activeImport(root, profile);
  if (prior?.snapshotId === snapshotId) return prior.missing.length;
  const present = new Set(ids);
  const missing = prior?.missing.filter(item => !present.has(item.id)) ?? [];
  if (prior) {
    const file = join(root, adoDir(profile), "snapshots", prior.snapshotId, "audit.json");
    const audit = JSON.parse(readFileSync(file, "utf8"));
    if (audit.snapshotId !== prior.snapshotId) throw new Error("Invalid previous audit");
    for (const ticket of audit.tickets) {
      if (ticket.status === "included" && !present.has(ticket.id)) {
        missing.push({ id: ticket.id, lastSeen: prior.snapshotId, status: "missing-from-export" });
      }
    }
  }
  writeJson(join(root, adoDir(profile), "current.json"), pointerSchema.parse({ snapshotId, missing }));
  return missing.length;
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

export function analyzeExport(files: {file: string; bytes: Buffer}[], config: Project, snapshotId: string) {
  const { releaseField, targetRelease } = config;
  const path = `${adoDir(config.profile)}/snapshots/${snapshotId}`;
  const issues: Issue[] = [];
  if (!releaseField) issues.push({ code: "release-field-unconfigured" });
  if (!targetRelease) issues.push({ code: "target-release-unconfigured" });
  const parsed = files.map(f => parseExport(f.bytes, f.file, config, issues));
  const rows = parsed.flatMap(p => p.rows);
  const tickets = indexTickets(rows, config, issues);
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
  return { summary, audit, tasks, tickets, groups, issues };
}

export function importAdo(root: string, config: Project, args: string[]) {
  const { profile, csvDelimiter, releaseField, targetRelease } = config;
  const files = inputFiles(root, profile, args).map(file => {
    const bytes = readFileSync(join(root, file));
    return { file, bytes, sha256: hash(bytes) };
  });
  const settings = { format: 3, profile, csvDelimiter, releaseField: releaseField ?? null, targetRelease: targetRelease ?? null };
  const identity = { ...settings, sources: files.map(({ file, sha256 }) => ({ file, sha256 })) };
  const snapshotId = hash(JSON.stringify(identity));
  const dir = adoDir(profile);
  const path = `${dir}/snapshots/${snapshotId}`;
  const destination = join(root, path);
  const manifest = { ...identity, snapshotId };
  if (existsSync(destination)) {
    const audit = readFileSync(join(destination, "audit.json"), "utf8");
    const { issues: _issues, tickets: _tickets, ...summary } = JSON.parse(audit);
    if (summary.snapshotId !== snapshotId || files.some(f =>
      hash(readFileSync(join(destination, "raw", f.file))) !== f.sha256)) {
      throw new Error("Snapshot source integrity check failed");
    }
    const missingCount = activate(root, profile, snapshotId, _tickets.map((t: {id: string}) => t.id));
    return { ...summary, missingCount, reused: true };
  }
  const { summary, audit, tasks, tickets, groups, issues } = analyzeExport(files, config, snapshotId);

  mkdirSync(dirname(destination), { recursive: true });
  const staging = mkdtempSync(join(dirname(destination), ".import-"));
  try {
    for (const { file, bytes } of files) {
      const copy = join(staging, "raw", file);
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, bytes);
    }
    writeJson(join(staging, "manifest.json"), { ...manifest, capturedAt: new Date().toISOString() });
    writeJson(join(staging, "audit.json"), audit);
    const byId = Map.groupBy(issues, issue => issue.ticketId);
    for (const ticket of tickets.values()) {
      writeJson(join(staging, "tickets", ticket.id + ".json"), { snapshotId, ...ticket });
      if (ticket.status === "included") {
        writeJson(join(staging, "context-items", ticket.id + ".json"), compactTicket(ticket, byId));
      }
    }
    for (const [id, group] of groups) {
      const context = ticketContext(tickets.get(id)!, group, tickets, byId);
      const name = (context.storyId ? "story-" : "group-") + id + ".json";
      writeJson(join(staging, "contexts", name), context);
    }
    writeJson(join(staging, "tasks.json"), tasks);
    renameSync(staging, destination);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  const missingCount = activate(root, profile, snapshotId, [...tickets.keys()]);
  return { ...summary, missingCount, reused: false };
}
