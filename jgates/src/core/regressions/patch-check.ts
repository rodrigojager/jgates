// The deterministic check of a repair (use case 17): one test proposal runs, with no model call, on the tree of the
// revision before the repair, claimed defect-present, and on the tree after it (a revision, or the working tree as it
// is), claimed defect-absent. Each run goes through validateProposal, in a container of the tools image against an
// isolated copy, and appends one attempt to the observations of the proposal's run. What the pair shows is derived from
// the attempts by patchOutcome (core/semantic-evidence/sections/patch.ts, re-exported here) on every read.
//
// Decided here:
//   - The revisions are materialized in a disposable folder of the run (snapshot/materialize.ts through
//     validationTree), removed on every exit: the user's working tree, the proposal and the review's verdict are never
//     changed. The working tree, when it is the tree after the repair, is only read.
//   - A revision that names no commit is refused before anything runs (VALIDATION_REVISION_UNKNOWN); a tree that cannot
//     be built is still an attempt, skipped with its reason, so the outcome says unknown and why.
//   - One deadline covers both attempts: the execution budget, or the deadline of a validation request.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { workspaceId } from "../ids/index.js";
import { RUN_BUDGET_CODE, startRunDeadline } from "../runner/budgets.js";
import { gitContext, resolveCommit } from "../snapshot/index.js";
import { workspaceFiles } from "./fixture.js";
import { VALIDATION_CANCELLED, validateProposal, type ValidationRecord, type ValidationSeams } from "./incorporate.js";
import { findProposal, type ListedProposal } from "./proposals.js";
import { VALIDATION_REVISION_UNKNOWN, VALIDATION_TREE_UNAVAILABLE, validationBudgets, validationDeadlineMs, validationRunOf, validationTree, type ValidationTree } from "./validation-run.js";
import { patchOutcome, type PatchOutcome } from "../semantic-evidence/sections/patch.js";

export { latestPair, patchCheckCount, patchOutcome, stressCasesOf, PATCH_STRESS_KINDS } from "../semantic-evidence/sections/patch.js";
export type { PatchCaseState, PatchOpenCode, PatchOpenQuestion, PatchOriginal, PatchOutcome, PatchReason, PatchStressCase, PatchStressKind } from "../semantic-evidence/sections/patch.js";

/** The disposable folder of a check inside the run folder (one subfolder per check; removed at the end). */
export const PATCH_WORK_DIR = "patch-check-work";
/** The proposal is not a test of a review of the workspace, or its content changed since its review. */
export const PATCH_PROPOSAL_NOT_FOUND = "PROPOSAL_NOT_FOUND";
export const PATCH_PROPOSAL_TAMPERED = "PROPOSAL_TAMPERED";

export interface PatchCheckInput extends ValidationSeams {
  /** "<runId>/<proposalId>". */
  ref: string;
  /** The revision before the repair (the test is claimed to reproduce the defect there). */
  before: string;
  /** The revision after the repair; null: the working tree as it is. */
  after: string | null;
  home: string;
  workspacePath: string;
  /** The configuration folder a governed use reads its execution budgets from. */
  configDir?: string | null;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  now?: () => Date;
}

export type PatchCheck =
  | {
      ok: true;
      ref: string;
      before: { revision: string; commit: string | null };
      after: { revision: string | null; commit: string | null };
      records: { before: ValidationRecord; after: ValidationRecord };
      outcome: PatchOutcome;
    }
  | { ok: false; code: string; reason: string };

/** The tree of one end: a materialized revision, or the working tree read as it is. */
function endTree(listed: ListedProposal, workspacePath: string, role: "before" | "after", revision: string | null, workDir: string, env: NodeJS.ProcessEnv): ValidationTree {
  if (revision === null) {
    const tree = workspaceFiles(workspacePath, env);
    return "problem" in tree ? { ok: false, role, commit: null, code: VALIDATION_TREE_UNAVAILABLE, reason: tree.problem } : { ok: true, role, commit: null, files: tree.files, materialized: false };
  }
  const run = validationRunOf(listed.runDir, workspacePath);
  // A reference built from the named revision: the same materialization a comparison uses, recorded under its role here.
  return { ...validationTree(run, "reference", { workDir, env, against: revision }), role };
}

