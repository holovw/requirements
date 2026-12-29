import { assessments, validateAssessments } from "../src/ado/assessment.ts";
import { taskFingerprint } from "../src/orchestrator/queue.ts";
import { hash } from "../src/product/model.ts";
import { formatFor } from "../src/orchestrator/contracts.ts";
import { diagnoseAdo } from "../src/ado/diagnostics.ts";
import { writeJson } from "../src/files.ts";
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { importAdo, ImportStopped, preflightAdo, readArtifact } from "../src/ado/snapshot.ts";
import { markdown } from "../src/ado/markdown.ts";
import { loadProject, projectSchema, type Project } from "../src/config.ts";
import { execute } from "../src/orchestrator/controller.ts";

const local: Project = {
  profile: "local", csvDelimiter: ";", releaseField: "Build", targetRelease: "1", repositories: {},
};
const headers = "ID;Work Item Type;Title;Parent;Build;Description\n";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "requirements-ado-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = "input/ado/export";
  mkdirSync(join(root, dir), { recursive: true });
  const write = (text: string | Buffer, file = "export.csv") => writeFileSync(join(root, dir, file), text);
  const read = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
  const run = (config = local, files = [dir], confirmation?: string) => {
    const result = importAdo(root, config, files, confirmation);
    return {
      ...result,
      ticket: (id: string) => read(result.path + "/tickets/" + id + ".json"),
      audit: readArtifact(root, config.profile),
    };
  };
  return { root, dir, write, run };
}

test("pilot import preserves all sources, fragments, context, and snapshot identity", async t => {
  const { root, run } = fixture(t);
  cpSync("pilot", join(root, "pilot"), { recursive: true });
  const { config } = await loadProject("pilot", root);
  const first = run(config, []);
  assert.equal(first.uniqueTickets, 8);
  assert.equal(first.stories, 4);
  assert.deepEqual(first.byScope, { target: 3, other: 1, unknown: 4 });
  assert.deepEqual(first.files[0]?.releases, { "": 5, "1.0": 2, "2.0": 1 });
  assert.deepEqual(readFileSync(join(root, first.path, "raw/pilot/ado.csv")), readFileSync("pilot/ado.csv"));
  const story = first.ticket("201");
  assert.equal(story.sources[0].row, 4);
  assert.match(story.sources[0].rawFields["Acceptance Criteria"], /<ol>.*\n<li>/);
  assert.match(story.fragments[1].text, /1\. +Accept CSV.*\n2\. +After a successful upload,/);
  assert.equal(first.ticket("301").sources[0].rawFields["Product Release"], "");
  assert.deepEqual(first.ticket("301").release, {
    explicitValue: null, inferredValue: "1.0", fieldStatus: "empty", basis: "parent-story", scope: "target",
  });
  assert.equal(first.ticket("202").release.scope, "unknown");
  assert.equal(first.ticket("203").release.scope, "other");
  const ctx = readArtifact(root, "pilot", "201");
  assert.deepEqual(ctx.parentChain, ["110", "100"]);
  assert.deepEqual(ctx.children, ["301", "302"]);
  assert.equal(ctx.tickets.length, 5);
  assert.ok(!JSON.stringify(ctx).includes("rawFields"));
  assert.ok(readArtifact(root, "pilot", "204").tickets[0].warnings.includes("unverified-image"));
  assert.throws(() => readArtifact(root, "pilot", "301"), /User Story/);
  const repeated = run(config, []);
  assert.equal(repeated.reused, true);
  assert.equal(repeated.snapshotId, first.snapshotId);
  assert.equal(readdirSync(join(root, "data/pilot/ado/snapshots")).length, 1);
  assert.throws(() => run(config, ["input/ado"]), /pilot reads only/);
});

test("deduplicates files and rows, isolates conflicting IDs and reports malformed or excluded tickets", t => {
  const { root, dir, write, run } = fixture(t);
  const common = "101;User Story;Same;;1;Hello\n";
  write(headers + common + "102;User Story;One;;1;First\nX;Bug;Invalid;;;Bad\n");
  write(Buffer.from("\ufeff" + headers + common + "102;User Story;Two;;2;Other\n103;Test Case;No;;;Test", "utf16le"), "b.csv");
  const batch = run(local, [dir + "/export.csv", dir + "/b.csv", dir + "/b.csv"]);
  assert.equal(batch.rows, 6);
  assert.equal(batch.uniqueTickets, 3);
  assert.deepEqual(batch.byStatus, { included: 1, conflicting: 1, excluded: 1 });
  assert.equal(batch.issueCounts["duplicate-row"], 1);
  assert.equal(batch.issueCounts["invalid-id"], 1);
  assert.equal(batch.issueCounts["conflicting-rows"], 1);
  assert.equal(batch.ticket("102").sources.length, 2);
  assert.equal(batch.ticket("102").release.scope, "unknown");
  assert.throws(() => readArtifact(root, "local", "102"), /User Story/);
  assert.equal(run().snapshotId, batch.snapshotId);
  assert.equal(batch.ticket("101").sources.length, 2);
});

