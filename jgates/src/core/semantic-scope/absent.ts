// Code a review cannot read because the checkout does not hold it (CF5): a Git LFS pointer where the content read is the
// pointer (a commit view, or a working tree that was never hydrated), a submodule that is not initialized, a path a
// sparse checkout leaves out, and a link (never followed, safe-read.ts). Each one is a named coverage gap of every method
// whose scope holds it; all but a link leave unfinished a method whose focus holds them. A file of the working tree that
// Git LFS already replaced with its content is an ordinary file: only what is read decides. Every git call goes through
// the guarded helper.
import path from "node:path";
import { runGit } from "../snapshot/index.js";
import { safeStat } from "./safe-read.js";
import { pathKey, posix, type FileView, type RepoContext } from "./views.js";

export type AbsentKind = "lfs-pointer" | "submodule" | "sparse" | "link";

export interface AbsentEntry {
  /** Workspace-relative, forward slashes. */
  path: string;
  kind: AbsentKind;
  /** What the checkout holds there instead, in a few words (English, like every record). */
  detail: string;
}

/** The repository the view was opened from: sparse settings and the working tree's gitlinks are read through it. */
export interface AbsentRepository {
  git: RepoContext;
  dir: string;
  env: NodeJS.ProcessEnv;
}

/**
 * Whether an entry of this kind, inside a method's focus, leaves the method unfinished. A link is never followed by
 * rule (safe-read.ts): it is listed as a gap and nothing more, like a file the host never sends.
 */
export function leavesUnfinished(kind: AbsentKind): boolean {
  return kind !== "link";
}

/** A Git LFS pointer is at most this many bytes (the Git LFS specification). */
const LFS_POINTER_MAX = 1024;
const LFS_FIRST_LINE = /^version https:\/\/(git-lfs\.github\.com|hawser\.github\.com)\/spec\/v1\r?$/;
/** The most entries of one kind a scope lists; a sparse checkout can leave out a whole tree. */
const MAX_PER_KIND = 500;

/** Whether these bytes are a Git LFS pointer: the spec's first line and an oid line, within the pointer size. */
export function isLfsPointer(content: Buffer): boolean {
  if (content.length === 0 || content.length > LFS_POINTER_MAX) return false;
  const text = content.toString("utf8");
  const lines = text.split("\n");
  return LFS_FIRST_LINE.test(lines[0] ?? "") && lines.some((l) => /^oid sha256:[0-9a-f]{64}\r?$/.test(l));
}

/** Whether the repository is a shallow clone (its history stops before the root commits). */
export function isShallowClone(repository: AbsentRepository): boolean {
  const r = runGit(repository.git.git, ["rev-parse", "--is-shallow-repository"], repository.dir, repository.env);
  return r.status === 0 && r.stdout.trim() === "true";
}

/** Whether any .gitattributes of the view sends a path through the Git LFS filter. */
function usesLfs(view: FileView): boolean {
  const attributes = view.files.filter((f) => f === ".gitattributes" || f.endsWith("/.gitattributes"));
  view.preload(attributes);
  return attributes.some((f) => /\bfilter=lfs\b/.test(view.read(f)?.toString("utf8") ?? ""));
}

function lfsPointers(view: FileView): AbsentEntry[] {
  if (!usesLfs(view)) return [];
  const small = view.files.filter((f) => {
    const size = view.size(f);
    return size !== null && size > 0 && size <= LFS_POINTER_MAX;
  });
  view.preload(small);
  const out: AbsentEntry[] = [];
  for (const f of small) {
    const content = view.read(f);
    if (content && isLfsPointer(content)) {
      out.push({ path: f, kind: "lfs-pointer", detail: view.kind === "commit" ? "Git LFS pointer: the commit holds the pointer, not the content" : "Git LFS pointer: the content was never fetched into the checkout" });
    }
  }
  return out;
}

/** Whether a link's target text, taken from where the link is, leaves the workspace. Lexical only: nothing is followed. */
function leavesWorkspace(linkPath: string, target: string | null): boolean {
  if (target === null) return true;
  const t = target.replace(/\\/g, "/");
  if (t.startsWith("/") || /^[A-Za-z]:/.test(t)) return true;
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(linkPath), t));
  return joined === ".." || joined.startsWith("../");
}

function links(view: FileView): AbsentEntry[] {
  return view.unread
    .filter((e) => e.kind === "link")
    .map((e) => ({
      path: e.path,
      kind: "link" as const,
      detail: leavesWorkspace(e.path, e.target) ? "symbolic link whose target leaves the workspace: not followed, not read" : "symbolic link: not followed, not read",
    }));
}

/** The gitlinks of the view: from the commit tree, or from the index for a working tree. */
function submodulePaths(view: FileView, repository: AbsentRepository | null): string[] {
  const fromView = view.unread.filter((e) => e.kind === "submodule").map((e) => e.path);
  if (view.kind !== "working-tree" || repository === null) return fromView;
  const r = runGit(repository.git.git, ["ls-files", "-s", "-z"], repository.dir, repository.env);
  if (r.status !== 0) return fromView;
  const out = [...fromView];
  for (const entry of r.stdout.split("\0")) {
    // <mode> SP <object> SP <stage> TAB <path>
    const tab = entry.indexOf("\t");
    if (tab < 0 || !entry.startsWith("160000 ")) continue;
    out.push(posix(entry.slice(tab + 1)));
  }
  return out;
}

/** The submodules that are not initialized: an initialized one is held by the checkout (its own repository). */
function submodules(view: FileView, repository: AbsentRepository | null): AbsentEntry[] {
  return submodulePaths(view, repository)
    // Initialized: the folder holds its own .git (a file or a folder). Read without following anything.
    .filter((p) => repository === null || safeStat(repository.dir, `${p}/.git`).kind === "missing")
    .map((p) => ({ path: p, kind: "submodule" as const, detail: "submodule not initialized: its files are not in the checkout" }));
}

/** The paths a sparse checkout leaves out, when the repository's settings turn it on (skip-worktree entries). */
function sparsePaths(repository: AbsentRepository | null): AbsentEntry[] {
  if (repository === null) return [];
  const setting = runGit(repository.git.git, ["config", "--bool", "--get", "core.sparseCheckout"], repository.dir, repository.env);
  if (setting.status !== 0 || setting.stdout.trim() !== "true") return [];
  const r = runGit(repository.git.git, ["ls-files", "-t", "-z"], repository.dir, repository.env);
  if (r.status !== 0) return [];
  const out: AbsentEntry[] = [];
  for (const entry of r.stdout.split("\0")) {
    if (!entry.startsWith("S ")) continue;
    out.push({ path: posix(entry.slice(2)), kind: "sparse", detail: "left out by the sparse checkout: not in the working tree" });
  }
  return out;
}

/**
 * The code this view cannot read because the checkout does not hold it, sorted by path, at most one entry per path
 * (a link first, then a submodule, then a sparse path, then a pointer). Without a repository only links and pointers
 * can be told.
 */
export function absentCode(view: FileView, repository: AbsentRepository | null = null): AbsentEntry[] {
  const byPath = new Map<string, AbsentEntry>();
  const groups = [links(view), submodules(view, repository), sparsePaths(repository), lfsPointers(view)];
  for (const group of groups) {
    for (const entry of group.slice(0, MAX_PER_KIND)) if (!byPath.has(pathKey(entry.path))) byPath.set(pathKey(entry.path), entry);
  }
  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
