// Read-only Git queries about the workspace, to record what a run really analyzed. Nothing here
// writes in the user's repository: no checkout, no reset, no index refresh (GIT_OPTIONAL_LOCKS=0), and the snapshot
// of another commit is materialized through a private index file in the data folder (see materialize.ts).
// Every git process started on a user's repository goes through runGit, runGitAsync, runGitInput or runGitBytes, which
// apply the guard of git-guard.ts on every call: no program the repository names is ever started.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { translator } from "../../i18n/index.js";
import { findOnPath } from "../bridge/index.js";
import { GitGuardError, guardArgs, guardEnv, prepareGuardedCall, prepareGuardedCallSync, readGuardRefusal, type GitRefusal, type GitRefusalCode } from "./git-guard.js";

const MAX_BUFFER = 512 * 1024 * 1024;

/** The git executable: JGATES_GIT (absolute path or name) or `git` on the PATH. */
export function resolveGit(env: NodeJS.ProcessEnv = process.env): string | null {
  return findOnPath(env.JGATES_GIT && env.JGATES_GIT.trim() !== "" ? env.JGATES_GIT : "git", env);
}

export interface GitCall {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** What a refused call answers: no status, and the reason (its code first) as git's own fatal line. */
function refused(error: GitGuardError): GitCall {
  return { status: null, stdout: "", stderr: `fatal: ${error.message}\n` };
}

/**
 * Where the local server keeps the answers of read-only Git questions (core/engine/facts.ts, ADR-0010): inside one of its
 * scopes a read is answered from the cache, or throws the cache's pending marker while it is probed asynchronously.
 * Outside a scope it returns undefined and Git runs as it always did.
 */
export interface GitReadCache {
  readSync(key: string, probe: () => Promise<GitCall>): GitCall | undefined;
}

let readCache: GitReadCache | null = null;

/** Installs (or removes) the read cache; only core/engine/facts.ts calls it. */
export function setGitReadCache(cache: GitReadCache | null): void {
  readCache = cache;
}

/** The Git commands that only read and whose answer is small: the only ones a cached answer may stand for. */
const READ_VERBS = new Set(["rev-parse", "symbolic-ref", "status"]);

function verbOf(args: readonly string[]): string | undefined {
  let i = 0;
  while (args[i] === "-c" && i + 1 < args.length) i += 2;
  return args[i];
}

/**
 * Runs git without a shell, guarded (git-guard.ts): the redirecting variables removed, optional locks off, every program
 * the repository names neutralized. A refused call has no status and the reason in stderr; a caller's `-c` for a guarded
 * key throws GIT_GUARD_OVERRIDE.
 */
export function runGit(git: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, extra: Record<string, string> = {}): GitCall {
  guardArgs(args);
  if (readCache && Object.keys(extra).length === 0 && READ_VERBS.has(verbOf(args) ?? "")) {
    const served = readCache.readSync(JSON.stringify(["git", git, path.resolve(cwd), ...args]), () => runGitAsync(git, args, cwd, env));
    if (served) return served;
  }
  const call = prepareGuardedCallSync(git, args, cwd, env, extra);
  if (!call.ok) return refused(call.error);
  const r = spawnSync(git, call.args, {
    cwd,
    env: call.env,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
  });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? "", stderr: r.error ? r.error.message : (r.stderr ?? "") };
}

/** runGit for a command that reads its standard input (`input`), with the same guard. */
export function runGitInput(git: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, input: string | Buffer): GitCall {
  const call = prepareGuardedCallSync(git, args, cwd, env, {});
  if (!call.ok) return refused(call.error);
  const r = spawnSync(git, call.args, {
    cwd,
    env: call.env,
    input,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
  });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? "", stderr: r.error ? r.error.message : (r.stderr ?? "") };
}

/** The answer of runGitBytes: the standard output as git wrote it, byte for byte. */
export interface GitBytesCall {
  status: number | null;
  stdout: Buffer;
  stderr: string;
}

/**
 * runGitInput for a command whose answer holds file content (`cat-file blob`, `cat-file --batch`): the standard output
 * is kept as bytes, never decoded. `input` is optional. The same guard.
 */
export function runGitBytes(git: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string | Buffer): GitBytesCall {
  const call = prepareGuardedCallSync(git, args, cwd, env, {});
  if (!call.ok) return { ...refused(call.error), stdout: Buffer.alloc(0) };
  const r = spawnSync(git, call.args, {
    cwd,
    env: call.env,
    ...(input === undefined ? {} : { input }),
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
  });
  return { status: r.error ? null : r.status, stdout: Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.alloc(0), stderr: r.error ? r.error.message : (r.stderr?.toString("utf8") ?? "") };
}

/**
 * What the repository and the user set for `key` (the value git would use, the last one), leaving out the guard's own
 * values: for a caller that must know the real setting, such as the hooks path. null when nothing sets it. Throws
 * GIT_GUARD_UNREADABLE when git cannot read the configuration.
 */
