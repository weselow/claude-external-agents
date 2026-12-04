import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCsv, levelSlug, queryModels } from "../aa-query.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "aa-query.mjs");

// Small sample in the shape aa-extract.mjs writes: BOM, quoted model names with commas, CRLF on one line.
const SAMPLE =
  "\uFEFFslug,model,effort,intelligence_index,cap_engineering,deprecated,deprecated_to,ii_time_per_task_min\n" +
  'sol,"Sol (Max, Default)",max,44.1,50.2,1,sol-2,12.5\r\n' +
  "sol-high,Sol (High),high,40,45,1,sol-2,8\n" +
  'odd,"Say ""hi""",low,,,0,,\n' +
  "glm,GLM (Max),max,41.7,48,0,,20";

const MODELS = {
  codex: { models: [{ id: "sol-id", title: "Sol", aa_slug: "sol", reasoning_levels: ["high", "max", "ultra"] }] },
  glm: { models: [{ id: "glm-id", title: "GLM", aa_slug: null, reasoning_levels: ["max"] }] },
};

test("parseCsv strips BOM, keeps commas and escaped quotes inside quotes, tolerates CRLF", () => {
  const rows = parseCsv(SAMPLE);
  assert.equal(rows.length, 4);
  assert.equal(Object.keys(rows[0])[0], "slug");
  assert.equal(rows[0].model, "Sol (Max, Default)");
  assert.equal(rows[0].ii_time_per_task_min, "12.5");
  assert.equal(rows[2].model, 'Say "hi"');
});

test("levelSlug: max has no suffix, other levels get -<effort>", () => {
  assert.equal(levelSlug("sol", "max"), "sol");
  assert.equal(levelSlug("sol", "high"), "sol-high");
});

test("queryModels: one result per level, missing level is null with no neighbour substituted", () => {
  const res = queryModels(MODELS, parseCsv(SAMPLE));
  const sol = res.filter((r) => r.agent === "codex");
  assert.deepEqual(sol.map((r) => r.effort), ["high", "max", "ultra"]);
  assert.equal(sol[0].data.intelligence_index, "40");
  assert.equal(sol[1].data.intelligence_index, "44.1");
  assert.equal(sol[2].data, null);
});

test("queryModels: deprecated fields pass through", () => {
  const max = queryModels(MODELS, parseCsv(SAMPLE)).find((r) => r.effort === "max" && r.agent === "codex");
  assert.equal(max.data.deprecated, "1");
  assert.equal(max.data.deprecated_to, "sol-2");
});

test("queryModels: model without aa_slug has no data", () => {
  const glm = queryModels(MODELS, parseCsv(SAMPLE)).filter((r) => r.agent === "glm");
  assert.equal(glm.length, 1);
  assert.equal(glm[0].data, null);
});

test("CLI prints a table and --json, honours --csv and --models", () => {
  const dir = mkdtempSync(join(tmpdir(), "aa-query-"));
  try {
    writeFileSync(join(dir, "s.csv"), SAMPLE);
    writeFileSync(join(dir, "m.json"), JSON.stringify(MODELS));
    const args = [script, "--csv", join(dir, "s.csv"), "--models", join(dir, "m.json")];
    const table = spawnSync(process.execPath, args, { encoding: "utf8" });
    assert.equal(table.status, 0, table.stderr);
    assert.match(table.stdout, /codex\s+Sol\s+max\s+44\.1/);
    assert.match(table.stdout, /ultra\s+нет данных/);
    assert.match(table.stdout, /-> sol-2/);
    const json = spawnSync(process.execPath, [...args, "--json"], { encoding: "utf8" });
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.length, 4);
    assert.equal(parsed[0].slug, "sol-high");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: unknown flag and missing CSV fail with code 2", () => {
  assert.equal(spawnSync(process.execPath, [script, "--nope"], { encoding: "utf8" }).status, 2);
  const r = spawnSync(process.execPath, [script, "--csv", join(tmpdir(), "no-such-aa.csv")], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /aa-query:/);
});
