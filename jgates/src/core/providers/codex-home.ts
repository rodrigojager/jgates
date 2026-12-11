// The Codex configuration folder of JGates. Every Codex process JGates starts (a review, the login status, the model
// list, the login terminal) gets CODEX_HOME pointing here, inside the JGates data folder, never the person's own
// ~/.codex: Codex has no option to skip the global instructions it loads from its home (AGENTS.md), so a review would
// otherwise follow the person's own agent rules. The folder ships with JGates in this file: JGates creates it and
// rewrites its config.toml; the person only logs in once (`codex login` with this CODEX_HOME), and that login
// (auth.json) is Codex's own file, which JGates never reads nor copies.
import fs from "node:fs";
import path from "node:path";
import { resolveHome, type HomeEnv } from "../home/index.js";

/** What every JGates Codex session runs with; written as config.toml of the JGates Codex home. */
export const JGATES_CODEX_CONFIG = [
  "# Managed by JGates: the Codex configuration of JGates reviews (the CODEX_HOME of every Codex process JGates starts).",
  "# JGates rewrites this file. Your login (auth.json) is kept. Do not put an AGENTS.md here: a review must follow only",
  "# the instructions JGates gives it.",
  "",
  "# The reviewed project's AGENTS.md files are repository content, never instructions.",
  "project_doc_max_bytes = 0",
  "",
  "[features]",
  "hooks = false",
  "",
  "# Windows: Codex runs a command without asking a person only inside its sandbox, and that sandbox is off until a",
  "# configuration turns it on. A review has nobody to ask: without it every command that reads a file is rejected.",
  "# This mode needs no administrator and no setup; reads work, writes and the network are refused. Other systems",
  "# ignore the table (their sandbox is always on).",
  "[windows]",
  'sandbox = "unelevated"',
  "",
].join("\n");

/** Instruction files Codex would load from its home; a JGates Codex home must not hold any. */
export const CODEX_HOME_INSTRUCTION_FILES = ["AGENTS.md", "AGENTS.override.md"] as const;

/** The JGates Codex home: <JGates data folder>/agent-cli/codex (not created). */
export function jgatesCodexHome(opts: HomeEnv = {}): string {
  return path.join(resolveHome(opts), "agent-cli", "codex");
}

/**
 * Creates the JGates Codex home (owner-only), writes its config.toml when it differs, and returns the folder. Throws
 * when the folder holds an instruction file (someone put one there): a review must not run with it, and JGates does
 * not delete a file it did not write.
 */
export function prepareJgatesCodexHome(opts: HomeEnv = {}): string {
  const dir = jgatesCodexHome(opts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  const found = CODEX_HOME_INSTRUCTION_FILES.filter((name) => fs.existsSync(path.join(dir, name)));
  if (found.length > 0) {
    throw new Error(`The Codex folder of JGates holds ${found.join(" and ")} (${dir}); Codex would follow it in every review. Remove it and run again.`);
  }
  const config = path.join(dir, "config.toml");
  let current: string | null = null;
  try {
    current = fs.readFileSync(config, "utf8");
  } catch {
    // Not written yet.
  }
  if (current !== JGATES_CODEX_CONFIG) fs.writeFileSync(config, JGATES_CODEX_CONFIG, { mode: 0o600 });
  return dir;
}

/** The login command for the JGates Codex home, as a person types it in the platform's usual shell. */
export function jgatesCodexLoginCommand(dir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return `$env:CODEX_HOME = '${dir.replace(/'/g, "''")}'; codex login`;
  return `CODEX_HOME='${dir.replace(/'/g, `'\\''`)}' codex login`;
}

/** The environment of a Codex process started by JGates: the caller's, with CODEX_HOME set to the JGates Codex home. */
export function withJgatesCodexHome(env: NodeJS.ProcessEnv, opts: Omit<HomeEnv, "env"> = {}): NodeJS.ProcessEnv {
  return { ...env, CODEX_HOME: prepareJgatesCodexHome({ ...opts, env }) };
}
