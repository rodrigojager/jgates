// The framework-defaults checklist of the Cloudflare pack (CF6): which sections of FRAMEWORK-DEFAULTS.md apply to a
// scope, and the text a context receives. Host work, no model involved: a section applies when a subject's path matches
// a pattern of its `Files:` line and, when the section has an `Imports:` line, the subject's text holds one of those
// texts. The meaning of both lines is upstream's (framework-defaults.cjs, not shipped): a pattern without "/" matches
// the file name, a pattern with "/" matches the end of the path at a "/", and "*" matches any characters except "/";
// matching is case-sensitive.
//
// No regular expression runs on project text here (ADR-0033): a pattern is matched segment by segment with a wildcard
// matcher whose work is linear in the path and the pattern, and an import is a substring search. The scan is bounded as
// the routing-signal scan is (signals.ts, SIGNAL_LIMITS): each subject's text is read once and only when a pattern
// matched its path and a matching section has an Imports: line, at most `fileBytes` a subject, `reviewBytes` a review
// and `budgetMs` of time, at most `pathsPerBlock` paths a section. The pasted sections of one context are at most
// FRAMEWORK_SECTION_BYTES; a section that does not fit is named, never cut.
import { SIGNAL_LIMITS, SIGNAL_SCAN_BOUND } from "./signals.js";
import { FRAMEWORK_DEFAULTS_FILE, type FrameworkSection } from "./source.js";

/** The most section text one context receives (UTF-8 bytes). */
export const FRAMEWORK_SECTION_BYTES = 60 * 1024;

/** A section that applies to the scope, with up to `SIGNAL_LIMITS.pathsPerBlock` matching paths. */
export interface FrameworkMatch {
  id: string;
  paths: string[];
}

/** What the scan found, and the bound that stopped it (starts with SIGNAL_SCAN_BOUND; null when it read everything). */
export interface FrameworkScan {
  matches: FrameworkMatch[];
  bound: string | null;
}

/** Whether `text` matches `pattern`, where "*" matches any characters (the caller keeps "/" out of both). */
function wildcard(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] !== "*" && pattern[p] === text[t]) {
      p++;
      t++;
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p++;
      mark = t;
    } else if (star >= 0) {
      p = star + 1;
      t = ++mark;
    } else return false;
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}

/** Whether a workspace-relative path matches a `Files:` pattern: its last segments, one for each of the pattern's. */
export function matchesFilePattern(pattern: string, path: string): boolean {
  const want = pattern.split("/");
  const have = path.split("\\").join("/").split("/");
  if (want.length > have.length) return false;
  const tail = have.slice(have.length - want.length);
  return want.every((w, i) => wildcard(w, tail[i] ?? ""));
}

/** The first `fileBytes` of a text (UTF-8). */
function bounded(text: string, bytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= bytes) return text;
  const kept = Buffer.from(text, "utf8").subarray(0, bytes).toString("utf8");
  // A replacement character left where the bound cut a multi-byte character.
  return kept.endsWith("�") ? kept.slice(0, -1) : kept;
}

