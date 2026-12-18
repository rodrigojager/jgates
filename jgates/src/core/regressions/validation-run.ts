// The execution of the validation option (R3): the proposals a validation plan selected (validation-plan.ts) run on the
// tree the review judged, after the model stages and before the run's result is written, and on a person's request
// (`POST /api/semantic/proposals/:run/:id/validate`, `jgates regressions validate <ref> [--against <revision>]`).
//
// Decided here:
//   - Validation is a step of the service, never a stage: it adds no model call, and a failure, a timeout or a skip is
//     an attempt (observations.ts) that never changes the run's stages or decision (ADR-0040).
//   - The tree a test runs on is the reviewed target as the scope recorded it: its commit, with the dirty inputs laid
//     over it by the hashes the scope recorded. The working tree is used as it is only when it is exactly that target;
//     otherwise the commit is materialized in the run folder (snapshot/materialize.ts) and removed once read. A dirty
//     input whose content changed since the review cannot be rebuilt: the attempt is skipped with
//     VALIDATION_TREE_CHANGED and nothing runs on another tree.
//   - `compare` runs the same test on the target and on the reference (the scope's comparison base, or the revision a
//     request names). The target is claimed defect-present only for a proposal linked to a confirmed occurrence; the
//     reference carries no claim until the run attributes it. Without a reference the second attempt is a skip that
//     says the comparison was not possible (VALIDATION_NO_REFERENCE).
//   - One deadline covers preparing the tree, the copies, the test and the teardown: what remains of the run's time,
//     bounded by the execution budgets. The test's own time limit never goes past it; a budget stop is never positive.
//   - Nothing is written outside the run folder (attempts, the record of the step) and its disposable work folder
//     (snapshots and fixtures, removed on every exit). A cancellation still leaves one attempt for the proposal it hit.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadProjectConfig } from "../config/load/index.js";
import { computeSourceIdentity } from "../gates/source.js";
import type { ScopeSpec } from "../gates/types.js";
import { RUN_BUDGET_CODE, containerCeiling, readExecutionBudgets, startRunDeadline, type ContainerCeiling } from "../runner/budgets.js";
import { SafeWorkspaceReader, safeWalk } from "../semantic-scope/safe-read.js";
import type { SemanticRigor } from "../semantic-scope/index.js";
import { SEMANTIC_PLAN_FILE } from "../semantic/store.js";
import { gitContext, materializeRevision, removeSnapshot, resolveComparisonBase, resolveCommit, workingTreeStatus, type GitContext } from "../snapshot/index.js";
import { safeRelative, workspaceFiles, type FixtureFile } from "./fixture.js";
import { VALIDATION_CANCELLED, validateProposal, type ValidationPhase, type ValidationRecord, type ValidationSeams } from "./incorporate.js";
import type { AttemptOrigin, DefectClaim, TestAttempt, TreeRole } from "./observations.js";
import { sha256, type ListedProposal } from "./proposals.js";
import { TEST_TIMEOUT_MS } from "./runner.js";
import { runsProposals, validationCandidatesOf, validationPlan, type ValidationCandidate, type ValidationPlan } from "./validation-plan.js";

/** A dirty input of the reviewed target changed since the review: the target cannot be rebuilt. */
export const VALIDATION_TREE_CHANGED = "VALIDATION_TREE_CHANGED";
/** The reviewed target (or the reference) could not be built: Git is missing, the commit is gone, the tree is too large. */
export const VALIDATION_TREE_UNAVAILABLE = "VALIDATION_TREE_UNAVAILABLE";
/** A comparison without a reference: the review has no comparison base and the request named no revision. */
export const VALIDATION_NO_REFERENCE = "VALIDATION_NO_REFERENCE";
/** A request named a revision that is no commit of the repository. */
export const VALIDATION_REVISION_UNKNOWN = "VALIDATION_REVISION_UNKNOWN";
/** The record of the step in the run folder: the plan it ran, every skip with its reason, the attempts it appended. */
export const VALIDATION_RECORD_FILE = "evidence/regressions/validation.json";
/** The disposable work folder of the step, inside the run folder (snapshots and fixtures; removed at the end). */
export const VALIDATION_WORK_DIR = "validation-work";
/** The deadline of a request when the execution budgets set none (ms). */
export const REQUEST_DEADLINE_MS = 10 * 60_000;

