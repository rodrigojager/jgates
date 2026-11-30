// Input manifest of a run (to detect changes during the run): the content hash of every file
// the run reads, taken before and checked after the run. Outputs, caches and reports never enter it, so a tool that
// writes its cache in the workspace does not change the hash of the input (no invalidation loop).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { contentHash } from "../ids/index.js";

/** Folders that hold dependencies, outputs or caches, skipped wherever they are. */
export const OUTPUT_DIRS: readonly string[] = [
  ".git",
  "node_modules",
  ".quality",
  "__pycache__",
  ".pytest_cache",
  ".ruff_cache",
  ".mypy_cache",
  ".tox",
  ".nox",
  ".venv",
  ".nyc_output",
  "htmlcov",
  ".cache",
];

/** Files that are outputs or caches by name. */
export const OUTPUT_FILES: readonly RegExp[] = [/\.py[co]$/, /^\.coverage(\..+)?$/, /^\.eslintcache$/];

export const INPUT_LIMIT = 50_000;
const LFS_SIGNATURE = "version https://git-lfs.github.com/spec/";

/** Assets whose contents are not examined as text. */
export const NOT_TEXT = /\.(png|jpe?g|gif|bmp|ico|webp|avif|svgz|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|war|class|exe|dll|so|dylib|o|a|woff2?|ttf|otf|eot|mp3|mp4|wav|ogg|webm|mov|avi|sqlite|db|bin|lockb)$/i;

export interface InputEntry {
  /** Relative to the analyzed folder, forward slashes. */
  path: string;
  kind: "file" | "symlink";
  size: number;
  /** sha256 of the content (of the link text for a symlink, which is never followed). */
  sha256: string;
}

export interface InputManifest {
  /** Content hash of the entries and input errors. */
  hash: string;
  entries: InputEntry[];
  files: number;
  bytes: number;
  /** More files than the limit: the hash covers only the first ones and the inputs are not fully traceable. */
  truncated: boolean;
  /** Patterns that never enter the hash (the fixed list plus what the plan declares as workspace writes). */
  excluded: string[];
  /** Files that are Git LFS pointers (the object was not fetched). */
  lfsPointers: string[];
  unreadable: InputReadError[];
  unenumerated: InputReadError[];
}

export interface InputReadError {
  path: string;
  code: string;
}

export function manifestComplete(manifest: InputManifest): boolean {
  return !manifest.truncated && manifest.unreadable.length === 0 && manifest.unenumerated.length === 0;
}

/**
 * The decision rule: a pass needs every source input read. An LFS pointer standing in for a binary asset is exempt
 * because no check reads such a file as source. A truncated listing is not part of this rule; inputsTraceable covers it.
 */
export function sourceUnreadable(manifest: InputManifest): boolean {
  return manifest.unreadable.length > 0 || manifest.unenumerated.length > 0 ||
    manifest.lfsPointers.some((file) => !NOT_TEXT.test(file));
}

/** The inputs part of a manifest, or of a result's analyzed inputs, whose old archives may lack any field. */
export interface TraceableInputs {
  truncated?: boolean;
  unreadable?: readonly unknown[];
  unenumerated?: readonly unknown[];
  lfsPointers?: readonly string[];
}

/**
 * The traceability rule: the inputs hash names the analyzed content only when every input was listed and read and no
 * file is an unfetched LFS pointer. A missing `truncated` (an archive that predates it) is never traceable.
 */
export function inputsTraceable(inputs: TraceableInputs): boolean {
  return inputs.truncated === false && !inputs.unreadable?.length && !inputs.unenumerated?.length && !inputs.lfsPointers?.length;
}

export interface InputOptions {
  /** The list of files to read (from Git: tracked plus untracked not ignored); otherwise the folder is walked. */
  files?: string[] | null;
  /** Workspace-relative paths (files or folders) declared as outputs. */
  exclude?: string[];
  limit?: number;
}

