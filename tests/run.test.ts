import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { Project } from "../src/config.ts";
import { writeJson } from "../src/files.ts";
import { execute } from "../src/orchestrator/controller.ts";
import { advanceRun } from "../src/orchestrator/run.ts";

const config: Project = { profile: "local", csvDelimiter: ",", repositories: {} };

function setup(t: TestContext, count: number, size = 0) {
  const root = mkdtempSync(join(tmpdir(), "requirements-run-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeJson(join(root, "config/project.local.json"), config);
  const input = "input/ado/initial";
  const write = (n: number, folder = input) => {
    mkdirSync(join(root, folder), { recursive: true });
    const data = Array.from({ length: n }, (_, i) => (i + 1) + ",Task,Item," + "x".repeat(size));
    writeFileSync(join(root, folder, "data.csv"), ["ID,Work Item Type,Title,Description", ...data].join("\n"));
  };
  write(count);
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [resolve("src/cli.ts"), ...args],
    { cwd: root, encoding: "utf8", stdio: "pipe" }));
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  function finish(task: { taskId: string; inputVersion: string | null; output: string; inputs: { ref: string }[] }) {
    writeJson(join(root, task.output), { taskId: task.taskId, inputVersion: task.inputVersion, summary: "Review",
      references: task.inputs.map(i => i.ref), questions: [], assessments: [{
        ticketId: task.taskId.split("-").at(-1), relevance: "context", quality: "partial", reason: "Title",
        scopeNote: "Unknown", claims: [], gaps: [], evidence: [{ field: "Title", quote: "Item" }],
      }] });
    execute(root, "local", "submit", task.taskId);
  }
  return { root, cli, read, write, input, finish };
}

test("automatic CLI resumes the draft, isolates profiles and waits for exact approval", t => {
  const { root, cli, read, write, input, finish } = setup(t, 2);
  assert.equal(cli("continue").action, "start-required");
  write(1, "input/ado/other");
  assert.equal(cli("start", "local").action, "input-required");
  const start = cli("start", "local", input);
  assert.equal(start.action, "analyze");
  assert.equal(start.preflight.groups, 2);
  writeFileSync(join(root, start.packet.output), "draft");
  assert.deepEqual(cli("continue").packet, start.packet);
  assert.equal(read(start.packet.output), "draft");
  writeJson(join(root, "pilot/config.json"), JSON.parse(readFileSync("pilot/config.json", "utf8")));
  assert.equal(cli("continue", "pilot").action, "start-required");
  assert.ok(!existsSync(join(root, "state/pilot")));
  const before = read("state/local/queue.json");
  const pointer = read("data/local/ado/current.json");
  write(1);
  const stopped = cli("continue", "local");
  assert.equal(stopped.action, "confirmation-required");
  assert.deepEqual(cli("continue"), stopped);
  assert.equal(read("state/local/queue.json"), before);
  assert.equal(read("data/local/ado/current.json"), pointer);
  assert.throws(() => cli("continue", "--confirm", "0".repeat(64)));
  const approved = cli("continue", "--confirm", stopped.preflight.confirmationId);
  assert.equal(approved.action, "resume");
  assert.equal(approved.preflight.confirmed, true);
  assert.equal(approved.preflight.missingCount, 1);
  finish(approved.packet);
  assert.equal(cli("continue").action, "configuration-required");
  assert.ok(!existsSync(join(root, "docs/local")));
  assert.ok(!existsSync(join(root, "decisions/local")));
  writeJson(join(root, "config/tasks.local.json"), []);
  assert.equal(cli("start", "local", input).action, "manual-manifest");
});

test("automatic checkpoints carry task and byte budgets until a fresh session", async t => {
  const { root, finish } = setup(t, 16);
  for (let i = 0; i < 15; i++) {
    const step = await advanceRun(root, config, i ? "continue" : "start");
    assert.ok("packet" in step);
    assert.equal(step.batch, 1 + Math.floor(i / 5));
    finish(step.packet);
  }
  const boundary = await advanceRun(root, config, "continue");
  assert.ok("reason" in boundary && boundary.reason === "session-limit");
  assert.equal(boundary.used.tasks, 15);
  assert.deepEqual(await advanceRun(root, config, "continue"), boundary);
  const next = await advanceRun(root, config, "continue", { freshSession: true });
  assert.ok("packet" in next && next.packet.taskId === "inspect-item-16");
  finish(next.packet);
  assert.equal((await advanceRun(root, config, "continue")).action, "configuration-required");
});

