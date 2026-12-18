// The routing signals of the vendored attack-class files matched against the resolved scope (CF2): host work that marks
// the companions and blocks whose `Signals:` terms occur in a subject's text, or whose `Path signals:` terms occur in a
// subject's path, with the paths that matched. The match is a hint for coverage planning, never a decision: the planner
// may select an unmarked block or leave a marked one out, each with a reason.
//
// A vendored term is upstream text run on project text, so ADR-0033 applies to it as it does to a native check. The
// pinned analyser of the ReDoS test is a development dependency and cannot run here, so `safePattern` proves a term safe
// with a conservative structural proof instead, and a term it cannot prove is never used: its block is offered
// unmarked, and the term is listed in `skipped` with the reason. The proof accepts only a small regular-expression
// language (ASCII literals, classes and escapes, non-capturing or capturing groups, alternation, anchors and word
// boundaries) and, inside it:
// - no backreference, lookaround, Unicode or hexadecimal escape, lazy quantifier or non-ASCII character;
// - a group is repeated at most by `?`, and a group so repeated holds no unbounded repetition (no nested quantifier);
// - at most eight quantifiers, bounded counts at most 20;
// - an unbounded repetition (`*`, `+`, `{n,}`) applies to one character atom, and what must follow it in its branch
//   starts with a character the atom cannot match; one that ends its branch is the only unbounded repetition of the term.
// Together they leave every match attempt linear in what it reads. The scan then bounds what is read: each subject
// once, up to `SIGNAL_LIMITS.fileBytes`, at most `SIGNAL_LIMITS.reviewBytes` a review and `SIGNAL_LIMITS.budgetMs` of
// time; a term with an unbounded repetition is matched one line at a time, each line cut to `SIGNAL_LIMITS.lineChars`.
// When a bound stops the scan, `bound` says so with the code SIGNAL_SCAN_BOUND.
import { TEXT_CHECK_LIMITS, type DeclaredPattern } from "../../text-checks/index.js";
import type { VendoredMaterial } from "./source.js";

export const SIGNAL_SCAN_BOUND = "SIGNAL_SCAN_BOUND";

/** The bounds of the scan: constants, never options. */
export const SIGNAL_LIMITS: { readonly fileBytes: number; readonly reviewBytes: number; readonly pathsPerBlock: number; readonly termChars: number; readonly lineChars: number; readonly budgetMs: number } = Object.freeze({
  fileBytes: 256 * 1024,
  reviewBytes: 20 * 1024 * 1024,
  pathsPerBlock: 20,
  termChars: 200,
  lineChars: 4096,
  budgetMs: TEXT_CHECK_LIMITS.budgetMs,
});

const MAX_QUANTIFIERS = 8;
const MAX_COUNT = 20;

/** What the scan found: the companion files and blocks it marks, the terms it did not use, and the bound that stopped it. */
export interface SignalMatch {
  /** A companion file whose own (title) signals matched, with up to `pathsPerBlock` matching paths. */
  files: { file: string; paths: string[] }[];
  /** A block whose own signals matched, with up to `pathsPerBlock` matching paths. */
  blocks: { ref: string; paths: string[] }[];
  /** A term that was not used: `ref` is the block reference, or the companion file for a term under its title. */
  skipped: { ref: string; pattern: string; reason: string }[];
  /** Why the scan stopped before reading everything (starts with SIGNAL_SCAN_BOUND); null when it read every subject. */
  bound: string | null;
}

// ---- the proof --------------------------------------------------------------------------------------------------

type Node = { kind: "atom"; src: string; zero: boolean } | { kind: "group"; branches: Element[][] };
interface Element {
  node: Node;
  min: number;
  max: number;
}

class Refused extends Error {}

const META = new Set([..."\\^$.|?*+()[]{}"]);
/** Escapes of one character class (no Unicode, hexadecimal, control or backreference escapes). */
const CLASS_ESCAPES = new Set([..."dDwWsS"]);
const ZERO_ESCAPES = new Set([..."bB"]);
const CONTROL_ESCAPES = new Set([..."nrtfv"]);
const PUNCTUATION = new Set([..."\\/^$.|?*+()[]{}-:,;'\"!@#%&=<>~`_ "]);

