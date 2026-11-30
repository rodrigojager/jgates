// Shared JUnit XML reader (pytest xunit2, Playwright, and any tool a user registers). Fail-closed: a document that is
// not a JUnit report is "not ok", never an empty list of tests.
import fs from "node:fs";
import path from "node:path";
import { translator, type Locale } from "../../i18n/index.js";
import { attributes, tags, textBetween } from "./xml.js";

export interface JunitCase {
  /** Dotted module path plus class, as the runner writes it. */
  classname: string;
  name: string;
  outcome: "passed" | "failed" | "error" | "skipped";
  /** First line of the failure message, bounded. */
  message: string;
  /** Failure text (body of the failure or error element), bounded; empty for passing cases. */
  text: string;
  /** Source file when the report says one (`file` attribute of the test case). */
  file?: string;
  line?: number;
  durationSeconds?: number;
}

export interface JunitReport {
  ok: boolean;
  problem?: string;
  total: number;
  failed: number;
  errors: number;
  skipped: number;
  cases: JunitCase[];
  declared: JunitCounts | null;
  unlisted: JunitCounts;
}

const COUNT_KEYS = ["tests", "failures", "errors", "skipped"] as const;
type JunitCounts = Record<(typeof COUNT_KEYS)[number], number>;
const zeroCounts = (): JunitCounts => ({ tests: 0, failures: 0, errors: 0, skipped: 0 });

interface Suite {
  attrs: Record<string, string>;
  firstCase: number;
  hasChildSuite: boolean;
}

const MAX_MESSAGE = 240;
const MAX_TEXT = 2000;

const firstLine = (text: string): string => {
  const line = (text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "").trim();
  return line.length > MAX_MESSAGE ? `${line.slice(0, MAX_MESSAGE - 1)}…` : line;
};
const positive = (v: string | undefined): number | undefined => {
  const n = v === undefined ? Number.NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};
const RANK = { passed: 0, skipped: 1, failed: 2, error: 3 } as const;

