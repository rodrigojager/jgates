import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

// Independent Semantic runs (core/semantic, `jgates semantic ...`, /api/semantic/runs): plan and prerequisites, the
// result and events against their schemas, invalid model output, cancellation of owned processes with partial
// evidence, a run whose process died, an attached Quality report with its freshness and the API driving the same
// service. Every provider is a fake (the scripted mock of the semantic-gate package, a local server that never
// answers, or an in-process review), so no test spends model tokens.

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(here, "..", "dist");
const MAIN = path.join(DIST, "cli", "main.js");
const SCHEMAS = path.resolve(here, "..", "schemas");
const load = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);

const temps = [];
const pids = [];
test.after(() => {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const tmp = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
};

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

async function until(check, ms, what) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

// A provider that takes every request and never answers (the "hang" mode): an OpenAI-compatible address of this
// process. It counts the requests it got and the ones whose connection the caller closed.
const hanging = { requests: 0, closed: 0, sockets: new Set() };
const hangServer = http.createServer((request) => {
  hanging.requests++;
  request.resume();
  request.socket.once("close", () => hanging.closed++);
});
hangServer.on("connection", (socket) => {
  hanging.sockets.add(socket);
  socket.once("close", () => hanging.sockets.delete(socket));
});
await new Promise((resolve) => hangServer.listen(0, "127.0.0.1", resolve));
const HANG_URL = `http://127.0.0.1:${hangServer.address().port}/v1`;
// The name of the key the hanging provider declares; the CLI children and the server routes inherit it.
process.env.JG_SEMRUN_FAKE_KEY = "not-a-real-key";
test.after(() => {
  for (const socket of hanging.sockets) socket.destroy();
  hangServer.close();
});

const DIMENSIONS = ["functional-correctness", "tests", "maintainability", "architecture", "performance-reliability", "security"];
const SUBJECTS = ["app.js", "jgates.yml"];

/** The scripted model of the general review (contexts by stage): it approves, confirms one blocking finding, or answers with no artifact. */
function reviewerScript(mode) {
  const answer = (value) => ({ text: JSON.stringify(value), usage: { inputTokens: 100, outputTokens: 50 } });
  const read = (paths) => ({ toolCalls: paths.map((p) => ({ name: "read_file", arguments: { path: p } })) });
  if (mode === "malformed") return { contexts: { "*": [{ text: "Looks great, ship it!" }] } };
  const plan = { summary: "One module and its configuration.", dimensions: DIMENSIONS.map((id) => ({ id, files: SUBJECTS, hypotheses: [`${id}: nothing suspicious in the fixture`] })) };
  const candidates = mode === "rejected" ? [{ title: "Injection", path: "app.js", line: 1, severity: "blocking", category: "security", rationale: "The value reaches the query unescaped.", hypothesis: "security: nothing suspicious in the fixture" }] : [];
  const hunt = { summary: "Every dimension examined.", dimensions: DIMENSIONS.map((id) => ({ id, state: "examined", reviewed_paths: SUBJECTS, checks: [`checked ${id}`] })), candidates, gaps: [] };
  const challenge = { candidateId: "C1", confirmation: "confirmed", reason: "Nothing escapes the value.", evidence: [{ path: "app.js", line: 1, note: "the value is used as it comes" }] };
  return { contexts: { "evidence-planning": [read(SUBJECTS), answer(plan)], hunting: [read(SUBJECTS), answer(hunt)], challenge: [read(["app.js"]), answer(challenge)] } };
}

/**
 * A workspace (Git, one untracked file) with a fake provider. approved, rejected and malformed use the scripted mock;
 * hang uses the provider that never answers.
 */
function workspace(mode = "approved", { configure = true } = {}) {
  const dir = tmp("jg-semrun-ws-");
  const home = tmp("jg-semrun-home-");
  const aux = tmp("jg-semrun-aux-");
  const script = path.join(aux, "reviewer-script.json");
  fs.writeFileSync(script, JSON.stringify(reviewerScript(mode)));
  if (configure) {
    const provider = mode === "hang" ? ["    provider: openai-compatible", `    baseUrl: ${HANG_URL}`, "    apiKeyEnv: JG_SEMRUN_FAKE_KEY"] : ["    provider: mock"];
    fs.writeFileSync(path.join(dir, "jgates.yml"), ["extensions:", "  semantic-gate:", ...provider, "    model: fake-model", "    timeoutSeconds: 90", ""].join("\n"));
  }
  fs.writeFileSync(path.join(dir, "app.js"), "exports.answer = () => 42;\n");
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: dir }).status, 0);
  const env = { ...process.env, JGATES_HOME: home, NO_COLOR: "1", SEMANTIC_GATE_MOCK_TOOL_SCRIPT: script };
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [MAIN, ...args], { encoding: "utf8", env, input: "", timeout: 120_000 });
    let doc = null;
    try {
      doc = JSON.parse(r.stdout);
    } catch {
      doc = null;
    }
    return { code: r.status, out: r.stdout, err: r.stderr, doc };
  };
  // What the hanging provider saw since this workspace was made (one workspace of that mode at a time).
  const before = { requests: hanging.requests, closed: hanging.closed };
  const providerRequests = () => hanging.requests - before.requests;
  const providerClosed = () => hanging.closed - before.closed;
  return { dir, home, env, cli, providerRequests, providerClosed };
}

