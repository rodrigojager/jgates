// Bounded reading of project files (ADR-0033): a file is read only up to the size limit, decoded as UTF-8 or as
// UTF-16 with a byte order mark, split into lines and refused when a line passes the line limit. Nothing here logs or
// returns file text outside the result of a successful read.
import fs from "node:fs";
import path from "node:path";
import { TEXT_CHECK_LIMITS } from "./limits.js";
import { LINE_BREAK } from "./patterns.js";
import type { UnassessedReason } from "./types.js";

export type ReadOutcome =
  | { ok: true; text: string; lines: string[] }
  | { ok: false; reason: UnassessedReason; detail?: string };

const fail = (reason: UnassessedReason, detail?: string): ReadOutcome => (detail === undefined ? { ok: false, reason } : { ok: false, reason, detail });

/** The error code of a failed file system call (`ENOENT`, `EACCES`), or "error". */
export function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : "error";
}

/** Reads at most `limit + 1` bytes, so a file that grows past the limit between stat and read is still refused. */
function readUpTo(abs: string, limit: number): { bytes: Buffer; over: boolean; size: number } {
  const fd = fs.openSync(abs, "r");
  try {
    const size = fs.fstatSync(fd).size;
    if (size > limit) return { bytes: Buffer.alloc(0), over: true, size };
    const buffer = Buffer.allocUnsafe(limit + 1);
    let end = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, end, buffer.length - end, null);
      if (read === 0) break;
      end += read;
      if (end > limit) return { bytes: Buffer.alloc(0), over: true, size: end };
    }
    return { bytes: buffer.subarray(0, end), over: false, size: end };
  } finally {
    fs.closeSync(fd);
  }
}

/** Decodes bytes: UTF-8 (byte order mark optional) or UTF-16 with a byte order mark; anything else is refused. */
export function decodeText(bytes: Buffer): string | null {
  if (bytes.length >= 4) {
    const signature = bytes.readUInt32BE(0);
    if (signature === 0xfffe0000 || signature === 0x0000feff) return null;
  }
  try {
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      if (bytes.length % 2 !== 0) return null;
      return new TextDecoder("utf-16le", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(2));
    }
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      if (bytes.length % 2 !== 0) return null;
      const swapped = Buffer.from(bytes.subarray(2));
      swapped.swap16();
      return new TextDecoder("utf-16le", { fatal: true, ignoreBOM: true }).decode(swapped);
    }
    const body = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;
    // A NUL byte in a UTF-8 file means a binary file, not text a check can judge.
    if (body.includes(0)) return null;
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return null;
  }
}

/** The index (0-based) of the first line over the line limit, or -1. */
function longLine(lines: readonly string[], limit: number): number {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    // A UTF-16 code unit is at most 3 UTF-8 bytes: only a line that could be over the limit is measured.
    if (line.length * 3 > limit && Buffer.byteLength(line, "utf8") > limit) return i;
  }
  return -1;
}

/** Reads one file of the project within the limits. `abs` is the absolute path, already known to be inside it. */
export function readBounded(abs: string): ReadOutcome {
  let read: ReturnType<typeof readUpTo>;
  try {
    read = readUpTo(abs, TEXT_CHECK_LIMITS.fileBytes);
  } catch (error) {
    return fail("unreadable", errorCode(error));
  }
  if (read.over) return fail("too-large", `${read.size} > ${TEXT_CHECK_LIMITS.fileBytes} bytes`);
  const text = decodeText(read.bytes);
  if (text === null) return fail("encoding");
  const lines = text.split(LINE_BREAK);
  const long = longLine(lines, TEXT_CHECK_LIMITS.lineBytes);
  if (long >= 0) return fail("line-too-long", `line ${long + 1} > ${TEXT_CHECK_LIMITS.lineBytes} bytes`);
  return { ok: true, text, lines };
}

/**
 * The absolute path of a workspace-relative path when it stays inside the root and is a regular file reached without a
 * symbolic link; null otherwise. Only the project is read (ADR-0032).
 */
export function projectFile(root: string, rel: string): string | null {
  const normalized = rel.replaceAll("\\", "/");
  if (normalized === "" || normalized.startsWith("/") || path.isAbsolute(normalized)) return null;
  const segments = normalized.split("/");
  if (segments.some((s) => s === ".." || s === "")) return null;
  const abs = path.join(root, ...segments.filter((s) => s !== "."));
  try {
    let current = root;
    for (const segment of segments) {
      if (segment === ".") continue;
      current = path.join(current, segment);
      if (fs.lstatSync(current).isSymbolicLink()) return null;
    }
    return fs.statSync(abs).isFile() ? abs : null;
  } catch {
    return null;
  }
}