export function readRepositoryConfig(git: string, cwd: string, env: NodeJS.ProcessEnv, key: string): string | null {
  if (key.startsWith("-")) throw new GitGuardError("GIT_GUARD_OVERRIDE", `${key} is not a configuration key`);
  const r = spawnSync(git, ["config", "--show-scope", "-z", "--get-all", key], { cwd, env: guardEnv(env), encoding: "utf8", maxBuffer: MAX_BUFFER, windowsHide: true, timeout: 30_000 });
  if (!r.error && r.status === 1 && (r.stdout ?? "") === "") return null;
  const out = r.stdout ?? "";
  if (r.error || r.status !== 0 || !out.endsWith("\0")) {
    throw new GitGuardError("GIT_GUARD_UNREADABLE", `${key} could not be read: ${r.error ? r.error.message : (r.stderr ?? "").trim() || `exit ${r.status}`}`);
  }
  const parts = out.slice(0, -1).split("\0");
  if (parts.length % 2 !== 0) throw new GitGuardError("GIT_GUARD_UNREADABLE", `${key} was read only in part`);
  let value: string | null = null;
  for (let i = 0; i < parts.length; i += 2) {
    if (parts[i] !== "command") value = parts[i + 1]!;
  }
  return value;
}

/** Largest answer runGitAsync keeps (its callers ask small questions). */
const ASYNC_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * runGit without blocking the event loop, for the local server: the same environment, plus a time limit after which
 * Git is stopped and the answer has no status (as when it could not start).
 */
export function runGitAsync(git: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, extra: Record<string, string> = {}, timeoutMs = 30_000): Promise<GitCall> {
  return prepareGuardedCall(git, args, cwd, env, extra, timeoutMs).then((call) => (call.ok ? spawnGuarded(git, call.args, cwd, call.env, args, timeoutMs) : refused(call.error)));
}

function spawnGuarded(git: string, guardedArgs: string[], cwd: string, guardedEnv: NodeJS.ProcessEnv, args: string[], timeoutMs: number): Promise<GitCall> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let size = 0;
    let settled = false;
    const done = (call: GitCall): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(call);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(git, guardedArgs, { cwd, env: guardedEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ status: null, stdout: "", stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      done({ status: null, stdout, stderr: `git ${verbOf(args) ?? ""} did not answer within ${timeoutMs} ms` });
    }, timeoutMs);
    const take = (chunk: string, into: "out" | "err"): void => {
      size += chunk.length;
      if (size > ASYNC_MAX_BUFFER) {
        child.kill();
        done({ status: null, stdout, stderr: "git printed more than the answer may hold" });
        return;
      }
      if (into === "out") stdout += chunk;
      else stderr += chunk;
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => take(chunk, "out"));
    child.stderr?.on("data", (chunk: string) => take(chunk, "err"));
    child.on("error", (error) => done({ status: null, stdout, stderr: error.message }));
    child.on("close", (code) => done({ status: code, stdout, stderr }));
  });
}

/**
 * Why Git refused a folder that holds a repository: an ownership it does not trust (safe.directory), a refusal of the
 * guard (git-guard.ts: a foreign work tree, a git too old, a configuration it cannot read), or another error.
 * UNSAFE_REPOSITORY: `fix` is the command Git itself suggests, when it suggests one. A guard refusal: `message` and
 * `fix` are sentences in the person's language, the reason and the next step.
 */
export interface GitProblem {
  code: "UNSAFE_REPOSITORY" | "GIT_ERROR" | GitRefusalCode;
  message: string;
  fix: string | null;
}

export type GitContext =
  | { available: false; repository: false; git: null }
  | { available: true; repository: false; git: string; problem?: GitProblem }
  | {
      available: true;
      repository: true;
      git: string;
      /** Root of the work tree. */
      toplevel: string;
      /** The workspace inside the work tree ("" at the root, otherwise "sub/dir/"). */
      prefix: string;
      /** Commit checked out (null on an unborn branch). */
      head: string | null;
      /** Branch name (null when detached). */
      branch: string | null;
    };

/** What Git knows about the folder: whether it is in a work tree, its root, HEAD and branch. */
export function gitContext(dir: string, env: NodeJS.ProcessEnv = process.env): GitContext {
  const git = resolveGit(env);
  if (!git) return { available: false, repository: false, git: null };
  const top = runGit(git, ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--show-prefix"], dir, env);
  const lines = top.stdout.split(/\r?\n/);
  if (top.status !== 0 || lines[0] !== "true") {
    const problem = top.status !== 0 ? gitProblem(top.stderr, dir) : null;
    return problem ? { available: true, repository: false, git, problem } : { available: true, repository: false, git };
  }
  const head = runGit(git, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], dir, env);
  const branch = runGit(git, ["symbolic-ref", "--quiet", "--short", "HEAD"], dir, env);
  return {
    available: true,
    repository: true,
    git,
    toplevel: lines[1] ?? dir,
    prefix: lines[2] ?? "",
    head: head.status === 0 && head.stdout.trim() !== "" ? head.stdout.trim() : null,
    branch: branch.status === 0 && branch.stdout.trim() !== "" ? branch.stdout.trim() : null,
  };
}

