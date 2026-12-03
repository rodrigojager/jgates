import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// The rules of env-files (ADR-0032, ADR-0033), through `jgates run` on fixtures: every rule fires on its positive fixture
// and stays silent on its negative twin; NEXT_PUBLIC_SUPABASE_ANON_KEY and VITE_MAPBOX_TOKEN stay silent; an ignored
// untracked .env gives no env-file finding and the same file tracked gives one; off a work tree the root ignore file
// decides; a publicPrefixes entry makes a new prefix flagged; no value of the fixtures reaches any artefact of the run
// (result, agent context, logs, SARIF export). The rules' own unit cases (ported from safe-anything v1.2.0's tests of
// src/rules/secrets.rs) run on the built rule module. Fixture files whose name starts with "_" are copied with a "."
// instead, so the product's own ignore file does not hide them and they do not apply to the product's tree.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const CLI = path.join(dist, "cli", "main.js");
const FIXTURES = path.join(here, "fixtures", "env-files", "rules");
const envRules = await import(pathToFileURL(path.join(dist, "adapters", "env-files", "rules", "env.js")).href);
const { RULES, RULE_IDS, PATTERNS, DEFAULT_PUBLIC_PREFIXES, secretLines, secretLikeName, ignoreCovers, wildmatch } = envRules;

const RULE_NAMES = ["public-env-secret", "env-example-value", "env-file", "not-ignored"];
const STEP = "env-files#secrets";
const ONLY = ["--only", "tool:env-files"];
/** The values of the fixtures: none may leave the run. */
const TOKENS = ["s5fixtureValue0000Q7mZ", "s5Fixt9w", "s5fixturePublicSecret01", "s5fixtureRealTok3nQ7mZ", "s5fixtureUrlPass9", "s5fixtureIgnoredValue0Q7mZ"];

const made = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
const tmp = (prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
};

const home = tmp("jgates-efr-home-");
const env = { ...process.env, JGATES_HOME: home, JGATES_NO_CACHE: "1", NO_COLOR: "1", JGATES_LOCALE: "en" };

function cli(dir, ...args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8", timeout: 120_000 });
}

function git(dir, ...args) {
  const ran = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  return ran.stdout.trim();
}

/** Copies a fixture folder, turning a leading "_" of a name into ".". */
function copyFixture(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const name = entry.name.startsWith("_") ? `.${entry.name.slice(1)}` : entry.name;
    if (entry.isDirectory()) copyFixture(path.join(from, entry.name), path.join(to, name));
    else fs.copyFileSync(path.join(from, entry.name), path.join(to, name));
  }
}

/** A copy of a fixture project initialized with the minimal profile (the base template brings env-files); a Git repository unless `repository` is false. */
function project(fixture, { repository = true, tools = null } = {}) {
  const dir = tmp("jgates-efr-");
  copyFixture(path.join(FIXTURES, fixture), dir);
  if (repository) git(dir, "init", "-q");
  const init = cli(dir, "init", "--profile", "minimal", "--no-interactive", "--json");
  assert.equal(init.status, 0, init.stdout + init.stderr);
  if (tools) fs.writeFileSync(path.join(dir, ".jgates", "tools.yml"), tools);
  return dir;
}

/** `jgates run` of the env-files tool: its JSON result and its raw output. */
function run(dir) {
  const ran = cli(dir, "run", ...ONLY, "--no-interactive", "--json", "--scope", "full");
  let result;
  assert.doesNotThrow(() => { result = JSON.parse(ran.stdout); }, ran.stdout + ran.stderr);
  assert.equal(ran.status, result.exitCode, ran.stdout + ran.stderr);
  const stage = result.stages.find((s) => s.id === STEP);
  assert.ok(stage, `${STEP} ran: ${result.stages.map((s) => s.id).join(", ")}`);
  assert.equal(stage.state, "completed", stage.reason ?? "");
  return { result, output: ran.stdout + ran.stderr };
}

