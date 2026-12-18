// Reading a file of a workspace without leaving it. Every component of a path is resolved to its real path and compared
// with where it should be: a symbolic link, a Windows junction or any other reparse point that redirects a component
// makes the path a link, and a link is never read, whether its target is inside or outside the workspace. A path that
// does not stay under the real path of the root is refused. What the scope guard (access.ts) admits is still decided
// there; this module only makes sure that an admitted path is read where it is. A path that changes between the check
// and the open is outside what this covers.
import fs from "node:fs";
import path from "node:path";

export type SafeKind = "file" | "directory" | "link" | "other" | "missing";

export interface SafeStat {
  kind: SafeKind;
  /** Bytes of a file; 0 for anything else. */
  size: number;
  /** The text of the link (never followed); null for anything else, or when it cannot be read. */
  target: string | null;
}

export type SafeReadCode = "LINK" | "ESCAPES_ROOT" | "NOT_A_FILE" | "TOO_LARGE" | "MISSING";
export type SafeReadResult = { ok: true; content: Buffer } | { ok: false; code: SafeReadCode };

/** What one inspection found, with the place of the first link when a component is one. */
interface Inspection {
  stat: SafeStat;
  /** Root-relative path (forward slashes) of the component that is a link; null when none is. */
  linkAt: string | null;
  escapes: boolean;
  abs: string | null;
}

const sameKey = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
const MISSING: SafeStat = { kind: "missing", size: 0, target: null };
const OTHER: SafeStat = { kind: "other", size: 0, target: null };

/** The components of a root-relative path, or null when it is absolute, empty or climbs out of the root. */
function componentsOf(relative: string): string[] | null {
  const s = String(relative).replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  if (s === "" || s.startsWith("/") || /^[A-Za-z]:/.test(s) || s.includes("\0")) return null;
  const parts = s.split("/").filter((x) => x !== "" && x !== ".");
  if (parts.length === 0 || parts.some((x) => x === "..")) return null;
  return parts;
}

function realOf(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

function linkText(p: string): string | null {
  try {
    return fs.readlinkSync(p);
  } catch {
    return null;
  }
}

const inside = (realRoot: string, real: string): boolean => {
  const r = sameKey(realRoot);
  const x = sameKey(real);
  return x === r || x.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
};

/**
 * A reader bound to one root. It remembers the folders it already found to be real folders under the root, so a walk
 * over many files resolves each folder once. A fresh reader is made per listing; safeStat and safeRead make one per call.
 */
export class SafeWorkspaceReader {
  private realRoot: string | null;
  /** Root-relative folder key -> its real path, for folders already verified to be neither links nor outside. */
  private verified = new Map<string, string>();

  constructor(readonly root: string) {
    this.realRoot = realOf(root);
  }

  private inspect(relative: string): Inspection {
    const parts = componentsOf(relative);
    if (parts === null || this.realRoot === null) return { stat: parts === null ? OTHER : MISSING, linkAt: null, escapes: parts === null, abs: null };
    let real = this.realRoot;
    for (let i = 0; i < parts.length; i++) {
      const last = i === parts.length - 1;
      const key = sameKey(parts.slice(0, i + 1).join("/"));
      const known = last ? undefined : this.verified.get(key);
      if (known !== undefined) {
        real = known;
        continue;
      }
      const lexical = path.join(real, parts[i] as string);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(lexical);
      } catch {
        return { stat: MISSING, linkAt: null, escapes: false, abs: null };
      }
      const linkAt = parts.slice(0, i + 1).join("/");
      if (st.isSymbolicLink()) return { stat: { kind: "link", size: 0, target: linkText(lexical) }, linkAt, escapes: false, abs: null };
      // A junction or another reparse point that lstat does not call a link still shows as a real path elsewhere.
      const resolved = realOf(lexical);
      if (resolved === null) return { stat: MISSING, linkAt: null, escapes: false, abs: null };
      if (sameKey(resolved) !== sameKey(lexical)) return { stat: { kind: "link", size: 0, target: linkText(lexical) ?? resolved }, linkAt, escapes: false, abs: null };
      if (!inside(this.realRoot, resolved)) return { stat: OTHER, linkAt: null, escapes: true, abs: null };
      if (!last) {
        if (!st.isDirectory()) return { stat: MISSING, linkAt: null, escapes: false, abs: null };
        this.verified.set(key, resolved);
        real = resolved;
        continue;
      }
      if (st.isFile()) return { stat: { kind: "file", size: st.size, target: null }, linkAt: null, escapes: false, abs: resolved };
      if (st.isDirectory()) return { stat: { kind: "directory", size: 0, target: null }, linkAt: null, escapes: false, abs: resolved };
      return { stat: OTHER, linkAt: null, escapes: false, abs: null };
    }
    return { stat: OTHER, linkAt: null, escapes: true, abs: null };
  }

  stat(relative: string): SafeStat {
    return this.inspect(relative).stat;
  }

  /** The root-relative path of the link a path goes through (itself or a folder above it), or null. */
  linkOf(relative: string): { path: string; target: string | null } | null {
    const found = this.inspect(relative);
    return found.stat.kind === "link" && found.linkAt !== null ? { path: found.linkAt, target: found.stat.target } : null;
  }

  read(relative: string, maxBytes: number): SafeReadResult {
    const found = this.inspect(relative);
    if (found.escapes) return { ok: false, code: "ESCAPES_ROOT" };
    switch (found.stat.kind) {
      case "link":
        return { ok: false, code: "LINK" };
      case "missing":
        return { ok: false, code: "MISSING" };
      case "file":
        break;
      default:
        return { ok: false, code: "NOT_A_FILE" };
    }
    if (found.stat.size > maxBytes) return { ok: false, code: "TOO_LARGE" };
    const abs = found.abs as string;
    // O_NOFOLLOW where the platform has it: a last component swapped for a link after the check is still not followed.
    const noFollow = (fs.constants as Record<string, number>).O_NOFOLLOW ?? 0;
    let fd: number;
    try {
      fd = fs.openSync(abs, fs.constants.O_RDONLY | noFollow);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { ok: false, code: code === "ENOENT" ? "MISSING" : code === "ELOOP" ? "LINK" : "NOT_A_FILE" };
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) return { ok: false, code: "NOT_A_FILE" };
      if (st.size > maxBytes) return { ok: false, code: "TOO_LARGE" };
      const chunks: Buffer[] = [];
      let total = 0;
      const buffer = Buffer.alloc(Math.min(Math.max(st.size, 1), 1024 * 1024) + 1);
      for (;;) {
        const n = fs.readSync(fd, buffer, 0, buffer.length, null);
        if (n === 0) break;
        total += n;
        if (total > maxBytes) return { ok: false, code: "TOO_LARGE" };
        chunks.push(Buffer.from(buffer.subarray(0, n)));
      }
      return { ok: true, content: Buffer.concat(chunks, total) };
    } catch {
      return { ok: false, code: "NOT_A_FILE" };
    } finally {
      fs.closeSync(fd);
    }
  }
}

