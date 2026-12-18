// The words of a Semantic final report, written once for the screen and for the terminal: the verdict in a sentence,
// why a review did not conclude, the safe text for a coding agent, the Markdown document and the plain text. Both
// sides give their own way to read the catalog (the texts live in src/i18n/semantic-report.<locale>.json, which the
// interface bundles and the CLI reads), so a screen and `jgates semantic report` never say different things.
//
// This module imports nothing at run time: the interface bundles it as it is.
import type { EvidenceDetail, EvidenceSection, ReviewEvidence } from "../semantic-evidence/types.js";
import type { SeriesSlice } from "../semantic-scope/types.js";

export type { EvidenceDetail } from "../semantic-evidence/types.js";

/**
 * How a host reads the catalog: a text by key, and a text by key with something to show when the key has none.
 * `sections`: the evidence sections that word themselves (core/semantic-evidence/registry), so the screen and the
 * terminal add the same lines; without them a report says nothing of its evidence.
 */
export interface ReportWords {
  t: (key: string, params?: Record<string, string | number>) => string;
  tOr: (key: string, fallback: string) => string;
  sections?: readonly EvidenceSection[];
}

export interface ReviewHeadline {
  phase: "source" | "confirmation" | "both" | null;
  source: { covered: number; toExamine: number } | null;
  candidates: { confirmed: number; pending: number };
}

/** Why a run ended without a favorable result: a kind and its facts (core/semantic/final-report gives them). */
export interface Explanation {
  kind: string;
  /** The method's code for what it lacks (not-applicable), or the kind of problem in the answer (invalid). */
  cause?: string | null;
  /** The reason as the record keeps it, for a cause without wording. */
  recorded?: string | null;
  /** What the check of the model's answer met, as recorded: technical, kept as written. */
  details?: string[];
  dimension?: string | null;
  stage?: string | null;
  /** Candidates that were left without validation. */
  pending?: number;
  /** Files the method examines that its coverage pass did not get to read before the budget ended. */
  unread?: string[];
}

export type ReviewState = "waiting" | "running" | "passed" | "failed" | "incomplete" | "invalid" | "cancelled" | "not-applicable" | "not-run";

export interface ReportFinding {
  key: string;
  severity: string;
  confirmation: string;
  category: string;
  title: string;
  detail: string;
  locations: Array<{ path: string; line: number | null }>;
  sources: Array<{ method: string; runId: string }>;
  records: number;
  safe: { title: string; detail: string };
  /** The occurrences put together here ("<runId>/<candidateId>"); empty: no record was linked to a candidate. */
  refs: string[];
}

export interface ReportReview {
  method: string;
  runId: string | null;
  state: ReviewState;
  complete: boolean;
  explanation: Explanation | null;
  reason: string | null;
  findings: number;
  calls: number;
  durationMs: number | null;
  /** The slice of the series this review compared; present only in the report of a series. */
  slice?: SeriesSlice | null;
}

/** What a series observed across its slices (core/semantic/final-report FinalSeries). */
export interface ReportSeries {
  slices: SeriesSlice[];
  /** By finding key: the index of the first slice the finding was seen in. */
  firstSeenAt: Record<string, number>;
  wholeOnly: string[];
  absentAtTip: string[];
}

/** One slice of a series in a report: its reviews and one state over them. */
export interface ReportSliceRow {
  slice: SeriesSlice;
  reviews: ReportReview[];
  state: ReviewState;
  /** Reviews of the slice that finished and examined all they had to, of the reviews whose method applies. */
  complete: number;
  applicable: number;
}

/** How many reviews (or slices) completed one phase: core/semantic-mascots SemanticPhaseCount. */
export interface PhaseCount {
  mascot: string;
  state: string;
  applies: boolean;
  done: number;
  total: number;
  missing: number;
}

