import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadProject, type Project } from "../src/config.ts";
import { writeJson } from "../src/files.ts";
import { discover, readProduct } from "../src/product/discover.ts";
import { buildIndexes, pageSchema, type Page } from "../src/product/model.ts";
import { nextRoute } from "../src/product/frontend.ts";
import { productView } from "../src/orchestrator/queue.ts";
import { documentation } from "../src/docs/publish.ts";
import { verifyLinks } from "../src/docs/markdown.ts";
import { execute } from "../src/orchestrator/controller.ts";

const local: Project = { profile: "local", repositories: { frontend: "web", backend: "server" }, csvDelimiter: "," };
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "product-discovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function put(path: string, text: string) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  const pagePath = "web/src/app/(data)/imports/[id]/page.tsx";
  put(pagePath, 'import Upload from "@/ui/Upload"; export default () => <main><Upload /></main>');
  put("web/src/ui/Upload.tsx", `
    import { useRecords } from "../queries";
    export default function Upload() {
      useRecords();
      return <form id="upload"><button id="submit" onClick={() => axios.post("/api/Imports")}>Upload</button>
        <a href="/history">History</a><GridComponent><ColumnDirective field="count" headerText="Records" /></GridComponent>
      </form>;
    }`);
  put("web/src/queries.ts", 'export const useRecords = () => useQuery({queryFn: () => apiClient.get(`/api/imports/${id}?token=${token}`)})');
  put("server/ImportsController.cs", `
    [ApiController]
    [Route("api/[controller]")]
    public class ImportsController : ControllerBase {
      [HttpGet("{id:int}")] public string Read(int id) => "demo";
      [HttpPost] public void Upload() {}
    }`);
  put("server/Program.cs", 'app.MapGet("/health", () => "ready"); // app.MapDelete("/ignore", f);');
  return { root, put, pagePath };
}

test("pilot keeps original IDs and separates GET from POST without ADO or repositories", async t => {
  const { root } = fixture(t);
  cpSync("pilot", join(root, "pilot"), { recursive: true });
  const { config } = await loadProject("pilot", root);
  const report = await discover(root, config);
  assert.equal(report.endpoints, 2);
  assert.equal(report.pages[0]?.id, "P-01");
  assert.equal(report.pages[0]?.observations, 3);
  const map = readProduct(root, "pilot");
  assert.deepEqual(map.nodes.map((node: {id:string}) => node.id), ["P-01", "E-01", "E-02"]);
  assert.equal(map.api[0].usages[0].nodeId, "E-02");
  assert.equal(map.api[1].usages[0].nodeId, "E-01");
  assert.equal(map.glossary[0].status, "candidate");
  assert.equal((await discover(root, config)).reused, true);
  assert.throws(() => readProduct(root, "local"), /discover local/);
  assert.throws(() => readProduct(root, "pilot", "../map"), /Invalid/);
  const page = JSON.parse(readFileSync("pilot/observations.json", "utf8"));
  page.observations[0].elementId = "not-known";
  writeJson(join(root, "pilot/observations.json"), page);
  await assert.rejects(discover(root, config), /Unknown observation target/);
  assert.equal(readProduct(root, "pilot", "P-01").observations.length, 3);
});

test("rejects duplicate IDs, cycles, unknown parents, runtime and requirement fields", () => {
  const fixture = JSON.parse(readFileSync("pilot/observations.json", "utf8"));
  const page = pageSchema.parse(fixture);
  assert.throws(() => buildIndexes([page, page], []), /Duplicate/);
  assert.throws(() => pageSchema.parse({ ...page, requirements: [] }));
  assert.throws(() => pageSchema.parse({ ...page, observations: [{ ...page.observations[0], evidence: "runtime" }] }));
  assert.throws(() => pageSchema.parse({ ...page, elements: page.elements.map(e => ({ ...e, parentId: "missing" })) }));
  assert.throws(() => pageSchema.parse({ ...page, elements: page.elements.map(e => ({ ...e, parentId: e.id })) }));
});

