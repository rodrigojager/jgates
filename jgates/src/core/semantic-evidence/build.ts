// The evidence of a review (one run, or the runs of a queue): every section of the registry built from the runs' own
// records, the facts each phase card counts, and what each finding card shows. Computed on every request, like the
// final report, with each run's files read once per request; a section never stores anything. A section that fails is
// listed as unavailable with its reason and never fails the rest.
import fs from "node:fs";
import path from "node:path";
import { scrub } from "../agent-context/index.js";
import { SEMANTIC_MASCOTS, type SemanticMascotId } from "../semantic-mascots/index.js";
import { investigationRecordOf } from "../semantic/final-report.js";
import { reproductionIndex, runReproduction } from "../semantic/reproduction.js";
import { findSelection } from "../semantic/selection.js";
import { readSemanticRun, type SemanticRunView } from "../semantic/store.js";
import { readRunProposals, type RunProposals } from "../regressions/proposals.js";
import { labelsOf, proposalAttempts } from "../regressions/observations.js";
import { occurrencesOf } from "./occurrences.js";
import { loadReviewComparison, type ComparisonLoad } from "./compare.js";
import { EVIDENCE_SECTIONS, orderedSections } from "./registry.js";
import { causeGroups, readGroupPreference } from "./group-preferences.js";
import type { CauseGroups } from "./sections/groups.js";
import type { EvidenceContext, EvidenceSection, Occurrence, OccurrenceRef, PhaseFact, QualityRunEvidence, ReportIdentity, ReviewEvidence } from "./types.js";
import { listRunHeads } from "../artifacts/index.js";
import { thresholdsOf } from "../semantic-contributor/attribution.js";
import type { RunResult } from "../run/types.js";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** The runs of a report, in the order they ran; empty when the report does not exist. */
export function runsOfReport(home: string, workspaceId: string, report: ReportIdentity): SemanticRunView[] {
  if (report.kind === "run") {
    const view = readSemanticRun(home, workspaceId, report.id);
    return view ? [view] : [];
  }
  const selection = findSelection(home, workspaceId, report.id);
  if (!selection) return [];
  return selection.methods.map((m) => readSemanticRun(home, workspaceId, m.runId)).filter((v): v is SemanticRunView => v !== null);
}

/** A JSON file under a run's evidence/ folder: never outside it, never through a link, null when it cannot be read. */
function readEvidenceFile(dir: string, relative: string): unknown | null {
  const parts = relative.replace(/\\/g, "/").split("/").filter((p) => p !== "" && p !== ".");
  if (parts.length === 0 || parts.includes("..") || path.isAbsolute(relative)) return null;
  const root = path.join(dir, "evidence");
  const file = path.join(root, ...parts);
  if (!file.startsWith(`${root}${path.sep}`)) return null;
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  } catch {
    return null;
  }
}

/** A JSON file of a run folder of the workspace's history (a regular file, never through a link); null when it cannot be read. */
function readRunJson(file: string): Rec | null {
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return isRec(value) ? value : null;
  } catch {
    return null;
  }
}

/** A Quality run of the workspace's history with its base run's measurements and its plan's thresholds (the attribution reads it). */
function readQualityRun(home: string, workspaceId: string, runId: string): QualityRunEvidence | null {
  const heads = listRunHeads(home, workspaceId);
  const head = heads.find((r) => r.runId === runId);
  const result = head ? readRunJson(path.join(head.dir, "result.json")) : null;
  if (!head || !result || !Array.isArray(result.findings)) return null;
  const comparison = isRec(result.againstBase) ? result.againstBase : null;
  // The base run of the comparison: its own folder, or the folder of the run whose base result was reused.
  const reused = comparison && isRec(comparison.reusedFrom) && typeof comparison.reusedFrom.runId === "string" ? heads.find((r) => r.runId === (comparison.reusedFrom as Rec).runId) : undefined;
  const baseDir = comparison && typeof comparison.runDir === "string" ? comparison.runDir : reused ? path.join(reused.dir, "base") : null;
  const base = baseDir ? readRunJson(path.join(baseDir, "result.json")) : null;
  return {
    runId,
    result: result as unknown as QualityRunEvidence["result"],
    base: base && Array.isArray(base.metrics) ? { metrics: base.metrics as NonNullable<RunResult["metrics"]> } : null,
    thresholds: thresholdsOf(readRunJson(path.join(head.dir, "plan.json"))),
  };
}