test("distinguishes missing config, absent release column, empty cells and contradictory scopes", t => {
  const { write, run } = fixture(t);
  write(headers + [
    "1;Feature;Concept;;1;A",
    "2;User Story;Story;1;;B",
    "3;User Story;Other;1;1;C",
    "4;Task;Child;3;2;D",
  ].join("\n"));
  const initial = run();
  assert.equal(initial.ticket("2").release.fieldStatus, "empty");
  assert.equal(initial.ticket("2").release.scope, "unknown");
  assert.equal(initial.ticket("4").release.explicitValue, "2");
  assert.equal(initial.ticket("4").release.basis, "conflict");
  assert.equal(initial.ticket("4").release.scope, "unknown");
  assert.equal(initial.issueCounts["release-conflict"], 1);
  const without = run({ ...local, profile: "local", releaseField: null });
  assert.equal(without.ticket("3").release.fieldStatus, "unconfigured");
  assert.notEqual(initial.snapshotId, without.snapshotId);
  const missing = run({ ...local, releaseField: "No such column" });
  assert.equal(missing.ticket("3").release.fieldStatus, "missing-column");
  assert.equal(missing.issueCounts["missing-release-column"], 1);
  assert.equal(initial.ticket("3").release.scope, "target");
});

test("detects cycles and broken links, keeps mentions distinct from hierarchy", t => {
  const { root, write, run } = fixture(t);
  write(headers + [
    "1;User Story;Cycle;2;1;See #3 or AB#999",
    "2;Task;Cycle;1;;A",
    '3;Bug;Related;44;;"<a href=""https://example.invalid/_workitems/edit/1"">story</a>"',
    "4;User Story;Mention;;;See US-1",
  ].join("\n"));
  const result = run();
  assert.equal(result.issueCounts["parent-cycle"], 2);
  assert.equal(result.issueCounts["missing-parent"], 1);
  assert.equal(result.issueCounts["unresolved-mention"], 1);
  assert.equal(result.ticket("2").release.scope, "unknown");
  const context = readArtifact(root, "local", "1");
  assert.deepEqual(context.parentChain, []);
  assert.deepEqual(context.children, []);
  assert.deepEqual(context.mentions, ["3", "999"]);
  assert.deepEqual(context.mentionedBy, ["3", "4"]);
  assert.equal(context.tickets.length, 3);
});

test("preserves nested lists, table structure and links in Markdown", () => {
  const text = markdown('<ol><li>A<ul><li>B &amp; C</li></ul></li><li>D</li></ol>' +
    '<table><tr><th>Name</th><th>Details</th></tr><tr><td>A|B</td><td><a href="/doc">Doc</a></td></tr></table>');
  assert.match(text, /1\. +A\n +- +B & C\n2\. +D/);
  assert.ok(text.includes("| Name | Details |\n| --- | --- |\n| A\\|B | [Doc](/doc) |"));
  assert.ok(markdown('<table><tr><td colspan="2">A</td></tr></table>').includes('colspan="2"'));
  assert.equal(markdown("x < 10\r\ny > 0"), "x < 10\ny > 0");
});

test("a broken import never replaces the last usable snapshot", t => {
  const { root, write, run } = fixture(t);
  write(headers + "1;User Story;Good;;;Valid");
  const good = run();
  for (const data of [
    "ID;ID;Work Item Type\n1;2;User Story", "ID,Work Item Type\n2,Task",
    headers + '2;Task;"Unclosed', headers + "3;Task;Too short", Buffer.from([0xff, 0xff]),
    headers + "invalid;Task;No ID;;;Invalid",
  ]) {
    write(data);
    assert.throws(() => run());
    assert.equal(readArtifact(root, "local").snapshotId, good.snapshotId);
  }
  assert.throws(() => run(local, ["pilot/ado.csv"]), /input\/ado/);
  assert.throws(() => readArtifact(root, "local", "../audit"), /numeric/);
});

test("generated local queue consumes only the relevant Story context and detects an updated snapshot", t => {
  const { root, write, run } = fixture(t);
  write(headers + "1;User Story;Story;;1;Original\n2;Task;Task;1;;Details");
  run();
  execute(root, "local", "plan");
  const packet = execute(root, "local", "next");
  assert.ok("taskId" in packet);
  assert.equal(packet.taskId, "inspect-US-1");
  assert.match(packet.inputs[0]!.path, /contexts\/story-1.json$/);
  write(headers + "1;User Story;Story;;1;Changed\n2;Task;Task;1;;Details");
  run();
  assert.throws(() => execute(root, "local", "submit", packet.taskId), /inputs changed/);
  const changed = execute(root, "local", "next");
  assert.ok("taskId" in changed);
  assert.notEqual(changed.inputVersion, packet.inputVersion);
});

