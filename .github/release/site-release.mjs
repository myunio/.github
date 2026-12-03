// Bundles one Unio website's Worker, releases it, or checks its staging hostnames.
// website-deploy.yml runs it from a checkout of this repository at the workflow's own
// commit, with the site's fresh checkout of GITHUB_SHA as the working directory. It runs
// no site code.
//
// No process that holds the deploy token, the Google token or the OIDC request variables
// resolves or bundles an import, or reads a site file other than the assets: Wrangler's module
// rules and esbuild can read any file an import, tsconfig.json or package.json names,
// /proc/self/environ included. So the bundle job, which holds none of them, bundles the Worker
// ("bundle"), and the release job uploads that bundle with --no-bundle from a folder outside the
// site ("deploy"). The bundle job's empty environment is what protects it: the module check
// below cannot catch an import that esbuild inlines, such as one marked with { type: "text" }.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";

const ACCOUNT = "288ed9ea6daf5bd29702d1b90b49cd6b";
const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
const ACCESS_ISSUER = "https://uniotechnologies.cloudflareaccess.com";
const SECRETS_PROJECT = "opentofu-state-unio";
const TOOLS = new URL(".", import.meta.url).pathname;
const VERSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const HEX_ID = /^[0-9a-f]{32}$/;
const AUDIENCE = /^[0-9a-f]{64}$/;
const SECRET_VERSION = /^[1-9][0-9]*$/;
const OUTPORT_EXPIRY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
// Wrangler holds the deploy token while it reads every file the config names, so the config may
// use only the keys these sites need. Module rules, blobs, aliases, extra modules, bindings to
// other Workers, tail consumers and Logpush are all refused. A new key needs a review here.
const ALLOWED_KEYS = {
  top: ["name", "compatibility_date", "account_id", "main", "assets", "vars", "observability", "workers_dev", "preview_urls", "env"],
  env: ["staging"],
  staging: ["name", "vars", "assets", "workers_dev", "preview_urls"],
  assets: ["directory", "binding", "html_handling", "not_found_handling", "run_worker_first"],
  observability: ["enabled"],
};
function onlyKeys(object, kind) {
  assert.ok(object && typeof object === "object" && !Array.isArray(object), `wrangler.jsonc ${kind} must be an object.`);
  const extra = Object.keys(object).filter((key) => !ALLOWED_KEYS[kind].includes(key));
  assert.deepEqual(extra, [], `wrangler.jsonc ${kind} uses keys the release does not allow: ${extra.join(", ")}.`);
}
// Staging URLs live here, not in the site repository, so a site cannot point the
// production gate's smoke check at another host behind Access. The first is the release URL.
// A site with turnstile gets its Worker's Turnstile secret as TURNSTILE_SECRET.
const SITES = {
  "myunio/ultraoffice": {
    name: "ultraoffice",
    production: "https://ultraoffice.io",
    staging: ["https://ultraoffice.dev", "https://www.ultraoffice.dev"],
    turnstile: false,
  },
  "myunio/unio-software": {
    name: "unio-software",
    production: "https://unio.software",
    staging: ["https://staging.unio.software"],
    turnstile: true,
  },
};

const env = process.env;
const site = SITES[env.GITHUB_REPOSITORY];
assert.ok(site, "Repository is outside the scoped release allowlist.");
const stage = env.RELEASE_STAGE;
assert.ok(["staging", "production"].includes(stage), "Invalid release stage.");
const workerName = `${site.name}-${stage}`;
assert.equal(env.EXPECTED_WORKER, workerName);
assert.equal(env.EXPECTED_ACCOUNT, ACCOUNT);
assert.equal(env.RELEASE_URL, stage === "staging" ? site.staging[0] : site.production);

// No committed symlink, so every path the config names is a real file in the reviewed checkout.
const symlinks = execFileSync("git", ["ls-files", "-s", "-z"], { encoding: "utf8" }).split("\0")
  .filter((entry) => entry.startsWith("120000 ")).map((entry) => entry.split("\t")[1]);
assert.deepEqual(symlinks, [], `The repository has committed symlinks: ${symlinks.join(", ")}.`);