test("byte limit stops before a second large input and never truncates the first", async t => {
  const { root, finish, read } = setup(t, 2, 40000);
  const step = await advanceRun(root, config, "start");
  assert.ok("packet" in step);
  assert.ok(read(step.packet.inputs[0]!.path).includes("x".repeat(40000)));
  finish(step.packet);
  const boundary = await advanceRun(root, config, "continue");
  assert.ok("reason" in boundary && boundary.reason === "session-limit" && boundary.used.tasks === 1);
  const next = await advanceRun(root, config, "continue", { freshSession: true });
  assert.ok("packet" in next && next.packet.taskId === "inspect-item-2");
});

test("failed validation leaves other tasks runnable but prevents discovery and build", async t => {
  const { root, finish } = setup(t, 2);
  const first = await advanceRun(root, config, "start");
  assert.ok("packet" in first);
  const id = first.packet.taskId;
  for (let i = 0; i < 2; i++) {
    assert.throws(() => execute(root, "local", "submit", id), /Missing or invalid/);
  }
  const second = await advanceRun(root, config, "continue");
  assert.ok("packet" in second && second.packet.taskId === "inspect-item-2");
  finish(second.packet);
  const blocked = await advanceRun(root, config, "continue");
  assert.ok("errors" in blocked && blocked.action === "retry");
  assert.equal(blocked.errors[0]?.id, first.packet.taskId);
  assert.ok(!existsSync(join(root, "docs/local")));
});

const examples: string[][] = JSON.parse(readFileSync("pilot/bundling.json", "utf8"));
function experiment(t: TestContext) {
  const env = setup(t, 0);
  const csv = ["ID,Work Item Type,Title,Parent", ...examples.map(row => row.join(","))].join("\n");
  const file = join(env.root, env.input, "data.csv");
  writeFileSync(file, csv);
  function draft(task: { taskId: string; inputVersion: string | null; output: string; references: string[] }) {
    const ticketId = task.taskId.split("-").at(-1)!;
    const quote = examples.find(row => row[0] === ticketId)![2]!;
    const uncertain = ["103", "106", "109", "900"].includes(ticketId);
    return { taskId: task.taskId, inputVersion: task.inputVersion, summary: quote, references: task.references,
      questions: [], assessments: [{ ticketId, scopeNote: "Release unknown",
        relevance: uncertain ? "unclear" : "functional", quality: uncertain ? "ambiguous" : "partial",
        reason: "Title only", gaps: uncertain ? ["Clarify intent"] : [], evidence: [{ field: "Title", quote }],
        claims: uncertain ? [] : [{ id: "C-" + ticketId + "-title", fragmentId: ticketId + "/Title",
          quote, statement: quote, kind: "requirement", conditions: [], exceptions: [] }] }] };
  }
  return { ...env, draft, file, csv };
}