/** Parses a term of the accepted language; throws Refused with the reason for anything outside it. */
function parse(src: string): Element[][] {
  let i = 0;
  const escape = (inClass: boolean): string => {
    const c = src[i + 1];
    if (c === undefined) throw new Refused("it ends with a lone backslash");
    i += 2;
    if (CLASS_ESCAPES.has(c) || CONTROL_ESCAPES.has(c) || PUNCTUATION.has(c)) return `\\${c}`;
    if (!inClass && ZERO_ESCAPES.has(c)) return `\\${c}`;
    throw new Refused(`the escape \\${c} is outside what the proof accepts`);
  };
  const charClass = (): string => {
    const start = i;
    i++;
    if (src[i] === "^") i++;
    if (src[i] === "]") throw new Refused("a character class starts with ]");
    while (i < src.length && src[i] !== "]") {
      if (src[i] === "[") throw new Refused("a character class holds [");
      if (src[i] === "\\") escape(true);
      else i++;
    }
    if (src[i] !== "]") throw new Refused("a character class is not closed");
    i++;
    return src.slice(start, i);
  };
  const quantifier = (): { min: number; max: number } | null => {
    const c = src[i];
    let q: { min: number; max: number } | null = null;
    if (c === "?") q = { min: 0, max: 1 };
    else if (c === "*") q = { min: 0, max: Infinity };
    else if (c === "+") q = { min: 1, max: Infinity };
    else if (c === "{") {
      const m = /^\{(\d{1,3})(,(\d{0,3}))?\}/.exec(src.slice(i));
      if (!m) throw new Refused("a { is not a bounded count");
      const min = Number(m[1]);
      const max = m[2] === undefined ? min : m[3] === "" ? Infinity : Number(m[3]);
      if (min > MAX_COUNT || (max !== Infinity && (max > MAX_COUNT || max < min))) throw new Refused(`a count exceeds ${MAX_COUNT}`);
      i += m[0].length;
      if (src[i] === "?") throw new Refused("a lazy quantifier");
      return { min, max };
    }
    if (!q) return null;
    i++;
    if (src[i] === "?") throw new Refused("a lazy quantifier");
    return q;
  };
  const alternation = (depth: number): Element[][] => {
    const branches: Element[][] = [[]];
    while (i < src.length) {
      const c = src[i] as string;
      if (c === ")") {
        if (depth === 0) throw new Refused("a ) closes no group");
        break;
      }
      if (c === "|") {
        i++;
        branches.push([]);
        continue;
      }
      let node: Node;
      if (c === "(") {
        i++;
        if (src[i] === "?") {
          if (src[i + 1] !== ":") throw new Refused("a lookaround or named group");
          i += 2;
        }
        const inner = alternation(depth + 1);
        if (src[i] !== ")") throw new Refused("a group is not closed");
        i++;
        node = { kind: "group", branches: inner };
      } else if (c === "[") node = { kind: "atom", src: charClass(), zero: false };
      else if (c === "\\") {
        const e = escape(false);
        node = { kind: "atom", src: e, zero: e === "\\b" || e === "\\B" };
      } else if (c === "^" || c === "$") {
        i++;
        node = { kind: "atom", src: c, zero: true };
      } else if (c === "*" || c === "+" || c === "?" || c === "{" || c === "}" || c === "]") throw new Refused(`${c} has nothing to repeat or is unescaped`);
      else {
        if (c.charCodeAt(0) > 0x7e || c.charCodeAt(0) < 0x20) throw new Refused("a character outside printable ASCII");
        i++;
        node = { kind: "atom", src: c === "." ? "." : c, zero: false };
      }
      const q = quantifier();
      if (q && node.kind === "atom" && node.zero) throw new Refused("an anchor is repeated");
      (branches[branches.length - 1] as Element[]).push({ node, min: q?.min ?? 1, max: q?.max ?? 1 });
    }
    return branches;
  };
  const out = alternation(0);
  if (i !== src.length) throw new Refused("a ) closes no group");
  return out;
}