const ofRule = (result, name) => result.findings.filter((f) => f.ruleId === `env-files.${name}`);
const at = (result, name) => ofRule(result, name).map((f) => `${f.location.path}:${f.location.line}`).sort();
const all = (result) => result.findings.filter((f) => f.tool === "env-files").map((f) => `${f.ruleId} ${f.location.path}:${f.location.line}`).sort();

function filesUnder(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? filesUnder(full) : e.isFile() ? [full] : [];
  });
}

const VALUE = ["Fake0000", "Value0000", "Q7mZ"].join("");
const lines = (text) => text.split(/\r\n|\n/);
/** The secret lines of an env file text, as `name@line evidence`. */
const secrets = (text, prefixes = DEFAULT_PUBLIC_PREFIXES) => secretLines(lines(text), prefixes).map((s) => `${s.name}@${s.line} ${s.evidence}`);

test("env-files rules: the module declares four rules with ids, labels, severities and patterns in both catalogs", () => {
  assert.deepEqual(RULES.map((r) => r.id), RULE_NAMES);
  assert.deepEqual(RULE_IDS.map((r) => r.id), RULE_NAMES);
  assert.ok(PATTERNS.length > 0 && PATTERNS.every((p) => p.regex instanceof RegExp));
  assert.deepEqual(RULES.map((r) => r.severity), ["high", "high", "high", "medium"]);
  assert.deepEqual([...DEFAULT_PUBLIC_PREFIXES], ["NEXT_PUBLIC_", "VITE_", "EXPO_PUBLIC_", "REACT_APP_", "NUXT_PUBLIC_", "GATSBY_", "PUBLIC_"]);
  for (const locale of ["en", "pt-BR"]) {
    const texts = JSON.parse(fs.readFileSync(path.resolve(here, "..", "src", "i18n", `env-files.${locale}.json`), "utf8"));
    for (const name of RULE_NAMES) for (const part of ["label", "message", "fix"]) assert.ok(texts[`rule_${name}_${part}`], `${locale} rule_${name}_${part}`);
  }
});

