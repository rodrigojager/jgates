// What one run analyzed. Before the steps start, the run records the Git state of the workspace (HEAD, branch, tracked and
// untracked changes, dirty) and the input manifest of the folder the steps read: the workspace itself, or, for
// another commit, a snapshot written in JGATES_HOME/workspaces/<id>/snapshots/<runId>. After the steps, the manifest
// is taken again: when an analyzed file changed, the result is stale and is attributed to no state.
import fs from "node:fs";
import path from "node:path";
import { translator } from "../../i18n/index.js";
import type { Decision } from "../contract/index.js";
import type { Plan } from "../plan/types.js";
import { analysisIdentity, buildProvenance, hashesOfPlan, snapshotIdentity, type AnalysisHashes, type Provenance, type WaiversProvenance } from "../provenance/index.js";
import {
  diffInputs,
  gitContext,
  gitFiles,
  guardRefusalOf,
  inputsTraceable,
  materializeRevision,
  normalizeOutputPath,
  removeSnapshot,
  snapshotsDir,
  takeInputManifest,
  workingTreeStatus,
  type CommitSnapshot,
  type GitContext,
  type InputChanges,
  type InputManifest,
  type InputReadError,
  type RevisionRef,
  type WorkingTreeStatus,
} from "../snapshot/index.js";

export type AnalysisTarget = "directory" | "working-tree" | "commit";
export type ApprovalCode = "COMMIT_APPROVED" | "DECISION_NOT_PASSED" | "DIRTY_WORKING_TREE" | "INPUTS_CHANGED" | "INPUTS_UNTRACEABLE" | "INPUTS_UNREADABLE" | "INPUTS_NOT_MATERIALIZED" | "NO_COMMIT";

/** The `analyzed` block of result.json ($defs.analyzed). */
export interface AnalyzedState {
  target: AnalysisTarget;
  /** Folder the steps read: the workspace, or the snapshot of the commit. */
  path: string;
  /** The analyzed state had changes that are not in the commit (null without Git). */
  dirty: boolean | null;
  snapshot: {
    id: string;
    kind: "in-place" | "git-commit";
    commit: string | null;
    tree: string | null;
    path: string;
    /** The snapshot folder was removed after the run (JGATES_KEEP_SNAPSHOTS=1 keeps it). */
    removed: boolean;
    notMaterialized: Array<{ path: string; kind: string }>;
  };
  git: {
    available: boolean;
    repository: boolean;
    /** HEAD of the user's work tree when the run started. */
    head: string | null;
    branch: string | null;
    base: string | null;
    /** Changes of the work tree included in the analysis (in-place runs only). */
    changes: { tracked: Array<{ path: string; status: string }>; untracked: string[]; truncated: boolean } | null;
  };
  inputs: {
    hash: string;
    files: number;
    bytes: number;
    truncated: boolean;
    excluded: string[];
    lfsPointers: string[];
    unreadable?: InputReadError[];
    unenumerated?: InputReadError[];
    /** The manifest was taken again after the steps. */
    verified: boolean;
    after: string | null;
    changes: { added: string[]; modified: string[]; removed: string[] } | null;
  };
  /** An analyzed file changed during the run: the result belongs to no state. */
  stale: boolean;
  hashes: AnalysisHashes | null;
  identity: string;
  approval: { commit: string | null; approved: boolean; code: ApprovalCode; message: string };
}

export interface AnalysisRequest {
  workspacePath: string;
  home: string;
  workspaceId: string;
  runId: string;
  env: NodeJS.ProcessEnv;
  /** Commit to analyze in a snapshot (the plan's scope.head, already resolved); absent: the folder as it is. */
  head?: string | null;
  revision?: RevisionRef;
  overlay?: ReadonlyMap<string, Buffer>;
  base?: string | null;
  /** Workspace-relative paths the plan declares as written by the tools (outputs, never inputs). */
  outputs?: string[];
}

export interface PreparedAnalysis {
  request: AnalysisRequest;
  target: AnalysisTarget;
  path: string;
  git: GitContext;
  status: WorkingTreeStatus | null;
  snapshot: CommitSnapshot | null;
  before: InputManifest;
  removed: boolean;
}

const LEGACY_ANNOTATED_WRITES = new Map([
  [".quality/scopes (until the projection root is configurable)", ".quality/scopes"],
]);

/** Outputs a plan declares in the workspace (items' unavoidable workspace writes). */
export function planOutputs(plan: Plan | undefined): string[] {
  if (!plan) return [];
  const out = new Set<string>();
  for (const item of [...plan.groups.willRun, ...plan.groups.notApplicableOrDisabled]) for (const w of item.effects.workspaceWrites) {
    const output = normalizeOutputPath(LEGACY_ANNOTATED_WRITES.get(w) ?? w);
    if (output && output !== ".") out.add(output);
  }
  return [...out].sort();
}