test("only the relevant analysis skill changes a ticket draft's version", t => {
  const { root, write, run } = fixture(t);
  write(headers + "1;User Story;First;;1;Original");
  run();
  const path = join(root, ".github/skills");
  for (const name of ["assess-ado", "discover-product"]) mkdirSync(join(path, name), { recursive: true });
  writeFileSync(join(path, "assess-ado/SKILL.md"), "Original instructions");
  execute(root, "local", "plan");
  const before = execute(root, "local", "next");
  assert.ok("taskId" in before);
  writeFileSync(join(path, "discover-product/SKILL.md"), "Changed code instructions");
  assert.deepEqual(execute(root, "local", "resume"), before);
  writeFileSync(join(path, "assess-ado/SKILL.md"), "Changed ADO instructions");
  const after = execute(root, "local", "next");
  assert.ok("taskId" in after);
  assert.notEqual(after.inputVersion, before.inputVersion);
  assert.notEqual(after.schema, before.schema);
});

test("related IDs and incoming related bugs remain distinct from textual mentions", t => {
  const { root, write, run } = fixture(t);
  write("ID;Work Item Type;Title;Description;Related IDs\n" +
    "10;User Story;Example;See #11;#12, 99\n11;Bug;Mention;;\n12;Task;Related;;\n13;Bug;Incoming;;10");
  const { issueCounts } = run();
  assert.equal(issueCounts["unresolved-related"], 1);
  const context = readArtifact(root, "local", "10");
  assert.deepEqual(context.mentions, ["11"]);
  assert.deepEqual(context.related, ["12", "99"]);
  assert.deepEqual(context.relatedBy, ["13"]);
  assert.deepEqual(context.children, []);
  assert.equal(context.tickets.length, 4);
});

test("embedded image payloads stay in the original source only", t => {
  const { write, run } = fixture(t);
  write(headers + '1;User Story;File;;1;"<img alt=""diagram"" src=""data:image/png;base64,AAAA"">"');
  const ticket = run().ticket("1");
  assert.match(ticket.sources[0].rawFields.Description, /base64/);
  assert.equal(ticket.fragments[0].text, "![diagram](embedded-image)");
});

test("never reactivates a damaged raw snapshot over the current one", t => {
  const { write, run, root, dir } = fixture(t);
  const first = headers + "1;User Story;Original;;;A";
  write(first);
  const original = run();
  writeFileSync(join(root, original.path, "raw", dir, "export.csv"), "changed");
  write(headers + "1;User Story;New;;;B");
  const good = run();
  write(first);
  assert.throws(() => run(), /integrity/);
  assert.equal(readArtifact(root, "local").snapshotId, good.snapshotId);
});

test("compact CLI status omits the full queue while retaining the next action", t => {
  const { root } = fixture(t);
  cpSync("pilot", join(root, "pilot"), { recursive: true });
  const output = execFileSync(process.execPath, [resolve("src/cli.ts"), "plan", "pilot", "--summary"], {
    cwd: root, encoding: "utf8",
  });
  const summary = JSON.parse(output);
  assert.equal(summary.action, "next");
  assert.equal(summary.tasks, undefined);
  assert.deepEqual(summary.byStatus, { ready: 2, blocked: 1 });
});

test("every included ticket is assigned once, even outside Stories or below another Task", t => {
  const { root, write, run } = fixture(t);
  write(headers + [
    "4;Task;Nested;3;;D",
    "3;Task;Child;2;;C",
    "1;Epic;Global;;;A",
    "2;User Story;Story;1;1;B",
    "5;Bug;Standalone;;;E",
    "6;Feature;Standalone feature;1;;F",
    "7;Task;Standalone task;6;;G",
    "8;Task;Loop;8;;H",
    "9;Test Case;Not targeted;;;I",
  ].join("\n"));
  const batch = run();
  assert.equal(batch.assignedTickets, 8);
  const tasks = JSON.parse(readFileSync(join(root, batch.path, "tasks.json"), "utf8"));
  const ids = tasks.flatMap((task: {inputs: string[]}) => {
    const path = join(root, batch.path, "contexts", task.inputs[0]!);
    return JSON.parse(readFileSync(path, "utf8")).targetIds;
  });
  assert.deepEqual(ids.sort(), ["1","2","3","4","5","6","7","8"]);
  assert.deepEqual(readArtifact(root, "local", "2").targetIds.sort(), ["2","3","4"]);
  assert.equal(batch.audit.tickets.find((row: {id: string}) => row.id === "9").taskId, null);
});

