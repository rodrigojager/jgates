import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { docker, dockerAvailable } from "./dev-docker.mjs";

// Real-engine test of the validation step of a review (core/regressions/validation-run.ts; npm run test:docker, never
// part of npm test): proposals run in containers of the local development image jgates-tools:dev on the reviewed target
// (a commit of a disposable repository), under the limits of the step. Shown here: the sandbox and the budget ceiling
// hold inside the container (read-only tree, no network, a non-root user, no secret, the memory limit), a test that
// never ends is stopped by the deadline as a timeout and leaves no container, and the project folder is byte for byte
// the same afterwards, with nothing of the step left in the run folder.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "..", "dist");
const load = (...parts) => import(pathToFileURL(path.join(dist, ...parts)).href);
const engine = await load("core", "engine", "index.js");
const regressions = await load("core", "regressions", "index.js");
const { validationCandidatesOf, validationPlan } = await load("core", "regressions", "validation-plan.js");
const { workspaceId } = await load("core", "ids", "index.js");
const IMAGE = engine.DEV_TOOLS_IMAGE;
const RUN_ID = "sem_20261216T120000Z_0000a39a";

const made = [];
const tmp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};

const SANDBOX_TEST = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import fs from "node:fs";',
  'import net from "node:net";',
  'import { bound } from "../../src/a.js";',
  "",
  'test("bound holds", () => assert.equal(bound(5), 3));',
  'test("the tree is read-only", () => assert.throws(() => fs.writeFileSync("written-by-test.txt", "x")));',
  'test("the user is not root", () => assert.notEqual(process.getuid(), 0));',
  'test("no secret reaches the test", () => assert.equal(process.env.JGATES_VALIDATION_SECRET_PROBE, undefined));',
  'test("no network", async () => {',
  "  await assert.rejects(new Promise((resolve, reject) => {",
  '    const socket = net.connect({ host: "1.1.1.1", port: 53, timeout: 3000 });',
  '    socket.on("connect", () => { socket.destroy(); resolve(); });',
  '    socket.on("error", reject);',
  '    socket.on("timeout", () => { socket.destroy(); reject(new Error("timeout")); });',
  "  }));",
  "});",
  'test("the memory ceiling of the budget applies", () => {',
  '  const file = "/sys/fs/cgroup/memory.max";',
  '  if (fs.existsSync(file)) assert.equal(fs.readFileSync(file, "utf8").trim(), String(256 * 1024 * 1024));',
  "});",
  "",
].join("\n");
const HANG_TEST = 'import test from "node:test";\ntest("never ends", () => new Promise(() => setInterval(() => {}, 1000)));\n';

let ws;
let wsId;
let home;
let runDir;
let env;
let candidates;

/** Every file of the project with its content hash, .git included: what "the project tree unchanged" compares. */
function treeHashes(dir, rel = "") {
  const out = {};
  for (const name of fs.readdirSync(path.join(dir, rel))) {
    const child = rel === "" ? name : `${rel}/${name}`;
    const abs = path.join(dir, child);
    const st = fs.lstatSync(abs);
    if (st.isDirectory()) Object.assign(out, treeHashes(dir, child));
    else out[child] = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
  }
  return out;
}

function containersOfWorkspace() {
  return docker(["ps", "-aq", "--filter", "label=org.jgates.managed=true", "--filter", `label=org.jgates.workspace=${wsId}`]).out.split(/\s+/).filter(Boolean);
}