/** The states of a review that ended without an answer, the one a slice shows first when it holds several. */
const UNFINISHED: readonly ReviewState[] = ["cancelled", "not-run", "invalid", "incomplete"];

/**
 * One state over the reviews of a slice. A review whose method does not apply is left out; a slice none of whose
 * methods apply is not applicable. The slice is done (passed, or failed when any review asks for changes) only when
 * every applicable review completed; while one runs or waits the slice does; otherwise it keeps the state of the
 * review that did not finish, a cancel first, so a cancelled slice is never read as done.
 */
export function sliceState(cells: ReadonlyArray<{ state: ReviewState }>): ReviewState {
  const applicable: ReviewState[] = cells.map((c) => c.state).filter((s) => s !== "not-applicable");
  if (applicable.length === 0) return "not-applicable";
  if (applicable.includes("running")) return "running";
  for (const state of UNFINISHED) if (applicable.includes(state)) return state;
  if (applicable.includes("waiting")) return "waiting";
  return applicable.includes("failed") ? "failed" : "passed";
}

/** The slices of a series report, each with its reviews in the order they ran; empty for a report without a series. */
export function sliceRows(report: FinalReportData): ReportSliceRow[] {
  if (!report.series) return [];
  return report.series.slices.map((slice) => {
    const reviews = report.reviews.filter((r) => r.slice?.index === slice.index);
    const applicable = reviews.filter((r) => r.state !== "not-applicable");
    return { slice, reviews, state: sliceState(reviews), complete: applicable.filter((r) => r.complete).length, applicable: applicable.length };
  });
}

/**
 * The six phases counted over the slices of a series: each slice brings the count of its own reviews
 * (countSemanticPhases) and its state. A phase is done in a slice only when the slice finished (every applicable
 * review completed) and the phase completed in all its reviews; a slice that did not finish never counts as done, also
 * when none of its reviews ran. A phase is counted only over the slices where it applies, and reads done only when it
 * is done in every one of them.
 */
export function slicePhaseCounts(slices: ReadonlyArray<{ state: ReviewState; phases: readonly PhaseCount[] }>): PhaseCount[] {
  const mascots: string[] = [];
  for (const s of slices) for (const p of s.phases) if (!mascots.includes(p.mascot)) mascots.push(p.mascot);
  const counted = slices.filter((s) => s.state !== "not-applicable");
  return mascots.map((mascot): PhaseCount => {
    const appliesSomewhere = counted.some((s) => s.phases.some((p) => p.mascot === mascot && p.applies));
    let done = 0;
    let total = 0;
    let missing = 0;
    for (const s of counted) {
      const finished = s.state === "passed" || s.state === "failed";
      const p = s.phases.find((x) => x.mascot === mascot);
      if (p?.applies) {
        total++;
        if (p.state === "done" && finished) done++;
        else if (p.state === "unknown") missing++;
      } else if (!finished && appliesSomewhere) total++;
    }
    if (total === 0) return { mascot, state: "incomplete", applies: false, done: 0, total: 0, missing: 0 };
    return { mascot, state: done === total ? "done" : total - done - missing > 0 ? "incomplete" : "unknown", applies: true, done, total, missing };
  });
}

/** One run option of a report: its ID, its value and where the value came from (core/semantic/run-options.ts). */
export interface ReportRunOption {
  id: string;
  value: string;
  origin: "policy" | "request" | "project" | "default";
  /** What of the policy was accepted and not applied because it would make the review less strict (absent: nothing). */
  notApplied?: string;
}

export interface FinalReportData {
  kind: "selection" | "run";
  id: string;
  startedAt: string | null;
  finishedAt: string | null;
  live: boolean;
  workspace: { name: string | null };
  provider: string | null;
  model: string | null;
  rigor: string | null;
  scope: string | null;
  /** The run options the reviews used, each with where its value came from. */
  options?: ReportRunOption[];
  counts: Record<ReviewState, number>;
  records: number;
  findings: ReportFinding[];
  reviews: ReportReview[];
  usage: { calls: number; durationMs: number };
  /** The report of a series; absent otherwise. */
  series?: ReportSeries;
}