test("label all ADO targets with authentic evidence and track only requested context", t => {
  const { root, write, run } = fixture(t);
  const base = headers + "1;User Story;Main;;1;Main\n2;Task;Detail;1;;Detail\n3;Bug;Other;;;";
  write(base + "Context");
  run();
  execute(root, "local", "plan");
  const task = execute(root, "local", "next");
  assert.ok("taskId" in task);
  assert.throws(() => execute(root, "local", "extend", task.taskId, "frontend/page.tsx"), /not in/);
  const packet = execute(root, "local", "extend", task.taskId, "3");
  assert.ok("taskId" in packet);
  assert.notEqual(task.inputVersion, packet.inputVersion);
  const extended = readFileSync(join(root, packet.extra[0]!.path));
  assert.equal(extended.length, packet.extra[0]!.bytes);
  assert.equal(JSON.parse(extended.toString()).fragments[0].text, "Context");
  assert.equal(packet.schema, task.schema);
  assert.deepEqual(execute(root, "local", "resume"), packet);
  const draft = {
    taskId: packet.taskId, inputVersion: packet.inputVersion, summary: "Inspect Story",
    references: [...packet.inputs, ...packet.extra].map(i => i.ref), questions: [],
    assessments: [{ ticketId: "1", quality: "partial", relevance: "functional", reason: "Main",
      claims: [], gaps: ["No precise behavior"], scopeNote: "Explicit", evidence: [{ field: "Title", quote: "Main" }] }],
  };
  writeJson(join(root, packet.output), draft);
  assert.throws(() => execute(root, "local", "submit", packet.taskId), /Missing assessments: 2/);
  draft.assessments.push({ ...draft.assessments[0]!, ticketId: "2" });
  writeJson(join(root, packet.output), draft);
  assert.throws(() => execute(root, "local", "submit", packet.taskId), /Unsupported quote/);
  execute(root, "local", "retry", packet.taskId);
  execute(root, "local", "next");
  draft.assessments[1]!.evidence = [{ field: "Title", quote: "Detail" }];
  writeJson(join(root, packet.output), draft);
  execute(root, "local", "submit", packet.taskId);
  assert.equal(diagnoseAdo(root, local, []).workload.reusable, 1);
  write(base + "Changed");
  const forecast = diagnoseAdo(root, local, ["input/ado/export"]);
  assert.equal(forecast.workload.changed, 2);
  assert.equal(diagnoseAdo(root, local, []).workload.reusable, 1);
  run();
  const rerun = execute(root, "local", "next");
  assert.ok("taskId" in rerun);
  assert.equal(rerun.taskId, packet.taskId);
  assert.notEqual(rerun.inputVersion, packet.inputVersion);
});

test("missing tickets survive repeated exports and cached transitions without changing the source audit", t => {
  const { root, write, run, dir } = fixture(t);
  const one = "1;User Story;Existing;;1;First";
  const two = "2;Task;Detail;1;;Second";
  write(headers + one);
  const narrow = run();
  write(headers + one + "\n" + two);
  const full = run();
  write(headers + one);
  assert.throws(() => run(), ImportStopped);
  assert.equal(readArtifact(root, "local").snapshotId, full.snapshotId);
  const missing = run(local, [dir], preflightAdo(root, local, [dir]).confirmationId);
  assert.equal(missing.reused, true);
  assert.equal(missing.missingCount, 1);
  assert.deepEqual(missing.audit.missing, [{ id: "2", status: "missing-from-export", lastSeen: full.snapshotId }]);
  assert.deepEqual(run().audit.missing, missing.audit.missing);
  assert.equal(JSON.parse(readFileSync(join(root, narrow.path, "audit.json"), "utf8")).missing, undefined);
  write(headers + one.replace("First", "Third"));
  assert.deepEqual(run().audit.missing, missing.audit.missing);
  execute(root, "local", "plan");
  const trace = execute(root, "local", "trace", "2");
  assert.ok("coverage" in trace && trace.coverage === "unassessed");
  write(headers + one + "\n" + two);
  assert.deepEqual(run().audit.missing, []);
  const status = execute(root, "local", "plan");
  assert.ok("missingCount" in status && status.missingCount === 0);
});

test("diagnostics measures generated contexts without activating a candidate or exposing cell values", t => {
  const { root, dir, write, run } = fixture(t);
  write(headers + "1;Feature;Private title;;;Secret\n2;User Story;Story;1;;\n3;Task;Child;2;;");
  write("ID;Work Item Type;Title;Assumptions\n4;Task;Other;Private note", "other.csv");
  const report = diagnoseAdo(root, local, [dir]);
  assert.deepEqual(diagnoseAdo(root, local, [dir]), report);
  assert.deepEqual(readdirSync(root), ["input"]);
  assert.doesNotMatch(JSON.stringify(report), /Private|Secret|export.csv/);
  assert.equal(report.comparison.activeSnapshotId, null);
  assert.equal(report.comparison.missingCount, 0);
  assert.equal(report.workload.newTasks, 3);
  assert.deepEqual(report.columns.find(c => c.field === "Assumptions"), { field: "Assumptions", present: 1, filled: 1 });
  assert.deepEqual(report.groups, { total: 3, targets: 4, bySize: { 1: 2, 2: 1 },
    withoutTargetFragments: 1, withoutAnyFragments: 0 });
  assert.equal(report.context.repeatedTickets, 1);
  const snapshot = run();
  assert.equal(snapshot.snapshotId, report.snapshotId);
  const folder = join(root, snapshot.path, "contexts");
  const sizes = readdirSync(folder).map(f => readFileSync(join(folder, f)).length);
  assert.equal(report.context.snapshotBytes, sizes.reduce((n, size) => n + size, 0));
  assert.ok(report.context.bytes < report.context.snapshotBytes);
  assert.equal(report.context.savedBytes, report.context.snapshotBytes - report.context.bytes);
  assert.ok(report.context.maxBytes < Math.max(...sizes));
  writeJson(join(root, "config/tasks.local.json"), []);
  assert.deepEqual(diagnoseAdo(root, local, []).workload, { mode: "manual" });
});

