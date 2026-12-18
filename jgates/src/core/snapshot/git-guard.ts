// What makes a git process safe to start on a repository someone else wrote. A repository can name programs that git
// starts by itself, also during commands that only read: a file monitor, external diff, text conversion and content
// filters, merge drivers, hooks, transports, a pager. The guard keeps all of them from running. It covers a repository
// received with hostile settings already in it; it does not cover a process that rewrites those settings while JGates
// runs (such a process already has the user's rights).
//
// Every override travels in git's environment configuration (GIT_CONFIG_COUNT, GIT_CONFIG_KEY_n, GIT_CONFIG_VALUE_n),
// never in the repository and never as `-c`: a `-c` argument cannot carry every key safely (a subsection may hold `=`).
// The method follows upstream's safe-git wrapper (cloudflare/security-audit-skill), written anew for JGates.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Why the guard refused a git call. */
export type GitGuardCode = "GIT_GUARD_OVERRIDE" | "GIT_GUARD_UNREADABLE" | "GIT_FOREIGN_WORKTREE" | "GIT_TOO_OLD";

export class GitGuardError extends Error {
  constructor(
    readonly code: GitGuardCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "GitGuardError";
  }
}

/** Configuration that wins over the repository's on every call. */
export const GUARD_CONFIG: Readonly<Record<string, string>> = Object.freeze({
  "core.fsmonitor": "false",
  "core.hooksPath": os.devNull,
  "diff.external": "",
  "protocol.allow": "never",
  "core.pager": "cat",
});

/** Variables that would point git at another repository, index or work tree than the one asked for. */
const GIT_REDIRECTS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE"];

