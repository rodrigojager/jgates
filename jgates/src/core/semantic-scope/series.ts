// A dependent series: one base and ordered local Git references after it (base → A → B → C). Every reference is
// resolved to its commit once, before anything runs, and every later step works on those commits, so a branch tip that
// moves meanwhile changes nothing of a started series. A series is committed work only: uncommitted changes are left
// out, and the resolution says so. Nothing here switches a branch, fetches, or touches the index or the working tree.
//
// Slices: n references give n step slices (each reference against the one before it) and, for n above one, one whole
// slice (the base against the last reference), so a single reference gives a single slice.
import { resolveComparisonBase } from "../snapshot/revision.js";
import { resolveCommit, runGit, workingTreeStatus, type GitContext } from "../snapshot/git.js";
import { translator } from "../../i18n/index.js";
import type { ScopeBlocker, ScopeRequest, ScopeSeries, SeriesSlice } from "./types.js";

const t = translator("semantic-scope");

/** The most references a series takes: n steps and one whole slice each run once per method. */
export const MAX_SERIES_REFS = 20;

export type SeriesProblemCode = "SERIES_REF_UNRESOLVED" | "SERIES_REF_REPEATED" | "SERIES_NOT_ANCESTOR" | "SERIES_DIRTY_EXCLUDED";

/** Problems of a series that only inform: the series still runs. Every other code refuses it before any run. */
export const SERIES_WARNINGS: readonly SeriesProblemCode[] = ["SERIES_DIRTY_EXCLUDED"];

export interface SeriesProblem {
  code: SeriesProblemCode;
  /** The reference the problem is about, as the person typed it ("" for the working tree). */
  ref: string;
  message: string;
}

/** Where the git of a series runs: the repository context and the workspace folder. */
export interface SeriesGit {
  context: GitContext;
  dir: string;
  env?: NodeJS.ProcessEnv;
}

export interface SeriesResolutionResult {
  /** The base's commit (or the empty tree of a root comparison); null when it did not resolve. */
  base: string | null;
  commits: Array<{ ref: string; commit: string }>;
  /** Empty when any problem other than a warning was found: nothing of a refused series runs. */
  slices: SeriesSlice[];
  problems: SeriesProblem[];
}

const problem = (code: SeriesProblemCode, ref: string, params: Record<string, string> = {}): SeriesProblem => ({ code, ref, message: t(`scope_series_${code.toLowerCase()}`, { ref, ...params }) });

/** Whether `ancestor` is an ancestor of (or the same commit as) `commit`. */
function isAncestor(git: SeriesGit, ancestor: string, commit: string): boolean {
  if (!git.context.repository) return false;
  const r = runGit(git.context.git, ["merge-base", "--is-ancestor", ancestor, commit], git.dir, git.env ?? process.env);
  return r.status === 0;
}

/**
 * The commits and slices of a series. Unknown, repeated and unrelated references are problems found here, before
 * anything runs; a dirty working tree is a warning (the series reviews commits only).
 */
