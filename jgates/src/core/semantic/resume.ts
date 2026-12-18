// Resuming a Semantic run that stopped before its last stage (a time limit, a provider error, a cancel, a crash).
// A resumed run is a new run, linked to the one it continues: the completed stages of the earlier run stand in it and
// only the stages after them run, with a budget of their own. The earlier run is never rewritten.
//
// What a run leaves for that: the choices it was started with (request.json, written by the service) and the state
// after its last completed stage (evidence/resume-state.json, written by the executor). The executor decides whether
// that state still applies (same method, backend, rigor and files in scope); here is only what can be told before a
// run starts: whether the run exists, has ended, is incomplete and left both files.
import fs from "node:fs";
import path from "node:path";
import { INVESTIGATION_RECORD, readResumeState } from "../semantic-executor/index.js";
import type { ScopeRequest, SemanticPurpose, SemanticRigor } from "../semantic-scope/index.js";
import { findSemanticRun } from "./store.js";
import type { EffectiveRunOption } from "./run-options.js";

export const SEMANTIC_REQUEST_FILE = "request.json";

/** The choices a run was started with, kept so a later run can be started with the same ones. */
export interface SemanticRunRequest {
  schemaVersion: 1;
  /** The method this run executed (one run, one method). */
  method: string;
  /** The Quality evidence asked for ("latest" or a run_ ID), or null. */
  quality: string | null;
  purpose?: SemanticPurpose;
  rigor?: SemanticRigor;
  budget?: { maxCalls?: number | null; maxTokens?: number | null };
  scope: ScopeRequest | null;
  /** The run options the person chose (overrides only); a resumed run sends them again and inherits the rest. */
  options?: Record<string, string>;
  /** The value of every run option the run used, with its origin, as its plan resolved it. */
  effectiveOptions?: EffectiveRunOption[];
  /** The run this one resumes, when it is itself a resumed run. */
  resumes?: string;
}

export type ResumeBlockCode = "RESUME_RUN_NOT_FOUND" | "RESUME_RUN_ACTIVE" | "RESUME_RUN_COMPLETE" | "RESUME_NOTHING_COMPLETED" | "RESUME_NOTHING_LEFT" | "RESUME_NO_REQUEST";

export type ResumeAvailability =
  | { available: true; runId: string; dir: string; request: SemanticRunRequest; completed: string[]; remaining: string[] }
  | { available: false; code: ResumeBlockCode };

export function writeRunRequest(runDir: string, request: SemanticRunRequest): void {
  const file = path.join(runDir, SEMANTIC_REQUEST_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(request, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readRunRequest(runDir: string): SemanticRunRequest | null {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(runDir, SEMANTIC_REQUEST_FILE), "utf8")) as Partial<SemanticRunRequest>;
    if (doc.schemaVersion !== 1 || typeof doc.method !== "string" || doc.method === "") return null;
    const options = doc.options !== null && typeof doc.options === "object" && !Array.isArray(doc.options) ? Object.fromEntries(Object.entries(doc.options).filter((e): e is [string, string] => typeof e[1] === "string")) : null;
    return { schemaVersion: 1, method: doc.method, quality: typeof doc.quality === "string" ? doc.quality : null, ...(doc.purpose ? { purpose: doc.purpose } : {}), ...(doc.rigor ? { rigor: doc.rigor } : {}), ...(doc.budget ? { budget: doc.budget } : {}), scope: doc.scope ?? null, ...(options && Object.keys(options).length > 0 ? { options } : {}), ...(Array.isArray(doc.effectiveOptions) ? { effectiveOptions: doc.effectiveOptions } : {}) };
  } catch {
    return null;
  }
}

/** The stage IDs of a run's investigation record, in order (empty when the run has none). */
function stageIds(runDir: string): string[] {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(runDir, INVESTIGATION_RECORD), "utf8")) as { stages?: Array<{ id?: unknown }> };
    return (doc.stages ?? []).map((s) => String(s.id ?? "")).filter((id) => id !== "");
  } catch {
    return [];
  }
}

/** Whether a run can be resumed, with what a resumed run needs, or the reason it cannot. */
export function resumeAvailability(home: string, workspaceId: string, runId: string): ResumeAvailability {
  const run = findSemanticRun(home, workspaceId, runId);
  if (!run) return { available: false, code: "RESUME_RUN_NOT_FOUND" };
  if (run.live || run.lifecycle === "running") return { available: false, code: "RESUME_RUN_ACTIVE" };
  if (run.complete) return { available: false, code: "RESUME_RUN_COMPLETE" };
  const state = readResumeState(run.dir);
  if (!state) return { available: false, code: "RESUME_NOTHING_COMPLETED" };
  const all = stageIds(run.dir);
  const remaining = all.filter((id) => !state.completedStages.includes(id));
  if (remaining.length === 0) return { available: false, code: "RESUME_NOTHING_LEFT" };
  const request = readRunRequest(run.dir);
  if (!request) return { available: false, code: "RESUME_NO_REQUEST" };
  return { available: true, runId, dir: run.dir, request, completed: state.completedStages, remaining };
}
