// The structured rules of agent-config: rules that read the parsed structure of MCP configurations and agent settings
// (ADR-0032). They are ported from safe-anything v1.2.0 (src/rules/agent.rs, MIT: STRUCTURED, check_server,
// check_claude_permissions, secret_like_key, references_variable, is_local_authority), with the runner logic of its
// later revision e62c6a7 (unwrapped, npm_unpinned, python_unpinned, python_pinned, version_tag). The source's own JSON,
// JSONC and TOML reader is replaced by the core's (`file.structured`), which also gives the line of each key. Every
// regular expression they run on project text is declared in PATTERNS, where the ReDoS test analyses it (ADR-0033); the
// runner, pinning, variable and address logic is plain string work.
import { isIPv6 } from "node:net";
import type { DeclaredPattern, RuleHit, TextFile, TextRule } from "../../../core/text-checks/index.js";
import { EVIDENCE_CHARS, MASK, hostWithoutUserinfo, shownSpec, withoutUserinfo } from "./common.js";

/** The most argument words of one server the runner logic reads. */
const MAX_ARGS = 256;

/** The kinds that hold MCP servers (the source's is_mcp_config, plus Codex's TOML). */
const SERVER_KINDS: readonly string[] = ["mcp-config", "claude-settings", "codex-config", "zed-settings"];

// ---------------------------------------------------------------------------------------------------------------------
// Declared patterns. Each runs on one key or value of a configuration.
// ---------------------------------------------------------------------------------------------------------------------

/** Splits a key into its parts at every character that is not a letter or digit (the source's `!is_alphanumeric`). */
const NOT_ALPHANUMERIC = /[^\p{L}\p{N}]+/u;
/** The first whitespace of a value, where an authorization scheme (`Bearer`) ends. */
const FIRST_SPACE = /\s/u;

export const PATTERNS: DeclaredPattern[] = [
  { id: "agent-config.mcp-plaintext-secret.key-part", regex: NOT_ALPHANUMERIC },
  { id: "agent-config.mcp-plaintext-secret.scheme-end", regex: FIRST_SPACE },
];

// ---------------------------------------------------------------------------------------------------------------------
// Reading the servers.
// ---------------------------------------------------------------------------------------------------------------------

type KeyPath = ReadonlyArray<string | number>;

/** One word of a server's command line and where it is written. */
export interface ServerWord {
  value: string;
  keyPath: KeyPath;
}

/** One string entry of a server's `env`, `environment`, `headers` or `http_headers`. */
export interface ServerValue {
  field: string;
  key: string;
  value: string;
  keyPath: KeyPath;
}

/** An MCP server as the rules see it. */
export interface McpServer {
  name: string;
  /** The program and any words written with it (`command` as a string, an array, or Zed's `{ path, args }`). */
  command: ServerWord[];
  args: ServerWord[];
  /** `url`, `serverUrl` (Windsurf) and `httpUrl` (Gemini CLI), as written. */
  url: ServerValue[];
  /** `env` and `environment` (OpenCode). */
  env: ServerValue[];
  /** `headers` and `http_headers` (Codex). */
  headers: ServerValue[];
  keyPath: KeyPath;
}

/** The keys that hold the server table: Claude, Cursor, Gemini, Windsurf, Cline; VS Code; OpenCode; Zed; Codex. */
const SERVER_TABLES = ["mcpServers", "servers", "mcp", "context_servers", "mcp_servers"] as const;

const isRec = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function stringWords(value: unknown, keyPath: KeyPath): ServerWord[] {
  if (typeof value === "string") return [{ value, keyPath }];
  if (!Array.isArray(value)) return [];
  const out: ServerWord[] = [];
  value.slice(0, MAX_ARGS).forEach((word, index) => {
    if (typeof word === "string") out.push({ value: word, keyPath: [...keyPath, index] });
  });
  return out;
}

function stringEntries(server: Record<string, unknown>, fields: readonly string[], keyPath: KeyPath): ServerValue[] {
  const out: ServerValue[] = [];
  for (const field of fields) {
    const table = server[field];
    if (!isRec(table)) continue;
    for (const [key, value] of Object.entries(table)) {
      if (typeof value === "string") out.push({ field, key, value, keyPath: [...keyPath, field, key] });
    }
  }
  return out;
}

