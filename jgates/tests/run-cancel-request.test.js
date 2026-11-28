import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RUN_CANCEL_FILE, executeRun, readRunCancelRequest, runCancellation, writeRunCancelRequest } from "../dist/core/run/index.js";
import { readEvents } from "../dist/core/events/index.js";

// A Quality run is cancelled from another process by a request file left in its folder (cancel-request.json): the run
// looks for it while it executes and stops as on Ctrl+C, so cancelling a run started elsewhere never depends on a
// signal the process could not handle (Windows). These cases run a real run in this process; the request is written
// the way the local server writes it.

const dirs = [];
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
const tmp = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const skeleton = (id) => ({ stages: [{ id: `${id}#check`, state: "pending" }], requirements: [{ id: `${id}#check`, required: true }], disabled: [], findings: [], logs: [], outputs: [] });
const completed = (id) => ({ ...skeleton(id), stages: [{ id: `${id}#check`, state: "completed", blockingViolations: 0 }] });

test("a run that finds a cancel request in its folder stops as on Ctrl+C: what finished is kept, the rest is cancelled", async () => {
  const ws = tmp("jgates-cancel-ws-");
  const home = tmp("jgates-cancel-home-");
  fs.writeFileSync(path.join(ws, "a.txt"), "x\n");
  // The run only waits on timers that do not hold the process (heartbeat, request poll): this one keeps the test alive.
  const keepAlive = setInterval(() => undefined, 50);
  let laterRan = false;
  try {
    const result = await executeRun({
      workspacePath: ws,
      home,
      version: "0.0.0-test",
      adapter: "fake",
      options: {},
      cache: false,
      waivers: [],
      cancelPollMs: 20,
      env: { ...process.env, JGATES_NO_CACHE: "1" },
      steps: (context) => [
        { id: "quick", skeleton: () => skeleton("quick"), run: async () => completed("quick") },
        {
          id: "slow",
          skeleton: () => skeleton("slow"),
          // A step that only ends when the run is cancelled. No signal is given by the caller of this run: the request
          // file (what the local server writes for a run it did not start) is the only thing that can stop it.
          run: () =>
            new Promise((resolve) => {
              context.signal.addEventListener("abort", () => resolve(completed("slow")), { once: true });
              writeRunCancelRequest(context.runDir, { reason: "cancel requested (local server)", target: process.pid });
            }),
        },
        {
          id: "later",
          skeleton: () => skeleton("later"),
          run: async () => {
            laterRan = true;
            return completed("later");
          },
        },
      ],
    });
    assert.equal(result.decision, "cancelled");
    assert.equal(result.exitCode, 130);
    assert.equal(result.stopped.cause, "cancelled");
    assert.equal(result.stopped.stepId, "slow");
    const state = (id) => result.stages.find((s) => s.id === id).state;
    assert.equal(state("quick#check"), "completed", "what finished before the request stays in the result");
    assert.equal(state("slow#check"), "cancelled", "whatever the running step produced does not count");
    assert.equal(state("later#check"), "cancelled");
    assert.equal(laterRan, false, "nothing starts after the request");
    // The result on disk is final (not a checkpoint), the run no longer beats, and the request stays as the mark the
    // screens read ("cancelled", not "its process died").
    const onDisk = JSON.parse(fs.readFileSync(path.join(result.runDir, "result.json"), "utf8"));
    assert.equal(onDisk.decision, "cancelled");
    assert.equal(onDisk.partial, undefined);
    assert.equal(fs.existsSync(path.join(result.runDir, "heartbeat.json")), false);
    assert.ok(fs.existsSync(path.join(result.runDir, RUN_CANCEL_FILE)));
    const events = readEvents(path.join(result.runDir, "events.jsonl")).events;
    const requested = events.find((e) => e.type === "cancel-requested");
    assert.equal(requested.data.reason, "cancel requested (local server)");
    assert.equal(events[events.length - 1].type, "run-finished");
  } finally {
    clearInterval(keepAlive);
  }
});

test("a run nobody asks to stop ends as before, and a request that arrives after its end changes nothing", async () => {
  const ws = tmp("jgates-cancel-ws-");
  const home = tmp("jgates-cancel-home-");
  fs.writeFileSync(path.join(ws, "a.txt"), "x\n");
  const result = await executeRun({
    workspacePath: ws,
    home,
    version: "0.0.0-test",
    adapter: "fake",
    options: {},
    cache: false,
    waivers: [],
    cancelPollMs: 10,
    env: { ...process.env, JGATES_NO_CACHE: "1" },
    steps: () => [{ id: "only", skeleton: () => skeleton("only"), run: async () => completed("only") }],
  });
  assert.equal(result.decision, "passed");
  assert.equal(result.stopped, undefined);
  const events = () => fs.readFileSync(path.join(result.runDir, "events.jsonl"), "utf8");
  const before = events();
  // The run is over: its result stands, and nothing is appended to its events.
  writeRunCancelRequest(result.runDir);
  await sleep(100);
  assert.equal(events(), before);
  assert.equal(JSON.parse(fs.readFileSync(path.join(result.runDir, "result.json"), "utf8")).decision, "passed");
});

test("the cancellation of a run is the caller's signal or the request file, whichever comes first", async () => {
  const dir = tmp("jgates-cancel-dir-");
  assert.equal(readRunCancelRequest(dir), null);

  // The caller's signal (Ctrl+C in the CLI) cancels with its own reason, with or without a watch.
  const caller = new AbortController();
  const bySignal = runCancellation(dir, caller.signal);
  assert.equal(bySignal.signal.aborted, false);
  caller.abort("SIGINT");
  assert.equal(bySignal.signal.aborted, true);
  assert.equal(bySignal.signal.reason, "SIGINT");
  bySignal.stop();

  // Nothing is read before the watch starts; a request already there is found at once when it does.
  const byFile = runCancellation(dir);
  writeRunCancelRequest(dir, { reason: "cancel requested (test)" });
  assert.equal(byFile.signal.aborted, false);
  byFile.watch(10);
  assert.equal(byFile.signal.aborted, true);
  assert.equal(byFile.signal.reason, "cancel requested (test)");
  byFile.stop();
  assert.deepEqual(readRunCancelRequest(dir), { reason: "cancel requested (test)" });

  // A request that cannot be read is still a request: the file is the order, its text only words the reason.
  const broken = tmp("jgates-cancel-dir-");
  const later = runCancellation(broken);
  later.watch(10);
  assert.equal(later.signal.aborted, false);
  fs.writeFileSync(path.join(broken, RUN_CANCEL_FILE), "{ not json");
  const end = Date.now() + 5000;
  while (!later.signal.aborted && Date.now() < end) await sleep(10);
  assert.equal(later.signal.aborted, true);
  assert.equal(later.signal.reason, "cancel requested");
  later.stop();

  // After stop() nothing is watched.
  const stopped = tmp("jgates-cancel-dir-");
  const off = runCancellation(stopped);
  off.watch(10);
  off.stop();
  writeRunCancelRequest(stopped);
  await sleep(100);
  assert.equal(off.signal.aborted, false);
});