function hashFile(file: string): { sha256: string; lfs: boolean } {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let first: Buffer | null = null;
  try {
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      if (first === null) first = Buffer.from(buffer.subarray(0, Math.min(n, LFS_SIGNATURE.length)));
      hash.update(buffer.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return { sha256: "sha256:" + hash.digest("hex"), lfs: first !== null && first.toString("utf8") === LFS_SIGNATURE };
}

const normalize = (p: string): string => p.split(path.sep).join("/").replace(/^\.\//, "").replace(/\/+$/, "");

export function normalizeOutputPath(p: string): string {
  return p.replaceAll("\\", "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? "UNKNOWN";
}

const byPath = (a: { path: string }, b: { path: string }): number => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/** True when the relative path is an output or a cache (by folder, by file name or declared by the plan). */
export function isOutputPath(rel: string, declared: readonly string[] = []): boolean {
  const parts = rel.split("/");
  if (parts.slice(0, -1).some((p) => OUTPUT_DIRS.includes(p))) return true;
  const name = parts[parts.length - 1] ?? "";
  if (OUTPUT_DIRS.includes(name) || OUTPUT_FILES.some((re) => re.test(name))) return true;
  return declared.some((d) => d !== "" && (rel === d || rel.startsWith(`${d}/`)));
}

function walk(root: string, declared: readonly string[], limit: number): { files: string[]; truncated: boolean; unenumerated: InputReadError[] } {
  const files: string[] = [];
  const unenumerated: InputReadError[] = [];
  let truncated = false;
  const visit = (dir: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      unenumerated.push({ path: rel || ".", code: errorCode(error) });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (truncated) return;
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!OUTPUT_DIRS.includes(entry.name) && !isOutputPath(childRel, declared)) visit(path.join(dir, entry.name), childRel);
        continue;
      }
      if (isOutputPath(childRel, declared)) continue;
      if (files.length >= limit) {
        truncated = true;
        return;
      }
      files.push(childRel);
    }
  };
  visit(root, "");
  return { files, truncated, unenumerated };
}

/** Records inputs and read errors. A missing tracked file remains a working-tree deletion. */
export function takeInputManifest(root: string, options: InputOptions = {}): InputManifest {
  const limit = options.limit ?? INPUT_LIMIT;
  const declared = (options.exclude ?? []).map(normalizeOutputPath).filter((d) => d !== "" && d !== ".");
  let list: string[];
  let truncated = false;
  let unenumerated: InputReadError[] = [];
  if (options.files) {
    list = options.files.map(normalize).filter((p) => p !== "" && !isOutputPath(p, declared));
    if (list.length > limit) {
      list = list.slice(0, limit);
      truncated = true;
    }
  } else {
    ({ files: list, truncated, unenumerated } = walk(root, declared, limit));
  }
  const entries: InputEntry[] = [];
  const unreadable: InputReadError[] = [];
  const lfsPointers: string[] = [];
  let bytes = 0;
  for (const rel of list) {
    const abs = path.join(root, rel);
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) {
        const target = fs.readlinkSync(abs);
        entries.push({ path: rel, kind: "symlink", size: Buffer.byteLength(target), sha256: "sha256:" + crypto.createHash("sha256").update(target).digest("hex") });
      } else if (st.isFile()) {
        const { sha256, lfs } = hashFile(abs);
        if (lfs) lfsPointers.push(rel);
        entries.push({ path: rel, kind: "file", size: st.size, sha256 });
        bytes += st.size;
      }
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") unreadable.push({ path: rel, code });
    }
  }
  entries.sort(byPath);
  unreadable.sort(byPath);
  unenumerated.sort(byPath);
  const excluded = [...OUTPUT_DIRS.map((d) => `${d}/`), ...OUTPUT_FILES.map((re) => re.source), ...declared];
  return {
    hash: contentHash(inputStates({ entries, unreadable, unenumerated })),
    entries,
    files: entries.length,
    bytes,
    truncated,
    excluded,
    lfsPointers,
    unreadable,
    unenumerated,
  };
}

export interface InputChanges {
  changed: boolean;
  added: string[];
  modified: string[];
  removed: string[];
}

function inputStates({ entries, unreadable, unenumerated }: Pick<InputManifest, "entries" | "unreadable" | "unenumerated">): [string, string, string][] {
  return [
    ...entries.map((e): [string, string, string] => [e.path, e.kind, e.sha256]),
    ...unreadable.map((e): [string, string, string] => [e.path, "unreadable", e.code]),
    ...unenumerated.map((e): [string, string, string] => [e.path, "unenumerated", e.code]),
  ];
}

/** What differs between the manifest taken before the run and the one taken after it. */
export function diffInputs(before: InputManifest, after: InputManifest): InputChanges {
  const old = new Map(inputStates(before).map(([file, kind, value]) => [file, `${kind}:${value}`]));
  const now = new Map(inputStates(after).map(([file, kind, value]) => [file, `${kind}:${value}`]));
  const added = [...now.keys()].filter((p) => !old.has(p));
  const removed = [...old.keys()].filter((p) => !now.has(p));
  const modified = [...now.entries()].filter(([p, h]) => old.has(p) && old.get(p) !== h).map(([p]) => p);
  return { changed: before.hash !== after.hash, added, modified, removed };
}
