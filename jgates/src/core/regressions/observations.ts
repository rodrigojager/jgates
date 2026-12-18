// What happened each time a test ran, and the evidence labels derived from it (R4). Every execution of a test appends
// one TestAttempt, a whole JSON line, to evidence/regressions/observations.jsonl of the run folder that asked for it.
// An attempt holds facts only: which test (its digest), on which tree (its role, commit and the manifest of every file
// the test could read), under which recipe, image and dependencies, what the asker claims about that tree, and the
// runner's own report of the run. Labels are never stored: labelsOf derives them from the attempts on every read.
//
// The rules, decided here:
//   executable          an attempt ran the case named in expected.assertion to a pass or a failure, with no setup error
//   passed              that case passed on that tree (preventive: never a fixed defect)
//   reproduced          that case failed with an assertion failure whose message contains expected.failure, on a tree
//                       claimed defect-present
//   regression-proven   two attempts of the same digest, recipe, image and dependencies: one reproduced on a tree
//                       claimed defect-present, one passed on a tree claimed defect-absent, and at least one case of
//                       expected.controls that ran and passed on both
//   invalid             the test's own syntax or import error
//   inconclusive        zero cases collected, a missing package, a timeout, a missing tree, a case the report does not
//                       name, or two attempts of the same digest and manifest that disagree
// A proposal without expected.failure or without a control can never be proven. A claim is set by what asks for the
// attempt, never guessed from "base" and "head". What a test prints is not evidence: only the runner's report of the
// declared case names counts.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { OccurrenceRef } from "../semantic-evidence/types.js";
import { sha256, type RegressionProposal } from "./proposals.js";
import type { TestCase, TestRun, TestRunnerId } from "./runner.js";

export const OBSERVATIONS_FILE = "evidence/regressions/observations.jsonl";

/** The role of the tree an attempt ran on: the current target, a reference, or one end of a patch. */
export type TreeRole = "target" | "reference" | "before" | "after";
/** What the asker states about the tree; null when it states nothing. */
export type DefectClaim = "defect-present" | "defect-absent";
/** Who asked: a review, a person's request (the CLI or the screen), or a method's own execution. */
export type AttemptOrigin = "review" | "request" | "method";

export interface TestAttempt {
  schemaVersion: 1;
  attemptId: string;
  /** ISO time the attempt was made. */
  at: string;
  /** "<runId>/<proposalId>" when the test is a proposal; null for a method's own test before it became one. */
  proposal: string | null;
  occurrence: OccurrenceRef | null;
  /** The SHA-256 of the test's content. */
  digest: string;
  /** The digest of the test this one was adapted from (a native adaptation); null when it is the original. */
  adaptedFrom: string | null;
  /** manifest: the SHA-256 of the sorted list of every file the test could read with its content hash ("" unknown). */
  tree: { role: TreeRole; commit: string | null; manifest: string };
  claim: DefectClaim | null;
  recipe: TestRunnerId;
  /** The tools image id of a container run; null otherwise. */
  image: string | null;
  placement: "container" | "in-image";
  /** The SHA-256 of the sorted dependency volumes the run mounted ("none" when it mounted none). */
  dependencies: string;
  run: TestRun;
  origin: AttemptOrigin;
  /** Set when nothing could be run, with the reason code and reason. */
  skipped: { code: string; reason: string } | null;
}

/** An attempt to append: its id and schema version are given by appendAttempt when absent. */
export type NewAttempt = Omit<TestAttempt, "schemaVersion" | "attemptId"> & Partial<Pick<TestAttempt, "schemaVersion" | "attemptId">>;

export type EvidenceLabel = "generated" | "executable" | "passed" | "reproduced" | "regression-proven" | "invalid" | "inconclusive";
/** The labels in the order they are shown. */
export const EVIDENCE_LABELS: readonly EvidenceLabel[] = ["generated", "executable", "passed", "reproduced", "regression-proven", "invalid", "inconclusive"];