// The characters an accepted atom can match, probed: every ASCII code point and one code point of each kind of
// non-ASCII character a class or escape of the accepted language treats differently (a space, a letter with case
// folding, a line separator, a byte-order mark, an ideograph, the last code point of the plane). An accepted atom names
// no non-ASCII character itself, so two atoms that share no probe share no character.
const PROBES: readonly number[] = [...Array.from({ length: 128 }, (_, k) => k), 0xa0, 0xe9, 0x130, 0x17f, 0x212a, 0x2028, 0x2029, 0xfeff, 0x4e00, 0xffff];

function charsOf(atom: string): Set<number> {
  const re = new RegExp(`^(?:${atom})$`, "i");
  return new Set(PROBES.filter((p) => re.test(String.fromCharCode(p))));
}

interface First {
  set: Set<number>;
  nullable: boolean;
}

function firstOfElement(e: Element): First {
  if (e.node.kind === "atom") return e.node.zero ? { set: new Set(), nullable: true } : { set: charsOf(e.node.src), nullable: e.min === 0 };
  const set = new Set<number>();
  let nullable = e.min === 0;
  for (const b of e.node.branches) {
    const f = firstOfSequence(b, 0);
    for (const x of f.set) set.add(x);
    if (f.nullable) nullable = true;
  }
  return { set, nullable };
}

function firstOfSequence(seq: readonly Element[], from: number): First {
  const set = new Set<number>();
  for (let j = from; j < seq.length; j++) {
    const f = firstOfElement(seq[j] as Element);
    for (const x of f.set) set.add(x);
    if (!f.nullable) return { set, nullable: false };
  }
  return { set, nullable: true };
}

const unbounded = (e: Element): boolean => e.max === Infinity;

function hasUnbounded(branches: readonly Element[][]): boolean {
  return branches.some((b) => b.some((e) => unbounded(e) || (e.node.kind === "group" && hasUnbounded(e.node.branches))));
}

/** Checks the rules of the proof over the parsed term; throws Refused with the first rule it breaks. */
function prove(branches: readonly Element[][]): { unboundedCount: number } {
  let quantifiers = 0;
  let unboundedCount = 0;
  let open = 0;
  const walk = (bs: readonly Element[][]): void => {
    for (const b of bs) {
      b.forEach((e, k) => {
        if (e.min !== 1 || e.max !== 1) quantifiers++;
        if (e.node.kind === "group") {
          if (e.min !== 1 || e.max !== 1) {
            if (!(e.min === 0 && e.max === 1)) throw new Refused("a group is repeated by more than ?");
            if (hasUnbounded(e.node.branches)) throw new Refused("an optional group holds an unbounded repetition (nested quantifier)");
          }
          walk(e.node.branches);
          return;
        }
        if (!unbounded(e)) return;
        unboundedCount++;
        const follow = firstOfSequence(b, k + 1);
        if (follow.nullable) {
          open++;
          return;
        }
        const own = charsOf(e.node.src);
        for (const x of follow.set) if (own.has(x)) throw new Refused("an unbounded repetition is followed by a character it can also match");
      });
    }
  };
  walk(branches);
  if (quantifiers > MAX_QUANTIFIERS) throw new Refused(`more than ${MAX_QUANTIFIERS} quantifiers`);
  if (open > 0 && unboundedCount > 1) throw new Refused("an unbounded repetition ends its branch while another one exists");
  return { unboundedCount };
}

/** The proof of one term: the compiled pattern and whether it has an unbounded repetition, or why it is refused. */
function proofOf(term: string): { regex: RegExp; unbounded: boolean } | { reason: string } {
  if (term === "") return { reason: "the term is empty" };
  if (term.length > SIGNAL_LIMITS.termChars) return { reason: `the term is longer than ${SIGNAL_LIMITS.termChars} characters` };
  let regex: RegExp;
  try {
    regex = new RegExp(term, "im");
  } catch {
    return { reason: "the term is not a valid regular expression" };
  }
  try {
    const { unboundedCount } = prove(parse(term));
    return { regex, unbounded: unboundedCount > 0 };
  } catch (error) {
    if (error instanceof Refused) return { reason: `the term cannot be proved safe: ${error.message}` };
    throw error;
  }
}

