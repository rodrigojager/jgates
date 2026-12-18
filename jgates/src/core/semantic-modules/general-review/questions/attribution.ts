// Question `attribution`: in a review of a change against its base, the challenge says what it judges the change did to
// its candidate (introduced, worsened, newly reachable, inherited, moved, indeterminate or a preference), the
// precondition the change altered when there is one, and the path from the changed code to the finding through
// locations it read. It is a claim, never a fact: the host checks it against what it knows of the change
// (core/semantic-contributor/attribution.ts) and records it as inferred unless a test attempt or a measurement settles it.
// The question never decides the verdict, and it is asked only when the scope reviews a change against a baseline.
import type { ArtifactCheckContext } from "../../../semantic-executor/index.js";
import { ATTRIBUTION_QUESTION_ID, ATTRIBUTIONS, type Attribution, type AttributionClaim, type AttributionStep } from "../../../semantic-contributor/attribution.js";
import { isObj, list, str } from "../../complementary/shared.js";
import { optionalText, readRef } from "./routes.js";
import type { QuestionContext, ReviewQuestion } from "./types.js";

export { ATTRIBUTION_QUESTION_ID } from "../../../semantic-contributor/attribution.js";
const MAX_PATH = 8;

function checkAttribution(raw: unknown, ctx: ArtifactCheckContext, problems: string[]): Record<string, unknown> | null {
  if (!isObj(raw)) {
    problems.push("the attribution must be an object");
    return null;
  }
  const claim = str(raw.claim, 40).toLowerCase() as Attribution;
  if (!ATTRIBUTIONS.includes(claim)) {
    problems.push(`the attribution is dropped: claim must be one of ${ATTRIBUTIONS.join(", ")}`);
    return null;
  }
  const path: AttributionStep[] = [];
  for (const e of list(raw.path)) {
    const ref = readRef(e, ctx, problems, "attribution path");
    if (ref === false) continue;
    // A step is a line: the host checks it against the changed lines.
    if (ref.line === null) {
      problems.push(`attribution path: ${ref.path} needs the line`);
      continue;
    }
    if (path.length >= MAX_PATH) {
      problems.push(`attribution path: at most ${MAX_PATH} locations`);
      break;
    }
    path.push({ path: ref.path, line: ref.line });
  }
  const value: AttributionClaim = { claim, changed_precondition: optionalText(raw.changed_precondition, 400), path };
  return value as unknown as Record<string, unknown>;
}

const SHAPE = `{"claim": "${ATTRIBUTIONS.join("|")}", "changed_precondition": "the condition the change altered, or null", "path": [{"path": "a file you read", "line": 12}]}`;

export const ATTRIBUTION_QUESTION: ReviewQuestion = {
  id: ATTRIBUTION_QUESTION_ID,
  challenge: {
    shape: SHAPE,
    instructions: (q: QuestionContext) =>
      !q.incremental
        ? null
        : [
            "Say what the change did to this candidate, apart from its severity: introduced (the changed lines cause it), worsened (an existing limit is exceeded further), newly-reachable (a new or changed caller or precondition exposes an older failure), inherited (it fails the same way without the change), moved (the code was only relocated), indeterminate (you cannot tell), or preference (no defect, optional advice).",
            "Name the precondition the change altered when there is one, and the path from the changed code to the candidate as locations you read, each with its line.",
            "This is a claim: the host checks it against the lines that changed and against any test run on both ends, and a claim of introduced for code the change neither touched nor reaches is recorded as indeterminate.",
          ].join(" "),
    check: checkAttribution,
  },
};
