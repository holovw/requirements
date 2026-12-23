import { documentation } from "./docs/publish.ts";
import { importAdo, readArtifact } from "./ado/snapshot.ts";
import { productView } from "./orchestrator/queue.ts";
import { discover, readProduct } from "./product/discover.ts";
import { z } from "zod";
import { loadProject, profileSchema } from "./config.ts";
import { commands, execute } from "./orchestrator/controller.ts";

const usage = [
  "Usage: npm run pipeline -- COMMAND <pilot|local> [ARGUMENTS] [--summary]",
  "Commands: build, audit, check-config, import, ado-audit, context, discover, code-index, product-map, page, " + commands.join(", "),
  "import pilot | import local input/ado/<folder-or-file> [...]",
  "discover PROFILE | code-index PROFILE | product-map PROFILE | page PROFILE PAGE_ID",
  "extend PROFILE TASK_ID <PAGE_ID|TICKET_ID|frontend/path|backend/path>",
  "node-trace PROFILE NODE_ID | decide PROFILE DECISION_ID | decisions PROFILE",
  "trace PROFILE TICKET_ID | context PROFILE STORY_ID | submit PROFILE TASK_ID | retry PROFILE TASK_ID",
].join("\n");

async function run([command, profile, ...args]: string[]) {
  if (!command || command === "--help") return console.log(usage);
  const action = z.enum(["build", "audit", "check-config", "import", "ado-audit", "context", "discover", "code-index", "product-map", "page", ...commands]).safeParse(command);
  const parsed = profileSchema.safeParse(profile);
  const summary = args.at(-1) === "--summary" && commands.some(c => c === command);
  if (summary) args.pop();
  const needsId = command === "node-trace" || command === "decide" || command === "git-lookup" || command === "git-attach" || command === "trace" || command === "submit" || command === "retry" || command === "context" || command === "page";
  if (!action.success || !parsed.success || (command !== "import" && args.length !== (command === "extend" ? 2 : needsId ? 1 : 0))) throw new Error(usage);

  const { config, warnings } = await loadProject(parsed.data);
  if (action.data === "check-config") {
    console.log(`Configuration valid (${config.profile}).`);
    for (const warning of warnings) console.warn(warning);
    return;
  }
  const root = process.cwd();
  if (action.data === "build" || action.data === "audit") {
    console.log(JSON.stringify(documentation(root, config, action.data), null, 2));
  } else if (action.data === "discover") {
    console.log(JSON.stringify(await discover(root, config), null, 2));
  } else if (action.data === "code-index") {
    console.log(JSON.stringify(readProduct(root, config.profile), null, 2));
  } else if (action.data === "product-map" || action.data === "page") {
    console.log(JSON.stringify(productView(root, config.profile, args[0]), null, 2));
  } else if (action.data === "import") {
    console.log(JSON.stringify(importAdo(root, config, args), null, 2));
  } else if (action.data === "ado-audit" || action.data === "context") {
    console.log(JSON.stringify(readArtifact(root, config.profile, args[0]), null, 2));
  } else {
    const output = execute(root, config.profile, action.data, args[0], args[1], config);
    if (summary && "tasks" in output) {
      const { tasks, ...progress } = output;
      const byStatus = Object.fromEntries([...Map.groupBy(tasks, t => t.status)].map(([key, list]) => [key, list.length]));
      const errors = tasks.filter(t => t.error);
      console.log(JSON.stringify({ ...progress, byStatus, errorCount: errors.length, errors: errors.slice(0, 5) }));
    } else {
      console.log(JSON.stringify(output, null, 2));
    }
  }
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  if (error instanceof Error && "code" in error && error.code === "ENOENT"
    && "path" in error && /(?:pilot[\\/]config|project\.local)\.json$/.test(String(error.path))) {
    console.error(process.argv[3] === "local"
      ? "Copy config/project.example.json to config/project.local.json first."
      : "Missing pilot/config.json.");
  } else if (error instanceof SyntaxError) {
    console.error("Invalid JSON in configuration, manifest or queue.");
  } else if (error instanceof z.ZodError) {
    console.error("Invalid data fields:", error.issues.map(i => i.path.join(".") || i.message).join(", "));
  } else {
    console.error(error instanceof Error ? error.message : "Pipeline failed.");
  }
  process.exitCode = 1;
}
