import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { Project } from "../config.ts";
import { writeJson } from "../files.ts";
import { hash } from "../product/model.ts";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const summary = z.strictObject({ diffId: digest, summary: z.string().trim().min(1).max(2000) });
export const hint = summary.extend({
  repo: z.enum(["frontend", "backend"]), commit: z.string().regex(/^[a-f0-9]{40,64}$/),
  claimIds: z.array(z.string()).min(1),
});
export type Hint = z.infer<typeof hint>;

// No subject, author, branch name or ticket text in the blind reading packet.
export function lookup(root: string, project: Project, ticketIds: string[]) {
  if (project.profile !== "local") throw new Error("Git lookup requires local profile");
  const ids = ticketIds.filter(id => /^[1-9]\d*$/.test(id));
  if (!ids.length) return [];
  const candidates = [];
  for (const repo of ["frontend", "backend"] as const) {
    const dir = project.repositories[repo];
    if (!dir) continue;
    const git = (...args: string[]) => execFileSync("git", ["--no-pager", "--no-optional-locks", ...args], {
      cwd: resolve(root, dir), encoding: "utf8", timeout: 10000, maxBuffer: 512 * 1024,
      stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    });
    try {
      const commits = git("log", "-5", "--no-merges", "--format=%H", "-E",
        "--grep=(^|[^0-9])(" + ids.join("|") + ")([^0-9]|$)", "--").trim().split("\n");
      for (const commit of commits) {
        if (!/^[a-f0-9]{40,64}$/.test(commit)) continue;
        let diff;
        try {
          diff = git("show", "--format=", "--no-color", "--no-ext-diff", "--no-textconv", commit, "--");
        } catch { continue; }
        if (!diff.trim()) continue;
        const diffId = hash(diff);
        const folder = "work/local/git/" + diffId;
        writeJson(join(root, folder, "diff.json"), { diffId, diff });
        candidates.push({ repo, commit, diffId, input: folder + "/diff.json", output: folder + "/summary.json" });
      }
    } catch {
      // Missing history must never block an ADO or mapping result.
    }
  }
  return candidates;
}

export function readSummaries(root: string, candidates: ReturnType<typeof lookup>, claimIds: string[]) {
  return candidates.flatMap(({ repo, commit, diffId, output }) => {
    const path = join(root, output);
    if (!existsSync(path)) return [];
    const item = summary.parse(JSON.parse(readFileSync(path, "utf8")));
    if (item.diffId !== diffId) throw new Error("Mismatched diff summary");
    return [{ ...item, repo, commit, claimIds }];
  });
}

export function saveHints(root: string, taskId: string, hints: Hint[]) {
  const data = z.array(hint).min(1).parse(hints);
  const key = hash(JSON.stringify(data));
  writeJson(join(root, "data/local/git", taskId, key + ".json"), data);
  return key;
}

export function loadHints(root: string, taskId: string, key: string) {
  const path = join(root, "data/local/git", taskId, digest.parse(key) + ".json");
  if (!existsSync(path)) return [];
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (hash(JSON.stringify(data)) !== key) return [];
  return z.array(hint).parse(data);
}
