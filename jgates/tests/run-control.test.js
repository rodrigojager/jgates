import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { RUN_CANCEL_FILE, routes } from "../dist/server/routes/runs.js";
import { workspaceDir } from "../dist/core/home/index.js";
import * as seq from "../dist/core/sequence/index.js";
import { newSequenceId } from "../dist/core/gates/index.js";

// Cancelling a run followed by its stored run ID (History, a sequence card, a run started from the CLI): the progress
// route says who can stop it, and the cancel route stops it through the job of this server, the sequence that drives
// it, or the process its heartbeat names; a run nobody here may stop is refused with the owner, never a bare 404.

const route = (method, p) => routes.find((r) => r.method === method && r.path === p).handler;
const progress = route("GET", "/api/runs/:id/progress");
const cancel = route("POST", "/api/runs/:id/cancel");
const until = async (check, ms, what) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`timed out waiting for ${what}`);
};

function fixture(runId, { pid, partial = true, runs = { active: null, get: () => null, cancel: () => false } } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-run-control-"));
  const server = { home, workspace: { id: "ws_fixture", path: home }, runs, plans: new Map(), log: () => undefined };
  const dir = path.join(workspaceDir(home, server.workspace.id), "runs", runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify({ runId, decision: partial ? "incomplete" : "passed", partial, stages: [], findings: [] }));
  fs.writeFileSync(path.join(dir, "events.jsonl"), "");
  if (pid !== undefined) fs.writeFileSync(path.join(dir, "heartbeat.json"), JSON.stringify({ schemaVersion: 1, pid, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
  return { home, server, dir };
}

const ask = async (server, id) => (await progress({ server, params: { id }, query: { cursor: "0", wait: "0" } })).json;

/** Waits for `work` at most `ms` (the timer never outlives the wait, so it does not hold the test process). */
const within = (work, ms, what) => {
  let timer;
  return Promise.race([work, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(what)), ms)))]).finally(() => clearTimeout(timer));
};

