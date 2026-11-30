import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dependencyCruiserAdapter } from "../dist/adapters/dependency-cruiser/index.js";
import { workspaceId } from "../dist/core/ids/index.js";
import { buildPlan, computePlanHash, validatePlanDocument } from "../dist/core/plan/index.js";

const MAIN = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));
const IMAGE = fileURLToPath(new URL("../release/image-tools.json", import.meta.url));
const FAKE_ENGINE = fileURLToPath(new URL("./docker/fake-docker.cjs", import.meta.url));
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ARCHITECTURE = ".jgates/architecture.yml";
const ARCHITECTURE_TOOL = "dependency-cruiser";
const FILE_SIZE_TOOL = "file-size";
const EXTENSION = "/extensions/semantic-gate";
const SEMANTIC = { provider: "claude-code", maxCalls: 3, timeoutSeconds: 41 };
const PROFILE = "builtin:minimal";
const ROOT_CONFIG = `schemaVersion: 1
extends: [.jgates/tools.yml]
selection:
  profile: ${PROFILE}
  gates: [quality]
extensions:
  semantic-gate: ${JSON.stringify(SEMANTIC)}
`;
const CONTRACT = `schemaVersion: 1
architecture:
  rules:
    - id: no-import-cycles
      kind: no-cycles
      severity: high
      blocking: true
`;
const FILE_SIZE = `  file-size:
    adapter: file-size
    capabilities: [file-size]
    maxLines: 20
`;
const CRUISER = `  dependency-cruiser:
    adapter: dependency-cruiser
    capabilities: [architecture]
`;

function fixture(t, { tools = FILE_SIZE, files = {}, engineStopped = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-b9-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const dir = path.join(root, "workspace");
  const home = path.join(root, "home");
  fs.mkdirSync(home);

  function write(name, content) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }

  write("package.json", '{"name":"b9-test","version":"1.0.0","private":true}\n');
  write("src/index.ts", "export const count = 1;\n");
  write("jgates.yml", ROOT_CONFIG);
  write(".jgates/tools.yml", `schemaVersion: 1\ntools:\n${tools}`);
  for (const [name, content] of Object.entries(files)) write(name, content);

  const env = {
    ...process.env,
    JGATES_HOME: home,
    JGATES_LOCALE: "en",
    JGATES_IMAGE_JSON: engineStopped ? path.join(root, "no-image.json") : IMAGE,
    JGATES_CONTAINER_RUNTIME: path.join(root, "engine.cjs"),
    JGATES_NO_CACHE: "1",
    JGATES_DEPCRUISE: path.join(root, "depcruise.cjs"),
    NO_COLOR: "1",
  };
  const engineSettings = { FAKE_DOCKER_DAEMON: engineStopped ? "stopped" : "running", FAKE_DOCKER_STATE: root };
  fs.writeFileSync(env.JGATES_CONTAINER_RUNTIME, `
Object.assign(process.env, ${JSON.stringify(engineSettings)});
require(${JSON.stringify(FAKE_ENGINE)});
`);
  fs.writeFileSync(env.JGATES_DEPCRUISE, `
if (process.argv[2] === "--version") {
  console.log("18.7.0");
} else {
  console.error("B9 fixture reached the reviewed architecture check");
  process.exitCode = 17;
}
`);

  function cli(args, { cwd = dir, json = true } = {}) {
    const result = spawnSync(process.execPath, [MAIN, ...args, "--cwd", cwd, ...(json ? ["--json"] : [])], {
      cwd: dir, env, input: "", encoding: "utf8", timeout: 60_000,
    });
    assert.ifError(result.error);
    return {
      code: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      document() { return JSON.parse(result.stdout); },
    };
  }

  return { root, dir, home, env, write, cli };
}

function planFor(project, ...tools) {
  const result = buildPlan(project.dir, {
    env: project.env, home: project.home, compare: false, only: tools.map((tool) => `tool:${tool}`),
  });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.plan;
}

function exportPlan(project, tool) {
  const file = path.join(project.root, "reviewed.json");
  const reply = project.cli(["plan", "--only", `tool:${tool}`, "--out", file]);
  assert.equal(reply.code, 0, reply.stdout + reply.stderr);
  assert.equal(reply.document().outFile, file);
  return { file, plan: JSON.parse(fs.readFileSync(file, "utf8")) };
}

