// The agent CLIs the semantic gate can drive (claude-code, codex-cli, opencode, antigravity-cli): whether each one is
// installed (path, version), whether it is logged in, the models it offers, and how to open its own login.
//
// Rules:
//  - JGates never logs in and never reads a credential. The login state comes from the CLI's own status command
//    (`claude auth status`, `codex login status`, `opencode auth list --standalone`, `agy login --status`), run with
//    a short timeout. Antigravity's status line names the account: only the state and the login method are kept.
//    OpenCode answers on a private server: its background service is the person's own, and JGates never starts it.
//  - Only configuration files are read, for the model the user set in the CLI itself (~/.codex/config.toml `model`,
//    ~/.claude/settings.json `model`). Antigravity's models are exactly the ones `agy models` lists for the account,
//    with the effort in the model name; OpenCode's are exactly the ones it lists in the environment a review runs
//    with (see cliEnvOf), where its own configuration files are not loaded.
//  - Every argument is a constant of this file: no user text ever reaches a command line or a shell. On Windows the
//    npm shims (.cmd) run through node with the shim's script, or as the program the shim starts (OpenCode 2), any
//    other .cmd/.bat through `cmd.exe /d /s /c` with quoted constant arguments.
//  - Every command is bounded in time; a CLI that hangs is killed (with its process tree on Windows) and reported as
//    "unknown" with the reason TIMEOUT.
// The login opens a new visible terminal running the CLI's own login command (Windows `start`, macOS Terminal,
// Linux x-terminal-emulator / gnome-terminal / konsole / xterm); when none is available the command is returned for
// the person to copy.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseJsonc } from "jsonc-parser";
import { PROVIDER_CATALOG_TTL_MS } from "./catalog.js";
import { antigravityHomeEnv, jgatesAntigravityHome, prepareJgatesAntigravityHome } from "./antigravity-home.js";
import { jgatesCodexHome, jgatesCodexLoginCommand, prepareJgatesCodexHome } from "./codex-home.js";
import { jgatesOpencodeConfigDir, opencodeEnv, prepareJgatesOpencodeConfigDir } from "./opencode-home.js";

export const CLI_PROVIDER_IDS = ["claude-code", "codex-cli", "opencode", "antigravity-cli"] as const;
export type CliProviderId = (typeof CLI_PROVIDER_IDS)[number];
export type LoginState = "logged-in" | "not-logged-in" | "unknown";
/** Why a login state is what it is: the source of the answer, or why there is none. */
export type LoginReason =
  | "STATUS_COMMAND"
  | "NOT_INSTALLED"
  | "TIMEOUT"
  | "COMMAND_FAILED"
  | "UNRECOGNIZED_OUTPUT";

export const STATUS_TIMEOUT_MS = 8_000;
export const MODELS_TIMEOUT_MS = 20_000;
const MAX_OUTPUT = 4 * 1024 * 1024;
const MAX_MODELS = 1000;
const SAFE_ARG = /^[A-Za-z0-9._:=-]+$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+~-]{0,199}$/;

interface CliSpec {
  id: CliProviderId;
  name: string;
  command: string;
  /** The CLI's own status command. */
  statusArgs: readonly string[];
  loginArgs: readonly string[];
  install: string;
  /** Model names the CLI accepts, offered when the CLI cannot list its own (aliases, not dated ids). */
  suggested: readonly string[];
  /** The CLI's own model listing, or null. */
  modelsArgs: readonly string[] | null;
}

const SPECS: Record<CliProviderId, CliSpec> = {
  "claude-code": {
    id: "claude-code",
    name: "Claude Code",
    command: "claude",
    statusArgs: ["auth", "status"],
    loginArgs: ["auth", "login"],
    install: "npm install -g @anthropic-ai/claude-code",
    suggested: ["sonnet", "opus", "haiku"],
    modelsArgs: null,
  },
  "codex-cli": {
    id: "codex-cli",
    name: "Codex CLI",
    command: "codex",
    statusArgs: ["login", "status"],
    loginArgs: ["login"],
    install: "npm install -g @openai/codex",
    suggested: [],
    modelsArgs: ["debug", "models"],
  },
  opencode: {
    id: "opencode",
    name: "OpenCode",
    command: "opencode",
    // On a private server, as every OpenCode command JGates runs. Without --standalone OpenCode 2 asks its background
    // service, which it starts with the person's whole setup when it is not running, and which then keeps the folder
    // it was asked from in use (a staged folder could no longer be removed).
    statusArgs: ["auth", "list", "--standalone"],
    loginArgs: ["auth", "login"],
    // OpenCode 2 (the only one a review accepts); opencode-ai is OpenCode 1.
    install: "npm install -g @opencode/cli",
    suggested: [],
    modelsArgs: ["models", "--standalone"],
  },
  "antigravity-cli": {
    id: "antigravity-cli",
    name: "Antigravity CLI",
    command: "agy",
    statusArgs: ["login", "--status"],
    loginArgs: ["login"],
    // Google's own install script, one per shell (https://antigravity.google/docs/install/).
    install: process.platform === "win32" ? "irm https://antigravity.google/cli/install.ps1 | iex" : "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    suggested: [],
    modelsArgs: ["models"],
  },
};

export function isCliProviderId(value: string): value is CliProviderId {
  return (CLI_PROVIDER_IDS as readonly string[]).includes(value);
}

export function cliSpec(id: CliProviderId): Readonly<CliSpec> {
  return SPECS[id];
}

// ---- the shape of the answer ----------------------------------------------------------------------------------------------

export interface CliLogin {
  state: LoginState;
  reason: LoginReason;
  /** How the CLI says it is logged in (e.g. "ChatGPT", "claude.ai"); never an account name nor a token. */
  method: string | null;
  /** The command or check the state came from, for the person to run it themselves. */
  checkedWith: string | null;
}

