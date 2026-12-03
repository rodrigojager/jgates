// Structured reading of configuration files for native text checks: JSON and JSONC through jsonc-parser's parseTree
// (offsets turned into lines), TOML through smol-toml (lines found by locating the key text). Before either parser
// runs, a pre-scan refuses a document nested past the depth limit (ADR-0033), so no parser and no rule recurses deeper.
import { findNodeAtLocation, getNodeValue, parseTree, type Node, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { parseOptions } from "../codecs/json/index.js";
import { TEXT_CHECK_LIMITS } from "./limits.js";
import type { StructuredDoc, UnassessedReason } from "./types.js";

export type StructuredOutcome = { ok: true; doc: StructuredDoc } | { ok: false; reason: Extract<UnassessedReason, "too-deep" | "unparseable">; detail?: string };

/** The 1-based line of a character offset. */
function lineAt(lineStarts: readonly number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((lineStarts[mid] as number) <= offset) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

/** Offsets where each line starts, with the same line breaks the reader splits on (CRLF, LF, CR). */
function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x0d) {
      if (text.charCodeAt(i + 1) === 0x0a) i++;
      starts.push(i + 1);
    } else if (c === 0x0a) starts.push(i + 1);
  }
  return starts;
}

/** Deepest bracket nesting of a JSON or JSONC text, outside strings and comments; stops counting past `limit`. */
export function jsonDepth(text: string, limit: number): number {
  let depth = 0;
  let max = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else if (c === "[" || c === "{") {
      depth++;
      if (depth > max) max = depth;
      if (max > limit) return max;
    } else if (c === "]" || c === "}") {
      if (depth > 0) depth--;
    }
  }
  return max;
}

/** Skips a TOML string starting at `i` (its opening quote); returns the index of its last character. */
function skipTomlString(text: string, i: number): number {
  const quote = text[i] as string;
  const triple = text.startsWith(quote.repeat(3), i);
  if (triple) {
    const end = text.indexOf(quote.repeat(3), i + 3);
    if (end < 0) return text.length;
    let last = end + 2;
    // A multi-line string may end with up to two more quotes of its own kind.
    while (text[last + 1] === quote && last - end < 4) last++;
    return last;
  }
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j];
    if (c === "\n" || c === "\r") return j - 1;
    if (quote === '"' && c === "\\") j++;
    else if (c === quote) return j;
  }
  return text.length;
}

/**
 * Deepest nesting of a TOML text: inline arrays and tables, plus the dotted segments of a key or a table header (a
 * dotted key builds one table per segment). Outside strings and comments; stops counting past `limit`.
 */
export function tomlDepth(text: string, limit: number): number {
  // Open inline arrays and tables, innermost last, each with the dots of the key that opened it; bounded by `limit`
  // because the scan stops past it.
  const open: Array<{ c: string; keyDots: number }> = [];
  let openDots = 0;
  // Tables of the current header ([a.b.c] gives 3), the dots of the key being read, and whether a key is being read.
  let tableDepth = 0;
  let keyDots = 0;
  let inKey = true;
  let header = false;
  let lineStart = true;
  let max = 0;
  const note = (): boolean => {
    const value = tableDepth + 1 + open.length + openDots + keyDots;
    if (value > max) max = value;
    return max > limit;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === "\n" || c === "\r") {
      lineStart = true;
      if (open.length === 0) {
        inKey = true;
        keyDots = 0;
      }
      continue;
    }
    if (c === " " || c === "\t") continue;
    if (c === "#") {
      while (i + 1 < text.length && text[i + 1] !== "\n" && text[i + 1] !== "\r") i++;
      continue;
    }
    if (lineStart && open.length === 0 && c === "[") {
      header = true;
      tableDepth = 1;
      lineStart = false;
      if (text[i + 1] === "[") i++;
      if (note()) return max;
      continue;
    }
    lineStart = false;
    if (c === '"' || c === "'") {
      i = skipTomlString(text, i);
      continue;
    }
    if (header) {
      if (c === ".") {
        tableDepth++;
        if (note()) return max;
      } else if (c === "]") {
        header = false;
        inKey = false;
      }
      continue;
    }
    if (inKey) {
      if (c === ".") {
        keyDots++;
        if (note()) return max;
      } else if (c === "=") inKey = false;
      else if (c === "}" && open[open.length - 1]?.c === "{") {
        // An empty inline table, or a trailing comma before its end.
        openDots -= open.pop()?.keyDots ?? 0;
        inKey = false;
        keyDots = 0;
      }
      continue;
    }
    if (c === "[" || c === "{") {
      open.push({ c, keyDots });
      openDots += keyDots;
      keyDots = 0;
      if (note()) return max;
      // Keys of an inline table are keys too.
      if (c === "{") inKey = true;
    } else if (c === "]" || c === "}") {
      openDots -= open.pop()?.keyDots ?? 0;
      keyDots = 0;
    } else if (c === ",") {
      keyDots = 0;
      inKey = open[open.length - 1]?.c === "{";
    }
  }
  return max;
}