/** True when `dir` or one of its parents holds a `.git` entry (a folder, or the file of a worktree or submodule). */
function insideRepository(dir: string): boolean {
  let current = path.resolve(dir);
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(current, ".git"))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return false;
}

/**
 * Tells a folder without a repository from a repository Git refused, whatever the language of Git's messages: the
 * safe.directory hint is a command and is never translated, and a refused folder still has its `.git` entry. A refusal
 * of the guard becomes a blocker with its reason and its next step in the person's language (refusalProblem).
 */
export function gitProblem(stderr: string, dir: string): GitProblem | null {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  const fix = lines.find((l) => /^git config .*safe\.directory\s/.test(l)) ?? null;
  const first = (lines[0] ?? "").replace(/^fatal:\s*/, "");
  if (fix) return { code: "UNSAFE_REPOSITORY", message: first, fix };
  if (!insideRepository(dir)) return null;
  const refusal = readGuardRefusal(first);
  if (refusal) return refusalProblem(refusal, dir);
  return first ? { code: "GIT_ERROR", message: first, fix: null } : null;
}

/** The text of a guard refusal, in the language of the process (i18n/git.<locale>.json). */
function refusalProblem(refusal: GitRefusal, dir: string): GitProblem {
  const t = translator("git");
  switch (refusal.code) {
    case "GIT_FOREIGN_WORKTREE": {
      const root = refusal.root ?? dir;
      return {
        code: refusal.code,
        message: t("git_refused_foreign_worktree", { root, worktree: refusal.worktree ?? refusal.reason }),
        fix: t("git_refused_foreign_worktree_fix", { root }),
      };
    }
    case "GIT_TOO_OLD":
      return {
        code: refusal.code,
        message: refusal.version ? t("git_refused_too_old", { version: refusal.version }) : t("git_refused_too_old_unknown"),
        fix: t("git_refused_too_old_fix"),
      };
    case "GIT_GUARD_UNREADABLE":
      return { code: refusal.code, message: t("git_refused_unreadable", { detail: refusal.reason }), fix: t("git_refused_unreadable_fix", { dir }) };
  }
}

/** The guard's refusal of the folder's repository (gitProblem), or null when git did not refuse it or refused it otherwise. */
export function guardRefusalOf(context: GitContext): GitProblem | null {
  if (context.repository || !context.available || !context.problem) return null;
  const code = context.problem.code;
  return code === "GIT_FOREIGN_WORKTREE" || code === "GIT_TOO_OLD" || code === "GIT_GUARD_UNREADABLE" ? context.problem : null;
}

/** Resolves a reference to a full commit id, or null when it names no commit. Never reads an option from the ref. */
export function resolveCommit(context: GitContext, dir: string, ref: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!context.repository || ref.trim() === "" || ref.startsWith("-")) return null;
  const r = runGit(context.git, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], dir, env);
  const sha = r.stdout.trim();
  return r.status === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

export interface TrackedChange {
  /** Relative to the workspace, forward slashes. */
  path: string;
  /** Porcelain XY code (index, work tree), for example " M", "A ", "D ". */
  status: string;
}

export interface WorkingTreeStatus {
  dirty: boolean;
  tracked: TrackedChange[];
  untracked: string[];
  truncated: boolean;
}

export const STATUS_LIMIT = 10_000;

const stripPrefix = (prefix: string, p: string): string | null => (prefix === "" ? p : p.startsWith(prefix) ? p.slice(prefix.length) : null);

/**
 * Changes of the work tree inside the workspace: tracked files changed (staged or not) and untracked files that are
 * not ignored (those are part of what the run reads). Ignored files are neither changes nor inputs.
 */
export function workingTreeStatus(context: GitContext, dir: string, env: NodeJS.ProcessEnv = process.env, limit: number = STATUS_LIMIT): WorkingTreeStatus | null {
  if (!context.repository) return null;
  const r = runGit(context.git, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--", "."], dir, env);
  if (r.status !== 0) return null;
  const tracked: TrackedChange[] = [];
  const untracked: string[] = [];
  let truncated = false;
  for (const entry of r.stdout.split("\0")) {
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    // Porcelain paths are relative to the repository root.
    const rel = stripPrefix(context.prefix, entry.slice(3));
    if (rel === null || rel === "") continue;
    if (tracked.length + untracked.length >= limit) {
      truncated = true;
      break;
    }
    if (code === "??") untracked.push(rel);
    else if (code !== "!!") tracked.push({ path: rel, status: code });
  }
  tracked.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  untracked.sort();
  return { dirty: tracked.length > 0 || untracked.length > 0, tracked, untracked, truncated };
}

/** Files Git would put in the workspace: tracked plus untracked that are not ignored (relative to dir). */
export function gitFiles(context: GitContext, dir: string, env: NodeJS.ProcessEnv = process.env): string[] | null {
  if (!context.repository) return null;
  const r = runGit(context.git, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], dir, env);
  if (r.status !== 0) return null;
  return [...new Set(r.stdout.split("\0").filter((p) => p !== ""))].sort();
}