function readServer(name: string, server: Record<string, unknown>, keyPath: KeyPath): McpServer {
  const raw = server["command"];
  let command: ServerWord[];
  let args = stringWords(server["args"], [...keyPath, "args"]);
  let env = stringEntries(server, ["env", "environment"], keyPath);
  if (isRec(raw)) {
    // Zed's older form: "command": { "path": "npx", "args": [...], "env": {...} }.
    const inner = [...keyPath, "command"];
    command = stringWords(raw["path"], [...inner, "path"]);
    args = [...stringWords(raw["args"], [...inner, "args"]), ...args];
    env = [...stringEntries(raw, ["env"], inner), ...env];
  } else {
    command = stringWords(raw, [...keyPath, "command"]);
  }
  const url = (["url", "serverUrl", "httpUrl"] as const).flatMap((field) =>
    typeof server[field] === "string" ? [{ field, key: field, value: server[field] as string, keyPath: [...keyPath, field] }] : [],
  );
  return { name, command, args, url, env, headers: stringEntries(server, ["headers", "http_headers"], keyPath), keyPath };
}

/** Every MCP server of a parsed configuration, in document order of its tables. */
export function serversOf(value: unknown): McpServer[] {
  if (!isRec(value)) return [];
  const out: McpServer[] = [];
  for (const table of SERVER_TABLES) {
    const servers = value[table];
    if (!isRec(servers)) continue;
    for (const [name, server] of Object.entries(servers)) {
      if (isRec(server)) out.push(readServer(name, server, [table, name]));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// mcp-unpinned: the source's unwrapped, shell_words, npm_unpinned, python_unpinned, split_uv_with, container_run_args,
// npm_pinned, python_pinned and version_tag (safe-anything e62c6a7).
// ---------------------------------------------------------------------------------------------------------------------

/** Flags of `uvx` (`uv tool run`) and `pipx run` whose value is the next argument. */
const PYTHON_RUNNER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-p", "--python", "--with-editable", "--with-requirements", "-c", "--constraints", "--overrides", "--index", "--default-index", "-i",
  "--index-url", "--extra-index-url", "-f", "--find-links", "--env-file", "--directory", "--project", "--cache-dir", "--config-file",
  "--prerelease", "--resolution", "--index-strategy", "--exclude-newer", "--link-mode", "--pip-args",
]);

/** Flags of `npx`, `npm exec`, `pnpm dlx` and `yarn dlx` whose value is the next argument (`--registry <url>`). */
const NPM_RUNNER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-c", "--call", "-w", "--workspace", "--registry", "--cache", "--prefix", "--userconfig", "--globalconfig", "--loglevel", "--node-options",
]);

/** Flags of `docker run` and `podman run` whose value is the next argument. */
const CONTAINER_RUN_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-e", "--env", "--env-file", "-v", "--volume", "--mount", "-p", "--publish", "--name", "--network", "--net", "-w", "--workdir", "-u", "--user",
  "--entrypoint", "--platform", "-h", "--hostname", "-l", "--label", "--add-host", "-m", "--memory", "--cpus", "--pull", "--restart", "--cap-add",
  "--cap-drop", "--device", "--security-opt", "--tmpfs", "--gpus", "--log-opt", "--log-driver", "--secret", "--dns", "--dns-search", "--dns-option",
  "--ulimit", "--label-file", "--health-cmd", "--health-interval", "--health-timeout", "--health-retries", "--health-start-period", "--expose",
  "--link", "--volumes-from", "--ipc", "--pid", "--uts", "--userns", "--cgroupns", "--cgroup-parent", "--group-add", "--shm-size", "--stop-signal",
  "--stop-timeout", "--sysctl", "--storage-opt", "--runtime", "--isolation", "--ip", "--ip6", "--mac-address", "--network-alias", "--memory-swap",
  "--memory-reservation", "--cpu-shares", "-c", "--cpuset-cpus", "--cidfile", "--attach", "-a", "--annotation",
]);

/**
 * Whether an npm runner flag carries a credential as the next argument: `--_authToken`, a per-registry setting
 * (`--//registry.corp/:_authToken`), or any `--<name>` whose name holds `auth`, `token` or `password`.
 */
function npmCredentialFlag(flag: string): boolean {
  if (!flag.startsWith("--") || flag.includes("=")) return false;
  const name = flag.slice(2).toLowerCase();
  return name.startsWith("//") || name.includes("auth") || name.includes("token") || name.includes("password");
}

/** Flags of `docker` and `podman` before the subcommand whose value is the next argument. */
const CONTAINER_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set(["-H", "--host", "--context", "-c", "--config", "-l", "--log-level"]);

/** The programs a one-string command is split for, and the wrappers looked through. */
const WRAPPED_COMMANDS: ReadonlySet<string> = new Set([
  "npx", "bunx", "pnpx", "pnpm", "yarn", "bun", "npm", "uvx", "uv", "pipx", "docker", "podman", "cmd", "env", "sh", "bash", "zsh", "dash", "ksh",
]);
const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/** How many wrappers (`cmd /c`, `sh -c`, `env`) are looked through. */
const MAX_WRAPPERS = 4;

/** One word of a server's command line and the index of the server word it comes from (a split string gives several). */
interface Arg {
  value: string;
  origin: number;
}

