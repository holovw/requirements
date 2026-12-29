import { strict as assert } from "node:assert";
import { test } from "node:test";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { writeJson } from "../src/files.ts";
import { validateConsolidation, type Bundle } from "../src/orchestrator/consolidation.ts";
import { checksFor } from "../src/orchestrator/aspects.ts";
import { schemaFor } from "../src/orchestrator/contracts.ts";
import { decide, loadDecisions } from "../src/orchestrator/decisions.ts";

const input: Bundle = {
  id: "P", nodes: [{ id: "A", title: "Picker", kind: "element" }, { id: "B", title: "History", kind: "element" }],
  claims: [], decisions: [], observations: [
    { id: "O", elementId: "A", source: "demo:1", behavior: "Empty file rejected", evidence: "code-observed" },
  ],
};
const base = {
  page: "P", claimIds: [], decisionIds: [], alternatives: [], impact: "medium", kind: "missing",
  question: "What is expected?",
};
const draft = {
  taskId: "consolidate-P", inputVersion: "a".repeat(64), references: ["scope:P"], summary: "Review", rules: [],
  questions: [
    { ...base, id: "Q1", nodeId: "A", rule: "A", kind: "undocumented", observationIds: ["O"] },
    { ...base, id: "Q2", nodeId: "B", rule: "B", observationIds: [] },
  ],
};

test("reverse coverage accounts for elements without observations and rejects misplaced evidence", () => {
  const check = (questions: typeof draft.questions) =>
    validateConsolidation(input, schemaFor("consolidate").parse({ ...draft, questions }));
  check(draft.questions);
  assert.throws(() => check(draft.questions.slice(0, 1)), /Unaccounted.*B/);
  assert.throws(() => check([{ ...draft.questions[0]!, nodeId: "B", rule: "B" }]), /misplaced observation/);
  assert.throws(() => check([...draft.questions, draft.questions[0]!]), /Duplicate/);
});