test("diagnostics separates inherited, new and returned IDs and preserves active queue", t => {
  const { root, dir, write, run } = fixture(t);
  const source = (ids: number[]) => write(headers + ids.map(n => n + ";Task;Task;;;").join("\n"));
  source([1, 2, 3, 4]);
  const first = run();
  source([3, 4]);
  const second = run(local, [dir], preflightAdo(root, local, [dir]).confirmationId);
  execute(root, "local", "plan");
  const packet = execute(root, "local", "next");
  const pointer = join(root, "data/local/ado/current.json");
  const queue = join(root, "state/local/queue.json");
  const before = [pointer, queue].map(p => readFileSync(p, "utf8"));
  source([2, 4, 5]);
  const { comparison } = diagnoseAdo(root, local, [dir]);
  assert.deepEqual(comparison, {
    activeSnapshotId: second.snapshotId, previousTickets: 2, common: 1, added: 1, returned: 1,
    missingCount: 2, newlyMissing: 1, inherited: 1,
    missingByType: { Task: 2 }, missingByLastSeen: { [first.snapshotId]: 1, [second.snapshotId]: 1 },
  });
  assert.equal(diagnoseAdo(root, local, []).comparison.inherited, 2);
  assert.deepEqual([pointer, queue].map(p => readFileSync(p, "utf8")), before);
  assert.deepEqual(execute(root, "local", "resume"), packet);
  assert.equal(run(local, [dir], preflightAdo(root, local, [dir]).confirmationId).missingCount, comparison.missingCount);
});

test("diagnostics CLI reads the active raw copy and rejects corruption", t => {
  const { root, dir, write, run } = fixture(t);
  write(headers + "1;Task;Private title;;;");
  const snapshot = run();
  writeJson(join(root, "config/project.local.json"), local);
  write("invalid");
  const cli = () => execFileSync(process.execPath, [resolve("src/cli.ts"), "ado-diagnostics", "local"],
    { cwd: root, encoding: "utf8", stdio: "pipe" });
  assert.equal(JSON.parse(cli()).snapshotId, snapshot.snapshotId);
  writeFileSync(join(root, snapshot.path, "raw", dir, "export.csv"), "invalid");
  assert.throws(cli, /integrity/);
});

test("preflight binds confirmation to the candidate, configuration and active snapshot", t => {
  const { root, write, dir, run } = fixture(t);
  const item = "1;User Story;Story;;;Text";
  const full = headers + item + "\n2;Task;Child;1;;Details";
  write(full);
  const inspect = () => preflightAdo(root, local, [dir]);
  assert.equal(inspect().status, "ready-with-warnings");
  assert.deepEqual(readdirSync(root), ["input"]);
  const initial = run();
  execute(root, "local", "plan");
  const packet = execute(root, "local", "next");
  const queue = join(root, "state/local/queue.json");
  const state = readFileSync(queue);
  write(headers + item);
  const report = inspect();
  assert.equal(report.status, "confirmation-required");
  assert.equal(report.newlyMissing, 1);
  assert.ok(report.confirmationId);
  assert.deepEqual(inspect(), report);
  assert.throws(() => run(), (error: unknown) => error instanceof ImportStopped &&
    error.report.confirmationId === report.confirmationId);
  assert.deepEqual(readFileSync(queue), state);
  assert.deepEqual(execute(root, "local", "resume"), packet);
  assert.equal(readArtifact(root, "local").snapshotId, initial.snapshotId);
  const approve = () => run(local, [dir], report.confirmationId);
  assert.throws(() => run({ ...local, targetRelease: "2" }, [dir], report.confirmationId), /Stale/);
  write(headers + item + " changed");
  assert.throws(approve, /Stale/);
  write(full + "\n3;Bug;New;;;");
  const updated = run();
  write(headers + item);
  assert.throws(approve, /Stale/);
  assert.equal(readArtifact(root, "local").snapshotId, updated.snapshotId);
  const accepted = run(local, [dir], inspect().confirmationId);
  assert.equal(accepted.confirmed, true);
  assert.equal(accepted.missingCount, 2);
  assert.equal(accepted.reused, true);
  assert.equal(inspect().newlyMissing, 0);
  assert.equal(run().missingCount, 2);
});