test("Next.js route boundaries exclude internal modules and API routes", () => {
  assert.equal(nextRoute("app/page.tsx")?.route, "/");
  assert.equal(nextRoute("src/app/(reports)/[id]/page.tsx")?.route, "/[id]");
  assert.equal(nextRoute("src/pages/users/index.tsx")?.route, "/users");
  assert.equal(nextRoute("pages/_app.tsx")?.kind, "shell");
  assert.equal(nextRoute("app/(reports)/layout.tsx")?.kind, "shell");
  for (const name of ["pages/api/import.ts", "app/api/route.ts", "app/_test/page.tsx", "src/ui/page.tsx"]) {
    assert.equal(nextRoute(name), undefined);
  }
});

test("local analysis links JSX, React Query imports, Axios, .NET and preserves unrelated page revisions", async t => {
  const { root, put } = fixture(t);
  put("web/src/pages/history/index.tsx", 'export default () => <button>History</button>');
  put("web/node_modules/x/pages/test.tsx", "throw new Error()");
  put("web/src/app/layout.tsx", 'export default () => <nav><a href="/history">History</a></nav>');
  const report = await discover(root, local);
  assert.equal(report.pages.length, 3);
  const id = report.pages.find(p => p.route === "/imports/[id]")!.id;
  const history = report.pages.find(p => p.route === "/history")!.id;
  const previous = readProduct(root, "local", history);
  const page = readProduct(root, "local", id);
  const upload = page.elements.find((item: { title: string }) => item.title === "Upload" && "type" in item && item.type === "button");
  const post = page.observations.find((o: {endpoint: string}) => o.endpoint.startsWith("POST"));
  assert.equal(post.elementId, upload.id);
  assert.equal(post.evidence, "static-candidate");
  assert.equal(page.handlerCandidates.length, 2);
  assert.equal(page.sources.includes("frontend/src/queries.ts"), true);
  assert.ok(!JSON.stringify(page).includes("token"));
  assert.ok(!JSON.stringify(page).includes(root));
  const map = readProduct(root, "local");
  assert.equal(map.api.length, 3);
  assert.deepEqual(map.navigation.map((n: { candidates: string[] }) => n.candidates), [[history], [history]]);
  assert.equal(map.api.find((a: {key: string}) => a.key === "get /api/imports/{}").handlerCandidates.length, 1);
  assert.equal(map.api.find((a: {key: string}) => a.key === "get /health").usages.length, 0);
  const control = join(root, "web/src/ui/Upload.tsx");
  writeFileSync(control, readFileSync(control, "utf8").replace(">Upload<", ">Submit<"));
  await discover(root, local);
  const changed = readProduct(root, "local", id);
  assert.notEqual(changed.revision, page.revision);
  assert.equal(changed.elements.find((e: { title: string }) => e.title === "Submit").id, upload.id);
  assert.deepEqual(readProduct(root, "local", history), previous);
});

function reviewPage(page: Page) {
  return {
    title: "Upload", elements: page.elements.map(({ pageId, ...element }) => element),
    omitted: page.observations.map(o => ({ id: o.id, status: "unresolved", reason: "Check consumer" })),
  };
}

test("local queue operates without ADO, validates evidence and invalidates outdated page drafts", async t => {
  const { root, put } = fixture(t);
  await discover(root, local);
  execute(root, "local", "plan");
  const packet = execute(root, "local", "next");
  assert.ok("taskId" in packet);
  assert.equal(packet.operation, "observe-page");
  assert.equal(packet.inputs.length, 1);
  const page = JSON.parse(readFileSync(join(root, packet.inputs[0]!.path), "utf8"));
  const draft = {
    taskId: packet.taskId, inputVersion: packet.inputVersion,
    references: [packet.inputs[0]!.ref], summary: "Import page", questions: [],
    analysis: {
      ...reviewPage(page), pageId: page.page.id, revision: page.revision,
      terms: [{ kind: "concept", term: "Imports", nodeId: page.page.id, source: "frontend/src/queries.ts:1" }],
      observations: [{ id: "O-1", elementId: page.page.id, behavior: "Calls API", source: "ado.csv:2", evidence: "code-observed" }],
    },
  };
  writeJson(join(root, packet.output), draft);
  assert.throws(() => execute(root, "local", "submit", packet.taskId), /listed source/);
  draft.analysis.observations[0]!.source = "frontend/src/queries.ts:1";
  writeJson(join(root, packet.output), draft);
  execute(root, "local", "submit", packet.taskId);
  assert.ok("action" in execute(root, "local", "next"));
  assert.equal(productView(root, "local", page.page.id).analysis.observations[0].id, "O-1");
  assert.equal(productView(root, "local").terms[0].term, "Imports");
  put("web/src/queries.ts", 'export const useRecords = () => fetch(dynamicPath)');
  await discover(root, local);
  const replacement = execute(root, "local", "next");
  assert.ok("taskId" in replacement);
  assert.notEqual(replacement.inputVersion, packet.inputVersion);
  assert.deepEqual(productView(root, "local").terms, []);
  assert.match(readProduct(root, "local", page.page.id).warnings.join(), /Unresolved request/);
});

