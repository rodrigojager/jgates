// Runs: start the run of a reviewed plan (by hash, never a command), read it, follow its events and cancel it.
import { localizeResult } from "../../core/results/localize.js";
import fs from "node:fs";
import path from "node:path";
import { readEvents, type RunEvent as StepEvent } from "../../core/events/index.js";
import { workspaceDir } from "../../core/home/index.js";
import { frozenPlan, runMascots } from "../mascots.js";
import type { RunResult } from "../../core/run/types.js";
import { RESULT_FILE, RUN_CANCEL_FILE, lastActivity, readLiveness, writeRunCancelRequest } from "../../core/run/index.js";
import { isAlive, signalTree } from "../../core/runner/tree.js";
import { listSequences, requestSequenceCancel } from "../../core/sequence/index.js";
import { translator } from "../../i18n/index.js";
import { HttpError, refuse } from "../http.js";
import { JOB_ID_PATTERN, RUN_ID_PATTERN, jobView, type RunJob } from "../runs.js";
import type { RouteDefinition, ServerContext } from "../types.js";
import { PLAN_HASH_PATTERN, findPlan } from "./plans.js";

const t = translator("server");
const tc = translator("run-control");
const MAX_WAIT_MS = 25_000;
/** After the cancel request, a run process gets this long to stop its own tools and write its partial result before it is forced. */
const RUN_CANCEL_GRACE_MS = 15_000;
// The file this server writes in the run folder to ask a run it did not start to stop; the run polls it (core/run).
export { RUN_CANCEL_FILE };
/** How long "this run is not part of a sequence" is trusted before the sequences are read again. */
const NO_SEQUENCE_TTL_MS = 5_000;

const idParams = {
  type: "object",
  properties: { id: { type: "string", pattern: `${JOB_ID_PATTERN}|${RUN_ID_PATTERN}` } },
  required: ["id"],
  additionalProperties: false,
};

/** result.json of a finished run of this workspace, found by id under its runs folder (no symlink followed). */
function readStoredRun(server: ServerContext, runId: string): unknown {
  const runsDir = path.join(workspaceDir(server.home, server.workspace.id), "runs");
  const file = path.join(runsDir, runId, RESULT_FILE);
  try {
    const dirStat = fs.lstatSync(path.join(runsDir, runId));
    const fileStat = fs.lstatSync(file);
    if (!dirStat.isDirectory() || !fileStat.isFile()) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  } catch {
    return null;
  }
}

