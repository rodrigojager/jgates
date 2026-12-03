// What the pattern and structured rules of agent-config share: the evidence length, the mask, and the reading of a URL
// that never shows its userinfo (ADR-0032: no secret value leaves the run).
import { maskValue } from "../../../core/text-checks/index.js";

/** The longest fragment of a line a hit shows as evidence or hashes as its basis. */
export const EVIDENCE_CHARS = 120;

/** The glyph that stands for a hidden value: the one maskValue writes. */
export const MASK = maskValue("x", "x");

/** The index of the first of `stops` in `text` at or after `from`, or the text's length. */
function firstOf(text: string, stops: string, from = 0): number {
  for (let i = from; i < text.length; i++) if (stops.includes(text[i] as string)) return i;
  return text.length;
}

/**
 * The host of what follows a URL's `scheme://`, with no part of any userinfo: the text after the last `@` of the
 * authority as WHATWG reads it (up to `/`, `\`, `?` or `#`), or MASK when an `@` comes later (in the path, the query or
 * the fragment) and the authority may be the start of a userinfo that holds a `/`, `?` or `#` (`http://user:p/ss@host`
 * and `http://bob:hunter2?x@host` read as the host `user:p` or `bob:hunter2` to a URL parser and as a password to a
 * person). `strict` takes every such `@` as that case. Otherwise an `@` in the query or fragment always is, and an `@` in
 * the path is only when the authority has a `:` and no `@` of its own (so `git+https://host/repo@v1.2.3` and
 * `git+https://bob:pw@host/repo@v1.2.3`, whose last `@` names a revision, keep their host).
 */
export function hostWithoutUserinfo(rest: string, strict = true): string {
  const end = firstOf(rest, "/\\?#");
  const authority = rest.slice(0, end);
  const at = authority.lastIndexOf("@");
  const queryStart = firstOf(rest, "?#", end);
  const inPath = rest.slice(end, queryStart).includes("@");
  const inQuery = rest.slice(queryStart).includes("@");
  if (inQuery || (inPath && (strict || (at < 0 && authority.includes(":"))))) return MASK;
  return at >= 0 ? authority.slice(at + 1) : authority;
}

/**
 * The text with the userinfo of each `scheme://` taken out (`git+https://bob:pw@host/r@v1` gives
 * `git+https://host/r@v1`); a URL whose userinfo cannot be told from its host (see hostWithoutUserinfo) is cut to
 * `scheme://•••`.
 */
export function withoutUserinfo(text: string): string {
  let out = "";
  let pos = 0;
  for (let sep = text.indexOf("://"); sep >= 0; sep = text.indexOf("://", pos)) {
    const start = sep + 3;
    const end = firstOf(text, " \t\r\n", start);
    const rest = text.slice(start, end);
    const authorityEnd = firstOf(rest, "/\\?#");
    const host = hostWithoutUserinfo(rest, false);
    out += text.slice(pos, start) + (host === MASK ? MASK : host + rest.slice(authorityEnd));
    pos = end;
  }
  return out + text.slice(pos);
}

/** The characters a shown spec may hold besides ASCII letters and digits (a package, an image, a URL without userinfo). */
const SPEC_CHARS = "@/._:+-~";

/**
 * The spec as params and evidence may show it: MASK when it holds `=` or any character other than ASCII letters, digits
 * and `@/._:+-~` (or the mask withoutUserinfo already wrote), since such a word may be a flag's value
 * (`splunk-token=…`, `--_authToken …`) rather than a package.
 */
export function shownSpec(spec: string): string {
  for (const c of spec) {
    const alnum = (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9");
    if (!alnum && !SPEC_CHARS.includes(c) && !MASK.includes(c)) return MASK;
  }
  return spec;
}