/** Matches the sections of the material against the subjects of the scope, reading through `read` (the host's view). */
export function frameworkScan(material: { readonly frameworks: readonly FrameworkSection[] }, scope: { readonly toExamine: readonly string[] }, read: (path: string) => string | null): FrameworkScan {
  const hits = new Map<string, Set<string>>();
  const deadline = Date.now() + SIGNAL_LIMITS.budgetMs;
  let total = 0;
  let bound: string | null = null;
  const note = (message: string): void => {
    bound ??= `${SIGNAL_SCAN_BOUND}: ${message}`;
  };
  const subjects = [...new Set(scope.toExamine)].sort();
  for (const [index, p] of subjects.entries()) {
    if (Date.now() > deadline) {
      note(`the framework scan took more than ${SIGNAL_LIMITS.budgetMs} ms; ${subjects.length - index} subject(s) were not scanned`);
      break;
    }
    const byPath = material.frameworks.filter((s) => s.files.some((f) => matchesFilePattern(f, p)));
    if (byPath.length === 0) continue;
    let text: string | null | undefined;
    for (const s of byPath) {
      if (s.imports.length > 0) {
        if (text === undefined) {
          if (total >= SIGNAL_LIMITS.reviewBytes) {
            note(`the framework scan read ${SIGNAL_LIMITS.reviewBytes} bytes, its bound for a review; the text of ${p} was not read`);
            text = null;
          } else {
            const raw = read(p);
            if (raw !== null && Buffer.byteLength(raw, "utf8") > SIGNAL_LIMITS.fileBytes) note(`${p} is larger than ${SIGNAL_LIMITS.fileBytes} bytes; only its first ${SIGNAL_LIMITS.fileBytes} bytes were scanned`);
            text = raw === null ? null : bounded(raw, Math.min(SIGNAL_LIMITS.fileBytes, SIGNAL_LIMITS.reviewBytes - total));
            total += text === null ? 0 : Buffer.byteLength(text, "utf8");
          }
        }
        if (text === null || !s.imports.some((t) => (text as string).includes(t))) continue;
      }
      const set = hits.get(s.id) ?? new Set<string>();
      set.add(p);
      hits.set(s.id, set);
    }
  }
  const matches = material.frameworks.filter((s) => hits.has(s.id)).map((s) => ({ id: s.id, paths: [...(hits.get(s.id) ?? [])].sort().slice(0, SIGNAL_LIMITS.pathsPerBlock) }));
  return { matches, bound };
}

/** The sections of FRAMEWORK-DEFAULTS.md whose configuration is a subject of the scope, in file order. */
export function matchFrameworks(material: { readonly frameworks: readonly FrameworkSection[] }, scope: { readonly toExamine: readonly string[] }, read: (path: string) => string | null): FrameworkMatch[] {
  return frameworkScan(material, scope, read).matches;
}

/** The text of the matched sections for one context, in file order, within FRAMEWORK_SECTION_BYTES. */
export function frameworkSections(material: { readonly frameworks: readonly FrameworkSection[] }, matches: readonly FrameworkMatch[]): { text: string; included: string[]; omitted: string[] } {
  const paths = new Map(matches.map((m) => [m.id, m.paths]));
  const parts: string[] = [];
  const included: string[] = [];
  const omitted: string[] = [];
  let bytes = 0;
  for (const s of material.frameworks) {
    const at = paths.get(s.id);
    if (!at) continue;
    const part = `--- ${FRAMEWORK_DEFAULTS_FILE}#${s.title} (configuration in scope: ${at.join(", ")}) ---\n${s.text}`;
    const size = Buffer.byteLength(part, "utf8") + 2;
    if (bytes + size > FRAMEWORK_SECTION_BYTES) {
      omitted.push(s.id);
      continue;
    }
    bytes += size;
    parts.push(part);
    included.push(s.id);
  }
  return { text: parts.join("\n\n"), included, omitted };
}

/**
 * The framework-defaults part of a brief: the matched sections with how to use them, or the sentence that no listed
 * framework's configuration is in scope. `wrap` puts the section text in the caller's trust markers.
 */
export function frameworkBrief(material: { readonly frameworks: readonly FrameworkSection[] }, scan: FrameworkScan, wrap: (text: string) => string = (t) => t): string {
  const lead = `Framework security defaults (${FRAMEWORK_DEFAULTS_FILE} of the Cloudflare security-audit pack, MIT, unchanged)`;
  const bound = scan.bound ? `\nThe framework scan stopped at a bound (${scan.bound}): a framework it did not reach may still apply.` : "";
  if (scan.matches.length === 0) return `${lead}: no listed framework or server has its configuration in scope, so no section is given.${bound}`;
  const { text, omitted } = frameworkSections(material, scan.matches);
  const left = omitted.length > 0 ? `\nSections left out because the ${FRAMEWORK_SECTION_BYTES}-byte bound was reached (read the configuration yourself): ${omitted.join(", ")}.` : "";
  return `${lead}: a default applies when the configuration does not set it, and it can change with the version (read it in the lockfile or the build file). Check each default against the configuration named; a section is a checklist, not a finding.${bound}${left}\n${wrap(text)}`;
}
