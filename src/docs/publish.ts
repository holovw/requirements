import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Project } from "../config.ts";
import { hash } from "../product/model.ts";
import { verifyLinks } from "./markdown.ts";
import { render } from "./render.ts";
import { sources } from "./source.ts";

function readTree(dir: string) {
  const files = new Map<string, string>();
  function walk(prefix: string) {
    for (const item of readdirSync(join(dir, prefix), { withFileTypes: true })) {
      const name = prefix + item.name;
      if (item.isDirectory()) walk(name + "/");
      else if (item.isFile()) files.set(name, readFileSync(join(dir, name), "utf8"));
      else throw new Error("Unexpected link or special file in documentation");
    }
  }
  walk("");
  return files;
}

function checkTree(files: Map<string, string>, expected: Map<string, string>) {
  verifyLinks(files);
  for (const [path, text] of expected) {
    if (files.get(path) !== text) throw new Error("Missing, modified or outdated document: " + path);
  }
  for (const name of files.keys()) {
    if (!expected.has(name)) throw new Error("Unexpected file in documentation: " + name);
  }
}

function directory(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) throw new Error("Expected a documentation directory without symlinks");
  return Boolean(info);
}

export function documentation(root: string, config: Project, command: "build" | "audit", requireComplete = false) {
  const profile = config.profile;
  const input = sources(root, config);
  if (requireComplete) {
    const { queue, pending, tickets } = input;
    if (pending.length || !queue.pages.length || queue.records.size !== queue.results.size ||
        [...tickets.values()].some(t => t.status === "included" && !input.assessed.has(t.id))) {
      throw new Error("Incomplete automatic run. Check the queue before publication.");
    }
  }
  const { files, ...stats } = render(input, config);
  const links = verifyLinks(files);
  const relative = "docs/" + profile;
  const summary = { profile, ...stats, documents: files.size, links,
    overview: relative + "/README.md", report: relative + "/requirements-analysis/README.md" };
  const manifest = Object.fromEntries([...files].map(([name, text]) => [name, hash(text)]));
  files.set("manifest.json", JSON.stringify({ format: 1, profile, files: manifest }, null, 2) + "\n");
  const base = join(root, "docs");
  const output = join(root, relative);
  directory(base);
  const exists = directory(output);
  const current = exists ? readTree(output) : new Map<string, string>();
  if (command === "audit") {
    if (!exists) throw new Error("Run build " + profile + " first");
    checkTree(current, files);
    return { ...summary, valid: true };
  }
  if (current.size && [...files].every(([name, text]) => current.get(name) === text) && current.size === files.size) {
    return { ...summary, reused: true };
  }
  if (current.size) {
    const old = JSON.parse(current.get("manifest.json") ?? "null");
    if (old?.format !== 1 || old.profile !== profile || !old.files) throw new Error("Unmanaged documentation directory");
    for (const [name, body] of current) {
      if (name !== "manifest.json" && old.files[name] !== hash(body)) {
        throw new Error("Preserving unrecognized or edited file: " + name);
      }
    }
  }

  // Stage on the same filesystem and keep the last verified tree until readback succeeds.
  mkdirSync(base, { recursive: true });
  const staging = mkdtempSync(join(base, "." + profile + "-"));
  const next = join(staging, "next");
  const previous = join(staging, "previous");
  try {
    for (const [name, body] of files) {
      const file = join(next, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, body);
    }
    checkTree(readTree(next), files);
    if (exists) renameSync(output, previous);
    try {
      renameSync(next, output);
      checkTree(readTree(output), files);
    } catch (error) {
      if (existsSync(output)) renameSync(output, next);
      if (exists) renameSync(previous, output);
      throw error;
    }
  } catch (error) {
    if (!existsSync(previous)) rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  rmSync(staging, { recursive: true, force: true });
  return { ...summary, reused: false };
}