/**
 * Runs one test proposal on both ends of a repair and appends both attempts to its run's observations. Refused, with
 * nothing run, when the proposal is unknown or changed, or a revision names no commit. Never calls a model.
 */
export async function checkPatch(input: PatchCheckInput): Promise<PatchCheck> {
  const env = input.env ?? process.env;
  const listed = findProposal(input.home, workspaceId(input.workspacePath), input.ref);
  if (!listed) return { ok: false, code: PATCH_PROPOSAL_NOT_FOUND, reason: `${input.ref} is not a test proposal of a review of this workspace` };
  if (listed.tampered) return { ok: false, code: PATCH_PROPOSAL_TAMPERED, reason: `${input.ref} changed since its review recorded it` };
  const git = gitContext(input.workspacePath, env);
  const commits: { before: string | null; after: string | null } = { before: null, after: null };
  for (const [end, revision] of [["before", input.before], ["after", input.after]] as const) {
    if (revision === null) continue;
    const commit = git.repository ? resolveCommit(git, input.workspacePath, revision, env) : null;
    if (commit === null) return { ok: false, code: VALIDATION_REVISION_UNKNOWN, reason: `${revision} names no commit of the repository` };
    commits[end] = commit;
  }

  const budgets = validationBudgets(input.workspacePath, input.configDir);
  const deadline = startRunDeadline(validationDeadlineMs(null, budgets.totalMs) / 1000);
  const stopped = (): { code: string; reason: string } | null => {
    if (input.signal?.aborted) return { code: VALIDATION_CANCELLED, reason: "the patch check was cancelled before this attempt could run" };
    if (deadline.expired()) return { code: RUN_BUDGET_CODE, reason: "no time was left of the budget for this attempt" };
    return null;
  };
  const workDir = path.join(listed.runDir, PATCH_WORK_DIR, crypto.randomBytes(6).toString("hex"));
  const records: Partial<Record<"before" | "after", ValidationRecord>> = {};
  try {
    const ends = [
      { role: "before" as const, revision: input.before, claim: "defect-present" as const },
      { role: "after" as const, revision: input.after, claim: "defect-absent" as const },
    ];
    for (const end of ends) {
      input.onPhase?.("prepare", listed.ref);
      const stop = stopped();
      const tree: ValidationTree = stop ? { ok: false, role: end.role, commit: commits[end.role], code: stop.code, reason: stop.reason } : endTree(listed, input.workspacePath, end.role, end.revision, workDir, env);
      records[end.role] = await validateProposal(input.workspacePath, listed, {
        workDir,
        env,
        home: input.home,
        ...(input.now ? { now: input.now } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ask: { origin: "request", claim: end.claim, role: end.role, commit: tree.commit ?? commits[end.role], runDir: listed.runDir },
        tree,
        deadlineAt: Date.now() + deadline.remainingMs(),
        stopped,
        ceiling: budgets.ceiling,
        ...(input.environment ? { environment: input.environment } : {}),
        ...(input.runTest ? { runTest: input.runTest } : {}),
        ...(input.onPhase ? { onPhase: input.onPhase } : {}),
      });
    }
  } finally {
    deadline.stop();
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    try {
      fs.rmdirSync(path.dirname(workDir));
    } catch {
      // Another check still works there, or it is already gone.
    }
  }
  const before = records.before!;
  const after = records.after!;
  // The outcome of this check is its own pair: the section derives the same from the attempts the run recorded.
  const outcome = patchOutcome(listed.proposal, [before.attempt, after.attempt]);
  return {
    ok: true,
    ref: listed.ref,
    before: { revision: input.before, commit: before.attempt.tree.commit },
    after: { revision: input.after, commit: after.attempt.tree.commit },
    records: { before, after },
    outcome,
  };
}