/**
 * Why a label holds (by label) and, under `not-proven`, why a proposal is not proven: one code each, worded by the
 * catalogs (`semev_proposals_because_<code>` with dashes as underscores).
 */
export type LabelReason =
  | "known-origin"
  | "case-ran"
  | "case-passed"
  | "matching-failure"
  | "pair-with-control"
  | "syntax-error"
  | "import-error"
  | "no-case-collected"
  | "missing-package"
  | "timeout"
  | "missing-tree"
  | "not-run"
  | "skipped"
  | "setup-error"
  | "case-not-named"
  | "case-skipped"
  | "conflicting-attempts"
  | "stale-digest"
  | "no-attempt"
  | "scenario"
  | "no-expected-failure"
  | "no-expected-assertion"
  | "no-control-declared"
  | "no-matching-pair"
  | "control-not-passed";

export interface EvidenceLabels {
  labels: EvidenceLabel[];
  because: Record<string, string>;
}

// ---- the tree, the dependencies -------------------------------------------------------------------------------------


/** The manifest of a tree: the SHA-256 of the sorted list of every file the test could read with its content hash. */
export function treeManifest(files: ReadonlyArray<{ path: string; content: string | Buffer }>): string {
  const lines = files.map((f) => `${f.path.replace(/\\/g, "/")}\u0000${sha256(f.content)}`).sort();
  return sha256(lines.join("\n"));
}

/** The dependencies of a run: the SHA-256 of its sorted mounted dependency volumes, "none" when it mounted none. */
export function dependenciesOf(run: TestRun): string {
  const mounted = run.container?.mode === "container" ? run.container.dependencies : [];
  if (mounted.length === 0) return "none";
  return sha256(mounted.map((d) => `${d.volume}\u0000${d.target}`).sort().join("\n"));
}

/** Where and with what a run happened, as an attempt records it. */
export function placementOf(run: TestRun): Pick<TestAttempt, "image" | "placement" | "dependencies"> {
  return { image: run.container?.mode === "container" ? run.container.image : null, placement: run.container?.mode === "in-image" ? "in-image" : "container", dependencies: dependenciesOf(run) };
}

// ---- the file -------------------------------------------------------------------------------------------------------

const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

/** Holds the lock file beside the observations while `fn` runs (another process waits for it; a stale lock is broken). */
function withLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  const started = Date.now();
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lock, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true });
      } catch {
        // The holder released it meanwhile.
      }
      if (Date.now() - started > LOCK_WAIT_MS) throw new Error(`the observations of ${path.dirname(file)} are locked by another process (${lock})`);
      Atomics.wait(sleeper, 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    fs.closeSync(fd);
    fs.rmSync(lock, { force: true });
  }
}

/** Appends one attempt as one whole line under a lock file; returns its attemptId. */
export function appendAttempt(runDir: string, attempt: NewAttempt): string {
  const attemptId = attempt.attemptId ?? `att_${crypto.randomBytes(8).toString("hex")}`;
  const record: TestAttempt = { ...attempt, schemaVersion: 1, attemptId };
  const file = path.join(runDir, ...OBSERVATIONS_FILE.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  withLock(file, () => {
    // A line an interrupted writer left unfinished stays alone on its line: the new one starts on a fresh line.
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      size = 0;
    }
    let prefix = "";
    if (size > 0) {
      const fd = fs.openSync(file, "r");
      try {
        const last = Buffer.alloc(1);
        fs.readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 0x0a) prefix = "\n";
      } finally {
        fs.closeSync(fd);
      }
    }
    fs.appendFileSync(file, `${prefix}${JSON.stringify(record)}\n`);
  });
  return attemptId;
}

