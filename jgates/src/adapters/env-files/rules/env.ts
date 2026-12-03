// The rules of env-files: secrets behind public build prefixes, real values in example env files, committed env files
// and an ignore file that does not cover them (ADR-0032). They are ported from safe-anything v1.2.0 (src/rules/secrets.rs,
// MIT): ENV_SECRET_LINE, ENV_PLACEHOLDER, PUBLIC_ENV_LINE, strip_env_comment, env_not_ignored and ignores_env. The source's
// large line patterns become small parser steps in code (an assignment, its value, its trailing comment), so the only
// regular expressions left are short and single-purpose; every one of them is declared in PATTERNS, where the ReDoS test
// analyses it (ADR-0033). The rules judge names and context, never the shape of a key, and never let a value out: a hit
// carries the variable's name, and its evidence shows the assignment with the value replaced by "•••".
import { wildmatch } from "../../../core/text-checks/glob.js";
import type { DeclaredPattern, RuleContext, RuleHit, TextFile, TextRule } from "../../../core/text-checks/index.js";
import { PUBLIC_PREFIXES_OPTION } from "../settings.js";

/** The Git wildcard matcher the ignore-file reading uses (core/text-checks/glob.ts). */
export { wildmatch };

// ---------------------------------------------------------------------------------------------------------------------
// Declared patterns. Each runs on one line at a time.
// ---------------------------------------------------------------------------------------------------------------------

/** `KEY=`, `export KEY =`: the assignment of an env line up to its value (the source's line start). */
const ASSIGNMENT = /^[ \t]*(?:export[ \t]+)?([A-Za-z0-9_]+)[ \t]*=[ \t]*/;
/** A word of a line: a variable name candidate for public-env-secret (word boundaries come from the maximal run). */
const WORD = /[A-Za-z0-9_]+/g;

export const PATTERNS: DeclaredPattern[] = [
  { id: "env-files.assignment", regex: ASSIGNMENT },
  { id: "env-files.word", regex: WORD },
];

// ---------------------------------------------------------------------------------------------------------------------
// Vocabulary of the source.
// ---------------------------------------------------------------------------------------------------------------------

/** The public build prefixes shipped by default (PLAN.md decisions); `publicPrefixes` adds more, as literal prefixes. */
export const DEFAULT_PUBLIC_PREFIXES: readonly string[] = ["NEXT_PUBLIC_", "VITE_", "EXPO_PUBLIC_", "REACT_APP_", "NUXT_PUBLIC_", "GATSBY_", "PUBLIC_"];

/** Parts of a public variable's name that say it holds a secret (the source's list and the plan's named tokens). */
const PUBLIC_SECRET_WORDS: readonly string[] = [
  "SECRET",
  "PRIVATE",
  "PASSWORD",
  "SERVICE_ROLE",
  "OPENAI",
  "ANTHROPIC",
  "API_TOKEN",
  "ACCESS_TOKEN",
  "AUTH_TOKEN",
  "ADMIN_TOKEN",
  "BEARER_TOKEN",
  "REFRESH_TOKEN",
  "SESSION_TOKEN",
];

/** Lower-case parts of a name that make it credential-like anywhere in the name (ENV_SECRET_LINE). */
const SECRET_NAME_PARTS: readonly string[] = ["secret", "token", "password", "passwd", "api_key", "apikey", "private_key", "privatekey", "access_key", "accesskey", "auth", "credential"];
/** Words that make a name credential-like only as a whole `_`-separated segment (`DB_PASS`, `MYSQL_PWD`, not `PASSPORT_ID`). */
const SECRET_NAME_SEGMENTS: readonly string[] = ["pass", "pwd"];
/** Endings of the names whose values count from 8 characters instead of 16 (PLAN-rules.md). */
const STRONG_NAME_ENDINGS: readonly string[] = ["PASSWORD", "SECRET", "TOKEN", "API_KEY"];
/** The characters of a value the source reads as a secret (no space, quote, colon or comma). */
const VALUE_CHARS = new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/_.=!@#$%^&*-");
/** Words of a value's first word that mark it as a placeholder (ENV_PLACEHOLDER), compared in lower case. */
const PLACEHOLDER_WORDS: readonly string[] = ["your", "example", "change", "replace", "placeholder", "dummy", "xxxx", "...", "<"];
const TEST_KEY_PREFIXES: readonly string[] = ["sk_test_", "pk_test_"];
const PATH_NAME_ENDINGS: readonly string[] = ["_file", "_path", "_dir"];
const PATH_VALUE_STARTS: readonly string[] = ["/", "./", "../", "~/"];
const LONG_VALUE = 16;
const SHORT_VALUE = 8;
/** Hosts whose URL credentials are local or documentation examples (the source's url-credentials exceptions). */
const EXAMPLE_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "example.com", "example.org"]);

