import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDepsRun } from "../dist/core/deps/run.js";
import { discoverWorkspace } from "../dist/core/discovery/index.js";
import { buildRunArgs, engineLabels, EngineSpecError, runInEngine, sourceVolumeName } from "../dist/core/engine/index.js";
import { createStepLauncher, runInScope, runSpec } from "../dist/core/runner/index.js";
import { getLocale, setLocale, translator } from "../dist/i18n/index.js";

const FAKE_DOCKER = fileURLToPath(new URL("./docker/fake-docker.cjs", import.meta.url));
const WORKSPACE = "ws_0123456789abcdef";
const SOURCE = sourceVolumeName(WORKSPACE);
const VERSION = "0.0.0-test";
const IMAGE = "jgates-tools:dev";
const RUN = "run-g6";
const PYTEST_OUTPUT = "1 passed in 0.01s";
const volumeMount = (source, target) => ({ type: "volume", source, target });
const mountFlags = (args) => args.filter((_, index) => args[index - 1] === "--mount");
const volumeFlag = (source, target) => `type=volume,src=${source},dst=${target}`;
const runsOf = (calls, kind) => calls.filter((args) => args[0] === "run" && args.includes(`org.jgates.kind=${kind}`));

function fakeEngine(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-g6-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "calls.jsonl");
  const runtime = path.join(dir, "docker.cjs");
  // The engine client only gets allowlisted variables. Set fixture settings in its launcher.
  fs.writeFileSync(runtime, [
    "#!/usr/bin/env node",
    `process.env.FAKE_DOCKER_LOG = ${JSON.stringify(log)};`,
    `process.env.FAKE_DOCKER_STATE = ${JSON.stringify(dir)};`,
    `process.env.FAKE_DOCKER_LABELS = ${JSON.stringify(JSON.stringify({ "org.jgates.version": VERSION }))};`,
    `process.env.FAKE_DOCKER_STDOUT = ${JSON.stringify(PYTEST_OUTPUT)};`,
    `require(${JSON.stringify(FAKE_DOCKER)});`,
    "",
  ].join("\n"), { mode: 0o755 });
  const env = { ...process.env, JGATES_IMAGE_JSON: path.join(dir, "absent-image.json"), JGATES_TOOLS_IMAGE: IMAGE };
  const engine = { runtime, runnerOptions: { parentEnv: env } };
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  return { dir, env, engine, calls };
}

async function governedPython(t, locked = false) {
  const sandbox = fakeEngine(t);
  const { dir, env, engine } = sandbox;
  const projectDir = path.join(dir, "project");
  const runDir = path.join(dir, "run");
  fs.mkdirSync(projectDir);
  fs.mkdirSync(runDir);
  const dependencies = locked ? '["iniconfig==2.0.0"]' : "[]";
  fs.writeFileSync(path.join(projectDir, "pyproject.toml"), `[project]\nname = "g6-python"\nversion = "0.1.0"\ndependencies = ${dependencies}\n`);
  fs.writeFileSync(path.join(projectDir, "test_example.py"), "def test_example():\n    assert 1 + 1 == 2\n");
  if (locked) fs.writeFileSync(path.join(projectDir, "uv.lock"), "version = 1\n");

  const { inventory } = discoverWorkspace(projectDir);
  const component = inventory.classifications.find((entry) => entry.approvable && entry.componentRoot === "." && entry.language === "python");
  assert.ok(component, "discovery must find the root Python component");
  const stepId = "pytest";
  const item = {
    id: "pytest-unit",
    adapter: "pytest",
    tool: stepId,
    components: [{ id: component.id, root: component.componentRoot, language: component.language }],
    state: { enabled: true },
    effects: { executesProjectCode: true },
  };
  const deps = createDepsRun({
    plan: { groups: { willRun: [item] } }, projectDir, configDir: projectDir, workspace: WORKSPACE,
    runId: RUN, runDir, home: path.join(dir, "home"), version: VERSION, env, governed: true, engine,
  });
  assert.ok(deps, "pytest must request dependency preparation");
  const phase = await deps.phase.run();
  const outcomes = deps.outcomes();
  assert.equal(outcomes.length, 1);
  const [unit] = outcomes;

  async function runPytest() {
    const [step] = deps.gate([{ id: stepId }]);
    assert.deepEqual(step.preflight(), [], unit.message);
    const launcher = createStepLauncher({
      env, workspaceId: WORKSPACE, runId: RUN, runDir, projectDir, version: VERSION,
      engine, image: IMAGE, stepEnvironment: deps.stepEnvironment,
    });
    assert.ok(launcher, "the host must launch the pytest step in the engine");
    const result = await runInScope({ stepId, launcher }, () =>
      runSpec({ executable: "pytest", args: ["test_example.py"], cwd: projectDir }),
    );
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), PYTEST_OUTPUT);
    const stepRuns = runsOf(sandbox.calls(), "step");
    assert.equal(stepRuns.length, 1);
    assert.deepEqual(stepRuns[0].slice(-2), ["pytest", "test_example.py"]);
    return mountFlags(stepRuns[0]);
  }

  return { ...sandbox, phase, unit, runDir, runPytest };
}