const settings = JSON.parse(readFileSync(".github/site-release.json", "utf8"));
assert.equal(settings.accountId, ACCOUNT);
const target = settings[stage];
assert.ok(HEX_ID.test(target.kvId), "Pin the live FORM_LIMITS namespace ID in .github/site-release.json.");
assert.ok(AUDIENCE.test(settings.staging.accessAudience), "Pin the live staging Access audience.");
assert.equal(typeof settings.staging.verifyHostname, "boolean");
const verifyHostname = settings.staging.verifyHostname;
// Set true by a reviewed pull request only after a real contact submission from staging reached
// staging Outport. Missing or anything but a boolean stops every release; false stops production.
assert.equal(typeof settings.staging.leadVerified, "boolean",
  "Pin staging.leadVerified in .github/site-release.json (false until a real staging lead reaches Outport).");
if (stage === "production") {
  assert.equal(verifyHostname, true, "Verify the staging hostname before releasing to production.");
  assert.equal(settings.staging.leadVerified, true,
    "A real staging contact submission must reach staging Outport before production: set staging.leadVerified.");
}

const source = JSON.parse(readFileSync("wrangler.jsonc", "utf8")
  .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match, quoted) => quoted ?? "")
  .replace(/,(\s*[}\]])/g, "$1"));
onlyKeys(source, "top");
if (source.env !== undefined) onlyKeys(source.env, "env");
if (source.env?.staging !== undefined) onlyKeys(source.env.staging, "staging");
for (const assets of [source.assets, source.env?.staging?.assets]) if (assets !== undefined) onlyKeys(assets, "assets");
if (source.observability !== undefined) onlyKeys(source.observability, "observability");
const { env: stageConfigs = {}, ...base } = source;
const config = { ...base, ...(stage === "staging" ? stageConfigs.staging : {}) };
assert.equal(config.account_id, ACCOUNT);
assert.equal(config.name, workerName);
assert.equal(config.workers_dev, false);
assert.equal(config.preview_urls, false);
// The account holds no personal data, and whether Workers Logs record visitors' IP
// addresses is unchecked, so every observability setting must be off.
assert.equal(config.observability?.enabled, false, "Turn observability off in wrangler.jsonc.");
assert.ok(!JSON.stringify(config.observability).includes('"enabled":true'), "Turn every observability setting off.");
assert.ok(!("build" in config), "Wrangler would run the build command while holding the deploy token.");
assert.ok(!config.routes && !config.route, "Hostnames are managed by OpenTofu.");
assert.ok(!config.kv_namespaces, "The release file owns the FORM_LIMITS namespace ID.");
assert.ok(!existsSync(".wrangler/deploy/config.json"), "A generated Wrangler config would override the review.");
// Assets come only from the build job's output, and the Worker's code only from the reviewed checkout.
const buildOutput = env.BUILD_OUTPUT;
assert.ok(/^[A-Za-z0-9_-]+$/.test(buildOutput) && buildOutput !== "node_modules", "Invalid build output directory.");
assert.equal(config.assets?.directory, `./${buildOutput}`, "Assets must be the build output directory.");
const main = normalize(String(config.main));
assert.ok(!isAbsolute(main) && !main.startsWith("..") && !main.startsWith(`${buildOutput}/`) && !main.startsWith("node_modules/"),
  "The Worker's main module must be a reviewed file outside the build output.");
assert.equal(config.vars.OUTPORT_URL, stage === "staging" ? "https://staging.outport.app" : "https://outport.app");
if (stage === "staging") {
  assert.equal(config.assets.run_worker_first, true, "Staging assets must pass through the Access check.");
  config.vars = { ...config.vars, ACCESS_ISSUER, ACCESS_AUDIENCE: settings.staging.accessAudience };
}
config.kv_namespaces = [{ binding: "FORM_LIMITS", id: target.kvId }];

async function request(url, token) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${token}` },
  });
  assert.ok(response.ok, `GET ${new URL(url).pathname} returned ${response.status}.`);
  return response.json();
}

async function secretManager(path) {
  assert.ok(env.GOOGLE_TOKEN, "Google release credentials are missing.");
  const url = `https://secretmanager.googleapis.com/v1/projects/${SECRETS_PROJECT}/secrets/${workerName}-${path}`;
  return request(url, env.GOOGLE_TOKEN);
}