// ---------------------------------------------------------------------------------------------------------------------
// Parsing an env line.
// ---------------------------------------------------------------------------------------------------------------------

interface Assignment {
  name: string;
  /** Offset of the value's first character (after `=` and the blanks that follow it). */
  valueStart: number;
  /** The line from the value on. */
  rest: string;
}

function assignmentOf(line: string): Assignment | null {
  const m = ASSIGNMENT.exec(line);
  if (!m) return null;
  return { name: m[1] as string, valueStart: m[0].length, rest: line.slice(m[0].length) };
}

const isBlank = (c: string): boolean => c === " " || c === "\t";

/** The text after a value is blanks, optionally followed by a `#` comment (the source's trailing part). */
function tailIsComment(after: string, needsBlankBeforeHash: boolean): boolean {
  let i = 0;
  while (i < after.length && isBlank(after.charAt(i))) i++;
  if (i === after.length) return true;
  return after.charAt(i) === "#" && (!needsBlankBeforeHash || i > 0);
}

interface EnvValue {
  value: string;
  /** The quote around the value, or "" for an unquoted one. */
  quote: string;
}

/**
 * The value of an assignment as ENV_SECRET_LINE reads it: a quoted value up to its closing quote followed by blanks and
 * an optional comment, or an unquoted word followed by blanks and an optional ` # comment` (a `#` inside the word is part
 * of the value, as in strip_env_comment). null when the line has no such value.
 */
function valueOf(rest: string): EnvValue | null {
  const first = rest.charAt(0);
  if (first === "") return null;
  if (first === '"' || first === "'") {
    const close = rest.indexOf(first, 1);
    if (close < 0) return null;
    if (!tailIsComment(rest.slice(close + 1), false)) return null;
    return { value: rest.slice(1, close), quote: first };
  }
  if (first === "#") return null;
  let end = 0;
  while (end < rest.length && !isBlank(rest.charAt(end))) end++;
  if (!tailIsComment(rest.slice(end), true)) return null;
  return { value: rest.slice(0, end), quote: "" };
}

/** Whether the name reads as a credential (ENV_SECRET_LINE's name part). */
export function secretLikeName(name: string): boolean {
  const lower = name.toLowerCase();
  if (SECRET_NAME_PARTS.some((part) => lower.includes(part))) return true;
  return lower.split("_").some((segment) => SECRET_NAME_SEGMENTS.includes(segment));
}

const strongName = (name: string): boolean => {
  const upper = name.toUpperCase();
  return STRONG_NAME_ENDINGS.some((end) => upper === end || upper.endsWith(`_${end}`));
};

const allOf = (text: string, test: (c: string) => boolean): boolean => {
  for (const c of text) if (!test(c)) return false;
  return true;
};
const isDigit = (c: string): boolean => c >= "0" && c <= "9";
const isLower = (c: string): boolean => c >= "a" && c <= "z";
const isUpperOrDigitOrUnderscore = (c: string): boolean => (c >= "A" && c <= "Z") || isDigit(c) || c === "_";

/** `a-b-c`, `my_db_password...`: the start of a value made of three lower-case words (ENV_PLACEHOLDER). */
function startsWithThreeWords(value: string): boolean {
  let i = 0;
  for (let word = 0; word < 3; word++) {
    const start = i;
    while (i < value.length && isLower(value.charAt(i))) i++;
    if (i === start) return false;
    if (word < 2) {
      const sep = value.charAt(i);
      if (sep !== "-" && sep !== "_") return false;
      i++;
    }
  }
  return true;
}

/** Whether the assignment is one the source never reports: a public variable, a path, or a placeholder value. */
function isPlaceholder(a: Assignment, value: EnvValue | null, prefixes: readonly string[]): boolean {
  if (prefixes.some((prefix) => a.name.startsWith(prefix))) return true;
  const unquoted = a.rest.charAt(0) === '"' || a.rest.charAt(0) === "'" ? a.rest.slice(1) : a.rest;
  const lowerName = a.name.toLowerCase();
  if ((lowerName === "pwd" || PATH_NAME_ENDINGS.some((end) => lowerName.endsWith(end))) && PATH_VALUE_STARTS.some((s) => unquoted.startsWith(s))) return true;
  let firstWordEnd = 0;
  while (firstWordEnd < unquoted.length && !isBlank(unquoted.charAt(firstWordEnd)) && unquoted.charAt(firstWordEnd) !== '"' && unquoted.charAt(firstWordEnd) !== "'") firstWordEnd++;
  const firstWord = unquoted.slice(0, firstWordEnd).toLowerCase();
  if (PLACEHOLDER_WORDS.some((word) => firstWord.includes(word))) return true;
  const lowerValue = unquoted.toLowerCase();
  if (TEST_KEY_PREFIXES.some((prefix) => lowerValue.startsWith(prefix))) return true;
  if (startsWithThreeWords(unquoted)) return true;
  if (unquoted.startsWith("$")) return true;
  return value !== null && value.value !== "" && allOf(value.value, (c) => c === "*");
}