/** What a root-relative path is, without following a link anywhere on the way. */
export function safeStat(root: string, relative: string): SafeStat {
  return new SafeWorkspaceReader(root).stat(relative);
}

/** The bytes of a regular file under the root, or why it was not read. A link is never read. */
export function safeRead(root: string, relative: string, maxBytes: number): SafeReadResult {
  return new SafeWorkspaceReader(root).read(relative, maxBytes);
}

export interface SafeWalk {
  /** Regular files, root-relative with forward slashes, in walk order. */
  files: string[];
  /** Links met on the way (never entered, never read). */
  links: Array<{ path: string; target: string | null }>;
  truncated: boolean;
}

/**
 * Walks a folder without entering a link: every entry is checked with the safe stat, folders named in `skip` are not
 * entered, and the walk stops after `maxFiles` files (truncated) — or, with `stopAbove`, as soon as it holds more.
 */
export function safeWalk(root: string, options: { skip: ReadonlySet<string>; maxFiles: number; stopAbove?: boolean }): SafeWalk {
  const reader = new SafeWorkspaceReader(root);
  const files: string[] = [];
  const links: SafeWalk["links"] = [];
  const stack = [""];
  while (stack.length > 0) {
    const rel = stack.pop() as string;
    let names: string[];
    try {
      names = fs.readdirSync(rel === "" ? root : path.join(root, ...rel.split("/")));
    } catch {
      continue;
    }
    for (const name of names) {
      const child = rel === "" ? name : `${rel}/${name}`;
      const st = reader.stat(child);
      if (st.kind === "link") links.push({ path: child, target: st.target });
      else if (st.kind === "directory") {
        if (!options.skip.has(name)) stack.push(child);
      } else if (st.kind === "file") {
        if (!options.stopAbove && files.length >= options.maxFiles) return { files, links, truncated: true };
        files.push(child);
        if (options.stopAbove && files.length > options.maxFiles) return { files, links, truncated: true };
      }
    }
  }
  return { files, links, truncated: false };
}
