// Question `guarantee`: what a changed behavior promises, stated so that the code can prove it wrong. The plan states
// one guarantee per behavior (who acts, on what trigger, from which state, the transition and the outcome a caller can
// observe, what must never happen) with where the expectation comes from: an explicit contract, a test, or the
// reviewer's own inference, kept apart because an inferred promise is the weakest. A contract that admits two readings
// is recorded as uncertain instead of picking one. The plan also states a concrete counterexample and what evidence
// would refute the guarantee. Hunting says for each guarantee whether the path it read is clean, shows an issue or lacks
// the evidence, and each candidate may name the guarantee it breaks. The challenge says whether the candidate's
// guarantee is violated, upheld or still uncertain after its own reading.
import type { ArtifactCheckContext } from "../../../semantic-executor/index.js";
import { isObj, list, seenRef, str } from "../../complementary/shared.js";
import { STAGE_IDS, type QuestionContext, type QuestionRecord, type ReviewQuestion } from "./types.js";

export const GUARANTEE_QUESTION_ID = "guarantee";
export const GUARANTEE_SOURCES = ["contract", "test", "inference"] as const;
export type GuaranteeSource = (typeof GUARANTEE_SOURCES)[number];
export const HUNT_RESULTS = ["clean", "issue", "missing-evidence"] as const;
export type HuntResult = (typeof HUNT_RESULTS)[number];
export const CHALLENGE_OUTCOMES = ["violated", "upheld", "uncertain"] as const;
export type ChallengeOutcome = (typeof CHALLENGE_OUTCOMES)[number];

export interface Guarantee {
  key: string;
  actor: string;
  trigger: string;
  prior_state: string;
  transition: string;
  outcome: string;
  forbidden: string;
  source: GuaranteeSource;
  /** Where the expectation is written (required for a contract or a test); a file and line this context read. */
  source_ref: { path: string; line: number | null } | null;
  counterexample: string;
  refuted_by: string;
  /** Set when the source admits more than one reading: what is ambiguous. */
  uncertainty: string | null;
}

/** How many guarantees a plan may state: enough to follow the change, never one per line. */
const LIMIT = { quick: 3, standard: 6, deep: 10 } as const;
const KEY = /^[a-z0-9][a-z0-9-]{0,59}$/;

const PLAN_SHAPE = `{"guarantees": [{"key": "short-kebab-case-key", "actor": "who or what acts", "trigger": "the call, event or input", "prior_state": "the state before", "transition": "the expected change", "outcome": "what a caller can observe", "forbidden": "what must never happen", "source": "${GUARANTEE_SOURCES.join("|")}", "source_ref": {"path": "where the expectation is written", "line": 12}, "uncertainty": "optional: why the source admits more than one reading", "counterexample": "a concrete run that would break it", "refuted_by": "the evidence that would show it does not hold"}]}`;
const HUNT_SHAPE = `{"results": [{"guarantee_key": "<a key of the plan>", "result": "${HUNT_RESULTS.join("|")}", "note": "one sentence", "ref": {"path": "a file you read", "line": 12}}]}`;
const CHALLENGE_SHAPE = `{"guarantee_key": "<the key the brief names>", "outcome": "${CHALLENGE_OUTCOMES.join("|")}", "reason": "one or two sentences"}`;

/** The guarantees a plan stated, from the accepted planning artifact (empty when it answered none). */
export function plannedGuarantees(accepted: Readonly<Record<string, Record<string, unknown>>> | undefined): Guarantee[] {
  const record = (accepted?.[STAGE_IDS.plan]?.behavior as Record<string, QuestionRecord> | undefined)?.[GUARANTEE_QUESTION_ID];
  if (!record || record.state !== "answered") return [];
  return list(record.value.guarantees).filter(isObj) as unknown as Guarantee[];
}

function checkRef(raw: unknown, ctx: ArtifactCheckContext, problems: string[], where: string): { path: string; line: number | null } | null | false {
  if (raw === undefined || raw === null) return null;
  if (!isObj(raw)) {
    problems.push(`${where}: a reference must be an object with a path and a line`);
    return false;
  }
  return seenRef(raw.path, raw.line, ctx, problems, where) ?? false;
}

function checkPlan(raw: unknown, ctx: ArtifactCheckContext, problems: string[]): Record<string, unknown> | null {
  if (!isObj(raw) || !Array.isArray(raw.guarantees)) {
    problems.push("guarantees must be a list");
    return null;
  }
  const limit = LIMIT[ctx.run?.rigor ?? "standard"];
  const out: Guarantee[] = [];
  for (const item of raw.guarantees) {
    if (!isObj(item)) {
      problems.push("a guarantee is not an object");
      continue;
    }
    const key = str(item.key, 60).toLowerCase();
    const where = `guarantee ${JSON.stringify(key)}`;
    if (!KEY.test(key)) {
      problems.push(`a guarantee is dropped: ${JSON.stringify(key)} is not a short kebab-case key`);
      continue;
    }
    if (out.some((g) => g.key === key)) {
      problems.push(`${where} is stated twice; the first one counts`);
      continue;
    }
    const text = {
      actor: str(item.actor, 200),
      trigger: str(item.trigger, 300),
      prior_state: str(item.prior_state, 300),
      transition: str(item.transition, 400),
      outcome: str(item.outcome, 400),
      forbidden: str(item.forbidden, 400),
      counterexample: str(item.counterexample, 500),
      refuted_by: str(item.refuted_by, 500),
    };
    const missing = Object.entries(text).filter(([, v]) => v === "").map(([k]) => k);
    if (missing.length > 0) {
      problems.push(`${where} is dropped: it needs ${missing.join(", ")}`);
      continue;
    }
    const source = String(item.source ?? "") as GuaranteeSource;
    if (!GUARANTEE_SOURCES.includes(source)) {
      problems.push(`${where} is dropped: source must be one of ${GUARANTEE_SOURCES.join(", ")}`);
      continue;
    }
    const ref = checkRef(item.source_ref, ctx, problems, `${where} source_ref`);
    if (ref === false) continue;
    if (ref === null && source !== "inference") {
      problems.push(`${where} is dropped: a ${source} source needs the file and line where it is written`);
      continue;
    }
    const uncertainty = str(item.uncertainty, 400);
    if (out.length >= limit) {
      problems.push(`${where} is dropped: this rigor keeps at most ${limit} guarantees`);
      continue;
    }
    out.push({ key, ...text, source, source_ref: ref, uncertainty: uncertainty === "" ? null : uncertainty });
  }
  if (out.length === 0) {
    problems.push("no guarantee is usable");
    return null;
  }
  return { guarantees: out };
}

