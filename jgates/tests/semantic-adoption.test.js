import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// The Quality adoption as one transaction (R5, core/regressions/incorporate): on a disposable Git workspace with a
// review written by hand and a validation seam in place of the container. A declined adoption writes nothing; an
// approved one writes exactly the previewed change set with jgates.yml last; a repeated one answers
// ALREADY_INCORPORATED; a target changed after the preview (or while the fresh validation runs) refuses it with
// ADOPTION_STALE and the edit survives; a write that fails after each rename in turn is undone at once; a process that
// stops after each rename in turn leaves a journal the next preview undoes (ADOPTION_RECOVERED); a target behind a link
// and a governed use are refused. Unrelated dirty files survive everything, and no state ever has a jgates.yml that
// names a missing file. The manifest route links each adopted check to its review only while that review is in the store.

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(here, "..", "dist");
const load = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);

const semantic = await load("core/semantic/index.js");
const { workspaceId } = await load("core/ids/index.js");
const { PROPOSALS_FILE } = await load("core/regressions/proposals.js");
const { appendAttempt } = await load("core/regressions/observations.js");
const { ADOPTION_JOURNAL, ADOPTION_LOCK, MANIFEST_FILE, RUNNER_FILE, EVIDENCE_SCHEMA_FILE, TEMPLATE_FILE, ROOT_CONFIG, incorporateProposal, recoverAdoption, regressionTool } = await load("core/regressions/incorporate.js");
const { previewAdoption, adoptedRegressions } = await load("core/regressions/adopt.js");
const { mutationKindOf, modeRefusal } = await load("server/policy-mode.js");
const { setLocale } = await load("i18n/index.js");
const routes = (await load("server/routes/regressions.js")).routes;
const approveRoute = routes.find((r) => r.method === "POST" && r.path === "/api/semantic/proposals/:run/:id/adoption/approve");
const manifestRoute = routes.find((r) => r.method === "GET" && r.path === "/api/regressions/manifest");

setLocale("en");

const temps = [];
test.after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const tmp = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
};
const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");
const GIT = ["-c", "user.name=Adoption Test", "-c", "user.email=adoption@example.invalid", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false"];
const git = (cwd, ...args) => {
  const r = spawnSync("git", [...GIT, ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};

const FIXED = "export const bound = (n) => Math.min(n, 3);\n";
const BODY = (name) =>
  `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { bound } from "../../src/bound.mjs";\ntest("${name} holds", () => assert.equal(bound(5), 3));\ntest("${name} empty input", () => assert.equal(bound(0), 0));\n`;
const CONFIG = "# The project configuration: comments and layout survive an adoption.\nschemaVersion: 1\n";
const NOTES = "work in progress\n";

/** A Git workspace with the fix committed, an unrelated dirty file and a data folder of its own. */
function workspace() {
  const root = tmp("jg-adopt-tx-");
  const dir = path.join(root, "ws");
  const home = path.join(root, "home");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name: "adoption-fixture", private: true, type: "module" }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, "src", "bound.mjs"), FIXED);
  fs.writeFileSync(path.join(dir, ROOT_CONFIG), CONFIG);
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "fixture");
  fs.writeFileSync(path.join(dir, "notes.txt"), NOTES);
  const wsId = workspaceId(dir);
  return { root, dir, home, wsId, server: { home, workspace: { id: wsId, path: dir, name: "adoption" }, policyMode: false, log: () => undefined } };
}

let clock = 0;
const newRunId = () => {
  clock += 1;
  const stamp = new Date(Date.UTC(2026, 11, 16, 13, 0, clock)).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `sem_${stamp}_${crypto.randomBytes(4).toString("hex")}`;
};

const testProposal = (runId, id, name) => {
  const content = BODY(name);
  return {
    id,
    kind: "test",
    runner: "node-test",
    file: `${name}.test.mjs`,
    content,
    sha256: sha(content),
    title: `The bound of ${name} holds`,
    rationale: "bound() must never return more than 3.",
    origin: { runId, method: "property-reasoning", stage: "invariants", candidate: null, candidateStatus: null, invariant: "I1", occurrence: null },
    execution: null,
    status: "proposed",
    expected: { failure: "Expected values to be strictly equal", assertion: `${name} holds`, controls: [`${name} empty input`] },
  };
};