export interface CliModels {
  /** cli: listed by the CLI itself; suggested: aliases the CLI accepts; none: no list. */
  source: "cli" | "suggested" | "none";
  list: string[];
  truncated: boolean;
  reasoningEfforts?: Record<string, string[]>;
  /** Values advertised by the CLI flag, before model or account limits. */
  cliEfforts?: string[];
  variants?: Record<string, string[]>;
  /** The model set in the CLI's own configuration, when readable. */
  configured: string | null;
  /** The file `configured` came from. */
  configuredIn: string | null;
  /** The model to preselect: the configured one, else the first of the list (not for opencode), else null (the CLI's own default). */
  suggestedDefault: string | null;
  /** Why the CLI's listing failed, when it did (the suggestions and the configured model are still given). */
  problem: "TIMEOUT" | "COMMAND_FAILED" | "UNRECOGNIZED_OUTPUT" | null;
}

export interface CliCommandLine {
  command: string;
  args: string[];
  /** The line to type in a terminal. */
  display: string;
}

export interface CliProviderStatus {
  id: CliProviderId;
  name: string;
  command: string;
  installed: boolean;
  /** Absolute path of the executable found on PATH, or null. */
  path: string | null;
  version: string | null;
  login: CliLogin;
  /** null when the models were not asked for. */
  models: CliModels | null;
  loginCommand: CliCommandLine;
  install: string;
  /** ISO time this CLI was detected (a cached answer keeps the time of its detection). */
  checkedAt: string;
}

export interface CliStatusReport {
  checkedAt: string;
  timeoutMs: number;
  providers: CliProviderStatus[];
}

// ---- running a CLI --------------------------------------------------------------------------------------------------------

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** A spawn error (the executable could not start). */
  error: string | null;
}

export type CliRunner = (file: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number; platform: NodeJS.Platform; cwd?: string | undefined }) => Promise<RunResult>;

const WINDOWS_RUNNABLE = [".exe", ".cmd", ".bat", ".com"];

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The absolute path of a command on PATH. On Windows only PATHEXT extensions a process can start are tried
 * (.exe/.cmd/.bat/.com, in PATHEXT order): the extensionless sh script and the .ps1 of an npm shim are skipped.
 */
export function resolveCliExecutable(command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const pathValue = (platform === "win32" ? env.Path ?? env.PATH : env.PATH ?? env.Path) ?? "";
  const delimiter = platform === "win32" ? ";" : ":";
  const exts =
    platform === "win32"
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .map((e) => e.trim().toLowerCase())
          .filter((e) => WINDOWS_RUNNABLE.includes(e))
      : [""];
  for (const dir of pathValue.split(delimiter)) {
    if (!dir.trim()) continue;
    for (const ext of exts) {
      const candidate = path.join(dir.trim(), command + ext);
      if (!isFile(candidate)) continue;
      if (platform !== "win32") {
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
        } catch {
          continue;
        }
      }
      return candidate;
    }
  }
  return null;
}

/** The script an npm .cmd shim runs with node (`"%dp0%\node_modules\...\cli.js"`), when it is one and the file exists. */
export function npmShimTarget(file: string): string | null {
  if (!/\.cmd$/i.test(file)) return null;
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const match = /%~?dp0%?\\([^"\r\n]+?\.(?:c|m)?js)"/i.exec(text);
  if (!match?.[1]) return null;
  const target = path.join(path.dirname(file), match[1].replace(/\\/g, path.sep));
  return isFile(target) ? target : null;
}

/**
 * The program an npm .cmd shim starts directly (`"%dp0%\node_modules\...\opencode.exe" %*`), when it is one and the
 * file exists: a package that ships a native binary (OpenCode 2) has no script for node to run.
 */
export function npmShimBinary(file: string): string | null {
  if (!/\.cmd$/i.test(file)) return null;
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  // The whole line is the program and the arguments it passes on: a shim that runs a script with a node.exe next to it is not one.
  const match = /^[ \t]*"%~?dp0%?\\([^"\r\n]+?\.exe)"[ \t]+%\*[ \t]*$/im.exec(text);
  if (!match?.[1]) return null;
  const target = path.join(path.dirname(file), match[1].replace(/\\/g, path.sep));
  return isFile(target) ? target : null;
}

/** How a resolved executable is started without a shell: the program, its arguments and whether they are verbatim. */
export function spawnPlan(file: string, args: readonly string[], platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): { program: string; args: string[]; verbatim: boolean } {
  for (const arg of args) if (!SAFE_ARG.test(arg)) throw new Error(`refused argument: ${arg}`);
  if (platform === "win32" && /\.(cmd|bat)$/i.test(file)) {
    const target = npmShimTarget(file);
    if (target) return { program: process.execPath, args: [target, ...args], verbatim: false };
    const binary = npmShimBinary(file);
    if (binary) return { program: binary, args: [...args], verbatim: false };
    // Not an npm shim: cmd.exe runs it. The path comes from PATH and the arguments are constants; a path with a
    // character cmd.exe would expand inside quotes is refused.
    if (/["%^!\r\n]/.test(file)) throw new Error("refused path");
    return { program: env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `""${file}" ${args.join(" ")}"`], verbatim: true };
  }
  return { program: file, args: [...args], verbatim: false };
}

function killTree(pid: number | undefined, platform: NodeJS.Platform, child: { kill(signal?: NodeJS.Signals): boolean }): void {
  if (platform === "win32" && pid !== undefined) {
    try {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5_000, stdio: "ignore" });
      return;
    } catch {
      // fall through to a plain kill
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // already gone
  }
}

/** The default runner: no shell, no stdin, hidden window, output capped, killed at the timeout. */
export const defaultRunner: CliRunner = (file, args, { env, timeoutMs, platform, cwd }) =>
  new Promise((resolve) => {
    let plan: ReturnType<typeof spawnPlan>;
    try {
      plan = spawnPlan(file, args, platform, env);
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: "", timedOut: false, error: (error as Error).message });
      return;
    }
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (result: RunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const child = spawn(plan.program, plan.args, {
      cwd,
      env: { ...env, NO_COLOR: "1", FORCE_COLOR: "0" },
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: plan.verbatim,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      killTree(child.pid, platform, child);
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish({ code: null, stdout, stderr, timedOut: true, error: null });
    }, timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk;
    });
    child.on("error", (error) => finish({ code: null, stdout, stderr, timedOut: false, error: error.message }));
    child.on("close", (code) => finish({ code, stdout, stderr, timedOut: false, error: null }));
  });

