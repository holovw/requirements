import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { execute } from "../src/orchestrator/controller.ts";
import { orderedTasks } from "../src/orchestrator/contracts.ts";
import { writeJson } from "../src/files.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "requirements-queue-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync("pilot", join(root, "pilot"), { recursive: true });
  const run = (command: Parameters<typeof execute>[2], id?: string) => execute(root, "pilot", command, id);
  const next = () => {
    const result = run("next");
    assert.ok("taskId" in result);
    return result;
  };
  function draft(packet: ReturnType<typeof next>, changes = {}) {
    writeJson(join(root, packet.output), {
      taskId: packet.taskId, inputVersion: packet.inputVersion,
      summary: "Synthetic test", references: packet.inputs.map(i => i.ref), questions: [],
      ...changes,
    });
  }
  function finish(packet: ReturnType<typeof next>, changes = {}) {
    draft(packet, changes);
    return run("submit", packet.taskId);
  }
  return { root, run, next, draft, finish };
}

function action(response: ReturnType<typeof execute>) {
  assert.ok("action" in response);
  return response.action;
}

const question = { page: "P-01", rule: "Size", impact: "high", question: "Which limit applies?" };

test("plan rejects broken dependencies, cycles and duplicate keys before persisting", () => {
  const leaf = { id: "a", operation: "inspect-ticket", inputs: ["ado.csv"], dependsOn: [] };
  const merge = { id: "b", operation: "compare", inputs: [], dependsOn: ["a", "c"] };
  assert.throws(() => orderedTasks([leaf, merge]), /Missing dependency c/);
  assert.throws(() => orderedTasks([leaf, merge, { ...merge, id: "c", dependsOn: ["a", "b"] }]), /Cycle/);
  assert.throws(() => orderedTasks([leaf, { ...leaf, id: "A" }]), /Duplicate/);
  assert.throws(() => orderedTasks([{ ...leaf, inputs: ["../config.json"] }]));
});