/** A settled review written by hand with its proposals file listed in its investigation record. */
function writeRun(ws, proposalsOf) {
  const runId = newRunId();
  const dir = path.join(semantic.semanticRunsDir(ws.home, ws.wsId), runId);
  fs.mkdirSync(path.join(dir, "evidence"), { recursive: true });
  const proposals = proposalsOf(runId);
  const text = `${JSON.stringify({ schemaVersion: 1, kind: "semantic-regression-proposals", runId, method: "property-reasoning", note: "-", proposals }, null, 2)}\n`;
  const file = path.join(dir, ...PROPOSALS_FILE.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const investigation = { candidates: [], artifacts: { record: "evidence/investigation.json", contexts: [], module: [{ path: PROPOSALS_FILE, sha256: sha(text) }] } };
  const result = {
    partial: false,
    decision: "passed",
    complete: true,
    startedAt: "2026-12-16T13:00:00.000Z",
    finishedAt: "2026-12-16T13:05:00.000Z",
    semanticRun: { methods: ["property-reasoning"], outcome: { state: "completed", calls: 1, conclusion: { findings: [] }, investigation } },
  };
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ rigor: "standard", scope: { resolution: { mode: "full" } } }));
  fs.writeFileSync(path.join(dir, "evidence", "investigation.json"), JSON.stringify(investigation));
  return { runId, dir, proposals };
}

const IMAGE = `sha256:${"a".repeat(64)}`;
const placement = { mode: "container", image: IMAGE, name: "jgates-test-fake", network: "none", readOnlyTree: true, readOnlyRoot: true, user: "1000:1000", limits: { memoryMb: 1024, cpus: 1, pids: 256, tmpfsMb: 64, timeoutSeconds: 60 }, dependencies: [] };

const runOf = (outcome, file, name) => {
  const passed = outcome === "passed";
  return {
    executed: true, outcome, code: null, exitCode: passed ? 0 : 1, timedOut: false, durationMs: 5,
    tests: { total: 2, pass: passed ? 2 : 1, fail: passed ? 0 : 1, cancelled: 0 },
    cases: [{ name: `${name} holds`, status: outcome, failure: passed ? null : { message: "Expected values to be strictly equal: 5 !== 3", kind: "assertion" } }, { name: `${name} empty input`, status: "passed", failure: null }],
    file, output: "", reason: null, dependenciesMissing: false, missingPackage: null, collected: 2, container: placement,
  };
};

/** One attempt of a proposal's test on the reviewed target, as a validation appends it. */
function attempt(run, proposal, outcome, at) {
  return appendAttempt(run.dir, {
    at,
    proposal: `${run.runId}/${proposal.id}`,
    occurrence: null,
    digest: proposal.sha256,
    adaptedFrom: null,
    tree: { role: "target", commit: null, manifest: "f".repeat(64) },
    claim: null,
    recipe: "node:test",
    image: IMAGE,
    placement: "container",
    dependencies: "none",
    run: runOf(outcome, `.jgates/regressions/${proposal.file}`, proposal.expected.assertion.replace(/ holds$/, "")),
    origin: "request",
    skipped: null,
  });
}

/** A review with P1 (its test passed on the target) and P2 (another test that passed). */
function review(ws) {
  const run = writeRun(ws, (runId) => [testProposal(runId, "P1", "first"), testProposal(runId, "P2", "second")]);
  attempt(run, run.proposals[0], "passed", "2026-12-16T13:10:00.000Z");
  attempt(run, run.proposals[1], "passed", "2026-12-16T13:11:00.000Z");
  return { ...run, ref: (id) => `${run.runId}/${id}` };
}

/** The fresh validation without a container: the environment and the runner the seams replace. */
const fakeEnvironment = async ({ env, workspace: wsId, run }) => ({
  ok: true,
  environment: { env, runtime: { ok: true, mode: "container", image: IMAGE, reference: "jgates-tools:dev", engine: { runtime: "none", runnerOptions: {} } }, labels: { version: "test", workspace: wsId, run }, dependencies: [] },
});
const runner = (outcome, during) => async (_environment, _fixture, file) => {
  during?.();
  return runOf(outcome, file, path.basename(file).replace(/\.test\.mjs$/, ""));
};
const validation = (outcome = "passed", during) => ({ environment: fakeEnvironment, runTest: runner(outcome, during) });

