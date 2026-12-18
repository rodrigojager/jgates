// Whether this process runs governed: the CI policy lives in a folder outside the project (JGATES_POLICY_DIR in the
// environment), or this process edits a policy folder itself (`jgates ui --policy <folder>`), which is not governed.
// The server's routes and the core both read it; server/policy-mode.ts re-exports it with the server's write lock.
import path from "node:path";

export const POLICY_DIR_ENV = "JGATES_POLICY_DIR";
export const POLICY_SHA_ENV = "JGATES_POLICY_SHA256";

// One server edits the policy per process (`jgates ui --policy` serves nothing else), so a module flag is enough.
let editing: string | null = null;

/** Marks this process as the editor of the policy folder `dir` (null clears it). */
export function setPolicyEditing(dir: string | null): void {
  editing = dir;
}

/** The policy folder this process edits, or null. */
export function policyEditingDir(): string | null {
  return editing;
}

export type ModeInfo = { mode: "local" | "governed"; governed: { policy: string; shaPinned: boolean } | null };

export function modeOf(env: NodeJS.ProcessEnv = process.env): ModeInfo {
  if (editing !== null) return { mode: "local", governed: null };
  const dir = env[POLICY_DIR_ENV];
  if (dir === undefined || dir.trim() === "") return { mode: "local", governed: null };
  // Only the folder name goes to the browser: the full path is not needed to explain the lock.
  return { mode: "governed", governed: { policy: path.basename(path.resolve(dir.trim())), shaPinned: (env[POLICY_SHA_ENV] ?? "").trim() !== "" } };
}
