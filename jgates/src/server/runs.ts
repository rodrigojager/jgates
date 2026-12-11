// Runs started from the UI. The server never runs tools itself: it hands the reviewed plan to the same CLI
// (`jgates run --gates quality --plan <file> --json`) in a child process, so the UI does exactly what the CLI does, and
// cancelling stops that child.
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readEvents } from "../core/events/index.js";
import { resolveHome, workspaceDir } from "../core/home/index.js";
import type { Plan } from "../core/plan/index.js";
import { RUN_CANCEL_POLL_MS, writeRunCancelRequest } from "../core/run/cancel-request.js";
import { isAlive, signalTree } from "../core/runner/tree.js";
import { getLocale } from "../i18n/index.js";

export type JobState = "running" | "finished" | "failed" | "cancelled";

export interface RunEvent {
  seq: number;
  at: string;
  type: "started" | "log" | "finished" | "failed" | "cancel-requested" | "cancelled";
  data: Record<string, unknown>;
}

export interface RunJob {
  id: string;
  state: JobState;
  planHash: string;
  workspaceId: string;
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  runId: string | null;
  decision: string | null;
  error: { code: string; message: string } | null;
  result: unknown;
  /** JSONL stream of the runner's events (steps, stages, cancellation), read by cursor for the Acompanhar screen. */
  eventsFile: string;
  events: RunEvent[];
  child: ChildProcess | null;
  waiters: Set<() => void>;
}

/** The run ID of a job, read once from the first event its runner wrote (job.runId is only set when it ends). */
const jobRunIds = new WeakMap<RunJob, string>();

export function runIdOfJob(job: RunJob): string | null {
  let known = job.runId ?? jobRunIds.get(job) ?? null;
  if (!known) {
    known = readEvents(job.eventsFile, { after: 0 }).events[0]?.runId ?? null;
    if (known) jobRunIds.set(job, known);
  }
  return known;
}

const MAX_EVENTS = 5000;
const MAX_LINE = 2000;
const MAX_STDOUT = 32 * 1024 * 1024;
const RUN_CANCEL_GRACE_MS = 15_000;

export const JOB_ID_PATTERN = "^job_[0-9a-f]{16}$";
export const RUN_ID_PATTERN = "^run_[0-9]{8}T[0-9]{6}Z_[0-9a-f]{8}$";

function cliMain(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli", "main.js");
}

export interface RunManagerOptions {
  projectDir: string;
  /** Folder where the plans handed to runs are written (0700). */
  plansDir: string;
  env?: NodeJS.ProcessEnv;
  log: (line: string) => void;
}

export class RunManager {
  private readonly jobs = new Map<string, RunJob>();

  constructor(private readonly opts: RunManagerOptions) {}

  get active(): RunJob | null {
    for (const job of this.jobs.values()) if (job.state === "running") return job;
    return null;
  }

  get(id: string): RunJob | null {
    return this.jobs.get(id) ?? null;
  }

  private push(job: RunJob, type: RunEvent["type"], data: Record<string, unknown> = {}): void {
    if (job.events.length < MAX_EVENTS || type !== "log") {
      job.events.push({ seq: job.events.length, at: new Date().toISOString(), type, data });
    }
    for (const wake of job.waiters) wake();
    job.waiters.clear();
  }

  /**
   * Writes a reviewed plan where a child CLI can read it with `--plan` (one file per hash, 0600). Used by the Quality
   * run below and by the start of a sequence (routes/sequence.ts), so both hand over exactly the plan that was shown.
   */
  writePlanFile(plan: Plan): string {
    fs.mkdirSync(this.opts.plansDir, { recursive: true, mode: 0o700 });
    const hex = plan.planHash.replace(/^sha256:/, "");
    const planFile = path.join(this.opts.plansDir, `${hex}.json`);
    fs.writeFileSync(planFile, `${JSON.stringify(plan, null, 2)}\n`, { mode: 0o600 });
    return planFile;
  }