// ---- parsing ----------------------------------------------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
const BOX = /[─-╿●○•◆◇❯]/g;

export function plainText(text: string): string {
  return text.replace(ANSI, "").replace(BOX, " ").replace(/\r/g, "");
}

/** The first version number of a `--version` output. */
export function parseVersion(text: string): string | null {
  const match = /\bv?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)/.exec(plainText(text));
  return match?.[1] ?? null;
}

/** A short, harmless label of the login method (letters, digits, spaces, dots and dashes); anything else is dropped. */
function methodLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/[.!]+$/, "");
  return /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(trimmed) && !trimmed.includes("@") ? trimmed : null;
}

type Parsed = { state: LoginState; reason: LoginReason; method: string | null };

function failed(r: RunResult): Parsed | null {
  if (r.timedOut) return { state: "unknown", reason: "TIMEOUT", method: null };
  if (r.error !== null) return { state: "unknown", reason: "COMMAND_FAILED", method: null };
  return null;
}

/** `claude auth status`: a JSON object with `loggedIn` (and `authMethod`); older versions print text. */
export function parseClaudeStatus(r: RunResult): Parsed {
  const early = failed(r);
  if (early) return early;
  const text = plainText(r.stdout);
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const doc = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
      if (typeof doc.loggedIn === "boolean") {
        return { state: doc.loggedIn ? "logged-in" : "not-logged-in", reason: "STATUS_COMMAND", method: doc.loggedIn ? methodLabel(doc.authMethod) : null };
      }
    } catch {
      // not JSON: read it as text below
    }
  }
  return textStatus(`${text}\n${plainText(r.stderr)}`, r.code);
}

/** `codex login status`: "Logged in using ChatGPT" / "Not logged in" (stdout or stderr). */
export function parseCodexStatus(r: RunResult): Parsed {
  const early = failed(r);
  if (early) return early;
  return textStatus(`${plainText(r.stdout)}\n${plainText(r.stderr)}`, r.code);
}

function textStatus(text: string, code: number | null): Parsed {
  if (/\bnot\s+(logged|signed)\s+in\b|\bnot\s+authenticated\b|\bno\s+credentials?\b/i.test(text)) return { state: "not-logged-in", reason: "STATUS_COMMAND", method: null };
  const using = /\blogged\s+in\s+(?:using|with|via)\s+([^\r\n]+)/i.exec(text);
  if (using) return { state: "logged-in", reason: "STATUS_COMMAND", method: methodLabel(using[1]) };
  if (/\b(logged|signed)\s+in\b|\bauthenticated\b/i.test(text)) return { state: "logged-in", reason: "STATUS_COMMAND", method: null };
  return { state: "unknown", reason: code === 0 ? "UNRECOGNIZED_OUTPUT" : "COMMAND_FAILED", method: null };
}

/**
 * `opencode auth list`. OpenCode 2: one line per login (`<provider>  <label>  stored`), or "No authenticated
 * integrations" when there is none. OpenCode 1: one line per stored credential, then "N credentials".
 */
export function parseOpencodeStatus(r: RunResult): Parsed {
  const early = failed(r);
  if (early) return early;
  const text = `${plainText(r.stdout)}\n${plainText(r.stderr)}`;
  const count = /\b(\d+)\s+credentials?\b/i.exec(text);
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const entries = lines.filter((l) => /\b(oauth|api|stored|env|environment|wellknown|key)\s*$/i.test(l));
  if (entries.length > 0 || (count && Number(count[1]) > 0)) return { state: "logged-in", reason: "STATUS_COMMAND", method: null };
  if ((count && Number(count[1]) === 0) || /\bno\s+credentials?\b|\bno\s+authenticated\s+integrations\b/i.test(text)) return { state: "not-logged-in", reason: "STATUS_COMMAND", method: null };
  return { state: "unknown", reason: r.code === 0 ? "UNRECOGNIZED_OUTPUT" : "COMMAND_FAILED", method: null };
}

/**
 * `agy login --status`: exit code 0 and "Signed in as <account> (<method>)." when signed in, 1 otherwise. The account
 * is never kept: only the state and the method between the parentheses. An exit code 1 that is a usage error (a
 * version without the option) says nothing about the login.
 */
export function parseAntigravityStatus(r: RunResult): Parsed {
  const early = failed(r);
  if (early) return early;
  const text = `${plainText(r.stdout)}\n${plainText(r.stderr)}`;
  const signedOut = /\bnot\s+(signed|logged)\s+in\b|\bnot\s+authenticated\b|\bno\s+credentials?\b/i.test(text);
  if (r.code === 0 && !signedOut && /\b(signed|logged)\s+in\b/i.test(text)) {
    return { state: "logged-in", reason: "STATUS_COMMAND", method: methodLabel(/\(([^()\r\n]+)\)\s*\.?\s*$/m.exec(text)?.[1]) };
  }
  const usageError = /\bflag\b|\busage\b|\bunknown\s+(command|option)\b/i.test(text);
  if (signedOut || (r.code === 1 && !usageError)) return { state: "not-logged-in", reason: "STATUS_COMMAND", method: null };
  return { state: "unknown", reason: r.code === 0 ? "UNRECOGNIZED_OUTPUT" : "COMMAND_FAILED", method: null };
}

/** `agy models`: a progress line, then one model per line as `<name><TAB><title>`. The names, in the order printed. */
export function parseAntigravityModels(stdout: string): string[] {
  return plainText(stdout)
    .split("\n")
    .filter((l) => l.includes("\t"))
    .map((l) => (l.split("\t")[0] ?? "").trim())
    .filter((name) => MODEL_ID.test(name));
}

/** `opencode models`: one provider/model id per line. */
export function parseOpencodeModels(stdout: string): string[] {
  return plainText(stdout)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.includes("/") && MODEL_ID.test(l));
}

