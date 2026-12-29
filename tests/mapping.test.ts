import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { documentation } from "../src/docs/publish.ts";
import { projectSchema } from "../src/config.ts";
import { validateAssessments } from "../src/ado/assessment.ts";
import { writeJson } from "../src/files.ts";
import { execute } from "../src/orchestrator/controller.ts";
import { loadQueue } from "../src/orchestrator/queue.ts";
import { validateConsolidation } from "../src/orchestrator/consolidation.ts";
import { validateMapping } from "../src/orchestrator/mapping.ts";

const approvedText = 'Reject empty files.\nPreserve "a  b" and "a b".';
const limit = "Accept CSV files up to 10 MB.";
const refresh = "After a successful upload, refresh import history.";
function claim(ticket: string, key: string, quote: string, kind = "requirement") {
  return { id: "C-" + ticket + "-" + key, fragmentId: ticket + (ticket === "201" ? "/Acceptance%20Criteria" : "/Description"),
    quote, statement: quote, kind, conditions: key === "history" ? ["After a successful upload"] : [], exceptions: [] };
}
const claims = [
  claim("201", "limit", limit), claim("201", "history", refresh), claim("301", "limit", limit),
  claim("302", "failure", "Actual: upload fails for a 12 MB CSV.", "defect"),
  claim("302", "expected", "Expected by reporter: accept up to 15 MB.", "reporter-expectation"),
];