/** The term compiled case-insensitive, when the structural proof accepts it; null otherwise. */
export function safePattern(term: string): RegExp | null {
  const p = proofOf(term);
  return "regex" in p ? p.regex : null;
}

// ---- the compiled routing of one load -----------------------------------------------------------------------------

interface Term {
  /** A plain ASCII term without regular-expression syntax, lowercased: matched with a substring search. */
  literal: string | null;
  regex: RegExp;
  /** The term has an unbounded repetition: it is matched one line at a time. */
  byLine: boolean;
}

interface Owner {
  ref: string;
  kind: "file" | "block";
  signals: Term[];
  pathSignals: Term[];
}

interface Compiled {
  owners: Owner[];
  skipped: SignalMatch["skipped"];
}

const compiledByMaterial = new WeakMap<VendoredMaterial, Compiled>();

const isLiteral = (term: string): boolean => [...term].every((c) => !META.has(c) && c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) <= 0x7e);

/** Compiles the routing terms of a load once (case-insensitive, only the terms the proof accepts). */
function compiled(material: VendoredMaterial): Compiled {
  const known = compiledByMaterial.get(material);
  if (known) return known;
  const cache = new Map<string, Term | { reason: string }>();
  const skipped: SignalMatch["skipped"] = [];
  const termsOf = (ref: string, list: readonly string[]): Term[] => {
    const out: Term[] = [];
    for (const source of list) {
      let t = cache.get(source);
      if (!t) {
        const p = proofOf(source);
        t = "reason" in p ? { reason: p.reason } : { literal: isLiteral(source) ? source.toLowerCase() : null, regex: p.regex, byLine: p.unbounded };
        cache.set(source, t);
      }
      if ("reason" in t) skipped.push({ ref, pattern: source, reason: t.reason });
      else out.push(t);
    }
    return out;
  };
  const owners: Owner[] = [];
  for (const c of material.companions) owners.push({ ref: c.file, kind: "file", signals: termsOf(c.file, c.signals), pathSignals: termsOf(c.file, c.pathSignals) });
  for (const b of material.blocks.values()) {
    if (b.signals.length === 0 && b.pathSignals.length === 0) continue;
    owners.push({ ref: b.ref, kind: "block", signals: termsOf(b.ref, b.signals), pathSignals: termsOf(b.ref, b.pathSignals) });
  }
  const out = { owners, skipped };
  compiledByMaterial.set(material, out);
  return out;
}

// ---- the scan -----------------------------------------------------------------------------------------------------

const LINES = /\r\n|\n|\r/;
/** A replacement character left where the byte bound cut a multi-byte character. */
const CUT_CHARACTER = /\uFFFD$/;

/** The regular expressions of the scan itself, declared as ADR-0033 asks (the vendored terms go through the proof). */
export const PATTERNS: DeclaredPattern[] = [
  { id: "cloudflare.signals.line-break", regex: LINES },
  { id: "cloudflare.signals.cut-character", regex: CUT_CHARACTER },
];

/** The first `fileBytes` of a text (UTF-8), and whether it was cut. */
function bounded(text: string): { text: string; cut: boolean; bytes: number } {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= SIGNAL_LIMITS.fileBytes) return { text, cut: false, bytes };
  const kept = Buffer.from(text, "utf8").subarray(0, SIGNAL_LIMITS.fileBytes).toString("utf8").replace(CUT_CHARACTER, "");
  return { text: kept, cut: true, bytes: SIGNAL_LIMITS.fileBytes };
}

function matchesText(t: Term, lower: string, lines: () => string[]): boolean {
  if (t.literal !== null) return lower.includes(t.literal);
  if (!t.byLine) return t.regex.test(lower);
  return lines().some((l) => t.regex.test(l));
}