/** `codex debug models`: JSON `{ models: [{ slug, visibility }] }`; hidden models are left out. */
export function parseCodexModels(stdout: string): string[] | null {
  return codexCatalog(stdout)?.map((model) => model.slug) ?? null;
}

function codexCatalog(stdout: string): Array<{ slug: string; efforts?: string[] }> | null {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return null;
  }
  const models = doc !== null && typeof doc === "object" ? (doc as { models?: unknown }).models : undefined;
  if (!Array.isArray(models)) return null;
  const out: Array<{ slug: string; efforts?: string[] }> = [];
  for (const item of models) {
    if (item === null || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.visibility === "hide") continue;
    if (typeof rec.slug !== "string" || !MODEL_ID.test(rec.slug)) continue;
    const levels = rec.supported_reasoning_levels;
    const efforts = Array.isArray(levels) ? optionIds(levels.map((level) => level?.effort)) : undefined;
    out.push({ slug: rec.slug, ...(efforts ? { efforts } : {}) });
  }
  return out;
}

function optionIds(values: unknown[]): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)))];
}

function claudeEfforts(stdout: string): string[] {
  const help = plainText(stdout).match(/(?:^|\n)[ \t]+--effort\s+<[^>]+>[^\n]*(?:\n[ \t]+[^\n-][^\n]*)*/)?.[0];
  return optionIds((help?.match(/\(([a-z][a-z0-9 _,-]*)\)/i)?.[1] ?? "").split(",").map((id) => id.trim()));
}

/** OpenCode 2's model.list response contains enabled model aliases and resolved variants. */
function opencodeCatalog(stdout: string): Record<string, string[]> | null {
  try {
    const { data } = JSON.parse(stdout);
    if (!Array.isArray(data)) return null;
    return Object.fromEntries(data.flatMap((model) => {
      if (!model?.enabled || typeof model.id !== "string" || typeof model.providerID !== "string") return [];
      const id = `${model.providerID}/${model.id}`;
      if (!MODEL_ID.test(id)) return [];
      return [[id, Array.isArray(model.variants) ? optionIds(model.variants.map((variant: { id?: string } | null) => variant?.id)) : []]];
    }));
  } catch {
    return null;
  }
}

/** The top-level `model = "..."` of a Codex config.toml (before the first [table]). */
export function codexConfigModel(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break;
    const match = /^\s*model\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
    if (match) {
      const value = (match[1] ?? match[2] ?? "").trim();
      return MODEL_ID.test(value) ? value : null;
    }
  }
  return null;
}

// ---- the configured model and the credential presence -----------------------------------------------------------------------

function homeOf(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const fromEnv = platform === "win32" ? env.USERPROFILE ?? env.HOME : env.HOME ?? env.USERPROFILE;
  return fromEnv && fromEnv.trim() !== "" ? fromEnv : os.homedir();
}

function readSmall(file: string): string | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function jsonModel(file: string, pick: (doc: Record<string, unknown>) => unknown): { model: string; file: string } | null {
  const text = readSmall(file);
  if (text === null) return null;
  const doc = parseJsonc(text, [], { allowTrailingComma: true }) as unknown;
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return null;
  const value = pick(doc as Record<string, unknown>);
  return typeof value === "string" && MODEL_ID.test(value.trim()) ? { model: value.trim(), file } : null;
}

/** The model set in the CLI's own configuration file (a configuration file only: never a credential file). */
export function configuredModel(id: CliProviderId, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): { model: string; file: string } | null {
  const home = homeOf(env, platform);
  switch (id) {
    case "codex-cli": {
      const file = path.join(env.CODEX_HOME && env.CODEX_HOME.trim() !== "" ? env.CODEX_HOME : path.join(home, ".codex"), "config.toml");
      const text = readSmall(file);
      const model = text === null ? null : codexConfigModel(text);
      return model ? { model, file } : null;
    }
    case "claude-code": {
      const dir = env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR.trim() !== "" ? env.CLAUDE_CONFIG_DIR : path.join(home, ".claude");
      return jsonModel(path.join(dir, "settings.json"), (d) => d.model);
    }
    case "opencode":
      // A review runs OpenCode without the person's own configuration files (see cliEnvOf), so the model one of them
      // names is not the model a review would use, and may belong to a provider only that file defines.
      return null;
    case "antigravity-cli":
      // The models offered are exactly the ones `agy models` lists for the account: no file adds one.
      return null;
  }
}

// ---- the status ------------------------------------------------------------------------------------------------------------

export interface CliStatusOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  platform?: NodeJS.Platform;
  runner?: CliRunner;
  /** Limit of each status and version command (default 8 s). */
  timeoutMs?: number;
  /** Limit of a model listing (default 20 s). */
  modelsTimeoutMs?: number;
  /** false: no model listing (faster; `models` is null). */
  models?: boolean;
  only?: readonly CliProviderId[];
}

// ---- the detection cache (in memory, per server process, never written to disk) ----------------------------------------------
//
// One entry per CLI and workspace holds the whole detection (path, version, login, models, `checkedAt`). It expires after the
// catalog TTL, is replaced by a refresh, dropped when the login terminal opens, and never created from a detection that failed
// to answer (a timeout or a command error), so the next request tries again.
interface DetectionEntry {
  status: CliProviderStatus;
  /** What the login state depends on (see loginContextOf); null when the CLI was not found. */
  context: string | null;
}

const detectionCache = new Map<string, DetectionEntry>();
/** Detections in flight, so two requests at once start the CLIs once. */
const detectionInflight = new Map<string, Promise<CliProviderStatus>>();
/** Login states a plan asked for itself (cliLoginForPlan), by CLI and login context. */
const planLoginCache = new Map<string, { context: string; state: LoginState; reason: LoginReason; checkedAt: number }>();

export function clearCliStatusCache(): void {
  detectionCache.clear();
  detectionInflight.clear();
  planLoginCache.clear();
}

/** Drops one CLI's cached detection (its login terminal was opened: the next check asks the CLI again). */
export function dropCliStatusEntry(id: CliProviderId): void {
  const prefix = `${id}\0`;
  for (const key of detectionCache.keys()) if (key.startsWith(prefix)) detectionCache.delete(key);
  for (const key of detectionInflight.keys()) if (key.startsWith(prefix)) detectionInflight.delete(key);
  for (const key of planLoginCache.keys()) if (key.startsWith(prefix)) planLoginCache.delete(key);
}