test("product and ADO coexist without mixing context, including after an invalid discovery", async t => {
  const { root, put } = fixture(t);
  const { importAdo } = await import("../src/ado/snapshot.ts");
  put("input/ado/demo/ado.csv", "ID,Work Item Type,Title,Description\n1,User Story,Private,UniqueAdoMarker");
  importAdo(root, local, ["input/ado/demo"]);
  const report = await discover(root, local);
  const status = execute(root, "local", "plan");
  assert.ok("tasks" in status);
  assert.equal(status.tasks.length, 2);
  const packet = execute(root, "local", "next");
  assert.ok("taskId" in packet);
  assert.equal(packet.operation, "observe-page");
  const input = readFileSync(join(root, packet.inputs[0]!.path), "utf8");
  assert.ok(!input.includes("UniqueAdoMarker"));
  const page = JSON.parse(input);
  writeJson(join(root, packet.output), {
    taskId: packet.taskId, inputVersion: packet.inputVersion, summary: "Candidate",
    questions: [], references: [packet.inputs[0]!.ref],
    analysis: { ...reviewPage(page), pageId: page.page.id, revision: page.revision, observations: [],
      terms: [{ kind: "concept", nodeId: page.page.id, term: "Import", source: "frontend/src/queries.ts:999" }] },
  });
  assert.throws(() => execute(root, "local", "submit", packet.taskId), /Line outside/);
  writeJson(join(root, packet.output), {
    taskId: packet.taskId, inputVersion: packet.inputVersion, summary: "Import page",
    questions: [], references: [packet.inputs[0]!.ref],
    analysis: { ...reviewPage(page), pageId: page.page.id, revision: page.revision, observations: [], terms: [] },
  });
  execute(root, "local", "submit", packet.taskId);
  const pause = execute(root, "local", "next");
  assert.ok("action" in pause && pause.action === "batch");
  assert.equal(pause.batchReason, "change-session");
  const fresh = execute(root, "local", "batch");
  assert.ok("action" in fresh && fresh.action === "next");
  const ticket = execute(root, "local", "next");
  assert.ok("taskId" in ticket && ticket.operation === "assess-ado");
  await assert.rejects(discover(root, { ...local, profile: "local", repositories: { frontend: "server" } }), /No Next.js/);
  assert.ok(report.path.endsWith(readProduct(root, "local").revision));
});

test("ambiguous backend handlers remain candidates and frontend-only runs retain a warning", async t => {
  const { root, put } = fixture(t);
  put("server/Alternate.cs", 'app.MapPost("/api/imports", Save);');
  await discover(root, local);
  const map = readProduct(root, "local");
  const row = map.api.find((r: { key: string }) => r.key === "post /api/imports");
  assert.equal(row.handlerCandidates.length, 2);
  const partial = await discover(root, { ...local, profile: "local", repositories: { frontend: "web" } });
  assert.match(partial.warnings.join(), /Backend not configured/);
  assert.equal(readProduct(root, "local").api[0].handlerCandidates.length, 0);
});