/** The events the step emits in the run's stream. */
export type ValidationEventType = "validation-started" | "validation-observed" | "validation-ended";

const MAX_TREE_FILES = 5_000;
const MAX_TREE_BYTES = 64 * 1024 * 1024;
const SKIP = new Set(["node_modules", ".git"]);

// ---- the tree ---------------------------------------------------------------------------------------------------------

/** A run as the tree of its validation needs it. */
export interface ValidationTreeRun {
  runId: string;
  runDir: string;
  workspacePath: string;
  rigor: SemanticRigor;
  /** The ends of the reviewed scope as the plan recorded them (null: the plan recorded no scope). */
  resolved: ScopeSpec["resolved"] | null;
}

/** The tree a test runs on, or why it cannot be built. */
export type ValidationTree =
  | { ok: true; role: TreeRole; commit: string | null; files: FixtureFile[]; materialized: boolean }
  | { ok: false; role: TreeRole; commit: string | null; code: string; reason: string };

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** The run a validation reads from its folder: its plan's rigor and the ends of its scope. */
export function validationRunOf(runDir: string, workspacePath: string): ValidationTreeRun {
  let plan: unknown = null;
  try {
    plan = JSON.parse(fs.readFileSync(path.join(runDir, SEMANTIC_PLAN_FILE), "utf8"));
  } catch {
    plan = null;
  }
  const p = isRec(plan) ? plan : {};
  const scope = isRec(p.scope) && isRec(p.scope.resolution) && isRec(p.scope.resolution.spec) ? p.scope.resolution.spec : null;
  const resolved = scope && isRec(scope.resolved) && isRec(scope.resolved.target) && Array.isArray(scope.resolved.dirtyInputs) ? (scope.resolved as unknown as ScopeSpec["resolved"]) : null;
  const rigor: SemanticRigor = p.rigor === "quick" || p.rigor === "deep" ? p.rigor : "standard";
  return { runId: path.basename(runDir), runDir, workspacePath, rigor, resolved };
}

const refused = (role: TreeRole, commit: string | null, code: string, reason: string): ValidationTree => ({ ok: false, role, commit, code, reason });

/** The files of a materialized revision (removed once read), or why they cannot be had. */
function revisionFiles(git: Extract<GitContext, { repository: true }>, workspacePath: string, revision: string, dest: string, env: NodeJS.ProcessEnv): { files: FixtureFile[] } | { problem: string } {
  const base = resolveComparisonBase(git, workspacePath, revision, env);
  if (!base.ok) return { problem: `${revision} names no commit of the repository (${base.code})` };
  try {
    materializeRevision(git, base.revision, dest, env);
    const walk = safeWalk(dest, { skip: SKIP, maxFiles: MAX_TREE_FILES, stopAbove: true });
    if (walk.files.length > MAX_TREE_FILES) return { problem: `the tree of ${revision} is too large for an isolated copy (more than ${MAX_TREE_FILES} files)` };
    const reader = new SafeWorkspaceReader(dest);
    const files: FixtureFile[] = [];
    let bytes = 0;
    for (const rel of walk.files) {
      const read = reader.read(rel, MAX_TREE_BYTES - bytes);
      if (!read.ok) {
        if (read.code === "TOO_LARGE") return { problem: `the tree of ${revision} is too large for an isolated copy (more than ${MAX_TREE_BYTES / 1024 / 1024} MB)` };
        continue;
      }
      bytes += read.content.length;
      files.push({ path: rel, content: read.content });
    }
    return { files };
  } catch (error) {
    return { problem: `the tree of ${revision} could not be materialized (${error instanceof Error ? error.message.slice(0, 200) : String(error)})` };
  } finally {
    removeSnapshot(dest);
  }
}