/**
 * What a CLI's login state depends on: the executable and the folders JGates gives it (the JGates Codex home, the
 * home folder, the configuration folders). Two answers with the same context are answers to the same question.
 */
function loginContextOf(file: string, env: NodeJS.ProcessEnv): string {
  return JSON.stringify([file, ...["CODEX_HOME", "HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "OPENCODE_CONFIG_DIR", "XDG_DATA_HOME"].map((k) => env[k] ?? null)]);
}

/**
 * The environment JGates starts a CLI with: Codex gets the JGates Codex home (its login, status and models are those of
 * JGates reviews, not the person's own ~/.codex); Antigravity gets the JGates Antigravity home as its home folder (no
 * rules, skills, hooks or MCP servers of the person; its login is in the system keyring, so it is the person's own);
 * OpenCode gets the environment of a review, whole (the JGates OpenCode configuration folder, no configuration of the
 * project, and only the variables a review process gets: its login is in its own data folder, so it is the person's
 * own, and the models it lists are the ones a review can use); every other CLI the caller's environment as it is.
 */
export function cliEnvOf(id: CliProviderId, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  if (id === "opencode") {
    try {
      return opencodeEnv(env, prepareJgatesOpencodeConfigDir({ env, platform }));
    } catch {
      // A folder JGates cannot prepare (a customization someone put there): the status still asks with that folder; a
      // review refuses to run with it and says why.
      return opencodeEnv(env, jgatesOpencodeConfigDir({ env, platform }));
    }
  }
  if (id === "antigravity-cli") {
    try {
      return antigravityHomeEnv(env, prepareJgatesAntigravityHome({ env, platform }), platform);
    } catch {
      // A folder JGates cannot prepare (a customization someone put there): the status still asks with that folder; a
      // review refuses to run with it and says why.
      return antigravityHomeEnv(env, jgatesAntigravityHome({ env, platform }), platform);
    }
  }
  if (id !== "codex-cli") return env;
  try {
    return { ...env, CODEX_HOME: prepareJgatesCodexHome({ env, platform }) };
  } catch {
    // A folder JGates cannot prepare (an instruction file someone put there): the status still asks that folder; a
    // review refuses to run with it and says why.
    return { ...env, CODEX_HOME: jgatesCodexHome({ env, platform }) };
  }
}

export function commandLineOf(spec: CliSpec, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): CliCommandLine {
  const display = spec.id === "codex-cli" ? jgatesCodexLoginCommand(jgatesCodexHome({ env, platform }), platform) : [spec.command, ...spec.loginArgs].join(" ");
  return { command: spec.command, args: [...spec.loginArgs], display };
}

async function listedModels(spec: CliSpec, file: string, run: CliRunner, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, timeoutMs: number, cwd?: string): Promise<{ list: string[] | null; problem: CliModels["problem"] } & Pick<CliModels, "reasoningEfforts" | "cliEfforts" | "variants">> {
  const deadline = Date.now() + timeoutMs;
  const ask = (args: readonly string[]) => run(file, args, { env, timeoutMs: Math.max(1, deadline - Date.now()), platform, cwd });
  const ok = (r: RunResult) => !r.timedOut && r.error === null && r.code === 0;
  if (spec.id === "claude-code") {
    const help = await ask(["--help"]);
    const efforts = ok(help) ? claudeEfforts(help.stdout) : [];
    return { list: null, problem: null, ...(efforts.length ? { cliEfforts: efforts } : {}) };
  }
  if (!spec.modelsArgs) return { list: null, problem: null };
  if (spec.id === "antigravity-cli") {
    // Exactly what `agy models` prints for the account, in its order: the effort is part of each name.
    const r = await ask(spec.modelsArgs);
    if (r.timedOut) return { list: null, problem: "TIMEOUT" };
    if (r.error !== null || r.code !== 0) return { list: null, problem: "COMMAND_FAILED" };
    const names = parseAntigravityModels(r.stdout);
    return names.length > 0 ? { list: names, problem: null } : { list: null, problem: "UNRECOGNIZED_OUTPUT" };
  }
  if (spec.id === "opencode") {
    // The catalog of its private server, with the variants of each model; the plain list when that gives nothing.
    const detailed = await ask(["api", "model.list", "--standalone"]);
    if (detailed.timedOut) return { list: null, problem: "TIMEOUT" };
    if (ok(detailed)) {
      const variants = opencodeCatalog(detailed.stdout);
      if (variants && Object.keys(variants).length > 0) return { list: Object.keys(variants).sort(), problem: null, variants };
    }
  }
  const r = await ask(spec.modelsArgs);
  let list: string[] | null = null;
  let problem: CliModels["problem"] = null;
  if (r.timedOut) problem = "TIMEOUT";
  else if (r.error !== null || r.code !== 0) problem = "COMMAND_FAILED";
  else {
    if (spec.id === "codex-cli") {
      const catalog = codexCatalog(r.stdout);
      if (catalog?.length) {
        return {
          list: catalog.map((model) => model.slug),
          problem: null,
          reasoningEfforts: Object.fromEntries(catalog.flatMap(({ slug, efforts }) => efforts ? [[slug, efforts]] : [])),
        };
      }
    } else {
      list = parseOpencodeModels(r.stdout);
    }
    if (list === null || list.length === 0) {
      problem = "UNRECOGNIZED_OUTPUT";
      list = null;
    }
  }
  return { list, problem };
}

/** A detection of one CLI and whether every command of it answered (a timeout or a command error makes it uncacheable). */
interface Detected {
  status: CliProviderStatus;
  answered: boolean;
  context: string | null;
}

async function statusOf(spec: CliSpec, options: Required<Pick<CliStatusOptions, "timeoutMs" | "modelsTimeoutMs" | "models">> & { env: NodeJS.ProcessEnv; platform: NodeJS.Platform; runner: CliRunner; cwd: string | undefined }): Promise<Detected> {
  const { platform, runner, cwd } = options;
  // The person's environment, for the model they set in the CLI itself; the CLI's own commands run with the
  // environment JGates gives it (Codex: the JGates Codex home, so the login shown is the one reviews use).
  const personEnv = options.env;
  const env = cliEnvOf(spec.id, personEnv, platform);
  const file = resolveCliExecutable(spec.command, env, platform);
  const base = { id: spec.id, name: spec.name, command: spec.command, loginCommand: commandLineOf(spec, env, platform), install: spec.install };
  if (!file) {
    const status: CliProviderStatus = { ...base, installed: false, path: null, version: null, login: { state: "unknown", reason: "NOT_INSTALLED", method: null, checkedWith: null }, models: null, checkedAt: new Date().toISOString() };
    return { status, answered: true, context: null };
  }
  const versionRun = runner(file, ["--version"], { env, timeoutMs: options.timeoutMs, platform });
  const statusRun = runner(file, spec.statusArgs, { env, timeoutMs: options.timeoutMs, platform });
  const versionOf = (r: RunResult) => r.timedOut || r.error !== null ? null : parseVersion(`${r.stdout}\n${r.stderr}`);
  const modelsRun = !options.models ? null : listedModels(spec, file, runner, env, platform, options.modelsTimeoutMs, cwd);
  const [versionResult, statusResult, modelsResult] = await Promise.all([versionRun, statusRun, modelsRun]);

  const login: CliLogin = { ...STATUS_PARSERS[spec.id](statusResult), checkedWith: [spec.command, ...spec.statusArgs].join(" ") };

  let models: CliModels | null = null;
  if (options.models) {
    const configured = configuredModel(spec.id, personEnv, platform);
    const fromCli = modelsResult?.list ?? null;
    const offered = fromCli ?? [...spec.suggested];
    const merged = [...new Set([...(configured ? [configured.model] : []), ...offered])];
    models = {
      source: fromCli ? "cli" : spec.suggested.length > 0 ? "suggested" : "none",
      list: merged.slice(0, MAX_MODELS),
      truncated: merged.length > MAX_MODELS,
      configured: configured?.model ?? null,
      configuredIn: configured?.file ?? null,
      // opencode lists every model of every provider it knows: no first one is a sensible default, its own default applies.
      suggestedDefault: configured?.model ?? (spec.id === "opencode" ? null : merged[0] ?? null),
      problem: modelsResult?.problem ?? null,
      ...(modelsResult?.reasoningEfforts ? { reasoningEfforts: modelsResult.reasoningEfforts } : {}),
      ...(modelsResult?.cliEfforts ? { cliEfforts: modelsResult.cliEfforts } : {}),
      ...(modelsResult?.variants ? { variants: modelsResult.variants } : {}),
    };
  }
  const version = versionOf(versionResult);
  const answered =
    !versionResult.timedOut &&
    versionResult.error === null &&
    !statusResult.timedOut &&
    statusResult.error === null &&
    (models === null || models.problem === null);
  return { status: { ...base, installed: true, path: file, version, login, models, checkedAt: new Date().toISOString() }, answered, context: loginContextOf(file, env) };
}

function detectOne(id: CliProviderId, options: CliStatusOptions, models: boolean): Promise<Detected> {
  return statusOf(SPECS[id], {
    env: options.env ?? process.env,
    cwd: options.cwd,
    platform: options.platform ?? process.platform,
    runner: options.runner ?? defaultRunner,
    timeoutMs: options.timeoutMs ?? STATUS_TIMEOUT_MS,
    modelsTimeoutMs: options.modelsTimeoutMs ?? MODELS_TIMEOUT_MS,
    models,
  });
}

function idsOf(options: CliStatusOptions): CliProviderId[] {
  return options.only && options.only.length > 0 ? CLI_PROVIDER_IDS.filter((id) => options.only?.includes(id)) : [...CLI_PROVIDER_IDS];
}

/** The state of every agent CLI (or of `only`), detected live now (no cache: `jgates providers` uses it), each command bounded in time. */
export async function cliProvidersStatus(options: CliStatusOptions = {}): Promise<CliStatusReport> {
  const providers = (await Promise.all(idsOf(options).map((id) => detectOne(id, options, options.models !== false)))).map((d) => d.status);
  return { checkedAt: new Date().toISOString(), timeoutMs: options.timeoutMs ?? STATUS_TIMEOUT_MS, providers };
}

/**
 * The same answer for the local server: from the detection cache, starting no process for a CLI that has an entry.
 * `refresh` detects again (all of `only`, or all four) and replaces their entries. A CLI without an entry is detected
 * once (concurrent requests share the detection) and cached unless a command timed out or failed. `models: false`
 * answers with the models left out; a CLI without an entry is then detected without the listing and not cached.
 * The report's `checkedAt` is the latest `checkedAt` of the entries it carries.
 */
export async function cachedCliProvidersStatus(options: CliStatusOptions & { refresh?: boolean } = {}): Promise<CliStatusReport> {
  const withModels = options.models !== false;
  const refresh = options.refresh === true;
  const providers = await Promise.all(
    idsOf(options).map(async (id): Promise<CliProviderStatus> => {
      const key = `${id}\0${options.cwd ?? process.cwd()}`;
      if (!refresh) {
        const cached = detectionCache.get(key);
        if (cached && Date.now() - Date.parse(cached.status.checkedAt) < PROVIDER_CATALOG_TTL_MS) {
          return withModels ? cached.status : { ...cached.status, models: null };
        }
      }
      if (!withModels && !refresh) return (await detectOne(id, options, false)).status;
      if (refresh) detectionCache.delete(key);
      let running = refresh ? undefined : detectionInflight.get(key);
      if (!running) {
        const started: Promise<CliProviderStatus> = detectOne(id, options, true)
          .then((d) => {
            // Only the detection still in flight for this CLI may fill the entry (a login drop or a newer refresh wins).
            if (d.answered && detectionInflight.get(key) === started) detectionCache.set(key, { status: d.status, context: d.context });
            return d.status;
          })
          .finally(() => {
            if (detectionInflight.get(key) === started) detectionInflight.delete(key);
          });
        detectionInflight.set(key, started);
        running = started;
      }
      const status = await running;
      return withModels ? status : { ...status, models: null };
    }),
  );
  const latest = providers.reduce((a, p) => (p.checkedAt > a ? p.checkedAt : a), "");
  return { checkedAt: latest || new Date().toISOString(), timeoutMs: options.timeoutMs ?? STATUS_TIMEOUT_MS, providers };
}

// ---- the login check of a review plan ----------------------------------------------------------------------------------------
//
// A review plan is built synchronously (the preview, `jgates semantic plan`, `jgates semantic run`, a queue's start), and
// a review that would end with "not logged in" must not start. The plan asks here, bounded: a fresh answer of the
// detection cache (or of an earlier plan) is reused, otherwise the CLI's own status command runs once, through a small
// node process (cli-status-probe) that uses the same runner as the detection, so a CLI that hangs is killed with its
// process tree. A state that stays unknown (a timeout, an answer not understood) never blocks: the review's own check
// before its first stage stays the last guard.

/** Limit of the status command a plan runs (the probe process gets PLAN_PROBE_GRACE_MS more to start and to stop). */
export const PLAN_LOGIN_TIMEOUT_MS = 5_000;
const PLAN_PROBE_GRACE_MS = 4_000;
/** How long a "not logged in" (or unknown) answer is reused: a person who logged in elsewhere sees the plan change soon. */
const PLAN_NOT_LOGGED_IN_REUSE_MS = 30_000;
/** Set to "off", a plan does not check the agent CLI (test harnesses that never start a real CLI); the run's own check stays. */
export const PLAN_LOGIN_CHECK_ENV = "JGATES_AGENT_LOGIN_PREFLIGHT";

const PROBE_SCRIPT = (() => {
  const self = fileURLToPath(import.meta.url);
  return path.join(path.dirname(self), `cli-status-probe${path.extname(self) || ".js"}`);
})();

const STATUS_PARSERS: Record<CliProviderId, (r: RunResult) => Parsed> = { "claude-code": parseClaudeStatus, "codex-cli": parseCodexStatus, opencode: parseOpencodeStatus, "antigravity-cli": parseAntigravityStatus };

export interface PlanLoginAnswer {
  id: CliProviderId;
  name: string;
  installed: boolean;
  state: LoginState;
  reason: LoginReason;
  /** cache: a fresh answer of the detection cache or of an earlier plan; status-command: asked now; not-installed: no executable. */
  source: "cache" | "status-command" | "not-installed";
  loginCommand: CliCommandLine;
  install: string;
}

/** The executable a review would start for `command` (the settings' own command, else the CLI's name), or null when there is none; undefined when it cannot be told. */
function planExecutable(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null | undefined {
  if (/[\\/]/.test(command)) return isFile(command) ? path.resolve(command) : null;
  if (path.extname(command) !== "") return undefined;
  return resolveCliExecutable(command, env, platform);
}

function freshPlanLogin(id: CliProviderId, context: string, now: number): { state: LoginState; reason: LoginReason } | null {
  const answers: Array<{ state: LoginState; reason: LoginReason; at: number }> = [];
  const prefix = `${id}\0`;
  for (const [key, entry] of detectionCache) {
    if (key.startsWith(prefix) && entry.context === context) answers.push({ state: entry.status.login.state, reason: entry.status.login.reason, at: Date.parse(entry.status.checkedAt) });
  }
  const own = planLoginCache.get(`${id}\0${context}`);
  if (own) answers.push({ state: own.state, reason: own.reason, at: own.checkedAt });
  const newest = answers.sort((a, b) => b.at - a.at)[0];
  if (!newest) return null;
  const reuse = newest.state === "logged-in" ? PROVIDER_CATALOG_TTL_MS : PLAN_NOT_LOGGED_IN_REUSE_MS;
  return now - newest.at < reuse ? { state: newest.state, reason: newest.reason } : null;
}

/** Runs one status command synchronously through the probe process; a probe that fails says nothing about the login. */
function runStatusSync(file: string, args: readonly string[], cliEnv: NodeJS.ProcessEnv, ownEnv: NodeJS.ProcessEnv, timeoutMs: number): RunResult {
  const r = spawnSync(process.execPath, [PROBE_SCRIPT], {
    input: JSON.stringify({ file, args, env: cliEnv, timeoutMs }),
    env: ownEnv,
    encoding: "utf8",
    timeout: timeoutMs + PLAN_PROBE_GRACE_MS,
    killSignal: "SIGKILL",
    windowsHide: true,
    maxBuffer: MAX_OUTPUT * 3,
  });
  const empty = { code: null, stdout: "", stderr: "" };
  if (r.error) return { ...empty, timedOut: (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT", error: (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? null : r.error.message };
  try {
    const out = JSON.parse(r.stdout) as RunResult;
    return { code: typeof out.code === "number" ? out.code : null, stdout: String(out.stdout ?? ""), stderr: String(out.stderr ?? ""), timedOut: out.timedOut === true, error: out.error === null ? null : String(out.error) };
  } catch {
    return { ...empty, timedOut: false, error: `status probe failed (exit ${String(r.status)})` };
  }
}

/**
 * Whether the agent CLI a review would run is installed and logged in, as JGates runs it (cliEnvOf): for the plan of a
 * review, synchronously and bounded in time. null when it is not checked (PLAN_LOGIN_CHECK_ENV=off, or a `command`
 * that cannot be resolved the way the review resolves it). Never reads a credential.
 */
export function cliLoginForPlan(id: CliProviderId, options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; command?: string | null; timeoutMs?: number } = {}): PlanLoginAnswer | null {
  const personEnv = options.env ?? process.env;
  if (personEnv[PLAN_LOGIN_CHECK_ENV] === "off") return null;
  const platform = options.platform ?? process.platform;
  const spec = SPECS[id];
  const env = cliEnvOf(id, personEnv, platform);
  const base = { id, name: spec.name, loginCommand: commandLineOf(spec, env, platform), install: spec.install };
  const command = options.command && options.command.trim() !== "" ? options.command.trim() : spec.command;
  const file = planExecutable(command, env, platform);
  if (file === undefined) return null;
  if (file === null) return { ...base, installed: false, state: "unknown", reason: "NOT_INSTALLED", source: "not-installed" };
  const context = loginContextOf(file, env);
  const now = Date.now();
  const cached = freshPlanLogin(id, context, now);
  if (cached) return { ...base, installed: true, ...cached, source: "cache" };
  const r = runStatusSync(file, spec.statusArgs, env, personEnv, options.timeoutMs ?? PLAN_LOGIN_TIMEOUT_MS);
  const parsed = STATUS_PARSERS[id](r);
  // A timeout or a command that could not start is asked again next time.
  if (!r.timedOut && r.error === null) planLoginCache.set(`${id}\0${context}`, { context, state: parsed.state, reason: parsed.reason, checkedAt: now });
  return { ...base, installed: true, state: parsed.state, reason: parsed.reason, source: "status-command" };
}

// ---- the login terminal ------------------------------------------------------------------------------------------------------

export type TerminalSpawner = (program: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; verbatim: boolean }) => Promise<void>;

/** Starts a detached, visible process and resolves once it started (rejects when it could not). */
export const defaultTerminalSpawner: TerminalSpawner = (program, args, { env, verbatim }) =>
  new Promise((resolve, reject) => {
    const child = spawn(program, [...args], { env, detached: true, stdio: "ignore", shell: false, windowsHide: false, windowsVerbatimArguments: verbatim });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });

let terminalSpawnerOverride: TerminalSpawner | null = null;

/** Replaces the spawner of login terminals (tests); null restores the real one. */
export function setTerminalSpawner(spawner: TerminalSpawner | null): void {
  terminalSpawnerOverride = spawner;
}

export interface LoginTerminalResult {
  provider: CliProviderId;
  /** true when a terminal was started with the login command. */
  opened: boolean;
  /** windows-start, macos-terminal, or the Linux terminal used; null when none could be opened. */
  method: string | null;
  /** The login command, to show and to copy when no terminal could be opened. */
  command: CliCommandLine;
  /** Why no terminal was opened: NO_TERMINAL (Linux without a known terminal), SPAWN_FAILED. */
  reason: "NO_TERMINAL" | "SPAWN_FAILED" | null;
}

const LINUX_TERMINALS: ReadonlyArray<{ program: string; before: readonly string[] }> = [
  { program: "x-terminal-emulator", before: ["-e"] },
  { program: "gnome-terminal", before: ["--"] },
  { program: "konsole", before: ["-e"] },
  { program: "xfce4-terminal", before: ["-x"] },
  { program: "xterm", before: ["-e"] },
];

/** How a terminal running `command` is opened on the platform, or null when no terminal is known. */
export function terminalPlan(spec: CliSpec, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): { program: string; args: string[]; verbatim: boolean; method: string } | null {
  const line = commandLineOf(spec, env, platform);
  for (const arg of [line.command, ...line.args]) if (!SAFE_ARG.test(arg)) throw new Error(`refused argument: ${arg}`);
  const typed = [line.command, ...line.args].join(" ");
  // Codex logs in to the JGates Codex home (env carries it, see cliEnvOf): a terminal that does not inherit the
  // environment gets it on its command line.
  const codexHome = spec.id === "codex-cli" && env.CODEX_HOME ? env.CODEX_HOME : null;
  const title = `JGates - ${spec.name} login`;
  if (platform === "win32") {
    // cmd /c start "<title>" cmd /k <cli> <args>: a new console window that stays open after the login and inherits
    // this environment. Every word is a constant of this file.
    return { program: env.ComSpec ?? "cmd.exe", args: ["/d", "/c", "start", `"${title}"`, "cmd.exe", "/k", typed], verbatim: true, method: "windows-start" };
  }
  if (platform === "darwin") {
    // Terminal.app starts a fresh shell: the variable goes in the script, quoted for sh and then for AppleScript.
    const script = codexHome ? `export CODEX_HOME='${codexHome.replace(/'/g, `'\\''`)}'; ${typed}` : typed;
    return {
      program: "osascript",
      args: ["-e", `tell application "Terminal" to do script "${script.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`, "-e", 'tell application "Terminal" to activate'],
      verbatim: false,
      method: "macos-terminal",
    };
  }
  const prefix = codexHome ? ["env", `CODEX_HOME=${codexHome}`] : [];
  for (const terminal of LINUX_TERMINALS) {
    if (resolveCliExecutable(terminal.program, env, platform)) return { program: terminal.program, args: [...terminal.before, ...prefix, line.command, ...line.args], verbatim: false, method: terminal.program };
  }
  return null;
}

/** Opens a new visible terminal running the CLI's own login command; JGates itself never logs in. */
export async function openLoginTerminal(id: CliProviderId, options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; spawner?: TerminalSpawner } = {}): Promise<LoginTerminalResult> {
  const platform = options.platform ?? process.platform;
  const own = options.env ?? process.env;
  // Antigravity keeps its login in the system keyring, not in its home: `agy login` runs in the person's own
  // environment, exactly as they would type it, and the JGates Antigravity home then sees that login. OpenCode keeps
  // its login in its data folder, which a review shares with the person: `opencode auth login` runs the same way.
  const env = id === "antigravity-cli" || id === "opencode" ? own : cliEnvOf(id, own, platform);
  const spec = SPECS[id];
  const command = commandLineOf(spec, env, platform);
  const plan = terminalPlan(spec, platform, env);
  if (!plan) return { provider: id, opened: false, method: null, command, reason: "NO_TERMINAL" };
  const spawner = options.spawner ?? terminalSpawnerOverride ?? defaultTerminalSpawner;
  try {
    await spawner(plan.program, plan.args, { env, verbatim: plan.verbatim });
    return { provider: id, opened: true, method: plan.method, command, reason: null };
  } catch {
    return { provider: id, opened: false, method: plan.method, command, reason: "SPAWN_FAILED" };
  }
}