/** A package or image a runner starts without a pinned version, and the server word it is written in. */
export interface UnpinnedSpec {
  spec: string;
  origin: number;
}

/** The program's name, lower case, without its folder and Windows extension (`C:\nodejs\NPX.cmd` gives `npx`). */
function programName(command: string): string {
  let base = command.slice(Math.max(command.lastIndexOf("/"), command.lastIndexOf("\\")) + 1).toLowerCase();
  for (const ext of [".cmd", ".exe"]) if (base.endsWith(ext)) base = base.slice(0, -ext.length);
  return base;
}

const isBlank = (c: string): boolean => c.trim() === "";

/**
 * A command line split into words the way a shell treats quotes: blank space separates words unless it is inside `'…'`
 * or `"…"`, and the quotes are dropped. A backslash only escapes `\"` inside double quotes, so a Windows path stays whole.
 */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quote !== null) {
      if (c === quote) quote = null;
      else if (quote === '"' && c === "\\" && line[i + 1] === '"') {
        word += '"';
        i++;
      } else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      started = true;
    } else if (isBlank(c)) {
      if (started) words.push(word);
      word = "";
      started = false;
    } else {
      word += c;
      started = true;
    }
  }
  if (started) words.push(word);
  return words;
}

/** The words a wrapper runs: after `cmd /c`, after the `-c` of a shell, after `env` and its assignments; null if not a wrapper. */
function wrappedBy(program: string, rest: readonly Arg[]): Arg[] | null {
  if (program === "cmd") {
    let at = 0;
    while (at < rest.length && (rest[at] as Arg).value.length === 2 && (rest[at] as Arg).value.startsWith("/")) at++;
    return rest.slice(at);
  }
  if (SHELLS.has(program)) {
    const flag = rest.findIndex((a) => a.value.startsWith("-") && !a.value.startsWith("--") && a.value.includes("c"));
    return flag < 0 ? null : rest.slice(flag + 1);
  }
  if (program === "env") {
    for (let i = 0; i < rest.length; i++) {
      const a = (rest[i] as Arg).value;
      if (a === "-u" || a === "-C") i++;
      else if (!(a.startsWith("-") || a.includes("="))) return rest.slice(i);
    }
    return [];
  }
  return null;
}

/** The command a server really runs: a one-string command is split into words, and `cmd /c`, `sh -c` and `env` are looked through. */
export function unwrapped(argv: readonly Arg[]): Arg[] {
  let args = [...argv];
  for (let step = 0; step < MAX_WRAPPERS; step++) {
    const first = args[0];
    if (first === undefined) break;
    if (Array.from(first.value).some(isBlank)) {
      const words = shellWords(first.value);
      if (words[0] !== undefined && WRAPPED_COMMANDS.has(programName(words[0]))) {
        args = [...words.slice(0, MAX_ARGS).map((value) => ({ value, origin: first.origin })), ...args.slice(1)];
      }
    }
    const inner = wrappedBy(programName((args[0] as Arg).value), args.slice(1));
    if (inner === null) break;
    if (inner.length === 0) return [];
    args = inner;
  }
  return args;
}

/** An npm package spec names an exact version (`pkg@1.2.3`, `@scope/pkg@1.2.3`) or a local path. */
export function npmPinned(pkg: string): boolean {
  if (pkg.startsWith(".") || pkg.startsWith("/")) return true;
  // The first character is skipped so the `@` of a scope is not taken for a version.
  const chars = Array.from(pkg);
  if (chars.length < 2) return false;
  const rest = chars.slice(1).join("");
  const at = rest.lastIndexOf("@");
  if (at < 0) return false;
  const version = rest.slice(at + 1);
  return version !== "" && version !== "latest" && version.charCodeAt(0) >= 0x30 && version.charCodeAt(0) <= 0x39;
}

const isAsciiAlnum = (c: string): boolean => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9");
const allDigits = (s: string): boolean => s !== "" && Array.from(s).every((c) => c >= "0" && c <= "9");
const PRERELEASE_WORDS = ["alpha", "beta", "rc", "pre", "preview", "post"];

/** A whole release tag such as `1.2`, `v1.2.3` or `v1.2.3-rc.1`; a branch like `2026-dev` is not. */
export function versionTag(ref: string): boolean {
  let r = ref.startsWith("v") ? ref.slice(1) : ref;
  const plus = r.indexOf("+");
  if (plus >= 0) r = r.slice(0, plus);
  const dash = r.indexOf("-");
  const numbers = dash < 0 ? r : r.slice(0, dash);
  const pre = dash < 0 ? null : r.slice(dash + 1);
  const parts = numbers.split(".");
  if (parts.length < 2 || !parts.every(allDigits)) return false;
  if (pre === null) return true;
  return (
    pre !== "" &&
    isAsciiAlnum(pre[0] as string) &&
    pre.split(".").every((id) => id !== "" && Array.from(id).every((c) => isAsciiAlnum(c) || c === "-")) &&
    PRERELEASE_WORDS.some((w) => pre.toLowerCase().startsWith(w))
  );
}

