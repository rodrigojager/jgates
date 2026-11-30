// The file-size analysis: text files of the workspace whose line count is over the limit. Pure and offline: it reads
// the files, runs nothing and writes nothing. It skips binaries and folders that hold generated or third-party code.
import fs from "node:fs";
import path from "node:path";

/** Same default as the standard budget profile of the quality sidecar, which this check replaces. */
export const DEFAULT_MAX_LINES = 5000;
/** The walk stops here (the result says so); a bigger tree is not a project this check can judge whole. */
export const MAX_FILES = 50_000;
export const READ_BLOCK_BYTES = 64 * 1024;
const BINARY_SAMPLE_BYTES = 8000;

/** Folders that are not the project's own code. */
export const SKIPPED_FOLDERS: ReadonlySet<string> = new Set([".git", ".hg", ".svn", ".jgates", "node_modules", ".venv", "venv", "__pycache__", "target", "vendor", "dist", "build", "obj", ".next", ".tox", ".mypy_cache", ".ruff_cache", ".pytest_cache", ".gradle"]);

export interface OversizedFile {
  /** Workspace-relative POSIX path. */
  file: string;
  lines: number;
}

export interface FileSizeResult {
  limit: number;
  /** Text files measured. */
  checked: number;
  /** Expected exclusions. */
  skipped: Array<{ file: string; reason: "binary" }>;
  unassessed: Array<{ file: string; reason: "unreadable-file" | "unreadable-directory" | "unsupported-encoding"; code?: string }>;
  oversized: OversizedFile[];
  /** true: the walk stopped at MAX_FILES, so files may be missing from the answer. */
  truncated: boolean;
}

type LineReading =
  | { kind: "lines"; lines: number; encoding: "utf8" | "utf16le" | "utf16be" }
  | { kind: "binary" }
  | { kind: "unsupported"; encoding: string };

/** Count logical lines over bytes or UTF-16 code units, including a final unterminated line. */
function readLineCount(abs: string): LineReading {
  const fd = fs.openSync(abs, "r");
  try {
    const buffer = Buffer.allocUnsafe(READ_BLOCK_BYTES);
    let end = 0;
    let read: number;
    // A short read need not be EOF. Collect enough bytes for both BOM detection and the binary sample.
    do {
      read = fs.readSync(fd, buffer, end, buffer.length - end, null);
      end += read;
    } while (read > 0 && end < BINARY_SAMPLE_BYTES);

    const signature = end >= 4 ? buffer.readUInt32BE(0) : null;
    if (signature === 0xfffe0000) return { kind: "unsupported", encoding: "utf32le" };
    if (signature === 0x0000feff) return { kind: "unsupported", encoding: "utf32be" };

    let encoding: "utf8" | "utf16le" | "utf16be" = "utf8";
    let offset = 0;
    const prefix = end >= 2 ? buffer.readUInt16BE(0) : null;
    if (prefix === 0xfffe || prefix === 0xfeff) {
      encoding = prefix === 0xfffe ? "utf16le" : "utf16be";
      offset = 2;
    } else if (end >= 3 && prefix === 0xefbb && buffer[2] === 0xbf) {
      offset = 3;
    } else if (buffer.subarray(0, Math.min(end, BINARY_SAMPLE_BYTES)).includes(0)) {
      return { kind: "binary" };
    }

    const unitBytes = encoding === "utf8" ? 1 : 2;
    let lines = 0;
    let pendingCr = false;
    let sawContent = false;
    let lastWasTerminator = false;
    for (;;) {
      for (; offset + unitBytes <= end; offset += unitBytes) {
        const unit = encoding === "utf8" ? buffer[offset]
          : encoding === "utf16le" ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset);
        sawContent = true;
        lastWasTerminator = unit === 0x0d || unit === 0x0a;
        if (unit === 0x0d || (unit === 0x0a && !pendingCr)) lines += 1;
        pendingCr = unit === 0x0d;
      }
      const carry = end - offset;
      if (carry > 0) buffer.copyWithin(0, offset, end);
      if (read > 0) read = fs.readSync(fd, buffer, carry, buffer.length - carry, null);
      if (read === 0) {
        if (carry > 0) return { kind: "unsupported", encoding };
        break;
      }
      offset = 0;
      end = carry + read;
    }
    if (sawContent && !lastWasTerminator) lines += 1;
    return { kind: "lines", lines, encoding };
  } finally {
    fs.closeSync(fd);
  }
}

function errorCode(error: unknown): { code?: string } {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? { code } : {};
}

export function analyzeFileSize(workspace: string, opts: { maxLines?: number; maxFiles?: number } = {}): FileSizeResult {
  const limit = opts.maxLines ?? DEFAULT_MAX_LINES;
  const maxFiles = opts.maxFiles ?? MAX_FILES;
  const result: FileSizeResult = { limit, checked: 0, skipped: [], unassessed: [], oversized: [], truncated: false };
  let seen = 0;
  const walk = (dir: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch (error) {
      result.unassessed.push({ file: rel || ".", reason: "unreadable-directory", ...errorCode(error) });
      return;
    }
    for (const entry of entries) {
      if (result.truncated) return;
      const next = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_FOLDERS.has(entry.name)) walk(path.join(dir, entry.name), next);
        continue;
      }
      // Symbolic links and special files are not the project's own text.
      if (!entry.isFile()) continue;
      if (seen >= maxFiles) {
        result.truncated = true;
        return;
      }
      seen += 1;
      try {
        const reading = readLineCount(path.join(dir, entry.name));
        if (reading.kind === "binary") {
          result.skipped.push({ file: next, reason: "binary" });
          continue;
        }
        if (reading.kind === "unsupported") {
          result.unassessed.push({ file: next, reason: "unsupported-encoding" });
          continue;
        }
        result.checked += 1;
        if (reading.lines > limit) result.oversized.push({ file: next, lines: reading.lines });
      } catch (error) {
        result.unassessed.push({ file: next, reason: "unreadable-file", ...errorCode(error) });
      }
    }
  };
  walk(path.resolve(workspace), "");
  return result;
}
