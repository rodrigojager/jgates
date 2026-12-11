// How JGates keeps OpenCode from following anyone's setup but the one a review gives it. OpenCode has no option that
// skips what it loads: the instructions, agents, commands, skills, plugins and MCP servers of its global configuration
// folder (~/.config/opencode), the same of the folder it starts in and of every folder above it, the CLAUDE.md files
// and ~/.claude it reads as Claude Code would, and whatever the configuration variables of its environment name. So
// every OpenCode process JGates starts (a review, the login state, the model list) runs on a private server
// (--standalone, in the arguments of each command: the background service of OpenCode is the person's own, has their
// whole setup, and is never started nor asked) and gets an environment made here:
//
//  - OPENCODE_CONFIG_DIR is a folder inside the JGates data folder that holds nothing: it takes the place of the
//    person's global configuration folder. The login is not there: OpenCode keeps it in its data folder
//    (~/.local/share/opencode), which stays the person's own, so the login the person did in OpenCode itself stays in
//    use and JGates never reads it;
//  - OPENCODE_DISABLE_PROJECT_CONFIG=1: nothing of the folder it starts in, nor of the folders above it, is loaded
//    (AGENTS.md, opencode.json, .opencode/, .agents/, .claude/). The instruction files at the root of a reviewed
//    project stay in the staged folder as ordinary files to examine;
//  - OPENCODE_DISABLE_CLAUDE_CODE=1: no CLAUDE.md anywhere, and nothing of ~/.claude;
//  - of the caller's environment, only the variables named in OPENCODE_INHERITED_VARIABLES. No OPENCODE_* variable of
//    the person arrives (a configuration file or an inline configuration they named), nor PWD, which OpenCode takes
//    as its working folder instead of the folder it was started in, nor a provider key that exists only as a
//    variable: the providers of a review are the ones the person logged in to in OpenCode itself.
//
// Three things no variable turns off are refused or withheld instead:
//  - the machine-wide configuration folder (see opencodeManagedConfig) is loaded for every user: a review does not
//    run while it holds a configuration;
//  - an AGENTS.md in a subfolder is attached, as instructions, to the answer of every read in that subfolder: those
//    files are never staged (see opencodeFollows);
//  - the Git repository around the folder OpenCode starts in is its project, and its search tools read all of it: a
//    review does not start inside one (see gitRepositoryAbove).
// The skills of ~/.agents/skills are still found by OpenCode; the review agent denies every skill, which hides them
// from the model (the agent and its permission rules are the semantic-gate package's: openCodeInvestigationConfig).
//
// Verified with OpenCode 2.3.0 on Windows. The same variables exist on macOS and Linux, where it was not tested.
import fs from "node:fs";
import path from "node:path";
import { resolveHome, type HomeEnv } from "../home/index.js";
import { buildEnv, DEFAULT_ENV_ALLOWLIST } from "../runner/process.js";
import { holdsSomething } from "./antigravity-home.js";

/** The OpenCode configuration folder of JGates: <JGates data folder>/agent-cli/opencode-config (not created). */
export function jgatesOpencodeConfigDir(opts: HomeEnv = {}): string {
  return path.join(resolveHome(opts), "agent-cli", "opencode-config");
}

/**
 * What OpenCode loads from a configuration folder as someone's own setup: its configuration files (instructions,
 * plugins, MCP servers, agents, permissions) and the folders of agents, commands, plugins and skills.
 */
const OPENCODE_CONFIG_ENTRIES = ["opencode.json", "opencode.jsonc", "agent", "agents", "mode", "modes", "command", "commands", "plugin", "plugins", "skill", "skills"] as const;

/** The same, plus the global instructions: the JGates OpenCode configuration folder must hold none of them. */
export const OPENCODE_CONFIG_CUSTOMIZATIONS = ["AGENTS.md", ...OPENCODE_CONFIG_ENTRIES] as const;

