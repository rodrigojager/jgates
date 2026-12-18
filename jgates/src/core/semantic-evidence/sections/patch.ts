// Patch checks (the Verdict phase): what running one test proposal on the two ends of a repair showed, with no model
// call. A check is a pair of attempts of the same test (observations.ts): one on the tree before the repair, claimed
// defect-present, one on the tree after it, claimed defect-absent (core/regressions/patch-check.ts runs them). The
// outcome is derived from the attempts on every read by patchOutcome; nothing of it is stored.
//
// The rules (decided here):
//   original   fixed when the declared assertion case reproduced the declared failure before and passed after;
//              not-fixed when it reproduced before and failed after; not-reproduced when it ran before and did not
//              reproduce; unknown, with its reason, for a missing attempt or tree, an interrupted or timed-out run, a
//              run that collected nothing, a missing package, a case the report does not name, or two attempts whose
//              dependency identity (recipe, image, mounted dependencies) differs.
//   controls   hold when every declared control passed on both trees; broken when one ran on both and failed on
//              either; not-run otherwise (no control declared, or one that did not run on both).
//   stress     each declared stress case on the tree after the repair: hold when it passed, broken when it failed,
//              not-run otherwise.
//   closes     original fixed, controls hold (so at least one control ran on both trees), and no stress case broken.
//   open       every question the attempts leave unanswered, each with its reason, impact and suggested next proof
//              (catalog keys `semev_patch_open_<code>_{question,reason,impact,next}`).
// Direct execution (the cases each attempt ran) is reported apart from this interpretation.
//
// A section imports nothing at run time but types and pure helpers: the interface bundles the registry for the words of the copy.
import type { RegressionProposal, TestProposal } from "../../regressions/proposals.js";
import type { TestAttempt } from "../../regressions/observations.js";
import type { TestCase } from "../../regressions/runner.js";
import type { EvidenceContext, EvidenceSection, OccurrenceRef, SectionText } from "../types.js";

export type PatchOriginal = "fixed" | "not-fixed" | "not-reproduced" | "unknown";
export type PatchCaseState = "hold" | "broken" | "not-run";
export type PatchStressKind = "interruption" | "retry" | "delayed-completion" | "competing-caller";
export const PATCH_STRESS_KINDS: readonly PatchStressKind[] = ["interruption", "retry", "delayed-completion", "competing-caller"];

/** A named case of the test file that exercises an interruption, a retry, a delayed completion or a competing caller. */
export interface PatchStressCase {
  kind: PatchStressKind;
  name: string;
}

/** Why the original failure is unknown (or, for not-reproduced, what was seen instead). */
export type PatchReason =
  | "scenario"
  | "no-expected-failure"
  | "no-expected-assertion"
  | "missing-attempt"
  | "missing-tree"
  | "interrupted"
  | "timeout"
  | "not-run"
  | "missing-package"
  | "no-case-collected"
  | "setup-error"
  | "case-not-named"
  | "case-skipped"
  | "dependency-changed"
  | "passed-before"
  | "different-failure";

/** The code of an unanswered question. */
export type PatchOpenCode = PatchReason | "not-reproduced" | "no-control-declared" | "control-not-run" | "stress-not-run";

export interface PatchOpenQuestion {
  code: PatchOpenCode;
  /** The control or stress case it is about; null for the original failure. */
  subject: string | null;
  /** Catalog keys (evidence-patch): the question, why it is open, what it leaves unproven, the next proof. */
  question: string;
  reason: string;
  impact: string;
  next: string;
  /** The runner's or the tree's own reason, as the attempt recorded it (English, never a model's text); null when none. */
  detail: string | null;
}

export interface PatchOutcome {
  original: PatchOriginal;
  /** Why original is unknown or not-reproduced; null when it is fixed or not-fixed. */
  because: PatchReason | null;
  controls: PatchCaseState;
  /** Each declared control on both trees. */
  controlCases: Record<string, PatchCaseState>;
  stress: Record<string, PatchCaseState>;
  closes: boolean;
  open: PatchOpenQuestion[];
}

/**
 * What post-patch validation claims about one repair, bound to what it ran: the finding the repair is about (null when
 * the runs raised none), the asserting case it rechecks, the two snapshots, the identity of the patch (the SHA-256 of
 * the manifests of both trees) and the SHA-256 of the test. Recorded with the method's execution and its proposal.
 */
export interface PatchClaim {
  finding: OccurrenceRef | null;
  assertion: string;
  beforeCommit: string;
  /** null: the tree after the repair is the working tree. */
  afterCommit: string | null;
  patchId: string;
  testDigest: string;
}