/** Inherited variables that would start a program or hide the configuration the guard reads. */
const GIT_REMOVED = ["GIT_CONFIG", "GIT_EXTERNAL_DIFF", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS", "GIT_ATTR_SOURCE"];

/**
 * The only inherited GIT_CONFIG_* variables kept: they choose which file git reads as the user's or the system's
 * configuration (a person's or a CI's safe.directory, for example). The guard reads the list those files give, with the
 * same variables, and overrides every driver it finds there.
 */
const GIT_CONFIG_KEPT = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"];

/** The only variables a caller of the host may add: the private index and work tree of a snapshot. */
const HOST_EXTRA = new Set(["GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_ATTR_NOSYSTEM"]);

type ConfigPair = readonly [key: string, value: string];

function appendConfig(env: NodeJS.ProcessEnv, pairs: readonly ConfigPair[]): NodeJS.ProcessEnv {
  let count = Number(env.GIT_CONFIG_COUNT ?? "0");
  if (!Number.isInteger(count) || count < 0) count = 0;
  const out: NodeJS.ProcessEnv = { ...env };
  for (const [key, value] of pairs) {
    out[`GIT_CONFIG_KEY_${count}`] = key;
    out[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  out.GIT_CONFIG_COUNT = String(count);
  return out;
}

/**
 * The environment of a guarded git process: redirecting and program-starting variables removed (every inherited
 * GIT_CONFIG_* too, except GIT_CONFIG_KEPT), no pager, no prompt, no optional locks, no lazy fetch, no allowed protocol,
 * and GUARD_CONFIG. `extra` may only hold GIT_INDEX_FILE, GIT_WORK_TREE and GIT_ATTR_NOSYSTEM; any other name is refused.
 */
export function guardEnv(env: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  for (const name of Object.keys(extra)) {
    if (!HOST_EXTRA.has(name)) throw new GitGuardError("GIT_GUARD_OVERRIDE", `${name} is not a variable the host may set for git`);
  }
  const clean: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if ((upper.startsWith("GIT_CONFIG_") && !GIT_CONFIG_KEPT.includes(upper)) || GIT_REMOVED.includes(upper) || GIT_REDIRECTS.includes(upper)) continue;
    clean[name] = value;
  }
  const base: NodeJS.ProcessEnv = {
    ...clean,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    ...extra,
  };
  return appendConfig(base, Object.entries(GUARD_CONFIG));
}

/** The commands whose output may run a diff driver: they get no external diff, no text conversion and no color. */
const DIFF_VERBS = new Set(["diff", "show", "log"]);
const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color"];
/** Arguments that would turn back on what DIFF_FLAGS turn off. */
const DIFF_REENABLERS = new Set(["--ext-diff", "--textconv"]);
/**
 * The commands that compare the work tree and would start a git inside each submodule to see whether its work tree
 * changed. That git reads the submodule's own configuration, whose drivers the guard never read: they get
 * SUBMODULE_FLAGS, which still report a submodule whose recorded commit changed.
 */
const WORKTREE_VERBS = new Set(["status", "diff", "diff-files", "diff-index"]);
const SUBMODULE_FLAGS = ["--ignore-submodules=dirty"];
/** Arguments that would look into a submodule's work tree again. */
const SUBMODULE_REENABLERS = new Set(["--ignore-submodules=none", "--ignore-submodules=untracked"]);

/** Global options of git that take their value in the next argument. */
const GLOBAL_WITH_VALUE = new Set(["-C", "-c", "--config-env", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--list-cmds", "--attr-source"]);

/** True for a key the guard sets or overrides: a caller may not set it. Section and variable names are case-insensitive. */
function guardedKey(key: string): boolean {
  const parts = splitKey(key);
  if (!parts) return false;
  const plain = `${parts.section}.${parts.variable}`;
  if (parts.subsection === null && Object.keys(GUARD_CONFIG).some((k) => k.toLowerCase() === plain)) return true;
  return driverKind(parts) !== null;
}

/**
 * The arguments git receives: `--no-ext-diff --no-textconv --no-color` right after `diff`, `show` and `log`, and
 * `--ignore-submodules=dirty` right after `status`, `diff`, `diff-files` and `diff-index`. A caller's `-c` or
 * `--config-env` for a guarded key, `--ext-diff`/`--textconv` on those commands, or an `--ignore-submodules` that looks
 * into submodule work trees, throws GIT_GUARD_OVERRIDE.
 */
export function guardArgs(args: readonly string[]): string[] {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) {
    const arg = args[i]!;
    let setting: string | null = null;
    if (arg === "-c" || arg === "--config-env") setting = args[i + 1] ?? "";
    else if (arg.startsWith("-c") && arg.length > 2) setting = arg.slice(2);
    else if (arg.startsWith("--config-env=")) setting = arg.slice("--config-env=".length);
    if (setting !== null) {
      const key = setting.split("=", 1)[0] ?? "";
      if (guardedKey(key)) throw new GitGuardError("GIT_GUARD_OVERRIDE", `a caller may not set ${key}`);
    }
    i += GLOBAL_WITH_VALUE.has(arg) ? 2 : 1;
  }
  const verb = args[i];
  if (verb === undefined) return [...args];
  const diff = DIFF_VERBS.has(verb);
  const worktree = WORKTREE_VERBS.has(verb);
  if (!diff && !worktree) return [...args];
  const rest = args.slice(i + 1);
  const end = rest.indexOf("--");
  for (const a of end < 0 ? rest : rest.slice(0, end)) {
    if ((diff && DIFF_REENABLERS.has(a)) || (worktree && SUBMODULE_REENABLERS.has(a))) {
      throw new GitGuardError("GIT_GUARD_OVERRIDE", `a caller may not pass ${a} to git ${verb}`);
    }
  }
  return [...args.slice(0, i + 1), ...(diff ? DIFF_FLAGS : []), ...(worktree ? SUBMODULE_FLAGS : []), ...rest];
}

/** One line of `git config --list -z --show-scope --show-origin`. */
export interface ConfigEntry {
  scope: string;
  /** As git printed it: `file:<path>`, `command line:`, `blob:<id>`... */
  origin: string;
  /** As git printed it: section and variable in lower case, the subsection as written. */
  key: string;
  /** null for a key written without a value. */
  value: string | null;
}

/** Parses the list; null when it is cut (it must end with a NUL and hold whole entries). */
export function parseConfigList(stdout: string): ConfigEntry[] | null {
  if (stdout === "") return [];
  if (!stdout.endsWith("\0")) return null;
  const parts = stdout.slice(0, -1).split("\0");
  if (parts.length % 3 !== 0) return null;
  const entries: ConfigEntry[] = [];
  for (let i = 0; i < parts.length; i += 3) {
    const scope = parts[i]!;
    const origin = parts[i + 1]!;
    const item = parts[i + 2]!;
    const nl = item.indexOf("\n");
    const key = nl < 0 ? item : item.slice(0, nl);
    if (key === "" || !key.includes(".")) return null;
    entries.push({ scope, origin, key, value: nl < 0 ? null : item.slice(nl + 1) });
  }
  return entries;
}

function splitKey(key: string): { section: string; subsection: string | null; variable: string } | null {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  if (first <= 0 || last === key.length - 1) return null;
  return {
    section: key.slice(0, first).toLowerCase(),
    subsection: first === last ? null : key.slice(first + 1, last),
    variable: key.slice(last + 1).toLowerCase(),
  };
}

type DriverKind = "filter" | "diff" | "merge" | "signature";

function driverKind(parts: { section: string; subsection: string | null; variable: string }): DriverKind | null {
  const { section, subsection, variable } = parts;
  if (section === "filter" && subsection !== null && ["clean", "smudge", "process", "required"].includes(variable)) return "filter";
  if (section === "diff" && subsection !== null && (variable === "textconv" || variable === "command")) return "diff";
  if (section === "merge" && subsection !== null && variable === "driver") return "merge";
  if (section === "gpg" && variable === "program") return "signature";
  if (section === "log" && subsection === null && variable === "showsignature") return "signature";
  return null;
}

/**
 * The overrides that neutralize every driver the list names: each content filter (clean, smudge, process emptied, not
 * required), each diff driver (text conversion and command emptied), each merge driver (emptied), and, when a signature
 * program or `log.showSignature` is set, signatures not shown. An empty command makes git run nothing.
 */
export function driverOverrides(configList: readonly ConfigEntry[]): [string, string][] {
  const out: [string, string][] = [];
  const seen = new Set<string>();
  const add = (key: string, value: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    out.push([key, value]);
  };
  for (const entry of configList) {
    const parts = splitKey(entry.key);
    if (!parts) continue;
    const kind = driverKind(parts);
    const name = parts.subsection ?? "";
    if (kind === "filter") {
      add(`filter.${name}.clean`, "");
      add(`filter.${name}.smudge`, "");
      add(`filter.${name}.process`, "");
      add(`filter.${name}.required`, "false");
    } else if (kind === "diff") {
      add(`diff.${name}.textconv`, "");
      add(`diff.${name}.command`, "");
    } else if (kind === "merge") {
      add(`merge.${name}.driver`, "");
    } else if (kind === "signature") {
      add("log.showSignature", "false");
    }
  }
  return out;
}

const samePath = (a: string, b: string): boolean => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** The file an origin names, absolute (a relative one is relative to `base`), or null for an origin that is no file. */
function originFile(origin: string, base: string): string | null {
  if (!origin.startsWith("file:")) return null;
  const file = origin.slice("file:".length);
  return file === "" ? null : path.resolve(base, file);
}

/**
 * The work tree the repository's `core.worktree` names when it is another directory than `repositoryRoot` (the folder
 * that holds the `.git` entry), or null. A relative value is relative to the folder of the file that sets it (the git
 * directory), as git reads it.
 */
export function foreignWorkTree(configList: readonly ConfigEntry[], repositoryRoot: string): { key: "core.worktree"; value: string; resolved: string } | null {
  let found: ConfigEntry | null = null;
  for (const entry of configList) {
    if (entry.scope !== "command" && entry.key.toLowerCase() === "core.worktree" && entry.value !== null) found = entry;
  }
  if (!found || found.value === null) return null;
  const file = originFile(found.origin, repositoryRoot);
  const resolved = path.resolve(file ? path.dirname(file) : repositoryRoot, found.value);
  if (samePath(realOrResolved(resolved), realOrResolved(repositoryRoot))) return null;
  return { key: "core.worktree", value: found.value, resolved };
}

export interface GitCapabilities {
  /** "2.48.1", or null when git did not answer. */
  version: string | null;
  /** Configuration through GIT_CONFIG_COUNT (git 2.31). */
  configEnv: boolean;
  /** GIT_NO_LAZY_FETCH honored across subprocesses (git 2.45). */
  noLazyFetch: boolean;
  /** Why the guard refuses this git (GIT_TOO_OLD), or null. */
  problem: string | null;
}

const capabilities = new Map<string, GitCapabilities>();

const atLeast = (v: number[], major: number, minor: number): boolean => (v[0]! > major) || (v[0] === major && v[1]! >= minor);

/** What the guard relies on, read once per git executable. */
export function gitCapabilities(git: string): GitCapabilities {
  const known = capabilities.get(git);
  if (known) return known;
  const r = spawnSync(git, ["version"], { encoding: "utf8", windowsHide: true, timeout: 30_000, env: guardEnv(process.env) });
  return capabilitiesFrom(git, r.error ?? null, r.status, r.stdout ?? "");
}

/** gitCapabilities without blocking: the version is read by a child process the event loop waits for. */
function gitCapabilitiesAsync(git: string): Promise<GitCapabilities> {
  const known = capabilities.get(git);
  if (known) return Promise.resolve(known);
  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    const finish = (error: Error | null, status: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(capabilitiesFrom(git, error, status, stdout));
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(git, ["version"], { env: guardEnv(process.env), windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch (error) {
      resolve(capabilitiesFrom(git, error instanceof Error ? error : new Error(String(error)), null, ""));
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error("git version did not answer within 30 s"), null);
    }, 30_000);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("error", (error) => finish(error, null));
    child.on("close", (code) => finish(null, code));
  });
}

function capabilitiesFrom(git: string, error: Error | null, status: number | null, stdout: string): GitCapabilities {
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(stdout);
  let result: GitCapabilities;
  if (error) {
    // A git that does not start runs nothing: the call itself fails the same way. Asked again next time.
    return { version: null, configEnv: false, noLazyFetch: false, problem: null };
  }
  if (status !== 0 || !match) {
    result = { version: null, configEnv: false, noLazyFetch: false, problem: `${git} did not report a version JGates can check` };
    capabilities.set(git, result);
  } else {
    const v = [Number(match[1]), Number(match[2]), Number(match[3] ?? "0")];
    const configEnv = atLeast(v, 2, 31);
    const noLazyFetch = atLeast(v, 2, 45);
    const version = v.join(".");
    result = {
      version,
      configEnv,
      noLazyFetch,
      problem: configEnv && noLazyFetch ? null : `git ${version} lacks ${configEnv ? "GIT_NO_LAZY_FETCH" : "configuration through the environment"}; JGates needs git 2.45 or later`,
    };
    capabilities.set(git, result);
  }
  return result;
}

/** The folder that holds the nearest `.git` entry at or above `dir` (a work tree root), or null. */
export function repositoryRootOf(dir: string): string | null {
  let current = path.resolve(dir);
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

interface FileStamp {
  file: string;
  size: number;
  mtimeMs: number;
}

interface ListedConfig {
  entries: ConfigEntry[];
  stamps: FileStamp[];
}

/** The driver list per folder git runs in (see listKey), with the size and time of every configuration file git reported. */
const configLists = new Map<string, ListedConfig>();

function stampOf(file: string): FileStamp | null {
  try {
    const s = fs.statSync(file);
    return { file, size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}

function stillFresh(listed: ListedConfig): boolean {
  return listed.stamps.every((s) => {
    const now = stampOf(s.file);
    return now !== null && now.size === s.size && now.mtimeMs === s.mtimeMs;
  });
}

const CONFIG_LIST_ARGS = ["config", "--list", "-z", "--show-scope", "--show-origin"];
const CONFIG_LIST_MAX = 16 * 1024 * 1024;

function listedFrom(status: number | null, stdout: string, stderr: string, cwd: string): ListedConfig | GitGuardError {
  if (status !== 0) return new GitGuardError("GIT_GUARD_UNREADABLE", `the repository configuration could not be read: ${stderr.trim() || `exit ${status}`}`);
  const entries = parseConfigList(stdout);
  if (!entries) return new GitGuardError("GIT_GUARD_UNREADABLE", "the repository configuration was read only in part");
  const base = repositoryRootOf(cwd) ?? path.resolve(cwd);
  const files = new Set<string>();
  for (const entry of entries) {
    const file = originFile(entry.origin, base);
    if (file) files.add(file);
  }
  const stamps: FileStamp[] = [];
  for (const file of files) {
    const stamp = stampOf(file);
    // A file git read but that cannot be stamped is read again on every call.
    stamps.push(stamp ?? { file, size: -1, mtimeMs: -1 });
  }
  return { entries, stamps };
}

/** One driver list per git, folder and the variables that locate the user's and the system's configuration. */
const listKey = (git: string, cwd: string, env: NodeJS.ProcessEnv): string =>
  JSON.stringify([git, path.resolve(cwd), env.HOME ?? null, env.USERPROFILE ?? null, env.XDG_CONFIG_HOME ?? null, ...GIT_CONFIG_KEPT.map((name) => env[name] ?? null)]);

function readConfigListSync(git: string, cwd: string, env: NodeJS.ProcessEnv): ListedConfig | GitGuardError {
  const key = listKey(git, cwd, env);
  const known = configLists.get(key);
  if (known && stillFresh(known)) return known;
  const r = spawnSync(git, CONFIG_LIST_ARGS, { cwd, env: guardEnv(env), encoding: "utf8", maxBuffer: CONFIG_LIST_MAX, windowsHide: true, timeout: 30_000 });
  const listed = r.error ? new GitGuardError("GIT_GUARD_UNREADABLE", `the repository configuration could not be read: ${r.error.message}`) : listedFrom(r.status, r.stdout ?? "", r.stderr ?? "", cwd);
  if (listed instanceof GitGuardError) configLists.delete(key);
  else configLists.set(key, listed);
  return listed;
}

function readConfigListAsync(git: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<ListedConfig | GitGuardError> {
  const key = listKey(git, cwd, env);
  const known = configLists.get(key);
  if (known && stillFresh(known)) return Promise.resolve(known);
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (listed: ListedConfig | GitGuardError): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (listed instanceof GitGuardError) configLists.delete(key);
      else configLists.set(key, listed);
      resolve(listed);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(git, CONFIG_LIST_ARGS, { cwd, env: guardEnv(env), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve(new GitGuardError("GIT_GUARD_UNREADABLE", `the repository configuration could not be read: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      finish(new GitGuardError("GIT_GUARD_UNREADABLE", `the repository configuration was not read within ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > CONFIG_LIST_MAX) {
        child.kill();
        finish(new GitGuardError("GIT_GUARD_UNREADABLE", "the repository configuration was read only in part"));
      }
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => finish(new GitGuardError("GIT_GUARD_UNREADABLE", `the repository configuration could not be read: ${error.message}`)));
    child.on("close", (code) => finish(listedFrom(code, stdout, stderr, cwd)));
  });
}

/** A guarded call ready to start, or the reason it is refused. */
export type GuardedCall = { ok: true; args: string[]; env: NodeJS.ProcessEnv } | { ok: false; error: GitGuardError };

function finishCall(args: string[], cwd: string, env: NodeJS.ProcessEnv, extra: Record<string, string>, listed: ListedConfig | GitGuardError): GuardedCall {
  if (listed instanceof GitGuardError) return { ok: false, error: listed };
  const root = repositoryRootOf(cwd);
  const foreign = root ? foreignWorkTree(listed.entries, root) : null;
  if (foreign) {
    return { ok: false, error: new GitGuardError("GIT_FOREIGN_WORKTREE", `core.worktree of the repository at ${root} names another directory (${foreign.resolved}); JGates runs no git on it`) };
  }
  return { ok: true, args, env: appendConfig(guardEnv(env, extra), driverOverrides(listed.entries)) };
}

function capabilityRefusal(caps: GitCapabilities): GitGuardError | null {
  return caps.problem ? new GitGuardError("GIT_TOO_OLD", caps.problem) : null;
}

/** The refusals a person can act on: the repository's state or the git found. GIT_GUARD_OVERRIDE is a caller's mistake. */
export type GitRefusalCode = Exclude<GitGuardCode, "GIT_GUARD_OVERRIDE">;

/** A refusal read back from the line a refused call writes (`CODE: reason`), with the values its reason names. */
export interface GitRefusal {
  code: GitRefusalCode;
  /** The reason as the guard wrote it, in English. */
  reason: string;
  /** GIT_FOREIGN_WORKTREE: the folder that holds the `.git` entry, and the directory core.worktree names. */
  root?: string;
  worktree?: string;
  /** GIT_TOO_OLD: the version git reported, when it reported one. */
  version?: string;
}

const REFUSAL_LINE = /^(GIT_FOREIGN_WORKTREE|GIT_TOO_OLD|GIT_GUARD_UNREADABLE): (.*)$/s;
/** The reasons finishCall and capabilitiesFrom write. */
const FOREIGN_WORKTREE_REASON = /^core\.worktree of the repository at (.+) names another directory \((.+)\); JGates runs no git on it$/s;
const TOO_OLD_REASON = /^git (\d+(?:\.\d+)*) lacks /;

/** Reads a refusal from the first line of a refused call's error (without git's `fatal: `), or null for any other line. */
export function readGuardRefusal(line: string): GitRefusal | null {
  const m = REFUSAL_LINE.exec(line);
  if (!m) return null;
  const code = m[1] as GitRefusalCode;
  const reason = m[2]!;
  if (code === "GIT_FOREIGN_WORKTREE") {
    const foreign = FOREIGN_WORKTREE_REASON.exec(reason);
    return foreign ? { code, reason, root: foreign[1]!, worktree: foreign[2]! } : { code, reason };
  }
  if (code === "GIT_TOO_OLD") {
    const old = TOO_OLD_REASON.exec(reason);
    return old ? { code, reason, version: old[1]! } : { code, reason };
  }
  return { code, reason };
}

/**
 * Prepares a guarded call: the caller's arguments checked and completed (guardArgs, which throws GIT_GUARD_OVERRIDE),
 * the git version checked, the driver list read (or reused while no configuration file changed), a foreign work tree
 * refused, and the environment with every driver neutralized. Never starts the command itself.
 */
export function prepareGuardedCallSync(git: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, extra: Record<string, string>): GuardedCall {
  const guarded = guardArgs(args);
  guardEnv(env, extra);
  const old = capabilityRefusal(gitCapabilities(git));
  if (old) return { ok: false, error: old };
  return finishCall(guarded, cwd, env, extra, readConfigListSync(git, cwd, env));
}

/** prepareGuardedCallSync without blocking on the git version or the driver list. */
export async function prepareGuardedCall(git: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, extra: Record<string, string>, timeoutMs: number): Promise<GuardedCall> {
  const guarded = guardArgs(args);
  guardEnv(env, extra);
  const old = capabilityRefusal(await gitCapabilitiesAsync(git));
  if (old) return { ok: false, error: old };
  return finishCall(guarded, cwd, env, extra, await readConfigListAsync(git, cwd, env, timeoutMs));
}

/** Forgets the driver lists and the capabilities read so far (tests that change a configuration within one second). */
export function forgetGuardReads(): void {
  configLists.clear();
  capabilities.clear();
}