test("115: a governed unit with no dependencies starts no deps container and mounts nothing at /workspace twice", async (t) => {
  const { calls, phase, unit, runDir, runPytest } = await governedPython(t);
  const mounts = await runPytest();

  assert.deepEqual({
    depsRuns: runsOf(calls(), "deps").length,
    volumeCreates: calls().filter(([command, action]) => command === "volume" && action === "create").length,
    workspaceMounts: mounts.filter((mount) => /(?:^|,)dst=\/workspace(?:,|$)/.test(mount)),
  }, { depsRuns: 0, volumeCreates: 0, workspaceMounts: [volumeFlag(SOURCE, "/workspace")] });
  assert.equal(phase.details.installed, 1);
  assert.equal(phase.details.failed, 0);
  assert.equal(unit.status, "installed");
  assert.equal(unit.code, null);
  assert.equal(unit.volume, null);
  assert.equal(unit.recipe.target, null);
  const message = translator("deps")("deps_nothing_to_install");
  assert.notEqual(message, "deps_nothing_to_install", "the outcome needs a translated message");
  assert.equal(unit.message, message);
  assert.ok(unit.log, "preparation must record why no install ran");
  assert.ok(phase.logs.includes(unit.log));
  assert.ok(fs.readFileSync(path.join(runDir, unit.log), "utf8").includes(message));
});

function stepSpec(mounts) {
  return {
    image: IMAGE,
    name: "jgates-g6-mounts",
    command: ["pytest"],
    labels: engineLabels({ kind: "step", version: VERSION, workspace: WORKSPACE, run: RUN }),
    mounts,
  };
}

test("115: two mounts with one destination are refused before the engine starts, naming it", async (t) => {
  const locale = getLocale();
  t.after(() => setLocale(locale));
  setLocale("en");
  const { engine, calls } = fakeEngine(t);
  const other = "g6-dependencies";
  const expected = (error) => {
    assert.ok(error instanceof EngineSpecError);
    assert.equal(error.code, "BAD_MOUNT");
    assert.equal(error.message, `two mounts have the destination /workspace: ${SOURCE} and ${other}`);
    return true;
  };
  for (const target of ["/workspace", "/workspace/subdir/.."]) {
    const spec = stepSpec([volumeMount(SOURCE, "/workspace"), volumeMount(other, target)]);
    assert.throws(() => buildRunArgs(spec), expected);
    await assert.rejects(runInEngine(spec, engine), expected);
  }
  assert.deepEqual(calls().filter(([command]) => command === "run"), []);
});

test("115: nested destinations are accepted", () => {
  const { args } = buildRunArgs(stepSpec([
    volumeMount(SOURCE, "/workspace"),
    volumeMount("g6-python-dependencies", "/workspace/.venv"),
    volumeMount("g6-node-dependencies", "/workspace/node_modules"),
  ]));
  assert.deepEqual(mountFlags(args), [
    volumeFlag(SOURCE, "/workspace"),
    volumeFlag("g6-python-dependencies", "/workspace/.venv"),
    volumeFlag("g6-node-dependencies", "/workspace/node_modules"),
  ]);
});

test("115: a governed unit with a lockfile still installs into its own volume", async (t) => {
  const { calls, phase, unit, runPytest } = await governedPython(t, true);
  assert.equal(phase.details.installed, 1, unit.message);
  assert.equal(unit.status, "installed");
  assert.equal(unit.code, null);
  assert.equal(unit.mode, "frozen");
  assert.equal(unit.target, "/workspace/.venv");
  assert.ok(unit.volume && unit.volume !== SOURCE);
  assert.ok(calls().some((args) => args[0] === "volume" && args[1] === "create" && args.includes(unit.volume)));

  const installs = runsOf(calls(), "deps");
  assert.equal(installs.length, 1);
  assert.match(installs[0].at(-1), /uv sync --locked --all-extras --all-groups/);
  const stepMounts = await runPytest();
  for (const mounts of [mountFlags(installs[0]), stepMounts]) {
    assert.ok(mounts.includes(volumeFlag(SOURCE, "/workspace")));
    assert.ok(mounts.includes(volumeFlag(unit.volume, "/workspace/.venv")));
  }
});