export function resolveSeries(git: SeriesGit, base: string, refs: readonly string[]): SeriesResolutionResult {
  const env = git.env ?? process.env;
  const problems: SeriesProblem[] = [];
  const comparison = resolveComparisonBase(git.context, git.dir, base, env);
  const baseRevision = comparison.ok ? comparison.revision : null;
  const baseCommit = baseRevision ? (baseRevision.kind === "commit" ? baseRevision.commit : baseRevision.tree) : null;
  if (!baseCommit) problems.push(problem("SERIES_REF_UNRESOLVED", base));
  const commits: Array<{ ref: string; commit: string }> = [];
  const seenRefs = new Set<string>();
  const seenCommits = new Set<string>(baseCommit ? [baseCommit] : []);
  let previous: { ref: string; commit: string | null } = { ref: base, commit: baseRevision?.kind === "commit" ? baseRevision.commit : null };
  for (const raw of refs) {
    const ref = raw.trim();
    if (seenRefs.has(ref)) {
      problems.push(problem("SERIES_REF_REPEATED", ref));
      continue;
    }
    seenRefs.add(ref);
    const commit = resolveCommit(git.context, git.dir, ref, env);
    if (!commit) {
      problems.push(problem("SERIES_REF_UNRESOLVED", ref));
      previous = { ref, commit: null };
      continue;
    }
    if (seenCommits.has(commit)) problems.push(problem("SERIES_REF_REPEATED", ref));
    else if (previous.commit && !isAncestor(git, previous.commit, commit)) problems.push(problem("SERIES_NOT_ANCESTOR", ref, { previous: previous.ref }));
    seenCommits.add(commit);
    commits.push({ ref, commit });
    previous = { ref, commit };
  }
  const status = git.context.repository ? workingTreeStatus(git.context, git.dir, env) : null;
  if (status?.dirty) problems.push(problem("SERIES_DIRTY_EXCLUDED", ""));
  const refused = problems.some((p) => !SERIES_WARNINGS.includes(p.code));
  if (refused || !baseCommit || commits.length === 0) return { base: baseCommit, commits, slices: [], problems };
  const slices: SeriesSlice[] = commits.map((c, index) => {
    const before = index === 0 ? { ref: base, commit: baseCommit } : (commits[index - 1] as { ref: string; commit: string });
    return { index, label: `${before.ref} → ${c.ref}`, base: before.commit, target: c.commit, kind: "step" as const };
  });
  const last = commits[commits.length - 1] as { ref: string; commit: string };
  if (commits.length > 1) slices.push({ index: commits.length, label: `${base} → ${last.ref}`, base: baseCommit, target: last.commit, kind: "whole" });
  return { base: baseCommit, commits, slices, problems };
}

/**
 * The scope request a series resolves as, with the series it found: an incremental comparison of the base commit with
 * the last commit (the whole series), committed work only. A request without a series comes back as it is.
 */
export function seriesScope(
  git: SeriesGit,
  request: ScopeRequest,
): { request: ScopeRequest; series: ScopeSeries | null; blockers: ScopeBlocker[]; warnings: ScopeBlocker[] } {
  const refs = request.series ?? [];
  if (refs.length === 0) return { request, series: null, blockers: [], warnings: [] };
  const { series: _series, ...rest } = request;
  const blockers: ScopeBlocker[] = [];
  const warnings: ScopeBlocker[] = [];
  const say = (code: string, params: Record<string, string | number> = {}): ScopeBlocker => ({ code, message: t(`scope_series_${code.toLowerCase()}`, params) });
  if (request.mode !== undefined && request.mode !== "incremental") blockers.push(say("SERIES_REQUIRES_INCREMENTAL", { mode: request.mode }));
  if (request.target) blockers.push(say("SERIES_WITH_TARGET", { ref: request.target }));
  if (refs.length > MAX_SERIES_REFS) blockers.push(say("SERIES_TOO_LONG", { count: refs.length, max: MAX_SERIES_REFS }));
  // Without a base or a repository the resolution blocks on its own (SCOPE_BASE_REQUIRED, SCOPE_REQUIRES_GIT).
  const plain: ScopeRequest = { ...rest, mode: "incremental", dirty: "none" };
  if (blockers.length > 0 || !request.base || !git.context.repository) return { request: plain, series: null, blockers, warnings };
  const resolved = resolveSeries(git, request.base, refs);
  for (const p of resolved.problems) (SERIES_WARNINGS.includes(p.code) ? warnings : blockers).push({ code: p.code, message: p.message });
  if (blockers.length > 0 || !resolved.base || resolved.slices.length === 0) return { request: plain, series: null, blockers, warnings };
  const last = resolved.commits[resolved.commits.length - 1] as { ref: string; commit: string };
  return {
    request: { ...plain, base: resolved.base, target: last.commit },
    series: { base: resolved.base, baseRef: request.base, commits: resolved.commits, slices: resolved.slices },
    blockers,
    warnings,
  };
}

/** The scope one slice of a series runs with: an ordinary incremental comparison of the slice's two commits. */
export function sliceScope(request: ScopeRequest, slice: SeriesSlice): ScopeRequest {
  const { series: _series, ...rest } = request;
  return { ...rest, mode: "incremental", base: slice.base, target: slice.target, dirty: "none" };
}