test("field loss and status regression require confirmation even with unchanged ID count", t => {
  const { root, write, dir, run } = fixture(t);
  const inspect = () => preflightAdo(root, local, [dir]);
  write(headers + "1;User Story;Story;;;Text\n2;Task;Child;;;");
  const initial = run();
  write(headers + "1;User Story;Story;;;\n2;Task;Child;;;");
  assert.deepEqual(inspect().lostFields, ["Description"]);
  assert.throws(() => run(), ImportStopped);
  write(headers + "1;User Story;Story;;;Text\n2;Test Case;Child;;;");
  assert.equal(inspect().noLongerIncluded, 1);
  assert.throws(() => run(), ImportStopped);
  write(headers + "1;Test Case;Other;;;");
  assert.equal(inspect().status, "blocked");
  assert.throws(() => run(local, [dir], "a".repeat(64)), ImportStopped);
  assert.equal(readArtifact(root, "local").snapshotId, initial.snapshotId);
});

test("cached candidate must match every generated artifact before confirmation", t => {
  const { root, write, dir, run } = fixture(t);
  write(headers + "1;Task;One;;;\n2;Task;Two;;;");
  const full = run();
  write(headers + "1;Task;One;;;");
  assert.throws(() => run(), ImportStopped);
  const { snapshotId, confirmationId } = preflightAdo(root, local, [dir]);
  for (const name of ["manifest.json", "tasks.json", "audit.json", "tickets/1.json",
    "context-items/1.json", "contexts/group-1.json"]) {
    const file = join(root, "data/local/ado/snapshots", snapshotId, name);
    const original = readFileSync(file);
    writeFileSync(file, "{}");
    assert.throws(() => run(local, [dir], confirmationId), /integrity/);
    assert.equal(readArtifact(root, "local").snapshotId, full.snapshotId);
    writeFileSync(file, original);
  }
});

test("additional evidence configuration rejects duplicate, reserved and release fields", () => {
  for (const additionalEvidence of [[" "], ["Note", " Note "], ["Title"], ["Description"], ["Build"], ["Parent"]]) {
    assert.equal(projectSchema.safeParse({ ...local, adoFields: { additionalEvidence } }).success, false);
  }
  assert.equal(projectSchema.safeParse({ ...local, adoFields: { additionalEvidence: ["Assumptions", "Details"] } }).success, true);
});

test("Assumptions retains raw provenance and normalized quotes only for the target ID", t => {
  const { root, write, run } = fixture(t);
  const html = "<p>Only after approval.</p>";
  write("ID;Work Item Type;Title;Assumptions;Other;Build\n1;User Story;Main;" + html +
    ";Hidden value;1\n2;User Story;Other;Different text;;1");
  const imported = run();
  assert.deepEqual(imported.unknownColumns, [{ field: "Other", present: 2, filled: 1 }]);
  assert.deepEqual(imported.ticket("1").sources[0].rawFields.Assumptions, html);
  const context = readArtifact(root, "local", "1");
  assert.doesNotMatch(JSON.stringify(context), /Hidden value/);
  assert.deepEqual(context.tickets[0].fragments,
    [{ field: "Assumptions", id: "1/Assumptions", text: "Only after approval." }]);
  execute(root, "local", "plan");
  const packet = execute(root, "local", "next");
  assert.ok("taskId" in packet);
  const draft = (fragmentId: string, quote: string) => writeJson(join(root, packet.output), {
    taskId: packet.taskId, inputVersion: packet.inputVersion, references: packet.inputs.map(i => i.ref),
    summary: "Approval condition", questions: [], assessments: [{
      ticketId: "1", relevance: "functional", quality: "partial", reason: "Approval condition",
      evidence: [{ field: "Assumptions", quote: "Only after approval." }], gaps: ["Confirm assumption"],
      claims: [{ id: "C-1-approval", fragmentId, quote, statement: "Assumes approval.", kind: "requirement",
        conditions: ["After approval"], exceptions: [] }],
    }],
  });
  draft("2/Assumptions", "Different text");
  assert.throws(() => execute(root, "local", "submit", packet.taskId), /Unsupported claim quote/);
  draft("1/Assumptions", "Only after approval.");
  execute(root, "local", "submit", packet.taskId);
  const trace = execute(root, "local", "trace", "1");
  assert.ok("claims" in trace);
  assert.equal(trace.claims[0]?.fragmentId, "1/Assumptions");
  assert.equal(trace.claims[0]?.quote, "Only after approval.");
});

