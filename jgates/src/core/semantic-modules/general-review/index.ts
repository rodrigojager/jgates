// The general review as an investigation module (method `general-review`). It holds the review's own criteria: six
// dimensions (functional correctness, tests, maintainability, architecture, performance/reliability, security), what
// belongs to the deterministic checks instead, what generated code needs, and the severity scale. The discipline of the
// executor goes around them:
//   evidence-planning  what to read per dimension and which focused hypotheses to test (explore, one context)
//   hunting            test the hypotheses against the code that was read; report each dimension examined or pending
//   coverage           only while a subject is unread: a fresh context per batch reads it and says what it holds
//                      (complementary/coverage-pass.ts); its candidates are challenged like the hunting ones
//   challenge          an independent fresh context per candidate that is free to reject it
// The host, not the model, decides what a dimension's state is: a dimension counts as examined only when the hunting
// artifact lists files that context actually read; everything else stays pending with its reason, and a review with a
// pending dimension is incomplete (a dimension the plan found not applicable, with a reason, is not pending). A file
// counts as examined only when an artifact says it was read: the plan's files_read, a reviewed path of an examined
// dimension, a candidate or the evidence of a verdict; the files a plan says a dimension needs are not read files. The
// same module runs in every scope mode (full-recommended, selected, incremental): the scope decides the subjects,
// never the dimensions.
//
// Behavioral questions (questions/, one file per question) ride on the planning, hunting and challenge artifacts under
// one key, `behavior`: the brief of each context asks the questions of its stage, and each answer is recorded as
// answered, omitted or dropped. A missing or malformed answer never makes an artifact invalid; the dimensions alone
// decide whether the review is complete. finalize gathers every answer in BEHAVIOR_FILE.
import fs from "node:fs";
import path from "node:path";
import { normalizeScopePath } from "../../semantic-scope/index.js";
import type { ArtifactCheck, ArtifactCheckContext, ArtifactCandidate, FindingSeverity, InvestigationModule, ModuleBriefInput, ModuleFinalizeInput, ModuleFinalizeOutput, ModuleRunFacts } from "../../semantic-executor/index.js";
import type { ModuleApplicability, ModuleApplicabilityInput } from "../../semantic-executor/index.js";
import { FINDING_SEVERITIES, SEVERITY_SHAPE, VERDICT_SHAPE } from "../../semantic-executor/index.js";
import { coveragePassRecord, coveragePassStage } from "../complementary/coverage-pass.js";
import { checkVerdict, isObj } from "../complementary/shared.js";
import { candidateChangeBrief, changesBrief, changesOf, reviewChanges } from "./changes.js";
import { plannedGuarantees } from "./questions/guarantee.js";
import { REVIEW_QUESTIONS, STAGE_IDS, type BehaviorRecord, type QuestionContext, type QuestionStage } from "./questions/index.js";
import { linkVariants, settleVariants } from "./questions/variants.js";

export const GENERAL_REVIEW_METHOD = "general-review";
export const GENERAL_REVIEW_MODULE_ID = "general-review";
export const COVERAGE_FILE = "evidence/general-review/dimension-coverage.json";
/** Every answer of the behavioral questions, by stage (the challenge by candidate). */
export const BEHAVIOR_FILE = "evidence/general-review/behavior.json";
export const STAGES = STAGE_IDS;

export interface Dimension {
  id: string;
  label: string;
  /** What must hold in this dimension: each item, when broken, is a problem to report. */
  focus: string;
}