const options = (ws, ref, extra = {}) => ({ workspacePath: ws.dir, home: ws.home, workspaceId: ws.wsId, ref, approve: true, validation: validation(), ...extra });
const previewOf = (ws, ref) => previewAdoption({ home: ws.home, workspaceId: ws.wsId, workspacePath: ws.dir, ref, destination: "quality" });

/** Every file under a folder (except .git) with its digest. */
function snapshot(root) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === ".git") continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(root, p).split(path.sep).join("/")] = sha(fs.readFileSync(p));
    }
  };
  walk(root);
  return out;
}

const exists = (ws, rel) => fs.existsSync(path.join(ws.dir, ...rel.split("/")));

/** A jgates.yml that names the template is never there without the template, the manifest, the runner and every test it names. */
function assertActivationConsistent(ws) {
  const config = fs.readFileSync(path.join(ws.dir, ROOT_CONFIG), "utf8");
  if (!config.includes("jgates-regressions")) return;
  for (const rel of [TEMPLATE_FILE, MANIFEST_FILE, RUNNER_FILE, EVIDENCE_SCHEMA_FILE]) assert.ok(exists(ws, rel), `jgates.yml names the check but ${rel} is missing`);
  const manifest = JSON.parse(fs.readFileSync(path.join(ws.dir, ...MANIFEST_FILE.split("/")), "utf8"));
  for (const r of manifest.regressions) assert.ok(exists(ws, `.jgates/regressions/${r.file}`), r.file);
}

const EXPECTED_FILES = [".jgates/regressions/first.test.mjs", RUNNER_FILE, EVIDENCE_SCHEMA_FILE, MANIFEST_FILE, TEMPLATE_FILE, ROOT_CONFIG];

test("the approval route writes the project configuration: locked in a governed use, like any such write", () => {
  assert.equal(mutationKindOf("POST", "/api/semantic/proposals/:run/:id/adoption/approve"), "project-config");
  const saved = process.env.JGATES_POLICY_DIR;
  process.env.JGATES_POLICY_DIR = tmp("jg-policy-");
  try {
    assert.equal(modeRefusal("POST", "/api/semantic/proposals/:run/:id/adoption/approve")?.code, "GOVERNED_LOCKED");
    assert.equal(modeRefusal("POST", "/api/semantic/proposals/:run/:id/adoption"), null, "a preview stays open");
  } finally {
    if (saved === undefined) delete process.env.JGATES_POLICY_DIR;
    else process.env.JGATES_POLICY_DIR = saved;
  }
});