/** Steps of the plan of a job (one per invocation), so the screen can list the pending ones before they start. */
function planSteps(server: ServerContext, planHash: string): Array<{ id: string; label: string }> {
  const plan = server.plans.get(planHash);
  if (!plan) return [];
  return plan.invocations.map((inv) => {
    const item = plan.groups.willRun.find((i) => i.tool === inv.id) ?? plan.groups.willRun.find((i) => i.adapter === inv.adapter);
    return { id: inv.id, label: item?.label ?? inv.id };
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function jobOf(server: ServerContext, id: string) {
  const job = server.runs.get(id);
  if (!job) throw refuse(404, "RUN_NOT_FOUND");
  return job;
}

/** The run ID of a job, read once from the first event its runner wrote (job.runId is only set when it ends). */
const jobRunIds = new WeakMap<RunJob, string>();

/** The running job of this server that executes `runId`, if any: a run followed by its run ID is cancelled as that job. */
function jobOfRun(server: ServerContext, runId: string): RunJob | null {
  const job = server.runs.active;
  if (!job) return null;
  let known = job.runId ?? jobRunIds.get(job) ?? null;
  if (!known) {
    known = readEvents(job.eventsFile, { after: 0 }).events[0]?.runId ?? null;
    if (known) jobRunIds.set(job, known);
  }
  return known === runId ? job : null;
}

const sequenceOfRunCache = new WeakMap<ServerContext, Map<string, { sequenceId: string | null; at: number }>>();

/**
 * The sequence a run belongs to, or null. A sequence lists a run before the run starts writing, so a found answer is
 * kept; "none" is read again after a few seconds (the run screen asks every second while a run is alive).
 */
function sequenceOfRun(server: ServerContext, runId: string): string | null {
  let cache = sequenceOfRunCache.get(server);
  if (!cache) {
    cache = new Map();
    sequenceOfRunCache.set(server, cache);
  }
  const kept = cache.get(runId);
  if (kept && (kept.sequenceId !== null || Date.now() - kept.at < NO_SEQUENCE_TTL_MS)) return kept.sequenceId;
  const sequenceId = listSequences(server.home, server.workspace.id).find((s) => s.record.runs.some((r) => r.runId === runId))?.sequenceId ?? null;
  cache.set(runId, { sequenceId, at: Date.now() });
  return sequenceId;
}

/** Whether this process may signal `pid` (the same user, and never the server itself). Nothing is sent. */
function maySignal(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // EPERM: another user's process; ESRCH: gone.
    return false;
  }
}

/**
 * Who can stop a live run and how: the job of this server that runs it, the sequence that drives it (cancelling the
 * sequence is what stops its gate cleanly), the process its heartbeat names when this server may signal it, or nobody
 * from here (another user's process, or no pid to address).
 */
export type RunControl =
  | { cancel: "job"; job: RunJob }
  | { cancel: "sequence"; sequenceId: string }
  | { cancel: "process"; pid: number }
  | { cancel: "none"; owner: "other-user" | "unknown"; pid: number | null };

function runControl(server: ServerContext, runId: string, pid: number | null): RunControl {
  const job = jobOfRun(server, runId);
  if (job) return { cancel: "job", job };
  const sequenceId = sequenceOfRun(server, runId);
  if (sequenceId) return { cancel: "sequence", sequenceId };
  if (pid === null) return { cancel: "none", owner: "unknown", pid: null };
  return maySignal(pid) ? { cancel: "process", pid } : { cancel: "none", owner: "other-user", pid };
}

/** What the screen needs to offer (or not) Cancel, without the process handle. */
function controlView(control: RunControl): Record<string, unknown> {
  return {
    cancel: control.cancel,
    sequenceId: control.cancel === "sequence" ? control.sequenceId : null,
    pid: control.cancel === "process" || control.cancel === "none" ? control.pid : null,
    owner: control.cancel === "none" ? control.owner : null,
  };
}

/**
 * Stops a run process this server did not start, by the pid its heartbeat records (never by name). The request is
 * written in the run folder first: the run looks for it and cancels itself (it stops its tools and containers and
 * writes its partial result), and the screen can tell a stopped run from one whose process died. On POSIX the run also
 * gets SIGTERM, which it turns into the same cancellation. A run that has not stopped after the grace is forced, with
 * its descendants (and its process group on POSIX), only if the heartbeat still names the same live pid. Windows has
 * no signal a process can handle, so there the request file is the whole graceful path; when it cannot be written,
 * the tree is ended at once.
 */
function stopRunProcess(runDir: string, pid: number): void {
  let asked = false;
  try {
    writeRunCancelRequest(runDir, { reason: "cancel requested (local server)", target: pid });
    asked = true;
  } catch {
    // The stop below does not depend on the request; without it the outcome only reads less precisely.
  }
  if (process.platform === "win32") {
    if (!asked) {
      signalTree(pid, "SIGKILL");
      return;
    }
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
  const hard = setTimeout(() => {
    const now = readLiveness(runDir);
    if (now.pid === pid && isAlive(pid)) signalTree(pid, "SIGKILL", { group: true });
  }, RUN_CANCEL_GRACE_MS);
  hard.unref();
}

function cancelJob(server: ServerContext, job: RunJob) {
  if (!server.runs.cancel(job)) throw refuse(409, "RUN_NOT_ACTIVE", { state: job.state }, { run: jobView(job, false) });
  server.log(`run ${job.id} cancel requested`);
  return { status: 202, json: { schemaVersion: 1, status: "OK", message: t("server_run_cancelling"), run: jobView(job, false) } };
}

export const routes: RouteDefinition[] = [
  {
    method: "POST",
    path: "/api/runs",
    headless: "persistent",
    body: { type: "object", properties: { planHash: { type: "string", pattern: PLAN_HASH_PATTERN } }, required: ["planHash"], additionalProperties: false },
    handler({ body, server }) {
      const { planHash } = body as { planHash: string };
      const plan = findPlan(server, planHash);
      if (!plan) throw refuse(404, "PLAN_NOT_FOUND");
      if (plan.blocked || !plan.approvable) {
        const blockers = plan.blocked ? [plan.blocked, ...plan.blockers] : plan.blockers;
        throw refuse(422, "PLAN_NOT_APPROVABLE", { detail: blockers.map((b) => b.message).join(" ") }, { blockers });
      }
      const active = server.runs.active;
      if (active) throw refuse(409, "RUN_ACTIVE", {}, { run: jobView(active, false) });
      const job = server.runs.start(plan);
      return { status: 202, json: { schemaVersion: 1, status: "OK", run: jobView(job) } };
    },
  },
  {
    method: "GET",
    path: "/api/runs/:id",
    params: idParams,
    handler({ params, server }) {
      const id = params.id as string;
      if (id.startsWith("job_")) return { status: 200, json: { schemaVersion: 1, status: "OK", run: jobView(jobOf(server, id)) } };
      const result = readStoredRun(server, id);
      if (!result) throw refuse(404, "RUN_NOT_FOUND");
      return { status: 200, json: { schemaVersion: 1, status: "OK", result: localizeResult(result as { stages?: unknown }) } };
    },
  },
  {
    method: "GET",
    path: "/api/runs/:id/events",
    headless: "persistent",
    params: idParams,
    query: {
      type: "object",
      properties: { cursor: { type: "string", pattern: "^[0-9]{1,9}$" }, wait: { type: "string", pattern: "^[0-9]{1,6}$" } },
      additionalProperties: false,
    },
    timeoutMs: MAX_WAIT_MS + 5_000,
    async handler({ params, query, server }) {
      const job = jobOf(server, params.id as string);
      const cursor = Number(query.cursor ?? "0");
      const wait = Math.min(Number(query.wait ?? "0"), MAX_WAIT_MS);
      await server.runs.wait(job, cursor, wait);
      const events = job.events.slice(cursor, cursor + 500);
      return {
        status: 200,
        json: { schemaVersion: 1, status: "OK", run: jobView(job, false), events, cursor: cursor + events.length, done: job.state !== "running" && cursor + events.length >= job.events.length },
      };
    },
  },
  {
    // Steps and stages of a run as the runner emitted them (events.jsonl), read by cursor (the sequence of the last event
    // the caller has). A reload asks again from 0 or from its own cursor and gets each event once, in order. `id` is a
    // job of this server or a stored run; for a stored run whose result is still partial, the process died (orphan).
    method: "GET",
    path: "/api/runs/:id/progress",
    params: idParams,
    query: {
      type: "object",
      properties: { cursor: { type: "string", pattern: "^[0-9]{1,9}$" }, wait: { type: "string", pattern: "^[0-9]{1,6}$" } },
      additionalProperties: false,
    },
    timeoutMs: MAX_WAIT_MS + 5_000,
    async handler({ params, query, server }) {
      const id = params.id as string;
      const cursor = Number(query.cursor ?? "0");
      const deadline = Date.now() + Math.min(Number(query.wait ?? "0"), MAX_WAIT_MS);
      const job = id.startsWith("job_") ? jobOf(server, id) : null;
      const runsDir = path.join(workspaceDir(server.home, server.workspace.id), "runs");
      const eventsFileOf = (runId: string | null) => (job ? job.eventsFile : runId ? path.join(runsDir, runId, "events.jsonl") : "");
      let runId: string | null = job ? null : id;
      let read: { events: StepEvent[]; cursor: number } = { events: [], cursor };
      for (;;) {
        read = readEvents(eventsFileOf(runId), { after: cursor });
        if (!runId && job) {
          const first = readEvents(job.eventsFile, { after: 0 }).events[0];
          runId = first?.runId ?? null;
        }
        const running = job ? job.state === "running" : false;
        if (read.events.length > 0 || !running || Date.now() >= deadline) break;
        await sleep(150);
      }
      const events = read.events.slice(0, 500);
      const nextCursor = events.length > 0 ? (events[events.length - 1] as StepEvent).sequence : cursor;
      const more = read.events.length > events.length;
      const stored = runId ? readStoredRun(server, runId) : null;
      const partial = (stored as { partial?: boolean } | null)?.partial === true;
      // A job of this server runs while its child process does; a stored run that is still partial runs while its
      // process beats (heartbeat.json), wherever it was started. A partial run that stopped beating died: orphan.
      const runDir = runId ? path.join(runsDir, runId) : null;
      const liveness = runDir ? readLiveness(runDir) : { alive: false, beatAt: null, pid: null };
      const running = job ? job.state === "running" : partial && liveness.alive;
      const orphan = !job && partial && !liveness.alive;
      const done = !more && !running && (job !== null || !partial || orphan);
      // A stored run that this server asked to stop: once its process is gone it reads as cancelled, not as died.
      const cancelRequested = job ? job.events.some((e) => e.type === "cancel-requested") : runDir !== null && fs.existsSync(path.join(runDir, RUN_CANCEL_FILE));
      const control = job ? (running ? controlView({ cancel: "job", job }) : null) : running && runId ? controlView(runControl(server, runId, liveness.pid)) : null;
      return {
        status: 200,
        json: {
          schemaVersion: 1,
          status: "OK",
          runId,
          run: job ? jobView(job, false) : null,
          steps: job ? planSteps(server, job.planHash) : (frozenPlan(server, runId)?.invocations ?? []).map((i) => ({ id: i.id, label: i.id })),
          mascots: runMascots(server, runId, stored as RunResult | null, {
            plan: job ? findPlan(server, job.planHash) : null,
            events: readEvents(eventsFileOf(runId), runId ? { runId } : {}).events,
            running, orphan, cancelRequested,
          }),
          events,
          cursor: nextCursor,
          done,
          orphan,
          cancelRequested,
          // Whether Cancel can stop this run from here, and through what (null once it no longer runs).
          control,
          // What the screen shows while a long step runs: the process beats, and the last file it wrote, and when.
          liveness: { alive: running, beatAt: liveness.beatAt, checkedAt: new Date().toISOString() },
          activity: running && runDir ? lastActivity(runDir) : null,
          result: done || orphan ? stored : null,
        },
      };
    },
  },
  {
    method: "POST",
    path: "/api/runs/:id/cancel",
    headless: "persistent",
    params: idParams,
    handler({ params, server }) {
      const id = params.id as string;
      if (id.startsWith("job_")) return cancelJob(server, jobOf(server, id));
      // A stored run, followed by its run ID (History, a sequence, a run started from the CLI): stopped by whoever owns it.
      const runDir = path.join(workspaceDir(server.home, server.workspace.id), "runs", id);
      const stored = readStoredRun(server, id) as { partial?: boolean } | null;
      if (!stored && !fs.existsSync(runDir)) throw refuse(404, "RUN_NOT_FOUND");
      const liveness = readLiveness(runDir);
      const finished = stored !== null && stored.partial !== true;
      if (!liveness.alive || finished) throw refuse(409, "RUN_NOT_ACTIVE", { state: finished ? "finished" : "interrupted" });
      const control = runControl(server, id, liveness.pid);
      if (control.cancel === "job") return cancelJob(server, control.job);
      if (control.cancel === "sequence") {
        const outcome = requestSequenceCancel(server.home, server.workspace.id, control.sequenceId, { reason: "cancel requested (local server)" });
        if (outcome.status === "requested" || outcome.status === "settled") {
          server.log(`run ${id} cancel requested through sequence ${control.sequenceId}`);
          return { status: 202, json: { schemaVersion: 1, status: "OK", message: tc("run_control_cancel_sequence", { sequenceId: control.sequenceId }), runId: id, control: controlView(control) } };
        }
        // The sequence no longer drives the run (settled, or gone): fall through to the run's own process below.
      }
      const pid = control.cancel === "process" ? control.pid : liveness.pid;
      if (pid === null) throw new HttpError(409, "RUN_NOT_STOPPABLE", tc("run_control_no_owner"), tc("run_control_no_owner_fix"), { control: controlView({ cancel: "none", owner: "unknown", pid: null }) });
      if (!maySignal(pid)) throw new HttpError(409, "RUN_NOT_STOPPABLE", tc("run_control_not_stoppable", { pid }), tc("run_control_not_stoppable_fix"), { control: controlView({ cancel: "none", owner: "other-user", pid }) });
      stopRunProcess(runDir, pid);
      server.log(`run ${id} cancel requested (pid ${pid})`);
      return { status: 202, json: { schemaVersion: 1, status: "OK", message: tc("run_control_cancel_process"), runId: id, control: controlView({ cancel: "process", pid }) } };
    },
  },
];