/** The six dimensions of the general review, in report order. */
export const DIMENSIONS: readonly Dimension[] = [
  {
    id: "functional-correctness",
    label: "Functional correctness",
    focus:
      "the declared or inferred objective of the change is met and the main requirement is implemented; common error paths work, not only the happy path; existing expected behavior is not regressed; state stays consistent between database, cache, queue, UI and local persistence; boundaries hold (null, empty, zero, off-by-one, timezone, encoding, locale, precision, concurrent update); no race or ordering bug; every called API, field, method, event and contract exists in this project; a failure is never hidden so that the caller believes the operation succeeded.",
  },
  {
    id: "tests",
    label: "Tests and regression",
    focus:
      "a changed business rule has behavior-level tests or a valid stated reason; a bug fix has a regression test when the bug is practical to reproduce; tests assert observable behavior, not implementation trivia; the setup does not mock away the integration point the change protects; critical edge cases are covered; a changed test reflects a legitimate behavior change instead of lowering confidence.",
  },
  {
    id: "maintainability",
    label: "Maintainability",
    focus:
      "no needless complexity, duplication or dead paths (a local helper that exists is used, not rewritten); names and structure make the code changeable; no removal of useful validation, error handling, observability or tests without a defensible reason; no relaxed types, broad casts or silent fallbacks; comments say what is true.",
  },
  {
    id: "architecture",
    label: "Architecture",
    focus:
      "public API, event, schema and storage contracts are preserved or have a compatibility or migration path; domain logic stays out of UI, transport, infrastructure and scripts where the local architecture puts it elsewhere; a shared module does not take on the rule of one product; no abstraction that is generic for a single use; a refactor reduces complexity instead of moving it; no new or worse circular ownership between modules; dependencies point the right way.",
  },
  {
    id: "performance-reliability",
    label: "Performance and reliability",
    focus:
      "no unbounded work, queries or memory over user-controlled or potentially large data; list and search paths have a limit, cursor or pagination where volume matters; no new synchronous or blocking operation in a hot path; external IO has a credible timeout, cancellation, idempotency and bounded retry; error handling around IO, parsing, storage, queue and network is present and not misleading; connections, streams, subscriptions, timers, handles, caches and listeners are released; behavior under partial failure is sound; a UI change does not trigger needless repeated rendering or work in a common path.",
  },
  {
    id: "security",
    label: "Semantic security",
    focus:
      "authentication and authorization cannot be bypassed on the changed flow; no privilege boundary is widened without an explicit product reason; external input reaches a privileged operation only after domain validation at the right boundary; no confused-deputy behavior, cross-tenant access or unintended data mutation; risky file, network, template or command operations have adequate constraints; error responses and UI states do not reveal operational internals that help abuse; a new dependency is justified and does not bring broad new capability where a local helper exists. Never look for secrets or personal data: when a privacy-sensitive behavior is visible in a code path, discuss only its logging, data-flow, authorization or retention risk.",
  },
];
const DIMENSION_IDS = new Set(DIMENSIONS.map((d) => d.id));

// The review's own criteria (they were the rubric of the prompt-only review once), as one block that the planning and
// the hunting stages are given after their own instructions: the dimensions, what belongs to the deterministic checks,
// what generated code needs, how severe a problem is, and how to report it. A project may replace the block
// (.jgates/ai-review/general-review/criteria.md) and so make the review its own.
const REVIEW_BOUNDARY =
  "Not yours to report: facts a deterministic tool proves mechanically (build, lint, format, type-check and test results, dependency and vulnerability scanners, static rule scanners, duplication detection). The Quality gate owns them; report only a risk that needs reasoning about what the code does. Never report personal taste or style a formatter owns.";
const GENERATED_CODE =
  "Code that looks generated gets stricter scrutiny, not lighter. Check for invented APIs, imports, methods, fields, events or package names; code that works only for the example of a prompt and not in this project; tests that mock away the bug or the integration risk; superficial error handling and silent fallbacks; relaxed types, broad casts and unexplained any or unknown; duplication where a local helper exists; confident but false comments; security that is only apparent.";
const SEVERITY_SCALE =
  "Severity of a candidate: blocking is a concrete defect, grounded in code you read, of the kinds the dimensions list as broken and that must stop approval (the main requirement missing, a regression, an authentication or authorization bypass, a public contract broken without a migration path, an operation that can lose or corrupt data, unbounded work on a hot path); important should be fixed in the same cycle (a business rule changed without a behavior-level test, a practical bug fix without a regression test, complexity far above what the change needs); suggestion is useful and never blocks; nit is cosmetic and never blocks. A change that deserves only suggestions and nits ends approved.";
const REPORTING = "Cite the file and the line of every candidate. In the rationale say what breaks and for whom, and name the smallest fix that resolves it.";

const OBJECTIVE =
  "Review the subjects of the resolved scope as a careful maintainer would, across six dimensions: functional correctness, tests and regression, maintainability, architecture, performance and reliability, and semantic security. Establish every claim with code you read; say plainly which dimensions you examined and which stay pending.";

const dimensionList = DIMENSIONS.map((d) => `- ${d.id} (${d.label}): ${d.focus}`).join("\n");

export const CRITERIA = [
  `Review dimensions. Each one says what must hold; one of those things broken is a problem to report. The id that opens each line is the one the artifacts use.\n${dimensionList}`,
  REVIEW_BOUNDARY,
  GENERATED_CODE,
  SEVERITY_SCALE,
  REPORTING,
].join("\n\n");

