import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { advanceRun } from "../src/orchestrator/run.ts";
import type { Project } from "../src/config.ts";
import { verbatim, verifyLinks } from "../src/docs/markdown.ts";
import { documentation } from "../src/docs/publish.ts";
import { writeJson } from "../src/files.ts";
import type { Bundle } from "../src/orchestrator/consolidation.ts";
import { execute } from "../src/orchestrator/controller.ts";
import { stableId, type Page } from "../src/product/model.ts";

type Fixture = {
  pages: Record<string, string>;
  observations: Record<string, string>;
  tickets: { id: string; title: string; quote: string; targets: string[];
    shared?: { kind: string; name: string }; gap?: string; ambiguous?: boolean }[];
};

test("shared concepts, workflow, ambiguous links and grid details survive publication across two pages", async t => {
  const root = mkdtempSync(join(tmpdir(), "stabilization-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(".github/skills", join(root, ".github/skills"), { recursive: true });
  const fixture: Fixture = JSON.parse(readFileSync("pilot/stabilization.json", "utf8"));
  const config: Project = { profile: "local", repositories: { frontend: "web" }, csvDelimiter: ",",
    releaseField: "Release", targetRelease: "1.0", adoFields: { additionalEvidence: ["Display / Rules"] } };
  const put = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  for (const [route, code] of Object.entries(fixture.pages)) put("web/src/app" + route + "/page.tsx", code);
  const file = "input/ado/review.csv";
  put(file, ["ID,Work Item Type,Title,Release,Description,Display / Rules", ...fixture.tickets.map(ticket => {
    const quote = '"' + ticket.quote.replaceAll('"', '""') + '"';
    return ticket.id + ',User Story,' + ticket.title + ',1.0,' + (ticket.id === "402" ? "," + quote : quote + ",");
  })].join("\n"));

  const run = (cmd: Parameters<typeof execute>[2], id?: string) => execute(root, "local", cmd, id, undefined, config);
  const ids = new Map<string, string>();
  const ticket = (id: string) => fixture.tickets.find(item => item.id === id)!;
  const claim = (id: string) => "C-" + id + "-rule";
  const issue = "Which node should offer help?";
  const transitions: string[] = [];
  let completed = false;
  for (let step = 0; step < 20; step++) {
    let output = await advanceRun(root, config, step === 0 ? "start" : "continue");
    if (output.action === "new-session" && "stage" in output) {
      transitions.push(output.stage);
      assert.equal((await advanceRun(root, config, "continue")).action, "new-session");
      output = await advanceRun(root, config, "continue", { freshSession: true });
    }
    if ("audit" in output) {
      assert.equal(output.action, "completed-with-gaps");
      assert.equal(output.audit.pending, 0);
      assert.ok("valid" in output.audit && output.audit.valid);
      assert.equal(output.reused, false);
      completed = true;
      break;
    }
    assert.ok("packet" in output);
    const task = output.packet;
    if (step === 0) assert.equal(task.operation, "assess-ado");
    const data = JSON.parse(readFileSync(join(root, task.inputs[0]!.path), "utf8"));
    const result = (items: object) => {
      writeJson(join(root, task.output), { taskId: task.taskId, inputVersion: task.inputVersion,
        references: [task.inputs[0]!.ref], summary: "Synthetic review", questions: [], ...items });
      run("submit", task.taskId);
    };
    if (task.operation === "observe-page") {
      const { page, revision, elements, observations }: Page = data;
      ids.set(page.route, page.id);
      for (const e of elements) ids.set(e.title, e.id);
      const reviewed = elements.map(e => ({
        ...(observations.find(o => o.elementId === e.id) ?? { id: "O-" + e.id, elementId: e.id, source: e.source }),
        behavior: fixture.observations[e.title], evidence: "code-observed",
      }));
      if (page.route === "/details") reviewed.push({ id: "O-details", elementId: page.id, source: page.source + ":2",
        evidence: "code-observed", behavior: fixture.observations[page.route] });
      result({ analysis: { pageId: page.id, revision, title: page.title, terms: [], omitted: [],
        elements: elements.map(({ pageId, ...e }) => e), observations: reviewed } });
    } else if (task.operation === "assess-ado") {
      const { id, title, quote, gap } = ticket(data.targetIds[0]);
      result({ assessments: [{ ticketId: id, relevance: "functional", quality: gap ? "partial" : "sufficient",
        gaps: gap ? [gap] : [], reason: title, evidence: [{ field: "Title", quote: title }],
        claims: [{ id: claim(id), fragmentId: id + (id === "402" ? "/Display%20%2F%20Rules" : "/Description"), kind: "requirement",
          quote, statement: quote, conditions: [], exceptions: [] }] }] });
    } else if (task.operation === "map-requirements") {
      const { id, targets, shared, ambiguous } = ticket(data.claims[0].ticketId);
      result({ mappings: [{ claimId: claim(id), status: ambiguous ? "ambiguous" : "mapped", reason: "Review targets",
        targets: [...targets.map(key => ({ kind: "node", nodeId: ids.get(key) })), ...(shared ? [shared] : [])] }],
        questions: ambiguous ? [{ page: id, rule: claim(id), impact: "medium", question: issue }] : [] });
    } else {
      assert.equal(task.operation, "consolidate");
      const bundle: Bundle = data;
      const shared = Boolean(bundle.applications);
      if (shared) assert.equal(bundle.applications![0]!.nodeIds.length, 2);
      const summary = bundle.nodes[0]!.kind === "workflow" ? "Open details from history and return to history."
        : shared ? "Count display across history and details." : "Review import counts.";
      result({ summary, rules: bundle.claims.map(c => {
        const node = bundle.nodes.find(n => n.id === c.nodeId)!;
        const aspects = node.type === "ColumnDirective" ? ["value", "zero", "null", "empty-string"]
          : node.type === "GridComponent" ? ["empty", "no-matches", "failure"] : node.type === "a" ? ["action"] : [];
        return { id: "R-" + c.ticketId, nodeId: c.nodeId, statement: c.statement, claimIds: [c.id], decisionIds: [],
          observationIds: bundle.observations.filter(o => o.elementId === c.nodeId).map(o => o.id),
          comparison: shared ? "definition" : "consistent", aspects };
      }) });
    }
  }
  assert.ok(completed);
  assert.deepEqual(transitions, ["observe-page", "map-requirements", "consolidate"]);
  const repeat = await advanceRun(root, config, "start", { inputs: [file] });
  assert.ok("audit" in repeat && repeat.reused && repeat.progress.remaining === 0);
  const build = documentation(root, config, "build");
  assert.equal(build.pending, 0);
  assert.equal(build.pages, 2);
  assert.equal(build.openQuestions, 1);
  assert.deepEqual(build.coverage, { complete: 2, partial: 1, unmapped: 1 });
  const doc = (name: string) => readFileSync(join(root, "docs/local", name + ".md"), "utf8");
  const history = doc("pages/" + ids.get("/history"));
  const details = doc("pages/" + ids.get("/details"));
  const concept = doc("concepts/" + stableId("concept", "Count display"));
  const workflow = doc("workflows/" + stableId("workflow", "Review import"));
  const index = doc("requirements-analysis/by-ticket");
  assert.match(history, /Review import counts\.[\s\S]*Пов’язані User Story/);
  assert.ok(history.includes("**Прогалини ADO** · [History](#" + ids.get("History") + ")"));
  assert.doesNotMatch(details, /Прогалини ADO/);
  assert.match(workflow, /Open details from history and return to history\./);
  assert.ok(history.includes(ids.get("/details") + ".md#" + ids.get("/details")));
  assert.ok(details.includes(ids.get("/history") + ".md#" + ids.get("/history")));
  assert.match(history, /History\]\(#.*\n  - \[Count\]/);
  for (const label of ["Нуль", "null", "Порожній рядок", "Немає даних", "Немає збігів", "Помилка завантаження"]) {
    assert.ok(history.includes(label + " · [R-"), label);
  }
  assert.ok(history.includes("Display / Rules"));
  assert.ok(history.includes(ticket("402").quote));
  assert.ok(history.includes(ticket("402").gap!));
  assert.ok(!details.includes(ticket("402").gap!));
  assert.ok(history.includes("Непозначені аспекти** · Завантаження, Відновлення"));
  for (const [name, page] of [["History", history], ["Back", details]] as const) {
    assert.ok(index.includes(".md#" + ids.get(name)));
    assert.ok(page.includes(issue));
    assert.match(page, /Можлива прив’язка.*#ticket-404/);
    assert.match(page, /concepts\/concept-.*#rule-R-401/);
    assert.match(page, /workflows\/workflow-.*#rule-R-403/);
    assert.ok(!page.includes("#rule-R-404"));
  }
  for (const definition of [concept, workflow]) {
    assert.doesNotMatch(definition, /Спостереження з коду|Data Source|Непозначені аспекти|Конфлікти та питання/);
    assert.equal(definition.match(/Застосування · /g)?.length, 2);
    assert.doesNotMatch(definition, /Реалізацію не знайдено|Узгоджується зі спостереженням/);
  }
  assert.equal("valid" in documentation(root, config, "audit"), true);
  assert.ok("reused" in build && build.reused);
  assert.throws(() => documentation(root, { ...config, adoFields: { additionalEvidence: [] } }, "audit"), /Repeat import/);
  const again = documentation(root, config, "build");
  assert.ok("reused" in again && again.reused);

  // A code-only update must reopen observation without reissuing ADO or publishing a preview.
  const before = run("trace", "402");
  put("web/src/app/history/page.tsx", fixture.pages["/history"]!.replace("No data", "No records"));
  const changed = await advanceRun(root, config, "continue");
  assert.ok("stage" in changed && changed.stage === "observe-page" && changed.action === "new-session");
  const code = await advanceRun(root, config, "continue", { freshSession: true });
  assert.ok("packet" in code && code.packet.operation === "observe-page");
  assert.equal(code.preflight, undefined);
  const after = run("trace", "402");
  assert.ok("claims" in before && "claims" in after);
  assert.deepEqual(after.claims.map(c => c.quote), before.claims.map(c => c.quote));
  assert.equal(doc("pages/" + ids.get("/history")), history);
});

test("verbatim evidence preserves whitespace and keeps markup inert", () => {
  const output = verbatim("A  B\nA B\t</pre>[test](fake.md)", true);
  assert.match(output, /A  B\nA B\t/);
  assert.doesNotMatch(output, /<\/pre>\[/);
  assert.equal(verifyLinks(new Map([["test.md", output]])), 0);
});