function architectureProject(t, options = {}) {
  return fixture(t, {
    ...options,
    tools: options.tools ?? CRUISER,
    files: { [ARCHITECTURE]: CONTRACT, ...options.files },
  });
}

function assertDigests(project, step, plan, files) {
  for (const file of files) {
    const hex = createHash("sha256").update(fs.readFileSync(path.join(project.dir, file))).digest("hex");
    for (const records of [step.configFiles, plan.inputs.configFiles]) {
      const ref = records.find((entry) => entry.file === file);
      assert.ok(ref, `Missing config reference ${file}`);
      assert.match(ref.sha256, DIGEST, file);
      assert.equal(ref.sha256, `sha256:${hex}`, file);
    }
  }
}

test("116: a valid architecture contract produces a schema-valid runnable plan with canonical file digests", (t) => {
  const project = architectureProject(t);
  const plan = planFor(project, ARCHITECTURE_TOOL);
  const step = plan.groups.willRun.find((item) => item.id === "dependency-cruiser#architecture");
  assert.ok(step);
  assert.equal(step.availability.status, "available");
  assertDigests(project, step, plan, [ARCHITECTURE]);
  assert.deepEqual(validatePlanDocument(plan), []);
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.approvable, true);

  const recorded = dependencyCruiserAdapter.plan({
    dir: project.dir,
    env: project.env,
    tool: ARCHITECTURE_TOOL,
    capability: "architecture",
    componentRoot: null,
    timeoutSeconds: 30,
  });
  assert.equal(recorded.configFiles.find((entry) => entry.file === ARCHITECTURE)?.sha256,
    `sha256:${createHash("sha256").update(CONTRACT).digest("hex")}`);
});

test("QA-19: the exported reviewed architecture plan reaches the selected check", (t) => {
  const project = architectureProject(t);
  const { file, plan } = exportPlan(project, ARCHITECTURE_TOOL);
  assert.equal(plan.approvable, true);
  const reply = project.cli(["run", "--plan", file, "--no-interactive"]);
  const result = reply.document();
  assert.equal(result.selection?.options.planHash, plan.planHash, reply.stdout);
  const stage = result.stages.find((entry) => entry.id === "dependency-cruiser#architecture");
  assert.equal(stage?.state, "error");
  assert.match(stage.reason, /\b17\b/);
  assert.match(stage.reason, /B9 fixture reached the reviewed architecture check/);
  assert.equal(result.decision, "incomplete");
  assert.equal(result.complete, false);
  assert.equal(reply.code, 2);
  assert.equal(result.exitCode, 2);
});

test("116: root and component TypeScript configuration and a bound adapter config retain their digests", (t) => {
  const project = architectureProject(t, {
    tools: `${CRUISER}  web-architecture:
    adapter: dependency-cruiser
    component: web
    capabilities: [architecture]
    config: web/depcruise.cjs
`,
    files: {
      ".jgates/workspace.yml": "schemaVersion: 1\ncomponents:\n  - id: web\n    path: web\n    language: typescript\n",
      "tsconfig.json": '{"compilerOptions":{"target":"ES2022"}}\n',
      "web/package.json": '{"name":"b9-web","private":true}\n',
      "web/tsconfig.json": '{"compilerOptions":{"strict":true}}\n',
      "web/depcruise.cjs": "module.exports = { forbidden: [] };\n",
      "web/app.ts": "export const label = 'web';\n",
    },
  });
  const plan = planFor(project, ARCHITECTURE_TOOL, "web-architecture");
  for (const [tool, files] of [
    [ARCHITECTURE_TOOL, [ARCHITECTURE, "tsconfig.json"]],
    ["web-architecture", [ARCHITECTURE, "web/tsconfig.json", "web/depcruise.cjs"]],
  ]) {
    const step = plan.groups.willRun.find((item) => item.tool === tool);
    assert.ok(step, tool);
    assertDigests(project, step, plan, files);
  }
  assert.deepEqual(validatePlanDocument(plan), []);
});