/**
 * The six dimension ids are structure, not text: the plan and the hunting artifacts are validated against them and the
 * coverage is reported by them. A project's own criteria may say anything about what each one means, and must still
 * name every id.
 */
export function checkCriteria(text: string): string[] {
  const named = (id: string): boolean => new RegExp(`(^|[^a-z0-9-])${id}($|[^a-z0-9-])`).test(text);
  const missing = DIMENSIONS.filter((d) => !named(d.id)).map((d) => d.id);
  if (missing.length === 0) return [];
  return [`it does not name the dimension id${missing.length > 1 ? "s" : ""} ${missing.join(", ")}; the six ids are fixed, because the answers of the review are checked against them (${DIMENSIONS.map((d) => d.id).join(", ")})`];
}

/** A stage's artifact shape with its `behavior` key: the shape of every question that has a part in the stage. */
function withBehavior(shape: string, stage: QuestionStage): string {
  const parts = REVIEW_QUESTIONS.flatMap((q) => (q[stage] ? [`"${q.id}": ${q[stage]!.shape}`] : []));
  return parts.length === 0 ? shape : `${shape.slice(0, -1)}, "behavior": {${parts.join(", ")}}}`;
}

const PLAN_BASE_SHAPE = `{"summary": "what the subjects are and how you will review them", "files_read": ["every file you read in this stage, and only those"], "dimensions": [{"id": "${DIMENSIONS.map((d) => d.id).join("|")}", "files": ["workspace-relative paths to read for this dimension"], "hypotheses": ["a focused, falsifiable suspicion to test in this dimension"], "not_applicable": "optional: why the dimension needs no examination here"}]}`;
const HUNT_BASE_SHAPE = `{"summary": "...", "dimensions": [{"id": "<dimension id>", "state": "examined|pending", "reviewed_paths": ["files you actually read for it"], "checks": ["what you verified and what you found"], "reason": "required when pending: what stopped you"}], "candidates": [{"title": "...", "path": "...", "line": 12, "severity": "${SEVERITY_SHAPE}", "category": "<dimension id>", "rationale": "...", "hypothesis": "the planned hypothesis it tests", "guarantee_key": "optional: the key of the planned guarantee it breaks"}], "gaps": [{"path": "optional", "reason": "..."}]}`;
const PLAN_SHAPE = withBehavior(PLAN_BASE_SHAPE, "plan");
const HUNT_SHAPE = withBehavior(HUNT_BASE_SHAPE, "hunt");
const CHALLENGE_SHAPE = withBehavior(VERDICT_SHAPE, "challenge");
const COVERAGE_CANDIDATE_SHAPE = `{"title": "...", "path": "...", "line": 12, "severity": "${SEVERITY_SHAPE}", "category": "<dimension id>", "rationale": "..."}`;

const str = (v: unknown, max: number): string => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** What the questions vary on in this run (a direct validation call, which has no run, gets the defaults). */
function questionContext(run: Pick<ModuleRunFacts, "rigor" | "scope" | "inputs"> | undefined): QuestionContext {
  const assessment = str(run?.inputs?.assessment, 40);
  return { rigor: run?.rigor ?? "standard", incremental: run?.scope.resolution.mode === "incremental", assessment: assessment === "" ? "ordinary" : assessment };
}

/** The questions a stage asks in this run, worded for its brief (null when it asks none). */
function behaviorBrief(stage: QuestionStage, q: QuestionContext): string | null {
  const asked = REVIEW_QUESTIONS.flatMap((question) => {
    const text = question[stage]?.instructions(q) ?? null;
    return text === null ? [] : [`- ${question.id}: ${text}`];
  });
  if (asked.length === 0) return null;
  return [`Behavior questions of this stage. Answer each one under behavior.<id> of your artifact, in the shape it gives; leave out a question this list does not ask. These answers never replace the dimensions.`, ...asked].join("\n");
}

/**
 * The `behavior` key of a stage artifact: each question the stage asked, answered (with what its check kept), omitted
 * or dropped (with the problem). The problems are also pushed to the artifact's own, which stays valid whatever they
 * are. A question reads the answers of the questions before it in the same artifact through ctx.accepted[stage].
 */
