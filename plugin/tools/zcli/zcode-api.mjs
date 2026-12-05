// Entry to the API of the ZCode bundle (zcode.cjs) for "zcli login-key" (CEA-21). The installed ZCode has no TUI
// (@zcode/tui is not shipped) and its CLI signs in only through the browser, while the bundle holds
// configureCodingPlanApiKey, the function the TUI command "/login zai-coding-plan-api-key" calls. The bundle is one
// minified file that runs its CLI at the end: the main call is replaced with an export of the API, then the file is
// compiled as a CommonJS module. Names are minified and change between versions, so they are found by shape:
//   var <api>={};<def>(<api>,{ZCodeCliLoginError:...      the export object of the API
//   (<init>(),<api>)                                       its lazy initializer, as the bundle itself calls it
//   ;<main>();async function <main>(){let e=process.argv.slice(2)   the CLI entry, once
// Checked on ZCode 0.18.3. Another version may have another shape: then null, and the caller says which version.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';

const EXPORT_NAME = '__zcliApi';
const esc = s => s.replace(/[$]/g, '\\$');

/** The bundle source with the CLI entry replaced by an export of the API, or null when a shape is not found. */
export function patchBundle(src) {
  const api = src.match(/var ([\w$]+)=\{\};[\w$]+\(\1,\{ZCodeCliLoginError:/)?.[1];
  const init = api && src.match(new RegExp(`\\(([\\w$]+)\\(\\),${esc(api)}\\)`))?.[1];
  const mains = [...src.matchAll(/;([\w$]+)\(\);async function \1\(\)\{let [\w$]+=process\.argv\.slice\(2\)/g)];
  if (!api || !init || mains.length !== 1) return null;
  const at = mains[0].index + 1;
  const call = mains[0][1] + '();';
  return src.slice(0, at) + `module.exports.${EXPORT_NAME}=()=>(${init}(),${api});` + src.slice(at + call.length);
}

/** The bundle API ({configureCodingPlanApiKey, ...}), or null when this bundle has an unknown shape. */
export function loadBundleApi(file) {
  const src = patchBundle(fs.readFileSync(file, 'utf8'));
  if (!src) return null;
  const mod = new Module(file, null);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod._compile(src, file);
  const api = mod.exports[EXPORT_NAME]?.();
  return typeof api?.configureCodingPlanApiKey === 'function' ? api : null;
}

/** "node <bundle> --version", or "unknown" (for error messages only). */
export function bundleVersion(file) {
  const r = spawnSync(process.execPath, [file, '--version'], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : 'unknown';
}