test("116: a policy change after preview makes the exported architecture plan stale", (t) => {
  const project = architectureProject(t);
  const { file } = exportPlan(project, ARCHITECTURE_TOOL);
  project.write(ARCHITECTURE, CONTRACT.replace("severity: high", "severity: medium"));
  const reply = project.cli(["run", "--plan", file, "--no-interactive"]);
  assert.equal(reply.code, 3, reply.stdout + reply.stderr);
  const result = reply.document();
  assert.equal(result.code, "PLAN_STALE");
  assert.equal(result.executed, false);
  assert.deepEqual(result.changes.configFiles.changed, [ARCHITECTURE]);
  assert.ok(result.message.includes(ARCHITECTURE), result.message);
});

function stubArchitectureDigest(t, digest) {
  const realPlan = dependencyCruiserAdapter.plan;
  t.mock.method(dependencyCruiserAdapter, "plan", (input) => {
    const plan = realPlan(input);
    return {
      ...plan,
      configFiles: plan.configFiles.map((file) => file.file === ARCHITECTURE ? { ...file, sha256: digest } : file),
    };
  });
}

test("116: the planner canonicalizes a valid bare digest from a legacy adapter", (t) => {
  const project = architectureProject(t);
  stubArchitectureDigest(t, createHash("sha256").update(CONTRACT).digest("hex"));
  const plan = planFor(project, ARCHITECTURE_TOOL);
  const step = plan.groups.willRun.find((item) => item.tool === ARCHITECTURE_TOOL);
  assert.ok(step);
  assertDigests(project, step, plan, [ARCHITECTURE]);
  assert.deepEqual(validatePlanDocument(plan), []);
  assert.equal(plan.approvable, true);
});

test("116: a malformed adapter digest blocks an otherwise runnable assembled plan", (t) => {
  const project = architectureProject(t);
  stubArchitectureDigest(t, "g".repeat(64));
  const plan = planFor(project, ARCHITECTURE_TOOL);
  assert.equal(plan.approvable, false);
  const blocker = plan.blockers.find((entry) => entry.code === "PLAN_SCHEMA_INVALID");
  assert.ok(blocker, JSON.stringify(plan.blockers));
  assert.match(blocker.message, /schema/i);
});

test("QA-50: a generated blocked plan replays with the actionable engine prerequisite", (t) => {
  const project = fixture(t, { engineStopped: true });
  const { file, plan } = exportPlan(project, FILE_SIZE_TOOL);
  assert.equal(plan.approvable, false);
  const blocker = plan.blockers.find((entry) => entry.code === "ENGINE_STOPPED");
  assert.ok(blocker, JSON.stringify(plan.blockers));
  assert.match(blocker.message, /stopped/i);
  assert.ok(blocker.action?.kind);
  assert.equal(typeof blocker.details, "string");

  const reply = project.cli(["run", "--plan", file, "--no-interactive"]);
  assert.equal(reply.code, 3, reply.stdout + reply.stderr);
  const result = reply.document();
  assert.equal(result.code, "PLAN_NOT_APPROVABLE");
  assert.equal(result.executed, false);
  assert.deepEqual(result.blockers.find((entry) => entry.code === blocker.code), blocker);
  assert.ok(result.message.includes(blocker.message), result.message);
});

test("QA-55: Windows replays the same exported plan with either drive-letter case and separator", { skip: process.platform !== "win32" }, (t) => {
  const project = fixture(t);
  const upper = project.dir.replace(/^[a-z]:/i, (drive) => drive.toUpperCase());
  const lower = upper.replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
  assert.notEqual(upper, lower);
  const { file, plan } = exportPlan(project, FILE_SIZE_TOOL);
  const original = fs.readFileSync(file, "utf8");
  assert.equal(plan.approvable, true);
  for (const cwd of [upper, lower, lower.replaceAll("\\", "/")]) {
    const reply = project.cli(["run", "--plan", file, "--no-interactive"], { cwd });
    assert.equal(reply.code, 0, `${cwd}\n${reply.stdout}${reply.stderr}`);
    const result = reply.document();
    assert.equal(result.selection.options.planHash, plan.planHash);
    assert.equal(result.decision, "passed");
    assert.equal(result.complete, true);
    assert.equal(result.stages.filter((stage) => stage.id === "file-size#file-size" && stage.state === "completed").length, 1);
  }
  assert.equal(fs.readFileSync(file, "utf8"), original);

  const fresh = project.cli(["plan", "--only", "tool:file-size"], { cwd: lower });
  assert.equal(fresh.code, 0, fresh.stdout + fresh.stderr);
  assert.equal(fresh.document().plan.workspace.path, upper);
  assert.equal(fresh.document().plan.planHash, plan.planHash);

  // An archive from before workspace canonicalization can legitimately carry a lowercase drive.
  const legacy = structuredClone(plan);
  legacy.workspace.path = lower;
  legacy.planHash = computePlanHash(legacy);
  fs.writeFileSync(file, JSON.stringify(legacy));
  const replay = project.cli(["run", "--plan", file, "--no-interactive"], { cwd: upper });
  assert.equal(replay.code, 0, replay.stdout + replay.stderr);
  assert.equal(replay.document().selection.options.planHash, legacy.planHash);
});