/** The listed case totals and the declared counts are tracked separately. */
export function readJunit(xml: string, locale: Locale = "en"): JunitReport {
  const t = translator("generic-command", locale);
  const invalid = (problem: string): JunitReport => ({
    ok: false, problem, total: 0, failed: 0, errors: 0, skipped: 0, cases: [], declared: null, unlisted: zeroCounts(),
  });
  const unfinished = (element: string) => invalid(t("generic_junit_unfinished", { element }));
  const cases: JunitCase[] = [];
  let declared: JunitCounts | null = null;
  const unlisted = zeroCounts();
  let current: JunitCase | null = null;
  let open: { name: string; from: number; outcome: JunitCase["outcome"] } | null = null;
  const elements: string[] = [];
  const suites: Suite[] = [];
  let seenRoot = false;

  const reconcile = ({ attrs, firstCase, hasChildSuite }: Suite): string | null => {
    const listedTests = cases.length - firstCase;
    const tests = attrs.tests === undefined ? undefined : Number(attrs.tests);
    if (tests !== undefined && tests < listedTests && /^\d+$/.test(attrs.tests ?? "")) {
      return t("generic_junit_declared_fewer", { declared: tests, listed: listedTests });
    }
    if (hasChildSuite) return null;

    const listed = zeroCounts();
    listed.tests = listedTests;
    for (let index = firstCase; index < cases.length; index++) {
      const outcome = cases[index]?.outcome;
      if (outcome === "failed") listed.failures++;
      if (outcome === "error") listed.errors++;
      if (outcome === "skipped") listed.skipped++;
    }
    for (const key of COUNT_KEYS) {
      const raw = key === "skipped" ? attrs.skipped ?? attrs.disabled : attrs[key];
      if (raw === undefined) continue;
      const count = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(count)) return t("generic_junit_bad_count", { key });
      (declared ??= zeroCounts())[key] += count;
      unlisted[key] += Math.max(0, count - listed[key]);
    }
    return null;
  };

  for (const tag of tags(xml)) {
    if (elements.length === 0) {
      if (seenRoot || tag.closing || (tag.name !== "testsuites" && tag.name !== "testsuite")) {
        return invalid(t(seenRoot ? "generic_junit_invalid" : "generic_junit_no_suite"));
      }
      seenRoot = true;
    }
    if (tag.closing) {
      const element = elements.pop();
      if (tag.name !== element) return unfinished(element ?? tag.name);
    } else if (!tag.selfClosing) {
      elements.push(tag.name);
    }

    const attrs = () => attributes(tag.attrs);
    if (tag.name === "testsuite") {
      if (!tag.closing) {
        if (current) return invalid(t("generic_junit_invalid"));
        const parent = suites.at(-1);
        if (parent) parent.hasChildSuite = true;
        suites.push({ attrs: attrs(), firstCase: cases.length, hasChildSuite: false });
      }
      if (tag.closing || tag.selfClosing) {
        const suite = suites.pop();
        if (!suite) return invalid(t("generic_junit_invalid"));
        const problem = reconcile(suite);
        if (problem !== null) return invalid(problem);
      }
      continue;
    }
    if (tag.name === "testcase") {
      if (tag.closing) {
        if (current) cases.push(current);
        current = null;
        open = null;
        continue;
      }
      if (current) return invalid(t("generic_junit_invalid"));
      const a = attrs();
      const line = positive(a.line);
      const file = a.file ?? (suites.at(-1)?.attrs.file || undefined);
      const duration = positive(a.time);
      current = { classname: a.classname ?? "", name: a.name ?? "", outcome: "passed", message: "", text: "", ...(file ? { file } : {}), ...(line !== undefined ? { line: Math.trunc(line) } : {}), ...(duration !== undefined ? { durationSeconds: duration } : {}) };
      open = null;
      if (tag.selfClosing) {
        cases.push(current);
        current = null;
      }
      continue;
    }
    if (!current) continue;
    if (tag.name === "failure" || tag.name === "error" || tag.name === "skipped") {
      if (tag.closing) {
        if (open && open.name === tag.name) {
          const body = textBetween(xml, open.from, tag.start).trim();
          if (body !== "" && current.outcome === open.outcome && current.text === "") {
            current.text = body.length > MAX_TEXT ? `${body.slice(0, MAX_TEXT - 1)}…` : body;
            if (current.message === "") current.message = firstLine(body);
          }
          open = null;
        }
        continue;
      }
      const a = attrs();
      const outcome = tag.name === "failure" ? "failed" : tag.name === "error" ? "error" : "skipped";
      // A failure in the call plus an error in the teardown: the worse one stays.
      if (RANK[outcome] >= RANK[current.outcome]) {
        current.outcome = outcome;
        current.message = firstLine(a.message ?? "");
        current.text = "";
        open = tag.selfClosing ? null : { name: tag.name, from: tag.end, outcome };
      } else open = null;
    }
  }
  if (!seenRoot) return invalid(t("generic_junit_no_suite"));
  const element = elements.at(-1);
  if (element !== undefined) return unfinished(element);
  return {
    ok: true,
    total: cases.length,
    failed: cases.filter((c) => c.outcome === "failed").length,
    errors: cases.filter((c) => c.outcome === "error").length,
    skipped: cases.filter((c) => c.outcome === "skipped").length,
    cases,
    declared,
    unlisted,
  };
}

/** The workspace-relative file a JUnit classname points to, when it exists (module path, longest match first). */
export function caseFile(classname: string, cwd: string, workspace: string): string | null {
  const parts = classname.split(".").filter(Boolean);
  for (let n = parts.length; n >= 1; n--) {
    const candidate = path.join(cwd, ...parts.slice(0, n)) + ".py";
    try {
      if (fs.statSync(candidate).isFile()) return path.relative(workspace, candidate).split(path.sep).join("/");
    } catch {
      // try a shorter prefix
    }
  }
  return null;
}
