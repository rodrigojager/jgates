import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import YAML from "yaml";

// run --plan resolves the gate selection with the profile the received plan was built with. --profile cannot be given
// next to --plan (PLAN_WITH_FLAGS), so without this a plan made with a profile that selects both gates, or that sets
// the sequence policy (sequence.qualityCoverage), would run with the default profile's selection. The gate plan of a
// dry run (--dry-run) shows the selection without starting anything.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const MAIN = path.join(dist, "cli", "main.js");
const require = createRequire(import.meta.url);
const mainFixture = require("../../tests/fixtures/jgates/main-fixture.js");
const { planRequestProfile } = await import(pathToFileURL(path.join(dist, "cli", "commands", "run.js")).href);
const { findOnPath } = await import(pathToFileURL(path.join(dist, "core", "bridge", "index.js")).href);

const PYTHON = findOnPath("python") ?? findOnPath("python3");
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const NO_DOCKER = { DOCKER_CONTEXT: "", DOCKER_HOST: "tcp://127.0.0.1:1", GITHUB_BASE_REF: "", GITHUB_HEAD_REF: "", GITHUB_SHA: "", GITLAB_CI: "" };

/**
 * The main fixture with the starter profiles (default: strict) and one more project profile, `wide`, that inherits
 * from strict, selects both gates and asks for a Quality run of the whole repository before the AI review.
 */