// The Worker's release account reads the secrets granted to its environment.
async function releaseSecret(suffix, version = "latest") {
  const result = await secretManager(`${suffix}/versions/${version}:access`);
  const value = Buffer.from(result.payload?.data ?? "", "base64").toString("utf8").trim();
  assert.ok(value, `Secret Manager returned an empty value for ${workerName}-${suffix}.`);
  return value;
}

function mask(value) {
  console.log(`::add-mask::${value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`);
  return value;
}

function parseSecret(value, name) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`Secret Manager returned invalid data for ${name}.`);
  }
}

async function outportLeadToken() {
  const metadata = await secretManager("outport-lead-token");
  const version = metadata.annotations?.["outport-lead-version"];
  const expiry = metadata.annotations?.["outport-lead-expires-at"];
  assert.ok(typeof version === "string" && SECRET_VERSION.test(version), "No Outport lead token version is selected.");
  assert.ok(typeof expiry === "string" && OUTPORT_EXPIRY.test(expiry), "Outport lead token expiry is missing or invalid.");
  const expiresAt = Date.parse(expiry);
  assert.ok(Number.isFinite(expiresAt) && new Date(expiresAt).toISOString() === expiry.replace("Z", ".000Z"),
    "Outport lead token expiry is invalid.");
  assert.ok(expiresAt > Date.now() + FOURTEEN_DAYS_MS, "Outport lead token is expired or expires within 14 days.");
  const lead = parseSecret(await releaseSecret("outport-lead-token", version), "outport-lead-token");
  assert.ok(typeof lead?.value === "string" && lead.value.trim(), "Outport lead token is empty.");
  return lead.value;
}

async function workerSecrets() {
  const secrets = { FORM_LIMIT_KEY: mask(randomBytes(32).toString("hex")) };
  secrets.OUTPORT_TOKEN = mask(await outportLeadToken());
  if (site.turnstile) secrets.TURNSTILE_SECRET = mask(await releaseSecret("turnstile-secret"));
  if (stage === "staging") {
    const pair = parseSecret(await releaseSecret("outport-access-client-secret"), "outport-access-client-secret");
    assert.ok(typeof pair?.client_id_version === "string" && SECRET_VERSION.test(pair.client_id_version)
      && typeof pair.client_secret === "string" && pair.client_secret.trim(),
      "The staging Outport Access pair is incomplete. Complete publication first.");
    const clientId = await releaseSecret("outport-access-client-id", pair.client_id_version);
    secrets.CF_ACCESS_CLIENT_ID = mask(clientId);
    secrets.CF_ACCESS_CLIENT_SECRET = mask(pair.client_secret);
  }
  return secrets;
}

const script = `accounts/${ACCOUNT}/workers/scripts/${workerName}`;
async function cloudflare(token, path) {
  const data = await request(`${CLOUDFLARE_API}/${script}${path}`, token);
  assert.equal(data.success, true, `Cloudflare did not confirm ${path}.`);
  return data.result;
}

async function checkPublicUrlsOff(token) {
  const subdomain = await cloudflare(token, "/subdomain");
  assert.equal(subdomain.enabled, false, "The Worker has a public workers.dev URL.");
  assert.equal(subdomain.previews_enabled, false, "The Worker has public preview URLs.");
}

async function deployment(token) {
  const { deployments } = await cloudflare(token, "/deployments");
  return deployments[0];
}

// The environment without any variable that could carry a credential or redirect
// Wrangler, npm or Node.
function cleanEnv() {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(CLOUDFLARE_|CLOUDFLARE$|CF_|WRANGLER_|GOOGLE_|ACTIONS_ID_TOKEN_|NPM_CONFIG_|NODE_OPTIONS$)/i.test(key)));
}

// Wrangler and its whole dependency tree from this directory's lockfile, in their own
// directory under the runner's temp folder, with npm's user config replaced by an empty file.
// The site's .npmrc and node_modules are never read, and no install script runs.
function installWrangler(work) {
  const dir = join(work, "wrangler");
  mkdirSync(dir);
  for (const file of ["package.json", "package-lock.json"]) copyFileSync(join(TOOLS, file), join(dir, file));
  const npmrc = join(work, "npmrc");
  writeFileSync(npmrc, "", { flag: "wx" });
  execFileSync("npm", ["ci", "--no-audit", "--no-fund", "--ignore-scripts"], {
    cwd: dir,
    env: { ...cleanEnv(), NPM_CONFIG_USERCONFIG: npmrc },
    stdio: "inherit",
  });
  return join(dir, "node_modules", ".bin", "wrangler");
}