function validator(file) {
  return new Ajv2020({ strict: false, allErrors: true }).compile(JSON.parse(fs.readFileSync(path.join(SCHEMAS, file), "utf8")));
}

test("plan: Semantic-only needs a provider and the package, never a Quality run; without a provider no run is created", () => {
  const p = workspace("approved", { configure: false });
  const plan = p.cli("semantic", "plan", "--cwd", p.dir, "--json");
  assert.equal(plan.code, 0, plan.out + plan.err);
  assert.equal(plan.doc.plan.ready, false);
  assert.deepEqual(plan.doc.plan.blockers.map((b) => b.code), ["SEMANTIC_NOT_CONFIGURED"]);
  const quality = plan.doc.plan.prerequisites.find((x) => x.id === "quality-history");
  assert.equal(quality.required, false);
  assert.equal(plan.doc.plan.quality.requirement, "none");
  const run = p.cli("semantic", "run", "--cwd", p.dir, "--json");
  assert.equal(run.code, 3);
  assert.equal(run.doc.code, "SEMANTIC_NOT_CONFIGURED");
  assert.equal(fs.existsSync(path.join(p.home, "workspaces", plan.doc.workspace.id, "semantic-runs")), false);
  const missing = p.cli("semantic", "run", "--cwd", p.dir, "--quality", "latest", "--json");
  assert.equal(missing.code, 3);
});

