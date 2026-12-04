// Extract Artificial Analysis model quality data (Intelligence Index etc.)
// into a table for model-routing decisions.
//
// How it works:
//  1. Fetch https://artificialanalysis.ai/models HTML.
//  2. Pull encrypted data-blob manifests (path + AES key) from the RSC payload.
//  3. Download each blob, decrypt (AES-256-GCM, IV = sha256(key)[0:12]), gunzip.
//  4. Take the blob shaped {models:[...]}, write aa-models.json (raw) + aa-models.csv.
//
// Usage: node aa-extract.mjs [outdir]

import { createHash, createDecipheriv } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const outdir = process.argv[2] ?? ".";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const fetchBuf = async (url) =>
  Buffer.from(await (await fetch(url, { headers: { "user-agent": UA } })).arrayBuffer());

const html = await fetchBuf("https://artificialanalysis.ai/models").then((b) => b.toString());

const manifests = [
  ...html.matchAll(
    /\\"manifest\\":\{\\"path\\":\\"(\/data\/[a-f0-9]+\.txt)\\",\\"key\\":\\"([a-f0-9]{64})\\"/g,
  ),
].map((m) => ({ path: m[1], key: m[2] }));
if (manifests.length === 0) throw new Error("no data-blob manifests found in page HTML");

let json = null;
for (const { path, key } of manifests) {
  try {
    const raw = await fetchBuf(`https://artificialanalysis.ai${path}`);
    const iv = createHash("sha256").update(Buffer.from(key, "hex")).digest().subarray(0, 12);
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "hex"), iv);
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const candidate = gunzipSync(
      Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]),
    );
    if (JSON.parse(candidate).models) {
      json = candidate;
      console.log("models blob:", path);
      break;
    }
    console.log("skip", path, "(different dataset)");
  } catch (e) {
    console.log("skip", path, `(${e.message.slice(0, 40)})`);
  }
}
if (!json) throw new Error("no blob contained {models:[...]}");

const models = JSON.parse(json).models;
console.log("decrypted json:", json.length, "bytes; models:", models.length);

mkdirSync(outdir, { recursive: true });
writeFileSync(join(outdir, "aa-models.json"), json);

const r1 = (v) => (v == null ? "" : Math.round(v * 10) / 10);
const r2 = (v) => (v == null ? "" : Math.round(v * 100) / 100);
const cols = [
  ["slug", (x) => x.slug],
  ["model", (x) => x.name],
  ["effort", (x) => x.effort?.label ?? (x.isReasoning ? "" : "non-reasoning")],
  ["intelligence_index", (x) => r1(x.intelligenceIndex)],
  ["progress_index", (x) => r1(x.progressIndex)],
  ["is_reasoning", (x) => (x.isReasoning ? "1" : "0")],
  ["release_date", (x) => x.releaseDate ?? ""],
  ["deprecated", (x) => (x.deprecated ? "1" : "0")],
  ["deprecated_to", (x) => x.release?.deprecatedTo ?? ""],
  ["open_weights", (x) => (x.isOpenWeights ? "1" : "0")],
  ["license", (x) => x.licenseName ?? ""],
  ["params_b", (x) => r1(x.parameters)],
  ["active_params_b", (x) => r1(x.inferenceParametersActiveBillions)],
  ["context_window_k", (x) => (x.contextWindowTokens == null ? "" : Math.round(x.contextWindowTokens / 1024))],
  ["cap_finance", (x) => r1(x.capabilities?.financeAndAccounting)],
  ["cap_strategy_ops", (x) => r1(x.capabilities?.strategyAndOps)],
  ["cap_legal", (x) => r1(x.capabilities?.legal)],
  ["cap_healthcare", (x) => r1(x.capabilities?.healthcareAndMedical)],
  ["cap_engineering", (x) => r1(x.capabilities?.engineering)],
  ["cap_economics", (x) => r1(x.capabilities?.economics)],
  ["price_in_$perM", (x) => x.price1mInputTokens ?? ""],
  ["price_out_$perM", (x) => x.price1mOutputTokens ?? ""],
  ["cache_hit_$perM", (x) => x.cacheHitPrice ?? ""],
  ["ii_cost_per_task_$", (x) => r2(x.intelligenceIndexCostPerTask)],
  ["ii_time_per_task_min", (x) => r1(x.intelligenceIndexTimePerTask)],
];
const esc = (v) => {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv =
  "\uFEFF" +
  cols.map(([h]) => h).join(",") +
  "\n" +
  [...models]
    .sort((a, b) => (b.intelligenceIndex ?? -1) - (a.intelligenceIndex ?? -1))
    .map((x) => cols.map(([, get]) => esc(get(x))).join(","))
    .join("\n");
writeFileSync(join(outdir, "aa-models.csv"), csv);
console.log("wrote", join(outdir, "aa-models.json"), "and", join(outdir, "aa-models.csv"));