/** Whether the working tree is now exactly the reviewed target: the same commit and the same dirty paths (their contents checked apart). */
function workingTreeIsTarget(git: Extract<GitContext, { repository: true }>, workspacePath: string, commit: string, dirty: ScopeSpec["resolved"]["dirtyInputs"], env: NodeJS.ProcessEnv): boolean {
  if (git.head !== commit) return false;
  const status = workingTreeStatus(git, workspacePath, env);
  if (!status || status.truncated) return false;
  const now = new Set([...status.tracked.map((c) => c.path), ...status.untracked]);
  return now.size === dirty.length && dirty.every((d) => now.has(d.path));
}

/**
 * The tree a test of `run` runs on in `role`: the reviewed target (role target) or the reference (role reference: the
 * revision `against` names, else the scope's comparison base). Built under `workDir` when it must be materialized, and
 * nothing of it stays there once it is returned.
 */
export function validationTree(run: ValidationTreeRun, role: "target" | "reference", options: { workDir: string; env?: NodeJS.ProcessEnv; against?: string | null }): ValidationTree {
  const env = options.env ?? process.env;
  const dest = path.join(options.workDir, `tree-${crypto.randomBytes(6).toString("hex")}`);
  const git = gitContext(run.workspacePath, env);
  if (role === "reference") {
    const revision = options.against ?? run.resolved?.base?.commit ?? null;
    if (revision === null) return refused("reference", null, VALIDATION_NO_REFERENCE, "the review has no comparison base and no revision was named, so the comparison was not possible");
    if (!git.repository) return refused("reference", revision, VALIDATION_TREE_UNAVAILABLE, "the workspace is not a Git work tree, so the reference cannot be built");
    const commit = resolveCommit(git, run.workspacePath, revision, env) ?? revision;
    const read = revisionFiles(git, run.workspacePath, revision, dest, env);
    return "problem" in read ? refused("reference", commit, VALIDATION_TREE_UNAVAILABLE, read.problem) : { ok: true, role: "reference", commit, files: read.files, materialized: true };
  }

  const resolved = run.resolved;
  if (!resolved) return refused("target", null, VALIDATION_TREE_UNAVAILABLE, "the review recorded no scope, so the target it judged is unknown");
  const commit = resolved.target.commit;
  if (commit === null) {
    // A folder outside Git: only its source identity tells whether it is still the folder the review read.
    let now: string | null = null;
    try {
      now = computeSourceIdentity(run.workspacePath, { env }).id;
    } catch {
      now = null;
    }
    if (resolved.target.sourceId === null || now !== resolved.target.sourceId) return refused("target", null, VALIDATION_TREE_CHANGED, "the folder changed since the review, so the target it judged cannot be rebuilt");
    const tree = workspaceFiles(run.workspacePath, env);
    return "problem" in tree ? refused("target", null, VALIDATION_TREE_UNAVAILABLE, tree.problem) : { ok: true, role: "target", commit: null, files: tree.files, materialized: false };
  }
  if (!git.repository) return refused("target", commit, VALIDATION_TREE_UNAVAILABLE, "the workspace is no longer a Git work tree, so the reviewed commit cannot be read");

  // Every dirty input the review read must still hold the content it read: the working tree is its only copy.
  const reader = new SafeWorkspaceReader(run.workspacePath);
  const overlay = new Map<string, Buffer | null>();
  for (const d of resolved.dirtyInputs) {
    const rel = safeRelative(d.path);
    if (!rel) return refused("target", commit, VALIDATION_TREE_CHANGED, `the dirty input ${d.path} is not a path inside the workspace`);
    if (d.sha256 === null) {
      overlay.set(rel, null);
      continue;
    }
    const read = reader.read(rel, MAX_TREE_BYTES);
    if (!read.ok || sha256(read.content) !== d.sha256) return refused("target", commit, VALIDATION_TREE_CHANGED, `the dirty input ${rel} changed since the review, so the target it judged cannot be rebuilt`);
    overlay.set(rel, read.content);
  }
  if (workingTreeIsTarget(git, run.workspacePath, commit, resolved.dirtyInputs, env)) {
    const tree = workspaceFiles(run.workspacePath, env);
    return "problem" in tree ? refused("target", commit, VALIDATION_TREE_UNAVAILABLE, tree.problem) : { ok: true, role: "target", commit, files: tree.files, materialized: false };
  }
  const read = revisionFiles(git, run.workspacePath, commit, dest, env);
  if ("problem" in read) return refused("target", commit, VALIDATION_TREE_UNAVAILABLE, read.problem);
  const byPath = new Map(read.files.map((f) => [f.path, f]));
  for (const [rel, content] of overlay) {
    if (content === null) byPath.delete(rel);
    else byPath.set(rel, { path: rel, content });
  }
  return { ok: true, role: "target", commit, files: [...byPath.values()], materialized: true };
}

