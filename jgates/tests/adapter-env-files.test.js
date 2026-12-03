import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// env-files adapter wiring (ADR-0032, ADR-0033): through the real init, plan and run services, the step is in the plan
// of the base template (capability secrets) with its in-process command, the limits and its conditions in both
// languages; it completes with no finding on a clean tree; --only tool:env-files is accepted; a malformed
// publicPrefixes refuses the plan.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const FIXTURE = path.join(here, "fixtures", "env-files", "wiring");
const load = (...parts) => import(pathToFileURL(path.join(dist, ...parts)).href);
const { planInit, writeInit } = await load("core", "init", "index.js");
const { buildPlan } = await load("core", "plan", "index.js");
const { executeRun } = await load("core", "run", "index.js");
const { planSteps, planDisabled } = await load("core", "run", "plan-run.js");
const { getLocale, setLocale } = await load("i18n", "index.js");
const adapter = await load("adapters", "env-files", "index.js");
const manifests = await load("adapters", "manifests.js");
const matrix = await load("core", "matrix", "index.js");

const made = [];
const tmp = (prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const home = tmp("jgates-ef-home-");
const env = { ...process.env, JGATES_HOME: home, JGATES_NO_CACHE: "1", NO_COLOR: "1", JGATES_LOCALE: "en" };
const STEP = "env-files#secrets";

/** The wiring fixture initialized with the minimal profile: the base template brings the env-files instance. */
function workspace(tools = null) {
  const dir = tmp("jgates-ef-");
  fs.cpSync(FIXTURE, dir, { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: dir }).status, 0);
  writeInit(dir, planInit(dir, "minimal"));
  if (tools) fs.writeFileSync(path.join(dir, ".jgates", "tools.yml"), tools);
  return dir;
}

function plan(dir) {
  const built = buildPlan(dir, { only: ["tool:env-files"], env, home, compare: false, version: "test" });
  assert.equal(built.ok, true, JSON.stringify(built.errors ?? built.error));
  return built.plan;
}

function inLocale(locale, fn) {
  const before = getLocale();
  setLocale(locale);
  try {
    return fn();
  } finally {
    setLocale(before);
  }
}

test("env-files: the step is planned with its command, limits and conditions and completes with no finding on a clean tree [proves: env-files#secrets, env-files#secrets@any]", async () => {
  const dir = workspace();
  const built = inLocale("en", () => plan(dir));
  const item = built.groups.willRun.find((i) => i.id === STEP);
  assert.ok(item, `${STEP} is in the plan: ${built.groups.willRun.map((i) => i.id).join(", ")}`);
  assert.equal(item.adapter, "env-files");
  assert.equal(item.availability.status, "available", item.availability.reason ?? "");
  const invocation = built.invocations.find((i) => i.adapter === "env-files");
  assert.equal(invocation.command.executable, process.execPath);
  assert.deepEqual(invocation.command.args.slice(0, 2), ["env-files", "--rules"]);
  assert.match(item.conditions.join("\n"), /Limits: files up to 2 MiB, lines up to 64 KiB, nesting up to 64 levels, 10 s/);
  assert.match(item.conditions.join("\n"), /Rules on: \d+ of \d+\./);
  assert.match(item.limitations.join("\n"), /never shows a value/);
  const pt = inLocale("pt-BR", () => plan(dir)).groups.willRun.find((i) => i.id === STEP);
  assert.match(pt.conditions.join("\n"), /Limites: arquivos de até 2 MiB/);
  assert.match(pt.limitations.join("\n"), /nunca mostra um valor/);

  const result = await executeRun({
    workspacePath: dir,
    home,
    version: "test",
    adapter: "quality-bridge",
    options: { planHash: built.planHash, planSource: "built", profile: "minimal", scope: "full" },
    plan: built,
    steps: (context) => planSteps(context, built),
    disabled: planDisabled(built),
    env,
    cache: false,
  });
  const stage = result.stages.find((s) => s.id === STEP);
  assert.equal(stage.state, "completed", stage.reason);
  assert.notEqual(stage.interpreted, false, stage.reason);
  assert.equal(result.findings.filter((f) => f.origin === "env-files").length, 0);
  assert.equal(result.decision, "passed", JSON.stringify(result.stages));
  const out = path.join(result.runDir, "outputs", "env-files", "env-files", "env-files.json");
  assert.ok(fs.existsSync(out), out);
  assert.ok(JSON.parse(fs.readFileSync(out, "utf8")).files >= 3, "the env template, the root ignore file and the code are classified");
});

