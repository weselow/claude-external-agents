// Look up our models (plugin/config/models.json, field aa_slug) in the Artificial Analysis table
// (aa-models.csv written by aa-extract.mjs): one line per model and reasoning level.
//
// Usage: node aa-query.mjs [--json] [--csv <aa-models.csv>] [--models <models.json>]

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const FIELDS = ["intelligence_index", "cap_engineering", "ii_time_per_task_min", "deprecated", "deprecated_to"];

const fail = (msg) => {
  process.stderr.write(`aa-query: ${msg}\n`);
  process.exit(2);
};

// RFC 4180 style: quoted fields may hold commas, newlines and "" for a quote.
function splitCsv(text) {
  const rows = [[]];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { rows.at(-1).push(field); field = ""; }
    else if (ch === "\n") { rows.at(-1).push(field); field = ""; rows.push([]); }
    else if (ch !== "\r") field += ch;
  }
  rows.at(-1).push(field);
  return rows.filter((r) => r.length > 1 || r[0] !== "");
}

export function parseCsv(text) {
  const [header, ...rows] = splitCsv(text.replace(/^\uFEFF/, ""));
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

// In the AA table the max level has the bare slug; other levels end with -<effort>.
export const levelSlug = (slug, effort) => (effort === "max" ? slug : `${slug}-${effort}`);

// No neighbouring level is substituted: a level absent from the table has data = null.
export function queryModels(config, rows) {
  const bySlug = new Map(rows.map((r) => [r.slug, r]));
  const out = [];
  for (const [agent, { models = [] }] of Object.entries(config)) {
    for (const m of models) {
      for (const effort of m.reasoning_levels ?? []) {
        const slug = m.aa_slug ? levelSlug(m.aa_slug, effort) : null;
        out.push({ agent, model: m.title ?? m.id, effort, slug, data: (slug && bySlug.get(slug)) || null });
      }
    }
  }
  return out;
}

function toJson(results) {
  return results.map(({ data, ...r }) => ({
    ...r,
    ...Object.fromEntries(FIELDS.map((f) => [f, data ? data[f] : null])),
  }));
}

function toTable(results) {
  const head = ["agent", "model", "effort", "ii", "cap_eng", "min/task", "deprecated"];
  const lines = results.map(({ agent, model, effort, data }) => {
    if (!data) return [agent, model, effort, "нет данных", "", "", ""];
    const dep = data.deprecated === "1" ? `yes -> ${data.deprecated_to || "?"}` : "";
    return [agent, model, effort, data.intelligence_index || "-", data.cap_engineering || "-", data.ii_time_per_task_min || "-", dep];
  });
  const all = [head, ...lines];
  const width = head.map((_, i) => Math.max(...all.map((l) => l[i].length)));
  return all.map((l) => l.map((c, i) => c.padEnd(width[i])).join("  ").trimEnd()).join("\n");
}

function parseArgs(argv) {
  const opts = { json: false, csv: join(here, "aa-models.csv"), models: join(here, "..", "..", "plugin", "config", "models.json") };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--csv" || a === "--models") {
      if (!argv[i + 1]) fail(`${a} needs a path`);
      opts[a.slice(2)] = argv[++i];
    } else fail(`unknown argument: ${a}`);
  }
  return opts;
}

function readText(path, what) {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    return fail(`cannot read ${what} ${path}: ${e.code ?? e.message}`);
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  let config;
  try {
    config = JSON.parse(readText(opts.models, "models"));
  } catch (e) {
    fail(`bad JSON in ${opts.models}: ${e.message}`);
  }
  const results = queryModels(config, parseCsv(readText(opts.csv, "CSV")));
  process.stdout.write((opts.json ? JSON.stringify(toJson(results), null, 2) : toTable(results)) + "\n");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