export interface AttemptFilter {
  proposal?: string;
  digest?: string;
  occurrence?: OccurrenceRef;
  origin?: AttemptOrigin;
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The attempts of a run folder in the order they were appended; a last line that is not whole, and any line that is not an attempt, is ignored. */
export function attemptsOf(runDir: string, filter: AttemptFilter = {}): TestAttempt[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(runDir, ...OBSERVATIONS_FILE.split("/")), "utf8");
  } catch {
    return [];
  }
  const lines = text.split("\n");
  // The text after the last newline is a line still being written (or one a writer never finished).
  lines.pop();
  const out: TestAttempt[] = [];
  for (const line of lines) {
    if (line.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRec(value) || value.schemaVersion !== 1 || typeof value.attemptId !== "string" || typeof value.digest !== "string" || !isRec(value.run) || !isRec(value.tree)) continue;
    const a = value as unknown as TestAttempt;
    if (filter.proposal !== undefined && a.proposal !== filter.proposal) continue;
    if (filter.digest !== undefined && a.digest !== filter.digest) continue;
    if (filter.occurrence !== undefined && a.occurrence !== filter.occurrence) continue;
    if (filter.origin !== undefined && a.origin !== filter.origin) continue;
    out.push(a);
  }
  return out;
}

/**
 * The attempts of a proposal recorded in its run folder: those that name it, and the method's own attempts of the same
 * test before it became a proposal (no proposal, the same digest).
 */
export function proposalAttempts(runDir: string, ref: string, digest: string): TestAttempt[] {
  return attemptsOf(runDir).filter((a) => a.proposal === ref || (a.proposal === null && a.digest === digest));
}

// ---- the labels -----------------------------------------------------------------------------------------------------

/** The one case of a report that a declared name names: the same name, or the same name after the file (`::`) or the enclosing tests (` > `). */
export function caseNamed(cases: readonly TestCase[] | null, name: string): TestCase | null {
  if (!cases) return null;
  const hits = cases.filter((c) => c.name !== "" && (c.name === name || c.name.endsWith(`::${name}`) || c.name.endsWith(` > ${name}`)));
  return hits.length === 1 ? hits[0]! : null;
}

/** The runner's report of a file that did not load: its own syntax or import error, never a missing package. */
function loadError(run: TestRun): "syntax-error" | "import-error" | null {
  const text = `${run.output}\n${run.reason ?? ""}`;
  if (/\bSyntaxError\b|\bIndentationError\b/.test(text)) return "syntax-error";
  if (/\bImportError\b|\bModuleNotFoundError\b|ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|does not provide an export named/.test(text)) return "import-error";
  return null;
}

type Observation =
  | { kind: "inconclusive"; reason: LabelReason }
  | { kind: "invalid"; reason: LabelReason }
  | { kind: "none"; reason: LabelReason }
  | { kind: "passed" | "failed"; case: TestCase };

/** What one attempt shows about the declared assertion. */
function observe(a: TestAttempt, assertion: string | null): Observation {
  const r = a.run;
  if (a.skipped) return { kind: "inconclusive", reason: "skipped" };
  if (r.timedOut || r.code === "TEST_TIMEOUT") return { kind: "inconclusive", reason: "timeout" };
  if (a.tree.manifest === "" || r.code === "WORKSPACE_COPY_UNAVAILABLE") return { kind: "inconclusive", reason: "missing-tree" };
  if (!r.executed) return { kind: "inconclusive", reason: "not-run" };
  if (r.missingPackage) return { kind: "inconclusive", reason: "missing-package" };
  if (r.collected === 0) {
    const load = loadError(r);
    return load ? { kind: "invalid", reason: load } : { kind: "inconclusive", reason: "no-case-collected" };
  }
  if ((r.tests?.cancelled ?? 0) > 0) return { kind: "inconclusive", reason: "setup-error" };
  if (assertion === null) return { kind: "none", reason: "no-expected-assertion" };
  const c = caseNamed(r.cases, assertion);
  if (!c) return { kind: "inconclusive", reason: "case-not-named" };
  if (c.status === "passed") return { kind: "passed", case: c };
  if (c.status === "failed") return { kind: "failed", case: c };
  return { kind: "inconclusive", reason: "case-skipped" };
}