test("only reviewed controls enter the map, including code outside the static import graph", async t => {
  const { root, put, pagePath } = fixture(t);
  put(pagePath, `import { List } from "./shared";
    const History = dynamic(() => import("./History"));
    export default () => <><List/><History/></>`);
  const folder = "web/src/app/(data)/imports/[id]/";
  put(folder + "shared.tsx", 'export const List=()=> <button>Read</button>; export const Other=()=> <button onClick={()=>api.delete("/records")}>Delete</button>');
  put(folder + "History.tsx", 'export default () => <button onClick={()=>api.get("/history")}>Refresh</button>');
  const extra = "frontend/src/app/(data)/imports/[id]/History.tsx";
  const report = await discover(root, local);
  const pageId = report.pages[0]!.id;
  const page = readProduct(root, "local", pageId);
  assert.ok(page.elements.some((el: {title: string}) => el.title === "Delete"));
  assert.ok(!page.sources.includes(extra));
  assert.deepEqual(productView(root, "local").pending, [pageId]);
  assert.equal(productView(root, "local").nodes.length, 0);
  execute(root, "local", "plan");
  const first = execute(root, "local", "next");
  assert.ok("taskId" in first);
  for (const key of ["201", "../web/secret.ts", "frontend/.env", "frontend/missing.ts"]) {
    assert.throws(() => execute(root, "local", "extend", first.taskId, key), /not in/);
  }
  const packet = execute(root, "local", "extend", first.taskId, extra);
  assert.ok("taskId" in packet);
  assert.deepEqual(execute(root, "local", "extend", first.taskId, extra), packet);
  const keep = page.elements.find((el: {title:string}) => el.title === "Read");
  const added = { id: pageId + "-refresh", type: "button", parentId: pageId, title: "Refresh", source: extra + ":1" };
  const source = { id: keep.id, type: "button", title: "Read", parentId: pageId, source: keep.source };
  const draft = {
    taskId: packet.taskId, inputVersion: packet.inputVersion, summary: "Read and refresh",
    references: [...packet.inputs, ...packet.extra].map(i => i.ref), questions: [],
    analysis: {
      pageId, revision: page.revision, title: "History", elements: [source, added],
      observations: [{ id: "O-history", elementId: added.id, endpoint: "GET /history",
        source: added.source, evidence: "code-observed", behavior: "Refresh history" }],
      terms: [], omitted: [...page.elements, ...page.observations]
        .filter(item => item.id !== keep.id)
        .map(item => ({ id: item.id, status: "excluded", reason: "Wrapper or unused export" })),
    },
  };
  writeJson(join(root, packet.output), { ...draft, analysis: { ...draft.analysis, omitted: [] } });
  assert.throws(() => execute(root, "local", "submit", packet.taskId), /Unreviewed candidates/);
  writeJson(join(root, packet.output), draft);
  execute(root, "local", "submit", packet.taskId);
  const map = productView(root, "local");
  assert.deepEqual(map.nodes.map((n: {title:string}) => n.title), ["History", "Read", "Refresh"]);
  assert.deepEqual(map.api.map((a: {key:string}) => a.key), ["get /history"]);
  put(folder + "History.tsx", "export default () => null");
  await discover(root, local);
  assert.deepEqual(productView(root, "local").pending, [pageId]);
});