function checkHunt(raw: unknown, ctx: ArtifactCheckContext, problems: string[]): Record<string, unknown> | null {
  if (!isObj(raw) || !Array.isArray(raw.results)) {
    problems.push("results must be a list");
    return null;
  }
  const keys = new Set(plannedGuarantees(ctx.accepted).map((g) => g.key));
  const out: Array<{ guarantee_key: string; result: HuntResult; note: string; ref: { path: string; line: number | null } | null }> = [];
  for (const item of raw.results) {
    if (!isObj(item)) {
      problems.push("a result is not an object");
      continue;
    }
    const key = str(item.guarantee_key, 60).toLowerCase();
    if (!keys.has(key)) {
      problems.push(`a result is dropped: ${JSON.stringify(key)} is not a guarantee of the plan`);
      continue;
    }
    if (out.some((r) => r.guarantee_key === key)) {
      problems.push(`the result of ${key} is given twice; the first one counts`);
      continue;
    }
    const result = String(item.result ?? "") as HuntResult;
    const note = str(item.note, 400);
    if (!HUNT_RESULTS.includes(result) || note === "") {
      problems.push(`the result of ${key} is dropped: it needs a result (${HUNT_RESULTS.join(", ")}) and a note`);
      continue;
    }
    const ref = checkRef(item.ref, ctx, problems, `the result of ${key}`);
    if (ref === false) continue;
    out.push({ guarantee_key: key, result, note, ref });
  }
  if (out.length === 0) {
    problems.push("no result names a guarantee of the plan");
    return null;
  }
  return { results: out };
}

function checkChallenge(raw: unknown, ctx: ArtifactCheckContext, problems: string[]): Record<string, unknown> | null {
  if (!isObj(raw)) {
    problems.push("the answer must be an object");
    return null;
  }
  const expected = typeof ctx.candidate?.details?.guarantee_key === "string" ? ctx.candidate.details.guarantee_key : null;
  const key = str(raw.guarantee_key, 60).toLowerCase();
  if (expected === null) {
    problems.push("the candidate names no guarantee");
    return null;
  }
  if (key !== expected) {
    problems.push(`guarantee_key must be ${expected}`);
    return null;
  }
  const outcome = String(raw.outcome ?? "") as ChallengeOutcome;
  const reason = str(raw.reason, 600);
  if (!CHALLENGE_OUTCOMES.includes(outcome) || reason === "") {
    problems.push(`it needs an outcome (${CHALLENGE_OUTCOMES.join(", ")}) and a reason`);
    return null;
  }
  return { guarantee_key: key, outcome, reason };
}

const sources = "contract (a documented promise: a doc comment, an interface or API description, a specification the repository holds), test (an assertion of a test), or inference (what you conclude from the code and its names alone)";

export const GUARANTEE_QUESTION: ReviewQuestion = {
  id: GUARANTEE_QUESTION_ID,
  plan: {
    shape: PLAN_SHAPE,
    instructions: (q: QuestionContext) =>
      [
        `State what ${q.incremental ? "each behavior the change alters" : "each main behavior of the subjects"} promises, as a guarantee the code can prove wrong (at most ${LIMIT[q.rigor]}, the ones that matter most).`,
        "Name who acts, the trigger, the state before, the expected transition, the outcome a caller can observe and the effect that must never happen.",
        `Say where the expectation comes from: ${sources}. Two calls that look alike can promise different things (one only that work was accepted, another that it finished), so read the promise of each one instead of assuming it.`,
        "A contract or test source cites the file and line where it is written. When the source admits more than one reading, state the reading you test and say in uncertainty what is ambiguous; never choose silently.",
        "Give a concrete counterexample (a run that would break the guarantee) and the evidence that would refute it. A guarantee is a hypothesis to test, not a finding.",
      ].join(" "),
    check: checkPlan,
  },
  hunt: {
    shape: HUNT_SHAPE,
    instructions: () =>
      "For each guarantee of the plan, say what the code you read shows: clean (the path you followed keeps it), issue (a candidate breaks it) or missing-evidence (what you could read does not settle it), with one sentence and, when you can, the file and line. A candidate that breaks a guarantee names it in guarantee_key.",
    check: checkHunt,
  },
  challenge: {
    shape: CHALLENGE_SHAPE,
    instructions: () =>
      "When the brief names the guarantee the candidate is said to break, try its counterexample against the code you read and say whether the guarantee is violated, upheld or still uncertain, with the reason. When the brief names none, leave this answer out.",
    check: checkChallenge,
  },
};