test("env-files rules: env lines read as the source reads them (safe-anything v1.2.0 cases)", () => {
  // env_secret_line_does_not_cross_newlines: empty values never borrow the next line.
  for (const src of ["API_KEY=\nNEXT_VAR=some_regular_value\n", "API_SECRET=\nAPP_ENVIRONMENT=production\n", "API_KEY=   \nNEXT_VAR=some_regular_value\n", "API_KEY=\r\nNEXT_VAR=some_regular_value\r\n", "\nAPI_KEY=your-placeholder-key-here\n", "export\nAPI_KEY=your-placeholder-key-here\n"]) {
    assert.deepEqual(secrets(src), [], JSON.stringify(src));
  }
  assert.deepEqual(secrets(`\nAPI_KEY=${VALUE}\n`), ["API_KEY@2 API_KEY=•••"]);
  assert.deepEqual(secrets(`\n  export API_KEY = ${VALUE}\n`), ["API_KEY@2 export API_KEY = •••"]);
  assert.deepEqual(secrets(`\n  export SECRET_KEY = "${VALUE}"  \r\n`), ['SECRET_KEY@2 export SECRET_KEY = "•••"']);

  // env_secret_line_inline_comments
  for (const src of ["API_KEY=your-key-here # set me", "API_KEY=your-api-key-here # set me", "PASSWORD=**************** # masked", 'PASSWORD="****************" # masked', "PASSWORD='****************'#masked", "API_KEY=$PROD_API_KEY_VALUE # from env", "API_KEY=#comment_longer_than_16_chars", "API_KEY= #comment_longer_than_16_chars", "API_KEY=short # very_long_comment_over_16_chars", `SECRET_TOKEN="${VALUE}' # mismatched`, `SECRET_TOKEN="${VALUE} # unclosed`, `API_KEY=${VALUE} not a comment`, `# API_KEY=${VALUE} # commented out`]) {
    assert.deepEqual(secrets(src), [], src);
  }
  const withHash = ["abc#def", "1234567890", "Q7mZ"].join("");
  const leadingHash = ["#abc1234", "567890defg", "Q7mZ"].join("");
  for (const [src, evidence] of [
    [`API_KEY=${VALUE} # prod key`, "API_KEY=•••"],
    [`SECRET_TOKEN="${VALUE}" # rotated monthly`, 'SECRET_TOKEN="•••"'],
    [`SECRET_TOKEN='${VALUE}'#note`, "SECRET_TOKEN='•••'"],
    [`API_KEY=${withHash}`, "API_KEY=•••"],
    [`SECRET_TOKEN="${leadingHash}" # note`, 'SECRET_TOKEN="•••"'],
    [`API_KEY=${VALUE}\t# tab comment`, "API_KEY=•••"],
    [`API_KEY=${VALUE} # replace with your own key`, "API_KEY=•••"],
    [`SECRET_TOKEN="${VALUE}"#your-token`, 'SECRET_TOKEN="•••"'],
  ]) {
    const found = secretLines([src], DEFAULT_PUBLIC_PREFIXES);
    assert.equal(found.length, 1, src);
    assert.equal(found[0].evidence, evidence, src);
    assert.ok(!found[0].evidence.includes(VALUE) && !found[0].evidence.includes("abc"), src);
  }

  // env_secret_line_pass_and_pwd_names
  for (const name of ["PASSPORT_ID", "BYPASS_CACHE", "COMPASS_URL"]) assert.equal(secretLikeName(name), false, name);
  assert.deepEqual(secrets("DB_PASS=your-pass-here\nMYSQL_PWD=your-pwd-here\n"), []);
  for (const name of ["DB_PASS", "SMTP_PASS", "PASS_FILE", "MYSQL_PWD", "PASS", "PWD", "_PASS", "PWD_"]) assert.deepEqual(secrets(`${name}=${VALUE}`), [`${name}@1 ${name}=•••`], name);

  // env_secret_line_file_path_and_pwd_values
  for (const src of ["POSTGRES_PASSWORD_FILE=/run/secrets/postgres_password", "PRIVATE_KEY_PATH=./certs/server.key", "SECRET_KEY_DIR=../secrets/prod", 'API_TOKEN_FILE="~/secrets/api_token"', "PASS_FILE='/var/run/secrets/db_pass'", "PWD=/srv/app/releases/current"]) {
    assert.deepEqual(secrets(src), [], src);
  }
  for (const src of [`DB_PASSWORD_FILE=${VALUE}`, `PWD=${VALUE}`, `DB_PASSWORD=/${VALUE}`]) assert.equal(secrets(src).length, 1, src);
});