/**
 * Creates the JGates OpenCode configuration folder (owner-only) and returns it. Throws when it holds a customization
 * (someone put one there): a review must not run with it, and JGates does not delete a file it did not write.
 */
export function prepareJgatesOpencodeConfigDir(opts: HomeEnv = {}): string {
  const dir = jgatesOpencodeConfigDir(opts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  const found = OPENCODE_CONFIG_CUSTOMIZATIONS.filter((name) => holdsSomething(path.join(dir, name)));
  if (found.length > 0) {
    throw new Error(`The OpenCode folder of JGates holds ${found.join(", ")} (${dir}); OpenCode would follow it in every review. Remove it and run again.`);
  }
  return dir;
}

/**
 * The variables of the caller's environment an OpenCode process gets: what any process JGates starts gets, where
 * OpenCode keeps its own data (the login, the cache, the state) when the person moved them, and, on Windows, where the
 * machine-wide configuration folder is.
 */
export const OPENCODE_INHERITED_VARIABLES: readonly string[] = [...DEFAULT_ENV_ALLOWLIST, "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "ProgramData"];

/** The whole environment of an OpenCode process started by JGates, with `dir` as its global configuration folder. */
export function opencodeEnv(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  return {
    ...buildEnv({}, { parentEnv: env, envAllowlist: OPENCODE_INHERITED_VARIABLES }),
    OPENCODE_CONFIG_DIR: dir,
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
  };
}

/** The same, with the JGates OpenCode configuration folder (created here; throws when it holds a customization). */
export function withJgatesOpencodeConfig(env: NodeJS.ProcessEnv, opts: Omit<HomeEnv, "env"> = {}): NodeJS.ProcessEnv {
  return opencodeEnv(env, prepareJgatesOpencodeConfigDir({ ...opts, env }));
}

/**
 * The configuration OpenCode loads for every user of the machine, whatever its variables say: what the folder an
 * administrator manages holds (%ProgramData%\opencode, /Library/Application Support/opencode, /etc/opencode). `env`
 * is the environment the OpenCode process gets. Empty when there is none, which is the usual case.
 */
export function opencodeManagedConfig(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] {
  const dir =
    platform === "win32"
      ? path.win32.join(env.ProgramData || "C:\\ProgramData", "opencode")
      : platform === "darwin"
        ? "/Library/Application Support/opencode"
        : "/etc/opencode";
  return OPENCODE_CONFIG_ENTRIES.map((name) => path.join(dir, name)).filter(holdsSomething);
}

/** Why a file of the scope is not given to OpenCode (the reason of its coverage gap). */
export const OPENCODE_WITHHELD_REASON =
  "withheld from OpenCode: it attaches this file, as instructions, to the answer of every read in the same folder, and no option of the CLI turns that off";

/**
 * Whether OpenCode would follow a file of the staged folder instead of examining it: an AGENTS.md in a subfolder.
 * When its read tool opens a file or lists a folder, it attaches every AGENTS.md between that place and the folder it
 * started in, as instructions. The AGENTS.md at the root is not one of them (it is the project's own, which the
 * environment made here turns off), and stays. Names are compared without letter case, as a case-insensitive file
 * system gives OpenCode the file under either spelling.
 */
export function opencodeFollows(scopePath: string): boolean {
  const parts = scopePath.split("/").filter((part) => part !== "");
  return parts.length > 1 && (parts.at(-1) ?? "").toLowerCase() === "agents.md";
}

/**
 * The root of the Git repository `startDir` is inside, or null: the nearest folder above it that holds `.git`.
 * OpenCode takes that repository as the project of the folder it starts in: a path anywhere in it is not outside to
 * its permission rules, and its search tools (glob, grep) read all of it, whatever the rules of the agent say about
 * reading. (The JGates data folder is normally outside every repository.)
 */
export function gitRepositoryAbove(startDir: string): string | null {
  let dir = path.dirname(path.resolve(startDir));
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
