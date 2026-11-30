// Reads what Vitest writes (the JSON reporter file and the coverage json-summary file) into tests, counts, failures
// and the line coverage with its numerator and denominator. Pure functions: no process, no file access.
import path from "node:path";
import { validateRatioCounts } from "../../core/results/metrics.js";

export interface VitestTestCounts {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
}

export interface VitestFailure {
  /** Full name of the test (suite titles and title), or the file when the suite itself could not run. */
  name: string;
  /** Workspace-relative path with forward slashes, or null when it cannot be told. */
  file: string | null;
  line: number | null;
  column: number | null;
  /** First line of the failure message, bounded. */
  message: string;
  /** The suite failed to load (import error, syntax error) rather than an assertion failing. */
  suite: boolean;
  /** Index into the report's tests, or -1 for a suite failure. */
  test: number;
}

/** One test of the JSON report, whatever its outcome. */
export interface VitestTestRecord {
  /** Absolute path of the test file as Vitest reports it. */
  abs: string;
  file: string | null;
  title: string;
  fullName: string;
  status: string;
  message: string;
  line: number | null;
  /** Reporter coordinate. Result findings require positive columns. */
  column: number | null;
  locationSource: "stack" | "declaration" | null;
}

export interface VitestReport {
  ok: boolean;
  problem?: string;
  success: boolean;
  counts: VitestTestCounts;
  failures: VitestFailure[];
  /** Every test of the report (the property-test scan reads their files). */
  tests: VitestTestRecord[];
}

export interface LineCoverage {
  covered: number;
  total: number;
}

const MAX_MESSAGE = 300;
const slash = (p: string): string => p.split(path.sep).join("/").split("\\").join("/");
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function relativeTo(workspace: string, file: string): string | null {
  if (!file) return null;
  const abs = path.isAbsolute(file) ? file : path.resolve(workspace, file);
  const rel = path.relative(workspace, abs);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return slash(rel);
}

/** First meaningful line of a failure message (without ANSI colors), bounded. */
export function firstLine(message: string): string {
  // eslint-disable-next-line no-control-regex
  const plain = message.replace(/\u001b\[[0-9;]*m/g, "");
  const line = plain.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  const text = line.trim();
  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE - 1)}…` : text;
}

/** `file:line:col` of the first stack entry inside the test file, when the failure message has one. */
function locate(messages: string[], absFile: string): { line: number; column: number } | null {
  if (!absFile || messages.length === 0) return null;
  const escaped = absFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`${escaped}:(\\d+):(\\d+)`);
  for (const m of messages) {
    const hit = re.exec(m);
    if (!hit) continue;
    const line = Number(hit[1]);
    const column = Number(hit[2]);
    if (Number.isSafeInteger(line) && line > 0 && Number.isSafeInteger(column)) return { line, column };
  }
  return null;
}

function declarationLocation(location: unknown): { line: number; column: number } | null {
  if (!isRec(location)) return null;
  const { line, column } = location;
  return typeof line === "number" && Number.isSafeInteger(line) && line > 0
    && typeof column === "number" && Number.isSafeInteger(column) && column >= 0
    ? { line, column }
    : null;
}

/** Parses the JSON reporter file; `workspace` makes the file paths relative. Never throws. */
export function parseVitestReport(text: string, workspace: string): VitestReport {
  const empty: VitestReport = { ok: false, success: false, counts: { total: 0, passed: 0, failed: 0, skipped: 0 }, failures: [], tests: [] };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    return { ...empty, problem: `not JSON: ${(error as Error).message}` };
  }
  if (!isRec(doc) || !Array.isArray(doc.testResults)) return { ...empty, problem: "no testResults list" };
  const failures: VitestFailure[] = [];
  const tests: VitestTestRecord[] = [];
  const counts: VitestTestCounts = {
    total: num(doc.numTotalTests),
    passed: num(doc.numPassedTests),
    failed: num(doc.numFailedTests),
    skipped: num(doc.numPendingTests) + num(doc.numTodoTests),
  };
  for (const file of doc.testResults) {
    if (!isRec(file)) continue;
    const abs = typeof file.name === "string" ? file.name : "";
    const rel = relativeTo(workspace, abs);
    const results = Array.isArray(file.assertionResults) ? file.assertionResults : [];
    let any = false;
    for (const t of results) {
      if (!isRec(t)) continue;
      const status = typeof t.status === "string" ? t.status : "";
      const title = typeof t.title === "string" ? t.title : undefined;
      if (title === undefined && status !== "failed" && typeof t.fullName !== "string") continue;
      const fullName = typeof t.fullName === "string" && t.fullName !== "" ? t.fullName : title ?? "(unnamed test)";
      const messages = status === "failed" && Array.isArray(t.failureMessages) ? t.failureMessages.filter((m): m is string => typeof m === "string") : [];
      const stack = locate(messages, abs);
      const where = stack ?? declarationLocation(t.location);
      const test = tests.length;
      const record: VitestTestRecord = {
        abs, file: rel, title: title ?? fullName, fullName, status,
        message: firstLine(messages[0] ?? ""),
        line: where?.line ?? null,
        column: where?.column ?? null,
        locationSource: stack ? "stack" : where ? "declaration" : null,
      };
      tests.push(record);
      if (status !== "failed") continue;
      any = true;
      failures.push({
        name: record.fullName,
        file: record.file,
        line: record.line,
        column: record.column,
        message: record.message,
        suite: false,
        test,
      });
    }
    // A file that failed without any failed test did not load: report the file, never swallow it.
    if (!any && file.status === "failed") {
      failures.push({
        name: rel ?? (abs || "(unknown file)"),
        file: rel,
        line: null,
        column: null,
        message: firstLine(typeof file.message === "string" ? file.message : ""),
        suite: true,
        test: -1,
      });
    }
  }
  return { ok: true, success: doc.success === true, counts, failures, tests };
}

/** The `lines` total of a coverage json-summary file. */
export function parseLineCoverage(text: string): { ok: true; lines: LineCoverage } | { ok: false; problem: string } {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    return { ok: false, problem: `not JSON: ${(error as Error).message}` };
  }
  const lines = isRec(doc) && isRec(doc.total) && isRec(doc.total.lines) ? doc.total.lines : null;
  if (!lines || typeof lines.total !== "number" || typeof lines.covered !== "number") return { ok: false, problem: "no total.lines in the summary" };
  const problem = validateRatioCounts(lines.covered, lines.total);
  if (problem !== null) return { ok: false, problem: `total.lines: ${problem}` };
  return { ok: true, lines: { covered: lines.covered, total: lines.total } };
}

/** The coverage threshold complaint of Vitest in its error output, when it printed one. */
export function thresholdMessage(stderr: string): string | null {
  // eslint-disable-next-line no-control-regex
  const plain = stderr.replace(/\u001b\[[0-9;]*m/g, "");
  const line = plain.split(/\r?\n/).find((l) => /coverage for .*threshold/i.test(l));
  return line ? line.trim().slice(0, MAX_MESSAGE) : null;
}