test("env-files rules: value thresholds, placeholders, URLs and public prefixes", () => {
  // From 8 characters for *_PASSWORD, *_SECRET, *_TOKEN and *_API_KEY; from 16 for other credential-like names.
  assert.equal(secrets("DB_PASSWORD=Zq7Wd0Kx").length, 1);
  assert.equal(secrets("STRIPE_API_KEY=Zq7Wd0Kx").length, 1);
  assert.deepEqual(secrets("DB_PASSWORD=Zq7Wd0K"), [], "7 characters");
  assert.deepEqual(secrets("AUTH_HEADER=Zq7Wd0Kx9"), [], "a credential-like name under 16 characters");
  assert.equal(secrets("AUTH_HEADER=Zq7Wd0Kx9Zq7Wd0Kx").length, 1);
  // Short values of only digits or only lower-case letters, and three lower-case words, are placeholders.
  assert.deepEqual(secrets("PIN_SECRET=12345678\nPOSTGRES_PASSWORD=postgres\nMQTT_PASSWORD=\"a_secure_password\""), []);
  assert.deepEqual(secrets("STRIPE_SECRET_KEY=sk_test_0000000000000000\nAPI_TOKEN=${OTHER}\nAPI_KEY=<your key>"), []);
  // URLs: only one with a real password counts, never a local or example host.
  assert.deepEqual(secrets("SERVICE_AUTH_URL=https://auth.example.invalid/token\nDB_AUTH_URL=postgres://app:password@db/app\nLOCAL_AUTH_URL=postgres://app:Zq7Wd0Kx@localhost/app"), []);
  assert.deepEqual(secrets("REDIS_AUTH_URL=redis://default:Zq7Wd0Kx@cache.internal:6379"), ["REDIS_AUTH_URL@1 REDIS_AUTH_URL=•••"]);
  // A public variable is left to public-env-secret; an extra prefix joins the defaults.
  assert.deepEqual(secrets(`NEXT_PUBLIC_API_SECRET=${VALUE}\nPUBLIC_SECRET=${VALUE}`), []);
  assert.equal(secrets(`MYAPP_PUBLIC_SECRET=${VALUE}`).length, 1);
  assert.deepEqual(secrets(`MYAPP_PUBLIC_SECRET=${VALUE}`, [...DEFAULT_PUBLIC_PREFIXES, "MYAPP_PUBLIC_"]), []);

  const publicRule = RULES.find((r) => r.id === "public-env-secret");
  const ctx = (extra = []) => ({ options: { publicPrefixes: extra }, git: { repository: false, isTracked: () => null, isIgnored: () => null }, paths: [], readText: () => null });
  const names = (text, extra) => publicRule.evaluate({ path: "src/a.js", kind: "code", text, lines: lines(text) }, ctx(extra)).map((h) => h.params.name);
  const flagged = ["NEXT_PUBLIC_STRIPE_SECRET_KEY", "VITE_SUPABASE_SERVICE_ROLE_KEY", "EXPO_PUBLIC_DB_PASSWORD", "REACT_APP_PRIVATE_KEY", "NUXT_PUBLIC_OPENAI_KEY", "GATSBY_ANTHROPIC_KEY", "PUBLIC_GITHUB_ACCESS_TOKEN", "VITE_ADMIN_TOKEN", "VITE_REFRESH_TOKEN", "VITE_SESSION_TOKEN", "VITE_BEARER_TOKEN", "VITE_AUTH_TOKEN", "VITE_API_TOKEN"];
  for (const name of flagged) assert.deepEqual(names(`const v = process.env.${name};`), [name], name);
  for (const name of ["NEXT_PUBLIC_SUPABASE_ANON_KEY", "VITE_MAPBOX_TOKEN", "NEXT_PUBLIC_API_URL", "VITE_STRIPE_KEY", "MY_NEXT_PUBLIC_SECRET", "NEXT_PUBLIC_secret_value", "SERVER_SECRET"]) {
    assert.deepEqual(names(`const v = process.env.${name};`), [], name);
  }
  assert.deepEqual(names("process.env.MYAPP_PUBLIC_ADMIN_TOKEN"), []);
  assert.deepEqual(names("process.env.MYAPP_PUBLIC_ADMIN_TOKEN", ["MYAPP_PUBLIC_"]), ["MYAPP_PUBLIC_ADMIN_TOKEN"]);
});

test("env-files rules: the root ignore file is read the way Git reads it", () => {
  for (const text of [".env", ".env*", "*.env", "/.env", "**/.env", ".env\n!.env.example", "﻿.env", "# env\n.env   ", ".[e]nv", ".e?v"]) assert.equal(ignoreCovers(text, ".env"), true, JSON.stringify(text));
  for (const text of ["", "# .env", ".env.*", ".env/", "!.env", ".env\n!.env", "config/.env", "\\#.env", ".env.local"]) assert.equal(ignoreCovers(text, ".env"), false, JSON.stringify(text));
  assert.equal(ignoreCovers(".env", "api/.env"), true, "a pattern without a slash matches at any depth");
  assert.equal(ignoreCovers("/.env", "api/.env"), false, "a leading slash anchors at the root");
  assert.equal(ignoreCovers("config/", "config/.env"), true, "an ignored folder ignores what it holds");
  assert.equal(ignoreCovers("config/\n!config/.env", "config/.env"), true, "a file in an ignored folder cannot be re-included");
  assert.equal(ignoreCovers(".env.*\n!.env.example", ".env.example"), false);
  assert.equal(ignoreCovers("deploy/**/*.env", "deploy/a/b/prod.env"), true);
  assert.equal(wildmatch("a/**/b", "a/b"), true);
  assert.equal(wildmatch("a*b", "a/b"), false, "* stays inside a segment");
  assert.equal(wildmatch("*".repeat(200) + "x", "y".repeat(200)), false, "many stars stay fast");
});

