// The behavioral questions of the general review: each one asks something of the planning, the hunting and the
// challenge stages, and checks the answer of each. A question lives in its own file and is added to REVIEW_QUESTIONS
// (questions/index.ts) with one line; the module composes the shape, the brief and the check of every stage from them.
//
// An answer is recorded under the stage artifact's `behavior` key, by question id, as answered, omitted (asked, no
// answer) or dropped (malformed, with the problem). A question never makes an artifact invalid: the six dimensions stay
// the only thing that decides whether a review is complete.
import type { ArtifactCheckContext } from "../../../semantic-executor/index.js";
import type { SemanticRigor } from "../../../semantic-scope/index.js";

/** The stages a question may ask something of, by their part name. */
export const STAGE_IDS = { plan: "evidence-planning", hunt: "hunting", challenge: "challenge" } as const;

/** What a question may vary on in one run. */
export interface QuestionContext {
  rigor: SemanticRigor;
  /** The scope reviews a change against a baseline. */
  incremental: boolean;
  /** The kind of assessment the run makes (the run option `assessment`; "ordinary" when the run does not set it). */
  assessment: string;
}

export interface QuestionPart {
  /** The JSON shape of the answer, shown to the model under `behavior.<id>`. */
  shape: string;
  /** What the stage is asked; null: the part is not asked in this run. */
  instructions(ctx: QuestionContext): string | null;
  /** The accepted answer; null drops it, with the reason pushed to `problems`. */
  check(raw: unknown, ctx: ArtifactCheckContext, problems: string[]): Record<string, unknown> | null;
}

export interface ReviewQuestion {
  id: string;
  plan?: QuestionPart;
  hunt?: QuestionPart;
  challenge?: QuestionPart;
}

export type QuestionStage = "plan" | "hunt" | "challenge";

/** How one question was answered in one context. */
export type QuestionRecord =
  | { state: "answered"; value: Record<string, unknown>; /** Parts of the answer its check left out. */ problems?: string[] }
  | { state: "omitted" }
  | { state: "dropped"; problem: string };

/** The `behavior` key of a stage artifact: one record per question the stage asked. */
export type BehaviorRecord = Record<string, QuestionRecord>;