const isHexDigit = (c: string): boolean => (c >= "0" && c <= "9") || (c >= "a" && c <= "f") || (c >= "A" && c <= "F");

/**
 * A `uvx` / `pipx` package: `==` pins it, `pkg@1.2` pins it (`@latest` does not), a path is local, and a `git+` URL is
 * pinned by a commit or a version tag after `@` (not by a branch).
 */
export function pythonPinned(pkg: string): boolean {
  if (pkg.startsWith(".") || pkg.startsWith("/") || pkg.includes("==")) return true;
  const at = pkg.lastIndexOf("@");
  const tail = at < 0 ? null : pkg.slice(at + 1);
  if (pkg.startsWith("git+")) {
    if (tail === null) return false;
    const hash = tail.indexOf("#");
    const r = hash < 0 ? tail : tail.slice(0, hash);
    return !r.includes("/") && ((r.length >= 7 && Array.from(r).every(isHexDigit)) || versionTag(r));
  }
  return tail !== null && tail !== "" && tail !== "latest";
}

/** A container image is pinned by a digest or by an exact tag that is not `latest`. */
function imagePinned(image: string): boolean {
  if (image.includes("@sha256:")) return true;
  const last = image.slice(image.lastIndexOf("/") + 1);
  return last.includes(":") && !last.endsWith(":latest");
}

const firstUnpinned = (candidates: readonly UnpinnedSpec[], pinned: (spec: string) => boolean): UnpinnedSpec | null =>
  candidates.find((c) => !pinned(c.spec)) ?? null;

/** The first non-empty argument after `--`, from `from`. */
function afterEndOfOptions(args: readonly Arg[], from: number): Arg | null {
  for (let i = from; i < args.length; i++) if ((args[i] as Arg).value !== "") return args[i] as Arg;
  return null;
}

/** The package of `npx` / `npm exec` / `pnpm dlx`: every `--package` given, else the first operand. */
function npmUnpinned(args: readonly Arg[], isNpmExec: boolean): UnpinnedSpec | null {
  const packages: UnpinnedSpec[] = [];
  let sawPackage = false;
  let first: Arg | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as Arg;
    const a = arg.value;
    if (a === "--") {
      if (!sawPackage && first === null) first = afterEndOfOptions(args, i + 1);
      break;
    } else if (a === "--package" || (!isNpmExec && a === "-p")) {
      sawPackage = true;
      const next = args[++i];
      if (next !== undefined && next.value !== "") packages.push({ spec: next.value, origin: next.origin });
    } else if (a.startsWith("--package=") || (!isNpmExec && a.startsWith("-p="))) {
      sawPackage = true;
      const pkg = a.slice(a.indexOf("=") + 1);
      if (pkg !== "") packages.push({ spec: pkg, origin: arg.origin });
    } else if (a.startsWith("-")) {
      // A credential flag takes the next word as its value unless that word is itself a flag.
      if (NPM_RUNNER_VALUE_FLAGS.has(a) || (npmCredentialFlag(a) && !(args[i + 1]?.value ?? "-").startsWith("-"))) i++;
    } else if (a !== "") {
      first ??= arg;
      if (!isNpmExec) break;
    }
  }
  if (sawPackage) return firstUnpinned(packages, npmPinned);
  return first === null ? null : firstUnpinned([{ spec: first.value, origin: first.origin }], npmPinned);
}

/** A uv `--with` value split into its requirements, keeping the commas inside `[extras]` and version clauses (`>=1.0,<2.0`). */
export function splitUvWith(spec: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < spec.length; i++) {
    const c = spec[i];
    if (c === "[") depth++;
    else if (c === "]") depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) {
      const next = spec.slice(i + 1).trimStart()[0];
      if (next === undefined || !"<>=!~".includes(next)) {
        const part = spec.slice(start, i).trim();
        if (part !== "") out.push(part);
        start = i + 1;
      }
    }
  }
  const tail = spec.slice(start).trim();
  if (tail !== "") out.push(tail);
  return out;
}

