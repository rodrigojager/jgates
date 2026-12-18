// Read-only views of the files of one scope end: the working tree as it is (tracked plus untracked files that are not
// ignored), a commit (git ls-tree / cat-file, nothing checked out), a commit with selected dirty inputs laid over it,
// or a plain folder without Git. Paths are workspace-relative with forward slashes. Nothing here writes in the
// repository: every git call goes through the guarded helper (snapshot/git.ts). Files on disk are read through the safe
// read (safe-read.ts): a link is never read, whether its target is inside or outside the workspace; it is listed in
// `unread` with its target text, like a submodule of a commit.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gitFiles, runGit, runGitBytes, workingTreeStatus, type GitContext } from "../snapshot/index.js";
import { SafeWorkspaceReader, safeWalk } from "./safe-read.js";

export type RepoContext = Extract<GitContext, { repository: true }>;

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "__pycache__"]);
const MAX_DIRECTORY_FILES = 50_000;
/** The largest file a view reads from disk; a git object of a commit view has no such bound. */
const MAX_VIEW_FILE_BYTES = 1024 * 1024 * 1024;
/** The longest link text a commit view keeps. */
const MAX_LINK_TARGET = 4096;

/** An entry of a view that is never read as a file: a link (with its target text) or a submodule of a commit. */
export interface UnreadEntry {
  path: string;
  kind: "link" | "submodule";
  /** The link's target text as written (masked like any content wherever it is shown); null for a submodule. */
  target: string | null;
}

export const posix = (p: string): string => p.split(path.sep).join("/").replace(/\\/g, "/");
export const sha256 = (buf: Buffer): string => crypto.createHash("sha256").update(buf).digest("hex");

export interface FileView {
  kind: "working-tree" | "commit" | "directory";
  commit: string | null;
  /** Sorted workspace-relative paths present at this end. */
  files: string[];
  /** true when the listing stopped at a limit. */
  truncated: boolean;
  /** Links and submodules at this end, sorted by path: listed, never read, never in `files`. */
  unread: UnreadEntry[];
  has(p: string): boolean;
  size(p: string): number | null;
  /** Reads several files at once (one Git call for a commit); cached. */
  preload(paths: readonly string[]): void;
  read(p: string): Buffer | null;
  sha(p: string): string | null;
}

/** Same comparison as the file system: case-insensitive on Windows. */
export const pathKey = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);