// ---- the deadline -----------------------------------------------------------------------------------------------------

/** The execution budgets of a workspace (or of the configuration folder a governed use reads). */
export function validationBudgets(workspacePath: string, configDir?: string | null): { totalMs: number | null; ceiling: ContainerCeiling } {
  const loaded = loadProjectConfig(workspacePath, configDir ? { configDir } : {});
  const root = loaded.byKind.root?.value;
  const budgets = readExecutionBudgets(isRec(root) ? root : {});
  return { totalMs: budgets.totalSeconds === null ? null : budgets.totalSeconds * 1000, ceiling: containerCeiling(budgets) };
}

/** The deadline of a validation: the least of what remains of the run's time and the execution budget (null: no bound). */
export function validationDeadlineMs(remainingRunMs: number | null, budgetMs: number | null): number {
  const bounds = [remainingRunMs, budgetMs].filter((n): n is number => n !== null && Number.isFinite(n));
  return bounds.length === 0 ? REQUEST_DEADLINE_MS : Math.max(0, Math.min(...bounds));
}

// ---- the execution ------------------------------------------------------------------------------------------------------

/** What running a validation plan needs. */
export interface ValidationRunDeps extends ValidationSeams {
  run: ValidationTreeRun;
  home: string;
  env?: NodeJS.ProcessEnv;
  /** The candidates the plan was made from (the proposals and the occurrences they are linked to now). */
  candidates: readonly ValidationCandidate[];
  /** What remains for the whole step (ms): preparation, copies, tests and teardown. */
  deadlineMs: number;
  /** The memory and process ceiling of the execution budgets (each test container is clamped under it). */
  ceiling?: ContainerCeiling;
  /** Cancels the step: what is under way stops, and every proposal left gets a skipped attempt. */
  signal?: AbortSignal;
  /** The run's event stream (none on a request). */
  emit?: (type: ValidationEventType, data: Record<string, unknown>) => void;
  /** review: the run's own step; request: a person asked. */
  origin?: AttemptOrigin;
  /** The revision the reference is built from (a request); otherwise the scope's comparison base. */
  against?: string | null;
  now?: () => Date;
}

/** The claim on the target: defect-present only for a proposal linked to a confirmed occurrence. */
const targetClaim = (c: ValidationCandidate): DefectClaim | null => (c.occurrence?.status === "confirmed" ? "defect-present" : null);

/** What one attempt says in the run's event stream. */
function observed(record: ValidationRecord): Record<string, unknown> {
  const a = record.attempt;
  return {
    proposal: a.proposal,
    attemptId: a.attemptId,
    role: a.tree.role,
    claim: a.claim,
    placement: a.placement,
    executed: a.run.executed,
    outcome: a.run.outcome,
    timedOut: a.run.timedOut,
    code: a.skipped?.code ?? a.run.code,
    reason: a.skipped?.reason ?? a.run.reason,
  };
}