  /** Starts the run of a plan in a child process; one run at a time per server (the caller checks `active`). */
  start(plan: Plan): RunJob {
    const id = `job_${crypto.randomBytes(8).toString("hex")}`;
    const planFile = this.writePlanFile(plan);

    const job: RunJob = {
      id,
      state: "running",
      planHash: plan.planHash,
      workspaceId: plan.workspace.id,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      exitCode: null,
      runId: null,
      decision: null,
      error: null,
      result: null,
      eventsFile: path.join(this.opts.plansDir, `${id}.events.jsonl`),
      events: [],
      child: null,
      waiters: new Set(),
    };
    this.jobs.set(id, job);

    // The run speaks the UI's language: its stage reasons and messages reach the screen as they are written.
    // `--gates quality`: this is a Quality plan the person reviewed alone; without it the CLI resolves the project's saved
    // gate selection first and, when that includes Semantic, would start a sequence (or refuse the plan) instead.
    const args = [cliMain(), "run", "--cwd", this.opts.projectDir, "--gates", "quality", "--plan", planFile, "--no-interactive", "--json", "--events-jsonl", job.eventsFile, "--locale", getLocale()];
    const child = spawn(process.execPath, args, {
      cwd: this.opts.projectDir,
      env: this.opts.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      // Own process group on POSIX, so cancelling stops the tools the run started too (by pid, never by name).
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    job.child = child;
    this.push(job, "started", { planHash: plan.planHash });
    this.opts.log(`run ${id} started`);

    const out: Buffer[] = [];
    let outSize = 0;
    child.stdout?.on("data", (chunk: Buffer) => {
      outSize += chunk.length;
      if (outSize <= MAX_STDOUT) out.push(chunk);
    });
    let pending = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) if (line !== "") this.push(job, "log", { stream: "stderr", text: line.slice(0, MAX_LINE) });
    });
    child.on("error", (error) => {
      if (job.state !== "running") return;
      job.state = "failed";
      job.finishedAt = new Date().toISOString();
      job.error = { code: "RUN_SPAWN_FAILED", message: error.message };
      job.child = null;
      this.push(job, "failed", { code: "RUN_SPAWN_FAILED" });
    });
    child.on("close", (code) => {
      if (pending !== "") this.push(job, "log", { stream: "stderr", text: pending.slice(0, MAX_LINE) });
      job.child = null;
      job.exitCode = code;
      job.finishedAt = new Date().toISOString();
      if (job.state === "cancelled" || job.events.some((e) => e.type === "cancel-requested")) {
        job.state = "cancelled";
        this.push(job, "cancelled", { exitCode: code });
        this.opts.log(`run ${id} cancelled`);
        return;
      }
      let doc: Record<string, unknown> | null = null;
      try {
        doc = JSON.parse(Buffer.concat(out).toString("utf8")) as Record<string, unknown>;
      } catch {
        doc = null;
      }
      if (doc && typeof doc.runId === "string") {
        job.state = "finished";
        job.runId = doc.runId;
        job.decision = typeof doc.decision === "string" ? doc.decision : null;
        job.result = doc;
        this.push(job, "finished", { runId: doc.runId, decision: job.decision, exitCode: code });
      } else {
        job.state = "failed";
        const err = doc && typeof doc.code === "string" ? { code: doc.code, message: typeof doc.message === "string" ? doc.message : doc.code } : { code: "RUN_FAILED", message: `exit ${code}` };
        job.error = err;
        job.result = doc;
        this.push(job, "failed", { code: err.code, exitCode: code });
      }
      this.opts.log(`run ${id} ${job.state}`);
    });
    return job;
  }

  /** Asks a running job to stop; returns false when it is no longer running. */
  cancel(job: RunJob): boolean {
    if (job.state !== "running" || !job.child) return false;
    if (process.platform === "win32" && job.events.some((event) => event.type === "cancel-requested")) return true;
    this.push(job, "cancel-requested");
    const child = job.child;
    if (process.platform === "win32") {
      const pid = child.pid;
      if (pid !== undefined) this.cancelWindows(job, child, pid);
      return true;
    }
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // Already gone.
      }
    };
    kill("SIGTERM");
    const hard = setTimeout(() => {
      if (job.child) kill("SIGKILL");
    }, 5000);
    hard.unref();
    return true;
  }

  private cancelWindows(job: RunJob, child: ChildProcess, pid: number): void {
    const workspace = workspaceDir(resolveHome({ env: this.opts.env ?? process.env }), job.workspaceId);
    const stillRunning = () => job.child === child && child.exitCode === null && child.signalCode === null;
    const writeRequest = (): boolean => {
      try {
        const runId = job.runId ?? readEvents(job.eventsFile).events[0]?.runId;
        if (!runId || !new RegExp(RUN_ID_PATTERN).test(runId)) return false;
        writeRunCancelRequest(path.join(workspace, "runs", runId), { target: pid });
        return true;
      } catch {
        // The run may still be starting. Retry during the grace period.
        return false;
      }
    };
    const retry = writeRequest() ? undefined : setInterval(() => {
      if (!stillRunning() || writeRequest()) clearInterval(retry);
    }, RUN_CANCEL_POLL_MS);
    retry?.unref();
    const hard = setTimeout(() => {
      clearInterval(retry);
      if (stillRunning() && isAlive(pid)) signalTree(pid, "SIGKILL");
    }, RUN_CANCEL_GRACE_MS);
    hard.unref();
    child.once("close", () => {
      clearInterval(retry);
      clearTimeout(hard);
    });
  }

  /** Waits until the job has an event at or after `cursor`, it stops running, or `ms` elapse. */
  wait(job: RunJob, cursor: number, ms: number): Promise<void> {
    if (job.events.length > cursor || job.state !== "running" || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        job.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      job.waiters.add(done);
    });
  }

  /** Stops every running job and wakes every waiter (server shutdown). */
  shutdown(): void {
    for (const job of this.jobs.values()) {
      if (job.state === "running") this.cancel(job);
      for (const wake of job.waiters) wake();
      job.waiters.clear();
    }
  }
}

/** Public view of a job (no process handle, no waiters). */
export function jobView(job: RunJob, withResult = true): Record<string, unknown> {
  return {
    id: job.id,
    state: job.state,
    planHash: job.planHash,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    exitCode: job.exitCode,
    runId: job.runId,
    decision: job.decision,
    error: job.error,
    events: job.events.length,
    ...(withResult ? { result: job.result } : {}),
  };
}
