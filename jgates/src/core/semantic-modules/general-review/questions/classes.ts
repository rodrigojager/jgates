// Question `classes`: which kinds of failure are worth pursuing for each guarantee of the plan. The plan picks from nine
// classes, per guarantee, the ones that fit what it promises (a pure conversion and a queue do not fail the same way),
// with a short reason, and records the meaningful omissions: a class that does not fit (not-relevant), one that fits
// but that the review cannot pursue with what it can read or run (unsupported), and one that fits and was left
// unexamined (not-examined) are three different records. A selected class is a hypothesis to test, never a finding;
// the classes are chosen per guarantee, never crossed with every file and phase.
import type { ArtifactCheckContext } from "../../../semantic-executor/index.js";
import { isObj, list, str } from "../../complementary/shared.js";
import { plannedGuarantees } from "./guarantee.js";
import { STAGE_IDS, type QuestionRecord, type ReviewQuestion } from "./types.js";

export const CLASSES_QUESTION_ID = "classes";

/** The nine failure classes: what to pursue and a control that would show it. */
export const FAILURE_CLASSES = [
  { id: "inputs-outputs", question: "do absence, conversions, limits and capacity still hold after encoding and decoding?", control: "measure the value on both sides of serialization" },
  { id: "identity-lifetime", question: "can an earlier owner still affect an identity that was reused?", control: "reopen with the same id under a different owner" },
  { id: "concurrency-ordering", question: "can work that finishes late replace a newer result?", control: "complete B before A and compare the final state" },
  { id: "completion-recovery", question: "can a partial failure leave work pending forever?", control: "fail halfway through, then start unrelated work" },
  { id: "retry-duplication", question: "is the outcome known before a retry is made?", control: "lose the acknowledgement after the effect was applied" },
  { id: "authority-trust", question: "is the permission still valid when the effect happens?", control: "change the owner while the work is pending" },
  { id: "entry-points", question: "can another route override an action that was accepted?", control: "compare keyboard, pointer and programmatic triggers where they exist" },
  { id: "compatibility-evolution", question: "can older and newer producers and consumers work side by side?", control: "load an older record, write a newer one and check the supported rollback" },
  { id: "delivery-evidence", question: "does the artifact that ships hold the behavior that was tested?", control: "compare the tested revision with the identity of the package" },
] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number]["id"];
const CLASS_IDS: readonly string[] = FAILURE_CLASSES.map((c) => c.id);
export const OMISSION_KINDS = ["not-relevant", "unsupported", "not-examined"] as const;
export type OmissionKind = (typeof OMISSION_KINDS)[number];

/** The most classes selected for one guarantee: the few that fit, not all nine. */
const MAX_SELECTED = 4;

export interface ClassSelection {
  guarantee_key: string;
  selected: Array<{ class: FailureClass; reason: string }>;
  omitted: Array<{ class: FailureClass; reason: string; kind: OmissionKind }>;
}

const PLAN_SHAPE = `{"selections": [{"guarantee_key": "<a key of the guarantees above>", "selected": [{"class": "<class id>", "reason": "why it fits"}], "omitted": [{"class": "<class id>", "reason": "why", "kind": "${OMISSION_KINDS.join("|")}"}]}]}`;

function checkPlan(raw: unknown, ctx: ArtifactCheckContext, problems: string[]): Record<string, unknown> | null {
  if (!isObj(raw) || !Array.isArray(raw.selections)) {
    problems.push("selections must be a list");
    return null;
  }
  // The guarantees of the same planning artifact (the module checks them first and gives them here).
  const keys = new Set(plannedGuarantees(ctx.accepted).map((g) => g.key));
  const out: ClassSelection[] = [];
  for (const item of raw.selections) {
    if (!isObj(item)) {
      problems.push("a selection is not an object");
      continue;
    }
    const key = str(item.guarantee_key, 60).toLowerCase();
    if (!keys.has(key)) {
      problems.push(`a selection is dropped: ${JSON.stringify(key)} is not a guarantee of this plan`);
      continue;
    }
    if (out.some((s) => s.guarantee_key === key)) {
      problems.push(`the classes of ${key} are given twice; the first selection counts`);
      continue;
    }
    const used = new Set<string>();
    const selected: ClassSelection["selected"] = [];
    for (const s of list(item.selected)) {
      const cls = isObj(s) ? String(s.class ?? "") : "";
      const reason = isObj(s) ? str(s.reason, 300) : "";
      if (!CLASS_IDS.includes(cls) || reason === "" || used.has(cls)) {
        problems.push(`${key}: a selected class is dropped: it needs one of the nine class ids, once, with a reason`);
        continue;
      }
      if (selected.length >= MAX_SELECTED) {
        problems.push(`${key}: ${cls} is dropped: at most ${MAX_SELECTED} classes are selected for one guarantee`);
        continue;
      }
      used.add(cls);
      selected.push({ class: cls as FailureClass, reason });
    }
    const omitted: ClassSelection["omitted"] = [];
    for (const o of list(item.omitted)) {
      const cls = isObj(o) ? String(o.class ?? "") : "";
      const reason = isObj(o) ? str(o.reason, 300) : "";
      const kind = isObj(o) ? (String(o.kind ?? "") as OmissionKind) : ("" as OmissionKind);
      if (!CLASS_IDS.includes(cls) || reason === "" || !OMISSION_KINDS.includes(kind) || used.has(cls)) {
        problems.push(`${key}: an omitted class is dropped: it needs a class id not selected or omitted already, a reason and a kind (${OMISSION_KINDS.join(", ")})`);
        continue;
      }
      used.add(cls);
      omitted.push({ class: cls as FailureClass, reason, kind });
    }
    if (selected.length === 0 && omitted.length === 0) {
      problems.push(`the classes of ${key} are dropped: nothing usable was selected or omitted`);
      continue;
    }
    out.push({ guarantee_key: key, selected, omitted });
  }
  if (out.length === 0) {
    problems.push("no selection names a guarantee of this plan");
    return null;
  }
  return { selections: out };
}

/** The class selections a plan made, from the accepted planning artifact (empty when it answered none). */
export function plannedClasses(accepted: Readonly<Record<string, Record<string, unknown>>> | undefined): ClassSelection[] {
  const record = (accepted?.[STAGE_IDS.plan]?.behavior as Record<string, QuestionRecord> | undefined)?.[CLASSES_QUESTION_ID];
  if (!record || record.state !== "answered") return [];
  return list(record.value.selections).filter(isObj) as unknown as ClassSelection[];
}

const table = FAILURE_CLASSES.map((c) => `- ${c.id}: ${c.question} (a control: ${c.control})`).join("\n");

export const CLASSES_QUESTION: ReviewQuestion = {
  id: CLASSES_QUESTION_ID,
  plan: {
    shape: PLAN_SHAPE,
    instructions: () =>
      [
        `For each guarantee you stated, select the failure classes that fit what it promises (at most ${MAX_SELECTED}), each with a short reason, and turn each one into a hypothesis of the dimension it belongs to. Record a meaningful omission with its kind: not-relevant (the class cannot apply to this behavior), unsupported (it applies, but nothing this review can read or run could show it) or not-examined (it applies and stays open). Choose per guarantee; never cross every class with every file. A selected class is a question to pursue, never a finding.`,
        `The nine classes:\n${table}`,
      ].join("\n"),
    check: checkPlan,
  },
};