test("decisions reject stale and cross-profile approvals, preserve history and detect tampering", t => {
  const root = mkdtempSync(join(tmpdir(), "requirements-decisions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const inputs = new Map([[draft.taskId, structuredClone(input)]]);
  const results = new Map([[draft.taskId, schemaFor("consolidate").parse(draft)]]);
  const request = { id: "D-one", profile: "pilot", scope: "A", taskId: draft.taskId, inputVersion: draft.inputVersion,
    author: "Test", text: "Reject empty files.", questionIds: ["Q1"] };
  const path = join(root, "input/pilot/D-one.json");
  const save = () => decide(root, "pilot", request.id, inputs, results, loadDecisions(root, "pilot", new Map()));
  writeJson(path, { ...request, profile: "local" });
  assert.throws(save, /profile/);
  writeJson(path, { ...request, inputVersion: "b".repeat(64) });
  assert.throws(save, /current/);
  writeJson(path, request);
  const first = save();
  assert.deepEqual(loadDecisions(root, "local", inputs), []);
  const history = loadDecisions(root, "pilot", inputs);
  assert.equal(history.length, 1);
  writeJson(path, { ...request, text: "Replace" });
  assert.throws(save, /already used/);
  writeJson(join(root, "input/pilot/D-two.json"), { ...request, id: "D-two", supersedes: first.id, text: "Accept empty files." });
  decide(root, "pilot", "D-two", inputs, results, history);
  const current = structuredClone(input);
  assert.equal(loadDecisions(root, "pilot", new Map([[draft.taskId, current]])).length, 2);
  assert.deepEqual(current.decisions.map(d => d.id), ["D-two"]);
  writeJson(join(root, "decisions/pilot/D-one.json"), { decision: first, checksum: "invalid" });
  assert.throws(() => loadDecisions(root, "pilot", new Map()), /Invalid decision/);
});

test("an approval of empty file handling cannot authorize another rule on the same picker", t => {
  const root = mkdtempSync(join(tmpdir(), "scope-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const page = structuredClone(input);
  page.observations.push({ ...page.observations[0]!, id: "Limit", behavior: "Accept 20 MB" });
  const inputs = new Map([[draft.taskId, page]]);
  const limit = { ...draft.questions[0]!, id: "Q3", observationIds: ["Limit"], question: "Allow 20 MB?" };
  const original = { ...draft, questions: [...draft.questions, limit] };
  const results = new Map([[draft.taskId, schemaFor("consolidate").parse(original)]]);
  const request = { id: "D-empty", profile: "pilot", scope: "A", taskId: draft.taskId, inputVersion: draft.inputVersion,
    author: "Test", text: "Reject empty files.", questionIds: ["Q1"] };
  writeJson(join(root, "input/pilot/D-empty.json"), request);
  const decision = decide(root, "pilot", request.id, inputs, results, []);
  loadDecisions(root, "pilot", inputs);
  const approved = { id: "R-empty", statement: request.text, nodeId: "A", comparison: "consistent",
    decisionIds: [request.id], observationIds: ["O"], claimIds: [] };
  const check = (rules: typeof approved[], questions = [draft.questions[1]!, limit]) =>
    validateConsolidation(page, schemaFor("consolidate").parse({ ...draft, rules, questions }));
  check([approved]);
  const extra = { ...approved, id: "R-limit", statement: "Accept 20 MB.", observationIds: ["Limit"] };
  assert.throws(() => check([approved, extra], [draft.questions[1]!]), /outside decision scope/);
  assert.throws(() => check([{ ...extra, observationIds: ["O", "Limit"] }]), /outside decision scope/);
  assert.throws(() => check([{ ...extra, observationIds: ["O"] }]), /approved text/);
  writeJson(join(root, "input/pilot/D-limit.json"), {
    ...request, id: "D-limit", questionIds: ["Q3"], supersedes: decision.id, text: "Accept 20 MB.",
  });
  assert.throws(() => decide(root, "pilot", "D-limit", inputs, results, [decision]), /same question/);
});

test("a shared definition delegates comparison only to explicitly mapped product nodes", () => {
  const shared = {
    id: "S", nodes: [{ id: "S", kind: "concept", title: "Session" }],
    observations: [], decisions: [], applications: [{ claimId: "C-1-access", nodeIds: ["A"] }],
    claims: [{ id: "C-1-access", ticketId: "1", kind: "requirement" as const, nodeId: "S", fragmentId: "1/Description",
      quote: "Require login", statement: "Require login", conditions: [], exceptions: [], release: {}, gaps: [] }],
  };
  const rule = { id: "R", nodeId: "S", statement: "Require login", comparison: "definition",
    claimIds: ["C-1-access"], observationIds: [], decisionIds: [] };
  const result = schemaFor("consolidate").parse({ ...draft, rules: [rule], questions: [] });
  validateConsolidation(shared, result);
  for (const kind of ["page", "planned", "shell", "element"]) {
    assert.throws(() => validateConsolidation({ ...shared, nodes: [{ ...shared.nodes[0]!, kind }] }, result), /definition/);
  }
  assert.throws(() => validateConsolidation({ ...shared, applications: [] }, result), /definition/);
  const consistent = schemaFor("consolidate").parse({ ...draft, questions: [], rules: [{ ...rule, comparison: "consistent" }] });
  assert.throws(() => validateConsolidation(shared, consistent), /observation coverage/);
});

test("aspect tags must apply to the affected node, including open questions", () => {
  const page = { ...input, checks: { GridComponent: ["failure"] },
    nodes: input.nodes.map(node => ({ ...node, type: "GridComponent" })) };
  const check = (aspects: string[]) => validateConsolidation(page, schemaFor("consolidate").parse({
    ...draft, questions: draft.questions.map(q => ({ ...q, aspects })),
  }));
  check(["failure"]);
  assert.throws(() => check(["empty-string"]), /Unexpected aspect/);
});

test("functional controls get focused checks and unknown controls retain basic checks", () => {
  assert.deepEqual(checksFor("file picker"), checksFor("FileUpload"));
  assert.ok(checksFor("file-picker").includes("recovery"));
  assert.ok(checksFor("DatePicker").includes("defaults"));
  assert.ok(checksFor("Dialog").includes("validation"));
  assert.deepEqual(checksFor("unknown"), ["visibility", "access"]);
  assert.ok(!checksFor("button").includes("empty-string"));
});
