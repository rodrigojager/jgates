// The walk of a native text check: sorted and deterministic, it skips generated and third-party folders, the
// configuration's exclusions and the adapter's own skips, enters every other dot folder and never follows a symbolic
// link. An adapter may reopen a skipped folder it knows holds its files (Classifier.keepFolder). It only classifies
// paths; reading is read.ts's.
import fs from "node:fs";
import path from "node:path";
import { compilePathGlobs } from "./glob.js";
import { errorCode } from "./read.js";
import type { Classifier, FileKind, Unassessed } from "./types.js";

/**
 * Folders that are never the project's own configuration (ADR-0032 reads only the project): version control, third-party
 * code, virtual environments, caches and build output, file-size's skipped folders among them.
 */
export const CORE_SKIPPED_FOLDERS: ReadonlySet<string> = new Set([
  ".git", ".hg", ".svn", ".jgates", "node_modules", "vendor", ".venv", "venv", "__pycache__", ".tox", ".mypy_cache", ".ruff_cache", ".pytest_cache", ".gradle",
  "dist", "build", "target", "obj", "coverage", ".next", ".nuxt", ".svelte-kit", ".output",
]);

/** The skipped folders an adapter's keepFolder can never reopen: version control, jgates' own data and npm packages. */
export const NEVER_ENTERED_FOLDERS: ReadonlySet<string> = new Set([".git", ".hg", ".svn", ".jgates", "node_modules"]);

/** Whether the walk skips a folder by its name: a core skip, unless the adapter keeps it and it is not a never-entered one. */
function skippedByCore(name: string, rel: string, classifier: Classifier): boolean {
  if (!CORE_SKIPPED_FOLDERS.has(name)) return false;
  return NEVER_ENTERED_FOLDERS.has(name) || classifier.keepFolder?.(rel) !== true;
}

export interface WalkResult {
  paths: Array<{ path: string; kind: FileKind }>;
  unassessed: Unassessed[];
}

const byName = (a: fs.Dirent, b: fs.Dirent): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export function walkProject(root: string, classifier: Classifier, exclude: readonly string[], deadline: number): WalkResult {
  const result: WalkResult = { paths: [], unassessed: [] };
  const excluded = compilePathGlobs(exclude);
  const walk = (dir: string, rel: string): void => {
    if (Date.now() > deadline) {
      result.unassessed.push({ path: rel || ".", reason: "time-budget" });
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort(byName);
    } catch (error) {
      result.unassessed.push({ path: rel || ".", reason: "unreadable", detail: errorCode(error) });
      return;
    }
    for (const entry of entries) {
      const next = rel === "" ? entry.name : `${rel}/${entry.name}`;
      // Symbolic links and special files are not followed nor read.
      if (entry.isDirectory()) {
        if (skippedByCore(entry.name, next, classifier) || excluded(next) || !classifier.enterFolder(entry.name, next)) continue;
        walk(path.join(dir, entry.name), next);
        continue;
      }
      if (!entry.isFile() || excluded(next)) continue;
      const kind = classifier.classify(next);
      if (kind !== null) result.paths.push({ path: next, kind });
    }
  };
  walk(root, "");
  return result;
}