test("local mapping uses only accepted structure and optional blind Git evidence for ambiguity", async t => {
  const { root, put } = fixture(t);
  const { execFileSync } = await import("node:child_process");
  const { importAdo } = await import("../src/ado/snapshot.ts");
  put("input/ado/demo/a.csv", "ID,Work Item Type,Title,Description\n201,User Story,Upload,PrivateAdoMarker");
  importAdo(root, local, ["input/ado/demo"]);
  await discover(root, local);
  const run = (command: Parameters<typeof execute>[2], id?: string) => execute(root, "local", command, id, undefined, local);
  function next() {
    const packet = run("next");
    assert.ok("taskId" in packet);
    return { ...packet, data: JSON.parse(readFileSync(join(root, packet.inputs[0]!.path), "utf8")),
      draft: { taskId: packet.taskId, inputVersion: packet.inputVersion, summary: "Test",
        references: [packet.inputs[0]!.ref], questions: [] } };
  }
  run("plan");
  const product = next();
  const page = product.data;
  writeJson(join(root, product.output), { ...product.draft, analysis: {
    ...reviewPage(page), pageId: page.page.id, revision: page.revision, terms: [],
    observations: [{ id: "O-1", elementId: page.page.id, behavior: "PrivateCodeMarker",
      source: "frontend/src/queries.ts:1", evidence: "code-observed" }],
  } });
  run("submit", product.taskId);
  run("batch");
  const ado = next();
  const claimId = "C-201-upload";
  writeJson(join(root, ado.output), { ...ado.draft, assessments: [{
    ticketId: "201", quality: "partial", relevance: "functional", reason: "Upload", scopeNote: "Unknown",
    evidence: [{ field: "Title", quote: "Upload" }], gaps: [],
    claims: [{ id: claimId, fragmentId: "201/Description", quote: "PrivateAdoMarker", statement: "Upload",
      kind: "requirement", conditions: [], exceptions: [] }],
  }] });
  run("submit", ado.taskId);
  run("batch");
  const mapping = next();
  assert.equal(mapping.data.candidates[0].title, "Upload");
  assert.doesNotMatch(JSON.stringify(mapping.data), /PrivateCodeMarker|frontend\//);
  const entry = { claimId, status: "mapped", targets: [{ kind: "node", nodeId: page.page.id }], reason: "Upload" };
  writeJson(join(root, mapping.output), { ...mapping.draft, mappings: [entry] });
  assert.throws(() => run("git-lookup", mapping.taskId), /ambiguous/);
  const question = { rule: claimId, page: "201", impact: "medium", question: "Which upload?" };
  const ambiguous = { ...entry, status: "ambiguous", targets: [...entry.targets, { kind: "concept", name: "Upload policy" }] };
  writeJson(join(root, mapping.output), { ...mapping.draft, mappings: [ambiguous], questions: [question] });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: join(root, "web") });
  git("init", "-q");
  assert.deepEqual(run("git-lookup", mapping.taskId), { candidates: [] });
  put("web/demo.txt", "Unrelated change");
  git("add", "demo.txt");
  git("commit", "-qm", "AB#201 PrivateSubject");
  const lookup = run("git-lookup", mapping.taskId);
  assert.ok("candidates" in lookup);
  const diff = lookup.candidates[0]!;
  const content = readFileSync(join(root, diff.input), "utf8");
  assert.match(content, /Unrelated change/);
  assert.doesNotMatch(content, /PrivateSubject|PrivateAdoMarker/);
  writeJson(join(root, diff.output), { diffId: diff.diffId, summary: "Changes a text fixture" });
  const extended = run("git-attach", mapping.taskId);
  assert.ok("taskId" in extended);
  assert.notEqual(extended.inputVersion, mapping.inputVersion);
  assert.deepEqual(run("resume"), extended);
  const draft = { ...mapping.draft, inputVersion: extended.inputVersion, mappings: [ambiguous], questions: [question] };
  writeJson(join(root, extended.output), draft);
  assert.throws(() => run("submit", mapping.taskId), /Compare every/);
  writeJson(join(root, extended.output), { ...draft, mappings: [{ ...ambiguous, git: [
    { diffId: diff.diffId, verdict: "suspicious", reason: "Unrelated to upload" },
  ] }] });
  run("submit", mapping.taskId);
  const status = run("plan");
  assert.ok("action" in status && status.nextOperation === "consolidate" && status.openQuestions === 1);

  const built = documentation(root, local, "build");
  assert.equal(built.pages, 1);
  assert.equal(built.openQuestions, 1);
  assert.equal(built.endpoints, 0);
  const rendered = readFileSync(join(root, "docs/local/pages", page.page.id + ".md"), "utf8");
  assert.match(rendered, /Which upload\?/);
  assert.match(rendered, /PrivateCodeMarker/);
  assert.match(rendered, /Можлива прив’язка.*#ticket-201/);
  assert.equal(built.coverage.unmapped, 1);
  const index = readFileSync(join(root, "docs/local/requirements-analysis/by-ticket.md"), "utf8");
  assert.ok(index.includes("Можлива прив’язка") && index.includes(".md#" + page.page.id));
  assert.ok(index.includes("Upload policy"));
  assert.doesNotMatch(rendered, /PrivateAdoMarker/);
  documentation(root, local, "audit");

  const before = run("trace", "201");
  put("web/src/queries.ts", "export const useRecords = () => null;");
  await discover(root, local);
  run("plan");
  const stale = run("trace", "201");
  assert.ok("ticketMapping" in stale && stale.claims[0]?.mapping === null);
  run("batch");
  const changed = next();
  assert.equal(changed.operation, "observe-page");
  writeJson(join(root, changed.output), { ...changed.draft, analysis: {
    ...reviewPage(changed.data), pageId: page.page.id, revision: changed.data.revision, terms: [], observations: [],
  } });
  run("submit", changed.taskId);
  const reused = run("plan");
  assert.ok("action" in reused && reused.nextOperation === "consolidate");
  assert.deepEqual(run("trace", "201"), before);
});