const controlPassed = (a: TestAttempt, control: string): boolean => caseNamed(a.run.cases, control)?.status === "passed";

/** The evidence labels of a proposal from its attempts, with the reason of each (and why it is not proven). */
export function labelsOf(proposal: RegressionProposal, attempts: readonly TestAttempt[]): EvidenceLabels {
  const because: Record<string, string> = { generated: "known-origin" };
  const held = new Set<EvidenceLabel>(["generated"]);
  const order = (): EvidenceLabel[] => EVIDENCE_LABELS.filter((l) => held.has(l));
  if (proposal.kind !== "test") {
    because["not-proven"] = "scenario";
    return { labels: order(), because };
  }
  const expected = proposal.expected;
  const hold = (label: EvidenceLabel, reason: LabelReason): void => {
    if (held.has(label)) return;
    held.add(label);
    because[label] = reason;
  };
  // An attempt of another content of the same proposal compares nothing with this one; an adapted test is its own test.
  const own = attempts.filter((a) => a.digest === proposal.sha256);
  if (attempts.some((a) => a.digest !== proposal.sha256 && a.adaptedFrom === null)) hold("inconclusive", "stale-digest");
  const seen = own.map((a) => ({ a, o: observe(a, expected.assertion) }));
  let ranAssertion = false;
  for (const { a, o } of seen) {
    if (o.kind === "inconclusive") hold("inconclusive", o.reason);
    else if (o.kind === "invalid") hold("invalid", o.reason);
    else if (o.kind === "passed" || o.kind === "failed") {
      ranAssertion = true;
      hold("executable", "case-ran");
      if (o.kind === "passed") hold("passed", "case-passed");
      else if (a.claim === "defect-present" && reproduces(o.case, expected.failure)) hold("reproduced", "matching-failure");
    }
  }
  // Two attempts of the same test on the same files that disagree make every comparison of them unstable.
  const verdicts = new Map<string, Set<string>>();
  for (const { a, o } of seen) {
    if (o.kind !== "passed" && o.kind !== "failed") continue;
    const key = `${a.digest}\u0000${a.tree.manifest}`;
    if (!verdicts.has(key)) verdicts.set(key, new Set());
    verdicts.get(key)!.add(o.kind);
  }
  const conflicting = [...verdicts.values()].some((v) => v.size > 1);
  if (conflicting) hold("inconclusive", "conflicting-attempts");

  const notProven = ((): LabelReason | null => {
    if (expected.failure === null) return "no-expected-failure";
    if (expected.assertion === null) return "no-expected-assertion";
    if (expected.controls.length === 0) return "no-control-declared";
    if (own.length === 0) return "no-attempt";
    if (conflicting) return "conflicting-attempts";
    const failing = seen.filter(({ a, o }) => o.kind === "failed" && a.claim === "defect-present" && reproduces(o.case, expected.failure));
    const passing = seen.filter(({ a, o }) => o.kind === "passed" && a.claim === "defect-absent");
    let pair = false;
    for (const f of failing) {
      for (const p of passing) {
        if (f.a.recipe !== p.a.recipe || f.a.image !== p.a.image || f.a.dependencies !== p.a.dependencies) continue;
        pair = true;
        if (expected.controls.some((c) => controlPassed(f.a, c) && controlPassed(p.a, c))) return null;
      }
    }
    return pair ? "control-not-passed" : "no-matching-pair";
  })();
  if (notProven === null) hold("regression-proven", "pair-with-control");
  else because["not-proven"] = notProven;
  return { labels: order(), because };
}

/** A failed case reproduces the declared defect: an assertion failure whose message contains the declared failure text. */
function reproduces(c: TestCase, failure: string | null): boolean {
  return failure !== null && c.failure?.kind === "assertion" && c.failure.message.includes(failure);
}