/** A URL value with a real password in it: `postgres://app:Rk2…@db.internal/app`. URLs without a password are skipped. */
function urlWithPassword(value: string): boolean {
  if (!value.includes("://")) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (EXAMPLE_HOSTS.has(url.hostname.toLowerCase())) return false;
  let password = url.password;
  try {
    password = decodeURIComponent(password);
  } catch {
    // keep the raw form
  }
  const lower = password.toLowerCase();
  if (password.length < 4 || lower === "password" || lower === "pass") return false;
  if (password.startsWith("<") || password.startsWith("$") || allOf(password, (c) => c === "*")) return false;
  return true;
}

/** Whether a value is long and varied enough to be a real secret for this name. */
function realValue(name: string, value: string): boolean {
  if (value.includes("://")) return urlWithPassword(value);
  if (!allOf(value, (c) => VALUE_CHARS.has(c))) return false;
  if (value.length >= LONG_VALUE) return true;
  if (value.length < SHORT_VALUE || !strongName(name)) return false;
  return !allOf(value, isDigit) && !allOf(value, isLower);
}

/** The prefixes of this run: the defaults and the instance's `publicPrefixes`, without repeats. */
export function publicPrefixes(ctx: Pick<RuleContext, "options">): string[] {
  const extra = ctx.options[PUBLIC_PREFIXES_OPTION];
  const values = Array.isArray(extra) ? extra.filter((v): v is string => typeof v === "string" && v !== "") : [];
  return [...new Set([...DEFAULT_PUBLIC_PREFIXES, ...values])];
}

interface SecretLine {
  line: number;
  name: string;
  /** The assignment with its value replaced by "•••" and its comment dropped. */
  evidence: string;
}

/** The lines of an env file that assign a real value to a credential-like name. */
export function secretLines(lines: readonly string[], prefixes: readonly string[]): SecretLine[] {
  const out: SecretLine[] = [];
  lines.forEach((line, index) => {
    const a = assignmentOf(line);
    if (!a || !secretLikeName(a.name)) return;
    const value = valueOf(a.rest);
    if (!value || !realValue(a.name, value.value)) return;
    if (isPlaceholder(a, value, prefixes)) return;
    const evidence = `${line.slice(0, a.valueStart).trimStart()}${value.quote}•••${value.quote}`;
    out.push({ line: index + 1, name: a.name, evidence });
  });
  return out;
}

