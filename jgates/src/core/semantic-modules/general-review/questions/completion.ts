// Question `completion`: the point where the work a guarantee is about actually finishes. Hunting names, per operation,
// the signals the code gives at each stage it reaches (created, dispatched, accepted, executed, completed, durable),
// each at the file and line where it is given, and the stage the operation promises to its caller. A success indicator
// given before that stage is recorded as premature, and the recovery a caller has when the work fails after it was
// accepted (or none) is recorded beside it. An API that promises only admission is held to admission: an acknowledgement
// with that documented narrow meaning is valid, never a premature success. Every path and line an entry cites was read
// by the hunting context, or the entry is dropped with the problem. An entry describes how the review read the code; it
// does not prove that the work completes or fails.
import type { ArtifactCheckContext } from "../../../semantic-executor/index.js";
import { isObj, list, str } from "../../complementary/shared.js";
import { checkPathEntries, optionalText, PATH_ENTRY_LIMIT, readRef, type PathRef } from "./routes.js";
import type { QuestionContext, ReviewQuestion } from "./types.js";

export const COMPLETION_QUESTION_ID = "completion";
/** The stages of an operation, in the order it reaches them. */
export const COMPLETION_STAGES = ["created", "dispatched", "accepted", "executed", "completed", "durable"] as const;
export type CompletionStage = (typeof COMPLETION_STAGES)[number];

export interface CompletionEntry {
  key: string;
  guarantee_key: string;
  points: Array<{ stage: CompletionStage; signal: string } & PathRef>;
  /** The stage the operation promises its caller (one of COMPLETION_STAGES). */
  promised: CompletionStage;
  /** The success indicator given before the promised stage; null when none is. */
  premature: string | null;
  /** What a caller can do when the work fails after acceptance; null when the code offers nothing. */
  recovery: string | null;
}

const MAX_POINTS = 8;

function checkCompletion(item: Record<string, unknown>, head: { key: string; guarantee_key: string }, where: string, ctx: ArtifactCheckContext, problems: string[]): CompletionEntry | null {
  const promised = String(item.promised ?? "") as CompletionStage;
  if (!COMPLETION_STAGES.includes(promised)) {
    problems.push(`${where} is dropped: promised must be one of ${COMPLETION_STAGES.join(", ")}`);
    return null;
  }
  const points: CompletionEntry["points"] = [];
  for (const p of list(item.points)) {
    const stage = isObj(p) ? (String(p.stage ?? "") as CompletionStage) : ("" as CompletionStage);
    const signal = isObj(p) ? str(p.signal, 300) : "";
    if (!COMPLETION_STAGES.includes(stage) || signal === "") {
      problems.push(`${where} is dropped: every point needs a stage (${COMPLETION_STAGES.join(", ")}) and the signal given there`);
      return null;
    }
    const ref = readRef(p, ctx, problems, `${where} ${stage} point`);
    if (ref === false) {
      problems.push(`${where} is dropped: a point cites code this context did not read`);
      return null;
    }
    points.push({ stage, signal, ...ref });
  }
  if (points.length === 0) {
    problems.push(`${where} is dropped: it needs at least one point`);
    return null;
  }
  if (points.length > MAX_POINTS) {
    problems.push(`${where} is dropped: at most ${MAX_POINTS} points`);
    return null;
  }
  return { ...head, points, promised, premature: optionalText(item.premature, 400), recovery: optionalText(item.recovery, 400) };
}

const SHAPE = `{"entries": [{"key": "short-kebab-case-key", "guarantee_key": "<a key of the plan>", "points": [{"stage": "${COMPLETION_STAGES.join("|")}", "signal": "the return value, event or error given there", "path": "a file you read", "line": 12}], "promised": "<the stage the caller is promised>", "premature": "optional: the success indicator given before that stage", "recovery": "optional: what a caller can do when the work fails after acceptance"}]}`;

export const COMPLETION_QUESTION: ReviewQuestion = {
  id: COMPLETION_QUESTION_ID,
  hunt: {
    shape: SHAPE,
    instructions: (q: QuestionContext) =>
      [
        `For the guarantees of the plan about work that does not finish at once (at most ${PATH_ENTRY_LIMIT[q.rigor]} entries), name the stages the code distinguishes (${COMPLETION_STAGES.join(", ")}) where they are relevant, each with the signal, return value or error given there and its file and line.`,
        "Say which stage the operation promises its caller. Check refusal, partial success and an ambiguous timeout: a success indicator given before the promised stage is premature, and an accepted operation that can still fail needs a recovery (write it, or leave recovery out when the code offers none).",
        "Do not ask durable completion of an API that promises only admission: an acknowledgement with that documented narrow meaning is valid.",
      ].join(" "),
    check: (raw, ctx, problems) => checkPathEntries<CompletionEntry>(raw, ctx, problems, "completion point", (item, head, where) => checkCompletion(item, head, where, ctx, problems)),
  },
};
