// Glob matching for native text checks (ADR-0033): options and exclusions are user input, so they are matched by a
// wildcard matcher whose work is bounded by the product of the pattern's and the path's lengths, never compiled into a
// regular expression. `wildmatch` reads Git's wildcard syntax (the ignore files of env-files); `compilePathGlobs` gives
// the path-or-parent selection of core/discovery/glob.ts (`*`, `**`, `?`, every other character literal).
import { normalizePattern } from "../discovery/glob.js";

/** Which wildcard syntax a pattern uses: "git" adds `[...]` classes and backslash escapes to `*`, `**` and `?`. */
export type WildcardSyntax = "git" | "plain";

/** `[...]` at `pattern[start]` against `c`: [matched, index after the class], or null when the class is not closed. */
function classMatch(pattern: string, start: number, c: string): [boolean, number] | null {
  let i = start + 1;
  let negate = false;
  if (pattern.charAt(i) === "!" || pattern.charAt(i) === "^") {
    negate = true;
    i++;
  }
  let matched = false;
  let first = true;
  while (i < pattern.length && (first || pattern.charAt(i) !== "]")) {
    first = false;
    let lo = pattern.charAt(i);
    if (lo === "\\" && i + 1 < pattern.length) lo = pattern.charAt(++i);
    if (pattern.charAt(i + 1) === "-" && i + 2 < pattern.length && pattern.charAt(i + 2) !== "]") {
      let hi = pattern.charAt(i + 2);
      i += 2;
      if (hi === "\\" && i + 1 < pattern.length) hi = pattern.charAt(++i);
      if (c >= lo && c <= hi) matched = true;
    } else if (c === lo) matched = true;
    i++;
  }
  if (i >= pattern.length) return null;
  return [matched !== negate && c !== "/", i + 1];
}

/**
 * Whether a wildcard pattern matches the whole text: `*` and `?` stay inside a path segment, `**` crosses them and
 * `**` followed by `/` also matches no folder at all. A table of the positions already tried keeps it polynomial in the
 * two lengths, whatever the pattern (no regular expression is built from it).
 */
export function wildmatch(pattern: string, text: string, syntax: WildcardSyntax = "git"): boolean {
  const git = syntax === "git";
  const width = text.length + 1;
  const tried = new Uint8Array((pattern.length + 1) * width);
  const go = (p: number, t: number): boolean => {
    const key = p * width + t;
    if (tried[key]) return false;
    tried[key] = 1;
    while (p < pattern.length) {
      const c = pattern.charAt(p);
      if (c === "*") {
        if (pattern.charAt(p + 1) === "*") {
          let q = p + 2;
          while (pattern.charAt(q) === "*") q++;
          if (pattern.charAt(q) === "/" && go(q + 1, t)) return true;
          for (let k = t; k <= text.length; k++) if (go(q, k)) return true;
          return false;
        }
        for (let k = t; k <= text.length; k++) {
          if (go(p + 1, k)) return true;
          if (text.charAt(k) === "/") break;
        }
        return false;
      }
      if (t >= text.length) return false;
      const ch = text.charAt(t);
      if (c === "?") {
        if (ch === "/") return false;
      } else if (git && c === "[") {
        const cls = classMatch(pattern, p, ch);
        if (cls) {
          if (!cls[0]) return false;
          p = cls[1];
          t++;
          continue;
        }
        if (ch !== "[") return false;
      } else if (git && c === "\\" && p + 1 < pattern.length) {
        p++;
        if (pattern.charAt(p) !== ch) return false;
      } else if (c !== ch) return false;
      p++;
      t++;
    }
    return t === text.length;
  };
  return go(0, 0);
}

/**
 * The path-or-parent selection of `matchesPathOrParent` (core/discovery/glob.ts) for a list of patterns, prepared once:
 * a path is selected when a pattern matches it or one of its parent folders. A pattern with no "/" matches a folder or
 * file name at any depth; otherwise it is anchored at the project root.
 */
export function compilePathGlobs(patterns: readonly string[]): (relPath: string) => boolean {
  const compiled = patterns.map(normalizePattern).filter((p) => p !== "").map((body) => ({ body, anchored: body.includes("/") }));
  if (compiled.length === 0) return () => false;
  return (relPath) => {
    const segments = relPath === "." || relPath === "" ? ["."] : relPath.split("/");
    return compiled.some(({ body, anchored }) => {
      for (let i = 0; i < segments.length; i++) {
        const subject = anchored ? segments.slice(0, i + 1).join("/") : (segments[i] as string);
        if (wildmatch(body, subject, "plain")) return true;
      }
      return false;
    });
  };
}