function manifestOf(dir: string, git: GitContext | null, env: NodeJS.ProcessEnv, outputs: string[]): InputManifest {
  return takeInputManifest(dir, { files: git ? gitFiles(git, dir, env) : null, exclude: outputs });
}

/** Walk one overlay path without following links out of the snapshot. */
function writeOverlay(root: string, overlay: ReadonlyMap<string, Buffer>): void {
  for (const [file, contents] of overlay) {
    const parts = file.replace(/\\/g, "/").split("/");
    if (parts.some((part) => !part || part === "." || part === ".." || /[:~]/.test(part) || /[. ]$/.test(part) || part.toLowerCase() === ".git")) {
      throw new Error(file);
    }
    const name = parts.pop()!;
    let dir = root;
    for (const part of parts) {
      dir = path.join(dir, part);
      const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (entry && !entry.isDirectory()) throw new Error(file);
      if (!entry) fs.mkdirSync(dir, { mode: 0o700 });
    }
    const target = path.join(dir, name);
    const entry = fs.lstatSync(target, { throwIfNoEntry: false });
    if (entry && !entry.isFile()) throw new Error(file);
    fs.writeFileSync(target, contents, { mode: 0o600 });
  }
}

/**
 * Records the state the run is about to analyze. For a commit, writes its snapshot in the data folder first (throws
 * SnapshotError when Git cannot); the user's work tree, index and HEAD are never touched.
 */
export function prepareAnalysis(request: AnalysisRequest): PreparedAnalysis {
  const { workspacePath, env } = request;
  const outputs = request.outputs ?? [];
  const git = gitContext(workspacePath, env);
  const revision = request.revision ?? (request.head ? { kind: "commit", commit: request.head } as const : null);
  if (revision) {
    const dest = path.join(snapshotsDir(request.home, request.workspaceId), request.runId);
    const snapshot = materializeRevision(git, revision, dest, env);
    try {
      if (request.overlay) writeOverlay(snapshot.path, request.overlay);
      const before = manifestOf(snapshot.path, null, env, outputs);
      return { request, target: "commit", path: snapshot.path, git, status: null, snapshot, before, removed: false };
    } catch (error) {
      removeSnapshot(snapshot.path);
      throw error;
    }
  }
  const status = workingTreeStatus(git, workspacePath, env);
  const before = manifestOf(workspacePath, git.repository ? git : null, env, outputs);
  return { request, target: git.repository ? "working-tree" : "directory", path: workspacePath, git, status, snapshot: null, before, removed: false };
}

/** Takes the manifest again after the steps, keeping the snapshot when Compose cleanup still needs it. */
export function verifyInputs(prep: PreparedAnalysis, keepSnapshot = false): { after: InputManifest; changes: InputChanges } {
  const outputs = prep.request.outputs ?? [];
  const after = manifestOf(prep.path, prep.snapshot ? null : prep.git.repository ? prep.git : null, prep.request.env, outputs);
  const changes = diffInputs(prep.before, after);
  if (prep.snapshot && !keepSnapshot && prep.request.env.JGATES_KEEP_SNAPSHOTS !== "1") {
    removeSnapshot(prep.snapshot.path);
    prep.removed = true;
  }
  return { after, changes };
}

export interface DescribeInput {
  verified: { after: InputManifest; changes: InputChanges } | null;
  decision: Decision;
  plan?: Plan;
  planSource?: string;
  version: string;
  now: Date;
  /** The waivers in force for the run, recorded in the provenance (outside the identity). */
  waivers?: WaiversProvenance | null;
}

function mergeReadErrors(before: InputReadError[], after: InputReadError[] = []): InputReadError[] {
  return [...new Map([...before, ...after].map((error) => [JSON.stringify([error.path, error.code]), error])).values()];
}

