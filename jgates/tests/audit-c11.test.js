import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import * as sequence from "../dist/core/sequence/index.js";
import { ClientGone } from "../dist/core/engine/facts.js";
import { EventLog } from "../dist/core/events/index.js";
import { newSequenceId } from "../dist/core/gates/index.js";
import { touchWorkspace, workspaceDir } from "../dist/core/home/index.js";
import { lastPlanFile } from "../dist/core/plan/store.js";
import { executeRun } from "../dist/core/run/index.js";
import { readRunCancelRequest, RUN_CANCEL_FILE } from "../dist/core/run/cancel-request.js";
import { startHeartbeat } from "../dist/core/run/heartbeat.js";
import { setLocale, translator } from "../dist/i18n/index.js";
import { routes as planRoutes } from "../dist/server/routes/plans.js";
import { routes as sequenceRoutes } from "../dist/server/routes/sequence.js";
import { RunManager } from "../dist/server/runs.js";

setLocale("en");
const message = translator("sequence");
const scratch = fileURLToPath(new URL("../../../_work/00-tmp/", import.meta.url));
const createdAt = "2026-01-01T00:00:00.000Z";
const qualityId = "run_20260101T000000Z_00000001";
const semanticId = "sem_20260101T000000Z_00000002";

function workspaceFixture(t) {
  const root = fs.mkdtempSync(path.join(scratch, "jgates-audit-c11-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const projectDir = path.join(root, "project");
  const home = path.join(root, "home");
  fs.mkdirSync(projectDir);
  const env = { ...process.env, JGATES_HOME: home, JGATES_LOCALE: "en" };
  const workspace = touchWorkspace(projectDir, { home });
  return { home, projectDir, workspace, env, version: "test", log() {} };
}

function commitFixture(server) {
  const git = (...args) => {
    const result = childProcess.spawnSync("git", ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], {
      cwd: server.projectDir,
      env: {
        ...server.env,
        GIT_AUTHOR_NAME: "Cancellation Test",
        GIT_AUTHOR_EMAIL: "cancellation@example.invalid",
        GIT_COMMITTER_NAME: "Cancellation Test",
        GIT_COMMITTER_EMAIL: "cancellation@example.invalid",
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout.trim();
  };
  git("init", "-q");
  fs.writeFileSync(path.join(server.projectDir, "a.js"), "export const value = 1;\n");
  fs.writeFileSync(path.join(server.projectDir, "jgates.yml"), "schemaVersion: 1\nextensions:\n  semantic-gate:\n    provider: mock\n    model: scripted-model\n");
  git("add", "--", "a.js", "jgates.yml");
  git("commit", "-qm", "Fixture source");
  return git("rev-parse", "HEAD");
}

function writeSequence(server, { status, runs, quality = null, semantic = null }) {
  const sequenceId = newSequenceId();
  const dir = sequence.sequenceDir(server.home, server.workspace.id, sequenceId);
  const record = { schemaVersion: 1, sequenceId, createdAt, updatedAt: createdAt, selectedGates: ["quality", "semantic"], runs, advancement: { condition: "quality-approved" }, status };
  sequence.writeSequence(dir, record, {
    schemaVersion: 1,
    sequenceId,
    workspace: { id: server.workspace.id, path: server.projectDir },
    selection: { policy: { qualityCoverage: "declared-scope" } },
    request: { semantic: { purpose: "general-review", rigor: null, scope: null }, manualAdvance: status === "awaiting-advancement", reuseQuality: true },
    plans: { quality: null, semantic: null },
    quality,
    assessment: null,
    semantic,
    coverage: null,
    preflight: [],
    timeline: [],
  });
  return { dir, sequenceId, record };
}

function storedRun(server, gate, runId, decision, complete, exitCode) {
  const runDir = path.join(workspaceDir(server.home, server.workspace.id), gate === "quality" ? "runs" : "semantic-runs", runId);
  const result = { schemaVersion: 1, runId, decision, complete, reduced: false, exitCode, findings: [], warnings: [] };
  fs.mkdirSync(runDir, { recursive: true });
  const file = path.join(runDir, "result.json");
  fs.writeFileSync(file, JSON.stringify(result));
  return { file, result, summary: { runId, decision, complete, reduced: false, exitCode, runDir } };
}

function cancelledSequenceFixture(t) {
  const server = workspaceFixture(t);
  const quality = storedRun(server, "quality", qualityId, "passed", true, 0);
  const semantic = storedRun(server, "semantic", semanticId, "incomplete", false, 2);
  const runs = [{ gate: "quality", runId: qualityId }, { gate: "semantic", runId: semanticId }];
  const prior = writeSequence(server, { status: "completed", runs: [{ gate: "quality", runId: qualityId }, { gate: "semantic", runId: "sem_20260101T000000Z_00000003" }] });
  const parent = writeSequence(server, { status: "advanced", runs, quality: quality.summary, semantic: semantic.summary });
  return { server, quality, semantic, prior, parent };
}

function readParent({ server, parent }) {
  return sequence.readSequence(server.home, server.workspace.id, parent.sequenceId);
}

function handler(routes, method, path) {
  return routes.find((route) => route.method === method && route.path === path).handler;
}

const getSequence = handler(sequenceRoutes, "GET", "/api/sequences/:id");
const listSequences = handler(sequenceRoutes, "GET", "/api/sequences");
const cancelSequence = handler(sequenceRoutes, "POST", "/api/sequences/:id/cancel");
const postPlan = handler(planRoutes, "POST", "/api/plans");

function askDuringSemantic(t, fixture) {
  const { server, parent } = fixture;
  const worker = startHeartbeat(parent.dir);
  t.after(() => worker.stop());
  const response = cancelSequence({ params: { id: parent.sequenceId }, server });
  assert.equal(response.status, 202);
  assert.equal(response.json.cancel, "requested");
  assert.equal(readParent(fixture).cancelRequested, true);
  return worker;
}

function assertSettled(fixture, view) {
  const { server, parent, prior, quality, semantic } = fixture;
  assert.equal(view.lifecycle, "settled");
  assert.equal(view.live, false);
  assert.equal(view.record.status, "cancelled");
  assert.deepEqual(view.record.reason, { code: "SEQUENCE_CANCELLED", message: message("sequence_reason_sequence_cancelled") });
  assert.deepEqual(view.record.runs, parent.record.runs);
  assert.equal(view.details.quality.decision, "passed");
  assert.equal(view.details.semantic.decision, "incomplete");
  for (const { file, result } of [quality, semantic]) {
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), result);
  }
  assert.deepEqual(sequence.readSequence(server.home, server.workspace.id, prior.sequenceId).record, prior.record);
}

test("91: settling an interrupted cancellation preserves the two run links and writes the terminal transition once", (t) => {
  const fixture = cancelledSequenceFixture(t);
  const { server, parent } = fixture;
  const worker = askDuringSemantic(t, fixture);
  worker.stop();
  assert.equal(readParent(fixture).lifecycle, "interrupted");
  sequence.settleCancelledSequence(server.home, server.workspace.id, parent.sequenceId, () => new Date("2026-01-01T00:01:00Z"));
  const settled = readParent(fixture);
  assertSettled(fixture, settled);
  assert.notEqual(settled.record.updatedAt, parent.record.updatedAt);
  sequence.settleCancelledSequence(server.home, server.workspace.id, parent.sequenceId, () => new Date("2026-01-01T00:02:00Z"));
  assert.deepEqual(readParent(fixture).record, settled.record);
  assert.deepEqual(readParent(fixture).details.timeline, settled.details.timeline);
});

test("91: the first detail poll after the worker exits settles a single accepted cancellation", async (t) => {
  const fixture = cancelledSequenceFixture(t);
  const { server, parent } = fixture;
  askDuringSemantic(t, fixture).stop();
  assert.equal(readParent(fixture).lifecycle, "interrupted");
  const response = await getSequence({ params: { id: parent.sequenceId }, server });
  assert.equal(response.status, 200);
  assertSettled(fixture, response.json.sequence);
  assertSettled(fixture, readParent(fixture));
});

test("91: the list reconciles cancellation after worker loss and reloading keeps the terminal write", async (t) => {
  const fixture = cancelledSequenceFixture(t);
  const { server, parent } = fixture;
  askDuringSemantic(t, fixture).stop();
  const listing = await listSequences({ query: {}, server });
  assert.equal(listing.status, 200);
  const settled = listing.json.sequences.find(({ sequenceId }) => sequenceId === parent.sequenceId);
  assertSettled(fixture, settled);
  const reload = await getSequence({ params: { id: parent.sequenceId }, server: { ...server } });
  assert.deepEqual(reload.json.sequence.record, settled.record);
  assert.deepEqual(reload.json.sequence.details.timeline, settled.details.timeline);
});

test("91: reloading after the worker wrote cancellation and exited preserves the existing transition", async (t) => {
  const fixture = cancelledSequenceFixture(t);
  const { server, parent } = fixture;
  askDuringSemantic(t, fixture).stop();
  const record = {
    ...parent.record,
    status: "cancelled",
    reason: { code: "SEQUENCE_CANCELLED", message: message("sequence_reason_sequence_cancelled") },
    updatedAt: "2026-01-01T00:01:00.000Z",
  };
  const details = readParent(fixture).details;
  details.timeline.push({ at: record.updatedAt, event: "cancel", status: "cancelled", code: "SEQUENCE_CANCELLED" });
  sequence.writeSequence(parent.dir, record, details);
  const response = await getSequence({ params: { id: parent.sequenceId }, server });
  assertSettled(fixture, response.json.sequence);
  assert.deepEqual(response.json.sequence.record, record);
  assert.deepEqual(response.json.sequence.details.timeline, details.timeline);
});

test("91: an already completed sequence keeps its record even with a cancel request on disk", async (t) => {
  const { server, prior } = cancelledSequenceFixture(t);
  sequence.writeCancelRequest(prior.dir, "cancel requested", new Date());
  const response = await getSequence({ params: { id: prior.sequenceId }, server });
  assert.equal(response.json.sequence.lifecycle, "settled");
  assert.deepEqual(response.json.sequence.record, prior.record);
  assert.deepEqual(sequence.readSequence(server.home, server.workspace.id, prior.sequenceId).record, prior.record);
});

test("91: a waiting sequence with a persisted request settles without starting Semantic", async (t) => {
  const server = workspaceFixture(t);
  const runs = [{ gate: "quality", runId: qualityId }];
  const parent = writeSequence(server, { status: "awaiting-advancement", runs });
  sequence.writeCancelRequest(parent.dir, "cancel requested", new Date());
  const response = await getSequence({ params: { id: parent.sequenceId }, server });
  assert.equal(response.json.sequence.lifecycle, "settled");
  assert.equal(response.json.sequence.record.status, "cancelled");
  assert.equal(response.json.sequence.record.reason.code, "SEQUENCE_CANCELLED");
  assert.deepEqual(response.json.sequence.record.runs, runs);
});

test("91: a live Semantic worker gets a request and retains the running sequence", async (t) => {
  const fixture = cancelledSequenceFixture(t);
  const { server, parent } = fixture;
  askDuringSemantic(t, fixture);
  const response = await getSequence({ params: { id: parent.sequenceId }, server });
  assert.equal(response.json.sequence.lifecycle, "running");
  assert.equal(response.json.sequence.cancelRequested, true);
  assert.deepEqual(response.json.sequence.record, parent.record);
});

test("91: an abort while the incomplete Semantic result is returned cancels the sequence only", async (t) => {
  const server = workspaceFixture(t);
  commitFixture(server);
  const quality = await executeRun({
    workspacePath: server.projectDir,
    home: server.home,
    env: server.env,
    version: server.version,
    adapter: "lint",
    options: {},
    cache: false,
    waivers: [],
    runFiles: { "plan.json": JSON.stringify({ scope: { requested: "full", effective: "full", paths: [], base: null, head: null, note: null }, groups: { willRun: [], notApplicableOrDisabled: [] } }) },
    execute: async () => ({
      stages: [{ id: "lint", state: "completed", blockingViolations: 0 }],
      requirements: [{ id: "lint", required: true }],
      disabled: [], findings: [], logs: [], outputs: [],
    }),
  });
  assert.equal(quality.decision, "passed");
  const runs = [{ gate: "quality", runId: quality.runId }];
  const parent = writeSequence(server, { status: "awaiting-advancement", runs });
  const caller = new AbortController();
  let childRunId;
  const outcome = await sequence.advanceSequence({
    sequenceId: parent.sequenceId,
    workspacePath: server.projectDir,
    home: server.home,
    env: server.env,
    version: server.version,
    signal: caller.signal,
    semantic: {
      review: async ({ plan }) => ({
        requested: true,
        state: "unavailable",
        separateFromDecision: true,
        provider: plan.settings.provider,
        model: plan.settings.model,
        scope: plan.settings.scope,
        limits: plan.settings.limits,
        cost: { reported: false, perCall: null, total: null },
        calls: 0,
        reason: "Scripted incomplete review",
      }),
      onEvent(event) {
        // The result is already written when run-finished is emitted, but the parent has yet to receive it.
        if (event.type === "run-finished") {
          childRunId = event.runId;
          caller.abort("cancel requested");
        }
      },
    },
  });
  assert.ok(caller.signal.aborted, outcome.record.reason?.message);
  assert.equal(outcome.semantic.decision, "incomplete");
  assert.equal(outcome.semantic.runId, childRunId);
  assert.equal(outcome.quality.decision, "passed");
  assert.equal(outcome.exitCode, 130);
  assert.equal(outcome.record.status, "cancelled");
  assert.deepEqual(outcome.record.reason, { code: "SEMANTIC_CANCELLED", message: message("sequence_reason_semantic_cancelled", { runId: childRunId }) });
  assert.deepEqual(outcome.record.runs, [...runs, { gate: "semantic", runId: childRunId }]);
});

function runJobFixture(t, platform) {
  const server = workspaceFixture(t);
  const runDir = path.join(workspaceDir(server.home, server.workspace.id), "runs", qualityId);
  fs.mkdirSync(runDir, { recursive: true });
  const requestFile = path.join(runDir, RUN_CANCEL_FILE);
  const signals = [];
  const recordSignal = (signal) => signals.push({ signal, requestWritten: fs.existsSync(requestFile) });
  const child = Object.assign(new EventEmitter(), {
    pid: 15432,
    exitCode: null,
    signalCode: null,
    kill: recordSignal,
  });
  const platformProperty = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...platformProperty, value: platform });
  const spawn = t.mock.method(childProcess, "spawn", () => child);
  const spawnSync = t.mock.method(childProcess, "spawnSync", (command, args) => {
    if (/taskkill/i.test(command) && args.includes(String(child.pid))) recordSignal("SIGKILL");
    return { status: 0, stdout: "", stderr: "" };
  });
  syncBuiltinESMExports();
  t.after(() => {
    Object.defineProperty(process, "platform", platformProperty);
    spawn.mock.restore();
    spawnSync.mock.restore();
    syncBuiltinESMExports();
  });
  t.mock.method(process, "kill", (pid, signal) => {
    if (signal === 0) {
      if (pid === child.pid && child.exitCode === null) return true;
      throw Object.assign(new Error("Process exited"), { code: "ESRCH" });
    }
    if (Math.abs(pid) === child.pid) recordSignal(signal);
    return true;
  });
  const timers = [];
  t.mock.method(globalThis, "setTimeout", (callback, delay) => {
    timers.push({ callback, delay });
    return { unref() {} };
  });
  const manager = new RunManager({ ...server, plansDir: path.join(server.home, "job-plans"), workspaceId: server.workspace.id });
  const job = manager.start({ planHash: `sha256:${"a".repeat(64)}`, workspace: server.workspace });
  const events = new EventLog({ runId: qualityId, files: [job.eventsFile] });
  events.emit("run-started", {});
  events.close();
  const heartbeat = startHeartbeat(runDir, { pid: child.pid });
  t.after(() => heartbeat.stop());
  assert.equal(job.runId, null, "the running job's ID is available only from its first JSONL event");
  return { manager, job, child, runDir, signals, timers };
}