test("result and events of a Semantic run follow their schemas; a rejected verdict fails with its findings", () => {
  const p = workspace("rejected");
  const r = p.cli("semantic", "run", "--cwd", p.dir, "--json");
  assert.ok(r.doc, r.out + r.err);
  assert.equal(r.code, 1);
  assert.equal(r.doc.decision, "failed");
  assert.equal(r.doc.blockingViolations, 1);
  assert.equal(r.doc.findings.length, 1);
  assert.equal(r.doc.findings[0].blocking, true);
  assert.equal(r.doc.findings[0].location.path, "app.js");
  assert.equal(r.doc.semanticRun.enforcement, "advisory");
  const validResult = validator("result/result.schema.json");
  assert.equal(validResult(r.doc), true, JSON.stringify(validResult.errors));
  const validEvent = validator("events/event.schema.json");
  const lines = fs.readFileSync(path.join(r.doc.runDir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  for (const e of lines) assert.equal(validEvent(e), true, `${JSON.stringify(e)} ${JSON.stringify(validEvent.errors)}`);
  assert.deepEqual(lines.filter((e) => e.type === "step-started").map((e) => e.data.step), ["semantic-context", "semantic-review"]);
});

test("invalid model output is an explicit invalid state of a Semantic run (never favorable)", () => {
  const p = workspace("malformed");
  const r = p.cli("semantic", "run", "--cwd", p.dir, "--json");
  assert.equal(r.code, 3, r.out + r.err);
  assert.equal(r.doc.decision, "invalid");
  assert.equal(r.doc.complete, false);
  const review = r.doc.stages.find((s) => s.id === "semantic-review");
  assert.equal(review.state, "error");
  assert.equal(review.interpreted, false);
  assert.equal(r.doc.semanticRun.outcome.conclusion.reasonCode, "malformed-output");
});

test("cancel stops only the run's own processes, keeps the partial evidence and settles the run as cancelled", async () => {
  const p = workspace("hang");
  const { newGateRunId } = await load("core/gates/index.js");
  const runId = newGateRunId("semantic");
  // A process the run does not own: it must survive the cancellation. It lives until the test ends (test.after
  // stops it), so a slow machine cannot mistake its own natural exit for a stop.
  const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  pids.push(unrelated.pid);
  let unrelatedExit = null;
  unrelated.on("exit", (code, signal) => (unrelatedExit = { code, signal }));
  const child = spawn(process.execPath, [MAIN, "semantic", "run", "--cwd", p.dir, "--run-id", runId, "--json"], { env: p.env, stdio: ["ignore", "pipe", "pipe"] });
  pids.push(child.pid);
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  await until(() => p.providerRequests() > 0, 60_000, "the provider to be called");
  const status = p.cli("semantic", "status", runId, "--cwd", p.dir, "--json");
  assert.equal(status.doc.run.lifecycle, "running");
  assert.equal(status.doc.run.live, true);
  const cancel = p.cli("semantic", "cancel", runId, "--cwd", p.dir, "--json");
  assert.equal(cancel.code, 0, cancel.out + cancel.err);
  assert.equal(cancel.doc.cancel, "requested");
  const code = await exited;
  assert.equal(code, 130);
  const doc = JSON.parse(out);
  assert.equal(doc.decision, "cancelled");
  assert.equal(doc.stopped.cause, "cancelled");
  assert.deepEqual(doc.stages.map((s) => `${s.id}:${s.state}`), ["semantic-context:completed", "semantic-review:cancelled"]);
  // Partial evidence stays: the review outcome with the context it had prepared, and the events up to the end.
  const review = JSON.parse(fs.readFileSync(path.join(doc.runDir, "outputs", "review.json"), "utf8"));
  assert.ok(review.context && review.context.files >= 1);
  const events = fs.readFileSync(path.join(doc.runDir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.type === "cancel-requested"));
  assert.equal(events.at(-1).type, "run-finished");
  await until(() => p.providerClosed() >= p.providerRequests(), 15_000, "the pending provider request to be closed");
  assert.equal(unrelatedExit, null, `an unrelated process is never stopped (it exited: ${JSON.stringify(unrelatedExit)})`);
  assert.equal(alive(unrelated.pid), true, "an unrelated process is never stopped");
  const history = p.cli("semantic", "history", "--cwd", p.dir, "--json");
  assert.equal(history.doc.runs[0].runId, runId);
  assert.equal(history.doc.runs[0].lifecycle, "settled");
  assert.equal(history.doc.runs[0].decision, "cancelled");
  const again = p.cli("semantic", "cancel", runId, "--cwd", p.dir, "--json");
  assert.equal(again.doc.code, "RUN_NOT_ACTIVE");
});

test("a run whose process died is interrupted, and a cancel settles it as cancelled with what it had", async () => {
  const p = workspace("hang");
  const { newGateRunId } = await load("core/gates/index.js");
  const runId = newGateRunId("semantic");
  const child = spawn(process.execPath, [MAIN, "semantic", "run", "--cwd", p.dir, "--run-id", runId, "--json"], { env: p.env, stdio: "ignore" });
  pids.push(child.pid);
  const exited = new Promise((resolve) => child.on("exit", resolve));
  await until(() => p.providerRequests() > 0, 60_000, "the provider to be called");
  child.kill("SIGKILL");
  await exited;
  // The heartbeat file stays behind with a dead pid: the run is not running any more.
  const status = p.cli("semantic", "status", runId, "--cwd", p.dir, "--json");
  assert.equal(status.doc.run.lifecycle, "interrupted");
  assert.equal(status.doc.run.live, false);
  assert.equal(status.doc.run.result.partial, true);
  const cancel = p.cli("semantic", "cancel", runId, "--cwd", p.dir, "--json");
  assert.equal(cancel.doc.cancel, "settled", cancel.out + cancel.err);
  const settled = p.cli("semantic", "status", runId, "--cwd", p.dir, "--json");
  assert.equal(settled.doc.run.lifecycle, "settled");
  assert.equal(settled.doc.run.result.decision, "cancelled");
  assert.equal(settled.doc.run.result.exitCode, 130);
  assert.equal(settled.doc.run.identity.outcome.decision, "cancelled");
  const validResult = validator("result/result.schema.json");
  assert.equal(validResult(settled.doc.run.result), true, JSON.stringify(validResult.errors));
  const events = fs.readFileSync(path.join(settled.doc.run.dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(events.map((e) => e.sequence), events.map((_, i) => i + 1));
  assert.equal(events.at(-1).type, "run-finished");
});

test("an attached Quality report is current only for the same source; stale or legacy evidence is never a current approval", async () => {
  const p = workspace("approved");
  const semantic = await load("core/semantic/index.js");
  const gates = await load("core/gates/index.js");
  const home = await load("core/home/index.js");
  const ws = home.touchWorkspace(p.dir, { home: p.home });
  // A finished, passed Quality run of this exact source, with its run identity next to its result.
  const writeQuality = (runId, withIdentity) => {
    const dir = path.join(p.home, "workspaces", ws.id, "runs", runId);
    fs.mkdirSync(dir, { recursive: true });
    const result = { schemaVersion: 1, runId, gate: "quality", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), decision: "passed", complete: true, reduced: false, exitCode: 0, stages: [{ id: "lint", state: "completed" }], disabled: [] };
    fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
    if (withIdentity) {
      const identity = gates.readResultAsGateRun(result, { source: gates.computeSourceIdentity(p.dir) });
      gates.writeGateRecord("run-identity", path.join(dir, "run.json"), identity);
    }
  };
  const review = async () => ({ requested: true, state: "completed", separateFromDecision: true, provider: "fake", model: null, scope: "changed", limits: null, cost: { reported: false, perCall: null, total: null }, calls: 1, context: { files: 1 }, conclusion: { status: "APPROVED", score: 99, threshold: 90, findings: [], hardBlockers: [] } });
  const run = (quality) => semantic.executeSemanticRun({ workspacePath: p.dir, home: p.home, env: p.env, version: "test", quality, review });

  writeQuality("run_20260101T000000Z_0000aaaa", true);
  const current = await run("run_20260101T000000Z_0000aaaa");
  assert.equal(current.decision, "passed");
  assert.equal(current.semanticRun.quality.freshness, "current");
  assert.equal(current.semanticRun.quality.currentApproval, true);
  const binding = gates.loadGateRecord("evidence-binding", path.join(current.runDir, "evidence", "quality-run_20260101T000000Z_0000aaaa.json"));
  assert.equal(binding.freshness.state, "current");
  assert.equal(binding.origin.gate, "quality");

  // The source changes after the Quality run: the same report is now stale and no longer a current approval.
  fs.writeFileSync(path.join(p.dir, "app.js"), "exports.answer = () => 43;\n");
  const stale = await run("run_20260101T000000Z_0000aaaa");
  assert.equal(stale.semanticRun.quality.freshness, "stale");
  assert.equal(stale.semanticRun.quality.code, "DIFFERENT_SOURCE");
  assert.equal(stale.semanticRun.quality.currentApproval, false);
  assert.equal(stale.decision, "passed", "the Semantic decision is its own; the stale report is only disclosed");

  // A Quality run without a run identity (written before V2): freshness unknown, never current.
  writeQuality("run_20260102T000000Z_0000bbbb", false);
  const legacy = await run("latest");
  assert.equal(legacy.semanticRun.quality.runId, "run_20260102T000000Z_0000bbbb");
  assert.equal(legacy.semanticRun.quality.freshness, "unknown");
  assert.equal(legacy.semanticRun.quality.code, "SOURCE_LEGACY");
  assert.equal(legacy.semanticRun.quality.currentApproval, false);
  // Attaching evidence never wrote into the Quality runs.
  assert.deepEqual(fs.readdirSync(path.join(p.home, "workspaces", ws.id, "runs")).sort(), ["run_20260101T000000Z_0000aaaa", "run_20260102T000000Z_0000bbbb"]);
});

test("the API settles a cancelled Semantic run when its own stop is delayed past the grace period", async () => {
  const p = workspace("hang");
  const { semanticRunRoutes } = await load("server/routes/semantic-runs.js");
  const { workspaceId } = await load("core/ids/index.js");
  const routes = semanticRunRoutes({ cancelGraceMs: 10 });
  const route = (method, routePath) => routes.find((r) => r.method === method && r.path === routePath);
  const server = { home: p.home, workspace: { id: workspaceId(p.dir), path: p.dir, name: "api" }, log: () => undefined };
  // Delay the child's periodic work (including observing cancellation), not the server's grace timer.
  const preload = path.join(tmp("jg-semrun-slow-"), "slow-timers.mjs");
  fs.writeFileSync(preload, [
    "const interval = globalThis.setInterval;",
    "globalThis.setInterval = (callback, ms, ...args) => interval(callback, Math.max(ms, 60000), ...args);",
  ].join("\n"));
  const previousHome = process.env.JGATES_HOME;
  const previousOptions = process.env.NODE_OPTIONS;
  process.env.JGATES_HOME = p.home;
  process.env.NODE_OPTIONS = `${previousOptions ?? ""} --import=${pathToFileURL(preload).href}`;
  try {
    const started = await route("POST", "/api/semantic/runs").handler({ body: {}, server });
    assert.equal(started.status, 202);
    const runId = started.json.run.runId;
    await until(() => p.providerRequests() > 0, 60_000, "the delayed provider to be called");
    const cancel = await route("POST", "/api/semantic/runs/:id/cancel").handler({ params: { id: runId }, server });
    assert.equal(cancel.status, 202);
    const one = await until(() => {
      const response = route("GET", "/api/semantic/runs/:id").handler({ params: { id: runId }, server });
      return response.json.run.lifecycle === "settled" ? response.json.run : null;
    }, 10_000, "the forcibly cancelled run to settle");
    assert.equal(one.result.decision, "cancelled");
    assert.equal(one.result.exitCode, 130);
    assert.equal(one.identity.outcome.decision, "cancelled");
    assert.equal(one.result.partial, undefined);
    const validResult = validator("result/result.schema.json");
    assert.equal(validResult(one.result), true, JSON.stringify(validResult.errors));
    const events = await route("GET", "/api/semantic/runs/:id/events").handler({ params: { id: runId }, query: { cursor: "0" }, server });
    assert.equal(events.json.live, false);
    assert.equal(events.json.done, true);
    assert.equal(events.json.events.at(-1).type, "run-finished");
    assert.deepEqual(events.json.events.map((e) => e.sequence), events.json.events.map((_, i) => i + 1));
    await assert.rejects(async () => route("POST", "/api/semantic/runs/:id/cancel").handler({ params: { id: runId }, server }), (e) => e.code === "RUN_NOT_ACTIVE");
  } finally {
    if (previousHome === undefined) delete process.env.JGATES_HOME;
    else process.env.JGATES_HOME = previousHome;
    if (previousOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previousOptions;
  }
});

test("the API stops the child of a queue when a later review of it is cancelled, and leaves a queue that went on alone", async () => {
  const p = workspace("approved");
  const semantic = await load("core/semantic/index.js");
  const { semanticRunRoutes, trackSemanticChild } = await load("server/routes/semantic-runs.js");
  const { workspaceId } = await load("core/ids/index.js");
  const wsId = workspaceId(p.dir);
  const cancel = semanticRunRoutes({ cancelGraceMs: 50 }).find((r) => r.method === "POST" && r.path === "/api/semantic/runs/:id/cancel");
  const queue = (ids, beatAt) => {
    semantic.writeSelection(p.home, wsId, { schemaVersion: 1, selectionId: ids[0], createdAt: "2026-01-01T00:00:00.000Z", methods: ids.map((runId, i) => ({ method: ["general-review", "security-audit"][i], runId })) });
    // Stands in for the process that runs the queue: it never looks at a cancel request.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: process.platform !== "win32" });
    pids.push(child.pid);
    const dir = path.join(semantic.semanticRunsDir(p.home, wsId), ids[1]);
    fs.mkdirSync(dir, { recursive: true });
    const result = { schemaVersion: 1, runId: ids[1], partial: true, startedAt: new Date().toISOString(), stages: [], findings: [] };
    fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
    fs.writeFileSync(path.join(dir, "heartbeat.json"), JSON.stringify({ schemaVersion: 1, pid: child.pid, updatedAt: beatAt.toISOString() }));
    const server = { home: p.home, workspace: { id: wsId, path: p.dir, name: "api" }, log: () => undefined };
    trackSemanticChild(server, ids[0], child, ["general-review", "security-audit"]);
    return { child, dir, result, server };
  };

  // One that beats and ignores the request, and one that does not even beat any more.
  for (const [day, beatAt, answer] of [["01", new Date(), "requested"], ["03", new Date(0), "settled"]]) {
    const stuck = queue([`sem_202602${day}T000000Z_aaaaaaaa`, `sem_202602${day}T000001Z_bbbbbbbb`], beatAt);
    const asked = cancel.handler({ params: { id: `sem_202602${day}T000001Z_bbbbbbbb` }, server: stuck.server });
    assert.deepEqual([asked.status, asked.json.cancel], [202, answer]);
    await until(() => stuck.child.exitCode !== null || stuck.child.signalCode !== null, 30_000, "the stuck child to be stopped");
  }

  const wentOn = queue(["sem_20260202T000000Z_aaaaaaaa", "sem_20260202T000001Z_bbbbbbbb"], new Date());
  assert.equal(cancel.handler({ params: { id: "sem_20260202T000001Z_bbbbbbbb" }, server: wentOn.server }).status, 202);
  // The review ended by itself before the grace period did: the process is on its next review now.
  fs.writeFileSync(path.join(wentOn.dir, "result.json"), JSON.stringify({ ...wentOn.result, partial: false, decision: "passed", complete: true, finishedAt: new Date().toISOString() }));
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(alive(wentOn.child.pid), true);
  wentOn.child.kill("SIGKILL");
});

test("a selection of several methods is one queue: every entry has the state of its own run, found by any run of it", async () => {
  const p = workspace("approved");
  const semantic = await load("core/semantic/index.js");
  const { routes } = await load("server/routes/semantic-runs.js");
  const { workspaceId } = await load("core/ids/index.js");
  const wsId = workspaceId(p.dir);
  const ids = ["sem_20260101T000000Z_aaaaaaaa", "sem_20260101T000001Z_bbbbbbbb", "sem_20260101T000002Z_cccccccc"];
  const selection = { schemaVersion: 1, selectionId: ids[0], createdAt: "2026-01-01T00:00:00.000Z", methods: ["general-review", "security-audit", "variant-analysis"].map((method, i) => ({ method, runId: ids[i] })) };
  semantic.writeSelection(p.home, wsId, selection);
  // The process that runs the queue works on the record written for it (the server writes it before it answers a
  // start); other methods, or no record, give a new queue whose runs sort in the order they run.
  const methods = selection.methods.map((m) => m.method);
  assert.deepEqual(semantic.openSelection(p.home, wsId, methods, ids[0]).methods, selection.methods);
  const other = semantic.openSelection(p.home, wsId, [...methods].reverse(), ids[0]);
  assert.equal(other.selectionId, ids[0]);
  assert.notEqual(other.methods[1].runId, ids[1]);
  const fresh = semantic.newSelection(methods);
  assert.equal(new Set(fresh.methods.map((m) => m.runId)).size, 3);
  assert.deepEqual(fresh.methods.map((m) => m.runId), fresh.methods.map((m) => m.runId).sort());
  assert.equal(fresh.selectionId, fresh.methods[0].runId);
  // Found by its own ID and by the ID of any run in it; a run on its own belongs to none.
  assert.equal(semantic.findSelection(p.home, wsId, ids[0]).selectionId, ids[0]);
  assert.equal(semantic.findSelection(p.home, wsId, ids[2]).selectionId, ids[0]);
  assert.equal(semantic.findSelection(p.home, wsId, "sem_20260101T000009Z_dddddddd"), null);
  // No run exists yet. While the queue is being worked on they wait; once it is not, they never ran.
  const waiting = semantic.selectionView(p.home, wsId, selection, true);
  assert.deepEqual([waiting.total, waiting.done, waiting.current, waiting.live], [3, 0, null, true]);
  assert.deepEqual(waiting.entries.map((e) => e.state), ["waiting", "waiting", "waiting"]);
  const abandoned = semantic.selectionView(p.home, wsId, selection, false);
  assert.deepEqual([abandoned.live, ...abandoned.entries.map((e) => e.state)], [false, "not-run", "not-run", "not-run"]);
  semantic.writeSelection(p.home, wsId, { ...selection, finishedAt: "2026-01-01T00:10:00.000Z", stopped: "cancelled" });
  const ended = semantic.selectionView(p.home, wsId, semantic.findSelection(p.home, wsId, ids[1]), true);
  assert.deepEqual([ended.live, ended.stopped, ...ended.entries.map((e) => e.state)], [false, "cancelled", "not-run", "not-run", "not-run"]);
  // The route answers by any run of the queue, and 404 for a run on its own.
  const route = routes.find((r) => r.method === "GET" && r.path === "/api/semantic/selections/:id");
  const server = { home: p.home, workspace: { id: wsId, path: p.dir, name: "api" }, log: () => undefined };
  assert.equal(route.handler({ params: { id: ids[2] }, server }).json.selection.selectionId, ids[0]);
  assert.throws(() => route.handler({ params: { id: "sem_20260101T000009Z_dddddddd" }, server }), (e) => e.code === "SELECTION_NOT_FOUND" && e.status === 404);
  // A queue that ended is never taken up again.
  assert.notEqual(semantic.openSelection(p.home, wsId, methods, ids[0]).methods[1].runId, ids[1]);
});

test("the final report puts the records of one problem together and keeps every place and method", async () => {
  const semantic = await load("core/semantic/index.js");
  const record = (method, runId, severity, confirmation, category, message, file, line) => ({ method, runId, severity, confirmation, category, message, path: file, line });
  const findings = semantic.consolidateFindings([
    record("asvs-review", "sem_a", "suggestion", "needs-validation", "V2.2.2", "No trusted-layer validation for inputs: the CLI passes them on", "hello/cli.py", 27),
    record("confirm-by-reproduction", "sem_b", "suggestion", "confirmed", "V2.2.2", "No trusted-layer  validation for INPUTS: shown by a test, password=hunter2abc", "hello/domain/greeting.py", 8),
    record("supply-chain-assessment", "sem_c", "important", "confirmed", "supply-chain", "Dependency has no pinned hash: PyYAML is not verified", "requirements.txt", 2),
    // The same title under another category is another problem.
    record("general-review", "sem_d", "suggestion", "needs-validation", "general", "No trusted-layer validation for inputs: elsewhere", "hello/app.py", null),
  ]);
  assert.deepEqual(findings.map((f) => [f.severity, f.confirmation, f.records]), [["important", "confirmed", 1], ["suggestion", "confirmed", 2], ["suggestion", "needs-validation", 1]]);
  const merged = findings[1];
  assert.equal(merged.title, "No trusted-layer  validation for INPUTS");
  assert.deepEqual(merged.locations, [{ path: "hello/cli.py", line: 27 }, { path: "hello/domain/greeting.py", line: 8 }]);
  assert.deepEqual(merged.sources.map((x) => x.method), ["asvs-review", "confirm-by-reproduction"]);
  // What leaves the screen carries nothing that looks like a secret; what the screen shows is the record as written.
  assert.match(merged.detail, /hunter2abc/);
  assert.doesNotMatch(merged.safe.detail, /hunter2abc/);
  assert.deepEqual(semantic.splitFindingMessage("no colon here"), { title: "no colon here", detail: "" });

  // A queue whose runs never started: every review is counted as not run, with nothing found.
  const p = workspace("approved");
  const { workspaceId } = await load("core/ids/index.js");
  const wsId = workspaceId(p.dir);
  const selection = semantic.newSelection(["general-review", "security-audit"]);
  semantic.writeSelection(p.home, wsId, { ...selection, finishedAt: "2026-01-01T00:10:00.000Z", stopped: "cancelled" });
  const report = semantic.selectionFinalReport(p.home, wsId, semantic.findSelection(p.home, wsId, selection.selectionId), false);
  assert.deepEqual([report.kind, report.live, report.counts["not-run"], report.findings.length, report.reviews.map((r) => r.runId)], ["selection", false, 2, 0, [null, null]]);
  assert.equal(semantic.runFinalReport(p.home, wsId, "sem_20200101T000000Z_00000000"), null);
  const { routes } = await load("server/routes/semantic-runs.js");
  const server = { home: p.home, workspace: { id: wsId, path: p.dir, name: "api" }, log: () => undefined };
  const route = (routePath) => routes.find((r) => r.method === "GET" && r.path === routePath);
  assert.equal(route("/api/semantic/selections/:id/final-report").handler({ params: { id: selection.methods[1].runId }, server }).json.report.id, selection.selectionId);
  assert.throws(() => route("/api/semantic/runs/:id/final-report").handler({ params: { id: "sem_20200101T000000Z_00000000" }, server }), (e) => e.code === "RUN_NOT_FOUND" && e.status === 404);

  // The terminal gives the same report, by the ID of any run of the queue, in the same words as the screen.
  const cli = (...args) => spawnSync(process.execPath, [MAIN, "semantic", "report", ...args, "--cwd", p.dir], { encoding: "utf8", env: p.env });
  const asJson = cli(selection.methods[1].runId, "--json");
  assert.equal(asJson.status, 0, asJson.stderr);
  const doc = JSON.parse(asJson.stdout);
  assert.deepEqual([doc.status, doc.gate, doc.report.kind, doc.report.id, doc.report.counts["not-run"]], ["OK", "semantic", "selection", selection.selectionId, 2]);
  const pt = cli(selection.selectionId, "--locale", "pt-BR");
  assert.equal(pt.status, 0, pt.stderr);
  assert.match(pt.stdout, /Relatório final da fila/);
  assert.match(pt.stdout, /2 não rodaram/);
  assert.match(pt.stdout, /Revisão geral \(não rodou\): A fila terminou antes da vez desta revisão\./);
  const en = cli(selection.selectionId, "--locale", "en", "--format", "markdown");
  assert.match(en.stdout, /^# Final report of the queue/);
  assert.match(en.stdout, /\| General review \| did not run \|/);
  const agent = cli(selection.selectionId, "--locale", "en", "--agent-context");
  assert.match(agent.stdout, /never the criteria/);
  assert.ok(agent.stdout.includes("<<<JGATES-DATA") && agent.stdout.includes("JGATES-DATA>>>"));
  assert.match(agent.stdout, /jgates semantic run --method general-review,security-audit/);
  const agentJson = JSON.parse(cli(selection.selectionId, "--agent-context", "--json").stdout);
  assert.deepEqual([agentJson.format, agentJson.agentContext.id, typeof agentJson.agentContext.text], ["agent-context", selection.selectionId, "string"]);
  // Refusals: a format that is not one, the agent text with a document format, and an unknown run.
  for (const [args, code] of [[[selection.selectionId, "--format", "sarif"], "BAD_FORMAT"], [[selection.selectionId, "--agent-context", "--format", "markdown"], "BAD_FORMAT"], [["sem_20200101T000000Z_00000000"], "RUN_NOT_FOUND"], [[], "MISSING_RUN"]]) {
    const refused = cli(...args, "--json");
    assert.notEqual(refused.status, 0, args.join(" "));
    assert.equal(JSON.parse(refused.stdout).error.code, code, args.join(" "));
  }
});

test("the API starts, follows and cancels a Semantic run through the same service", async () => {
  const p = workspace("hang");
  const { routes } = await load("server/routes/semantic-runs.js");
  const { workspaceId } = await load("core/ids/index.js");
  const route = (method, routePath) => routes.find((r) => r.method === method && r.path === routePath);
  const server = { home: p.home, workspace: { id: workspaceId(p.dir), path: p.dir, name: "api" }, log: () => undefined };
  const previous = process.env.JGATES_HOME;
  process.env.JGATES_HOME = p.home;
  try {
    const plan = await route("GET", "/api/semantic/plan").handler({ query: {}, server });
    assert.equal(plan.json.plan.ready, true);
    const started = await route("POST", "/api/semantic/runs").handler({ body: {}, server });
    assert.equal(started.status, 202);
    const runId = started.json.run.runId;
    assert.match(runId, /^sem_/);
    assert.equal((await route("GET", "/api/semantic/active").handler({ server })).json.active.first, runId, "what the server runs is known before anyone asks to start something else");
    // A second start is refused with what is running and where it is in its selection, never only "something runs".
    await assert.rejects(async () => route("POST", "/api/semantic/runs").handler({ body: {}, server }), (e) => {
      assert.equal(e.code, "SEMANTIC_RUN_ACTIVE");
      assert.equal(e.details.first, runId);
      assert.deepEqual([e.details.position, e.details.total], [1, 1]);
      assert.match(e.message, /1 (of|de) 1/);
      return true;
    });
    await until(() => p.providerRequests() > 0, 60_000, "the provider to be called");
    // Once the run has started, it is the run that is going, with its method.
    const active = (await route("GET", "/api/semantic/active").handler({ server })).json.active;
    assert.deepEqual([active.runId, active.position, active.total], [runId, 1, 1]);
    assert.equal(typeof active.method, "string");
    // The frame reports this review too (GET /api/shell), so the menu never says "no run in progress" while it runs.
    // The same server object on purpose: the server knows its own children by it. policyMode only keeps the handler
    // from reading the engine in the background, and is taken back right after.
    const { routes: shellRoutes } = await load("server/routes/workspaces.js");
    Object.assign(server, { projectDir: p.dir, policyMode: true, version: "0.0.0-test", runs: { active: null } });
    const shell = await shellRoutes.find((r) => r.method === "GET" && r.path === "/api/shell").handler({ server, query: { git: "cached" } });
    delete server.policyMode;
    assert.equal(shell.json.runs.semantic.runId, runId);
    assert.equal(shell.json.runs.active, null);
    const followed = await route("GET", "/api/semantic/runs/:id/events").handler({ params: { id: runId }, query: { cursor: "0" }, server });
    assert.equal(followed.json.events[0].type, "run-started");
    assert.equal(followed.json.live, true);
    const cancel = await route("POST", "/api/semantic/runs/:id/cancel").handler({ params: { id: runId }, server });
    assert.equal(cancel.status, 202);
    await until(() => {
      const r = spawnSync(process.execPath, [MAIN, "semantic", "status", runId, "--cwd", p.dir, "--json"], { encoding: "utf8", env: p.env });
      return JSON.parse(r.stdout).run?.lifecycle === "settled";
    }, 60_000, "the run to settle");
    const one = await route("GET", "/api/semantic/runs/:id").handler({ params: { id: runId }, server });
    assert.equal(one.json.run.result.decision, "cancelled");
    // One method is no queue: the start names none and the run belongs to none.
    assert.deepEqual([started.json.selection, one.json.run.selection], [null, null]);
    await assert.rejects(async () => route("POST", "/api/semantic/runs/:id/cancel").handler({ params: { id: runId }, server }), (e) => e.code === "RUN_NOT_ACTIVE");
    await assert.rejects(async () => route("GET", "/api/semantic/runs/:id").handler({ params: { id: "sem_20200101T000000Z_00000000" }, server }), (e) => e.code === "RUN_NOT_FOUND");
    await until(async () => (await route("GET", "/api/semantic/active").handler({ server })).json.active === null, 30_000, "the server to have nothing running");
  } finally {
    if (previous === undefined) delete process.env.JGATES_HOME;
    else process.env.JGATES_HOME = previous;
  }
});