export interface Verdict {
  tone: "red" | "gold" | "green";
  text: string;
  confirmed: number;
  pending: number;
  open: number;
}

export const DATA_BEGIN = "<<<JGATES-DATA";
export const DATA_END = "JGATES-DATA>>>";
const REPRODUCTION_METHOD = "confirm-by-reproduction";
const COUNTED: ReviewState[] = ["passed", "failed", "incomplete", "invalid", "cancelled", "not-applicable", "not-run"];

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const sentence = (...parts: Array<string | null | undefined>): string => parts.filter((p): p is string => typeof p === "string" && p !== "").join(" ");
const cell = (text: string): string => oneLine(text).replace(/\|/g, "\\|");
/**
 * Text that came from the repository or from a model, on one line, with every run of three or more angle brackets
 * broken apart: neither data marker can appear inside it, so nothing in the data ends the data block early.
 */
export const escapeData = (text: string): string => oneLine(text).replace(/<{3,}|>{3,}/g, (run) => run.split("").join(" "));
export const locationText = (l: { path: string; line: number | null }): string => (l.line === null ? l.path : `${l.path}:${l.line}`);

/** The reviews that gave no answer about the code. */
export function notConcluded(report: FinalReportData): ReportReview[] {
  return report.reviews.filter((r) => r.state !== "passed" && r.state !== "failed" && r.state !== "running" && r.state !== "waiting");
}

