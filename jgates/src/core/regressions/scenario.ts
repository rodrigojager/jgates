// The portable scenario (F1): what a method gives when no proven recipe or framework can carry a test for the target's
// package. It is a structured behaviour for the fixing agent to turn into a test in the project's own way: the initial
// state, the inputs, the action sequence, what must be observed, the expected and the forbidden outcome, the controls,
// the teardown, the relevant paths and the known prerequisites of an execution, with the reason no test was written.
//
// A scenario has no source: it is never counted as an executed test, never satisfies a method that requires a
// reproduction, and never inherits an evidence label (observations.ts labels a scenario "generated", never more). No
// fake runner, no silent dependency installation, no guessed command. Every field is model or repository text: bounded
// here, scrubbed by whoever shows it, and quoted as data wherever it is copied.

/** A behaviour to check, with no runner and no file. */
export interface PortableScenario {
  /** The state the system starts in (with the relevant ids). */
  initialState: string;
  /** The inputs the actions take. */
  inputs: string;
  /** The action sequence, in order. */
  steps: string[];
  /** What must be observed after the steps. */
  observe: string[];
  /** The outcome while the code is correct. */
  expected: string;
  /** The outcome the defect produces, which must never be observed. */
  forbidden: string;
  /** Valid neighbouring behaviours that hold with and without the defect. */
  controls: string[];
  /** What undoes the scenario's effects; null when nothing has to. */
  teardown: string | null;
  /** The workspace paths the scenario is about. */
  paths: string[];
  /** What an execution needs (a service, a runtime version, a prepared dependency), as far as it is known. */
  prerequisites: string[];
  /** Why the proposal is a scenario and not a test (the capability that is missing, with its reason). */
  unsupported: string;
}

const MAX_TEXT = 800;
const MAX_ITEM = 400;
const MAX_ITEMS = 20;

const text = (v: unknown, max = MAX_TEXT): string => (typeof v === "string" ? v.replace(/\r\n/g, "\n").trim().slice(0, max) : "");
const items = (v: unknown, max = MAX_ITEMS): string[] => (Array.isArray(v) ? v.map((x) => text(x, MAX_ITEM)).filter((x) => x !== "").slice(0, max) : []);

/** A scenario from its parts, every field bounded and an absent one empty. `unsupported` is required. */
export function portableScenario(parts: Partial<Record<keyof PortableScenario, unknown>> & { unsupported: string }): PortableScenario {
  const teardown = text(parts.teardown);
  return {
    initialState: text(parts.initialState),
    inputs: text(parts.inputs),
    steps: items(parts.steps),
    observe: items(parts.observe),
    expected: text(parts.expected),
    forbidden: text(parts.forbidden),
    controls: items(parts.controls),
    teardown: teardown === "" ? null : teardown,
    paths: [...new Set(items(parts.paths, 50))],
    prerequisites: items(parts.prerequisites),
    unsupported: text(parts.unsupported) || "no recipe or framework could carry a test",
  };
}

const isStr = (v: unknown): v is string => typeof v === "string";
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

/** A stored scenario as a proposals file holds it, or null when it is not one. */
export function scenarioOf(raw: unknown): PortableScenario | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!isStr(r.initialState) || !isStr(r.inputs) || !isStrList(r.steps) || !isStrList(r.observe) || !isStr(r.expected) || !isStr(r.forbidden)) return null;
  if (!isStrList(r.controls) || !(r.teardown === null || isStr(r.teardown)) || !isStrList(r.paths) || !isStrList(r.prerequisites) || !isStr(r.unsupported)) return null;
  return { initialState: r.initialState, inputs: r.inputs, steps: r.steps, observe: r.observe, expected: r.expected, forbidden: r.forbidden, controls: r.controls, teardown: r.teardown, paths: r.paths, prerequisites: r.prerequisites, unsupported: r.unsupported };
}

/** The fields of a scenario in the order a person reads them, each with the key its label is worded by. */
export const SCENARIO_FIELDS: readonly (keyof PortableScenario)[] = ["initialState", "inputs", "steps", "observe", "expected", "forbidden", "controls", "teardown", "paths", "prerequisites", "unsupported"];

/** The scenario's fields as label key and values (lists as they are, a text as one value, empty fields left out). */
export function scenarioEntries(s: PortableScenario): Array<{ field: keyof PortableScenario; values: string[] }> {
  const out: Array<{ field: keyof PortableScenario; values: string[] }> = [];
  for (const field of SCENARIO_FIELDS) {
    const v = s[field];
    const values = Array.isArray(v) ? v : v === null || v === "" ? [] : [v];
    if (values.length > 0) out.push({ field, values });
  }
  return out;
}