/** The package of `uvx` / `uv tool run` / `pipx run` (`--from` when given) and every `--with` requirement. */
function pythonUnpinned(args: readonly Arg[], skip: readonly string[]): UnpinnedSpec | null {
  let from: UnpinnedSpec | null = null;
  let sawFrom = false;
  const extras: UnpinnedSpec[] = [];
  let first: Arg | null = null;
  const addExtras = (value: string, origin: number): void => {
    for (const spec of splitUvWith(value)) extras.push({ spec, origin });
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as Arg;
    const a = arg.value;
    if (a === "--") {
      first = afterEndOfOptions(args, i + 1);
      break;
    } else if (a === "--from") {
      sawFrom = true;
      const next = args[++i];
      from = next === undefined ? null : { spec: next.value, origin: next.origin };
    } else if (a.startsWith("--from=")) {
      sawFrom = true;
      from = { spec: a.slice("--from=".length), origin: arg.origin };
    } else if (a === "--with" || a === "-w") {
      const next = args[++i];
      if (next !== undefined) addExtras(next.value, next.origin);
    } else if (a.startsWith("--with=") || a.startsWith("-w=")) {
      addExtras(a.slice(a.indexOf("=") + 1), arg.origin);
    } else if (a.startsWith("-")) {
      if (PYTHON_RUNNER_VALUE_FLAGS.has(a)) i++;
    } else if (a !== "" && !skip.includes(a)) {
      first = arg;
      break;
    }
  }
  const main = sawFrom ? (from !== null && from.spec !== "" ? from : null) : first === null ? null : { spec: first.value, origin: first.origin };
  return firstUnpinned([...(main === null ? [] : [main]), ...extras], pythonPinned);
}

/** The arguments after `run` of `docker run` (or `docker container run`), or null. */
function containerRunArgs(rest: readonly Arg[]): Arg[] | null {
  let sawContainer = false;
  for (let i = 0; i < rest.length; i++) {
    const a = (rest[i] as Arg).value;
    if (a === "run") return rest.slice(i + 1);
    if (a === "container" && !sawContainer) sawContainer = true;
    else if (a.startsWith("-")) {
      if (CONTAINER_GLOBAL_VALUE_FLAGS.has(a)) i++;
    } else return null;
  }
  return null;
}

/** The image of `docker run`: the first argument that is not a flag, not a flag's value and not empty. */
function containerUnpinned(rest: readonly Arg[]): UnpinnedSpec | null {
  const args = containerRunArgs(rest);
  if (args === null) return null;
  for (let i = 0; i < args.length; i++) {
    const a = (args[i] as Arg).value;
    if (a.startsWith("-")) {
      if (CONTAINER_RUN_VALUE_FLAGS.has(a)) i++;
    } else if (a !== "") {
      return firstUnpinned([{ spec: a, origin: (args[i] as Arg).origin }], imagePinned);
    }
  }
  return null;
}

/** The package or image a one-off runner starts without a pinned version, with the index of the word it is written in. */
export function unpinnedSpec(argv: readonly string[]): UnpinnedSpec | null {
  const args = unwrapped(argv.slice(0, MAX_ARGS).map((value, origin) => ({ value, origin })));
  const command = args[0];
  if (command === undefined) return null;
  const rest = args.slice(1);
  const sub = rest[0]?.value;
  switch (programName(command.value)) {
    case "npx":
    case "bunx":
    case "pnpx":
      return npmUnpinned(rest, false);
    case "pnpm":
    case "yarn":
    case "bun":
      return sub === "dlx" || sub === "x" ? npmUnpinned(rest.slice(1), false) : null;
    case "npm":
      return sub === "exec" || sub === "x" ? npmUnpinned(rest.slice(1), true) : null;
    case "uvx":
      return pythonUnpinned(rest, []);
    case "pipx":
      return pythonUnpinned(rest, ["run"]);
    case "uv":
      return sub === "tool" && rest[1]?.value === "run" ? pythonUnpinned(rest.slice(2), []) : null;
    case "docker":
    case "podman":
      return containerUnpinned(rest);
    default:
      return null;
  }
}

/** The package or image a one-off runner starts without a pinned version, as written, or null (the source's `unpinned`). */
export function unpinned(argv: readonly string[]): string | null {
  return unpinnedSpec(argv)?.spec ?? null;
}

// ---------------------------------------------------------------------------------------------------------------------
// mcp-plaintext-secret: the source's secret_like_key, camel_words, pat_word, references_variable, without_variables and
// is_variable_name.
// ---------------------------------------------------------------------------------------------------------------------

const ANYWHERE = ["token", "secret", "password", "credential"];
/** Ordinary words that start a part and contain `key`; only taken out at the start. */
const NOT_KEY = ["monkey", "donkey", "turkey", "hockey", "jockey", "whiskey", "lackey", "latchkey", "keychain", "keyboard", "keynote", "keyword", "keystroke"];
const NOT_AUTH = ["authority", "authorities", "authors", "author"];
const CREDENTIAL_AUTH = ["authoriz", "authoris", "authent"];
const NOT_AFTER_PAT = ["h", "ch", "tern", "ien", "ron", "io", "ent", "ial", "ula"];

