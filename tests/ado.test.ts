import { writeJson } from "../src/files.ts";
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { importAdo, readArtifact } from "../src/ado/snapshot.ts";
import { markdown } from "../src/ado/markdown.ts";
import { loadProject, type Project } from "../src/config.ts";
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
  const run = (config = local, files = [dir]) => {
    const result = importAdo(root, config, files);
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
  write(base + "Changed");
  run();
  const rerun = execute(root, "local", "next");
  assert.ok("taskId" in rerun);
  assert.equal(rerun.taskId, packet.taskId);
  assert.notEqual(rerun.inputVersion, packet.inputVersion);
});

test("missing tickets survive repeated exports and cached transitions without changing the source audit", t => {
  const { root, write, run } = fixture(t);
  const one = "1;User Story;Existing;;1;First";
  const two = "2;Task;Detail;1;;Second";
  write(headers + one);
  const narrow = run();
  write(headers + one + "\n" + two);
  const full = run();
  write(headers + one);
  const missing = run();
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
