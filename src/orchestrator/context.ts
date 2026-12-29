import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { extraTicket } from "../ado/context.ts";
import { compactJson } from "../files.ts";
import type { Task } from "./contracts.ts";

type Source = { revision: string; lines: number; bytes: number };
export type Extra = { ref: string; path: string; revision: string; bytes: number; lines?: number };

// Logical code paths come exclusively from discover. ADO IDs resolve only to compact
// records in the active import. Neither command accepts arbitrary filesystem paths.
export function contextResolver(root: string, product?: string, snapshot?: string) {
  let catalog: Record<string, Source> | undefined;
  function source(path: string) {
    if (!product) return;
    const file = join(root, product, "catalog.json");
    if (!catalog && existsSync(file)) catalog = JSON.parse(readFileSync(file, "utf8"));
    return catalog && Object.hasOwn(catalog, path) ? catalog[path] : undefined;
  }
  function resolve(task: Task, key: string): Extra | undefined {
    if (task.operation === "observe-page") {
      const entry = source(key);
      if (entry) return { ref: "source:" + key, path: key, ...entry };
    }
    if (task.operation === "assess-ado" && snapshot && /^[1-9]\d*$/.test(key)) {
      const path = snapshot + "/context-items/" + key + ".json";
      if (!existsSync(join(root, path))) return;
      const { revision, value } = extraTicket(JSON.parse(readFileSync(join(root, path), "utf8")));
      return { ref: "ticket:" + key, path, revision, bytes: Buffer.byteLength(compactJson(value)) };
    }
  }
  function estimate(task: Task, paths: string[]) {
    let size = 0;
    for (const path of paths) {
      const data = readFileSync(join(root, path), "utf8");
      size += Buffer.byteLength(data);
      if (task.operation === "observe-page") {
        const page = JSON.parse(data);
        for (const file of page.sources) size += source(file)?.bytes ?? 0;
      }
    }
    return size;
  }
  return { resolve, estimate };
}