/** One hit per occurrence, with a basis that survives the line moving: the name and its position among its repeats. */
function hitsByName(found: ReadonlyArray<{ line: number; column?: number; name: string; evidence: string }>): RuleHit[] {
  const seen = new Map<string, number>();
  return found.map((f) => {
    const nth = (seen.get(f.name) ?? 0) + 1;
    seen.set(f.name, nth);
    return { line: f.line, ...(f.column !== undefined ? { column: f.column } : {}), params: { name: f.name }, basis: `${f.name}#${nth}`, evidence: f.evidence };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The root ignore file, read the way Git reads it (the source's ignores_env, on any path).
// ---------------------------------------------------------------------------------------------------------------------

interface IgnorePattern {
  body: string;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
}

/** The longest ignore pattern read; a longer line is skipped, as Git skips a pattern it cannot use. */
const IGNORE_PATTERN_CHARS = 4096;

function ignorePatterns(text: string): IgnorePattern[] {
  const out: IgnorePattern[] = [];
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (const raw of body.split("\n")) {
    let line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "" || line.startsWith("#") || line.length > IGNORE_PATTERN_CHARS) continue;
    // Trailing spaces are dropped unless escaped with a backslash.
    let end = line.length;
    while (end > 0 && line.charAt(end - 1) === " " && line.charAt(end - 2) !== "\\") end--;
    line = line.slice(0, end);
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    } else if (line.startsWith("\\!") || line.startsWith("\\#")) line = line.slice(1);
    let dirOnly = false;
    if (line.endsWith("/") && !line.endsWith("\\/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (line === "") continue;
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    out.push({ body: line, negated, dirOnly, anchored });
  }
  return out;
}

/** The last pattern that decides a path (a folder when `dir`), or null when none matches it. */
function decision(patterns: readonly IgnorePattern[], rel: string, dir: boolean): boolean | null {
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  let ignored: boolean | null = null;
  for (const p of patterns) {
    if (p.dirOnly && !dir) continue;
    if (wildmatch(p.body, p.anchored ? rel : base)) ignored = !p.negated;
  }
  return ignored;
}

/** Whether the root ignore file's text ignores a workspace-relative file: an ignored folder ignores all it holds. */
export function ignoreCovers(text: string, rel: string): boolean {
  const patterns = ignorePatterns(text);
  const segments = rel.split("/");
  for (let i = 1; i < segments.length; i++) if (decision(patterns, segments.slice(0, i).join("/"), true) === true) return true;
  return decision(patterns, rel, false) === true;
}

const ROOT_IGNORE = ".gitignore";

/** Whether the root ignore file (read within the limits) covers the path; no ignore file covers nothing. */
function rootIgnoreCovers(ctx: RuleContext, rel: string): boolean {
  const text = ctx.readText(ROOT_IGNORE);
  return text !== null && ignoreCovers(text, rel);
}

/** A real env file is part of the project's files: tracked, or not ignored (Git, or the root ignore file off a work tree). */
function inProject(path: string, ctx: RuleContext): boolean {
  if (ctx.git.repository) {
    if (ctx.git.isTracked(path) === true) return true;
    const ignored = ctx.git.isIgnored(path);
    if (ignored !== null) return !ignored;
  }
  return !rootIgnoreCovers(ctx, path);
}

// ---------------------------------------------------------------------------------------------------------------------
// The rules.
// ---------------------------------------------------------------------------------------------------------------------

function publicEnvSecret(file: TextFile, ctx: RuleContext): RuleHit[] {
  const prefixes = publicPrefixes(ctx);
  const found: Array<{ line: number; column: number; name: string; evidence: string }> = [];
  file.lines.forEach((line, index) => {
    const names = new Set<string>();
    WORD.lastIndex = 0;
    for (let m = WORD.exec(line); m !== null; m = WORD.exec(line)) {
      const word = m[0];
      if (names.has(word)) continue;
      const prefix = prefixes.find((p) => word.startsWith(p) && word.length > p.length);
      if (!prefix) continue;
      const rest = word.slice(prefix.length);
      if (!allOf(rest, isUpperOrDigitOrUnderscore) || !PUBLIC_SECRET_WORDS.some((w) => rest.includes(w))) continue;
      names.add(word);
      found.push({ line: index + 1, column: m.index + 1, name: word, evidence: word });
    }
  });
  return hitsByName(found);
}

function envExampleValue(file: TextFile, ctx: RuleContext): RuleHit[] {
  return hitsByName(secretLines(file.lines, publicPrefixes(ctx)));
}

function envFile(file: TextFile, ctx: RuleContext): RuleHit[] {
  const found = secretLines(file.lines, publicPrefixes(ctx));
  if (found.length === 0 || !inProject(file.path, ctx)) return [];
  return hitsByName(found);
}

/**
 * The root ignore file must cover `.env` when the project has a real env file (env_not_ignored). The finding sits on the
 * ignore file's first line, or, without an ignore file, on the first env file (by path) with no evidence from it.
 */
function notIgnored(file: TextFile, ctx: RuleContext): RuleHit[] {
  const envs = ctx.paths.filter((p) => p.kind === "env").map((p) => p.path).sort();
  if (envs.length === 0) return [];
  const hit: RuleHit = { line: 1, params: { file: ROOT_IGNORE }, basis: ".env" };
  if (file.kind === "root-ignore") return ignoreCovers(file.text, ".env") ? [] : [hit];
  const hasIgnoreFile = ctx.paths.some((p) => p.kind === "root-ignore");
  return !hasIgnoreFile && file.path === envs[0] ? [hit] : [];
}

export const RULES: TextRule[] = [
  {
    id: "public-env-secret",
    label: "A secret behind a public build prefix",
    severity: "high",
    appliesTo: ["env", "env-template", "code"],
    evaluate: publicEnvSecret,
  },
  {
    id: "env-example-value",
    label: "An example env file holds a real secret value",
    severity: "high",
    appliesTo: ["env-template"],
    evaluate: envExampleValue,
  },
  {
    id: "env-file",
    label: "An env file with a secret value is part of the project",
    severity: "high",
    appliesTo: ["env"],
    evaluate: envFile,
  },
  {
    id: "not-ignored",
    label: "The ignore file does not cover env files",
    severity: "medium",
    appliesTo: ["root-ignore", "env"],
    evaluate: notIgnored,
  },
];

/** The ids and English labels of RULES, in the same order (read by the manifest). */
export const RULE_IDS: Array<{ id: string; label: string }> = RULES.map(({ id, label }) => ({ id, label }));