function jsonDoc(text: string, format: "json" | "jsonc"): StructuredOutcome {
  const depth = jsonDepth(text, TEXT_CHECK_LIMITS.depth);
  if (depth > TEXT_CHECK_LIMITS.depth) return { ok: false, reason: "too-deep", detail: `> ${TEXT_CHECK_LIMITS.depth}` };
  const errors: ParseError[] = [];
  const tree: Node | undefined = parseTree(text, errors, parseOptions(format));
  const starts = lineStartsOf(text);
  if (errors.length > 0 || !tree) {
    const first = errors[0];
    return { ok: false, reason: "unparseable", ...(first ? { detail: `line ${lineAt(starts, first.offset)}` } : {}) };
  }
  return {
    ok: true,
    doc: {
      format,
      value: getNodeValue(tree),
      lineOf(keyPath) {
        const node = findNodeAtLocation(tree, [...keyPath]);
        if (!node) return null;
        // A property's value: report the line of its key, where a person looks.
        const at = node.parent?.type === "property" ? node.parent.offset : node.offset;
        return lineAt(starts, at);
      },
    },
  };
}

/** The segments of a TOML key text (`a."b.c".d` gives a, b.c, d); null when it is not a plain key. */
export function tomlKeySegments(keyText: string): string[] | null {
  const segments: string[] = [];
  let i = 0;
  const text = keyText.trim();
  while (i < text.length) {
    while (text[i] === " " || text[i] === "\t") i++;
    const c = text[i];
    if (c === '"' || c === "'") {
      const end = skipTomlString(text, i);
      if (end >= text.length) return null;
      let body = text.slice(i + 1, end);
      if (c === '"') body = body.replaceAll('\\"', '"').replaceAll("\\\\", "\\");
      segments.push(body);
      i = end + 1;
    } else {
      let j = i;
      while (j < text.length && text[j] !== "." && text[j] !== " " && text[j] !== "\t") j++;
      if (j === i) return null;
      segments.push(text.slice(i, j));
      i = j;
    }
    while (text[i] === " " || text[i] === "\t") i++;
    if (i < text.length) {
      if (text[i] !== ".") return null;
      i++;
    }
  }
  return segments.length > 0 ? segments : null;
}

/** Splits a line at the first `=` outside quotes; null when there is none. */
function keyPart(line: string): string | null {
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"' || c === "'") {
      i = skipTomlString(line, i);
      continue;
    }
    if (c === "=") return line.slice(0, i);
    if (c === "#") return null;
  }
  return null;
}

/**
 * The line of a key path in a TOML text, found by locating the key text: the line whose table header plus key equals
 * the path's names (indexes ignored), or else the line sharing the longest leading part of it.
 */
function tomlLineOf(lines: readonly string[], keyPath: ReadonlyArray<string | number>): number | null {
  const wanted = keyPath.filter((s): s is string => typeof s === "string");
  if (wanted.length === 0) return null;
  let table: string[] = [];
  let best: { line: number; shared: number } | null = null;
  const consider = (full: string[], line: number): boolean => {
    let shared = 0;
    while (shared < full.length && shared < wanted.length && full[shared] === wanted[shared]) shared++;
    if (shared === wanted.length && full.length === wanted.length) return true;
    // Only a full prefix of the path can hold the value (an inline table, an array of tables).
    if (shared === full.length && shared > 0 && (!best || shared > best.shared)) best = { line, shared };
    return false;
  };
  for (let n = 0; n < lines.length; n++) {
    const trimmed = (lines[n] as string).trim();
    if (trimmed.startsWith("[")) {
      const arrayTable = trimmed.startsWith("[[");
      const close = trimmed.indexOf(arrayTable ? "]]" : "]");
      const segments = close > 0 ? tomlKeySegments(trimmed.slice(arrayTable ? 2 : 1, close)) : null;
      if (segments) {
        table = segments;
        if (consider(table, n + 1)) return n + 1;
      }
      continue;
    }
    const key = keyPart(trimmed);
    if (key === null) continue;
    const segments = tomlKeySegments(key);
    if (segments && consider([...table, ...segments], n + 1)) return n + 1;
  }
  const found = best as { line: number; shared: number } | null;
  return found ? found.line : null;
}

function tomlDoc(text: string, lines: readonly string[]): StructuredOutcome {
  const depth = tomlDepth(text, TEXT_CHECK_LIMITS.depth);
  if (depth > TEXT_CHECK_LIMITS.depth) return { ok: false, reason: "too-deep", detail: `> ${TEXT_CHECK_LIMITS.depth}` };
  let value: unknown;
  try {
    value = parseToml(text, { maxDepth: TEXT_CHECK_LIMITS.depth, unsafeKeyBehaviour: "drop" });
  } catch (error) {
    const line = (error as { line?: unknown } | null)?.line;
    return { ok: false, reason: "unparseable", ...(typeof line === "number" ? { detail: `line ${line}` } : {}) };
  }
  return { ok: true, doc: { format: "toml", value, lineOf: (keyPath) => tomlLineOf(lines, keyPath) } };
}

/** Parses a read file as the classifier asked; never throws on project text. */
export function parseStructured(format: "json" | "jsonc" | "toml", text: string, lines: readonly string[]): StructuredOutcome {
  return format === "toml" ? tomlDoc(text, lines) : jsonDoc(text, format);
}