test("pilot CLI maps US-201 with separate Bug evidence and reuses claims across code changes", t => {
  const root = mkdtempSync(join(tmpdir(), "mapping-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync("pilot", join(root, "pilot"), { recursive: true });
  cpSync(".github/skills", join(root, ".github/skills"), { recursive: true });
  const cli = (command: string, ...args: string[]) => JSON.parse(execFileSync(process.execPath,
    [resolve("src/cli.ts"), command, "pilot", ...args], { cwd: root, encoding: "utf8" }));
  const read = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
  const imported = cli("import");
  assert.equal(imported.uniqueTickets, 8);
  assert.equal(imported.stories, 4);
  const rawAdo = readFileSync(join(root, "pilot/ado.csv"));
  const rawCode = readFileSync(join(root, "pilot/observations.json"));
  const child = read(imported.path + "/tickets/301.json");
  assert.equal(child.sources[0].rawFields["Product Release"], "");
  assert.equal(child.release.inferredValue, "1.0");
  assert.equal(child.release.basis, "parent-story");
  assert.equal(cli("plan").total, 6);
  for (let i = 0; i < 6; i++) {
    if (i === 5) cli("batch");
    const task = cli("next");
    if (i === 0) {
      const interrupted = cli("plan", "--summary");
      assert.equal(interrupted.action, "resume");
      assert.deepEqual(cli("resume", "--summary"), task);
      assert.deepEqual(cli("status", "--summary").batch, interrupted.batch);
    }
    const data = read(task.inputs[0].path);
    assert.equal(task.operation, "assess-ado");
    const assessments = data.targetIds.map((ticketId: string) => {
      const title = data.tickets.find((ticket: {id: string}) => ticket.id === ticketId).title;
      const items = claims.filter(c => c.id.startsWith("C-" + ticketId + "-"));
      if (ticketId === "202") items.push(claim("202", "timeout", "Session expires after 30 minutes of inactivity."));
      if (ticketId === "203") items.push(claim("203", "xlsx", "Support XLSX uploads."));
      return { ticketId, quality: "partial", relevance: items.length ? "functional" : "context",
        scopeNote: "See release metadata", reason: title, claims: items, gaps: ticketId === "204" ? ["Missing image"] : [],
        evidence: [{ field: "Title", quote: title }] };
    });
    if (task.taskId === "inspect-US-201") {
      for (const [field, value] of [["fragmentId", "301/Description"], ["quote", "20 MB"], ["id", "C-201-history"]] as const) {
        const invalid = structuredClone(assessments);
        invalid[0].claims[0][field] = value;
        assert.throws(() => validateAssessments(data, invalid), /claim/);
      }
      const bug = structuredClone(assessments);
      bug.find((a: {ticketId: string}) => a.ticketId === "302").claims[1].kind = "requirement";
      assert.throws(() => validateAssessments(data, bug), /Bug/);
    }
    writeJson(join(root, task.output), { taskId: task.taskId, inputVersion: task.inputVersion,
      references: [task.inputs[0].ref], summary: "Pilot assessment", questions: [], assessments });
    cli("submit", task.taskId);
  }
  assert.equal(cli("trace", "201").claims[0].mapping, null);
  cli("discover");
  assert.equal(cli("plan").batchReason, "change-session");
  cli("batch");
  for (let i = 0; i < 3; i++) {
    let task = cli("next");
    assert.equal(task.operation, "map-requirements");
    assert.equal(cli("mapping-pages").pages[0].id, "P-01");
    if (task.taskId === "map-US-202") {
      const extended = cli("extend", task.taskId, "P-01");
      assert.notEqual(task.inputVersion, extended.inputVersion);
      assert.deepEqual(cli("resume"), extended);
      task = extended;
    }
    const packet = read(task.inputs[0].path);
    assert.doesNotMatch(JSON.stringify(packet), /20 MB|observations|handler|source|POST/);
    const mappings = packet.claims.map(({id}: {id: string}) => ({
      claimId: id, status: "mapped", reason: "Matches function",
      targets: id === "C-202-timeout" ? [{ kind: "concept", name: "Session" }]
        : id === "C-203-xlsx" ? [{ kind: "planned", name: "XLSX upload" }]
        : [{ kind: "node", nodeId: id.endsWith("-history") ? "E-02" : "E-01" }],
    }));
    const draft = { taskId: task.taskId, inputVersion: task.inputVersion, references: [task.inputs[0].ref],
      questions: [], summary: "Mapping", mappings };
    if (task.taskId === "map-US-201") {
      assert.deepEqual(packet.claims.map((c: {id: string}) => c.id).sort(), claims.map(c => c.id).sort());
      assert.throws(() => validateMapping(packet, { ...draft, mappings: mappings.slice(1) }), /Missing mappings/);
      const bad = structuredClone(draft);
      bad.mappings[0].targets[0].nodeId = "E-99";
      assert.throws(() => validateMapping(packet, bad), /Unknown mapping node/);
      bad.mappings[0].status = "ambiguous";
      assert.throws(() => validateMapping(packet, bad), /Missing mapping question/);
    }
    writeJson(join(root, task.output), draft);
    cli("submit", task.taskId);
  }
  const trace = cli("trace", "201");
  assert.deepEqual(trace.claims.map((c: { mapping: {targets: {nodeId: string}[]} }) =>
    c.mapping.targets[0]!.nodeId), ["E-01", "E-02"]);
  assert.deepEqual(trace.claims[1].conditions, ["After a successful upload"]);
  assert.equal(cli("trace", "301").claims[0].mapping.targets[0].nodeId, "E-01");
  assert.equal(cli("trace", "302").claims[1].kind, "reporter-expectation");
  assert.equal(cli("plan").batchReason, "change-session");
  cli("batch");
  function consolidate(size: number, approved = false) {
    const task = cli("next");
    assert.equal(task.operation, "consolidate");
    const data = read(task.inputs[0].path);
    const base = { taskId: task.taskId, inputVersion: task.inputVersion, summary: data.id === "P-01"
      ? "Імпорт CSV та оновлення історії після успішного завантаження." : data.nodes[0].title,
      references: [task.inputs[0].ref] };
    const ref = { claimIds: [], observationIds: [], decisionIds: [] };
    if (data.id !== "P-01") {
      const c = data.claims[0];
      assert.equal(c.release.scope, c.ticketId === "202" ? "unknown" : "other");
      writeJson(join(root, task.output), { ...base, rules: [{
        ...ref, id: "R-" + c.ticketId, nodeId: data.id, claimIds: [c.id], statement: c.statement, comparison: "not-found",
      }], questions: [{ ...ref, id: "Q-" + c.ticketId, page: data.id, rule: "R-" + c.ticketId, nodeId: data.id,
        impact: "low", kind: "missing", alternatives: [], question: "Where is this implemented?" }] });
    } else {
      assert.equal(data.claims.length, 5);
      assert.match(data.observations[0].behavior, new RegExp(size + " MB"));
      const rules = [
        { ...ref, id: "R-limit", statement: limit, nodeId: "E-01", claimIds: ["C-201-limit", "C-301-limit"],
          observationIds: ["O-1"], comparison: "conflict" },
        { ...ref, id: "R-history", statement: refresh, nodeId: "E-02", claimIds: ["C-201-history"],
          observationIds: ["O-3"], comparison: "consistent" },
      ];
      const common = { ...ref, page: "P-01", nodeId: "E-01", impact: "high", alternatives: [] as string[] };
      if (size === 25) rules[0]!.id = "R-size-renamed";
      const conflict = { ...common, id: "Q-limit", rule: rules[0]!.id, question: "Which limit?", kind: "conflict",
        claimIds: ["C-302-failure", "C-302-expected"], observationIds: ["O-1"],
        alternatives: ["10 MB", "15 MB", size + " MB"] };
      const gap = { ...common, id: "Q-empty", rule: "E-01", question: "Reject empty files?",
        kind: "undocumented", observationIds: ["O-2"] };
      const empty = { ...ref, id: "R-empty", nodeId: "E-01", statement: approvedText,
        comparison: "consistent", observationIds: ["O-2"] };
      const input = loadQueue(root, "pilot", false).consolidation.get(task.taskId)!;
      const check = (draft: unknown) => validateConsolidation(input, draft as Parameters<typeof validateConsolidation>[1]);
      const partial = { ...base, rules, questions: [conflict] };
      if (!approved) {
        assert.throws(() => check(partial), /O-2/);
        assert.throws(() => check({ ...partial, rules: [...rules, empty] }), /normative/);
        assert.throws(() => check({ ...partial, rules: [...rules, { ...empty, claimIds: ["C-302-expected"] }] }), /Bug/);
        writeJson(join(root, task.output), { ...partial, questions: [conflict, gap] });
      } else {
        const decision = data.decisions[0];
        const approvedDraft = { ...partial, rules: [...rules, { ...empty, comparison: decision.changed ? "unclear" : "consistent", decisionIds: [decision.id] }] };
        if (decision.changed) {
          assert.throws(() => check(approvedDraft), /reconsideration/);
          writeJson(join(root, task.output), { ...approvedDraft, questions: [conflict,
            { ...gap, rule: "R-empty", kind: "reconsider", decisionIds: [decision.id] }] });
        } else writeJson(join(root, task.output), approvedDraft);
      }
    }
    cli("submit", task.taskId);
  }
  for (let i = 0; i < 3; i++) consolidate(20);
  assert.equal(cli("plan").action, "done");
  const upload = cli("node-trace", "E-01");
  assert.deepEqual(upload.ticketIds.sort(), ["201", "301", "302"]);
  assert.deepEqual(upload.rules[0].claimIds, ["C-201-limit", "C-301-limit"]);
  assert.equal(upload.observations[0].endpoint, "POST /imports");
  assert.equal(cli("node-trace", "E-02").observations[0].endpoint, "GET /imports");
  assert.equal(cli("trace", "201").rules.length, 2);
  assert.equal(cli("trace", "301").rules[0].id, "R-limit");
  const build = cli("build");
  assert.equal(build.tickets, 8);
  assert.equal(build.rules, 4);
  assert.equal(build.endpoints, 2);
  assert.equal(build.openQuestions, 4);
  assert.equal(build.reused, false);
  const config = projectSchema.parse(read("pilot/config.json"));
  const doc = (file: string) => readFileSync(join(root, "docs/pilot", file), "utf8");
  const page = "pages/P-01.md";
  const byTicket = "requirements-analysis/by-ticket.md";
  const endpoints = doc("requirements-analysis/by-endpoint.md");
  const tickets = doc(byTicket);
  const originalPage = doc(page);
  assert.match(originalPage, /Імпорт CSV та оновлення історії/);
  assert.match(originalPage, /Непозначені аспекти\*\* · Видимість, Права доступу/);
  assert.match(originalPage, /### Data Source & API Integration/);
  assert.doesNotMatch(originalPage, /Не застосовується/);
  assert.match(originalPage, /After a successful upload, refresh import history/);
  for (const text of ["10 MB", "12 MB", "15 MB", "20 MB", "Незадокументована поведінка", "#ticket-201", "#ticket-301", "#ticket-302"]) {
    assert.ok(originalPage.includes(text), text);
  }
  assert.match(endpoints, /GET \/imports[\s\S]*P-01.md#E-02/);
  assert.match(endpoints, /POST \/imports[\s\S]*P-01.md#E-01/);
  const paths = (md: string) => md.split('id="ticket-201"')[1]!.split('<a id="ticket-')[0]!.match(/P-01\.md#rule-[\w-]+/g);
  assert.deepEqual(paths(tickets), ["P-01.md#rule-R-limit", "P-01.md#rule-R-history"]);
  assert.equal(tickets.match(/id="ticket-/g)?.length, 8);
  assert.ok(tickets.includes("unverified-image"));
  assert.match(tickets, /реліз 2\.0/);
  const section = (id: string) => tickets.split('id="ticket-' + id + '"')[1]!.split('<a id="ticket-')[0]!;
  for (const id of ["100", "110", "201", "202", "203", "204", "301", "302"]) assert.ok(section(id));
  assert.match(section("302"), /Bug · стан ADO Active/);
  assert.match(section("302"), /reporter-expectation.*15 MB/);
  assert.doesNotMatch(section("302"), /#rule-/);
  assert.match(section("202"), /реліз невідомий[\s\S]*concepts\/.*#rule-R-202/);
  assert.match(section("203"), /реліз 2\.0[\s\S]*planned\/.*#rule-R-203/);
  assert.match(section("204"), /Без прив’язки[\s\S]*unverified-image/);
  assert.doesNotMatch(originalPage, /#ticket-20[234]|runtime verified/i);
  assert.deepEqual(upload.questions.find((q: {id: string}) => q.id === "Q-limit").alternatives, ["10 MB", "15 MB", "20 MB"]);
  assert.deepEqual(upload.questions.find((q: {id: string}) => q.id === "Q-empty").observationIds, ["O-2"]);
  const baseline = read("state/pilot/queue.json").records;
  assert.equal(cli("import").reused, true);
  assert.equal(cli("discover").reused, true);
  const repeated = cli("plan", "--summary");
  assert.equal(repeated.action, "done");
  assert.equal(repeated.completed, repeated.total);
  assert.deepEqual(read("state/pilot/queue.json").records, baseline);
  assert.equal(cli("build").reused, true);
  assert.equal(cli("audit").valid, true);
  const pathToPage = join(root, "docs/pilot", page);
  writeFileSync(pathToPage, originalPage.replace("#ticket-201", "#ticket-999"));
  assert.throws(() => documentation(root, config, "audit"), /Broken link/);
  assert.throws(() => documentation(root, config, "build"), /edited file/);
  writeFileSync(pathToPage, originalPage);
  const publishedRule = read("state/pilot/queue.json").records.find((r: {id: string}) => r.id === upload.consolidationTask);
  const ruleFile = join(root, "data/pilot/results", publishedRule.id, publishedRule.published + ".json");
  const verified = readFileSync(ruleFile);
  writeFileSync(ruleFile, "{}");
  assert.throws(() => documentation(root, config, "build"), /outdated result/);
  assert.equal(doc(page), originalPage);
  writeFileSync(ruleFile, verified);
  const decision = { profile: "pilot", id: "D-empty", taskId: upload.consolidationTask,
    inputVersion: upload.inputVersion, scope: "E-01", author: "Pilot reviewer",
    questionIds: ["Q-empty"], text: approvedText };
  const path = join(root, "input/pilot/D-empty.json");
  writeJson(path, { ...decision, scope: "E-02" });
  assert.throws(() => execute(root, "pilot", "decide", decision.id), /scope/);
  writeJson(path, decision);
  const saved = cli("decide", decision.id);
  assert.deepEqual(cli("decide", decision.id), saved);
  assert.deepEqual(cli("decisions").history, [saved.decision]);
  assert.equal(cli("node-trace", "E-01").status, "pending");
  assert.throws(() => documentation(root, config, "build"), /outdated result/);
  assert.equal(doc(page), originalPage);
  consolidate(20, true);
  assert.equal(cli("build").openQuestions, 3);
  assert.ok(doc(page).includes("D-empty"));
  assert.equal(doc(page).split(approvedText).length - 1, 2);
  assert.equal(cli("audit").valid, true);
  const empty = cli("node-trace", "E-01").rules[1];
  assert.deepEqual(empty.decisionIds, ["D-empty"]);
  assert.deepEqual(empty.claimIds, []);
  assert.deepEqual(readFileSync(join(root, "pilot/ado.csv")), rawAdo);
  assert.deepEqual(readFileSync(join(root, "pilot/observations.json")), rawCode);
  assert.deepEqual(readFileSync(join(root, imported.path, "raw/pilot/ado.csv")), rawAdo);
  assert.equal(cli("plan").action, "done");
  const unchanged = () => loadQueue(root, "pilot", false).state.records.filter(r => r.id !== "consolidate-P-01");
  const before = unchanged();
  const file = "pilot/observations.json";
  writeFileSync(join(root, file), JSON.stringify(read(file)).replace("20 MB", "25 MB"));
  cli("discover");
  assert.equal(cli("plan").nextOperation, "consolidate");
  assert.deepEqual(unchanged(), before);
  assert.deepEqual(cli("trace", "201").claims, trace.claims);
  consolidate(25, true);
  assert.throws(() => documentation(root, config, "audit"), /outdated document/);
  assert.equal(cli("build").reused, false);
  assert.ok(doc(page).includes("25 MB"));
  assert.deepEqual(paths(doc(byTicket)), paths(tickets));
  assert.equal(cli("audit").valid, true);
  const sizeChange = cli("node-trace", "E-01");
  assert.equal(sizeChange.questions.length, 1);
  assert.deepEqual(sizeChange.questions[0].alternatives, ["10 MB", "15 MB", "25 MB"]);
  assert.equal(sizeChange.rules.find((r: {id: string}) => r.id === "R-empty").statement, approvedText);
  assert.deepEqual(cli("decisions").history, [saved.decision]);
  assert.deepEqual(unchanged(), before);
  assert.equal(sizeChange.rules[0].id, "R-limit");
  assert.equal(sizeChange.questions[0].rule, "R-limit");
  writeFileSync(join(root, file), JSON.stringify(read(file)).replace("zero bytes are rejected", "zero bytes are accepted"));
  cli("discover");
  assert.equal(cli("plan").nextOperation, "consolidate");
  cli("batch");
  consolidate(25, true);
  assert.equal(cli("node-trace", "E-01").questions[1].kind, "reconsider");
  assert.equal(cli("plan").action, "done");
  assert.deepEqual(cli("trace", "201").claims, trace.claims);
  // Upgrade a pre-review queue without rerunning accepted work.
  const legacy = read("state/pilot/queue.json");
  delete legacy.continuity;
  writeJson(join(root, "state/pilot/queue.json"), legacy);
  assert.equal(cli("plan").action, "done");
  assert.deepEqual(read("state/pilot/queue.json").records, legacy.records);
  const oldConcept = cli("trace", "202").rules[0];
  const prior = read("state/pilot/queue.json").continuity.latest[oldConcept.taskId];
  const priorPath = join(root, "data/pilot/results", prior.taskId, prior.digest + ".json");
  const priorBytes = readFileSync(priorPath);
  const priorDocs = doc("concepts/" + oldConcept.nodeId + ".md");
  const oldTitle = read(file);
  writeFileSync(join(root, file), JSON.stringify(oldTitle).replace("Import history", "Import log"));
  cli("discover");
  assert.equal(cli("plan").nextOperation, "map-requirements");
  assert.equal(cli("trace", "201").claims[0].mapping, null);
  assert.throws(() => execute(root, "pilot", "mapping-pages"), /active mapping/);
  writeJson(join(root, file), oldTitle);
  cli("discover");
  writeFileSync(priorPath, "{}");
  const broken = cli("plan").tasks.find((t: {id: string}) => t.id === oldConcept.taskId);
  assert.equal(broken.outdated, true);
  assert.match(broken.error, /missing or modified/);
  for (const action of ["build", "audit"] as const) {
    assert.throws(() => documentation(root, config, action), /outdated result/);
  }
  rmSync(priorPath);
  assert.throws(() => documentation(root, config, "build"), /outdated result/);
  assert.equal(doc("concepts/" + oldConcept.nodeId + ".md"), priorDocs);
  writeFileSync(priorPath, priorBytes);
  assert.equal(cli("plan").action, "done");
  // A disappearing child must keep its own accepted evidence even after its group is replaced.
  const csv = join(root, "pilot/ado.csv");
  const original = readFileSync(csv, "utf8");
  // Reverse logical records, preserving the embedded newline inside the acceptance criteria.
  const [header, ...rows] = original.trimEnd().split(/\r?\n(?=\d+,)/);
  writeFileSync(csv, [header, ...rows.reverse()].join("\n"));
  cli("import");
  assert.equal(cli("plan").action, "done");
  assert.equal(cli("ado-diagnostics").workload.remaining, 0);
  assert.deepEqual(cli("trace", "201").claims, trace.claims);
  writeFileSync(csv, original);
  cli("import");
  assert.equal(cli("plan").action, "done");
  const initial = cli("ado-audit").snapshotId;
  const previous = cli("trace", "301");
  writeFileSync(csv, original.replace(/^301,.*(?:\r?\n|$)/m, ""));
  const candidate = cli("ado-preflight");
  assert.equal(candidate.status, "confirmation-required");
  assert.equal(cli("import", "--confirm", candidate.confirmationId).missingCount, 1);
  assert.equal(cli("plan").missingCount, 1);
  const absent = cli("trace", "301");
  assert.equal(absent.status, "missing-from-export");
  assert.equal(absent.snapshotId, initial);
  assert.deepEqual(absent.claims, previous.claims);
  assert.deepEqual(absent.rules, previous.rules);
  assert.ok(cli("review").groups.some((g: {rule: string}) => g.rule === "missing-from-export"));
  cli("batch");
  const reassess = cli("next");
  assert.equal(reassess.taskId, "inspect-US-201");
  const context = read(reassess.inputs[0].path);
  assert.ok(!context.targetIds.includes("301"));
  const assessments = context.targetIds.map((ticketId: string) => ({
    ticketId, quality: "partial", relevance: "functional", reason: "New assessment", gaps: [],
    claims: claims.filter(c => c.id.startsWith("C-" + ticketId + "-")).reverse()
      .map(c => ({ ...c, id: c.id + "-renamed" })),
    evidence: [{ field: "Title", quote: context.tickets.find((v: {id: string}) => v.id === ticketId).title }],
  }));
  writeJson(join(root, reassess.output), { taskId: reassess.taskId, inputVersion: reassess.inputVersion,
    references: [reassess.inputs[0].ref], summary: "Reassessed", questions: [], assessments });
  cli("submit", reassess.taskId);
  assert.deepEqual(cli("trace", "301"), absent);
  assert.deepEqual(cli("trace", "201").claims.map((c: {id: string}) => c.id).sort(), ["C-201-history", "C-201-limit"]);
  const index = read("state/pilot/queue.json").continuity.tickets["301"];
  const published = join(root, "data/pilot/results", index.assessment.taskId, index.assessment.digest + ".json");
  const bytes = readFileSync(published);
  writeFileSync(published, "{}");
  assert.throws(() => execute(root, "pilot", "trace", "301"), /damaged retained/);
  writeFileSync(published, bytes);
  writeFileSync(csv, original);
  assert.equal(cli("import").missingCount, 0);
  assert.equal(cli("plan").missingCount, 0);
  assert.deepEqual(cli("trace", "301").claims, previous.claims);
  assert.deepEqual(cli("trace", "301").rules, previous.rules);

  // Change a title and rerun the same mapping with a different concept label.
  writeFileSync(csv, original.replace("Session timeout", "Inactive session"));
  cli("import");
  const pending = cli("plan").tasks.filter((r: { status: string }) => r.status === "ready");
  assert.ok(pending.some((r: {id: string}) => r.id === "inspect-US-202"));
  assert.ok(!pending.some((r: {id: string}) => r.id === "inspect-US-201"));
  const renamed = cli("next");
  assert.equal(renamed.taskId, "inspect-US-202");
  const timeout = claim("202", "session", "Session expires after 30 minutes of inactivity.");
  writeJson(join(root, renamed.output), { taskId: renamed.taskId, inputVersion: renamed.inputVersion,
    references: [renamed.inputs[0].ref], summary: "Session", questions: [], assessments: [{
      ticketId: "202", reason: "Session", relevance: "functional", quality: "partial", scopeNote: "Unknown",
      evidence: [{ field: "Title", quote: "Inactive session" }], gaps: [], claims: [timeout] }] });
  cli("submit", renamed.taskId);
  cli("batch");
  const remap = cli("next");
  assert.equal(remap.taskId, "map-US-202");
  assert.equal(remap.previousTargets[0].nodeId, oldConcept.nodeId);
  writeJson(join(root, remap.output), { taskId: remap.taskId, inputVersion: remap.inputVersion,
    references: [remap.inputs[0].ref], summary: "Rename", questions: [],
    mappings: [{ claimId: "C-202-timeout", status: "mapped", reason: "Session",
      targets: [{ kind: "concept", name: "User session" }] }] });
  cli("submit", remap.taskId);
  const current = cli("node-trace", oldConcept.nodeId);
  assert.equal(current.consolidationTask, oldConcept.taskId);
  assert.equal(current.claims[0].id, "C-202-timeout");
  assert.equal(cli("trace", "202").ticketMapping.targets[0].name, "User session");
});