abstract class BaseView implements FileView {
  abstract kind: FileView["kind"];
  abstract commit: string | null;
  files: string[] = [];
  truncated = false;
  unread: UnreadEntry[] = [];
  protected index = new Map<string, string>();
  protected cache = new Map<string, Buffer | null>();
  protected shas = new Map<string, string | null>();
  protected setFiles(files: string[]): void {
    this.files = [...new Set(files)].sort();
    this.index = new Map(this.files.map((f) => [pathKey(f), f]));
  }
  protected setUnread(entries: Iterable<UnreadEntry>): void {
    const byPath = new Map<string, UnreadEntry>();
    for (const e of entries) if (!byPath.has(pathKey(e.path))) byPath.set(pathKey(e.path), e);
    this.unread = [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
  has(p: string): boolean {
    return this.index.has(pathKey(p));
  }
  canonical(p: string): string | null {
    return this.index.get(pathKey(p)) ?? null;
  }
  abstract size(p: string): number | null;
  abstract preload(paths: readonly string[]): void;
  read(p: string): Buffer | null {
    const c = this.canonical(p);
    if (c === null) return null;
    if (!this.cache.has(c)) this.preload([c]);
    return this.cache.get(c) ?? null;
  }
  sha(p: string): string | null {
    const c = this.canonical(p);
    if (c === null) return null;
    if (!this.shas.has(c)) {
      const buf = this.read(c);
      this.shas.set(c, buf ? sha256(buf) : null);
    }
    return this.shas.get(c) ?? null;
  }
}

/**
 * Splits listed paths into the regular files under the root and the links on their way (a path under a linked folder
 * is listed once, as its link). Anything else (a folder, a missing path, a path that leaves the root) is dropped.
 */
function classifyOnDisk(reader: SafeWorkspaceReader, paths: Iterable<string>): { files: string[]; links: UnreadEntry[] } {
  const files: string[] = [];
  const links: UnreadEntry[] = [];
  for (const p of paths) {
    const kind = reader.stat(p).kind;
    if (kind === "file") files.push(p);
    else if (kind === "link") {
      const link = reader.linkOf(p);
      if (link) links.push({ path: link.path, kind: "link", target: link.target });
    }
  }
  return { files, links };
}

/** The bytes of a file read safely, or null (a link, a path outside the root, not a file, missing). */
function readOnDisk(reader: SafeWorkspaceReader, p: string): Buffer | null {
  const r = reader.read(p, MAX_VIEW_FILE_BYTES);
  return r.ok ? r.content : null;
}

/** The size of a regular file read safely, or null. */
function sizeOnDisk(reader: SafeWorkspaceReader, p: string): number | null {
  const st = reader.stat(p);
  return st.kind === "file" ? st.size : null;
}

/** Files read from disk under a root, through the safe read. */
class DiskView extends BaseView {
  private reader: SafeWorkspaceReader;
  constructor(
    readonly kind: "working-tree" | "directory",
    readonly commit: string | null,
    root: string,
    files: string[],
    truncated: boolean,
    links: readonly UnreadEntry[] = [],
  ) {
    super();
    this.reader = new SafeWorkspaceReader(root);
    const found = classifyOnDisk(this.reader, files);
    this.setFiles(found.files);
    this.setUnread([...links, ...found.links]);
    this.truncated = truncated;
  }
  size(p: string): number | null {
    const c = this.canonical(p);
    return c === null ? null : sizeOnDisk(this.reader, c);
  }
  preload(paths: readonly string[]): void {
    for (const p of paths) {
      const c = this.canonical(p);
      if (c === null || this.cache.has(c)) continue;
      this.cache.set(c, readOnDisk(this.reader, c));
    }
  }
}

/** A commit's tree, read through git cat-file in batches. */
class CommitView extends BaseView {
  readonly kind = "commit" as const;
  private sizes = new Map<string, number>();
  constructor(
    private git: RepoContext,
    private dir: string,
    readonly commit: string,
    private env: NodeJS.ProcessEnv,
    regularFilesOnly = false,
  ) {
    super();
    const r = runGit(git.git, ["ls-tree", "-r", "-z", "--long", "--full-tree", commit], dir, env);
    if (regularFilesOnly && r.status !== 0) throw new Error("Cannot read the reviewed commit tree");
    const files: string[] = [];
    const links: Array<{ path: string; object: string }> = [];
    const submodules: UnreadEntry[] = [];
    if (r.status === 0) {
      for (const entry of r.stdout.split("\0")) {
        // <mode> SP <type> SP <object> SP+ <size> TAB <path>
        const tab = entry.indexOf("\t");
        if (tab < 0) continue;
        const meta = entry.slice(0, tab).trim().split(/\s+/);
        const full = entry.slice(tab + 1);
        if (git.prefix !== "" && !full.startsWith(git.prefix)) continue;
        const rel = full.slice(git.prefix.length);
        if (rel === "") continue;
        // A link (mode 120000) and a submodule (mode 160000) are listed, never read as files.
        if (meta[0] === "120000") {
          links.push({ path: rel, object: meta[2] ?? "" });
          continue;
        }
        if (meta[0] === "160000") {
          submodules.push({ path: rel, kind: "submodule", target: null });
          continue;
        }
        if (meta[1] !== "blob") continue;
        if (regularFilesOnly && meta[0] !== "100644" && meta[0] !== "100755") continue;
        files.push(rel);
        const size = Number(meta[3]);
        if (Number.isFinite(size)) this.sizes.set(rel, size);
      }
    }
    this.setFiles(files);
    this.setUnread([...linkTargets(git.git, dir, env, links), ...submodules]);
  }
  size(p: string): number | null {
    const c = this.canonical(p);
    return c === null ? null : (this.sizes.get(c) ?? null);
  }
  preload(paths: readonly string[]): void {
    const wanted = [...new Set(paths.map((p) => this.canonical(p)).filter((c): c is string => c !== null && !this.cache.has(c)))];
    // Batches keep the stdin and the output of one call bounded.
    for (let i = 0; i < wanted.length; i += 500) {
      const batch = wanted.slice(i, i + 500);
      const input = batch.map((p) => `${this.commit}:${this.git.prefix}${p}`).join("\n") + "\n";
      const r = runGitBytes(this.git.git, ["cat-file", "--batch"], this.dir, this.env, input);
      const out: Buffer = r.status === 0 ? r.stdout : Buffer.alloc(0);
      let offset = 0;
      for (const p of batch) {
        const nl = out.indexOf(0x0a, offset);
        if (nl < 0) {
          this.cache.set(p, null);
          continue;
        }
        const header = out.subarray(offset, nl).toString("utf8").split(" ");
        offset = nl + 1;
        if (header[1] === "missing" || header.length < 3) {
          this.cache.set(p, null);
          continue;
        }
        const size = Number(header[2]);
        this.cache.set(p, Buffer.from(out.subarray(offset, offset + size)));
        offset += size + 1;
      }
    }
  }
}

/**
 * The target text of the links of a commit: the link object holds only that text, which is what a checkout would write
 * as the link (nothing is followed). One cat-file call for all of them; a text that cannot be read stays null.
 */
function linkTargets(git: string, dir: string, env: NodeJS.ProcessEnv, links: ReadonlyArray<{ path: string; object: string }>): UnreadEntry[] {
  const out: UnreadEntry[] = links.map((l) => ({ path: l.path, kind: "link", target: null }));
  const wanted = links.map((l, i) => ({ i, object: l.object })).filter((l) => /^[0-9a-f]{40,64}$/.test(l.object));
  if (wanted.length === 0) return out;
  const r = runGitBytes(git, ["cat-file", "--batch"], dir, env, wanted.map((l) => l.object).join("\n") + "\n");
  if (r.status !== 0) return out;
  let offset = 0;
  for (const l of wanted) {
    const nl = r.stdout.indexOf(0x0a, offset);
    if (nl < 0) break;
    const header = r.stdout.subarray(offset, nl).toString("utf8").split(" ");
    offset = nl + 1;
    if (header[1] === "missing" || header.length < 3) continue;
    const size = Number(header[2]);
    if (header[1] === "blob") (out[l.i] as UnreadEntry).target = r.stdout.subarray(offset, offset + Math.min(size, MAX_LINK_TARGET)).toString("utf8");
    offset += size + 1;
  }
  return out;
}

/** A commit with dirty inputs laid over it: present paths read from disk, removed ones absent. */
class OverlayView extends BaseView {
  readonly kind = "commit" as const;
  readonly commit: string;
  private reader: SafeWorkspaceReader;
  constructor(
    private base: CommitView,
    root: string,
    private overlay: Map<string, boolean>,
  ) {
    super();
    this.commit = base.commit;
    this.reader = new SafeWorkspaceReader(root);
    const files = new Set(base.files);
    const unread = new Map(base.unread.map((e) => [pathKey(e.path), e]));
    for (const [p, present] of overlay) {
      files.delete(p);
      unread.delete(pathKey(p));
      if (!present) continue;
      // A dirty path laid over the commit is what the disk holds; a link there is listed and not read.
      const link = this.reader.linkOf(p);
      if (link) unread.set(pathKey(link.path), { path: link.path, kind: "link", target: link.target });
      else files.add(p);
    }
    this.setFiles([...files]);
    this.setUnread(unread.values());
  }
  private onDisk(c: string): boolean {
    return this.overlay.get(c) === true;
  }
  size(p: string): number | null {
    const c = this.canonical(p);
    if (c === null) return null;
    if (!this.onDisk(c)) return this.base.size(c);
    return sizeOnDisk(this.reader, c);
  }
  preload(paths: readonly string[]): void {
    const fromBase: string[] = [];
    for (const p of paths) {
      const c = this.canonical(p);
      if (c === null || this.cache.has(c)) continue;
      if (this.onDisk(c)) this.cache.set(c, readOnDisk(this.reader, c));
      else fromBase.push(c);
    }
    this.base.preload(fromBase);
    for (const c of fromBase) this.cache.set(c, this.base.read(c));
  }
}

/** The working tree as it is: tracked and untracked files that are not ignored (or every file without Git). */
export function workingTreeView(workspacePath: string, git: GitContext, env: NodeJS.ProcessEnv): FileView {
  if (git.repository) {
    const listed = gitFiles(git, workspacePath, env);
    if (listed) return new DiskView("working-tree", git.head, workspacePath, listed.map(posix), false);
  }
  // The walk never enters a link: each one it meets is listed in `unread`.
  const walked = safeWalk(workspacePath, { skip: SKIP_DIRS, maxFiles: MAX_DIRECTORY_FILES });
  const links: UnreadEntry[] = walked.links.map((l) => ({ path: l.path, kind: "link", target: l.target }));
  return new DiskView("directory", null, workspacePath, walked.files, walked.truncated, links);
}

export function commitView(workspacePath: string, git: RepoContext, commit: string, env: NodeJS.ProcessEnv, options: { regularFilesOnly?: boolean } = {}): FileView {
  return new CommitView(git, workspacePath, commit, env, options.regularFilesOnly === true);
}

/** A commit plus selected dirty paths (true: present on disk, false: removed in the working tree). */
export function overlayView(workspacePath: string, git: RepoContext, commit: string, overlay: Map<string, boolean>, env: NodeJS.ProcessEnv): FileView {
  return new OverlayView(new CommitView(git, workspacePath, commit, env), workspacePath, overlay);
}

export interface DirtyEntry {
  path: string;
  change: "modified" | "removed" | "untracked" | "added";
}

/** The dirty and untracked paths of the working tree (relative to the workspace), with what happened to each. */
export function dirtyEntries(workspacePath: string, git: RepoContext, env: NodeJS.ProcessEnv): { entries: DirtyEntry[]; truncated: boolean } | null {
  const status = workingTreeStatus(git, workspacePath, env);
  if (!status) return null;
  const entries: DirtyEntry[] = [];
  for (const t of status.tracked) {
    const removed = t.status.includes("D") && !fs.existsSync(path.join(workspacePath, t.path));
    entries.push({ path: posix(t.path), change: removed ? "removed" : t.status.startsWith("A") ? "added" : "modified" });
  }
  for (const u of status.untracked) entries.push({ path: posix(u), change: "untracked" });
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, truncated: status.truncated };
}

export interface DiffEntry {
  path: string;
  change: "added" | "modified" | "renamed" | "removed";
  previousPath?: string;
}

/** Changes between two commits inside the workspace, with renames detected. null when Git refuses. */
export function diffCommits(workspacePath: string, git: RepoContext, base: string, target: string, env: NodeJS.ProcessEnv): DiffEntry[] | null {
  const r = runGit(git.git, ["diff", "-z", "--name-status", "-M", "--no-ext-diff", "--relative", base, target, "--"], workspacePath, env);
  if (r.status !== 0) return null;
  const parts = r.stdout.split("\0");
  const out: DiffEntry[] = [];
  for (let i = 0; i < parts.length; ) {
    const code = parts[i] ?? "";
    if (code === "") {
      i++;
      continue;
    }
    const letter = code[0];
    if (letter === "R" || letter === "C") {
      const from = posix(parts[i + 1] ?? "");
      const to = posix(parts[i + 2] ?? "");
      i += 3;
      if (letter === "R") out.push({ path: to, change: "renamed", previousPath: from });
      else out.push({ path: to, change: "added" });
      continue;
    }
    const p = posix(parts[i + 1] ?? "");
    i += 2;
    if (p === "") continue;
    out.push({ path: p, change: letter === "A" ? "added" : letter === "D" ? "removed" : "modified" });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