// The bundle job's output, and the only module the release uploads.
const bundleDir = join(env.RUNNER_TEMP, "worker-bundle");
const BUNDLE_MODULE = "index.js";
const bundleHash = () => createHash("sha256").update(readFileSync(join(bundleDir, BUNDLE_MODULE))).digest("hex");

// Bundling in a job that holds no secret. The child gets only PATH and an empty home, and
// the config carries only what bundling needs. Wrangler writes each import a module rule
// matches (a Text or Data file, say) as a module beside index.js. Any such module is
// refused: these Workers are one bundled file. No site dependency is installed, so a Worker
// that imports an npm package cannot release.
function bundle() {
  assert.ok(!existsSync(bundleDir), "The bundle directory already exists.");
  const work = mkdtempSync(join(env.RUNNER_TEMP, "site-bundle-"));
  const wranglerBin = installWrangler(work);
  const home = join(work, "home");
  mkdirSync(home);
  const dotenv = join(work, "bundle.env");
  writeFileSync(dotenv, "", { flag: "wx" });
  const { assets, kv_namespaces, ...code } = config;
  const configPath = join(work, "bundle.json");
  writeFileSync(configPath, JSON.stringify({ ...code, main: join(process.cwd(), config.main) }), { flag: "wx" });
  const out = join(work, "out");
  execFileSync(wranglerBin, ["deploy", "--dry-run", "--outdir", out, "--config", configPath, "--env-file", dotenv], {
    env: { PATH: env.PATH, HOME: home, WRANGLER_SEND_METRICS: "false" },
    stdio: "inherit",
  });
  const files = readdirSync(out).sort();
  const extra = files.filter((file) => ![BUNDLE_MODULE, `${BUNDLE_MODULE}.map`, "README.md"].includes(file));
  assert.ok(files.includes(BUNDLE_MODULE), "Wrangler wrote no index.js.");
  assert.deepEqual(extra, [], `The Worker bundles extra modules: ${extra.join(", ")}.`);
  mkdirSync(bundleDir);
  copyFileSync(join(out, BUNDLE_MODULE), join(bundleDir, BUNDLE_MODULE));
  const sha256 = bundleHash();
  appendFileSync(env.GITHUB_OUTPUT, `sha256=${sha256}\n`);
  console.log(`Bundled ${workerName} into ${BUNDLE_MODULE}, sha256 ${sha256}.`);
}