function project() {
  assert.ok(PYTHON, "python not found on PATH: put the repository .venv/bin first on PATH");
  const { dir } = mainFixture.createMainFixture();
  const home = tmp("jgates-rpp-home-");
  const emptyBin = tmp("jgates-rpp-bin-");
  const planDir = tmp("jgates-rpp-plan-");
  // The key store and the provider preferences are a temporary folder: the dry run plans the AI review too.
  const store = tmp("jgates-rpp-store-");
  const env = { ...process.env, ...NO_DOCKER, JGATES_HOME: home, SEMANTIC_GATE_HOME: store, JGATES_PYTHON: PYTHON, PATH: emptyBin };
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [MAIN, ...args], { encoding: "utf8", env, timeout: 600_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const init = cli("init", "--cwd", dir, "--profile", "strict", "--no-interactive", "--json");
  assert.equal(init.code, 0, init.out + init.err);
  fs.writeFileSync(path.join(dir, "api", "pytest.ini"), "[pytest]\n");
  const profilesFile = path.join(dir, ".jgates", "profiles.yml");
  const profiles = YAML.parse(fs.readFileSync(profilesFile, "utf8"));
  profiles.profiles.wide = { label: "Wide", extends: "strict", gates: ["quality", "semantic"], sequence: { qualityCoverage: "repository" } };
  fs.writeFileSync(profilesFile, YAML.stringify(profiles, { lineWidth: 0 }));
  const cleanup = () => {
    mainFixture.removeFixture(dir);
    for (const d of [home, emptyBin, planDir, store]) fs.rmSync(d, { recursive: true, force: true });
  };
  return { dir, planDir, cli, cleanup };
}

const one = (r) => {
  try {
    return JSON.parse(r.out);
  } catch (error) {
    throw new Error(`stdout is not one JSON document (${error.message}):\n${r.out}\n${r.err}`);
  }
};

/** The gate plan a dry run prints. */
const dryRun = (p, ...args) => {
  const r = p.cli("run", "--cwd", p.dir, ...args, "--dry-run", "--no-interactive", "--json");
  assert.equal(r.code, 0, r.out + r.err);
  return one(r).plan;
};

test("the profile of a plan document is its request's profile, and nothing else", () => {
  assert.equal(planRequestProfile({ selection: { request: { profile: "wide" } } }), "wide");
  assert.equal(planRequestProfile({ selection: { request: { profile: null } } }), undefined, "a plan made without --profile leaves the project's default");
  assert.equal(planRequestProfile({ selection: { request: { profile: "" } } }), undefined);
  assert.equal(planRequestProfile({ profile: { id: "wide" }, selection: { request: {} } }), undefined, "the resolved profile is not the requested one");
  for (const notAPlan of [null, undefined, "wide", 3, [], {}, { selection: null }, { selection: { request: { profile: 7 } } }]) {
    assert.equal(planRequestProfile(notAPlan), undefined);
  }
});

test("run --plan selects the gates and the sequence policy of the profile the plan was made with", () => {
  const p = project();
  try {
    // The default profile (strict) selects Quality only and leaves the default policy.
    const byDefault = dryRun(p);
    assert.deepEqual(byDefault.selection.gates, ["quality"]);
    assert.equal(byDefault.advancement.qualityCoverage, "declared-scope");

    const file = path.join(p.planDir, "plan.json");
    const made = p.cli("plan", "--cwd", p.dir, "--profile", "wide", "--out", file, "--no-interactive", "--json");
    assert.ok(fs.existsSync(file), made.out + made.err);
    const plan = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(plan.selection.request.profile, "wide");

    // What the same request gives when the plan is built now, from the flags.
    const fromFlags = dryRun(p, "--profile", "wide");
    assert.deepEqual(fromFlags.selection.gates, ["quality", "semantic"]);
    assert.equal(fromFlags.advancement.qualityCoverage, "repository");

    // The received plan gives the same selection: both gates and the policy come from the plan's profile.
    const fromPlan = dryRun(p, "--plan", file);
    assert.equal(fromPlan.qualitySource, "file");
    assert.equal(fromPlan.quality.planHash, plan.planHash);
    assert.equal(fromPlan.selection.profile, "wide");
    assert.deepEqual(fromPlan.selection.gates, ["quality", "semantic"]);
    assert.equal(fromPlan.selection.origin.source, "profile:wide");
    assert.deepEqual(fromPlan.advancement, { condition: "quality-approved", qualityCoverage: "repository" });
    assert.equal(fromPlan.selection.policy.origin.source, "profile:wide");
    assert.deepEqual(fromPlan.selection, fromFlags.selection);

    // The way the local server starts a reviewed sequence: the gates of the call next to the plan file.
    const combined = dryRun(p, "--gates", "quality,semantic", "--plan", file);
    assert.equal(combined.selection.origin.runOnly, true);
    assert.deepEqual(combined.selection.saved.gates, ["quality", "semantic"]);
    assert.equal(combined.selection.profile, "wide");
    assert.equal(combined.advancement.qualityCoverage, "repository");

    // A plan made without --profile keeps the project's default profile for the selection too.
    const plain = path.join(p.planDir, "plain.json");
    const madePlain = p.cli("plan", "--cwd", p.dir, "--out", plain, "--no-interactive", "--json");
    assert.ok(fs.existsSync(plain), madePlain.out + madePlain.err);
    const fromPlain = dryRun(p, "--gates", "both", "--plan", plain);
    assert.equal(fromPlain.selection.profile, "strict");
    assert.equal(fromPlain.advancement.qualityCoverage, "declared-scope");

    // --profile next to --plan is still refused.
    const both = p.cli("run", "--cwd", p.dir, "--gates", "both", "--plan", file, "--profile", "strict", "--dry-run", "--no-interactive", "--json");
    assert.equal(both.code, 3, both.out + both.err);
    assert.equal(one(both).code, "PLAN_WITH_FLAGS");
  } finally {
    p.cleanup();
  }
});

test("a plan file that cannot be read is still reported as such, by a Quality run and by a combined one", () => {
  const p = project();
  try {
    const missing = path.join(p.planDir, "missing.json");
    for (const gates of [[], ["--gates", "both"]]) {
      const r = p.cli("run", "--cwd", p.dir, ...gates, "--plan", missing, "--no-interactive", "--json");
      assert.equal(r.code, 3, r.out + r.err);
      assert.equal(one(r).code, "PLAN_UNREADABLE");
    }
  } finally {
    p.cleanup();
  }
});
