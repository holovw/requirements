import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Profile, Project } from "../config.ts";
import { writeJson } from "../files.ts";
import { backendRoutes } from "./backend.ts";
import { buildIndexes, hash, pageSchema, routeKey, type Handler, type Page } from "./model.ts";

const skip = new Set(["node_modules", "dist", "build", "out", "coverage", "bin", "obj", "__tests__", "storybook-static"]);

function sources(root: string, extension: RegExp) {
  const files = new Map<string, string>();
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error("Configured product repository does not exist");
  function scan(folder: string) {
    for (const item of readdirSync(join(root, folder), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (item.name.startsWith(".") || item.isSymbolicLink() || skip.has(item.name)) continue;
      const file = folder + item.name;
      if (item.isDirectory()) scan(file + "/");
      if (item.isFile() && extension.test(file) && !/\.(?:test|spec|stories|d)\.[jt]sx?$/.test(file)) {
        files.set(file, readFileSync(join(root, file), "utf8"));
      }
    }
  }
  scan("");
  return files;
}

export function currentProduct(root: string, profile: Profile) {
  const base = `data/${profile}/product`;
  const path = join(root, base, "current.json");
  if (!existsSync(path)) return;
  const { revision } = JSON.parse(readFileSync(path, "utf8"));
  if (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision)) throw new Error("Invalid product revision");
  return base + "/snapshots/" + revision;
}

export function readProduct(root: string, profile: Profile, pageId?: string) {
  const snapshot = currentProduct(root, profile);
  if (!snapshot) throw new Error(`Run discover ${profile} first`);
  if (pageId !== undefined && !/^[A-Za-z0-9][\w-]*$/.test(pageId)) throw new Error("Invalid page ID");
  const path = join(root, snapshot, pageId ? "page-" + pageId + ".json" : "map.json");
  if (!existsSync(path)) throw new Error("Unknown product page");
  return JSON.parse(readFileSync(path, "utf8"));
}

export function observationTasks(pages: Page[]) {
  return pages.map(({ page }) => ({
    id: "observe-" + page.id, operation: "observe-page", inputs: ["page-" + page.id + ".json"], dependsOn: [],
  }));
}

export async function discover(root: string, config: Project) {
  const pages: Page[] = [];
  const catalog = new Map<string, { revision: string; lines: number; bytes: number }>();
  const handlers: Handler[] = [];
  const warnings: string[] = [];
  if (config.profile === "pilot") {
    const page = pageSchema.parse(JSON.parse(readFileSync(join(root, "pilot/observations.json"), "utf8")));
    if (!page.synthetic) throw new Error("Expected synthetic pilot observations");
    pages.push(page);
  } else {
    const { frontend, backend } = config.repositories;
    if (!frontend) throw new Error("Set repositories.frontend to a Next.js project root");
    function countLines(file: string, content: string) {
      catalog.set(file, { revision: hash(content), lines: content.split(/\r\n?|\n/).length, bytes: Buffer.byteLength(content) });
    }
    if (backend) {
      for (const [file, content] of sources(resolve(root, backend), /\.cs$/i)) {
        countLines("backend/" + file, content);
        handlers.push(...backendRoutes(file, content));
      }
      if (!handlers.length) warnings.push("No supported backend routes found");
    } else warnings.push("Backend not configured. API matching is unavailable.");
    const { frontendPages } = await import("./frontend.ts");
    const files = sources(resolve(root, frontend), /\.[jt]sx?$/);
    for (const [file, code] of files) countLines("frontend/" + file, code);
    pages.push(...frontendPages(files, handlers));
    for (const page of pages) {
      page.lineCounts = Object.fromEntries(page.sources.map(path => [path, catalog.get(path)!.lines]));
    }
    if (!pages.some(p => p.page.kind === "page")) throw new Error("No Next.js pages found. Check repositories.frontend");
  }
  const indexes = buildIndexes(pages, handlers);
  const profile = config.profile;
  const revision = hash(JSON.stringify({ profile, pages, indexes, warnings, catalog: [...catalog] }));
  const path = `data/${profile}/product/snapshots/${revision}`;
  const target = join(root, path);
  const reused = existsSync(target);
  if (!reused) {
    mkdirSync(dirname(target), { recursive: true });
    const staging = mkdtempSync(join(dirname(target), ".discover-"));
    try {
      writeJson(join(staging, "catalog.json"), Object.fromEntries(catalog));
      writeJson(join(staging, "map.json"), {
        revision, profile, warnings, stage: profile === "pilot" ? "fixture" : "candidates", ...indexes,
      });
      for (const page of pages) {
        const keys = new Set(page.observations.flatMap(o => o.endpoint ? [routeKey(o.endpoint)] : []));
        const handlerCandidates = handlers.filter(h => keys.has(routeKey(h.endpoint)));
        writeJson(join(staging, "page-" + page.page.id + ".json"), { ...page, handlerCandidates });
      }
      writeJson(join(staging, "tasks.json"), observationTasks(pages));
      renameSync(staging, target);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }
  writeJson(join(root, "data", profile, "product/current.json"), { revision });
  return {
    profile, path, reused, pages: pages.map(p => ({ id: p.page.id, kind: p.page.kind, route: p.page.route,
      elements: p.elements.length, observations: p.observations.length, warnings: p.warnings.length })),
    endpoints: indexes.api.length, warnings,
  };
}