/** The context every section of one request builds from: runs, occurrences, and the files of each run read once. */
export function evidenceContext(home: string, workspaceId: string, report: ReportIdentity, runs: SemanticRunView[], compareWith: ReportIdentity | null = null): EvidenceContext {
  const index = reproductionIndex(home, workspaceId);
  const byId = new Map(runs.map((r) => [r.runId, r]));
  const investigations = new Map<string, Rec | null>();
  const files = new Map<string, unknown>();
  const proposals = new Map<string, RunProposals>();
  const others = new Map<string, Occurrence[]>();
  let compared: ComparisonLoad | undefined;
  let grouped: CauseGroups | null | undefined;
  const qualities = new Map<string, QualityRunEvidence | null>();
  return {
    home,
    workspaceId,
    report,
    runs,
    occurrences: runs.flatMap((view) => occurrencesOf(view, runReproduction(view, index))),
    compareWith,
    comparison() {
      if (!compareWith) return null;
      if (compared === undefined) compared = loadReviewComparison({ home, workspaceId, earlier: compareWith, later: report });
      return compared;
    },
    investigationOf(runId) {
      if (!investigations.has(runId)) {
        const view = byId.get(runId);
        investigations.set(runId, view ? investigationRecordOf(view) : null);
      }
      return investigations.get(runId) ?? null;
    },
    readEvidence(runId, relative) {
      const key = `${runId}\u0000${relative}`;
      if (!files.has(key)) {
        const view = byId.get(runId);
        files.set(key, view ? readEvidenceFile(view.dir, relative) : null);
      }
      return files.get(key) ?? null;
    },
    scrub,
    proposalsOf(runId) {
      if (!proposals.has(runId)) {
        const view = byId.get(runId);
        proposals.set(runId, view ? readRunProposals(view.dir, this.investigationOf(runId)) : { state: "absent", proposals: [] });
      }
      return proposals.get(runId) as RunProposals;
    },
    evidenceLabelsOf(runId, proposal) {
      const view = byId.get(runId);
      const attempts = view && proposal.kind === "test" ? proposalAttempts(view.dir, `${runId}/${proposal.id}`, proposal.sha256) : [];
      return labelsOf(proposal, attempts);
    },
    occurrenceOf(ref) {
      const own = this.occurrences.find((o) => o.ref === ref);
      if (own) return own;
      const runId = ref.split("/")[0] ?? "";
      if (!others.has(runId)) {
        // Only a run of the same workspace: readSemanticRun looks in this workspace's history alone.
        const view = runId.startsWith("sem_") ? readSemanticRun(home, workspaceId, runId) : null;
        others.set(runId, view ? occurrencesOf(view, runReproduction(view, index)) : []);
      }
      return others.get(runId)?.find((o) => o.ref === ref) ?? null;
    },
    reproductionOf(ref) {
      const occurrence = this.occurrences.find((o) => o.ref === ref);
      if (!occurrence) return null;
      const byFinding = index.get(occurrence.runId);
      // "*": a reproduction run that tried every needs-validation finding of the run.
      return byFinding?.get(occurrence.candidateId) ?? (occurrence.recordedStatus === "needs-validation" ? (byFinding?.get("*") ?? null) : null);
    },
    attemptsOf(runId, proposal) {
      const view = byId.get(runId);
      return view && proposal.kind === "test" ? proposalAttempts(view.dir, `${runId}/${proposal.id}`, proposal.sha256) : [];
    },
    causeGroups() {
      if (grouped === undefined) grouped = causeGroups(this, readGroupPreference(home, workspaceId, report));
      return grouped;
    },
    qualityOf(qualityRunId) {
      if (!qualities.has(qualityRunId)) qualities.set(qualityRunId, readQualityRun(home, workspaceId, qualityRunId));
      return qualities.get(qualityRunId) ?? null;
    },
  };
}

/** The facts of one mascot added up: one fact per key, its counts summed. */
function addFacts(into: PhaseFact[], facts: PhaseFact[]): void {
  for (const fact of facts) {
    const same = into.find((f) => f.key === fact.key);
    if (!same) {
      into.push({ ...fact });
      continue;
    }
    same.count += fact.count;
    if (fact.of !== undefined || same.of !== undefined) same.of = (same.of ?? 0) + (fact.of ?? 0);
  }
}

/** Runs every section over one context. */
export function evidenceOf(ctx: EvidenceContext, sections: readonly EvidenceSection[] = EVIDENCE_SECTIONS): ReviewEvidence {
  const phases = Object.fromEntries(SEMANTIC_MASCOTS.map((m) => [m, [] as PhaseFact[]])) as Record<SemanticMascotId, PhaseFact[]>;
  const out: ReviewEvidence = { schemaVersion: 1, report: ctx.report, runs: ctx.runs.map((r) => r.runId), sections: {}, unavailable: [], byOccurrence: {}, phases, occurrences: ctx.occurrences };
  for (const section of orderedSections(sections)) {
    try {
      const data = section.build(ctx);
      if (data === null || data === undefined) continue;
      const facts = section.facts(data);
      // What leaves the server is plain data: a value that does not survive JSON is a failure of the section.
      const rows = section.rows ? (JSON.parse(JSON.stringify(section.rows(data))) as Record<OccurrenceRef, unknown>) : null;
      const plain: unknown = JSON.parse(JSON.stringify(data));
      out.sections[section.id] = plain;
      if (rows && isRec(rows) && Object.keys(rows).length > 0) out.byOccurrence[section.id] = rows;
      for (const fact of facts) {
        const of = phases[fact.mascot];
        if (of) addFacts(of, [fact]);
      }
    } catch (error) {
      out.unavailable.push({ id: section.id, reason: scrub(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300) });
    }
  }
  return out;
}

/**
 * The evidence of a review: one run or a queue (`report`), optionally compared with an earlier one. Null when the
 * report does not exist. `sections` replaces the registry (a test that needs a failing section).
 */
export function reviewEvidence(home: string, workspaceId: string, report: ReportIdentity, compareWith?: ReportIdentity | null, sections: readonly EvidenceSection[] = EVIDENCE_SECTIONS): ReviewEvidence | null {
  const runs = runsOfReport(home, workspaceId, report);
  if (runs.length === 0) return null;
  return evidenceOf(evidenceContext(home, workspaceId, report, runs, compareWith ?? null), sections);
}