test("QA-55: replay still refuses a hand-edited plan with a mismatched digest", (t) => {
  const project = fixture(t);
  const { file, plan } = exportPlan(project, FILE_SIZE_TOOL);
  assert.equal(plan.approvable, true);
  fs.writeFileSync(file, JSON.stringify({ ...plan, planHash: `sha256:${"0".repeat(64)}` }));
  const reply = project.cli(["run", "--plan", file, "--no-interactive"]);
  assert.equal(reply.code, 3, reply.stdout + reply.stderr);
  const result = reply.document();
  assert.equal(result.code, "PLAN_TAMPERED");
  assert.equal(result.executed, false);
  assert.deepEqual(result.problems, ["planHash does not match the content"]);
});

test("QA-48: Quality dry-run previews the configured advisory in JSON and text", (t) => {
  const project = fixture(t);
  const args = ["run", "--gates", "quality", "--dry-run"];
  const control = project.cli(args);
  assert.equal(control.code, 0, control.stdout + control.stderr);
  const reply = project.cli([...args, "--semantic"]);
  assert.equal(reply.code, 0, reply.stdout + reply.stderr);
  const result = reply.document();
  assert.equal(result.status, "OK");
  assert.deepEqual(result.plan.selection.gates, ["quality"]);
  assert.match(result.plan.quality.planHash, DIGEST);
  assert.equal(result.plan.quality.planHash, control.document().plan.quality.planHash);
  assert.equal(result.plan.semantic, null);
  assert.deepEqual(result.advisoryReview, { requested: true, state: "configured", problems: [] });

  const text = project.cli([...args, "--semantic"], { json: false });
  assert.equal(text.code, 0, text.stdout + text.stderr);
  assert.match(text.stdout, /quality: sha256:/i);
  assert.match(text.stdout, /advisory review[^\r\n]*configured/i);
});

test("QA-48: an independent Semantic selection still refuses the advisory flag", (t) => {
  const project = fixture(t);
  const reply = project.cli(["run", "--gates", "quality,semantic", "--semantic", "--no-interactive"]);
  assert.equal(reply.code, 3, reply.stdout + reply.stderr);
  const result = reply.document();
  assert.equal(result.code, "OPTION_NOT_SUPPORTED");
  assert.match(result.message, /--semantic.*includes the Semantic gate/);
});

test("QA-48: Quality with the advisory flag still reaches preflight outside dry-run", (t) => {
  const project = fixture(t, { engineStopped: true });
  const reply = project.cli(["run", "--gates", "quality", "--semantic", "--only", "tool:file-size", "--no-interactive"]);
  assert.equal(reply.code, 3, reply.stdout + reply.stderr);
  const result = reply.document();
  assert.equal(result.code, "PLAN_NOT_APPROVABLE");
  assert.equal(result.executed, false);
  assert.ok(result.blockers.some((entry) => entry.code === "ENGINE_STOPPED"));
});