test("B-38: on Windows a run receives the cancel file before any force and has the full grace period", (t) => {
  const { manager, job, runDir, signals, timers } = runJobFixture(t, "win32");
  assert.equal(manager.cancel(job), true);
  assert.equal(job.events.at(-1).type, "cancel-requested");
  assert.deepEqual(signals, []);
  assert.ok(readRunCancelRequest(runDir)?.reason);
  assert.deepEqual(timers.map(({ delay }) => delay), [15_000]);
  timers[0].callback();
  assert.deepEqual(signals, [{ signal: "SIGKILL", requestWritten: true }]);
});

test("B-38: on Windows a run that exits during the grace period is never forced", (t) => {
  const { manager, job, child, signals, timers } = runJobFixture(t, "win32");
  assert.equal(manager.cancel(job), true);
  child.exitCode = 130;
  child.emit("close", child.exitCode);
  timers[0].callback();
  assert.deepEqual(signals, []);
  assert.equal(job.state, "cancelled");
  assert.equal(job.exitCode, 130);
});

test("B-38: POSIX retains immediate SIGTERM and deferred SIGKILL", (t) => {
  const { manager, job, signals, timers } = runJobFixture(t, "darwin");
  assert.equal(manager.cancel(job), true);
  assert.deepEqual(signals.map(({ signal }) => signal), ["SIGTERM"]);
  assert.equal(timers.length, 1);
  timers[0].callback();
  assert.equal(signals[0].signal, "SIGTERM");
  assert.ok(signals.length > 1);
  assert.ok(signals.slice(1).every(({ signal }) => signal === "SIGKILL"));
});