test("env-files rules: every rule fires on its positive fixture through jgates run, and no value leaves the run [proves: env-files#secrets]", () => {
  const dir = project("positive");
  const { result, output } = run(dir);
  assert.deepEqual(at(result, "public-env-secret"), [".env:5", "src/client.js:1"]);
  assert.deepEqual(at(result, "env-example-value"), [".env.example:2", ".env.example:3"]);
  assert.deepEqual(at(result, "env-file"), [".env:3", ".env:4"]);
  assert.deepEqual(at(result, "not-ignored"), [".gitignore:1"]);
  assert.equal(result.findings.filter((f) => f.tool === "env-files").length, 7, all(result).join("\n"));

  for (const finding of result.findings.filter((f) => f.tool === "env-files")) {
    assert.equal(finding.category, "secrets");
    assert.ok(finding.fingerprint);
    assert.ok(finding.remediation, `${finding.ruleId} has its fix text`);
    assert.equal(finding.blocking, true, `${finding.ruleId} blocks`);
    assert.equal(finding.blockingReason, "blocking-tool");
  }
  assert.equal(ofRule(result, "not-ignored")[0].severity, "medium");
  assert.match(ofRule(result, "env-file").find((f) => f.location.line === 3).message, /API_KEY/);
  assert.match(ofRule(result, "public-env-secret").find((f) => f.location.path === "src/client.js").message, /VITE_SUPABASE_SERVICE_ROLE_KEY/);
  assert.match(ofRule(result, "not-ignored")[0].message, /\.gitignore does not ignore \.env/);
  assert.equal(result.decision, "failed");

  // No value of the fixtures leaves: not in the output, nor in any file the run wrote, nor in the SARIF export.
  const sarif = cli(dir, "report", result.runId, "--format", "sarif");
  assert.equal(sarif.status, 0, sarif.stdout + sarif.stderr);
  assert.match(sarif.stdout, /env-files\.env-file/);
  const written = [...filesUnder(path.join(dir, ".jgates")), ...filesUnder(home)];
  const names = written.map((f) => path.basename(f));
  assert.ok(names.includes("result.json"), names.join(", "));
  assert.ok(names.includes("agent-context.md"), names.join(", "));
  const leaks = [];
  for (const [where, text] of [["run output", output], ["sarif export", sarif.stdout + sarif.stderr], ...written.map((f) => [f, fs.readFileSync(f, "latin1")])]) {
    for (const token of TOKENS) if (text.includes(token)) leaks.push(`${token} in ${where}`);
  }
  assert.deepEqual(leaks, []);
});

test("env-files rules: the negative twin stays silent (placeholders, an ignored untracked .env, public keys by design)", () => {
  const { result } = run(project("negative"));
  assert.deepEqual(all(result), []);
  assert.equal(result.decision, "passed");
});

test("env-files rules: the same ignored .env gives an env-file finding once Git tracks it", () => {
  const dir = project("negative");
  assert.deepEqual(at(run(dir).result, "env-file"), []);
  git(dir, "add", "-f", ".env");
  assert.deepEqual(at(run(dir).result, "env-file"), [".env:1"]);
});

test("env-files rules: off a Git work tree the root ignore file decides", () => {
  assert.deepEqual(all(run(project("negative", { repository: false })).result), []);
  const { result } = run(project("positive", { repository: false }));
  assert.deepEqual(at(result, "env-file"), [".env:3", ".env:4"]);
  assert.deepEqual(at(result, "not-ignored"), [".gitignore:1"]);
});

test("env-files rules: a publicPrefixes entry makes a new prefix flagged", () => {
  const tools = `schemaVersion: 1\ntools:\n  env-files:\n    adapter: env-files\n    capabilities: [secrets]\n    publicPrefixes: ["MYAPP_PUBLIC_"]\n`;
  const { result } = run(project("positive", { tools }));
  assert.deepEqual(at(result, "public-env-secret"), [".env:5", "src/client.js:1", "src/custom.js:1"]);
});