test("declined, approved, repeated: only the approval writes, exactly the previewed change set, and once", async () => {
  const ws = workspace();
  const run = review(ws);
  const before = snapshot(ws.dir);

  const declined = await incorporateProposal(options(ws, run.ref("P1"), { approve: false }));
  assert.deepEqual([declined.ok, declined.code], [false, "APPROVAL_REQUIRED"]);
  assert.deepEqual(snapshot(ws.dir), before);

  const preview = previewOf(ws, run.ref("P1"));
  assert.equal(preview.ok, true, JSON.stringify(preview));
  const adopted = await incorporateProposal(options(ws, run.ref("P1"), { token: preview.preview.token }));
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  assert.deepEqual(adopted.files, EXPECTED_FILES, "jgates.yml is written last");
  assert.equal(adopted.recovered, null);
  assert.equal(adopted.diff, preview.preview.diff, "the resulting diff is the previewed one");
  assert.equal(adopted.validation.run.outcome, "passed");
  assert.equal(adopted.regression.tool, regressionTool(run.ref("P1")));
  assert.equal(adopted.regression.validation.attemptId, preview.preview.attempt.attemptId, "the manifest records the validation the preview showed");
  for (const change of preview.preview.changeSet.changes) assert.equal(sha(fs.readFileSync(path.join(ws.dir, ...change.path.split("/")))), change.after, change.path);
  assert.match(fs.readFileSync(path.join(ws.dir, ROOT_CONFIG), "utf8"), /^# The project configuration/);
  assertActivationConsistent(ws);
  assert.equal(exists(ws, ADOPTION_JOURNAL), false);
  assert.equal(exists(ws, ADOPTION_LOCK), false);
  assert.equal(fs.readFileSync(path.join(ws.dir, "notes.txt"), "utf8"), NOTES);
  assert.deepEqual(git(ws.dir, "status", "--porcelain", "--untracked-files=all").trimEnd().split("\n").sort(), [" M jgates.yml", ...EXPECTED_FILES.filter((f) => f !== ROOT_CONFIG).map((f) => `?? ${f}`), "?? notes.txt"].sort());
  assert.equal(git(ws.dir, "diff", "--cached", "--name-only").trim(), "", "nothing is staged");

  const after = snapshot(ws.dir);
  const repeated = await incorporateProposal(options(ws, run.ref("P1")));
  assert.deepEqual([repeated.ok, repeated.code], [false, "ALREADY_INCORPORATED"]);
  assert.deepEqual(snapshot(ws.dir), after);
  const manifest = JSON.parse(fs.readFileSync(path.join(ws.dir, ...MANIFEST_FILE.split("/")), "utf8"));
  assert.equal(manifest.regressions.length, 1, "no entry is duplicated");

  // A second proposal adds its entry: the manifest and the template change, jgates.yml already names the template.
  const second = await incorporateProposal(options(ws, run.ref("P2")));
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.deepEqual(second.files, [".jgates/regressions/second.test.mjs", MANIFEST_FILE, TEMPLATE_FILE]);
  assertActivationConsistent(ws);
});

test("a target changed after the preview, or while the fresh validation runs, refuses the adoption and the edit survives", async () => {
  const ws = workspace();
  const run = review(ws);
  const preview = previewOf(ws, run.ref("P1"));
  const edited = `${CONFIG}# edited after the preview\n`;
  fs.writeFileSync(path.join(ws.dir, ROOT_CONFIG), edited);
  const before = snapshot(ws.dir);
  const stale = await incorporateProposal(options(ws, run.ref("P1"), { token: preview.preview.token }));
  assert.deepEqual([stale.ok, stale.code], [false, "ADOPTION_STALE"]);
  assert.deepEqual(snapshot(ws.dir), before, "nothing was written");
  assert.equal(fs.readFileSync(path.join(ws.dir, ROOT_CONFIG), "utf8"), edited);

  // An editor saves jgates.yml while the test runs: the change set no longer matches, and nothing is replaced.
  const during = `${edited}# saved during the validation\n`;
  const racing = await incorporateProposal(options(ws, run.ref("P1"), { validation: validation("passed", () => fs.writeFileSync(path.join(ws.dir, ROOT_CONFIG), during)) }));
  assert.deepEqual([racing.ok, racing.code, racing.detail], [false, "ADOPTION_STALE", ROOT_CONFIG]);
  assert.equal(fs.readFileSync(path.join(ws.dir, ROOT_CONFIG), "utf8"), during);
  for (const rel of EXPECTED_FILES.filter((f) => f !== ROOT_CONFIG)) assert.equal(exists(ws, rel), false, rel);
  assert.equal(exists(ws, ".jgates"), false, "the folders the lock created are gone");

  // A fresh validation that no longer reaches the verdict the preview showed needs a new preview.
  const turned = await incorporateProposal(options(ws, run.ref("P1"), { validation: validation("failed") }));
  assert.deepEqual([turned.ok, turned.code, turned.detail], [false, "ADOPTION_STALE", "failed"]);
  assert.equal(exists(ws, MANIFEST_FILE), false);
  assert.equal(fs.readFileSync(path.join(ws.dir, "notes.txt"), "utf8"), NOTES);
});

test("a write that fails after each rename in turn is undone at once, and the adoption then succeeds", async () => {
  const ws = workspace();
  const run = review(ws);
  const before = snapshot(ws.dir);
  for (let at = 0; at < EXPECTED_FILES.length; at += 1) {
    const failed = await incorporateProposal(options(ws, run.ref("P1"), {
      seams: {
        afterRename(rel, index) {
          assertActivationConsistent(ws);
          if (index === at) throw new Error(`disk full after ${rel}`);
        },
      },
    }));
    assert.deepEqual([failed.ok, failed.code], [false, "ADOPTION_FAILED"], `after rename ${at}`);
    assert.match(failed.detail, /disk full/);
    assert.deepEqual(failed.recovered?.restored.sort(), EXPECTED_FILES.slice(0, at + 1).sort(), `after rename ${at}`);
    assert.deepEqual(snapshot(ws.dir), before, `after rename ${at}: every file is as before, no temporary file is left`);
    assert.equal(exists(ws, ".jgates"), false);
  }
  const adopted = await incorporateProposal(options(ws, run.ref("P1")));
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  assertActivationConsistent(ws);
});

test("a process that stops after each rename in turn leaves a journal, and the next preview undoes the interrupted adoption", () => {
  const ws = workspace();
  const run = review(ws);
  const before = snapshot(ws.dir);
  const script = path.join(ws.root, "stop-after-rename.mjs");
  fs.writeFileSync(
    script,
    [
      'import { pathToFileURL } from "node:url";',
      "const [dist, json] = process.argv.slice(2);",
      "const input = JSON.parse(json);",
      'const { incorporateProposal } = await import(pathToFileURL(`${dist}/core/regressions/incorporate.js`).href);',
      `const IMAGE = ${JSON.stringify(IMAGE)};`,
      `const placement = ${JSON.stringify(placement)};`,
      "const environment = async ({ env, workspace, run }) => ({ ok: true, environment: { env, runtime: { ok: true, mode: 'container', image: IMAGE, reference: 'jgates-tools:dev', engine: { runtime: 'none', runnerOptions: {} } }, labels: { version: 'test', workspace, run }, dependencies: [] } });",
      "const runTest = async (_e, _f, file) => ({ executed: true, outcome: 'passed', code: null, exitCode: 0, timedOut: false, durationMs: 5, tests: { total: 2, pass: 2, fail: 0, cancelled: 0 }, cases: [], file, output: '', reason: null, dependenciesMissing: false, missingPackage: null, collected: 2, container: placement });",
      "await incorporateProposal({ ...input.options, approve: true, validation: { environment, runTest }, seams: { afterRename: (_rel, index) => { if (index === input.at) process.exit(7); } } });",
      "process.exit(0);",
      "",
    ].join("\n"),
  );
  for (let at = 0; at < EXPECTED_FILES.length; at += 1) {
    const input = { at, options: { workspacePath: ws.dir, home: ws.home, workspaceId: ws.wsId, ref: run.ref("P1") } };
    const stopped = spawnSync(process.execPath, [script, DIST, JSON.stringify(input)], { encoding: "utf8" });
    assert.equal(stopped.status, 7, stopped.stderr);
    assert.equal(exists(ws, ADOPTION_JOURNAL), true, `after rename ${at}: the journal remains`);
    assert.equal(exists(ws, ADOPTION_LOCK), true, `after rename ${at}: the dead process's lock remains`);
    assertActivationConsistent(ws);
    assert.equal(fs.readFileSync(path.join(ws.dir, "notes.txt"), "utf8"), NOTES);

    const preview = previewOf(ws, run.ref("P1"));
    assert.equal(preview.ok, true, JSON.stringify(preview));
    assert.equal(preview.recovered?.code, "ADOPTION_RECOVERED");
    assert.equal(preview.recovered.ref, run.ref("P1"));
    assert.deepEqual(preview.recovered.restored.sort(), EXPECTED_FILES.slice(0, at + 1).sort());
    assert.deepEqual(preview.recovered.kept, []);
    assert.deepEqual(snapshot(ws.dir), before, `after rename ${at}: the interrupted adoption is undone`);
    assert.equal(recoverAdoption(ws.dir), null, "nothing is left to recover");
  }
  // The next adoption also recovers first: a stop, then an approval that reports what it undid and adopts.
  const input = { at: 2, options: { workspacePath: ws.dir, home: ws.home, workspaceId: ws.wsId, ref: run.ref("P1") } };
  assert.equal(spawnSync(process.execPath, [script, DIST, JSON.stringify(input)], { encoding: "utf8" }).status, 7);
  return incorporateProposal(options(ws, run.ref("P1"))).then((adopted) => {
    assert.equal(adopted.ok, true, JSON.stringify(adopted));
    assert.equal(adopted.recovered?.code, "ADOPTION_RECOVERED");
    assertActivationConsistent(ws);
    assert.equal(exists(ws, ADOPTION_JOURNAL), false);
  });
});

test("a recovery keeps a file someone changed since the interrupted adoption", () => {
  const ws = workspace();
  const run = review(ws);
  const script = path.join(ws.root, "stop.mjs");
  fs.writeFileSync(
    script,
    [
      'import { pathToFileURL } from "node:url";',
      "const [dist, json] = process.argv.slice(2);",
      "const input = JSON.parse(json);",
      'const { incorporateProposal } = await import(pathToFileURL(`${dist}/core/regressions/incorporate.js`).href);',
      `const placement = ${JSON.stringify(placement)};`,
      `const environment = async ({ env, workspace, run }) => ({ ok: true, environment: { env, runtime: { ok: true, mode: 'container', image: ${JSON.stringify(IMAGE)}, reference: 'jgates-tools:dev', engine: { runtime: 'none', runnerOptions: {} } }, labels: { version: 'test', workspace, run }, dependencies: [] } });`,
      "const runTest = async (_e, _f, file) => ({ executed: true, outcome: 'passed', code: null, exitCode: 0, timedOut: false, durationMs: 5, tests: { total: 2, pass: 2, fail: 0, cancelled: 0 }, cases: [], file, output: '', reason: null, dependenciesMissing: false, missingPackage: null, collected: 2, container: placement });",
      "await incorporateProposal({ ...input, approve: true, validation: { environment, runTest }, seams: { afterRename: (_rel, index) => { if (index === 1) process.exit(7); } } });",
      "",
    ].join("\n"),
  );
  assert.equal(spawnSync(process.execPath, [script, DIST, JSON.stringify({ workspacePath: ws.dir, home: ws.home, workspaceId: ws.wsId, ref: run.ref("P1") })], { encoding: "utf8" }).status, 7);
  const mine = path.join(ws.dir, ...RUNNER_FILE.split("/"));
  fs.writeFileSync(mine, "// my own edit\n");
  const recovered = recoverAdoption(ws.dir);
  assert.deepEqual(recovered, { code: "ADOPTION_RECOVERED", ref: run.ref("P1"), restored: [".jgates/regressions/first.test.mjs"], kept: [RUNNER_FILE] });
  assert.equal(fs.readFileSync(mine, "utf8"), "// my own edit\n");
  assert.equal(exists(ws, ADOPTION_JOURNAL), false);
});

test("a target behind a link is refused, and the folder it points to is untouched", async () => {
  const ws = workspace();
  const run = review(ws);
  const outside = tmp("jg-adopt-outside-");
  fs.mkdirSync(path.join(outside, "regressions"));
  fs.symlinkSync(outside, path.join(ws.dir, ".jgates"), "junction");
  const result = await incorporateProposal(options(ws, run.ref("P1")));
  assert.deepEqual([result.ok, result.code], [false, "TARGET_NOT_A_FILE"]);
  assert.deepEqual(fs.readdirSync(path.join(outside, "regressions")), []);
  assert.equal(fs.readFileSync(path.join(ws.dir, ROOT_CONFIG), "utf8"), CONFIG);
});

test("a governed use refuses the adoption, and a damaged manifest refuses it too", async () => {
  const ws = workspace();
  const run = review(ws);
  const before = snapshot(ws.dir);
  const governed = await incorporateProposal(options(ws, run.ref("P1"), { env: { ...process.env, JGATES_POLICY_DIR: tmp("jg-policy-") } }));
  assert.deepEqual([governed.ok, governed.code], [false, "GOVERNED_LOCKED"]);
  assert.deepEqual(snapshot(ws.dir), before);
  const file = path.join(ws.dir, ...MANIFEST_FILE.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{ not json");
  const damaged = await incorporateProposal(options(ws, run.ref("P1")));
  assert.deepEqual([damaged.ok, damaged.code], [false, "MANIFEST_DAMAGED"]);
  assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
});

test("the approval route refuses a stale token; the manifest route links a check to its review only while it is in the store", async () => {
  const ws = workspace();
  const run = review(ws);
  const [runId] = run.ref("P1").split("/");
  await assert.rejects(
    () => approveRoute.handler({ params: { run: runId, id: "P1" }, body: { token: "0".repeat(64), locale: "en" }, server: ws.server }),
    (e) => e.status === 409 && e.code === "ADOPTION_STALE",
  );
  assert.equal(exists(ws, MANIFEST_FILE), false);

  const none = manifestRoute.handler({ server: ws.server });
  assert.deepEqual(none.json.manifest, { state: "absent", regressions: [] });

  const adopted = await incorporateProposal(options(ws, run.ref("P1")));
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  const listed = manifestRoute.handler({ server: ws.server }).json.manifest;
  assert.equal(listed.state, "ok");
  assert.equal(listed.regressions.length, 1);
  assert.deepEqual(
    { ...listed.regressions[0], incorporatedAt: "-" },
    { tool: regressionTool(run.ref("P1")), file: "first.test.mjs", title: "The bound of first holds", incorporatedAt: "-", ref: run.ref("P1"), runId, proposal: "P1", reviewAvailable: true, lastRun: null },
  );
  assert.deepEqual(adoptedRegressions(ws.home, ws.wsId, ws.dir), listed);

  // Without the review in the store (a fresh clone, a removed review) the check is listed with no link, and no error.
  fs.rmSync(run.dir, { recursive: true, force: true });
  const orphan = manifestRoute.handler({ server: ws.server }).json.manifest;
  assert.equal(orphan.regressions[0].reviewAvailable, false);

  fs.writeFileSync(path.join(ws.dir, ...MANIFEST_FILE.split("/")), "[]");
  assert.deepEqual(manifestRoute.handler({ server: ws.server }).json.manifest, { state: "damaged", regressions: [] });
});

test("a proposal of the folder the project moved from is previewed, found and adopted once it is relinked", async () => {
  const old = workspace();
  const run = review(old);
  const moved = path.join(old.root, "moved");
  const { registerWorkspace, relinkWorkspace } = await load("core/home/index.js");
  const { findProposal } = await load("core/regressions/proposals.js");
  const before = registerWorkspace(old.dir, { home: old.home });
  assert.equal(before.id, old.wsId);
  fs.renameSync(old.dir, moved);
  const ws = { ...old, dir: moved, wsId: workspaceId(moved) };
  assert.equal(findProposal(ws.home, ws.wsId, run.ref("P1")), null);
  assert.equal(previewOf(ws, run.ref("P1")).code, "PROPOSAL_NOT_FOUND");
  relinkWorkspace(before.id, moved, { home: ws.home });
  assert.equal(findProposal(ws.home, ws.wsId, run.ref("P1")).runDir, run.dir);
  const preview = previewOf(ws, run.ref("P1"));
  assert.equal(preview.ok, true, JSON.stringify(preview));
  const adopted = await incorporateProposal(options(ws, run.ref("P1"), { token: preview.preview.token }));
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  assert.ok(fs.existsSync(path.join(moved, ...MANIFEST_FILE.split("/"))));
});

test("a cancellation during the fresh validation writes nothing in the project and releases its lock", async () => {
  const ws = workspace();
  const run = review(ws);
  const before = snapshot(ws.dir);
  const stop = new AbortController();
  let given = null;
  const environment = async (input) => {
    stop.abort("SIGINT");
    return fakeEnvironment(input);
  };
  const runTest = async (_environment, _fixture, file, opts) => {
    given = opts;
    return runOf("passed", file, "first");
  };
  const result = await incorporateProposal(options(ws, run.ref("P1"), { signal: stop.signal, validation: { environment, runTest } }));
  assert.equal(result.ok, false);
  assert.equal(result.code, "VALIDATION_NOT_EXECUTED");
  assert.equal(result.validation.attempt.skipped.code, "VALIDATION_CANCELLED");
  assert.equal(given, null, "the test never started");
  assert.deepEqual(snapshot(ws.dir), before);
  assert.equal(fs.existsSync(path.join(ws.dir, ...ADOPTION_LOCK.split("/"))), false);
});
