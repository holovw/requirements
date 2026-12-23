import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "csv-parse/sync";
import { z } from "zod";
import { loadProject, projectSchema } from "../src/config.ts";

test("local profile tolerates unknown version fields and never borrows pilot settings", async t => {
  const root = await mkdtemp(join(tmpdir(), "requirements-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "config"));
  const path = join(root, "config/project.local.json");
  await assert.rejects(loadProject("local", root), { code: "ENOENT" });
  await writeFile(path, await readFile("config/project.example.json"));
  const { config, warnings } = await loadProject("local", root);
  assert.equal(config.profile, "local");
  assert.equal(config.releaseField, null);
  assert.ok(warnings.some(w => w.includes("releaseField")));
  assert.ok(warnings.some(w => w.includes("targetRelease")));
  await writeFile(path, await readFile("pilot/config.json"));
  await assert.rejects(loadProject("local", root), /Wrong profile/);
});

test("rejects an empty release field, mistyped keys and unusable ADO URL templates", async () => {
  const { config } = await loadProject("pilot");
  for (const invalid of [
    { releaseField: " " }, { releaseFiled: "Version" },
    { adoUrlTemplate: "https://example.invalid/items/" },
    { adoUrlTemplate: "file:///tmp/{id}" },
  ]) {
    assert.equal(projectSchema.safeParse({ ...config, ...invalid }).success, false);
  }
});

test("pilot CSV preserves ticket IDs, the custom release field and multiline HTML", async () => {
  const { config, warnings } = await loadProject("pilot");
  assert.equal(config.profile, "pilot");
  assert.deepEqual(warnings, []);
  const rows: Record<string, string>[] = parse(await readFile("pilot/ado.csv"), {
    bom: true, columns: true, delimiter: config.csvDelimiter,
  });
  const tickets = new Map(rows.map(row => [row.ID, row]));
  assert.equal(rows.length, 8);
  assert.equal(tickets.size, rows.length);
  assert.equal(rows.filter(row => row["Work Item Type"] === "User Story").length, 4);
  assert.equal(tickets.get("201")?.[config.releaseField], config.targetRelease);
  assert.equal(tickets.get("301")?.Parent, "201");
  assert.equal(tickets.get("301")?.[config.releaseField], "");
  assert.match(tickets.get("201")?.["Acceptance Criteria"] ?? "", /<\/li>\r?\n<li>After a successful upload, refresh/);
});

test("synthetic observations reference existing page elements", async () => {
  const id = z.string().min(1);
  const example = z.object({
    synthetic: z.literal(true),
    revision: id,
    page: z.object({ id, title: id, route: id }),
    elements: z.array(z.object({ id, pageId: id, title: id })).min(1),
    observations: z.array(z.object({
      id, elementId: id, source: id, behavior: id, endpoint: id.optional(),
    })).min(1),
  }).parse(JSON.parse(await readFile("pilot/observations.json", "utf8")));
  const elements = new Set(example.elements.map(element => element.id));
  assert.equal(elements.size, example.elements.length);
  for (const element of example.elements) assert.equal(element.pageId, example.page.id);
  for (const observation of example.observations) assert.ok(elements.has(observation.elementId));
});