test("synthetic 1/3/5 comparison preserves every publication and measures compact input bytes", async t => {
  const control = new Map<string, string>();
  let baseline = 0;
  for (const bundleSize of [1, 3, 5] as const) {
    const { root, read, draft } = experiment(t);
    let requests = 0, bytes = 0, separate = 0, repairBytes = 0;
    const ids = new Set<string>();
    const widths = [];
    for (;;) {
      const step = await advanceRun(root, config, requests ? "continue" : "start", { bundleSize });
      if (step.action === "configuration-required") break;
      assert.ok(step.action === "bundle" || step.action === "analyze");
      let tasks: Parameters<typeof draft>[0][];
      if ("bundle" in step && step.bundle) {
        tasks = step.bundle.tasks;
        const content = read(step.bundle.path);
        const length = Buffer.byteLength(content);
        bytes += length;
        separate += step.bundle.separateBytes;
        assert.equal(step.bundle.bytes, length);
        const input = JSON.parse(content);
        assert.deepEqual(Object.keys(input.parents), ["900"]);
        for (const member of step.bundle.tasks) {
          const group = input.groups[member.group];
          assert.deepEqual(group.parentChain, ["900"]);
          assert.deepEqual(group.targetIds, [member.taskId.split("-").at(-1)]);
          assert.equal(group.tickets.length, 1);
          assert.equal(group.tickets[0].id, group.targetIds[0]);
        }
      } else {
        assert.ok("packet" in step && step.packet);
        const { packet } = step;
        tasks = [{ ...packet, references: packet.inputs.map(i => i.ref) }];
        const length = Buffer.byteLength(read(packet.inputs[0]!.path));
        bytes += length;
        separate += length;
      }
      requests++;
      widths.push(tasks.length);
      for (const task of tasks) {
        assert.ok(!ids.has(task.taskId));
        ids.add(task.taskId);
        if (tasks.length > 1 && !repairBytes) {
          const wrong = draft(task);
          wrong.assessments[0]!.evidence[0]!.quote = draft(tasks[1]!).summary;
          writeJson(join(root, task.output), wrong);
          assert.throws(() => execute(root, "local", "submit", task.taskId), /Unsupported quote/);
          const repair = await advanceRun(root, config, "continue");
          assert.ok("packet" in repair && repair.packet && repair.packet.taskId === task.taskId);
          repairBytes = Buffer.byteLength(read(repair.packet.inputs[0]!.path));
        }
        writeJson(join(root, task.output), draft(task));
        execute(root, "local", "submit", task.taskId);
      }
    }
    const records = JSON.parse(read("state/local/queue.json")).records;
    assert.equal(ids.size, examples.length);
    assert.equal(records.length, ids.size);
    for (const record of records) {
      assert.equal(record.status, "completed");
      const content = read("data/local/results/" + record.id + "/" + record.published + ".json");
      if (bundleSize === 1) control.set(record.id, content);
      else assert.equal(content, control.get(record.id));
    }
    if (bundleSize === 1) baseline = bytes;
    else {
      assert.ok(repairBytes > 0 && bytes + repairBytes < baseline);
      assert.ok(requests + 1 < examples.length);
    }
    assert.equal(separate, baseline);
    assert.equal(Math.max(...widths), bundleSize);
    t.diagnostic(JSON.stringify({ bundleSize, requests, bytes, repairBytes, separate, widths }));
  }
});

test("bundle CLI isolates drafts, resumes unfinished groups and refreshes one independent input", t => {
  const { root, cli, read, draft, file, csv } = experiment(t);
  assert.throws(() => cli("start", "local", "--bundle-size", "4"));
  const start = cli("start", "local", "--bundle-size", "5");
  assert.equal(start.action, "bundle");
  const [first, second, third, fourth, fifth] = start.bundle.tasks;
  const submit = (task: typeof first) => cli("submit", "local", task.taskId);
  const wrong = draft(first);
  wrong.assessments[0]!.claims[0]!.quote = draft(second).summary;
  writeJson(join(root, first.output), wrong);
  assert.throws(() => submit(first), /Unsupported claim quote/);
  for (const task of [third, first, fifth, second, fourth]) writeJson(join(root, task.output), draft(task));
  const partial = cli("submit", "local", third.taskId, "--continue");
  assert.equal(partial.submitted.status, "completed");
  assert.equal(partial.action, "resume");
  assert.equal(partial.packet.taskId, first.taskId);
  assert.equal(submit(first).status, "completed");
  const resume = cli("continue", "local", "--fresh-session");
  assert.equal(resume.action, "resume-bundle");
  assert.deepEqual(resume.bundle.tasks.map((task: typeof first) => task.taskId), [second.taskId, fourth.taskId, fifth.taskId]);
  assert.deepEqual(cli("continue").bundle, resume.bundle);
  assert.equal(submit(first).status, "already-completed");
  for (const task of [fifth, second, fourth]) assert.equal(submit(task).status, "completed");
  const before = JSON.parse(read("state/local/queue.json")).records;
  writeFileSync(file, csv.replace(draft(first).summary, "Changed independent title"));
  const next = cli("continue");
  assert.equal(next.progress.completed, 4);
  const after = JSON.parse(read("state/local/queue.json")).records;
  for (const task of [second, third, fourth, fifth]) {
    const find = (r: typeof first) => r.id === task.taskId;
    assert.deepEqual(after.find(find), before.find(find));
  }
  assert.notEqual(after.find((r: typeof first) => r.id === first.taskId).inputVersion, first.inputVersion);
});

