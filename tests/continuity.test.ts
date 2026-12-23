import { strict as assert } from "node:assert";
import { test } from "node:test";
import { preserveIds, remember, type Continuity } from "../src/orchestrator/continuity.ts";
import { schemaFor, type Result } from "../src/orchestrator/contracts.ts";

const base = { taskId: "map-US-202", inputVersion: "a".repeat(64), summary: "Test", references: ["claims:test"], questions: [] };
function mapped(targets: unknown[], claimId = "C-202-timeout", taskId = base.taskId): Result {
  return schemaFor("map-requirements").parse({ ...base, taskId,
    mappings: [{ claimId, status: "mapped", targets, reason: "Shared concept" }] });
}

test("virtual node renames preserve IDs and aliases without merging different kinds or explicit replacements", () => {
  const index: Continuity = { tickets: {}, latest: {}, aliases: {} };
  const results = new Map<string, Result>();
  function accept(result: Result) {
    preserveIds(index, "map-requirements", result, ref => results.get(ref.taskId));
    results.set(result.taskId, result);
    remember(index, result, "b".repeat(64));
    return result.mappings![0]!.targets.map(t => t.nodeId);
  }
  const kinds = ["concept", "planned", "workflow"];
  const first = accept(mapped(kinds.map(kind => ({ kind, name: "Session" }))));
  assert.equal(new Set(first).size, 3);
  const next = accept(mapped([...kinds].reverse().map(kind => ({ kind, name: "User session" }))));
  assert.deepEqual(next.reverse(), first);
  const other = accept(mapped([{ kind: "concept", name: "User session" }], "C-302-another", "map-item-302"));
  assert.equal(other[0], first[0]);
  const different = accept(mapped([{ kind: "planned", name: "Profile", newTarget: true }]));
  assert.notEqual(different[0], first[1]);
  assert.throws(() => accept(mapped([{ kind: "planned", name: "Profile", nodeId: "fake" }])), /Conflicting/);
});

test("multiple virtual targets require explicit identity for ambiguous renames", () => {
  const index: Continuity = { tickets: {}, latest: {}, aliases: {} };
  const old = mapped([{ kind: "concept", name: "First" }, { kind: "concept", name: "Second" }]);
  preserveIds(index, "map-requirements", old, () => undefined);
  remember(index, old, "a".repeat(64));
  const next = mapped([{ kind: "concept", name: "Renamed" }]);
  assert.throws(() => preserveIds(index, "map-requirements", next, () => old), /Ambiguous rename/);
  const nodeId = old.mappings![0]!.targets[1]!.nodeId;
  const explicit = mapped([{ kind: "concept", name: "Renamed", nodeId }]);
  preserveIds(index, "map-requirements", explicit, () => old);
  assert.equal(explicit.mappings![0]!.targets[0]!.nodeId, nodeId);
});

test("rules keep IDs and question links when a duplicate ticket disappears", () => {
  const index: Continuity = { tickets: {}, latest: {}, aliases: {} };
  const rule = { nodeId: "E-01", id: "R-limit", claimIds: ["C-201-limit", "C-301-limit"],
    decisionIds: [], observationIds: [], comparison: "not-found", statement: "Up to 10 MB" };
  const old = { ...base, taskId: "consolidate-P-01", rules: [rule] };
  remember(index, schemaFor("consolidate").parse(old), "b".repeat(64));
  const next: Result = schemaFor("consolidate").parse({ ...old,
    rules: [{ ...rule, id: "R-size", claimIds: ["C-201-limit"] }],
    questions: [{ id: "Q-1", page: "P-01", nodeId: "E-01", rule: "R-size", kind: "missing", impact: "medium",
      question: "Where is this implemented?", claimIds: [], decisionIds: [], observationIds: [], alternatives: [] }] });
  preserveIds(index, "consolidate", next, () => schemaFor("consolidate").parse(old));
  assert.equal(next.rules![0]!.id, "R-limit");
  assert.equal(next.questions[0]!.rule, "R-limit");
});