async function release() {
  // Exactly the one module the bundle job made, uploaded as it is.
  assert.deepEqual(readdirSync(bundleDir), [BUNDLE_MODULE], "The bundle must be exactly index.js.");
  // The bundle job's hash, passed as a job output that no other job can set, so a build job
  // that replaced the artifact is caught.
  assert.ok(/^[0-9a-f]{64}$/.test(env.BUNDLE_SHA256 ?? ""), "The bundle job's hash is missing.");
  assert.equal(bundleHash(), env.BUNDLE_SHA256, "The bundle is not the one the bundle job made.");
  const token = mask(await releaseSecret("deploy-token"));
  const bindings = await workerSecrets();
  const work = mkdtempSync(join(env.RUNNER_TEMP, "site-release-"));
  const wranglerBin = installWrangler(work);
  // An empty dotenv file, so Wrangler never loads the site's .env.
  const dotenv = join(work, "release.env");
  writeFileSync(dotenv, "", { flag: "wx", mode: 0o600 });
  function wrangler(args, outputFile) {
    const childEnv = cleanEnv();
    childEnv.CLOUDFLARE_API_TOKEN = token;
    childEnv.CLOUDFLARE_ACCOUNT_ID = ACCOUNT;
    childEnv.CLOUDFLARE_API_BASE_URL = CLOUDFLARE_API;
    childEnv.WRANGLER_SEND_METRICS = "false";
    if (outputFile) childEnv.WRANGLER_OUTPUT_FILE_PATH = outputFile;
    // Run from the work folder, which also holds the config: Wrangler hands esbuild the config's
    // folder as its working directory even with --no-bundle, and esbuild would read the site's
    // tsconfig.json and package.json there.
    execFileSync(wranglerBin, [...args, "--env-file", dotenv], { cwd: work, env: childEnv, stdio: "inherit" });
  }

  await checkPublicUrlsOff(token);
  const before = await deployment(token);
  // The config lives outside the site checkout, so no site file sits in Wrangler's project folder.
  // It names the bundle and the build output by absolute path.
  const configPath = join(work, "release.json");
  writeFileSync(configPath, JSON.stringify({
    ...config,
    main: join(bundleDir, BUNDLE_MODULE),
    assets: { ...config.assets, directory: join(process.cwd(), buildOutput) },
  }), { flag: "wx" });
  // A new form-limit key on every release, kept nowhere else. Secrets left out of this
  // file carry over from the previous version.
  const secrets = join(work, "secrets.json");
  const output = join(work, "output.ndjson");
  try {
    writeFileSync(secrets, JSON.stringify(bindings), { flag: "wx", mode: 0o600 });
    wrangler(["versions", "upload", "--no-bundle", "--config", configPath, "--secrets-file", secrets, "--message", env.GITHUB_SHA], output);
  } finally {
    rmSync(secrets, { force: true });
  }
  const uploads = readFileSync(output, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .filter(({ type }) => type === "version-upload");
  assert.equal(uploads.length, 1, "Expected one uploaded Worker version.");
  const version = uploads[0].version_id;
  assert.ok(VERSION_ID.test(version), "Wrangler did not report the uploaded version ID.");
  const uploaded = await cloudflare(token, `/versions/${version}`);
  const kv = (uploaded.resources?.bindings ?? []).filter(({ type, name }) => type === "kv_namespace" && name === "FORM_LIMITS");
  assert.equal(kv.length, 1);
  assert.equal(kv[0].namespace_id, target.kvId, "Uploaded version has the wrong FORM_LIMITS namespace.");
  // Every secret this release set must be on the version before it serves: a form missing
  // one refuses every send.
  const secretNames = new Set((uploaded.resources?.bindings ?? []).filter(({ type }) => type === "secret_text").map(({ name }) => name));
  const missing = Object.keys(bindings).filter((name) => !secretNames.has(name));
  assert.deepEqual(missing, [], `Uploaded version lacks secrets: ${missing.join(", ")}.`);
  assert.deepEqual(await deployment(token), before, "The active deployment changed during upload.");
  wrangler(["versions", "deploy", `${version}@100%`, "--config", configPath, "--yes"]);
  const active = await deployment(token);
  assert.equal(active?.versions.length, 1);
  assert.equal(active.versions[0].version_id, version);
  assert.equal(active.versions[0].percentage, 100);
  await checkPublicUrlsOff(token);
  appendFileSync(env.GITHUB_OUTPUT, `verify_hostname=${verifyHostname}\n`);
  console.log(`Deployed ${workerName} version ${version} at 100%.`);
}

// Without a sign-in, each staging URL must send the homepage, stylesheet and form
// endpoint to the Unio Access login.
async function verifyStaging() {
  for (const origin of site.staging) {
    for (const path of ["/", "/site.css", "/api/lead/"]) {
      const response = await fetch(new URL(path, origin), { redirect: "manual", signal: AbortSignal.timeout(15_000) });
      const location = response.headers.get("location");
      const login = location && new URL(location, origin);
      assert.ok(response.status >= 300 && response.status < 400 && login &&
        login.origin === ACCESS_ISSUER && login.pathname.startsWith("/cdn-cgi/access/login/"),
      `${origin}${path} did not return the Unio Access challenge.`);
    }
  }
}

if (env.RELEASE_OPERATION === "smoke") {
  assert.ok(stage === "staging" && verifyHostname, "Staging hostname verification is disabled.");
  await verifyStaging();
} else if (env.RELEASE_OPERATION === "bundle") {
  bundle();
} else {
  assert.equal(env.RELEASE_OPERATION, "deploy");
  await release();
}