test("documentation keeps pending, excluded, conflicting and absent IDs separate across profiles", async t => {
  const { root, put } = fixture(t);
  const { importAdo, preflightAdo } = await import("../src/ado/snapshot.ts");
  cpSync(".github/skills", join(root, ".github/skills"), { recursive: true });
  const input = "input/ado/demo.csv";
  const csv = "ID,Work Item Type,Title\n1,Feature,[link](file.md)<b>\n2,Test Case,Other\n3,Task,A\n3,Task,B";
  put(input, csv + "\n4,Feature,Old");
  importAdo(root, local, [input]);
  put(input, csv);
  const snapshot = importAdo(root, local, [input], preflightAdo(root, local, [input]).confirmationId);
  const product = await discover(root, local);
  execute(root, "local", "plan");
  put("docs/pilot/README.md", "Other profile");
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const build = () => documentation(root, local, "build");
  const audit = () => documentation(root, local, "audit");
  assert.throws(audit, /Run build/);
  const summary = build();
  assert.equal(summary.pages, 0);
  assert.equal(summary.missing, 1);
  assert.deepEqual(summary.coverage, { pending: 1, excluded: 1, unmapped: 1 });
  const index = read("docs/local/requirements-analysis/by-ticket.md");
  assert.doesNotMatch(index, /https?:|<b>|\]\(file.md\)/);
  assert.match(index, /unsupported-type/);
  assert.match(index, /ticket-4"[\s\S]*missing-from-export/);
  assert.equal(read("docs/pilot/README.md"), "Other profile");
  assert.match(read("docs/local/requirements-analysis/README.md"), /Сторінки без прийнятого аналізу/);
  audit();
  const file = snapshot.path + "/audit.json";
  const original = read(file);
  put(file, JSON.stringify({ ...JSON.parse(original), issues: [] }));
  assert.throws(audit, /Inconsistent ADO/);
  put(file, original);
  const map = product.path + "/map.json";
  const source = read(map);
  put(map, JSON.stringify({ ...JSON.parse(source), warnings: ["Unexpected change"] }));
  assert.throws(build, /Product snapshot/);
  put(map, source);
  const candidate = product.path + "/page-" + product.pages[0]!.id + ".json";
  const originalPage = read(candidate);
  assert.ok(JSON.parse(originalPage).handlerCandidates.length);
  put(candidate, JSON.stringify({ ...JSON.parse(originalPage), handlerCandidates: [] }));
  assert.throws(audit, /handler candidates/);
  assert.throws(build, /handler candidates/);
  put(candidate, originalPage);
  put("docs/local/notes.md", "Keep");
  assert.throws(build, /unrecognized/);
  assert.equal(read("docs/local/notes.md"), "Keep");
  put(snapshot.path + "/raw/" + input, "modified");
  assert.throws(build, /Damaged CSV/);
  assert.equal(read("docs/local/requirements-analysis/by-ticket.md"), index);
});

test("documentation rejects duplicate anchors and missing destinations", () => {
  const anchor = '<a id="page"></a>';
  assert.throws(() => verifyLinks(new Map([["a.md", anchor + anchor]])), /Duplicate anchor/);
  assert.throws(() => verifyLinks(new Map([["a.md", "[link](b.md#page)"]])), /Broken link/);
});