/** One end of a check as it ran: the attempt and the cases its runner's report named. */
export interface PatchEnd {
  attemptId: string;
  /** Who asked for the attempt: a person's patch check (request) or post-patch validation's own run (method). */
  origin: TestAttempt["origin"];
  at: string;
  commit: string | null;
  executed: boolean;
  outcome: string;
  code: string | null;
  cases: Array<{ name: string; status: TestCase["status"] }>;
}

// ---- the rules ------------------------------------------------------------------------------------------------------


/** The stress cases a proposal declares beside its expectation (`expected.stress`); none when it declares none. */
export function stressCasesOf(proposal: RegressionProposal): PatchStressCase[] {
  if (proposal.kind !== "test") return [];
  const out: PatchStressCase[] = [];
  for (const s of proposal.expected.stress ?? []) {
    if (s.name.trim() === "" || !PATCH_STRESS_KINDS.includes(s.kind) || out.some((o) => o.name === s.name)) continue;
    out.push({ kind: s.kind, name: s.name });
  }
  return out;
}

// The same matching as observations.ts caseNamed: kept here because a section is bundled for the screen and must not
// import a module that reads files.
function caseOf(cases: readonly TestCase[] | null, name: string): TestCase | null {
  if (!cases) return null;
  const hits = cases.filter((c) => c.name !== "" && (c.name === name || c.name.endsWith(`::${name}`) || c.name.endsWith(` > ${name}`)));
  return hits.length === 1 ? hits[0]! : null;
}

const INTERRUPTED = new Set(["VALIDATION_CANCELLED", "RUN_BUDGET_EXCEEDED"]);
const NO_TREE = new Set(["VALIDATION_TREE_UNAVAILABLE", "VALIDATION_TREE_CHANGED", "VALIDATION_NO_REFERENCE", "VALIDATION_REVISION_UNKNOWN", "WORKSPACE_COPY_UNAVAILABLE"]);

/** Why one attempt shows nothing about its cases, or null when its runner reported them. */
function unusable(a: TestAttempt): { reason: PatchReason; detail: string | null } | null {
  const r = a.run;
  if (a.skipped) {
    const reason: PatchReason = INTERRUPTED.has(a.skipped.code) ? "interrupted" : NO_TREE.has(a.skipped.code) ? "missing-tree" : "not-run";
    return { reason, detail: `${a.skipped.code}: ${a.skipped.reason}` };
  }
  if (r.timedOut || r.code === "TEST_TIMEOUT") return { reason: "timeout", detail: r.reason };
  if (a.tree.manifest === "" || r.code === "WORKSPACE_COPY_UNAVAILABLE") return { reason: "missing-tree", detail: r.reason };
  // A run that was started and stopped without a code was cancelled (the runner gives a code to everything else).
  if (!r.executed) return { reason: r.code === null || INTERRUPTED.has(r.code) ? "interrupted" : "not-run", detail: r.reason };
  if (r.missingPackage) return { reason: "missing-package", detail: r.missingPackage };
  if (r.collected === 0) return { reason: "no-case-collected", detail: r.reason };
  if ((r.tests?.cancelled ?? 0) > 0) return { reason: "setup-error", detail: r.reason };
  return null;
}

const reproduces = (c: TestCase, failure: string): boolean => c.failure?.kind === "assertion" && c.failure.message.includes(failure);

/** The last attempt after the repair and the last attempt before it that precedes it (or the last before, without one after). */
export function latestPair(attempts: readonly TestAttempt[]): { before: TestAttempt | null; after: TestAttempt | null } {
  let after: TestAttempt | null = null;
  let afterIndex = attempts.length;
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    if (attempts[i]!.tree.role === "after") {
      after = attempts[i]!;
      afterIndex = i;
      break;
    }
  }
  let before: TestAttempt | null = null;
  for (let i = afterIndex - 1; i >= 0; i -= 1) {
    if (attempts[i]!.tree.role === "before") {
      before = attempts[i]!;
      break;
    }
  }
  return { before, after };
}

const openOf = (code: PatchOpenCode, subject: string | null, detail: string | null): PatchOpenQuestion => {
  const k = `semev_patch_open_${code.replace(/-/g, "_")}`;
  return { code, subject, question: `${k}_question`, reason: `${k}_reason`, impact: `${k}_impact`, next: `${k}_next`, detail };
};

/**
 * The outcome of a repair from the attempts of one test proposal: the last attempt on the tree after it, paired with
 * the last attempt on the tree before it that precedes it. Attempts of another content of the proposal are ignored.
 */