test("B-38: an abandoned explicit-head plan raises ClientGone without saving the last plan", async (t) => {
  const server = workspaceFixture(t);
  const head = commitFixture(server);
  server.plans = new Map();
  // A baseline that reaches the plan cache must stop before itemsOf can probe the environment.
  const cacheWrite = t.mock.method(server.plans, "set", () => assert.fail("The abandoned plan reached the plan cache"));
  const realSpawnSync = childProcess.spawnSync;
  const subprocess = t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    if (/^git(?:\.exe)?$/i.test(path.basename(command))) return realSpawnSync(command, args, options);
    return { status: 1, stdout: "", stderr: "External tool unavailable in fixture" };
  });
  syncBuiltinESMExports();
  t.after(() => {
    subprocess.mock.restore();
    syncBuiltinESMExports();
  });
  const file = lastPlanFile(server.home, server.workspace.id);
  assert.equal(fs.existsSync(file), false);
  const signal = AbortSignal.abort();
  const [settled] = await Promise.allSettled([postPlan({ body: { head, scope: "full" }, server, signal })]);
  assert.equal(fs.existsSync(file), false);
  assert.equal(cacheWrite.mock.callCount(), 0);
  assert.equal(settled.status, "rejected");
  assert.ok(settled.reason instanceof ClientGone, String(settled.reason));
});
