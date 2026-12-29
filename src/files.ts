import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function compactJson(value: unknown) {
  return JSON.stringify(value) + "\n";
}

export function writeJson(path: string, value: unknown, compact = false) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + "." + randomUUID() + ".tmp";
  writeFileSync(temp, compact ? compactJson(value) : JSON.stringify(value, null, 2) + "\n", "utf8");
  renameSync(temp, path);
}