const matchesPath = (t: Term, p: string): boolean => (t.literal !== null ? p.toLowerCase().includes(t.literal) : t.regex.test(p));

/**
 * Matches the routing terms of the material against the subjects of the scope: `Path signals:` against each subject's
 * workspace-relative path, `Signals:` against its text, read once through `read` (the host's bounded workspace view).
 */
export function matchSignals(material: VendoredMaterial, scope: { readonly toExamine: readonly string[] }, read: (path: string) => string | null): SignalMatch {
  const { owners, skipped } = compiled(material);
  const hits = new Map<string, Set<string>>();
  const hit = (ref: string, p: string): void => {
    const set = hits.get(ref) ?? new Set<string>();
    set.add(p);
    hits.set(ref, set);
  };
  const deadline = Date.now() + SIGNAL_LIMITS.budgetMs;
  let total = 0;
  let bound: string | null = null;
  const note = (message: string): void => {
    bound ??= `${SIGNAL_SCAN_BOUND}: ${message}`;
  };
  const subjects = [...new Set(scope.toExamine)].sort();
  for (const [index, p] of subjects.entries()) {
    if (Date.now() > deadline) {
      note(`the scan took more than ${SIGNAL_LIMITS.budgetMs} ms; ${subjects.length - index} subject(s) were not scanned`);
      break;
    }
    for (const o of owners) if (o.pathSignals.some((t) => matchesPath(t, p))) hit(o.ref, p);
    if (total >= SIGNAL_LIMITS.reviewBytes) {
      note(`the scan read ${SIGNAL_LIMITS.reviewBytes} bytes, its bound for a review; the text of ${subjects.length - index} subject(s) was not scanned`);
      continue;
    }
    const raw = read(p);
    if (raw === null) continue;
    const room = SIGNAL_LIMITS.reviewBytes - total;
    const b = bounded(raw);
    let text = b.text;
    if (b.cut) note(`${p} is larger than ${SIGNAL_LIMITS.fileBytes} bytes; only its first ${SIGNAL_LIMITS.fileBytes} bytes were scanned`);
    if (b.bytes > room) {
      text = Buffer.from(text, "utf8").subarray(0, room).toString("utf8").replace(CUT_CHARACTER, "");
      note(`the scan read ${SIGNAL_LIMITS.reviewBytes} bytes, its bound for a review, inside ${p}`);
    }
    total += Math.min(b.bytes, room);
    const lower = text.toLowerCase();
    let split: string[] | null = null;
    const lines = (): string[] => (split ??= text.split(LINES).map((l) => l.slice(0, SIGNAL_LIMITS.lineChars)));
    // A term shared by several owners (a companion and its blocks) is matched once per subject.
    const seen = new Map<Term, boolean>();
    const matches = (t: Term): boolean => {
      let r = seen.get(t);
      if (r === undefined) seen.set(t, (r = matchesText(t, lower, lines)));
      return r;
    };
    for (const o of owners) {
      if (hits.get(o.ref)?.has(p)) continue;
      if (o.signals.some(matches)) hit(o.ref, p);
    }
  }
  const paths = (ref: string): string[] => [...(hits.get(ref) ?? [])].sort().slice(0, SIGNAL_LIMITS.pathsPerBlock);
  return {
    files: owners.filter((o) => o.kind === "file" && hits.has(o.ref)).map((o) => ({ file: o.ref, paths: paths(o.ref) })),
    blocks: owners.filter((o) => o.kind === "block" && hits.has(o.ref)).map((o) => ({ ref: o.ref, paths: paths(o.ref) })),
    skipped: [...skipped],
    bound,
  };
}

/** The signal match a run's applicability check kept in the module inputs (null when there is none or it is malformed). */
export function signalsOf(inputs: Readonly<Record<string, unknown>> | undefined): SignalMatch | null {
  const s = inputs?.signals as SignalMatch | undefined;
  return s && Array.isArray(s.files) && Array.isArray(s.blocks) && Array.isArray(s.skipped) ? s : null;
}