// The process here is not a JGates run: it never reads the request, so this is the fallback. On POSIX SIGTERM ends it
// at once; on Windows nothing does until the server forces it after the grace (15 s), hence the long wait.
test("a live run started elsewhere is cancelled by its run ID through the pid of its heartbeat", async () => {
  const runId = "run_20261126T100000Z_0a0b0c01";
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const { home, server, dir } = fixture(runId, { pid: child.pid });
  try {
    const before = await ask(server, runId);
    assert.equal(before.liveness.alive, true);
    assert.deepEqual(before.control, { cancel: "process", sequenceId: null, pid: child.pid, owner: null }, "Cancel is offered: this server may stop that process");
    const answer = await cancel({ server, params: { id: runId } });
    assert.equal(answer.status, 202);
    assert.equal(answer.json.control.cancel, "process");
    assert.ok(fs.existsSync(path.join(dir, RUN_CANCEL_FILE)), "the request is recorded in the run folder");
    await within(exited, 60_000, "the run process was not stopped");
    const after = await ask(server, runId);
    assert.equal(after.orphan, true);
    assert.equal(after.cancelRequested, true, "a stopped run reads as cancelled, not as a process that died");
    assert.equal(after.control, null, "nothing to cancel once it stopped");
    await assert.rejects(async () => cancel({ server, params: { id: runId } }), (e) => e.status === 409 && e.code === "RUN_NOT_ACTIVE");
  } finally {
    child.kill();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// A real Quality run in another process (the core run a `jgates run` in a terminal executes), cancelled by its run ID.
// It handles SIGTERM as the CLI does; on Windows no signal reaches it, so only the request file can stop it gracefully.
const RUN_SCRIPT = `
import fs from "node:fs";
import path from "node:path";
const [runModule, ws, home] = process.argv.slice(2);
const { executeRun } = await import(runModule);
const skeleton = (id) => ({ stages: [{ id: id + "#check", state: "pending" }], requirements: [{ id: id + "#check", required: true }], disabled: [], findings: [], logs: [], outputs: [] });
const completed = (id) => ({ ...skeleton(id), stages: [{ id: id + "#check", state: "completed", blockingViolations: 0 }] });
const controller = new AbortController();
process.on("SIGTERM", () => controller.abort("SIGTERM"));
// The run's own timers never hold the process; a real run is held by the tools it started.
const keepAlive = setInterval(() => undefined, 1000);
const result = await executeRun({
  workspacePath: ws,
  home,
  version: "0.0.0-test",
  adapter: "fake",
  options: {},
  cache: false,
  waivers: [],
  signal: controller.signal,
  steps: (context) => [
    { id: "quick", skeleton: () => skeleton("quick"), run: async () => completed("quick") },
    { id: "slow", skeleton: () => skeleton("slow"), run: () => new Promise((resolve) => context.signal.addEventListener("abort", () => resolve(completed("slow")), { once: true })) },
    { id: "later", skeleton: () => skeleton("later"), run: async () => (fs.writeFileSync(path.join(home, "later-ran"), ""), completed("later")) },
  ],
});
clearInterval(keepAlive);
process.exitCode = result.exitCode;
`;

test("a real run started elsewhere stops by itself when cancelled by its run ID: final result, cancelled, before any forced stop", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-run-control-"));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-run-control-ws-"));
  fs.writeFileSync(path.join(ws, "a.txt"), "x\n");
  const script = path.join(home, "run.mjs");
  fs.writeFileSync(script, RUN_SCRIPT);
  const runModule = new URL("../dist/core/run/index.js", import.meta.url).href;
  const env = { ...process.env, JGATES_NO_CACHE: "1", JGATES_CONTAINER_RUNTIME: process.env.JGATES_CONTAINER_RUNTIME ?? "jgates-test-no-engine" };
  const child = spawn(process.execPath, [script, runModule, ws, home], { stdio: ["ignore", "ignore", "pipe"], env, windowsHide: true });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  try {
    // The run registers its workspace in `home` and beats in its own folder: that is where the server finds it.
    const workspaces = path.join(home, "workspaces");
    let found = null;
    await until(() => {
      for (const id of fs.existsSync(workspaces) ? fs.readdirSync(workspaces) : []) {
        const runs = path.join(workspaces, id, "runs");
        for (const runId of fs.existsSync(runs) ? fs.readdirSync(runs) : []) {
          if (fs.existsSync(path.join(runs, runId, "heartbeat.json"))) found = { id, runId, dir: path.join(runs, runId) };
        }
      }
      return found !== null || child.exitCode !== null;
    }, 30_000, "the run to start beating");
    assert.ok(found, `the run started: ${stderr}`);
    // The slow step is the one running when the first two step events are out (quick started and finished).
    await until(() => fs.readFileSync(path.join(found.dir, "events.jsonl"), "utf8").includes('"step":"slow"'), 30_000, "the slow step to start");
    const server = { home, workspace: { id: found.id, path: ws }, runs: { active: null, get: () => null, cancel: () => false }, plans: new Map(), log: () => undefined };
    const asked = Date.now();
    const answer = await cancel({ server, params: { id: found.runId } });
    assert.equal(answer.status, 202);
    assert.equal(answer.json.control.cancel, "process");
    assert.equal(answer.json.control.pid, child.pid);
    // Well inside the grace the server gives a run before forcing it (15 s): the run ended by itself.
    const code = await within(exited, 12_000, `the run did not stop by itself: ${stderr}`);
    assert.ok(Date.now() - asked < 12_000);
    assert.equal(code, 130, stderr);
    const result = JSON.parse(fs.readFileSync(path.join(found.dir, "result.json"), "utf8"));
    assert.equal(result.decision, "cancelled");
    assert.equal(result.partial, undefined, "the result is final, not the checkpoint a killed process leaves");
    assert.equal(result.stopped.cause, "cancelled");
    const state = (id) => result.stages.find((s) => s.id === id).state;
    assert.equal(state("quick#check"), "completed", "what finished before the cancel is kept");
    assert.equal(state("slow#check"), "cancelled");
    assert.equal(state("later#check"), "cancelled");
    assert.equal(fs.existsSync(path.join(home, "later-ran")), false, "nothing starts after the cancel");
    assert.equal(fs.existsSync(path.join(found.dir, "heartbeat.json")), false, "the run stopped beating by itself");
    assert.ok(fs.existsSync(path.join(found.dir, RUN_CANCEL_FILE)));
    const events = fs.readFileSync(path.join(found.dir, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(events.some((e) => e.type === "cancel-requested"));
    assert.equal(events[events.length - 1].type, "run-finished");
    await assert.rejects(async () => cancel({ server, params: { id: found.runId } }), (e) => e.status === 409 && e.code === "RUN_NOT_ACTIVE");
  } finally {
    child.kill();
    for (const d of [home, ws]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("a run of a sequence is cancelled through its sequence, and its process is left to stop by itself", async () => {
  const runId = "run_20261126T100000Z_0a0b0c02";
  const { home, server } = fixture(runId, { pid: process.pid });
  try {
    const id = newSequenceId();
    const sdir = seq.sequenceDir(home, server.workspace.id, id);
    fs.mkdirSync(sdir, { recursive: true });
    const record = { schemaVersion: 1, sequenceId: id, createdAt: new Date().toISOString(), selectedGates: ["quality", "semantic"], runs: [{ gate: "quality", runId }], advancement: { condition: "quality-approved" }, status: "running" };
    seq.writeSequence(sdir, record, { schemaVersion: 1, sequenceId: id, workspace: { id: server.workspace.id, path: home }, selection: null, request: null, plans: { quality: null, semantic: null }, quality: null, assessment: null, semantic: null, coverage: null, preflight: [], timeline: [] });
    fs.writeFileSync(path.join(sdir, "heartbeat.json"), JSON.stringify({ schemaVersion: 1, pid: process.pid, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
    const before = await ask(server, runId);
    assert.equal(before.control.cancel, "sequence");
    assert.equal(before.control.sequenceId, id);
    const answer = await cancel({ server, params: { id: runId } });
    assert.equal(answer.status, 202);
    assert.ok(fs.existsSync(path.join(sdir, seq.SEQUENCE_CANCEL_FILE)), "the sequence got the cancel request its driver reads");
    assert.equal(seq.readSequence(home, server.workspace.id, id).cancelRequested, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a live run of a job of this server is cancelled as that job, by its run ID", async () => {
  const runId = "run_20261126T100000Z_0a0b0c03";
  let cancelled = null;
  const job = { id: "job_0123456789abcdef", state: "running", planHash: "sha256:x", startedAt: new Date().toISOString(), finishedAt: null, exitCode: null, runId, decision: null, error: null, result: null, eventsFile: "", events: [] };
  const runs = { active: job, get: (id) => (id === job.id ? job : null), cancel: (j) => ((cancelled = j), true) };
  const { home, server } = fixture(runId, { pid: process.pid, runs });
  try {
    assert.equal((await ask(server, runId)).control.cancel, "job");
    const answer = await cancel({ server, params: { id: runId } });
    assert.equal(answer.status, 202);
    assert.equal(cancelled, job, "the job's own cancel stops it, so its state stays coherent");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a run this server may not stop is refused with who owns it; ended and unknown runs keep their answers", async () => {
  const runId = "run_20261126T100000Z_0a0b0c04";
  // The server's own pid stands for a process it must never signal (the same check refuses another user's process).
  const { home, server } = fixture(runId, { pid: process.pid });
  try {
    const before = await ask(server, runId);
    assert.equal(before.control.cancel, "none", "Cancel is not offered");
    assert.equal(before.control.pid, process.pid);
    await assert.rejects(
      async () => cancel({ server, params: { id: runId } }),
      (e) => e.status === 409 && e.code === "RUN_NOT_STOPPABLE" && e.details.control.cancel === "none" && typeof e.fix === "string",
    );
    await assert.rejects(async () => cancel({ server, params: { id: "run_20261126T100000Z_0a0b0cff" } }), (e) => e.status === 404 && e.code === "RUN_NOT_FOUND");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  const ended = fixture("run_20261126T100000Z_0a0b0c05", { partial: false });
  try {
    await assert.rejects(async () => cancel({ server: ended.server, params: { id: "run_20261126T100000Z_0a0b0c05" } }), (e) => e.status === 409 && e.code === "RUN_NOT_ACTIVE");
  } finally {
    fs.rmSync(ended.home, { recursive: true, force: true });
  }
});