export function patchOutcome(proposal: RegressionProposal, attempts: readonly TestAttempt[]): PatchOutcome {
  const unknown = (because: PatchReason, detail: string | null, extra: PatchOpenQuestion[] = []): PatchOutcome => ({ original: "unknown", because, controls: "not-run", controlCases: {}, stress: {}, closes: false, open: [openOf(because, null, detail), ...extra] });
  if (proposal.kind !== "test") return unknown("scenario", null);
  const test: TestProposal = proposal;
  const { failure, assertion, controls } = test.expected;
  const stressCases = stressCasesOf(test);
  const { before, after } = latestPair(attempts.filter((a) => a.digest === test.sha256));
  const notRunCases = (): Pick<PatchOutcome, "controlCases" | "stress"> => ({
    controlCases: Object.fromEntries(controls.map((c) => [c, "not-run" as PatchCaseState])),
    stress: Object.fromEntries(stressCases.map((s) => [s.name, "not-run" as PatchCaseState])),
  });
  if (failure === null) return { ...unknown("no-expected-failure", null), ...notRunCases() };
  if (assertion === null) return { ...unknown("no-expected-assertion", null), ...notRunCases() };
  if (!before || !after) return { ...unknown("missing-attempt", before ? "no attempt on the tree after the repair" : "no attempt on the tree before the repair"), ...notRunCases() };
  for (const a of [before, after]) {
    const u = unusable(a);
    if (u) return { ...unknown(u.reason, u.detail), ...notRunCases() };
  }
  if (before.recipe !== after.recipe || before.image !== after.image || before.dependencies !== after.dependencies) {
    return { ...unknown("dependency-changed", `${before.recipe} ${before.image ?? "-"} ${before.dependencies} / ${after.recipe} ${after.image ?? "-"} ${after.dependencies}`), ...notRunCases() };
  }

  // The original failure, at the named assertion.
  const was = caseOf(before.run.cases, assertion);
  const now = caseOf(after.run.cases, assertion);
  let original: PatchOriginal;
  let because: PatchReason | null = null;
  const open: PatchOpenQuestion[] = [];
  if (!was || !now) {
    original = "unknown";
    because = "case-not-named";
  } else if (was.status === "passed") {
    original = "not-reproduced";
    because = "passed-before";
  } else if (was.status !== "failed") {
    original = "unknown";
    because = "case-skipped";
  } else if (!reproduces(was, failure)) {
    original = "not-reproduced";
    because = "different-failure";
  } else if (now.status === "passed") original = "fixed";
  else if (now.status === "failed") original = "not-fixed";
  else {
    original = "unknown";
    because = "case-skipped";
  }
  if (original === "unknown" && because) open.push(openOf(because, null, null));
  if (original === "not-reproduced") open.push(openOf("not-reproduced", null, because === "different-failure" ? (was?.failure?.message.slice(0, 300) ?? null) : null));

  // The valid path: every declared control on both trees.
  const controlCases: Record<string, PatchCaseState> = {};
  for (const name of controls) {
    const b = caseOf(before.run.cases, name);
    const a = caseOf(after.run.cases, name);
    const ran = (c: TestCase | null): boolean => c !== null && (c.status === "passed" || c.status === "failed");
    controlCases[name] = ran(b) && ran(a) ? (b!.status === "passed" && a!.status === "passed" ? "hold" : "broken") : "not-run";
    if (controlCases[name] === "not-run") open.push(openOf("control-not-run", name, null));
  }
  const states = Object.values(controlCases);
  const controlState: PatchCaseState = states.length === 0 ? "not-run" : states.includes("broken") ? "broken" : states.includes("not-run") ? "not-run" : "hold";
  if (controls.length === 0) open.push(openOf("no-control-declared", null, null));

  // Interruption, retry, delayed completion, competing callers: on the repaired tree.
  const stress: Record<string, PatchCaseState> = {};
  for (const s of stressCases) {
    const c = caseOf(after.run.cases, s.name);
    stress[s.name] = c?.status === "passed" ? "hold" : c?.status === "failed" ? "broken" : "not-run";
    if (stress[s.name] === "not-run") open.push(openOf("stress-not-run", s.name, null));
  }
  const closes = original === "fixed" && controlState === "hold" && !Object.values(stress).includes("broken");
  return { original, because, controls: controlState, controlCases, stress, closes, open };
}

// ---- the section ----------------------------------------------------------------------------------------------------

export interface PatchCheckView {
  /** "<runId>/<proposalId>". */
  ref: string;
  runId: string;
  proposalId: string;
  /** The proposal's title, scrubbed. */
  title: string;
  occurrence: OccurrenceRef | null;
  before: PatchEnd;
  after: PatchEnd;
  /** How many checks of this proposal its run recorded (this is the latest). */
  checks: number;
  outcome: PatchOutcome;
}

export interface PatchData {
  checks: PatchCheckView[];
  closed: number;
}

/** What a finding card shows: the latest check of a proposal about it. */
export interface PatchRow {
  ref: string;
  original: PatchOriginal;
  controls: PatchCaseState;
  closes: boolean;
}

