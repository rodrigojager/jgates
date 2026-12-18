// The controls of each finding (the Verdict phase): the failing scenario the challenge judged, with its trigger, expected
// outcome and actual behavior (observed or inferred) apart, beside the cases a correct fix must keep (a valid neighbour,
// the boundary, an unaffected operation, the recovery) and the evidence the challenge could not establish. A finding
// without a valid neighbour keeps standing: it is listed with that control missing, so its proof reads weaker.
//
// The status, the severity and the verdict are never read to decide a control and never changed. Every text came from a
// model and is scrubbed here; the words escape it again.
//
// A section imports nothing at run time but types and pure helpers: the interface bundles the registry for the words.
import type { CandidateStatus, FindingSeverity } from "../../semantic-executor/types.js";
import { controlsOf, NO_VALID_NEIGHBOUR, presentControls, type ControlCase, type Controls } from "../controls.js";
import type { EvidenceContext, EvidenceSection, OccurrenceRef, SectionText } from "../types.js";

export interface ControlsFinding {
  ref: OccurrenceRef;
  runId: string;
  candidateId: string;
  /** Scrubbed model text. */
  title: string;
  severity: FindingSeverity;
  recordedStatus: CandidateStatus;
  /** Scrubbed. */
  controls: Controls;
  /** No valid neighbour was shown: the proof of the finding is weaker. */
  weaker: boolean;
}

export interface ControlsData {
  findings: ControlsFinding[];
  counts: {
    findings: number;
    /** Findings whose valid neighbour holds in the code the challenge read. */
    preserved: number;
    /** Findings without a valid neighbour. */
    noNeighbour: number;
    /** Findings whose actual behavior the challenge observed in code it read (the others inferred it). */
    observed: number;
  };
}

/** The value a finding card shows: the controls of the finding. */
export type ControlsRow = Controls;

function scrubbed(c: Controls, scrub: (s: string) => string): Controls {
  return {
    failing: { trigger: scrub(c.failing.trigger), expected: scrub(c.failing.expected), actual: { text: scrub(c.failing.actual.text), kind: c.failing.actual.kind } },
    valid_neighbour: c.valid_neighbour ? { case: scrub(c.valid_neighbour.case), holds: c.valid_neighbour.holds, evidence: c.valid_neighbour.evidence.map((e) => ({ path: scrub(e.path), line: e.line })) } : null,
    boundary: c.boundary ? { case: scrub(c.boundary.case), holds: c.boundary.holds } : null,
    unaffected: c.unaffected ? { operation: scrub(c.unaffected.operation), holds: c.unaffected.holds } : null,
    recovery: c.recovery ? { after: scrub(c.recovery.after), possible: c.recovery.possible } : null,
    missing: c.missing.map((m) => (m === NO_VALID_NEIGHBOUR ? m : scrub(m))),
  };
}

function build(ctx: EvidenceContext): ControlsData | null {
  const findings: ControlsFinding[] = [];
  // A rejected candidate is not a finding: a fix has nothing to keep for it.
  for (const o of ctx.occurrences) {
    if (o.status === "rejected") continue;
    const controls = controlsOf(o);
    if (!controls) continue;
    findings.push({ ref: o.ref, runId: o.runId, candidateId: o.candidateId, title: ctx.scrub(o.title), severity: o.severity, recordedStatus: o.recordedStatus, controls: scrubbed(controls, ctx.scrub), weaker: controls.valid_neighbour === null });
  }
  if (findings.length === 0) return null;
  return {
    findings,
    counts: {
      findings: findings.length,
      preserved: findings.filter((f) => f.controls.valid_neighbour?.holds === true).length,
      noNeighbour: findings.filter((f) => f.weaker).length,
      observed: findings.filter((f) => f.controls.failing.actual.kind === "observed").length,
    },
  };
}

/** The catalog key that words a control case. */
export const controlCaseKey = (c: ControlCase): string => `semev_controls_case_${c}`;

/** The case a control names and whether it holds, in one phrase. */
function controlWords(c: Controls, k: ControlCase, text: SectionText): string {
  const yes = (b: boolean): string => text.t(b ? "semev_controls_holds" : "semev_controls_breaks");
  if (k === "valid_neighbour" && c.valid_neighbour) {
    const at = c.valid_neighbour.evidence.map((e) => text.data(e.line !== null ? `${e.path}:${e.line}` : e.path)).join(", ");
    return `${text.data(c.valid_neighbour.case)}: ${yes(c.valid_neighbour.holds)}${at ? ` [${at}]` : ""}`;
  }
  if (k === "boundary" && c.boundary) return `${text.data(c.boundary.case)}: ${yes(c.boundary.holds)}`;
  if (k === "unaffected" && c.unaffected) return `${text.data(c.unaffected.operation)}: ${yes(c.unaffected.holds)}`;
  if (k === "recovery" && c.recovery) return `${text.data(c.recovery.after)}: ${text.t(c.recovery.possible ? "semev_controls_recoverable" : "semev_controls_not_recoverable")}`;
  return "";
}

/** The missing evidence of a finding, worded: the missing neighbour by the catalog, the rest as data. */
const missingWords = (c: Controls, text: SectionText): string => c.missing.map((m) => (m === NO_VALID_NEIGHBOUR ? text.t("semev_controls_no_neighbour") : text.data(m))).join("; ");

export const CONTROLS_SECTION: EvidenceSection<ControlsData> = {
  id: "controls",
  phase: "verdict",
  order: 320,
  build,
  facts: (data) => [{ mascot: "verdict", key: "semev_controls_preserved", count: data.counts.preserved, of: data.counts.findings }],
  words(data, text, detail) {
    const out = [text.t("semev_controls_summary", { preserved: data.counts.preserved, total: data.counts.findings, missing: data.counts.noNeighbour })];
    for (const f of data.findings) {
      const c = f.controls;
      out.push(
        `- ${text.t("semev_controls_failing", {
          title: text.data(f.title),
          ref: f.ref,
          trigger: text.data(c.failing.trigger),
          expected: text.data(c.failing.expected),
          actual: text.data(c.failing.actual.text),
          kind: text.t(`semev_controls_kind_${c.failing.actual.kind}`),
        })}`,
      );
      // Concise: the neighbour (the positive control) and what is missing; detailed: every control.
      const shown = detail === "detailed" ? presentControls(c) : presentControls(c).filter((k) => k === "valid_neighbour");
      for (const k of shown) out.push(`  - ${text.t(controlCaseKey(k))}: ${controlWords(c, k, text)}`);
      if (c.missing.length > 0) out.push(`  - ${text.t("semev_controls_missing", { missing: missingWords(c, text) })}`);
      if (f.weaker) out.push(`  - ${text.t("semev_controls_weaker")}`);
    }
    return out;
  },
  rows: (data) => Object.fromEntries(data.findings.map((f): [OccurrenceRef, ControlsRow] => [f.ref, f.controls])),
};
