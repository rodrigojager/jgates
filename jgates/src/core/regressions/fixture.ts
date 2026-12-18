// Isolated fixtures: a folder of the run (or of the data folder) holding a copy of the files a test needs, built by host
// code from the files the run may read (never the workspace itself). A test container sees it read-only at /workspace;
// the workspace's prepared dependency volumes are mounted over its empty mount points (`node_modules`), read-only too.
// The host dependencies folder is never used (ADR-0006). A fixture is removed after its runs.
import fs from "node:fs";
import path from "node:path";
import { resolveGit, runGit } from "../snapshot/git.js";
import { repositoryRootOf } from "../snapshot/git-guard.js";
import { SafeWorkspaceReader, safeWalk } from "../semantic-scope/safe-read.js";

export interface FixtureFile {
  /** Relative to the fixture, forward slashes. */
  path: string;
  content: string | Buffer;
}

export interface Fixture {
  dir: string;
  files: number;
  /** Empty folders created for the dependency volumes a container mounts there (relative, forward slashes). */
  mountPoints: string[];
}

const MAX_WORKSPACE_FILES = 5_000;
const MAX_WORKSPACE_BYTES = 64 * 1024 * 1024;
const SKIP = new Set(["node_modules", ".git"]);

/** A safe relative path (no absolute path, no "..", no drive letter), or null. */
export function safeRelative(p: string): string | null {
  const s = p.replace(/\\/g, "/").replace(/^\.\//, "");
  if (s === "" || s.startsWith("/") || /^[A-Za-z]:/.test(s) || s.split("/").some((x) => x === ".." || x === "")) return null;
  return s;
}

const insideDependencies = (rel: string): boolean => rel.split("/").some((part) => SKIP.has(part));

/**
 * Writes a fixture (replacing an earlier one at the same place). `mountPoints` are folders a container mounts a
 * dependency volume on: they are created empty, so the read-only tree needs no change when the volume is mounted.
 */
export function writeFixture(dir: string, files: Iterable<FixtureFile>, options: { mountPoints?: readonly string[] } = {}): Fixture {
  removeFixture(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let count = 0;
  for (const f of files) {
    const rel = safeRelative(f.path);
    if (!rel || insideDependencies(rel)) continue;
    const abs = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, f.content);
    count++;
  }
  const mountPoints: string[] = [];
  for (const raw of options.mountPoints ?? []) {
    const rel = safeRelative(raw);
    if (!rel) continue;
    fs.mkdirSync(path.join(dir, ...rel.split("/")), { recursive: true });
    mountPoints.push(rel);
  }
  return { dir, files: count, mountPoints };
}

/** Removes a fixture and everything in it. */
export function removeFixture(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

/**
 * The files of a working tree for a fixture: Git's tracked and untracked-but-not-ignored files when it is a repository,
 * otherwise a walk that skips node_modules and .git and never enters a link; bounded in count and size (the reason when
 * too large). Every file is read through the safe read: a link is never copied, whether it points inside or outside.
 * When Git is missing, refuses or fails in a repository the fixture is refused: a walk there would copy ignored files.
 */
export function workspaceFiles(workspacePath: string, env: NodeJS.ProcessEnv = process.env): { files: FixtureFile[] } | { problem: string } {
  let rels: string[];
  const executable = resolveGit(env);
  if (repositoryRootOf(workspacePath) !== null) {
    if (!executable) return { problem: "the workspace is a Git repository and Git was not found, so its files cannot be listed" };
    const git = runGit(executable, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], workspacePath, env);
    if (git.status !== 0) {
      const reason = git.stderr.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "") ?? `exit ${String(git.status)}`;
      return { problem: `Git could not list the files of the repository (${reason.slice(0, 300)})` };
    }
    rels = git.stdout.split("\0").filter((p) => p !== "");
  } else rels = safeWalk(workspacePath, { skip: SKIP, maxFiles: MAX_WORKSPACE_FILES, stopAbove: true }).files;
  const files: FixtureFile[] = [];
  let bytes = 0;
  const tooLarge = { problem: `the workspace is too large for an isolated copy (more than ${MAX_WORKSPACE_FILES} files or ${MAX_WORKSPACE_BYTES / 1024 / 1024} MB)` };
  const reader = new SafeWorkspaceReader(workspacePath);
  for (const rel of rels) {
    const safe = safeRelative(rel);
    if (!safe || safe.split("/").some((x) => SKIP.has(x))) continue;
    const read = reader.read(safe, MAX_WORKSPACE_BYTES - bytes);
    if (!read.ok) {
      if (read.code === "TOO_LARGE") return tooLarge;
      continue; // Deleted in the working tree, not a file, or a link: never copied.
    }
    bytes += read.content.length;
    files.push({ path: safe, content: read.content });
    if (files.length > MAX_WORKSPACE_FILES || bytes > MAX_WORKSPACE_BYTES) return tooLarge;
  }
  return { files };
}