function checkBehavior(stage: QuestionStage, value: Record<string, unknown>, ctx: ArtifactCheckContext, problems: string[]): BehaviorRecord {
  const q = questionContext(ctx.run);
  if (value.behavior !== undefined && value.behavior !== null && !isObj(value.behavior)) problems.push("behavior must be an object; its questions are recorded as omitted");
  const raw = isObj(value.behavior) ? value.behavior : {};
  const records: BehaviorRecord = {};
  for (const question of REVIEW_QUESTIONS) {
    const part = question[stage];
    if (!part || part.instructions(q) === null) continue;
    const answer = raw[question.id];
    if (answer === undefined || answer === null) {
      records[question.id] = { state: "omitted" };
      continue;
    }
    const own: string[] = [];
    let kept: Record<string, unknown> | null = null;
    try {
      kept = part.check(answer, { ...ctx, accepted: { ...(ctx.accepted ?? {}), [STAGE_IDS[stage]]: { behavior: records } } }, own);
    } catch (error) {
      own.push(`its check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    problems.push(...own.map((p) => `behavior.${question.id}: ${p}`));
    records[question.id] = kept
      ? { state: "answered", value: kept, ...(own.length > 0 ? { problems: own.slice(0, 20) } : {}) }
      : { state: "dropped", problem: own.join("; ").slice(0, 1000) || "the answer is malformed" };
  }
  return records;
}

interface PlanEntry {
  id: string;
  files: string[];
  hypotheses: string[];
  notApplicable: string | null;
}
interface PlanValue {
  summary: string;
  /** The files the planning context says it read (each one checked against what that context could read). */
  filesRead: string[];
  dimensions: PlanEntry[];
  behavior: BehaviorRecord;
}
interface HuntEntry {
  id: string;
  state: "examined" | "pending";
  reviewedPaths: string[];
  checks: string[];
  reason: string | null;
}
interface HuntValue {
  summary: string;
  dimensions: HuntEntry[];
  behavior: BehaviorRecord;
}

function checkPlan(value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck {
  const problems: string[] = [];
  const summary = str(value.summary, 1500);
  if (summary === "") return { ok: false, problems: ["summary is required"] };
  if (!Array.isArray(value.dimensions)) return { ok: false, problems: ["dimensions must be a list"] };
  const seenIds = new Set<string>();
  const dimensions: PlanEntry[] = [];
  for (const raw of value.dimensions) {
    const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    const id = String(rec?.id ?? "");
    if (!rec || !DIMENSION_IDS.has(id)) {
      problems.push(`a dimension entry is dropped: ${JSON.stringify(id.slice(0, 60))} is not one of the six dimensions`);
      continue;
    }
    if (seenIds.has(id)) {
      problems.push(`dimension ${id} is listed twice; the first entry counts`);
      continue;
    }
    seenIds.add(id);
    const files: string[] = [];
    for (const f of Array.isArray(rec.files) ? rec.files : []) {
      const p = typeof f === "string" ? normalizeScopePath(f) : null;
      if (p && ctx.readable(p)) files.push(p);
      else problems.push(`planned file ${JSON.stringify(String(f).slice(0, 100))} is dropped: it is not readable in this scope`);
    }
    const hypotheses = (Array.isArray(rec.hypotheses) ? rec.hypotheses : []).map((h) => str(h, 300)).filter((h) => h !== "").slice(0, 8);
    const na = str(rec.not_applicable, 300);
    dimensions.push({ id, files: [...new Set(files)], hypotheses, notApplicable: na === "" ? null : na });
  }
  // A plan names the files a dimension needs; that is not having read them. Only the files this context says it read
  // count as examined, and only those it could read: a context that read nothing (its tools refused) credits none.
  const filesRead: string[] = [];
  for (const f of Array.isArray(value.files_read) ? value.files_read : []) {
    const p = typeof f === "string" ? normalizeScopePath(f) : null;
    if (p && ctx.seen.has(p)) filesRead.push(p);
    else problems.push(`read file ${JSON.stringify(String(f).slice(0, 100))} is dropped: this context never read it`);
  }
  const accepted: PlanValue = { summary, filesRead: [...new Set(filesRead)], dimensions, behavior: checkBehavior("plan", value, ctx, problems) };
  return { ok: true, problems, value: accepted as unknown as Record<string, unknown>, examined: accepted.filesRead };
}

function checkHunt(value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck {
  const problems: string[] = [];
  const summary = str(value.summary, 1500);
  if (summary === "") return { ok: false, problems: ["summary is required"] };
  if (!Array.isArray(value.dimensions)) return { ok: false, problems: ["dimensions must be a list"] };
  const entries = new Map<string, HuntEntry>();
  const gaps: Array<{ path?: string; reason: string }> = [];
  for (const raw of value.dimensions) {
    const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    const id = String(rec?.id ?? "");
    if (!rec || !DIMENSION_IDS.has(id) || entries.has(id)) {
      problems.push(`a dimension entry is dropped: ${JSON.stringify(id.slice(0, 60))} is unknown or repeated`);
      continue;
    }
    const claimed = rec.state === "examined";
    const reviewed: string[] = [];
    for (const f of Array.isArray(rec.reviewed_paths) ? rec.reviewed_paths : []) {
      const p = typeof f === "string" ? normalizeScopePath(f) : null;
      if (p && ctx.seen.has(p)) reviewed.push(p);
      else problems.push(`${id}: reviewed path ${JSON.stringify(String(f).slice(0, 100))} is dropped: this context never read it`);
    }
    const checks = (Array.isArray(rec.checks) ? rec.checks : []).map((c) => str(c, 400)).filter((c) => c !== "").slice(0, 12);
    let reason = str(rec.reason, 400);
    let state: HuntEntry["state"] = "pending";
    if (claimed && reviewed.length > 0 && checks.length > 0) state = "examined";
    else if (claimed) {
      reason = reason || (reviewed.length === 0 ? "no file listed for it was read in this context" : "no check was reported for it");
      problems.push(`${id}: claimed examined without ${reviewed.length === 0 ? "files this context read" : "a reported check"}; it stays pending`);
    } else if (reason === "") reason = "the context did not say why it stayed pending";
    if (state === "pending") gaps.push({ reason: `${id}: ${reason}` });
    entries.set(id, { id, state, reviewedPaths: [...new Set(reviewed)], checks, reason: state === "pending" ? reason : null });
  }
  const candidates: ArtifactCandidate[] = [];
  const guaranteeKeys = new Set(plannedGuarantees(ctx.accepted).map((g) => g.key));
  for (const raw of Array.isArray(value.candidates) ? value.candidates : []) {
    const c = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    if (!c) {
      problems.push("a candidate is not an object");
      continue;
    }
    const title = str(c.title, 200);
    const p = typeof c.path === "string" ? normalizeScopePath(c.path) : null;
    const dimension = String(c.category ?? "");
    const severity = String(c.severity ?? "") as FindingSeverity;
    const rationale = str(c.rationale, 1500);
    const line = typeof c.line === "number" && Number.isInteger(c.line) && c.line >= 1 ? c.line : null;
    if (title === "" || !p || rationale === "" || !DIMENSION_IDS.has(dimension) || !FINDING_SEVERITIES.includes(severity)) {
      problems.push(`a candidate is dropped: it needs a title, a path, a rationale, a known dimension as category and a valid severity`);
      continue;
    }
    if (!ctx.seen.has(p)) {
      problems.push(`the candidate at ${p} is dropped: this context never read it`);
      continue;
    }
    if (line !== null && (ctx.lines(p) ?? Infinity) < line) {
      problems.push(`the candidate at ${p}:${line} is dropped: the file has no such line`);
      continue;
    }
    // A finding in a dimension counts as work in it only when the dimension itself was examined.
    if (entries.get(dimension)?.state !== "examined") problems.push(`the candidate at ${p} belongs to ${dimension}, which this context did not report examined; it is kept and its validation decides`);
    // A candidate may name the planned guarantee it breaks; a key the plan did not state is left out, never the candidate.
    const named = str(c.guarantee_key, 60).toLowerCase();
    if (named !== "" && !guaranteeKeys.has(named)) problems.push(`the candidate at ${p} names ${JSON.stringify(named)}, which is not a guarantee of the plan; it is kept without it`);
    const guarantee = named !== "" && guaranteeKeys.has(named) ? { guarantee_key: named } : {};
    candidates.push({ title, path: p, line, severity, category: dimension, rationale, details: { dimension, hypothesis: str(c.hypothesis, 300), ...guarantee } });
  }
  for (const g of Array.isArray(value.gaps) ? value.gaps : []) {
    const reason = str((g as Record<string, unknown> | null)?.reason, 400);
    if (reason !== "") gaps.push({ reason });
  }
  const accepted: HuntValue = { summary, dimensions: DIMENSIONS.map((d) => entries.get(d.id)).filter((e): e is HuntEntry => !!e), behavior: checkBehavior("hunt", value, ctx, problems) };
  const examined = [...new Set([...entries.values()].filter((e) => e.state === "examined").flatMap((e) => e.reviewedPaths))];
  // The variants answer names candidates by position: it is linked to them, and an affected sibling becomes its own candidate.
  const linked = linkVariants(value.candidates, candidates, accepted.behavior, problems);
  return { ok: true, problems, value: accepted as unknown as Record<string, unknown>, candidates: linked, examined, gaps };
}

/**
 * The challenge verdict: the shared verdict check (the challenge does not correct severity), with the stage's behavior
 * answers as its extra fields (kept with the candidate under details.verdict). A malformed answer is recorded, never a
 * reason to refuse the verdict.
 */
function checkChallenge(value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck {
  const asked: string[] = [];
  const behavior = checkBehavior("challenge", value, ctx, asked);
  const check = checkVerdict({ ...value, severity: undefined }, ctx, () => ({ behavior }));
  return check.ok ? { ...check, problems: asked } : check;
}

/**
 * Always applicable. In an incremental scope with a resolved baseline the host also establishes what changed (lines
 * added and removed per subject, the functions touched and their callers), so the stages review the change and what it
 * affects, not every line of the changed files.
 */
function applicability(input: ModuleApplicabilityInput): ModuleApplicability {
  const changes = reviewChanges(input);
  if (!changes) return { applicable: true };
  return {
    applicable: true,
    inputs: { reviewChanges: changes },
    record: {
      reviewChanges: {
        baseline: changes.baseline,
        changed: changes.changes.map((c) => c.path),
        removedFiles: changes.removedFiles,
        skipped: changes.skipped,
        // The line facts the attribution of a finding is checked against (core/semantic-contributor/attribution.ts); no removed text.
        subjects: changes.changes.map(({ path, change, previous_path, added_lines, changed_functions, callers }) => ({ path, change, ...(previous_path ? { previous_path } : {}), added_lines, changed_functions, callers })),
      },
    },
  };
}

/** The answers a plan gave, for the hunting brief: only the answered ones, as the host kept them. */
function answeredBehavior(behavior: BehaviorRecord | undefined): Record<string, unknown> {
  return Object.fromEntries(Object.entries(behavior ?? {}).flatMap(([id, r]) => (r.state === "answered" ? [[id, r.value]] : [])));
}

/**
 * Host facts (the scope mode, the accepted plan and what changed) and the behavior questions of the stage. The criteria
 * are the module's, not the brief's; the questions ride in the brief so that a project's own criteria never remove them.
 */
function brief(input: ModuleBriefInput): string | null {
  const changes = changesOf(input.inputs);
  const q = questionContext({ rigor: input.rigor, scope: input.scope, inputs: input.inputs });
  const join = (parts: Array<string | null>): string | null => {
    const kept = parts.filter((p): p is string => p !== null && p !== "");
    return kept.length === 0 ? null : kept.join("\n\n");
  };
  if (input.stage.id === STAGES.plan) {
    return join([
      `Scope mode: ${input.scope.resolution.mode}. The dimensions are the same in every scope mode; the scope only decides which files are subjects.`,
      changes ? changesBrief(changes) : null,
      behaviorBrief("plan", q),
    ]);
  }
  if (input.stage.id === STAGES.hunt) {
    const plan = input.accepted[STAGES.plan] as unknown as PlanValue | undefined;
    const behavior = answeredBehavior(plan?.behavior);
    return join([
      plan ? `Evidence plan from the planning stage (host-validated):\n${JSON.stringify(plan.dimensions, null, 1)}` : "There is no accepted evidence plan; decide the hypotheses yourself and say so in the summary.",
      Object.keys(behavior).length > 0 ? `Behavior the plan stated (host-validated):\n${JSON.stringify(behavior, null, 1)}` : null,
      changes ? changesBrief(changes) : null,
      behaviorBrief("hunt", q),
    ]);
  }
  if (input.stage.id === STAGES.challenge && input.candidate) {
    const key = input.candidate.details?.guarantee_key;
    const guarantee = typeof key === "string" ? plannedGuarantees(input.accepted).find((g) => g.key === key) : undefined;
    return join([
      changes ? candidateChangeBrief(changes, input.candidate.path) : null,
      guarantee ? `The guarantee the candidate is said to break (from the plan, host-validated):\n${JSON.stringify(guarantee, null, 1)}` : null,
      behaviorBrief("challenge", q),
    ]);
  }
  return null;
}

/** Every behavior answer of the review: the plan's, the hunt's and the challenge's of each candidate. */
export function behaviorRecord(input: Pick<ModuleFinalizeInput, "accepted" | "stages">): { plan: BehaviorRecord | null; hunt: BehaviorRecord | null; challenge: Record<string, BehaviorRecord> } {
  const of = (v: Record<string, unknown> | undefined): BehaviorRecord | null => (v && isObj(v.behavior) ? (v.behavior as BehaviorRecord) : null);
  const challenge: Record<string, BehaviorRecord> = {};
  for (const c of input.stages.find((s) => s.id === STAGES.challenge)?.contexts ?? []) {
    const b = c.candidate ? of(c.accepted) : null;
    if (c.candidate && b) challenge[c.candidate] = b;
  }
  return { plan: of(input.accepted[STAGES.plan]), hunt: of(input.accepted[STAGES.hunt]), challenge };
}

/** The coverage per dimension, derived only from host-validated artifacts and candidate decisions. */
export function dimensionCoverage(input: Pick<ModuleFinalizeInput, "accepted" | "candidates" | "stages">): Array<Record<string, unknown>> {
  const plan = input.accepted[STAGES.plan] as unknown as PlanValue | undefined;
  const hunt = input.accepted[STAGES.hunt] as unknown as HuntValue | undefined;
  const huntStage = input.stages.find((s) => s.id === STAGES.hunt);
  return DIMENSIONS.map((d) => {
    const planned = plan?.dimensions.find((p) => p.id === d.id);
    const reported = hunt?.dimensions.find((h) => h.id === d.id);
    const mine = input.candidates.filter((c) => (c.details as { dimension?: string } | undefined)?.dimension === d.id);
    // A dimension the plan found not applicable (with its reason) and that hunting did not examine is not work left
    // undone: it is reported as such, with the plan's reason.
    const state = reported?.state === "examined" ? "examined" : planned?.notApplicable ? "not-applicable" : "pending";
    const reason =
      state === "examined"
        ? null
        : state === "not-applicable"
          ? planned?.notApplicable ?? null
          : (reported?.reason ?? (hunt ? "the hunting context did not report this dimension" : `hunting did not finish (${huntStage?.state ?? "not run"})`));
    return {
      id: d.id,
      label: d.label,
      state,
      ...(reason ? { reason } : {}),
      planned: planned ? { files: planned.files, hypotheses: planned.hypotheses, ...(planned.notApplicable ? { notApplicable: planned.notApplicable } : {}) } : null,
      reviewedPaths: reported?.reviewedPaths ?? [],
      checks: reported?.checks ?? [],
      candidates: {
        total: mine.length,
        confirmed: mine.filter((c) => c.status === "confirmed").length,
        needsValidation: mine.filter((c) => c.status === "needs-validation").length,
        rejected: mine.filter((c) => c.status === "rejected").length,
        unresolved: mine.filter((c) => c.status === "unresolved" || c.status === "open").length,
      },
    };
  });
}

function finalize(input: ModuleFinalizeInput): ModuleFinalizeOutput {
  const dimensions = dimensionCoverage(input);
  const pending = dimensions.filter((d) => d.state === "pending");
  const doc = {
    schemaVersion: 1,
    kind: "semantic-general-review-coverage",
    method: GENERAL_REVIEW_METHOD,
    scopeMode: input.scope.resolution.mode,
    rigor: input.rigor,
    generatedAt: input.now.toISOString(),
    dimensions,
    coveragePass: coveragePassRecord(input),
  };
  const examined = dimensions.filter((d) => d.state === "examined").length;
  const answers = behaviorRecord(input);
  const behavior = { schemaVersion: 1, kind: "semantic-general-review-behavior", ...answers, hunt: settleVariants(answers.hunt, input.candidates) };
  return {
    files: [
      { path: COVERAGE_FILE, content: `${JSON.stringify(doc, null, 2)}\n` },
      { path: BEHAVIOR_FILE, content: `${JSON.stringify(behavior, null, 2)}\n` },
    ],
    gaps: pending.map((d) => ({ code: "DIMENSION_PENDING", reason: `${String(d.label)} was not examined: ${String(d.reason)}` })),
    report: { dimensions: dimensions.map((d) => ({ id: d.id, state: d.state, ...(d.reason ? { reason: d.reason } : {}) })), examined, pending: pending.length, notApplicable: dimensions.length - examined - pending.length, scopeMode: input.scope.resolution.mode },
    // A review that left a dimension unexamined is not a whole review, whatever the files it read: it never ends approved.
    ...(pending.length > 0
      ? { incompleteReason: `${pending.length} of the ${dimensions.length} review dimensions ${pending.length === 1 ? "was" : "were"} not examined (${pending.map((d) => String(d.label)).join(", ")}).` }
      : {}),
  };
}

export function generalReviewModule(): InvestigationModule {
  return {
    id: GENERAL_REVIEW_MODULE_ID,
    version: "5",
    title: "General review with evidence discipline",
    objective: OBJECTIVE,
    criteria: CRITERIA,
    checkCriteria,
    provenance: { origin: "original JGates method", dimensions: DIMENSIONS.map((d) => d.id) },
    minimum: { exploreCalls: 2, reserveCalls: 1 },
    applicability,
    // The planning and the hunting stages are given the criteria; their instructions say only what the stage does.
    stages: [
      {
        id: STAGES.plan,
        label: "Evidence planning",
        role: "explore",
        required: true,
        contexts: "once",
        receivesCriteria: true,
        instructions:
          "Plan the review before judging anything. Read the subjects enough to know what they do. State in the summary what the subjects are meant to do: the declared objective when there is one, otherwise the one you infer from the code and its tests; functional correctness is judged against it. Plan every dimension of the criteria below: list the files that must be read to examine it and one to four focused, falsifiable hypotheses (a suspicion that the code can confirm or refute), and mark a dimension not_applicable only with a reason. List in files_read every file you read in this stage, including the ones with nothing to plan for, and only those: a subject that no artifact of the review lists as read is counted as not examined, and a file you could not read is never listed. Do not report findings in this stage. Answer with the plan artifact.",
        artifact: { kind: "custom", shape: PLAN_SHAPE, validate: checkPlan },
      },
      {
        id: STAGES.hunt,
        label: "Hypothesis testing",
        role: "explore",
        required: true,
        contexts: "once",
        reportsCandidates: true,
        receivesCriteria: true,
        instructions:
          "Test the planned hypotheses against the code: read the files each dimension needs, and report a candidate (report_candidate or in the artifact) only where the code you read shows a problem, with the dimension as its category. Candidates are hypotheses that an independent challenge judges later; do not confirm them yourself. Then report every dimension of the criteria below: examined (with the files you read and what you checked) or pending (with the reason). Never mark a dimension examined for files you did not read.",
        artifact: { kind: "custom", shape: HUNT_SHAPE, validate: checkHunt },
      },
      coveragePassStage({
        looksFor: "problems in the review dimensions of the criteria (structure, correctness, tests, safety and the others the planning stage covered)",
        candidateShape: COVERAGE_CANDIDATE_SHAPE,
        category: (details) => String(details.dimension),
        details: (c, at, problems) => {
          const dimension = String(c.category ?? "");
          if (!DIMENSION_IDS.has(dimension)) {
            problems.push(`the candidate at ${at.path} is dropped: ${JSON.stringify(dimension.slice(0, 40))} is not one of the six dimensions`);
            return null;
          }
          return { dimension, hypothesis: "" };
        },
      }),
      {
        id: STAGES.challenge,
        label: "Independent challenge",
        role: "validate",
        required: true,
        contexts: "per-candidate",
        instructions:
          "You challenge one candidate that another context reported; you did not produce it and you are free to reject it. Read the code it points to and what decides it (callers, guards, tests). Confirm it only when the code you read shows the problem; reject it when the code you read shows it cannot happen (cite the guard); answer needs-validation when the files you could read do not settle it. Every confirmed or rejected verdict cites evidence you read in this context.",
        artifact: { kind: "custom", shape: CHALLENGE_SHAPE, validate: checkChallenge },
      },
    ],
    brief,
    finalize,
  };
}

/** Reads the coverage record a run wrote (null when the run has none). */
export function readDimensionCoverage(runDir: string): Array<Record<string, unknown>> | null {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(runDir, COVERAGE_FILE), "utf8")) as { dimensions?: Array<Record<string, unknown>> };
    return Array.isArray(doc.dimensions) ? doc.dimensions : null;
  } catch {
    return null;
  }
}