test("separate CLI invocations recover the same draft and submit only once", t => {
  const { root } = fixture(t);
  function cli(...args: string[]) {
    const child = spawnSync(process.execPath, [resolve("src/cli.ts"), ...args], { cwd: root, encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  }
  assert.deepEqual(cli("plan", "pilot").tasks.map((t: {status: string}) => t.status), ["ready", "ready", "blocked"]);
  const packet = cli("next", "pilot");
  const result = {
    taskId: packet.taskId, inputVersion: packet.inputVersion, summary: "From ADO only",
    references: ["input:ado.csv"], questions: [question],
  };
  writeJson(join(root, packet.output), result);
  assert.deepEqual(cli("resume", "pilot"), packet);
  assert.deepEqual(cli("next", "pilot"), packet);
  assert.equal(cli("submit", "pilot", packet.taskId).status, "completed");
  assert.equal(cli("submit", "pilot", packet.taskId).status, "already-completed");
  const status = cli("status", "pilot");
  assert.equal(status.completed, 1);
  assert.deepEqual(status.batch.started, [packet.taskId]);
  assert.equal(status.openQuestions, 1);
  assert.equal(cli("review", "pilot").groups[0].questions[0].taskId, packet.taskId);
});

test("two failed validations free the queue, retry restores the blocked branch", t => {
  const { run, next, draft, finish } = fixture(t);
  run("plan");
  const first = next();
  assert.throws(() => run("submit", "inspect-P-01"), /not active/);
  draft(first, { summary: " " });
  assert.throws(() => run("submit", first.taskId), /running.*summary/);
  draft(first, { references: ["input:observations.json"] });
  assert.throws(() => run("submit", first.taskId), /failed.*reference/);
  const second = next();
  assert.equal(second.taskId, "inspect-P-01");
  finish(second, { questions: [question] });
  assert.equal(action(run("next")), "retry");
  run("retry", first.taskId);
  const retried = next();
  assert.equal(retried.taskId, first.taskId);
  finish(retried, { questions: [question] });
  const comparison = next();
  assert.deepEqual(comparison.inputs.map(i => i.ref), ["task:inspect-US-201", "task:inspect-P-01"]);
  draft(comparison, { taskId: "inspect-US-201" });
  assert.throws(() => run("submit", comparison.taskId), /Wrong taskId/);
  finish(comparison);
  assert.equal(action(run("plan")), "done");
  const review = run("review");
  assert.ok("groups" in review);
  assert.equal(review.groups.length, 1);
  assert.equal(review.groups[0]?.questions.length, 2);
});

test("changing observations invalidates only the code branch and its consumers", t => {
  const { root, run, next, draft, finish } = fixture(t);
  run("plan");
  finish(next());
  finish(next());
  const comparison = next();
  draft(comparison);
  const oldFile = join(root, comparison.inputs[1]!.path);
  const original = readFileSync(oldFile, "utf8");
  writeFileSync(join(root, "pilot/observations.json"), '{"revision":"v2"}');
  assert.throws(() => run("submit", comparison.taskId), /inputs changed/);
  const changed = next();
  assert.equal(changed.taskId, "inspect-P-01");
  draft(changed, { inputVersion: "0".repeat(64) });
  assert.throws(() => run("submit", changed.taskId), /Stale/);
  assert.equal(readFileSync(oldFile, "utf8"), original);
  finish(changed);
  const refreshed = next();
  assert.equal(refreshed.inputs[0]?.path, comparison.inputs[0]?.path);
  assert.notEqual(refreshed.inputVersion, comparison.inputVersion);
  finish(refreshed);
  assert.equal(action(run("plan")), "done");
  writeFileSync(join(root, refreshed.inputs[1]!.path), "corrupted");
  const status = run("status");
  assert.ok("tasks" in status);
  assert.deepEqual(status.tasks.map(t => t.status), ["completed", "ready", "blocked"]);
});

test("next enforces five tasks across reloads and explicit batch starts the next one", t => {
  const { root, run, next, finish } = fixture(t);
  writeJson(join(root, "pilot/tasks.json"), Array.from({ length: 6 }, (_, i) => ({
    id: "inspect-" + i, operation: "inspect-ticket", inputs: ["ado.csv"], dependsOn: [],
  })));
  run("plan");
  for (let i = 0; i < 5; i++) {
    const task = next();
    assert.deepEqual(run("resume"), task);
    finish(task);
  }
  assert.equal(action(run("plan")), "batch");
  assert.equal(action(run("next")), "batch");
  const fresh = run("batch");
  assert.ok("batch" in fresh);
  assert.equal(fresh.batch.number, 2);
  assert.deepEqual(fresh.batch.started, []);
  finish(next());
  assert.equal(action(run("status")), "done");
});

test("local queue never loads pilot sources or state", t => {
  const { root, run, next } = fixture(t);
  run("plan");
  const active = next();
  assert.throws(() => execute(root, "local", "plan"), /tasks.local.json/);
  mkdirSync(join(root, "input/local"), { recursive: true });
  writeFileSync(join(root, "input/local/ado.csv"), "test");
  writeJson(join(root, "config/tasks.local.json"), [
    { id: active.taskId, operation: "inspect-ticket", inputs: ["ado.csv"], dependsOn: [] },
  ]);
  execute(root, "local", "plan");
  const local = execute(root, "local", "next");
  assert.ok("taskId" in local);
  assert.notEqual(local.inputVersion, active.inputVersion);
  assert.equal(local.inputs[0]?.path, "input/local/ado.csv");
  assert.deepEqual(run("resume"), active);
});

test("a missing input blocks its branch but leaves the other branch runnable", t => {
  const { root, run, next, finish } = fixture(t);
  const path = join(root, "pilot/ado.csv");
  const original = readFileSync(path);
  rmSync(path);
  run("plan");
  const task = next();
  assert.equal(task.taskId, "inspect-P-01");
  finish(task);
  assert.equal(action(run("status")), "restore-input");
  writeFileSync(path, original);
  assert.equal(next().taskId, "inspect-US-201");
});

test("large input runs alone without truncation and resume does not spend the budget twice", t => {
  const { root, run, next, finish } = fixture(t);
  writeFileSync(join(root, "pilot/ado.csv"), "x".repeat(70000));
  run("plan");
  const first = next();
  assert.deepEqual(run("resume"), first);
  finish(first);
  const paused = run("next");
  assert.ok("batch" in paused);
  assert.equal(paused.batch.bytes, 70000);
  assert.equal(action(paused), "batch");
  run("batch");
  assert.equal(next().taskId, "inspect-P-01");
});
