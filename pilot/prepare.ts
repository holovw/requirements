import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// Package only runtime inputs. A workspace may also contain confidential exports,
// local settings, completed work and examples that disclose the expected answers.
const files = [
  ".nvmrc", "package-lock.json", "pilot/ado.csv", "pilot/config.json",
  ...["orchestrator", "assess-ado", "discover-product", "map-requirements", "consolidate"]
    .map(name => ".github/skills/" + name + "/SKILL.md"),
  ...[
    "cli", "config", "files",
    "ado/assessment", "ado/context", "ado/csv", "ado/diagnostics", "ado/fields", "ado/markdown", "ado/snapshot", "ado/tickets",
    "docs/markdown", "docs/model", "docs/pages", "docs/publish", "docs/render", "docs/source",
    "orchestrator/aspects", "orchestrator/consolidation", "orchestrator/context", "orchestrator/continuity",
    "orchestrator/contracts", "orchestrator/controller", "orchestrator/decisions", "orchestrator/git",
    "orchestrator/bundle", "orchestrator/run", "orchestrator/mapping", "orchestrator/queue", "product/backend", "product/discover",
    "product/frontend", "product/model",
  ].map(name => "src/" + name + ".ts"),
];

mkdirSync("reports", { recursive: true });
const folder = mkdtempSync("reports/copilot-pilot-");
const runner = join(folder, "runner");
function copy(source: string, target: string) {
  if (!lstatSync(source).isFile()) throw new Error("Expected a regular file: " + source);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}
for (const file of files) copy(file, join(runner, file));
copy("pilot/copilot-run.md", join(folder, "START-HERE.md"));
copy("pilot/observations.json", join(folder, "after-ado/observations.json"));
copy("pilot/copilot-instructions.md", join(runner, ".github/copilot-instructions.md"));

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
pkg.scripts = { pipeline: pkg.scripts.pipeline };
writeFileSync(join(runner, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
console.log(folder);
