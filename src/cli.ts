import { existsSync } from "node:fs";
import { advanceRun } from "./orchestrator/run.ts";
import { diagnoseAdo } from "./ado/diagnostics.ts";
import { documentation } from "./docs/publish.ts";
import { importAdo, ImportStopped, preflightAdo, readArtifact } from "./ado/snapshot.ts";
import { productView } from "./orchestrator/queue.ts";
import { discover, readProduct } from "./product/discover.ts";
import { z } from "zod";
import { loadProject, profileSchema } from "./config.ts";
import { commands, execute } from "./orchestrator/controller.ts";

const usage = [
  "Usage: npm run pipeline -- COMMAND <pilot|local> [ARGUMENTS] [--summary]",
  "Commands: start, continue, build, audit, check-config, import, ado-preflight, ado-diagnostics, ado-audit, context, discover, code-index, product-map, page, " + commands.join(", "),
  "start PROFILE [input/ado/<folder-or-file> ...] [--bundle-size 1|3|5] | continue [PROFILE] [--fresh-session] [--confirm CONFIRMATION_ID]",
  "ado-diagnostics pilot | ado-diagnostics local [input/ado/<folder-or-file> ...]",
  "ado-preflight pilot | ado-preflight local input/ado/<folder-or-file> [...]",
  "import PROFILE [input/ado/<folder-or-file> ...] [--confirm CONFIRMATION_ID]",
  "discover PROFILE | code-index PROFILE | product-map PROFILE | page PROFILE PAGE_ID",
  "extend PROFILE TASK_ID <PAGE_ID|TICKET_ID|frontend/path|backend/path>",
  "node-trace PROFILE NODE_ID | decide PROFILE DECISION_ID | decisions PROFILE",
  "trace PROFILE TICKET_ID | context PROFILE STORY_ID | submit PROFILE TASK_ID [--continue] | retry PROFILE TASK_ID",
].join("\n");