test("additional evidence changes only affected versions and snapshot diagnostics use the imported settings", t => {
  const { root, dir, write, run } = fixture(t);
  const csv = (value: string) => "ID;Work Item Type;Title;Build;Extra / Notes;Empty;Tags;Unknown\n" +
    "1;User Story;One;1;" + value + ";;tag;Private\n2;User Story;Two;1;;;;";
  write(csv("First note"));
  const first = run();
  execute(root, "local", "plan");
  for (const ticketId of ["1", "2"]) {
    const task = execute(root, "local", "next");
    assert.ok("taskId" in task);
    const title = ticketId === "1" ? "One" : "Two";
    writeJson(join(root, task.output), {
      taskId: task.taskId, inputVersion: task.inputVersion, references: task.inputs.map(i => i.ref),
      summary: title, questions: [], assessments: [{ ticketId, relevance: "context", quality: "partial",
        reason: title, claims: [], gaps: [], evidence: [{ field: "Title", quote: title }] }],
    });
    execute(root, "local", "submit", task.taskId);
  }
  const config = (...additionalEvidence: string[]) => ({ ...local, adoFields: { additionalEvidence } });
  const empty = config("Missing", "Empty");
  assert.equal(diagnoseAdo(root, empty, [dir]).workload.reusable, 2);
  assert.notEqual(run(empty).snapshotId, first.snapshotId);
  const current = config("Empty", "Extra / Notes", "Missing");
  const report = preflightAdo(root, current, [dir]);
  assert.deepEqual(report.evidenceColumns, [
    { field: "Assumptions", present: 0, filled: 0 }, { field: "Empty", present: 2, filled: 0 },
    { field: "Extra / Notes", present: 2, filled: 1 }, { field: "Missing", present: 0, filled: 0 },
  ]);
  assert.deepEqual(report.unknownColumns, [{ field: "Unknown", present: 2, filled: 1 }]);
  assert.doesNotMatch(JSON.stringify(report), /Private|First note/);
  assert.equal(report.issueCounts["missing-evidence-column"], 1);
  const candidate = diagnoseAdo(root, current, [dir]);
  assert.equal(candidate.workload.reusable, 1);
  assert.equal(candidate.workload.changed, 1);
  const added = run(current);
  assert.equal(added.ticket("1").fragments[0].id, "1/Extra%20%2F%20Notes");
  assert.equal(run(config("Missing", "Extra / Notes", "Empty")).reused, true);
  assert.deepEqual(diagnoseAdo(root, local, []).unknownColumns, report.unknownColumns);
  const plan = execute(root, "local", "plan");
  assert.ok("completed" in plan && plan.completed === 1);
  const packet = execute(root, "local", "next");
  assert.ok("taskId" in packet && packet.taskId === "inspect-US-1");
  write(csv("Second note"));
  assert.equal(diagnoseAdo(root, current, [dir]).workload.changed, 1);
  assert.deepEqual(preflightAdo(root, empty, [dir]).lostFields, ["Extra / Notes"]);
  assert.throws(() => run(empty), ImportStopped);
  assert.equal(readArtifact(root, "local").snapshotId, added.snapshotId);
});

test("compact packets share the contract and preserve evidence, hierarchy and exact byte budgets", t => {
  const { root, write, run } = fixture(t);
  const rows = [
    "12;User Story;Root;11;1;First  line #21",
    "14;Task;B;12;;B", "13;Task;A;12;;A", "11;Feature;Feature;10;;Feature",
    "10;Epic;Epic;;;Epic", "21;Task;Linked;;;Linked",
  ];
  write(headers + rows.join("\n"));
  const snapshot = run();
  const status = execute(root, "local", "plan");
  const task = execute(root, "local", "next");
  assert.ok("taskId" in task && "nextBytes" in status);
  const raw = readFileSync(join(root, task.inputs[0]!.path), "utf8");
  assert.equal(status.nextBytes, Buffer.byteLength(raw));
  assert.ok(status.nextBytes < readFileSync(join(root, snapshot.path, "contexts/story-12.json")).length);
  const data = JSON.parse(raw);
  assert.deepEqual(data.parentChain, ["11", "10"]);
  assert.deepEqual(data.targetIds, ["12", "13", "14"]);
  assert.deepEqual(data.children, ["13", "14"]);
  assert.deepEqual(data.mentions, ["21"]);
  assert.equal(data.tickets[0].fragments[0].text, "First  line #21");
  assert.equal(data.tickets[0].reason, undefined);
  assert.equal(data.related, undefined);
  assert.equal(data.tickets.find((t: { id: string }) => t.id === "14").release.inferredValue, "1");
  const full = join(root, snapshot.path, "contexts/story-12.json");
  const source = JSON.parse(readFileSync(full, "utf8"));
  writeFileSync(full, JSON.stringify(Object.fromEntries(Object.entries(source).reverse())));
  assert.deepEqual(execute(root, "local", "resume"), task);
  writeJson(full, source);
  write(headers + rows.toReversed().join("\n"));
  run();
  assert.deepEqual(execute(root, "local", "resume"), task);
  assert.equal(readFileSync(join(root, task.inputs[0]!.path), "utf8"), raw);
  const schema = join(root, task.schema);
  writeFileSync(schema, "{}");
  execute(root, "local", "resume");
  assert.deepEqual(JSON.parse(readFileSync(schema, "utf8")), formatFor("assess-ado"));
  writeJson(join(root, task.output), {
    taskId: task.taskId, inputVersion: task.inputVersion, references: task.inputs.map(i => i.ref),
    summary: "Review", questions: [], assessments: data.targetIds.map((id: string) => ({
      ticketId: id, relevance: "context", quality: "partial", reason: "Review", scopeNote: "Release",
      claims: [], gaps: [], evidence: [{ field: "Title", quote: data.tickets.find((t: {id: string}) => t.id === id).title }],
    })),
  });
  execute(root, "local", "submit", task.taskId);
  const next = execute(root, "local", "next");
  assert.ok("schema" in next);
  assert.equal(next.schema, task.schema);
  write(headers + rows.join("\n").replace("First  line", "First line"));
  run();
  const changed = execute(root, "local", "plan");
  assert.ok("tasks" in changed && changed.tasks.some(t => t.id === task.taskId && t.outdated));
});

