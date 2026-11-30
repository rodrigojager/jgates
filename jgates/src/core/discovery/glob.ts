/** Minimal glob matching for include/exclude and workspace member patterns (no filesystem access). */

export interface GlobOptions {
  caseInsensitive?: boolean;
}

/** Normalizes a user pattern: forward slashes, no leading "./" or "/", no trailing "/". */
export function normalizePattern(pattern: string): string {
  let p = pattern.replace(/\\/g, "/").trim();
  while (p.startsWith("./")) p = p.slice(2);
  p = p.replace(/^\/+/, "").replace(/\/+$/, "");
  return p;
}

function bodyToRegex(body: string): string {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string;
    if (c === "*") {
      if (body[i + 1] === "*") {
        if (body[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else out += c.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  }
  return out;
}

/** True when the whole path matches the pattern (`*` stays inside a segment, `**` crosses segments). */
export function matchesExactly(pattern: string, relPath: string, options: GlobOptions = {}): boolean {
  const p = normalizePattern(pattern);
  const re = new RegExp(`^${bodyToRegex(p)}$`, options.caseInsensitive ? "i" : "");
  return re.test(relPath);
}

/**
 * True when the path, or one of its parent directories, is selected by the pattern.
 * A pattern with no "/" matches a directory name at any depth; otherwise it is anchored at the project root.
 */
export function matchesPathOrParent(pattern: string, relPath: string, options: GlobOptions = {}): boolean {
  const p = normalizePattern(pattern);
  if (p === "") return false;
  const re = new RegExp(`^${bodyToRegex(p)}$`, options.caseInsensitive ? "i" : "");
  const anchored = p.includes("/");
  const segments = relPath === "." || relPath === "" ? ["."] : relPath.split("/");
  for (let i = 0; i < segments.length; i++) {
    const subject = anchored ? segments.slice(0, i + 1).join("/") : (segments[i] as string);
    if (re.test(subject)) return true;
  }
  return false;
}

type WorkspaceMatcher =
  | { match: (relPath: string) => boolean; error: null }
  | { match: null; error: string };

const EXTGLOB_OPERATORS = "@?*+!";
const MAX_WORKSPACE_REGEX_LENGTH = 65536;
const escapeLiteral = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

function numericAlternatives(body: string): string[] | null {
  const range = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(body);
  if (!range) return null;
  const first = range[1] as string;
  const last = range[2] as string;
  const start = BigInt(first);
  const end = BigInt(last);
  const distance = start < end ? end - start : start - end;
  const requestedStep = BigInt(range[3] ?? "1");
  const step = (requestedStep < 0n ? -requestedStep : requestedStep) || 1n;
  if (distance / step >= 1000n) throw new Error("BRACE_RANGE_TOO_LARGE");
  const width = /^-?0\d/.test(first) || /^-?0\d/.test(last) ? Math.max(first.length, last.length) : 0;
  if ((distance / step + 1n) * BigInt(Math.max(first.length, last.length) + 1) > MAX_WORKSPACE_REGEX_LENGTH) {
    throw new Error("PATTERN_TOO_LARGE");
  }
  const values: string[] = [];
  for (let offset = 0n; offset <= distance; offset += step) {
    const value = start <= end ? start + offset : start - offset;
    const magnitude = String(value < 0n ? -value : value);
    values.push(value < 0n ? "-" + magnitude.padStart(width - 1, "0") : magnitude.padStart(width, "0"));
  }
  return values;
}

class WorkspacePatternParser {
  private cursor = 0;

  constructor(private readonly pattern: string) {}

  parse(): string {
    return this.sequence("", 0);
  }

  private sequence(stops: string, depth: number): string {
    if (depth > 32) throw new Error("PATTERN_NESTING_TOO_DEEP");
    const tokens: Array<string | { exclude: string }> = [];
    let length = 0;
    const add = (token: (typeof tokens)[number]): void => {
      length += typeof token === "string" ? token.length : token.exclude.length;
      if (length > MAX_WORKSPACE_REGEX_LENGTH) throw new Error("PATTERN_TOO_LARGE");
      tokens.push(token);
    };
    while (this.cursor < this.pattern.length) {
      const c = this.pattern.charAt(this.cursor);
      if (stops.includes(c)) break;
      this.cursor++;
      const next = this.pattern.charAt(this.cursor);
      if (EXTGLOB_OPERATORS.includes(c) && next === "(") {
        this.cursor++;
        const alternatives = this.group("|", ")", depth, "UNCLOSED_EXTGLOB");
        const group = "(?:" + alternatives.join("|") + ")";
        add(c === "!" ? { exclude: group } : group + (c === "@" ? "" : c));
      } else if (c === "{") {
        const start = this.cursor;
        const alternatives = this.group(",", "}", depth, "UNCLOSED_BRACE");
        const range = numericAlternatives(this.pattern.slice(start, this.cursor - 1));
        if (range || alternatives.length > 1) add("(?:" + (range ?? alternatives).join("|") + ")");
        else add("\\{" + alternatives[0] + "\\}");
      } else if (c === "[") {
        add(this.characterClass());
      } else if (c === "*" && next === "*") {
        this.cursor++;
        const slash = this.pattern.charAt(this.cursor) === "/";
        if (slash) this.cursor++;
        add(slash ? "(?:.*/)?" : ".*");
      } else if (c === "*" || c === "?") {
        add(c === "*" ? "[^/]*" : "[^/]");
      } else {
        add(escapeLiteral(c));
      }
    }

    let segment = "";
    const segments: string[] = [];
    for (const token of tokens.reverse()) {
      if (token === "/") {
        segments.push(segment);
        segment = "";
      } else if (typeof token === "string") {
        segment = token + segment;
      } else {
        // The exclusion must leave room for the remaining pattern in this path segment.
        segment = "(?!" + token.exclude + segment + "(?:/|$))[^/]*?" + segment;
      }
      if (segment.length > MAX_WORKSPACE_REGEX_LENGTH) throw new Error("PATTERN_TOO_LARGE");
    }
    return [segment, ...segments.reverse()].join("/");
  }

  private group(separator: string, end: string, depth: number, unclosed: string): string[] {
    const alternatives: string[] = [];
    let length = 0;
    do {
      const alternative = this.sequence(separator + end, depth + 1);
      length += alternative.length + 1;
      if (length > MAX_WORKSPACE_REGEX_LENGTH) throw new Error("PATTERN_TOO_LARGE");
      alternatives.push(alternative);
    } while (this.pattern.charAt(this.cursor++) === separator);
    if (this.pattern.charAt(this.cursor - 1) !== end) throw new Error(unclosed);
    return alternatives;
  }

  private characterClass(): string {
    const end = this.pattern.indexOf("]", this.cursor);
    if (end < 0) throw new Error("UNCLOSED_CHARACTER_CLASS");
    const body = this.pattern.slice(this.cursor, end);
    this.cursor = end + 1;
    const negated = body.startsWith("!") || body.startsWith("^");
    const characters = (negated ? body.slice(1) : body).replace(/[[\]^]/g, "\\$&");
    if (!characters) throw new Error("EMPTY_CHARACTER_CLASS");
    return "(?!/)[" + (negated ? "^" : "") + characters + "]";
  }
}

/** Compile once per workspace declaration so invalid patterns are reported even without candidates. */
export function compileWorkspacePattern(pattern: string, options: GlobOptions = {}): WorkspaceMatcher {
  const normalized = normalizePattern(pattern);
  if (normalized.length > MAX_WORKSPACE_REGEX_LENGTH) return { match: null, error: "PATTERN_TOO_LARGE" };
  try {
    const source = new WorkspacePatternParser(normalized).parse();
    if (source.length > MAX_WORKSPACE_REGEX_LENGTH) return { match: null, error: "PATTERN_TOO_LARGE" };
    const re = new RegExp("^" + source + "$", options.caseInsensitive ? "i" : "");
    return { match: (relPath) => re.test(relPath), error: null };
  } catch (error) {
    return { match: null, error: error instanceof SyntaxError ? "INVALID_CHARACTER_RANGE" : (error as Error).message };
  }
}

/** Match one path against npm workspace syntax, with a diagnostic for an invalid pattern. */
export function matchesWorkspacePattern(pattern: string, relPath: string, options: GlobOptions = {}): { matched: boolean; error: string | null } {
  const { match, error } = compileWorkspacePattern(pattern, options);
  return { matched: match?.(relPath) ?? false, error };
}