async function run([command, profile, ...args]: string[]) {
  if (!command || command === "--help") return console.log(usage);
  if (command === "continue" && (!profile || profile.startsWith("--"))) {
    if (profile) args.unshift(profile);
    const runs = profileSchema.options.filter(name => existsSync("state/" + name + "/run.json"));
    if (runs.length !== 1) return console.log(JSON.stringify({ action: runs.length ? "profile-required" : "start-required" }));
    profile = runs[0];
  }
  const action = z.enum(["start", "continue", "build", "audit", "check-config", "import", "ado-preflight", "ado-diagnostics", "ado-audit", "context", "discover", "code-index", "product-map", "page", ...commands]).safeParse(command);
  const parsed = profileSchema.safeParse(profile);
  const advance = command === "submit" && args.at(-1) === "--continue";
  if (advance) args.pop();
  const summary = args.at(-1) === "--summary" && commands.some(c => c === command);
  if (summary) args.pop();
  const needsId = command === "node-trace" || command === "decide" || command === "git-lookup" || command === "git-attach" || command === "trace" || command === "submit" || command === "retry" || command === "context" || command === "page";
  if (!action.success || !parsed.success || (command !== "start" && command !== "continue" && command !== "import" && command !== "ado-preflight" && command !== "ado-diagnostics" && args.length !== (command === "extend" ? 2 : needsId ? 1 : 0))) throw new Error(usage);

  if ((action.data === "start" || action.data === "continue") &&
      !existsSync(parsed.data === "local" ? "config/project.local.json" : "pilot/config.json")) {
    return console.log(JSON.stringify({ profile: parsed.data, action: "configuration-required",
      file: parsed.data === "local" ? "config/project.local.json" : "pilot/config.json" }));
  }
  const { config, warnings } = await loadProject(parsed.data);
  if (action.data === "check-config") {
    console.log(`Configuration valid (${config.profile}).`);
    for (const warning of warnings) console.warn(warning);
    return;
  }
  const root = process.cwd();
  if (action.data === "start" || action.data === "continue") {
    let bundleSize: 1 | 3 | 5 = 1;
    if (action.data === "start" && args.includes("--bundle-size")) {
      if (args.indexOf("--bundle-size") !== args.length - 2) throw new Error(usage);
      const size = args.pop();
      args.pop();
      if (size !== "1" && size !== "3" && size !== "5") throw new Error(usage);
      bundleSize = Number(size) as 1 | 3 | 5;
    }
    const freshSession = action.data === "continue" && args[0] === "--fresh-session";
    if (freshSession) args.shift();
    const confirmation = action.data === "continue" && args[0] === "--confirm" ? args[1] : undefined;
    if (action.data === "continue" && args.length && (args.length !== 2 || !confirmation || !/^[a-f0-9]{64}$/.test(confirmation))) {
      throw new Error(usage);
    }
    const result = await advanceRun(root, config, action.data, { freshSession, bundleSize,
      ...(confirmation ? { confirmation } : {}), inputs: action.data === "start" ? args : [] });
    console.log(JSON.stringify({ ...result, ...(action.data === "start" && warnings.length && { warnings }) }));
  } else if (action.data === "build" || action.data === "audit") {
    console.log(JSON.stringify(documentation(root, config, action.data), null, 2));
  } else if (action.data === "discover") {
    console.log(JSON.stringify(await discover(root, config), null, 2));
  } else if (action.data === "code-index") {
    console.log(JSON.stringify(readProduct(root, config.profile), null, 2));
  } else if (action.data === "product-map" || action.data === "page") {
    console.log(JSON.stringify(productView(root, config.profile, args[0]), null, 2));
  } else if (action.data === "ado-diagnostics") {
    console.log(JSON.stringify(diagnoseAdo(root, config, args), null, 2));
  } else if (action.data === "import") {
    let confirmation: string | undefined;
    if (args.includes("--confirm")) {
      if (args.indexOf("--confirm") !== args.length - 2 || !/^[a-f0-9]{64}$/.test(args.at(-1)!)) throw new Error(usage);
      confirmation = args.pop();
      args.pop();
    }
    console.log(JSON.stringify(importAdo(root, config, args, confirmation), null, 2));
  } else if (action.data === "ado-preflight") {
    const report = preflightAdo(root, config, args);
    if (report.status === "blocked") throw new ImportStopped(report);
    console.log(JSON.stringify(report, null, 2));
  } else if (action.data === "ado-audit" || action.data === "context") {
    console.log(JSON.stringify(readArtifact(root, config.profile, args[0]), null, 2));
  } else {
    if (advance && (summary || !existsSync("state/" + config.profile + "/run.json") ||
        config.profile === "local" && existsSync("config/tasks.local.json"))) {
      throw new Error("Use submit PROFILE TASK_ID --continue only in an automatic run without --summary");
    }
    const output = execute(root, config.profile, action.data, args[0], args[1], config);
    if (advance && "id" in output && "status" in output) {
      const { id, status } = output;
      const submitted = { id, status, ...("restoredQuotes" in output && { restoredQuotes: output.restoredQuotes }) };
      try {
        const next = await advanceRun(root, config, "continue");
        console.log(JSON.stringify({ submitted, ...next }));
      } catch (error) {
        // Submission is already durable. Never count an advance failure as a rejected draft.
        console.error(JSON.stringify({ submitted, action: "blocked", error: runError(error), retry: "continue " + config.profile }));
        process.exitCode = 1;
      }
    } else if (summary && "tasks" in output) {
      const { tasks, ...progress } = output;
      const byStatus = Object.fromEntries([...Map.groupBy(tasks, t => t.status)].map(([key, list]) => [key, list.length]));
      const errors = tasks.filter(t => t.error);
      console.log(JSON.stringify({ ...progress, byStatus, errorCount: errors.length, errors: errors.slice(0, 5) }));
    } else {
      console.log(JSON.stringify(output, null, 2));
    }
  }
}

function runError(error: unknown) {
  if (!(error instanceof Error)) return "Pipeline failed";
  if (error instanceof SyntaxError || error instanceof z.ZodError) return "Invalid JSON or snapshot data";
  return "path" in error ? "Cannot read or write an ADO source or snapshot file" : error.message;
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  if (error instanceof ImportStopped) {
    console.error(JSON.stringify(error.report, null, 2));
  } else if (error instanceof Error && "code" in error && error.code === "ENOENT"
    && "path" in error && /(?:pilot[\\/]config|project\.local)\.json$/.test(String(error.path))) {
    console.error(process.argv[3] === "local"
      ? "Copy config/project.example.json to config/project.local.json first."
      : "Missing pilot/config.json.");
  } else if (["import", "ado-preflight", "start", "continue"].includes(process.argv[2]!) && error instanceof Error) {
    console.error(JSON.stringify({ status: "blocked", error: runError(error) }));
  } else if (error instanceof SyntaxError) {
    console.error("Invalid JSON in configuration, manifest or queue.");
  } else if (error instanceof z.ZodError) {
    console.error("Invalid data fields:", error.issues.map(i => i.path.join(".") || i.message).join(", "));
  } else {
    console.error(error instanceof Error ? error.message : "Pipeline failed.");
  }
  process.exitCode = 1;
}