function archive(project) {
  const runId = "run_20261127T100000Z_a1b2c3d4";
  const id = workspaceId(project.dir);
  const runDir = path.join(project.home, "workspaces", id, "runs", runId);
  fs.mkdirSync(runDir, { recursive: true });
  const result = {
    schemaVersion: 1, runId, tool: "jgates", version: "0.0.0", runDir,
    startedAt: "2026-11-27T10:00:00.000Z", finishedAt: "2026-11-27T10:00:01.000Z",
    workspace: { id, path: project.dir },
    selection: { adapter: "plan", options: {}, overrides: [], profile: "minimal", scope: "full" },
    decision: "passed", complete: true, reduced: false, exitCode: 0, blockingViolations: 0,
    requirements: [], stages: [], findings: [], metrics: [], unsatisfied: [], warnings: [], disabled: [],
    workspaceChanges: { checked: true, added: [], modified: [], removed: [] },
    artifacts: { result: "result.json", logs: [], outputs: [] },
  };
  const raw = JSON.stringify(result, null, 2) + "\n";
  fs.writeFileSync(path.join(runDir, "result.json"), raw);
  return { runId, raw };
}

for (const [kind, format, flags] of [
  ["result", "json", []],
  ["agent-context", "agent-context", ["--agent-context"]],
]) {
  test(`95: the ${kind} receipt identifies the exported file and matches stdout-only output`, (t) => {
    const project = fixture(t);
    const { runId, raw } = archive(project);
    const args = ["report", runId, ...flags];
    const file = path.join(project.root, `${kind}.json`);
    const exported = project.cli([...args, "--out", file]);
    const stdout = project.cli(args);
    assert.equal(exported.code, 0, exported.stdout + exported.stderr);
    assert.equal(stdout.code, 0, stdout.stdout + stdout.stderr);
    const bytes = fs.readFileSync(file, "utf8");
    assert.equal(bytes, stdout.stdout);
    const saved = JSON.parse(bytes);
    if (kind === "result") {
      assert.equal(bytes, raw);
    } else {
      assert.equal(saved.format, "agent-context");
      assert.equal(saved.agentContext.runId, runId);
      assert.ok(saved.agentContext.text.includes(runId));
    }
    const receipt = exported.document();
    assert.equal(receipt.status, "OK");
    assert.equal(receipt.runId, saved.runId);
    assert.equal(receipt.out, file);
    assert.equal(receipt.format, format);
    assert.equal(receipt.kind, kind);
    assert.equal(receipt.serialization, "json");
  });
}

for (const [leaf, expected] of Object.entries(SEMANTIC)) {
  test(`QA-53: the ${leaf} leaf returns the saved value and the extension's origin`, (t) => {
    const project = fixture(t);
    const parentReply = project.cli(["config", "get", EXTENSION]);
    assert.equal(parentReply.code, 0, parentReply.stdout + parentReply.stderr);
    const parent = parentReply.document();
    assert.deepEqual(parent.value, SEMANTIC);
    assert.equal(parent.layer, "project");
    const resolved = project.cli(["config", "resolve"]);
    assert.equal(resolved.code, 0, resolved.stdout + resolved.stderr);
    assert.deepEqual(resolved.document().config.extensions["semantic-gate"], parent.value);
    const pointer = `${EXTENSION}/${leaf}`;
    const reply = project.cli(["config", "get", pointer]);
    assert.equal(reply.code, 0, reply.stdout + reply.stderr);
    const result = reply.document();
    assert.equal(result.pointer, pointer);
    assert.equal(result.value, expected);
    assert.equal(result.layer, parent.layer);
    assert.equal(result.source, parent.source);
    assert.equal(result.file, parent.file);
    const text = project.cli(["config", "get", pointer], { json: false });
    assert.equal(text.code, 0, text.stdout + text.stderr);
    assert.ok(text.stdout.includes(pointer), text.stdout);
    assert.ok(text.stdout.includes(String(expected)), text.stdout);
    assert.ok(text.stdout.includes(parent.source), text.stdout);
  });
}

test("QA-53: a missing extension leaf still reports POINTER_NOT_FOUND and ordinary nested pointers resolve", (t) => {
  const project = fixture(t);
  const pointer = `${EXTENSION}/missingLimit`;
  const missing = project.cli(["config", "get", pointer]);
  assert.equal(missing.code, 3, missing.stdout + missing.stderr);
  const error = missing.document();
  assert.equal(error.code, "POINTER_NOT_FOUND");
  assert.equal(error.pointer, pointer);
  assert.ok(error.message.includes(pointer), error.message);
  const ordinary = project.cli(["config", "get", "/selection/profile"]);
  assert.equal(ordinary.code, 0, ordinary.stdout + ordinary.stderr);
  assert.equal(ordinary.document().value, PROFILE);
});