test("env-files: a malformed publicPrefixes refuses the plan", () => {
  const tools = (value) => `schemaVersion: 1\ntools:\n  env-files:\n    adapter: env-files\n    capabilities: [secrets]\n    publicPrefixes: ${value}\n`;
  const many = workspace(tools(JSON.stringify(Array.from({ length: 51 }, (_, i) => `P${i}_`))));
  const refused = buildPlan(many, { only: ["tool:env-files"], env, home, compare: false, version: "test" });
  assert.match(JSON.stringify(refused), /publicPrefixes/, JSON.stringify(refused).slice(0, 1500));
  assert.ok(refused.ok === false || refused.plan.blockers.length > 0 || refused.plan.approvable === false, "the plan cannot be approved");

  const good = workspace(tools(JSON.stringify(["MYAPP_PUBLIC_"])));
  const args = plan(good).invocations.find((i) => i.adapter === "env-files").command.args;
  assert.equal(args[args.indexOf("--public-prefix") + 1], "MYAPP_PUBLIC_");
});

test("env-files: the classifier knows env files, templates, the root ignore file and front-end code", () => {
  const kinds = {
    ".env": "env",
    ".envrc": "env",
    "api/.env.local": "env",
    "deploy/prod.env": "env",
    ".env.example": "env-template",
    ".env.local.sample": "env-template",
    "prod.env.example": "env-template",
    ".gitignore": "root-ignore",
    "web/.gitignore": null,
    "src/config.env.ts": "code",
    "web/src/App.tsx": "code",
    "README.md": null,
    "environment.yml": null,
  };
  for (const [rel, kind] of Object.entries(kinds)) assert.equal(adapter.envFileKind(rel), kind, rel);
});

test("env-files: templates end with a template word, minified bundles are not code, and only env files ask Git", () => {
  const kinds = {
    ".env.defaults": "env-template",
    ".env.local-example": "env-template",
    ".env.Example": "env-template",
    "prod.env.defaults": "env-template",
    "public/vendor.min.js": null,
    "public/app.MIN.mjs": null,
    "lib/x.min.cjs": null,
    "src/admin.js": "code",
    "src/min.js": "code",
  };
  for (const [rel, kind] of Object.entries(kinds)) assert.equal(adapter.envFileKind(rel), kind, rel);
  assert.deepEqual([...adapter.envFilesClassifier().gitKinds], ["env"]);
});

const core = await load("core", "text-checks", "index.js");
const envRules = await load("adapters", "env-files", "rules", "env.js");
const GIT = spawnSync("git", ["--version"]).status === 0;

/** Runs every env-files rule on a folder through the core, as the run side does. */
function check(dir) {
  return core.runTextCheck({ root: dir, classifier: adapter.envFilesClassifier(), rules: envRules.RULES, enabled: new Set(envRules.RULES.map((r) => r.id)), options: {}, exclude: [], env: process.env });
}

test("env-files: build output with a long line is skipped, so the check stays complete", () => {
  const dir = tmp("jgates-ef-next-");
  fs.mkdirSync(path.join(dir, ".next", "static", "chunks"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".next", "static", "chunks", "main.js"), `var a="${"x".repeat(80 * 1024)}";\n`);
  fs.writeFileSync(path.join(dir, "app.ts"), "export const url = process.env.NEXT_PUBLIC_API_URL;\n");
  const result = check(dir);
  assert.deepEqual(result.unassessed, []);
  assert.equal(result.files, 1);
  assert.deepEqual(result.hits, []);
});

test("env-files: an env file ignored by Git gives no finding when a submodule path makes Git refuse the batch", { skip: GIT ? false : "git is not on PATH" }, () => {
  const dir = tmp("jgates-ef-sub-");
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  write(".gitignore", ".env\n");
  write("app/.gitignore", "local.env\n");
  write("app/local.env", "API_SECRET=Zq8vR2mXw4Lp9sKd7TnB\n");
  write("tools/sub/prod.env", "MODE=1\n");
  const git = (...args) => assert.equal(spawnSync("git", args, { cwd: dir }).status, 0, args.join(" "));
  git("init", "-q");
  git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},tools/sub`);
  const result = check(dir);
  assert.deepEqual(result.unassessed, []);
  assert.deepEqual(result.hits.map((h) => `${h.rule} ${h.path}`), []);
  // Without Git's answer the root ignore file does not cover it: the same file outside the repository is a finding.
  fs.rmSync(path.join(dir, ".git"), { recursive: true, force: true });
  assert.deepEqual(check(dir).hits.map((h) => `${h.rule} ${h.path}`), ["env-file app/local.env"]);
});

test("env-files: the support matrix shows the any row validated with its proof", () => {
  const built = matrix.buildMatrix(manifests.builtinManifests());
  const rows = built.rows.filter((r) => r.adapter === "env-files");
  assert.deepEqual(rows.map((r) => [r.capability, r.stack, r.state]), [["secrets", "any", "validated"]]);
  assert.ok(rows[0].evidence.tests.length > 0);
});
