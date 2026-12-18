// The shapes of the evidence a review shows beyond its verdict and findings: occurrences (one candidate of one run, the
// unit a finding of the report links to), sections (what one phase produced, computed from the runs' records on every
// request), the facts a phase card counts, and the projection both screens, the terminal and the exports read.
//
// This module holds types only: the interface bundles it through the registry and the report text.
import type { CandidateStatus, FindingSeverity } from "../semantic-executor/types.js";
import type { SemanticMascotId } from "../semantic-mascots/index.js";
import type { SemanticRunView } from "../semantic/store.js";
import type { RegressionProposal, RunProposals } from "../regressions/proposals.js";
import type { EvidenceLabels, TestAttempt } from "../regressions/observations.js";
import type { FindingReproduction } from "../semantic/reproduction.js";
import type { ComparisonLoad } from "./compare.js";
import type { CauseGroups } from "./sections/groups.js";
import type { RunResult } from "../run/types.js";

/** "<runId>/<candidateId>", e.g. "sem_20261216T101500Z_ab12cd34/C2". */
export type OccurrenceRef = string;

/** One candidate of one run: what a finding of the report is linked to. */
export interface Occurrence {
  ref: OccurrenceRef;
  runId: string;
  method: string;
  candidateId: string;
  /** Now (a reproduction may have confirmed it since), and as the review recorded it. */
  status: CandidateStatus;
  recordedStatus: CandidateStatus;
  severity: FindingSeverity;
  category: string;
  title: string;
  path: string;
  line: number | null;
  /** A candidate match across reviews, "jgo1:" + 32 hex. Two occurrences with one key are only candidates for a match. */
  matchKey: string;
  details: Record<string, unknown>;
}

export interface ReportIdentity {
  kind: "run" | "selection";
  id: string;
}

/** What a section builds from: the runs of the report, read once per request. */
export interface EvidenceContext {
  home: string;
  workspaceId: string;
  report: ReportIdentity;
  runs: SemanticRunView[];
  occurrences: Occurrence[];
  /** Set only when a comparison was asked for. */
  compareWith: ReportIdentity | null;
  /** The comparison of `compareWith` (the earlier review) with this one, built once when asked for; null otherwise. */
  comparison(): ComparisonLoad | null;
  investigationOf(runId: string): Record<string, unknown> | null;
  /** A JSON file under the run's evidence/ folder (null when missing, unreadable, outside it or not JSON). */
  readEvidence(runId: string, relative: string): unknown | null;
  /** The text without anything that looks like a secret or a personal value: what a section keeps of repository or model text. */
  scrub(text: string): string;
  /** The regression proposals of a run of the report and the state of its file (absent for a run outside the report). */
  proposalsOf(runId: string): RunProposals;
  /** The evidence labels of a proposal of a run of the report, derived from the attempts its run folder recorded. */
  evidenceLabelsOf(runId: string, proposal: RegressionProposal): EvidenceLabels;
  /** An occurrence by ref: one of the report's, or of another run of the same workspace; null when there is none. */
  occurrenceOf(ref: OccurrenceRef): Occurrence | null;
  /** What the reproduction runs of the workspace say about an occurrence of the report; null when none tried it. */
  reproductionOf(ref: OccurrenceRef): FindingReproduction | null;
  /** The attempts its run folder recorded for a proposal of a run of the report, in the order they were appended. */
  attemptsOf(runId: string, proposal: RegressionProposal): TestAttempt[];
  /** The cause groups of the report with the reader's stored separations (computed on the server); null without occurrences. */
  causeGroups(): CauseGroups | null;
  /** A Quality run of the workspace with its base run's measurements and its thresholds by stage; null when it cannot be read. */
  qualityOf?(qualityRunId: string): QualityRunEvidence | null;
}

/** What the attribution reads of a Quality run attached to a review. */
export interface QualityRunEvidence {
  runId: string;
  result: Pick<RunResult, "findings" | "metrics" | "decision" | "againstBase">;
  /** The base run of its comparison against the base; null when that run's result cannot be read. */
  base: Pick<RunResult, "metrics"> | null;
  /** The thresholds its plan judges, by stage id. */
  thresholds: Record<string, number>;
}

/** One count a phase card shows; `key` is the catalog key that words it (params `count` and `of`). */
export interface PhaseFact {
  mascot: SemanticMascotId;
  key: string;
  count: number;
  of?: number;
}

/** How a section words itself for the terminal and the copy: the catalog of the host and the escaping of data. */
export interface SectionText {
  t: (key: string, params?: Record<string, string | number>) => string;
  tOr: (key: string, fallback: string) => string;
  /** Text that came from the repository or from a model, on one line, with the data markers escaped. */
  data(text: string): string;
}

export type EvidenceDetail = "concise" | "detailed";

export interface EvidenceSection<T = unknown> {
  id: string;
  phase: SemanticMascotId;
  order: number;
  /** The section its phase card opens; at most one per mascot. */
  primary?: true;
  /**
   * true: the section leads this review. The screen shows it under the verdict, and the texts give its first line
   * right after the verdict (an audit that did not finish leads with its coverage).
   */
  lead?(data: T): boolean;
  /** null: this review has nothing for the section. */
  build(ctx: EvidenceContext): T | null;
  facts(data: T): PhaseFact[];
  words?(data: T, text: SectionText, detail: EvidenceDetail): string[];
  /** What a finding card shows, one serializable value per finding. */
  rows?(data: T): Record<OccurrenceRef, unknown>;
}

export interface ReviewEvidence {
  schemaVersion: 1;
  report: ReportIdentity;
  runs: string[];
  /** By section id; absent when build returned null. */
  sections: Record<string, unknown>;
  /** A section that failed, shown as unavailable. */
  unavailable: { id: string; reason: string }[];
  /** Section id, then finding. */
  byOccurrence: Record<string, Record<OccurrenceRef, unknown>>;
  phases: Record<SemanticMascotId, PhaseFact[]>;
  occurrences: Occurrence[];
}