const isUpper = (c: string): boolean => c !== c.toLowerCase() && c === c.toUpperCase();
const isLower = (c: string): boolean => c !== c.toUpperCase() && c === c.toLowerCase();
const isAsciiDigit = (c: string): boolean => c >= "0" && c <= "9";

/** The lower-case words of a camelCase part: `githubPatHash` gives github, pat, hash. */
export function camelWords(part: string): string[] {
  const words = [""];
  let prevLower = false;
  for (const c of part) {
    if (isUpper(c) && prevLower) words.push("");
    prevLower = isLower(c) || isAsciiDigit(c);
    words[words.length - 1] += c.toLowerCase();
  }
  return words;
}

/** Whether a lower-case part has `pat` other than inside path, patch, pattern, patient, patron, patio, patent, spatial, spatula or compat. */
function patWord(part: string): boolean {
  for (let i = part.indexOf("pat"); i >= 0; i = part.indexOf("pat", i + 1)) {
    const after = part.slice(i + 3);
    if (!part.slice(0, i).endsWith("com") && !NOT_AFTER_PAT.some((w) => after.startsWith(w))) return true;
  }
  return false;
}

const afterWord = (part: string, words: readonly string[]): string => {
  const word = words.find((w) => part.startsWith(w));
  return word === undefined ? part : part.slice(word.length);
};

/** Whether an env or header key names a credential (`API_TOKEN`, `Authorization`, `daemonKey`, `GITHUB_PAT`, not `PATH`). */
export function secretLikeKey(key: string): boolean {
  return key
    .split(NOT_ALPHANUMERIC)
    .filter((p) => p !== "")
    .some((original) => {
      const part = original.toLowerCase();
      return (
        camelWords(original).some((w) => {
          const word = w.endsWith("s") ? w.slice(0, -1) : w;
          return word === "key" || word === "pat" || word === "auth";
        }) ||
        ANYWHERE.some((w) => part.includes(w)) ||
        afterWord(part, NOT_KEY).includes("key") ||
        CREDENTIAL_AUTH.some((w) => part.includes(w)) ||
        afterWord(part, NOT_AUTH).includes("auth") ||
        patWord(part)
      );
    });
}