/** The analyzed block and the provenance of the result, for the decision taken. */
export function describeAnalysis(prep: PreparedAnalysis, input: DescribeInput): { analyzed: AnalyzedState; provenance: Provenance } {
  const t = translator("analysis");
  const { git, status, snapshot, before } = prep;
  const repo = git.repository ? git : null;
  const commit = snapshot ? snapshot.commit : (repo?.head ?? null);
  const dirty = snapshot ? false : status ? status.dirty : null;
  const after = input.verified?.after;
  const unreadable = mergeReadErrors(before.unreadable, after?.unreadable);
  const unenumerated = mergeReadErrors(before.unenumerated, after?.unenumerated);
  const unreadablePaths = [...new Set([...unreadable, ...unenumerated].map((error) => error.path))].sort();
  const lfsPaths = [...new Set([...before.lfsPointers, ...(after?.lfsPointers ?? [])])].sort();
  const traceable = inputsTraceable(before) && (!after || inputsTraceable(after));
  const snapshotId = snapshotIdentity({
    kind: snapshot ? "git-commit" : "in-place",
    commit,
    tree: snapshot?.tree ?? null,
    dirty,
    inputsHash: before.hash,
    traceable,
  });
  const hashes = input.plan ? hashesOfPlan(input.plan) : null;
  const identity = analysisIdentity(snapshotId, hashes, input.plan?.scope ?? null);
  const changes = input.verified?.changes ?? null;
  const stale = changes?.changed === true;
  const changedCount = changes ? changes.added.length + changes.modified.length + changes.removed.length : 0;
  const localChanges = status ? status.tracked.length + status.untracked.length : 0;

  let code: ApprovalCode;
  let message: string;
  if (stale) {
    code = "INPUTS_CHANGED";
    message = t("analysis_approval_stale", { count: changedCount });
  } else if (before.truncated || after?.truncated) {
    code = "INPUTS_UNTRACEABLE";
    message = t("analysis_approval_untraceable", { count: before.files });
  } else if (unreadablePaths.length > 0) {
    code = "INPUTS_UNREADABLE";
    message = t("analysis_approval_unreadable", { paths: unreadablePaths.slice(0, 10).join(", ") });
  } else if (lfsPaths.length > 0) {
    code = "INPUTS_NOT_MATERIALIZED";
    message = t("analysis_approval_not_materialized", { paths: lfsPaths.slice(0, 10).join(", ") });
  } else if (dirty === true) {
    code = "DIRTY_WORKING_TREE";
    message = commit ? t("analysis_approval_dirty", { count: localChanges, commit }) : t("analysis_approval_dirty_unborn", { count: localChanges });
  } else if (commit === null) {
    code = "NO_COMMIT";
    const problem = !git.repository && git.available ? git.problem : undefined;
    const refused = guardRefusalOf(git);
    message = !git.available
      ? t("analysis_approval_no_git")
      : git.repository
        ? t("analysis_approval_unborn")
        : problem?.code === "UNSAFE_REPOSITORY" && problem.fix
          ? t("analysis_approval_unsafe_repository", { detail: problem.message, fix: problem.fix })
          : refused
            ? t("analysis_approval_git_refused", { detail: refused.message, fix: refused.fix ?? "" })
            : problem
              ? t("analysis_approval_git_error", { detail: problem.message })
              : t("analysis_approval_not_repository");
  } else if (input.decision !== "passed") {
    code = "DECISION_NOT_PASSED";
    message = t("analysis_approval_not_passed", { decision: t(`analysis_decision_${input.decision}`), commit });
  } else {
    code = "COMMIT_APPROVED";
    message = t(snapshot ? "analysis_approval_snapshot" : "analysis_approval_commit", { commit });
  }

  const analyzed: AnalyzedState = {
    target: prep.target,
    path: prep.path,
    dirty,
    snapshot: {
      id: snapshotId,
      kind: snapshot ? "git-commit" : "in-place",
      commit,
      tree: snapshot?.tree ?? null,
      path: prep.path,
      removed: prep.removed,
      notMaterialized: [
        ...(snapshot?.notMaterialized ?? []).map((n) => ({ ...n })),
        ...lfsPaths.map((file) => ({ path: file, kind: "lfs-pointer" })),
      ],
    },
    git: {
      available: git.available,
      repository: git.repository,
      head: repo?.head ?? null,
      branch: repo?.branch ?? null,
      base: prep.request.base ?? null,
      changes: status ? { tracked: status.tracked, untracked: status.untracked, truncated: status.truncated } : null,
    },
    inputs: {
      hash: before.hash,
      files: before.files,
      bytes: before.bytes,
      truncated: before.truncated,
      excluded: before.excluded,
      lfsPointers: before.lfsPointers,
      unreadable,
      unenumerated,
      verified: input.verified !== null,
      after: input.verified?.after.hash ?? null,
      changes: changes ? { added: changes.added, modified: changes.modified, removed: changes.removed } : null,
    },
    stale,
    hashes,
    identity,
    approval: { commit, approved: code === "COMMIT_APPROVED", code, message },
  };
  const provenance = buildProvenance({
    version: input.version,
    generatedAt: input.now,
    sourceCommit: commit,
    plan: input.plan ? { hash: input.plan.planHash, source: input.planSource ?? "built", file: "plan.json" } : null,
    identity,
    snapshot: snapshotId,
    hashes,
    container: input.plan?.inputs.container ?? null,
    waivers: input.waivers ?? null,
  });
  return { analyzed, provenance };
}
