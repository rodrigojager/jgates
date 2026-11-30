// Reads the stable libtest text output of `cargo test`: the `test <name> ... ok|FAILED|ignored` lines, the
// `---- <name> stdout ----` failure sections (panic location, message, the proptest minimal failing input) and the
// `test result:` summary of each test binary. Fail-closed: without a summary line nothing proves the tests ran.

import { validateRatioCounts } from "../../core/results/metrics.js";

export interface LibtestFailure {
  name: string;
  /** One-based position of the libtest block in the output. */
  block: number;
  /** The panic message (first line), or an empty string when the section has none. */
  message: string;
  /** Path and line of the panic, as printed (relative to the crate or absolute). */
  file: string | null;
  line: number | null;
  column: number | null;
  /** proptest: the text after "minimal failing input:". */
  minimalInput: string | null;
}

interface LibtestCounts {
  passed: number;
  failed: number;
  ignored: number;
}

export interface LibtestReport {
  ok: boolean;
  problem?: string;
  /** One entry per test name within each block, in output order. */
  tests: Array<{ name: string; status: "ok" | "failed" | "ignored" }>;
  failures: LibtestFailure[];
  counts: LibtestCounts;
  /** Number of `test result:` summary lines (one per test binary and doctest run). */
  summaries: number;
  blocks: Array<{ index: number; counts: LibtestCounts; named: number }>;
  unattributed: number;
}

const TEST_LINE = /^test (.+?) \.\.\. (ok|FAILED|ignored|bench:.*)(?:, .*)?\s*$/;
const RUNNING = /^running \d+ tests?\s*$/;
const SUMMARY = /^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;/;
const HEADER = /^---- (.+) stdout ----\s*$/;
const PANIC = /panicked at (?:'.*', )?(.+?):(\d+):(\d+):?\s*$/;
const MINIMAL = /minimal failing input:[ \t]*(.*?)[ \t]*$/m;

export function parseLibtestOutput(stdout: string): LibtestReport {
  const lines = stdout.split(/\r?\n/);
  const tests: LibtestReport["tests"] = [];
  const failures: LibtestFailure[] = [];
  const unfinishedFailures: LibtestFailure[] = [];
  const blocks: LibtestReport["blocks"] = [];
  const counts = { passed: 0, failed: 0, ignored: 0 };
  let unattributed = 0;
  let unfinishedBlocks = 0;
  const blockTests = new Map<string, LibtestReport["tests"][number]["status"]>();
  const sections = new Map<string, string[]>();
  let current: string[] | null = null;
  const collect = (block: number, destination: LibtestFailure[]): number => {
    let named = 0;
    for (const [name, status] of blockTests) {
      tests.push({ name, status });
      if (status === "failed") {
        destination.push(readFailure(name, block, sections.get(name) ?? []));
        named++;
      }
    }
    blockTests.clear();
    sections.clear();
    current = null;
    return named;
  };
  for (const line of lines) {
    if (!current && RUNNING.test(line)) {
      if (blockTests.size > 0 || sections.size > 0) collect(++unfinishedBlocks, unfinishedFailures);
      continue;
    }
    const header = HEADER.exec(line);
    if (header) {
      current = [];
      sections.set(header[1] as string, current);
      continue;
    }
    if (line === "failures:") {
      current = null;
      continue;
    }
    const summary = SUMMARY.exec(line);
    if (summary) {
      const index = blocks.length + 1;
      const blockCounts = { passed: Number(summary[2]), failed: Number(summary[3]), ignored: Number(summary[4]) };
      const named = collect(index, failures);
      blocks.push({ index, counts: blockCounts, named });
      counts.passed += blockCounts.passed;
      counts.failed += blockCounts.failed;
      counts.ignored += blockCounts.ignored;
      unattributed += Math.max(0, blockCounts.failed - named);
      continue;
    }
    const test = TEST_LINE.exec(line);
    if (test && !current) {
      const name = test[1] as string;
      const raw = test[2];
      const status = raw === "ok" ? "ok" : raw === "FAILED" ? "failed" : "ignored";
      const previous = blockTests.get(name);
      if (!previous || status === "failed" || (status === "ok" && previous === "ignored")) blockTests.set(name, status);
      continue;
    }
    if (current) current.push(line);
  }
  const summaries = blocks.length;
  // Unfinished blocks retain named evidence but cannot explain any summary's failed count.
  collect(++unfinishedBlocks, unfinishedFailures);
  for (const failure of unfinishedFailures) failures.push({ ...failure, block: summaries + failure.block });
  const report = { tests, failures, counts, summaries, blocks, unattributed };
  if (summaries === 0) return { ok: false, problem: "no libtest summary line (test result: ...) in the output", ...report };
  return { ok: true, ...report };
}

function readFailure(name: string, block: number, body: string[]): LibtestFailure {
  const at = body.findIndex((line) => PANIC.test(line));
  const panic = at < 0 ? null : PANIC.exec(body[at] as string);
  const message = (body.slice(at + 1).find((line) => line.trim() !== "") ?? "").trim();
  return {
    name,
    block,
    message,
    file: panic?.[1] ?? null,
    line: panic ? Number(panic[2]) : null,
    column: panic ? Number(panic[3]) : null,
    minimalInput: MINIMAL.exec(body.join("\n"))?.[1] ?? null,
  };
}

/** The last path segment of a test name (`tests::prop_x` -> `prop_x`). */
export const lastSegment = (name: string): string => name.slice(name.lastIndexOf("::") + 2);

/** Line coverage of the JSON summary cargo llvm-cov writes (`--json --summary-only`: data[].totals.lines). */
export function parseLlvmCovSummary(text: string | null): { ok: true; covered: number; total: number } | { ok: false; problem: string } {
  if (text === null) return { ok: false, problem: "the cargo llvm-cov report was not written" };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    return { ok: false, problem: `not JSON: ${(error as Error).message}` };
  }
  const data = typeof doc === "object" && doc !== null && Array.isArray((doc as { data?: unknown }).data) ? ((doc as { data: unknown[] }).data as Array<{ totals?: { lines?: { count?: unknown; covered?: unknown } } }>) : null;
  if (!data || data.length === 0) return { ok: false, problem: "no data in the llvm-cov export" };
  let covered = 0;
  let total = 0;
  for (const [index, entry] of data.entries()) {
    const artifact = `llvm-cov data[${index}].totals.lines`;
    const lines = entry?.totals?.lines;
    if (typeof lines?.count !== "number" || typeof lines.covered !== "number") return { ok: false, problem: `${artifact}: missing covered or count` };
    const problem = validateRatioCounts(lines.covered, lines.count);
    if (problem !== null) return { ok: false, problem: `${artifact}: ${problem}` };
    covered += lines.covered;
    total += lines.count;
  }
  return { ok: true, covered, total };
}