/** The words of a report in one language, from the catalog a host reads. */
export function createReportText({ t, tOr, sections = [] }: ReportWords) {
  /** The name of a review method as people read it; an unknown method shows its ID. */
  const methodName = (id: string): string => tOr(`semres_method_${id}`, tOr(`semcfg_method_${id}`, id));
  /**
   * The name of a stage of a review: the name its module gives it (`semrun_stage_<module>_<stage>`, so two methods that
   * both call a stage `triage` can name it differently), else the name of its bare id; a stage with neither shows its ID.
   */
  const stageLabel = (id: string): string => {
    const at = id.lastIndexOf("/");
    const base = id.slice(at + 1);
    const key = (s: string): string => s.replace(/[^a-z0-9]+/gi, "_");
    const shared = tOr(`semrun_stage_${key(base)}`, base);
    return at > 0 ? tOr(`semrun_stage_${key(id.slice(0, at))}_${key(base)}`, shared) : shared;
  };
  const severityName = (severity: string): string => tOr(`semfin_severity_${severity}`, tOr(`history_severity_${severity}`, severity));
  const confirmationName = (confirmation: string): string => tOr(`semres_confirmation_${confirmation}`, confirmation);
  const stateName = (state: string): string => tOr(`semfin_state_${state}`, state);
  /** What a method lacks to apply, by its code; the recorded text when the code has no wording. */
  const notApplicableText = (code: string | null | undefined, recorded: string | null | undefined): string => tOr(`semres_na_${code ?? ""}`, recorded ?? "");

  function headlineText(headline: ReviewHeadline | null | undefined): string | null {
    if (!headline?.phase) return null;
    return sentence(
      t(`semres_headline_${headline.phase}`),
      headline.source ? t("semres_headline_source_count", headline.source) : null,
      t("semres_headline_candidate_count", headline.candidates),
    );
  }

  /**
   * The reason of a result: its text and, for an answer the checks refused, the recorded details under it. `recorded`
   * is the outcome's own reason, shown as it is when there is no explanation (it is then already in the person's
   * language, or an error of the machine).
   */
  function explain(explanation: Explanation | null | undefined, context: { provider: string | null; recorded: string | null }): { text: string; details: string[] } | null {
    const e = explanation;
    if (!e) return context.recorded ? { text: context.recorded, details: [] } : null;
    switch (e.kind) {
      case "not-applicable":
        return { text: sentence(t("semres_why_not_applicable"), notApplicableText(e.cause, e.recorded)), details: [] };
      case "invalid":
        return { text: sentence(t("semres_why_invalid"), tOr(`semres_invalid_${e.cause ?? ""}`, "")), details: e.details ?? [] };
      case "budget":
        return {
          text: sentence(
            e.dimension ? t("semres_why_budget", { dimension: tOr(`semres_budget_${e.dimension}`, e.dimension), stage: e.stage ? stageLabel(e.stage) : "-" }) : t("semres_why_unfinished"),
            e.pending && e.pending > 0 ? t("semres_why_pending", { count: e.pending }) : null,
            e.unread && e.unread.length > 0 ? t("semres_why_unread", { count: e.unread.length, files: `${e.unread.slice(0, 5).join(", ")}${e.unread.length > 5 ? ", ..." : ""}` }) : null,
          ),
          details: [],
        };
      case "no-tool-backend":
        return { text: t("semres_why_no_tool_backend", { provider: context.provider ?? "-" }), details: [] };
      case "masking-tools":
        return { text: t("semres_why_masking_tools"), details: [] };
      case "cancelled":
        return { text: t("semres_why_cancelled"), details: [] };
      default:
        return context.recorded ? { text: context.recorded, details: [] } : null;
    }
  }

  /** Why a review did not conclude, in words; the recorded details of a refused answer come after it. */
  function reviewReason(report: FinalReportData, review: ReportReview): { text: string; details: string[] } {
    if (review.state === "not-run") return { text: t("semfin_why_not_run"), details: [] };
    // The state already says that the method does not apply: what it lacks is what there is to read.
    if (review.explanation?.kind === "not-applicable") {
      const lacking = notApplicableText(review.explanation.cause, review.explanation.recorded);
      if (lacking) return { text: lacking, details: [] };
    }
    return explain(review.explanation, { provider: report.provider, recorded: review.reason }) ?? { text: t("semfin_why_unknown"), details: [] };
  }

  /** The report in one sentence: what there is to fix first, then what is still open. */
  function verdictOf(report: FinalReportData): Verdict {
    const confirmed = report.findings.filter((f) => f.confirmation === "confirmed").length;
    const pending = report.findings.length - confirmed;
    const open = report.counts.incomplete + report.counts.invalid + report.counts.cancelled + report.counts["not-run"];
    if (confirmed > 0) return { tone: "red", text: t("semfin_verdict_confirmed", { count: confirmed }), confirmed, pending, open };
    if (pending > 0) return { tone: "gold", text: t("semfin_verdict_pending", { count: pending }), confirmed, pending, open };
    if (open > 0) return { tone: "gold", text: t("semfin_verdict_open", { count: open }), confirmed, pending, open };
    return { tone: "green", text: t("semfin_verdict_clean"), confirmed, pending, open };
  }

  /** What else the reader should know after the verdict, as one line. */
  function verdictRest(report: FinalReportData, verdict: Verdict): string {
    const parts: string[] = [];
    if (verdict.confirmed > 0 && verdict.pending > 0) parts.push(t("semfin_rest_pending", { count: verdict.pending }));
    if ((verdict.confirmed > 0 || verdict.pending > 0) && verdict.open > 0) parts.push(t("semfin_rest_open", { count: verdict.open }));
    parts.push(t("semfin_rest_advisory"));
    return parts.join(" ");
  }

  /** Who reviewed and how: provider, model, rigor and scope. */
  const reviewedBy = (report: FinalReportData): string =>
    [
      report.provider,
      report.model,
      report.rigor ? tOr(`semres_rigor_${report.rigor}`, report.rigor) : null,
      report.scope ? tOr(`semres_mode_${report.scope}`, report.scope) : null,
      ...(report.options ?? []).map((o) => `${tOr(`semopt_${o.id}_label`, o.id)}: ${tOr(`semopt_${o.id}_${o.value}`, o.value)}`),
    ]
      .filter(Boolean)
      .join(" · ");

  /** What of the policy the reviews did not apply because it would have made them less strict: one sentence each. */
  const policyNotes = (report: FinalReportData): string[] =>
    (report.options ?? []).flatMap((o) => (typeof o.notApplied === "string" && o.notApplied.trim() !== "" ? [oneLine(o.notApplied)] : []));

  const countsLine = (report: FinalReportData): string =>
    COUNTED.filter((state) => report.counts[state] > 0)
      .map((state) => t(`semfin_n_${state}`, { count: report.counts[state] }))
      .join(", ");

  const usageLine = (report: FinalReportData): string => t("semfin_usage", { calls: report.usage.calls, minutes: Math.max(1, Math.round(report.usage.durationMs / 60000)) });

  /** A slice as people read it: the references the person gave (escaped: they are typed text) and whether it is a step or the whole. */
  const sliceName = (slice: SeriesSlice): string => `${escapeData(slice.label)} (${t(`semfin_series_kind_${slice.kind}`)})`;

  /**
   * What a series observed of one finding, each observation with the state and coverage of the slice it rests on:
   * the first slice it was seen in, and whether only the whole saw it or the tip did not. Observations, never causes.
   * Nothing for a report without a series.
   */
  function seriesNotes(report: FinalReportData, f: ReportFinding): string[] {
    const series = report.series;
    if (!series) return [];
    const rows = sliceRows(report);
    const rowAt = (index: number | undefined): ReportSliceRow | undefined => (index === undefined ? undefined : rows.find((r) => r.slice.index === index));
    const rested = (row: ReportSliceRow): string => t("semfin_series_rests_on", { slice: sliceName(row.slice), state: stateName(row.state), complete: row.complete, total: row.applicable });
    const out: string[] = [];
    const first = rowAt(series.firstSeenAt[f.key]);
    if (first) out.push(sentence(t("semfin_series_first_seen"), rested(first)));
    const whole = rows.find((r) => r.slice.kind === "whole");
    const tip = whole ?? (rows.length === 1 ? rows[0] : undefined);
    if (whole && f.refs.some((ref) => series.wholeOnly.includes(ref))) out.push(sentence(t("semfin_series_whole_only"), rested(whole)));
    if (tip && f.refs.some((ref) => series.absentAtTip.includes(ref))) out.push(sentence(t("semfin_series_absent_at_tip"), rested(tip)));
    return out;
  }

  /** The slices of a series, one line each with its state and how many of its reviews completed. */
  function seriesLines(report: FinalReportData): string[] {
    const rows = sliceRows(report);
    if (rows.length === 0) return [];
    return [
      t("semfin_series_observed"),
      ...rows.map((r) => `- ${sliceName(r.slice)}: ${stateName(r.state)} · ${t("semfin_series_complete", { complete: r.complete, total: r.applicable })} · ${r.reviews.map((v) => `${methodName(v.method)} (${stateName(v.state)})`).join(", ")}`),
    ];
  }

  /** A review by its method and, in a series, the slice it compared (one method runs once per slice). */
  const reviewName = (r: ReportReview): string => (r.slice ? `${methodName(r.method)} · ${escapeData(r.slice.label)}` : methodName(r.method));

  function findingLines(f: ReportFinding, index: number, report?: FinalReportData): string[] {
    // The places, the category, the title and the detail came from the repository or a model: escaped.
    const where = f.locations.length > 0 ? escapeData(f.locations.map(locationText).join(", ")) : t("semfin_no_location");
    return [
      `${index + 1}. [${severityName(f.severity)} · ${confirmationName(f.confirmation)}] ${where} (${escapeData(f.category)})`,
      `   ${escapeData(f.safe.title)}${f.safe.detail ? `: ${escapeData(f.safe.detail)}` : ""}`,
      `   ${t("semfin_found_by", { methods: f.sources.map((s) => methodName(s.method)).join(", ") })}`,
      ...(report ? seriesNotes(report, f).map((line) => `   ${line}`) : []),
    ];
  }

  function openLines(report: FinalReportData, reviews: ReportReview[]): string[] {
    return reviews.map((r) => {
      const why = reviewReason(report, r);
      return `- ${reviewName(r)} (${stateName(r.state)}): ${escapeData(why.text)}${why.details.length > 0 ? ` ${why.details.map(escapeData).join("; ")}` : ""}`;
    });
  }

  /** How a section words itself: this catalog, and repository or model text escaped. */
  const sectionText = { t, tOr, data: escapeData };

  /**
   * The words of the evidence of a review, after its findings: each section that has something to say under its
   * title, and each section that failed as unavailable with its reason. Nothing when the review has no section, so a
   * report without evidence reads as it always did.
   */
  function sectionLines(evidence: ReviewEvidence | null | undefined, detail: EvidenceDetail = "concise"): string[] {
    if (!evidence) return [];
    const lines: string[] = [];
    const title = (id: string): string => tOr(`semev_${id.replace(/[^a-z0-9]+/gi, "_")}_title`, id);
    const unavailable = (id: string, reason: string): void => {
      lines.push("", `## ${title(id)}`, t("semev_section_unavailable", { reason: escapeData(reason) }));
    };
    const ordered = [...sections].sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const section of ordered) {
      const failed = evidence.unavailable.find((u) => u.id === section.id);
      if (failed) {
        unavailable(section.id, failed.reason);
        continue;
      }
      if (!section.words || !Object.prototype.hasOwnProperty.call(evidence.sections, section.id)) continue;
      let words: string[];
      try {
        words = section.words(evidence.sections[section.id], sectionText, detail);
      } catch (error) {
        unavailable(section.id, error instanceof Error ? error.message : String(error));
        continue;
      }
      if (words.length === 0) continue;
      lines.push("", `## ${title(section.id)}`, ...words);
    }
    // A section this host does not know (a newer server) that failed is still said to be unavailable.
    for (const u of evidence.unavailable) if (!sections.some((s) => s.id === u.id)) unavailable(u.id, u.reason);
    return lines;
  }

  /** The first line of each section that leads this review (EvidenceSection.lead): what the texts say right after the verdict. */
  function leadLines(evidence: ReviewEvidence | null | undefined): string[] {
    if (!evidence) return [];
    const lines: string[] = [];
    for (const section of [...sections].sort((a, b) => a.order - b.order)) {
      if (!section.lead || !section.words || !Object.prototype.hasOwnProperty.call(evidence.sections, section.id)) continue;
      const data = evidence.sections[section.id];
      try {
        const first = section.lead(data) ? section.words(data, sectionText, "concise")[0] : undefined;
        if (first) lines.push(first);
      } catch {
        // The section's own block says it is unavailable (sectionLines).
      }
    }
    return lines;
  }

  /** The methods worth running again after a fix: those with findings and those that did not conclude for a reason a fix can change. */
  function methodsToRepeat(report: FinalReportData): string[] {
    const ids = new Set<string>();
    for (const f of report.findings) for (const s of f.sources) ids.add(s.method);
    for (const r of report.reviews) if (r.state === "incomplete" || r.state === "invalid" || r.state === "cancelled" || r.state === "not-run") ids.add(r.method);
    // A reproduction starts from the findings of an earlier run (--from), so it is not something to run again by name.
    ids.delete(REPRODUCTION_METHOD);
    return report.reviews.map((r) => r.method).filter((id, i, all) => ids.has(id) && all.indexOf(id) === i);
  }

  /** The safe context for a coding agent. Nothing is sent anywhere: the person pastes it where they want. */
  function agentText(report: FinalReportData, evidence: ReviewEvidence | null = null, detail: EvidenceDetail = "concise"): string {
    const lines: string[] = [];
    const push = (line = ""): void => void lines.push(line);
    push(`# ${t("semfin_agent_title")}`);
    push();
    push(`## ${t("semfin_agent_instructions")}`);
    push(t("semfin_agent_rule_1"));
    push(t("semfin_agent_rule_2"));
    push(t("semfin_agent_rule_3", { begin: DATA_BEGIN, end: DATA_END }));
    push(t("semfin_agent_rule_4"));
    push();
    push(`## ${t("semfin_agent_summary")}`);
    push(t(report.kind === "selection" ? "semfin_agent_queue" : "semfin_agent_run", { id: report.id, count: report.reviews.length }));
    if (report.workspace.name) push(t("semfin_agent_project", { name: report.workspace.name }));
    if (reviewedBy(report)) push(reviewedBy(report));
    for (const note of policyNotes(report)) push(note);
    push(countsLine(report));
    push(verdictOf(report).text);
    lines.push(...leadLines(evidence));
    push();
    push(DATA_BEGIN);
    push(`## ${t("semfin_agent_findings", { count: report.findings.length })}`);
    if (report.findings.length === 0) push(t("semfin_findings_none"));
    report.findings.forEach((f, i) => lines.push(...findingLines(f, i, report)));
    // The slices of a series name references the person typed: data, inside the markers.
    const series = seriesLines(report);
    if (series.length > 0) lines.push("", `## ${t("semfin_series_title")}`, ...series);
    // The evidence of the review is data too: inside the markers, after the findings.
    lines.push(...sectionLines(evidence, detail));
    const open = notConcluded(report).filter((r) => r.state !== "not-applicable");
    if (open.length > 0) {
      push();
      push(`## ${t("semfin_open_title")}`);
      lines.push(...openLines(report, open));
    }
    push(DATA_END);
    const again = methodsToRepeat(report);
    if (again.length > 0) {
      push();
      push(`## ${t("semfin_agent_after")}`);
      // The options the person chose for this review go with it; the others resolve again as they did.
      const chosen = (report.options ?? []).filter((o) => o.origin === "request").map((o) => ` --${o.id}=${o.value}`).join("");
      push(`jgates semantic run --method ${again.join(",")}${chosen}`);
    }
    return `${lines.join("\n")}\n`;
  }

  /** The report as a Markdown document: to attach to a ticket or keep with the change. */
  function markdownText(report: FinalReportData, evidence: ReviewEvidence | null = null, detail: EvidenceDetail = "concise"): string {
    const lines: string[] = [];
    const push = (line = ""): void => void lines.push(line);
    const verdict = verdictOf(report);
    push(`# ${t(report.kind === "selection" ? "semfin_title_queue" : "semfin_title_run")}`);
    push();
    push(`- ${t("semfin_md_id")}: \`${report.id}\``);
    if (report.workspace.name) push(`- ${t("semfin_md_project")}: ${report.workspace.name}`);
    if (reviewedBy(report)) push(`- ${t("semfin_md_review")}: ${reviewedBy(report)}`);
    for (const note of policyNotes(report)) push(`- ${note}`);
    if (report.startedAt) push(`- ${t("semfin_md_when")}: ${report.finishedAt ? t("semfin_md_span", { from: report.startedAt, to: report.finishedAt }) : report.startedAt}`);
    push(`- ${t("semfin_md_reviews")}: ${countsLine(report)}`);
    push(`- ${t("semfin_md_usage")}: ${usageLine(report)}`);
    push();
    push(`**${verdict.text}** ${verdictRest(report, verdict)}`);
    for (const lead of leadLines(evidence)) {
      push();
      push(`**${lead}**`);
    }
    push();
    push(`## ${t("semfin_findings_title")}`);
    push();
    if (report.findings.length === 0) push(t("semfin_findings_none"));
    report.findings.forEach((f, i) => {
      push(`### ${i + 1}. ${oneLine(f.safe.title)}`);
      push();
      push(`- ${t("semfin_md_severity")}: ${severityName(f.severity)} · ${confirmationName(f.confirmation)}`);
      push(`- ${t("semfin_md_where")}: ${f.locations.length > 0 ? f.locations.map((l) => `\`${locationText(l)}\``).join(", ") : t("semfin_no_location")}`);
      push(`- ${t("semfin_md_category")}: ${oneLine(f.category)}`);
      push(`- ${t("semfin_found_by", { methods: f.sources.map((s) => methodName(s.method)).join(", ") })}`);
      for (const line of seriesNotes(report, f)) push(`- ${line}`);
      if (f.safe.detail) {
        push();
        push(oneLine(f.safe.detail));
      }
      push();
    });
    const series = seriesLines(report);
    if (series.length > 0) {
      push(`## ${t("semfin_series_title")}`);
      push();
      lines.push(...series);
      push();
    }
    const evidenceLines = sectionLines(evidence, detail);
    if (evidenceLines.length > 0) {
      // sectionLines opens each section with an empty line; a finding above already ends with one.
      lines.push(...(report.findings.length > 0 ? evidenceLines.slice(1) : evidenceLines));
      push();
    }
    const open = notConcluded(report);
    if (open.length > 0) {
      push(`## ${t("semfin_open_title")}`);
      push();
      push(`| ${t("semfin_col_review")} | ${t("semfin_col_state")} | ${t("semfin_col_why")} |`);
      push("| --- | --- | --- |");
      for (const r of open) {
        const why = reviewReason(report, r);
        push(`| ${cell(reviewName(r))} | ${cell(stateName(r.state))} | ${cell([why.text, ...why.details].join(" "))} |`);
      }
      push();
    }
    push(`_${t("semfin_rest_advisory")}_`);
    return `${lines.join("\n")}\n`;
  }

  /** The report as plain text, for a terminal. */
  function plainText(report: FinalReportData, evidence: ReviewEvidence | null = null, detail: EvidenceDetail = "concise"): string {
    const lines: string[] = [];
    const push = (line = ""): void => void lines.push(line);
    const verdict = verdictOf(report);
    push(`${t(report.kind === "selection" ? "semfin_title_queue" : "semfin_title_run")}: ${report.id}`);
    if (reviewedBy(report)) push(reviewedBy(report));
    for (const note of policyNotes(report)) push(note);
    push(countsLine(report));
    push();
    push(`${verdict.text} ${verdictRest(report, verdict)}`);
    lines.push(...leadLines(evidence));
    push();
    push(report.records > report.findings.length ? `${t("semfin_findings_title")}: ${t("semfin_count_merged", { count: report.findings.length, records: report.records })}` : `${t("semfin_findings_title")}: ${t("semfin_count", { count: report.findings.length })}`);
    if (report.findings.length === 0) push(t("semfin_findings_none"));
    report.findings.forEach((f, i) => lines.push(...findingLines(f, i, report)));
    const series = seriesLines(report);
    if (series.length > 0) lines.push("", `${t("semfin_series_title")}:`, ...series);
    lines.push(...sectionLines(evidence, detail));
    const open = notConcluded(report);
    if (open.length > 0) {
      push();
      push(`${t("semfin_open_title")}:`);
      lines.push(...openLines(report, open));
    }
    push();
    push(usageLine(report));
    return `${lines.join("\n")}\n`;
  }

  return { methodName, stageLabel, severityName, confirmationName, stateName, notApplicableText, headlineText, explain, reviewReason, verdictOf, verdictRest, reviewedBy, policyNotes, countsLine, usageLine, sectionLines, agentText, markdownText, plainText, sliceName, reviewName, seriesNotes, seriesLines };
}