/** Runs the selected proposals in their order: one record per attempt (two per proposal under compare). */
async function validateSelected(plan: ValidationPlan, deps: ValidationRunDeps, onRecord: (record: ValidationRecord) => void): Promise<ValidationRecord[]> {
  const env = deps.env ?? process.env;
  const records: ValidationRecord[] = [];
  if (!runsProposals(plan.mode) || plan.order.length === 0) return records;
  const byRef = new Map(deps.candidates.map((c) => [c.ref, c]));
  const workDir = path.join(deps.run.runDir, VALIDATION_WORK_DIR);
  const deadline = startRunDeadline(Math.max(0, deps.deadlineMs) / 1000);
  // Checked between the phases: a cancellation first, then the deadline.
  const stopped = (): { code: string; reason: string } | null => {
    if (deps.signal?.aborted) return { code: VALIDATION_CANCELLED, reason: "the validation was cancelled before this attempt could run" };
    if (deadline.expired()) return { code: RUN_BUDGET_CODE, reason: "no time was left of the run's budget for this attempt" };
    return null;
  };
  const onPhase = (phase: ValidationPhase, ref: string): void => deps.onPhase?.(phase, ref);
  try {
    for (const ref of plan.order) {
      const c = byRef.get(ref);
      if (!c?.proposal || c.proposal.kind !== "test") continue;
      const listed: ListedProposal = { ref, runId: deps.run.runId, runDir: deps.run.runDir, proposal: c.proposal, tampered: c.tampered };
      const roles: Array<{ role: "target" | "reference"; claim: DefectClaim | null }> = [{ role: "target", claim: targetClaim(c) }];
      if (plan.mode === "compare") roles.push({ role: "reference", claim: null });
      for (const { role, claim } of roles) {
        onPhase("prepare", ref);
        const stop = stopped();
        const tree: ValidationTree = stop ? refused(role, null, stop.code, stop.reason) : validationTree(deps.run, role, { workDir, env, against: deps.against ?? null });
        const record = await validateProposal(deps.run.workspacePath, listed, {
          workDir,
          env,
          home: deps.home,
          ...(deps.now ? { now: deps.now } : {}),
          ...(deps.signal ? { signal: deps.signal } : {}),
          ask: { origin: deps.origin ?? "review", claim, role, commit: tree.commit, runDir: deps.run.runDir },
          tree,
          deadlineAt: Date.now() + deadline.remainingMs(),
          stopped,
          ...(deps.ceiling ? { ceiling: deps.ceiling } : {}),
          ...(deps.environment ? { environment: deps.environment } : {}),
          ...(deps.runTest ? { runTest: deps.runTest } : {}),
          ...(deps.onPhase ? { onPhase: deps.onPhase } : {}),
        });
        records.push(record);
        onRecord(record);
      }
    }
  } finally {
    deadline.stop();
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
  return records;
}

/**
 * Runs the proposals a validation plan selected, after the model stages of a review and before its result is written:
 * one attempt for each (a skip included), and the events validation-started, validation-observed (one per attempt)
 * and validation-ended. Never throws for a test that fails, times out or cannot run: each is an attempt.
 */
export async function runValidation(plan: ValidationPlan, deps: ValidationRunDeps): Promise<TestAttempt[]> {
  const emit = deps.emit ?? (() => undefined);
  emit("validation-started", { mode: plan.mode, selected: plan.order.length, skipped: plan.skipped.map((s) => ({ ref: s.ref, code: s.code })), deadlineMs: deps.deadlineMs });
  const records = await validateSelected(plan, deps, (record) => emit("validation-observed", observed(record)));
  const attempts = records.map((r) => r.attempt);
  emit("validation-ended", { attempts: attempts.length, executed: attempts.filter((a) => a.run.executed).length, skipped: attempts.filter((a) => a.skipped !== null).length });
  return attempts;
}

/** The record of the step a review writes in its run folder (VALIDATION_RECORD_FILE). */
export interface ValidationStepRecord {
  schemaVersion: 1;
  kind: "semantic-validation";
  plan: ValidationPlan;
  attempts: Array<{ attemptId: string; proposal: string | null; role: TreeRole; skipped: string | null }>;
  deadlineMs: number;
}

/** Writes the record of the step; returns its path relative to the run folder. */
export function writeValidationRecord(runDir: string, plan: ValidationPlan, attempts: readonly TestAttempt[], deadlineMs: number): string {
  const record: ValidationStepRecord = {
    schemaVersion: 1,
    kind: "semantic-validation",
    plan,
    attempts: attempts.map((a) => ({ attemptId: a.attemptId, proposal: a.proposal, role: a.tree.role, skipped: a.skipped?.code ?? null })),
    deadlineMs,
  };
  const file = path.join(runDir, ...VALIDATION_RECORD_FILE.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  return VALIDATION_RECORD_FILE;
}

// ---- on request -------------------------------------------------------------------------------------------------------

export interface ValidationRequest extends ValidationSeams {
  home: string;
  workspacePath: string;
  /** The run folder of the proposal (its attempts go there). */
  runDir: string;
  /** "<runId>/<proposalId>". */
  ref: string;
  /** A revision to compare against: the reference is built from it, and the test runs on both trees. */
  against?: string | null;
  /** The occurrence a proposal is linked to, as it stands now (the evidence context of the run). */
  occurrenceOf: (ref: string) => ValidationCandidate["occurrence"];
  configDir?: string | null;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  now?: () => Date;
}

export type ValidationRequestResult =
  | { ok: true; ref: string; mode: "validate" | "compare"; records: ValidationRecord[] }
  | { ok: false; code: string; reason: string };

/** Runs one proposal of a review because a person asked: on its reviewed target, and on `against` too when it is named. */
export async function requestValidation(input: ValidationRequest): Promise<ValidationRequestResult> {
  const env = input.env ?? process.env;
  const run = validationRunOf(input.runDir, input.workspacePath);
  const candidates = validationCandidatesOf(input.runDir, input.occurrenceOf);
  const candidate = candidates.find((c) => c.ref === input.ref) ?? candidates.find((c) => c.ref === `${run.runId}/*`);
  if (!candidate) return { ok: false, code: "PROPOSAL_NOT_FOUND", reason: `${input.ref} is not a proposal of ${run.runId}` };
  if (input.against !== undefined && input.against !== null) {
    const git = gitContext(input.workspacePath, env);
    if (!git.repository || resolveCommit(git, input.workspacePath, input.against, env) === null) return { ok: false, code: VALIDATION_REVISION_UNKNOWN, reason: `${input.against} names no commit of the repository` };
  }
  const mode = input.against ? "compare" : "validate";
  const plan = validationPlan({ mode, rigor: run.rigor, candidates: [candidate], requested: [input.ref] });
  const skipped = plan.skipped.find((s) => s.ref === candidate.ref);
  if (skipped) return { ok: false, code: skipped.code, reason: skipped.reason };
  const budgets = validationBudgets(input.workspacePath, input.configDir);
  const records = await validateSelected(
    plan,
    {
      run,
      home: input.home,
      env,
      candidates: [candidate],
      deadlineMs: validationDeadlineMs(null, budgets.totalMs),
      ceiling: budgets.ceiling,
      origin: "request",
      against: input.against ?? null,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.now ? { now: input.now } : {}),
      ...(input.environment ? { environment: input.environment } : {}),
      ...(input.runTest ? { runTest: input.runTest } : {}),
      ...(input.onPhase ? { onPhase: input.onPhase } : {}),
    },
    () => undefined,
  );
  return { ok: true, ref: input.ref, mode, records };
}

/** The longest a request can take: its deadline and the teardown after it (a server route's time limit). */
export const REQUEST_TIME_LIMIT_MS = REQUEST_DEADLINE_MS + 2 * TEST_TIMEOUT_MS;