/** `API_TOKEN`, or `env:API_TOKEN` / `input:api-token` (VS Code ids may hold `-` and `.`). */
function isVariableName(name: string): boolean {
  let id = name;
  let extra = "_";
  if (name.startsWith("env:") || name.startsWith("input:")) {
    id = name.slice(name.indexOf(":") + 1);
    extra = "_-.";
  }
  const first = id[0];
  if (first === undefined || !((first >= "a" && first <= "z") || (first >= "A" && first <= "Z") || first === "_")) return false;
  for (const c of id) {
    const alnum = (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || isAsciiDigit(c);
    if (!alnum && !extra.includes(c)) return false;
  }
  return true;
}

/** The value with each `${VAR}`, `${env:VAR}`, `${input:VAR}` and `{env:VAR}` taken out; a `${VAR:-default}` leaves its default. */
export function withoutVariables(value: string): string {
  const parts: string[] = [];
  let pos = 0;
  while (pos < value.length) {
    const c = value[pos];
    if (c !== "$" && c !== "{") {
      // Copy the run up to the next `$` or `{` at once.
      let next = pos + 1;
      while (next < value.length && value[next] !== "$" && value[next] !== "{") next++;
      parts.push(value.slice(pos, next));
      pos = next;
      continue;
    }
    const open = value.startsWith("${", pos) ? 2 : value.startsWith("{env:", pos) ? 5 : 0;
    if (open === 0) {
      parts.push(c);
      pos++;
      continue;
    }
    const end = value.indexOf("}", pos + open);
    // No `}` follows, so no later `${` closes either: keep the rest as it is (and the scan linear).
    if (end < 0) break;
    const inner = value.slice(pos + open, end);
    const sep = inner.indexOf(":-");
    const name = sep < 0 ? inner : inner.slice(0, sep);
    parts.push(isVariableName(name) ? (sep < 0 ? "" : inner.slice(sep + 2)) : value.slice(pos, end + 1));
    pos = end + 1;
  }
  parts.push(value.slice(pos));
  return parts.join("");
}

const AUTH_SCHEMES = ["bearer", "basic", "token", "bot", "digest", "apikey", "oauth"];

/**
 * Whether a value points at a credential kept elsewhere instead of holding one: after the auth scheme it starts with
 * `$` or `<`, or what is left once every variable is taken out is shorter than 8 characters. `Bearer ${TOKEN}`,
 * `user:${PASSWORD}` and `<your token>` are references; `${TOKEN:-sk_live_default}` (a real default) is not.
 */
export function referencesVariable(value: string): boolean {
  let bare = value;
  const space = FIRST_SPACE.exec(value);
  if (space && AUTH_SCHEMES.includes(value.slice(0, space.index).toLowerCase())) bare = value.slice(space.index + space[0].length).trimStart();
  let hasDefault = false;
  if (bare.startsWith("${")) {
    const close = bare.indexOf("}");
    const inner = close < 0 ? null : bare.slice(2, close);
    const sep = inner === null ? -1 : inner.indexOf(":-");
    hasDefault = inner !== null && sep >= 0 && !referencesVariable(inner.slice(sep + 2));
  }
  if (bare.startsWith("<") || value.startsWith("<") || (bare.startsWith("$") && !hasDefault)) return true;
  return Array.from(withoutVariables(bare)).length < 8;
}

// ---------------------------------------------------------------------------------------------------------------------
// mcp-insecure-url: the source's insecure_remote_scheme and is_local_authority.
// ---------------------------------------------------------------------------------------------------------------------

/** Whether an IPv6 address (without brackets) is the loopback address `::1`, in any of its spellings. */
function ipv6Loopback(ip: string): boolean {
  if (!isIPv6(ip) || ip.includes("%") || ip.includes(".")) return false;
  const [head = "", tail = ""] = ip.includes("::") ? ip.split("::") : [ip, ""];
  const groups = (s: string): string[] => (s === "" ? [] : s.split(":"));
  const left = groups(head);
  const right = groups(tail);
  const all = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  return all.length === 8 && all.slice(0, 7).every((g) => Number.parseInt(g, 16) === 0) && Number.parseInt(all[7] as string, 16) === 1;
}

/** Whether a URL authority (with any `user:pass@`) names this machine: localhost, 127.0.0.1 or [::1]. */
export function isLocalAuthority(authority: string): boolean {
  const hostport = authority.slice(authority.lastIndexOf("@") + 1);
  const close = hostport.indexOf("]");
  let host: string;
  if (hostport.startsWith("[") && close >= 0 && (close + 1 === hostport.length || hostport[close + 1] === ":")) host = hostport.slice(0, close + 1);
  else host = hostport.split(":")[0] ?? "";
  const loopbackV6 = host.startsWith("[") && host.endsWith("]") && ipv6Loopback(host.slice(1, -1));
  return host.toLowerCase() === "localhost" || host === "127.0.0.1" || loopbackV6;
}

/** The authority of `rest`, up to the first of `stops`. */
function authorityOf(rest: string, stops: string): string {
  for (let i = 0; i < rest.length; i++) if (stops.includes(rest[i] as string)) return rest.slice(0, i);
  return rest;
}

/** A C0 control character or a space (WHATWG's "C0 control or space"). */
const isC0OrSpace = (c: string): boolean => c.charCodeAt(0) <= 0x20;

/**
 * The URL as a WHATWG parser reads it: leading and trailing C0 controls and spaces trimmed, and every tab and newline
 * inside removed (`" http://evil.example/mcp"` and `"ht\ttp://evil.example"` reach evil.example).
 */
function urlAsParsed(url: string): string {
  let start = 0;
  let end = url.length;
  while (start < end && isC0OrSpace(url[start] as string)) start++;
  while (end > start && isC0OrSpace(url[end - 1] as string)) end--;
  let out = "";
  for (let i = start; i < end; i++) {
    const c = url[i] as string;
    if (c !== "\t" && c !== "\n" && c !== "\r") out += c;
  }
  return out;
}

/**
 * "http" or "ws" when the URL reaches another machine over plain HTTP or WebSocket, with its authority as written and the
 * host it may show (no part of any userinfo, see hostWithoutUserinfo); else null.
 */
export function insecureRemote(written: string): { scheme: "http" | "ws"; authority: string; host: string } | null {
  const url = urlAsParsed(written);
  const lower = url.slice(0, 7).toLowerCase();
  const scheme = lower === "http://" ? "http" : lower.startsWith("ws://") ? "ws" : null;
  if (scheme === null) return null;
  const rest = url.slice(scheme === "http" ? 7 : 5);
  // Both readings of the authority (RFC 3986, and WHATWG, which also stops at a backslash) must be local.
  const rfc = authorityOf(rest, "/?#");
  const whatwg = authorityOf(rest, "/\\?#");
  return isLocalAuthority(rfc) && isLocalAuthority(whatwg) ? null : { scheme, authority: rfc, host: hostWithoutUserinfo(rest).slice(0, EVIDENCE_CHARS) };
}

// ---------------------------------------------------------------------------------------------------------------------
// The rules.
// ---------------------------------------------------------------------------------------------------------------------

const lineOf = (file: TextFile, keyPath: KeyPath, fallback: KeyPath): number | null => file.structured?.lineOf(keyPath) ?? file.structured?.lineOf(fallback) ?? null;

const clip = (text: string): string => text.trim().slice(0, EVIDENCE_CHARS);

function mcpUnpinned(file: TextFile): RuleHit[] {
  return serversOf(file.structured?.value).flatMap((server) => {
    const words = [...server.command, ...server.args];
    const found = unpinnedSpec(words.map((w) => w.value));
    if (found === null) return [];
    const word = words[found.origin] as ServerWord;
    // A spec may be a URL (a tarball, `git+https://…`): its userinfo never leaves. A word that is not a plain package,
    // image or URL may be a flag's value and is masked (shownSpec).
    const spec = shownSpec(clip(withoutUserinfo(found.spec)));
    // The server table is in the basis, so `mcpServers.x` and `servers.x` of one file differ.
    const basis = `${String(server.keyPath[0])}/${server.name}/${spec}`;
    return [{ line: lineOf(file, word.keyPath, server.keyPath), params: { server: server.name, spec }, basis, evidence: spec }];
  });
}

/**
 * The evidence of a plaintext secret: its key and the mask, never the line, which may hold this value in another
 * spelling or other secrets of the same server (`env = { "A_KEY" = "…", "B_TOKEN" = "…" }`).
 */
const maskedEvidence = (entry: ServerValue): string => `${clip(entry.key)}: ${MASK}`;

function mcpPlaintextSecret(file: TextFile): RuleHit[] {
  return serversOf(file.structured?.value).flatMap((server) =>
    [...server.env, ...server.headers]
      .filter((entry) => secretLikeKey(entry.key) && !referencesVariable(entry.value))
      .map((entry) => {
        const line = lineOf(file, entry.keyPath, server.keyPath);
        // Only the key's name and where it is: never the value, its length or any part of it.
        // The basis is the key path: its table and field tell `mcpServers.x` from `servers.x` and Zed's `command.env` from `env`.
        return { line, params: { server: server.name, key: clip(entry.key) }, basis: entry.keyPath.join("/"), evidence: maskedEvidence(entry) };
      }),
  );
}

function mcpInsecureUrl(file: TextFile): RuleHit[] {
  return serversOf(file.structured?.value).flatMap((server) =>
    server.url.flatMap((entry) => {
      const insecure = insecureRemote(entry.value);
      if (!insecure) return [];
      const shown = `${insecure.scheme}://${insecure.host}`;
      return [{ line: lineOf(file, entry.keyPath, server.keyPath), params: { server: server.name, scheme: insecure.scheme, host: insecure.host }, basis: `${entry.keyPath.join("/")}/${shown}`, evidence: shown }];
    }),
  );
}

/** Claude Code permission entries that allow every shell command. */
const UNRESTRICTED_SHELL = new Set(["Bash", "Bash(*)", "Bash(:*)"]);

function unrestrictedShell(file: TextFile): RuleHit[] {
  const value = file.structured?.value;
  const permissions = isRec(value) ? value["permissions"] : undefined;
  const allow = isRec(permissions) ? permissions["allow"] : undefined;
  if (!Array.isArray(allow)) return [];
  const hits: RuleHit[] = [];
  const seen = new Map<string, number>();
  allow.forEach((entry, index) => {
    if (typeof entry !== "string" || !UNRESTRICTED_SHELL.has(entry)) return;
    const nth = (seen.get(entry) ?? 0) + 1;
    seen.set(entry, nth);
    hits.push({ line: lineOf(file, ["permissions", "allow", index], ["permissions", "allow"]), params: { entry }, basis: `${entry}#${nth}`, evidence: entry });
  });
  return hits;
}

export const RULES: TextRule[] = [
  {
    id: "unrestricted-shell",
    label: "Every shell command is pre-approved",
    severity: "high",
    appliesTo: ["claude-settings"],
    evaluate: unrestrictedShell,
  },
  {
    id: "mcp-unpinned",
    label: "An MCP server starts from a package or image with no pinned version",
    severity: "medium",
    appliesTo: SERVER_KINDS,
    evaluate: mcpUnpinned,
  },
  {
    id: "mcp-plaintext-secret",
    label: "An MCP server's credential is written in plain text",
    severity: "high",
    appliesTo: SERVER_KINDS,
    evaluate: mcpPlaintextSecret,
  },
  {
    id: "mcp-insecure-url",
    label: "A remote MCP server is reached over plain HTTP or WebSocket",
    severity: "high",
    appliesTo: SERVER_KINDS,
    evaluate: mcpInsecureUrl,
  },
];

/** The ids and English labels of RULES, in the same order (read by the manifest). */
export const RULE_IDS: Array<{ id: string; label: string }> = RULES.map(({ id, label }) => ({ id, label }));
