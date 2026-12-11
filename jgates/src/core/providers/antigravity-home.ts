// How JGates keeps the Antigravity CLI (`agy`) from following anyone's instructions but its own. agy has no option
// to skip the customization it loads: the rules, skills, hooks, plugins and MCP servers of its home (~/.gemini,
// ~/.agents) and the instruction files of the folder it starts in and of the folders above it, up to the repository
// root. So JGates gives it nothing to load:
//
//  - the home: every agy process JGates starts (a review, the login state, the model list) gets USERPROFILE and HOME
//    pointing at a folder inside the JGates data folder, never the person's own home. The login is not there: agy
//    keeps it in the operating system's keyring, so the login the person did in agy itself stays in use and JGates
//    never reads it. What agy writes in that folder (its state, its logs, the conversations of the reviews) is agy's;
//  - the staged folder: the instruction files agy would follow there are not staged (see antigravityFollows);
//  - the folders above the staged folder: a review is refused when they hold such files (see
//    antigravityInstructionsAbove).
//
// Verified with agy 1.5.28 on Windows. The same approach applies on macOS and Linux, where it was not tested.
import fs from "node:fs";
import path from "node:path";
import { resolveHome, type HomeEnv } from "../home/index.js";

/** The JGates Antigravity home: <JGates data folder>/agent-cli/antigravity-home (not created). */
export function jgatesAntigravityHome(opts: HomeEnv = {}): string {
  return path.join(resolveHome(opts), "agent-cli", "antigravity-home");
}

/**
 * What agy loads from its home as the person's own setup: global rules, hooks, skills and plugins. A JGates
 * Antigravity home must hold none of them. (agy creates an empty mcp_config.json itself, and a review session denies
 * every MCP tool, so that file is not in the list.)
 */
export const ANTIGRAVITY_HOME_CUSTOMIZATIONS = [
  ".gemini/AGENTS.md",
  ".gemini/GEMINI.md",
  ".gemini/config/AGENTS.md",
  ".gemini/config/GEMINI.md",
  ".gemini/config/rules",
  ".gemini/config/hooks.json",
  ".gemini/config/skills",
  ".gemini/config/skills.json",
  ".gemini/config/plugins",
  ".gemini/config/plugins.json",
  ".agents",
] as const;

/** A file with content, or a folder with at least one entry (also what the OpenCode folders are checked with). */
export function holdsSomething(target: string): boolean {
  try {
    const stat = fs.statSync(target);
    return stat.isDirectory() ? fs.readdirSync(target).length > 0 : stat.size > 0;
  } catch {
    return false;
  }
}

/**
 * Creates the JGates Antigravity home (owner-only) and returns the folder. Throws when it holds a customization
 * (someone put one there): a review must not run with it, and JGates does not delete a file it did not write.
 */
export function prepareJgatesAntigravityHome(opts: HomeEnv = {}): string {
  const dir = jgatesAntigravityHome(opts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  const found = ANTIGRAVITY_HOME_CUSTOMIZATIONS.filter((rel) => holdsSomething(path.join(dir, ...rel.split("/"))));
  if (found.length > 0) {
    throw new Error(`The Antigravity folder of JGates holds ${found.join(", ")} (${dir}); Antigravity CLI would follow it in every review. Remove it and run again.`);
  }
  return dir;
}

const HOME_VARIABLES = ["USERPROFILE", "HOME"];

/** `env` with the home variables pointing at `dir`. On Windows a name in another letter case is the same variable, so it is dropped. */
export function antigravityHomeEnv(env: NodeJS.ProcessEnv, dir: string, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (platform === "win32" && HOME_VARIABLES.includes(name.toUpperCase())) continue;
    out[name] = value;
  }
  for (const name of HOME_VARIABLES) out[name] = dir;
  return out;
}

/** The environment of an agy process started by JGates: the caller's, with the home variables set to the JGates Antigravity home. */
export function withJgatesAntigravityHome(env: NodeJS.ProcessEnv, opts: Omit<HomeEnv, "env"> = {}): NodeJS.ProcessEnv {
  return antigravityHomeEnv(env, prepareJgatesAntigravityHome({ ...opts, env }), opts.platform);
}

/** Names agy reads as instructions or customization in the folder it starts in: the two rule files and the two customization folders. */
const INSTRUCTION_FILES = ["agents.md", "gemini.md"];
const INSTRUCTION_FOLDERS = [".agents", ".agent"];

/** Why a file of the scope is not given to Antigravity CLI (the reason of its coverage gap). */
export const ANTIGRAVITY_WITHHELD_REASON = "withheld from Antigravity CLI: it would follow this file as instructions, and no option of the CLI turns that off";

/**
 * Whether agy would follow a file of the staged folder instead of examining it: AGENTS.md and GEMINI.md at the root
 * (its rules) and anything under the root .agents/ or .agent/ (rules, skills, hooks, plugins, MCP servers). Files with
 * those names in subfolders are plain content to agy, and stay. Names are compared without letter case, as a
 * case-insensitive file system gives agy the file under either spelling.
 */
export function antigravityFollows(scopePath: string): boolean {
  const parts = scopePath.split("/").filter((part) => part !== "");
  const first = (parts[0] ?? "").toLowerCase();
  return parts.length === 1 ? INSTRUCTION_FILES.includes(first) : INSTRUCTION_FOLDERS.includes(first);
}

/**
 * The instruction files agy would load from the folders above the one it starts in: it walks up to the root of the
 * Git repository the folder is in and follows each AGENTS.md, GEMINI.md, .agents/ and .agent/ on the way. Outside a
 * repository it loads none, so the answer is empty. (The JGates data folder is normally outside every repository.)
 */
export function antigravityInstructionsAbove(startDir: string): string[] {
  const found: string[] = [];
  let dir = path.dirname(path.resolve(startDir));
  for (;;) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      // A folder that cannot be listed holds nothing agy could load either.
    }
    for (const name of names) {
      const lower = name.toLowerCase();
      if (INSTRUCTION_FILES.includes(lower) || (INSTRUCTION_FOLDERS.includes(lower) && holdsSomething(path.join(dir, name)))) found.push(path.join(dir, name));
    }
    if (names.includes(".git")) return found;
    const parent = path.dirname(dir);
    if (parent === dir) return [];
    dir = parent;
  }
}
