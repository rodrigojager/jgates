// Question `controls`: the challenge pairs the failing scenario of its candidate with the cases a correct fix must keep.
// It records the trigger, the expected outcome and the actual behavior (observed in code it read, or inferred) apart from
// each other, then, where relevant, a valid neighbour (a nearby valid case and whether the code keeps it, with the
// locations it read), the boundary case, an operation the defect leaves unaffected and the recovery after the failure,
// and the evidence it could not establish. A fix that refuses everything passes the failing case and breaks every valid
// one: the valid neighbour is the positive control that shows it.
//
// Controls are recorded and shown; they never decide the verdict. A verdict without a valid neighbour stands and lists
// it under missing (its proof reads weaker). A neighbour said to hold rests on locations this context read, or it is
// dropped to missing with the problem. The general review writes no test: its controls reach one only when the
// reproduction method reproduces the finding, whose brief carries them (core/semantic-modules/reproduction).
import type { ArtifactCheckContext } from "../../../semantic-executor/index.js";
import { CONTROL_ACTUAL_KINDS, controlsFrom, NO_VALID_NEIGHBOUR, type ControlActualKind, type Controls } from "../../../semantic-evidence/controls.js";
import { isObj, list, str, strings } from "../../complementary/shared.js";
import { optionalText, readRef, type PathRef } from "./routes.js";
import type { ReviewQuestion } from "./types.js";

export const CONTROLS_QUESTION_ID = "controls";
const MAX_EVIDENCE = 6;
const MAX_MISSING = 6;

/** One optional control: null when absent; null with a problem when malformed. */
function optionalCase<K extends string, B extends string>(raw: unknown, name: string, key: K, flag: B, problems: string[]): ({ [P in K]: string } & { [P in B]: boolean }) | null {
  if (raw === undefined || raw === null) return null;
  const value = isObj(raw) ? optionalText(raw[key], 400) : null;
  if (!isObj(raw) || value === null || typeof raw[flag] !== "boolean") {
    problems.push(`${name} is dropped: it needs ${key} and ${flag} (true or false)`);
    return null;
  }
  return { [key]: value, [flag]: raw[flag] } as { [P in K]: string } & { [P in B]: boolean };
}

function checkNeighbour(raw: unknown, ctx: ArtifactCheckContext, problems: string[]): Controls["valid_neighbour"] {
  const head = optionalCase(raw, "valid_neighbour", "case", "holds", problems);
  if (head === null || !isObj(raw)) return null;
  const evidence: PathRef[] = [];
  for (const e of list(raw.evidence)) {
    const ref = readRef(e, ctx, problems, "valid_neighbour evidence");
    if (ref === false) continue;
    if (evidence.length >= MAX_EVIDENCE) {
      problems.push(`valid_neighbour evidence: at most ${MAX_EVIDENCE} locations`);
      break;
    }
    evidence.push(ref);
  }
  // Whether the valid case holds is a claim about the code: it rests on what this context read.
  if (evidence.length === 0) {
    problems.push("valid_neighbour is dropped: it needs at least one location this context read");
    return null;
  }
  return { ...head, evidence };
}

function checkControls(raw: unknown, ctx: ArtifactCheckContext, problems: string[]): Record<string, unknown> | null {
  if (!isObj(raw) || !isObj(raw.failing)) {
    problems.push("the controls need the failing scenario");
    return null;
  }
  const failing = raw.failing;
  const actual = isObj(failing.actual) ? failing.actual : {};
  const trigger = str(failing.trigger, 400);
  const expected = str(failing.expected, 400);
  const text = str(actual.text, 600);
  const kind = String(actual.kind ?? "") as ControlActualKind;
  if (trigger === "" || expected === "" || text === "" || !CONTROL_ACTUAL_KINDS.includes(kind)) {
    problems.push(`the controls are dropped: failing needs the trigger, the expected outcome and the actual behavior with its kind (${CONTROL_ACTUAL_KINDS.join(", ")})`);
    return null;
  }
  const neighbour = checkNeighbour(raw.valid_neighbour, ctx, problems);
  const missing = strings(raw.missing, 300, MAX_MISSING).filter((m) => m !== NO_VALID_NEIGHBOUR);
  const value = {
    failing: { trigger, expected, actual: { text, kind } },
    valid_neighbour: neighbour,
    boundary: optionalCase(raw.boundary, "boundary", "case", "holds", problems),
    unaffected: optionalCase(raw.unaffected, "unaffected", "operation", "holds", problems),
    recovery: optionalCase(raw.recovery, "recovery", "after", "possible", problems),
    // A verdict without a valid neighbour stands; its proof stays weaker, and says so here.
    missing: neighbour === null ? [NO_VALID_NEIGHBOUR, ...missing] : missing,
  };
  return controlsFrom(value) as unknown as Record<string, unknown>;
}

const SHAPE = `{"failing": {"trigger": "what sets the defect off", "expected": "what should happen", "actual": {"text": "what happens", "kind": "${CONTROL_ACTUAL_KINDS.join("|")}"}}, "valid_neighbour": {"case": "a nearby valid case a fix must keep working", "holds": true, "evidence": [{"path": "a file you read", "line": 12}]} or null, "boundary": {"case": "the case at the edge of the failing one", "holds": true} or null, "unaffected": {"operation": "an operation the defect leaves alone", "holds": true} or null, "recovery": {"after": "the failure recovered from", "possible": true} or null, "missing": ["evidence you could not establish"]}`;

export const CONTROLS_QUESTION: ReviewQuestion = {
  id: CONTROLS_QUESTION_ID,
  challenge: {
    shape: SHAPE,
    instructions: () =>
      [
        "Record the controls of this candidate apart from your verdict.",
        "failing: the trigger, the outcome that should follow and the actual behavior, each on its own; say whether you observed the actual behavior in code you read or inferred it.",
        "valid_neighbour: the nearest valid case a correct fix must keep working (for example the last item a limit admits beside the first it refuses), whether the code you read keeps it, and where you read that. A fix that refuses everything passes the failing case and breaks this one.",
        "Where relevant, the boundary case, an operation the defect leaves unaffected and whether recovery is possible after the failure; null where it does not apply.",
        "List under missing what you could not establish. Without a valid neighbour your verdict still stands, but its proof is weaker.",
      ].join(" "),
    check: checkControls,
  },
};