before(() => {
  assert.ok(dockerAvailable(), "Docker is required for npm run test:docker (the daemon did not answer)");
  assert.equal(docker(["image", "inspect", IMAGE]).code, 0, `${IMAGE} is missing; build it with npm --prefix jgates run image:build`);
  const root = tmp("jgates-semval-docker-");
  ws = path.join(root, "project");
  home = path.join(root, "home");
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(ws, "src", "a.js"), "export const bound = (n) => Math.min(n, 3);\n");
  fs.writeFileSync(path.join(ws, "package.json"), '{ "type": "module" }\n');
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Validation Test", GIT_AUTHOR_EMAIL: "validation@example.invalid", GIT_COMMITTER_NAME: "Validation Test", GIT_COMMITTER_EMAIL: "validation@example.invalid" };
  const git = (...args) => {
    const r = spawnSync("git", ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], { cwd: ws, encoding: "utf8", env: gitEnv });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  wsId = workspaceId(ws);
  env = { ...process.env, JGATES_HOME: home, JGATES_TOOLS_IMAGE: IMAGE, JGATES_NO_CACHE: "1", JGATES_LOCALE: "en", NO_COLOR: "1", JGATES_VALIDATION_SECRET_PROBE: "must-not-leak" };
  delete env.JGATES_IMAGE_JSON;
  if (env.JGATES_CONTAINER_RUNTIME === "jgates-test-no-engine") delete env.JGATES_CONTAINER_RUNTIME;

  // The run folder of a review of HEAD with two proposals, as the review recorded them.
  runDir = path.join(tmp("jgates-semval-runs-"), RUN_ID);
  fs.mkdirSync(path.join(runDir, "evidence"), { recursive: true });
  const origin = { stage: "hunt", candidate: "C1", candidateStatus: "confirmed", invariant: null, occurrence: `${RUN_ID}/C1` };
  const doc = regressions.proposalsFile(runDir, "general-review", [
    { file: "sandbox.test.mjs", content: SANDBOX_TEST, title: "Sandbox", rationale: "r", execution: null, expected: { failure: null, assertion: "bound holds", controls: [] }, origin },
    { file: "hang.test.mjs", content: HANG_TEST, title: "Hang", rationale: "r", execution: null, expected: { failure: null, assertion: "never ends", controls: [] }, origin },
  ]);
  const file = path.join(runDir, ...regressions.PROPOSALS_FILE.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, doc.content);
  fs.writeFileSync(path.join(runDir, "evidence", "investigation.json"), JSON.stringify({ artifacts: { module: [{ path: regressions.PROPOSALS_FILE, sha256: regressions.sha256(doc.content) }] } }));
  fs.writeFileSync(path.join(runDir, "plan.json"), JSON.stringify({ rigor: "deep", scope: { resolution: { spec: { resolved: { base: null, target: { ref: null, commit: git("rev-parse", "HEAD"), sourceId: null }, dirtyInputs: [] } } } } }));
  candidates = validationCandidatesOf(runDir, () => ({ status: "confirmed", severity: "important" }));
});

after(() => {
  try {
    for (const id of containersOfWorkspace()) docker(["rm", "-f", id]);
  } finally {
    for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

const only = (id) => candidates.filter((c) => c.ref === `${RUN_ID}/${id}`);

test("the sandbox and the budget ceiling hold inside the test container, and the project tree is unchanged", async () => {
  const beforeTree = treeHashes(ws);
  const selected = only("P1");
  const plan = validationPlan({ mode: "validate", rigor: "deep", candidates: selected });
  const attempts = await regressions.runValidation(plan, { run: regressions.validationRunOf(runDir, ws), home, env, candidates: selected, deadlineMs: 300_000, ceiling: { memoryMb: 256, pids: 64 } });
  assert.equal(attempts.length, 1);
  const [a] = attempts;
  assert.equal(a.run.executed, true, a.run.reason ?? a.run.output);
  assert.equal(a.run.outcome, "passed", a.run.output);
  assert.equal(a.placement, "container");
  const c = a.run.container;
  assert.equal(c.mode, "container");
  assert.equal(c.network, "none");
  assert.equal(c.readOnlyTree, true);
  assert.equal(c.readOnlyRoot, true);
  assert.notEqual(c.user.split(":")[0], "0");
  assert.equal(c.limits.memoryMb, 256);
  assert.equal(c.limits.pids, 64);
  assert.deepEqual(c.dependencies, []);
  assert.deepEqual(treeHashes(ws), beforeTree, "the project folder is byte for byte the same");
  assert.equal(fs.existsSync(path.join(runDir, regressions.VALIDATION_WORK_DIR)), false);
  assert.deepEqual(containersOfWorkspace(), []);
});

test("a test that never ends is stopped by the step's deadline as a timeout, leaving no container and no copy", async () => {
  const beforeTree = treeHashes(ws);
  const selected = only("P2");
  const plan = validationPlan({ mode: "validate", rigor: "deep", candidates: selected });
  const started = Date.now();
  const attempts = await regressions.runValidation(plan, { run: regressions.validationRunOf(runDir, ws), home, env, candidates: selected, deadlineMs: 15_000 });
  assert.ok(Date.now() - started < 60_000, "the deadline, not the test's own limit, stopped it");
  assert.equal(attempts.length, 1);
  const [a] = attempts;
  assert.equal(a.run.code, "TEST_TIMEOUT", a.run.reason ?? "");
  assert.equal(a.run.timedOut, true);
  assert.equal(a.run.executed, false);
  assert.ok(a.run.container.limits.timeoutSeconds <= 15);
  assert.deepEqual(containersOfWorkspace(), []);
  assert.deepEqual(treeHashes(ws), beforeTree);
  assert.equal(fs.existsSync(path.join(runDir, regressions.VALIDATION_WORK_DIR)), false);
  // Both attempts are in the run folder's observations, nowhere else.
  assert.equal(regressions.attemptsOf(runDir).length, 2);
});
