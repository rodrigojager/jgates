// Question `revisit`: the second look of a Deep review. Inside the same hunting context and its turn limit, the hunt
// takes the highest-impact path it first judged clean whose premise can be contested, changes one assumption (ordering,
// ownership, caller or failure timing), and records the initial premise, the changed assumption, the evidence it read
// and the revised conclusion. It adds no call, no context and no stage: it is asked only at Deep rigor, and at the other
// rigors the question is not asked at all. When no path is eligible, the answer says why. When the hunt ends without it,
// the question is recorded as omitted, which is what happened; no budget reason is invented for it.
//
// `of` names the key of an entry the same artifact recorded under routes, completion, lifetime or traces; a revisit of
// anything else is dropped. Every location it cites was read by the hunting context.
import { DEFAULT_TURNS } from "../../../semantic-executor/budget.js";
import type { ArtifactCheckContext } from "../../../semantic-executor/index.js";
import { isObj, list, str } from "../../complementary/shared.js";
import { readRef, type PathRef } from "./routes.js";
import { STAGE_IDS, type QuestionContext, type ReviewQuestion } from "./types.js";

export const REVISIT_QUESTION_ID = "revisit";
/** The questions whose entries a second look may revisit (each answered before this one in the same artifact). */
export const REVISITABLE = ["routes", "completion", "lifetime", "traces"] as const;
export const REVISIT_CHANGES = ["ordering", "ownership", "caller", "failure-timing"] as const;
export type RevisitChange = (typeof REVISIT_CHANGES)[number];
export const REVISIT_CONCLUSIONS = ["still-clean", "defect", "undecided"] as const;
export type RevisitConclusion = (typeof REVISIT_CONCLUSIONS)[number];

export type RevisitAnswer =
  | { of: string; premise: string; changed: RevisitChange; evidence: PathRef[]; conclusion: RevisitConclusion; reason: string }
  | { none: "no-eligible-path"; reason: string };

/** The turns of the hunting context at Deep rigor, and the share the second look keeps of them. */
const DEEP_TURNS = DEFAULT_TURNS.explore.deep;
const KEPT_TURNS = Math.max(2, Math.floor(DEEP_TURNS / 5));
const MAX_EVIDENCE = 8;

/** The keys of the entries this artifact recorded under the revisitable questions. */
function recordedKeys(ctx: ArtifactCheckContext): Set<string> {
  const hunt = ctx.accepted?.[STAGE_IDS.hunt];
  const behavior = hunt && isObj(hunt.behavior) ? hunt.behavior : {};
  const keys = new Set<string>();
  for (const id of REVISITABLE) {
    const record = behavior[id];
    if (!isObj(record) || record.state !== "answered" || !isObj(record.value)) continue;
    for (const e of list(record.value.entries)) if (isObj(e) && typeof e.key === "string") keys.add(e.key);
  }
  return keys;
}

function checkRevisit(raw: unknown, ctx: ArtifactCheckContext, problems: string[]): Record<string, unknown> | null {
  if (!isObj(raw)) {
    problems.push("the second look must be an object");
    return null;
  }
  const reason = str(raw.reason, 600);
  if (reason === "") {
    problems.push("the second look needs its reason");
    return null;
  }
  if (raw.none !== undefined) {
    if (raw.none !== "no-eligible-path") {
      problems.push('none must be "no-eligible-path"');
      return null;
    }
    return { none: "no-eligible-path", reason };
  }
  const of = str(raw.of, 60).toLowerCase();
  if (!recordedKeys(ctx).has(of)) {
    problems.push(`the second look is dropped: ${JSON.stringify(of)} is not the key of an entry recorded under ${REVISITABLE.join(", ")}`);
    return null;
  }
  const premise = str(raw.premise, 600);
  const changed = String(raw.changed ?? "") as RevisitChange;
  const conclusion = String(raw.conclusion ?? "") as RevisitConclusion;
  if (premise === "" || !REVISIT_CHANGES.includes(changed) || !REVISIT_CONCLUSIONS.includes(conclusion)) {
    problems.push(`the second look is dropped: it needs the premise, what changed (${REVISIT_CHANGES.join(", ")}) and the conclusion (${REVISIT_CONCLUSIONS.join(", ")})`);
    return null;
  }
  const evidence: PathRef[] = [];
  for (const e of list(raw.evidence)) {
    const ref = readRef(e, ctx, problems, "second look evidence");
    if (ref === false) continue;
    if (evidence.length >= MAX_EVIDENCE) {
      problems.push(`second look evidence: at most ${MAX_EVIDENCE} locations`);
      break;
    }
    evidence.push(ref);
  }
  // A conclusion either way rests on code read in this context; only an undecided one may have none.
  if (evidence.length === 0 && conclusion !== "undecided") {
    problems.push(`the second look is dropped: a ${conclusion} conclusion needs evidence this context read`);
    return null;
  }
  return { of, premise, changed, evidence, conclusion, reason };
}

const SHAPE = `{"of": "<the key of a routes, completion, lifetime or traces entry>", "premise": "why the path first looked clean", "changed": "${REVISIT_CHANGES.join("|")}", "evidence": [{"path": "a file you read", "line": 12}], "conclusion": "${REVISIT_CONCLUSIONS.join("|")}", "reason": "one or two sentences"} or {"none": "no-eligible-path", "reason": "why no path qualifies"}`;

export const REVISIT_QUESTION: ReviewQuestion = {
  id: REVISIT_QUESTION_ID,
  hunt: {
    shape: SHAPE,
    instructions: (q: QuestionContext) =>
      q.rigor !== "deep"
        ? null
        : [
            `Second look, inside this context: keep about the last ${KEPT_TURNS} of its ${DEEP_TURNS} turns for it.`,
            `Take the highest-impact path you recorded under ${REVISITABLE.join(", ")} that you first judged clean and whose premise can be contested, and name it by its key in of.`,
            `Change one assumption (${REVISIT_CHANGES.join(", ")}): for example, an admission guard can be clean while a cleanup that runs later is not. Re-read what decides it and record the initial premise, what you changed, the locations you read and the revised conclusion.`,
            "When no recorded path is clean with a contestable premise, answer none with the reason. Do not start a second review: this look stays within the paths you already followed.",
          ].join(" "),
    check: checkRevisit,
  },
};