test("submit --continue reports all quote errors, restores source slices and respects session limits", t => {
  const { root, cli, read, input } = setup(t, 2, 40000);
  const csv = join(input, "data.csv");
  writeFileSync(join(root, csv), read(csv).replace(",Item,", ",Server‑side,").replace("xxx", "Use “CSV”"));
  const task = cli("start", "local").packet;
  const draft = { taskId: task.taskId, inputVersion: task.inputVersion, summary: "Review",
    references: [task.inputs[0].ref], questions: [], assessments: [{
      ticketId: "1", relevance: "functional", quality: "partial", reason: "Title", scopeNote: "Unknown",
      claims: [{ id: "C-1-mode", fragmentId: "1/Description", quote: "Use XML", statement: "Use CSV",
        kind: "requirement", conditions: [], exceptions: [] }],
      gaps: [], evidence: [{ field: "Title", quote: "Client-side" }],
    }] };
  const submit = () => cli("submit", "local", task.taskId, "--continue");
  writeJson(join(root, task.output), draft);
  assert.throws(submit, /assessments\[0\]\.claims\[0\]\.quote.*\nassessments\[0\]\.evidence\[0\]\.quote/);
  assert.deepEqual(cli("continue").packet, task);
  const assessment = draft.assessments[0]!;
  assessment.evidence[0]!.quote = "Server-side";
  assessment.claims[0]!.quote = 'Use "CSV"';
  writeJson(join(root, task.output), draft);
  const step = submit();
  assert.deepEqual(step.submitted, { id: task.taskId, status: "completed", restoredQuotes: 2 });
  assert.equal(step.action, "new-session");
  assert.equal(step.reason, "session-limit");
  assert.equal(submit().submitted.status, "already-completed");
  const record = JSON.parse(read("state/local/queue.json")).records[0];
  assert.equal(record.attempts, 1);
  const result = JSON.parse(read("data/local/results/" + task.taskId + "/" + record.published + ".json"));
  assert.equal(result.assessments[0].claims[0].quote, "Use “CSV”");
  assert.equal(result.assessments[0].evidence[0].quote, "Server‑side");
  assert.deepEqual(JSON.parse(read(task.output)), draft);
  assert.equal(cli("continue", "local", "--fresh-session").packet.taskId, "inspect-item-2");
});

test("submit --continue keeps the accepted result if advancement fails", t => {
  const { root, cli, read, file, draft, csv } = experiment(t);
  const task = cli("start", "local").packet;
  writeJson(join(root, task.output), draft({ ...task, references: [task.inputs[0].ref] }));
  writeFileSync(file, "invalid");
  assert.throws(() => cli("submit", "local", task.taskId, "--continue"), /"status":"completed".*"action":"blocked".*"retry":"continue local"/);
  writeFileSync(file, csv);
  const next = cli("continue", "local");
  assert.equal(next.progress.completed, 1);
  assert.notEqual(next.packet.taskId, task.taskId);
  const before = read("state/local/queue.json");
  assert.equal(cli("submit", "local", task.taskId, "--continue").packet.taskId, next.packet.taskId);
  assert.equal(read("state/local/queue.json"), before);
});

test("combined submit returns the next active packet and refuses a manual queue before publication", t => {
  const { root, cli, draft, read } = experiment(t);
  cli("import", "local", "input/ado/initial");
  cli("plan", "local");
  const task = cli("next", "local");
  const submit = () => cli("submit", "local", task.taskId, "--continue");
  writeJson(join(root, task.output), draft({ ...task, references: [task.inputs[0].ref] }));
  const before = read("state/local/queue.json");
  assert.throws(submit, /only in an automatic run/);
  assert.equal(read("state/local/queue.json"), before);
  assert.deepEqual(cli("start", "local").packet, task);
  const next = submit();
  assert.equal(next.action, "analyze");
  assert.equal(next.progress.completed, 1);
  assert.notEqual(next.packet.taskId, task.taskId);
  assert.deepEqual(cli("continue", "local").packet, next.packet);
});