const endOf = (a: TestAttempt): PatchEnd => ({
  attemptId: a.attemptId,
  origin: a.origin,
  at: a.at,
  commit: a.tree.commit,
  executed: a.run.executed,
  outcome: a.run.outcome,
  code: a.skipped?.code ?? a.run.code,
  cases: (a.run.cases ?? []).map((c) => ({ name: c.name, status: c.status })),
});

/** How many before/after pairs the attempts hold: each attempt after a repair with an attempt before it since the last pair. */
export function patchCheckCount(attempts: readonly TestAttempt[]): number {
  let pending = false;
  let count = 0;
  for (const a of attempts) {
    if (a.tree.role === "before") pending = true;
    else if (a.tree.role === "after" && pending) {
      count += 1;
      pending = false;
    }
  }
  return count;
}

function build(ctx: EvidenceContext): PatchData | null {
  const checks: PatchCheckView[] = [];
  for (const run of ctx.runs) {
    for (const p of ctx.proposalsOf(run.runId).proposals) {
      if (p.kind !== "test") continue;
      const attempts = ctx.attemptsOf(run.runId, p).filter((a) => a.digest === p.sha256 && (a.tree.role === "before" || a.tree.role === "after"));
      const { before, after } = latestPair(attempts);
      if (!before || !after) continue;
      checks.push({
        ref: `${run.runId}/${p.id}`,
        runId: run.runId,
        proposalId: p.id,
        title: ctx.scrub(p.title),
        occurrence: p.origin.occurrence,
        before: endOf(before),
        after: endOf(after),
        checks: patchCheckCount(attempts),
        outcome: patchOutcome(p, [before, after]),
      });
    }
  }
  if (checks.length === 0) return null;
  return { checks, closed: checks.filter((c) => c.outcome.closes).length };
}

/** The catalog key of a case state, an original outcome, or a reason. */
export const caseStateKey = (s: PatchCaseState): string => `semev_patch_case_${s.replace(/-/g, "_")}`;
export const originalKey = (o: PatchOriginal): string => `semev_patch_original_${o.replace(/-/g, "_")}`;
export const reasonKey = (r: PatchReason): string => `semev_patch_because_${r.replace(/-/g, "_")}`;

function checkWords(c: PatchCheckView, text: SectionText, detail: "concise" | "detailed"): string[] {
  const o = c.outcome;
  const lines = [
    `- ${text.data(c.title)} (${c.ref}): ${text.t(originalKey(o.original))}${o.because ? ` (${text.t(reasonKey(o.because))})` : ""}; ${text.t("semev_patch_controls", { state: text.t(caseStateKey(o.controls)) })}; ${text.t(o.closes ? "semev_patch_closes" : "semev_patch_open")}`,
  ];
  if (detail === "concise") return lines;
  lines.push(`  - ${text.t("semev_patch_before", { commit: c.before.commit ?? "-", attempt: c.before.attemptId })}`);
  lines.push(`  - ${text.t("semev_patch_after", { commit: c.after.commit ?? text.t("semev_patch_working_tree"), attempt: c.after.attemptId })}`);
  for (const [name, state] of Object.entries(o.controlCases)) lines.push(`  - ${text.t("semev_patch_control_case", { name: text.data(name), state: text.t(caseStateKey(state)) })}`);
  for (const [name, state] of Object.entries(o.stress)) lines.push(`  - ${text.t("semev_patch_stress_case", { name: text.data(name), state: text.t(caseStateKey(state)) })}`);
  for (const q of o.open) {
    lines.push(`  - ${text.t(q.question, { subject: q.subject ?? "-" })} ${text.t(q.reason)} ${text.t(q.impact)} ${text.t("semev_patch_next", { next: text.t(q.next) })}${q.detail ? ` (${text.data(q.detail)})` : ""}`);
  }
  return lines;
}

export const PATCH_SECTION: EvidenceSection<PatchData> = {
  id: "patch",
  phase: "verdict",
  order: 340,
  build,
  facts: (data) => [{ mascot: "verdict", key: "semev_patch_checks", count: data.closed, of: data.checks.length }],
  words(data, text, detail) {
    const lines = [text.t("semev_patch_summary", { closed: data.closed, total: data.checks.length })];
    for (const c of data.checks) lines.push(...checkWords(c, text, detail));
    return lines;
  },
  rows(data) {
    const out: Record<OccurrenceRef, PatchRow> = {};
    for (const c of data.checks) {
      if (c.occurrence === null || out[c.occurrence]) continue;
      out[c.occurrence] = { ref: c.ref, original: c.outcome.original, controls: c.outcome.controls, closes: c.outcome.closes };
    }
    return out;
  },
};