test("old byte-based assessment survives reordered input only with a matching contract and evidence", t => {
  const { root, write, run, dir } = fixture(t);
  const rows = ["1;User Story;One;;1;One", "3;Task;Three;1;;Three", "2;Task;Two;1;;Two"];
  write(headers + rows.join("\n"));
  const snapshot = run();
  execute(root, "local", "plan");
  const path = join(root, "state/local/queue.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  const task = JSON.parse(readFileSync(join(root, snapshot.path, "tasks.json"), "utf8"))[0];
  const bytes = readFileSync(join(root, snapshot.path, "contexts/story-1.json"), "utf8");
  const inputVersion = taskFingerprint(root, "local")(task, [hash(bytes)], [], []);
  const result = {
    taskId: task.id, inputVersion, summary: "Legacy", references: ["input:story-1.json"], questions: [],
    assessments: JSON.parse(bytes).tickets.map((t: {id: string; title: string}) => ({
      ticketId: t.id, relevance: "context", quality: "partial", reason: "Review", scopeNote: "Release",
      claims: [], gaps: [], evidence: [{ field: "Title", quote: t.title }],
    })),
  };
  const published = hash(JSON.stringify(result, null, 2) + "\n");
  writeJson(join(root, "data/local/results", task.id, published + ".json"), result);
  Object.assign(state.records[0], { status: "completed", inputVersion, published });
  state.continuity.tickets["1"] = { assessedIn: snapshot.snapshotId, assessment: { taskId: task.id, digest: published }, rules: [] };
  writeJson(path, state);
  write(headers + rows.toReversed().join("\n"));
  assert.equal(diagnoseAdo(root, local, [dir]).workload.reusable, 1);
  run();
  const plan = execute(root, "local", "plan");
  assert.ok("action" in plan && plan.action === "done");
  write(headers + rows.join("\n").replace("One;;", "Changed;;"));
  assert.equal(diagnoseAdo(root, local, [dir]).workload.changed, 1);
  run();
  execute(root, "local", "plan");
  write(headers + rows.join("\n"));
  assert.equal(diagnoseAdo(root, local, [dir]).workload.reusable, 1);
  run();
  const restored = execute(root, "local", "plan");
  assert.ok("action" in restored && restored.action === "done");
  writeFileSync(join(root, "data/local/results", task.id, published + ".json"), "{}");
  assert.equal(diagnoseAdo(root, local, [dir]).workload.damaged, 1);
  const damaged = execute(root, "local", "plan");
  assert.ok("tasks" in damaged && damaged.tasks[0]?.outdated);
});

test("draft typography recovery rejects ambiguity, altered meaning and misplaced sources, audit stays exact", () => {
  const input = { targetIds: ["1"], tickets: [{ id: "1", type: "Task", title: "A‑B A‐B", fragments: [
    { field: "Description", id: "1/Description", text: "Server‑side 10–20 −5" },
  ], release: { basis: "explicit", scope: "target" } }] };
  const items = assessments.parse([{ ticketId: "1", relevance: "context", quality: "partial", reason: "Review",
    claims: [], gaps: [], evidence: [{ field: "Description", quote: "Server-side" }, { field: "Title", quote: "A-B" }] }]);
  assert.throws(() => validateAssessments(input, items, "draft"), /ambiguous typography/);
  const evidence = items[0]!.evidence;
  assert.equal(evidence[0]!.quote, "Server-side");
  for (const quote of ["10-20", "-5", "server-side", "Server-side  10", "Server-side 11", "A-B"]) {
    evidence[1] = { field: "Description", quote };
    assert.throws(() => validateAssessments(input, items, "draft"), /Unsupported quote/);
  }
  evidence[1] = { field: "Title", quote: "A‑B" };
  assert.throws(() => validateAssessments(input, items), /Unsupported quote/);
  assert.equal(validateAssessments(input, items, "draft"), 1);
  assert.equal(validateAssessments(input, items), 0);
});
