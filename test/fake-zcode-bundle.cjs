// Stand-in for the ZCode bundle zcode.cjs (0.18.3) in tests of "zcli login-key" (test/zcli.test.mjs). It keeps the
// shapes zcli looks for: the export object of the bundle API with configureCodingPlanApiKey, its initializer called as
// (init(),api), and the main call at the end. Run as a CLI it answers --version only.
// configureCodingPlanApiKey does what the real one does to files (persistStandaloneCodingPlanConnection): writes
// defaultModelSelection into ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, and appends {apiKey, providerId, credentials, secret,
// personal, builtin} as a JSON line to the file named by FAKE_BUNDLE_RECORD. The key "rejected" throws.
"use strict";
var fs = require("node:fs");
var h0 = (t, m) => { for (var k in m) Object.defineProperty(t, k, { get: m[k], enumerable: true }); };
var Vee={};h0(Vee,{ZCodeCliLoginError:()=>U5,configureCodingPlanApiKey:()=>_$c});
var U5 = class extends Error {};
var ready = false;
var Hee = () => { ready = true; };
async function Hy(){return(Hee(),Vee)}
async function _$c(e){
  if (!ready) throw new Error("the API was not initialised");
  var t = e.apiKey.trim();
  if (t === "rejected") throw new U5("API key rejected.");
  var personal = e.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
  var builtin = e.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  if (!builtin) throw new U5("ZCODE_BUILTIN_PROVIDER_CONFIG_FILE is required for login");
  var cfg = fs.existsSync(personal) ? JSON.parse(fs.readFileSync(personal, "utf8")) : { config: {} };
  cfg.config.defaultModelSelection = { providerId: "account:zai-individual-coding-plan", modelId: "GLM-5.4" };
  fs.writeFileSync(personal, JSON.stringify(cfg));
  if (process.env.FAKE_BUNDLE_RECORD) fs.appendFileSync(process.env.FAKE_BUNDLE_RECORD, JSON.stringify({ apiKey: t, providerId: e.providerId,
    credentials: e.env.ZCODE_CREDENTIALS_FILE, secret: e.env.ZCODE_CREDENTIAL_SECRET_FILE, personal, builtin }) + "\n");
  return { configPath: personal, model: "account:zai-individual-coding-plan/GLM-5.4", providerId: e.providerId };
}
function Dst(){}
Dst();lQc();async function lQc(){let e=process.argv.slice(2);if(e[0]==="--version")process.stdout.write("0.18.3\n");else{process.stderr.write("Error: fake bundle: only --version\n");process.exitCode=1}}
