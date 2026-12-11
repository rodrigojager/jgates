import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { routes } from "../dist/server/routes/workspaces.js";
import { trackSequenceChild } from "../dist/server/routes/sequence.js";
import { workspaceDir } from "../dist/core/home/index.js";
import { newSequenceId } from "../dist/core/gates/index.js";
import { semanticRunDir } from "../dist/core/semantic/store.js";
import * as seq from "../dist/core/sequence/index.js";

// The frame's status (GET /api/shell) reports both kinds of work this server runs: the validation (runs.active) and
// the AI review (runs.semantic, the same lookup as GET /api/semantic/active), so the menu never says "no run in progress"
// while one of them runs. With nothing running both are null. The case with a live AI review started on its own is
// covered where a real review is started (semantic-run.test.js); the gates of a sequence are covered here.

const shell = routes.find((r) => r.method === "GET" && r.path === "/api/shell").handler;
const runsOf = async (server) => (await shell({ server, query: { git: "cached" } })).json.runs;
const fixtureServer = (home, dir) => ({ home, projectDir: dir, policyMode: true, version: "0.0.0", workspace: { id: "ws_fixture", name: "fixture", path: dir }, runs: { active: null }, log: () => undefined });
/** A heartbeat of this process, fresh: what a run that executes right now leaves in its folder. */
const beat = (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "heartbeat.json"), JSON.stringify({ schemaVersion: 1, pid: process.pid, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
};

test("the shell answer carries the active AI review next to the active validation, null when idle", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-shell-home-"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-shell-ws-"));
  try {
    const runs = await runsOf(fixtureServer(home, dir));
    assert.equal(runs.active, null);
    assert.ok("semantic" in runs, "the AI review has its own field in the run status");
    assert.equal(runs.semantic, null);
  } finally {
    for (const d of [home, dir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("the gates of a sequence this server drives are reported as active work: its Quality run, then its AI review", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-shell-home-"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-shell-ws-"));
  // Stands in for the CLI child that drives the sequence (the server only keeps it and waits for its exit).
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    const server = fixtureServer(home, dir);
    const id = newSequenceId();
    const qualityRunId = "run_20261126T100000Z_0a0b0c11";
    const semanticRunId = "sem_20261126T100500Z_0a0b0c12";
    const startedAt = "2026-11-26T10:00:01.000Z";
    const sdir = seq.sequenceDir(home, server.workspace.id, id);
    const qualityDir = path.join(workspaceDir(home, server.workspace.id), "runs", qualityRunId);
    const semanticDir = semanticRunDir(home, server.workspace.id, semanticRunId);
    const details = { schemaVersion: 1, sequenceId: id, workspace: { id: server.workspace.id, path: dir }, selection: null, request: null, plans: { quality: null, semantic: null }, quality: null, assessment: null, semantic: null, coverage: null, preflight: [], timeline: [{ at: startedAt, status: "running", event: "quality-started", runId: qualityRunId }] };
    const record = (status, runs) => ({ schemaVersion: 1, sequenceId: id, createdAt: "2026-11-26T10:00:00.000Z", selectedGates: ["quality", "semantic"], runs, advancement: { condition: "quality-approved" }, status });
    trackSequenceChild(server, id, child);

    // The child has not written its record yet: the sequence exists for this server, but no gate runs.
    assert.deepEqual(await runsOf(server).then((r) => [r.active, r.semantic]), [null, null]);

    // Quality runs: the sequence lists the run and the run beats.
    fs.mkdirSync(sdir, { recursive: true });
    seq.writeSequence(sdir, record("running", [{ gate: "quality", runId: qualityRunId }]), details);
    beat(sdir);
    beat(qualityDir);
    let runs = await runsOf(server);
    assert.deepEqual(runs.active, { id: qualityRunId, startedAt }, "the run ID stands where the job ID does, so the frame links to the run");
    assert.equal(runs.semantic, null);

    // Quality ended and the sequence decides whether to advance: nothing runs for a moment.
    fs.rmSync(path.join(qualityDir, "heartbeat.json"));
    runs = await runsOf(server);
    assert.equal(runs.active, null, "a finished (or reused) Quality run is not work in progress");
    assert.equal(runs.semantic, null);

    // The sequence advanced: its AI review runs.
    seq.writeSequence(sdir, record("advanced", [{ gate: "quality", runId: qualityRunId }, { gate: "semantic", runId: semanticRunId }]), details);
    beat(semanticDir);
    fs.writeFileSync(path.join(semanticDir, "result.json"), JSON.stringify({ runId: semanticRunId, partial: true, startedAt: "2026-11-26T10:05:00.000Z", semanticRun: { methods: ["general-review"] } }));
    runs = await runsOf(server);
    assert.equal(runs.active, null);
    assert.deepEqual(runs.semantic, { runId: semanticRunId, method: "general-review", position: 1, total: 1 });

    // A validation job of this server keeps its field; the sequence still fills the other one.
    const job = { id: "job_0123456789abcdef", startedAt: "2026-11-26T10:06:00.000Z" };
    server.runs = { active: { ...job, eventsFile: path.join(dir, "job.events.jsonl") } };
    runs = await runsOf(server);
    assert.deepEqual(runs.active, job);
    assert.equal(runs.semantic.runId, semanticRunId);
    server.runs = { active: null };

    // The child is gone: the sequence is no longer this server's work, whatever its folder says.
    child.kill();
    await exited;
    runs = await runsOf(server);
    assert.deepEqual([runs.active, runs.semantic], [null, null]);
  } finally {
    child.kill();
    for (const d of [home, dir]) fs.rmSync(d, { recursive: true, force: true });
  }
});
