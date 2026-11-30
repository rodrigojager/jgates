// The words of a Semantic final report, written once for the screen and for the terminal: the verdict in a sentence,
// why a review did not conclude, the safe text for a coding agent, the Markdown document and the plain text. Both
// sides give their own way to read the catalog (the texts live in src/i18n/semantic-report.<locale>.json, which the
// interface bundles and the CLI reads), so a screen and `jgates semantic report` never say different things.
//
// This module imports nothing at run time: the interface bundles it as it is.

/** How a host reads the catalog: a text by key, and a text by key with something to show when the key has none. */
export interface ReportWords {
  t: (key: string, params?: Record<string, string | number>) => string;
  tOr: (key: string, fallback: string) => string;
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
  counts: Record<ReviewState, number>;
  records: number;
  findings: ReportFinding[];
  reviews: ReportReview[];
  usage: { calls: number; durationMs: number };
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
export const locationText = (l: { path: string; line: number | null }): string => (l.line === null ? l.path : `${l.path}:${l.line}`);

/** The reviews that gave no answer about the code. */
export function notConcluded(report: FinalReportData): ReportReview[] {
  return report.reviews.filter((r) => r.state !== "passed" && r.state !== "failed" && r.state !== "running" && r.state !== "waiting");
}

/** The words of a report in one language, from the catalog a host reads. */
export function createReportText({ t, tOr }: ReportWords) {
  /** The name of a review method as people read it; an unknown method shows its ID. */
  const methodName = (id: string): string => tOr(`semres_method_${id}`, tOr(`semcfg_method_${id}`, id));
  /** The name of a stage of a review, by the last part of its ID. */
  const stageLabel = (id: string): string => {
    const base = id.slice(id.lastIndexOf("/") + 1);
    return tOr(`semrun_stage_${base.replace(/[^a-z0-9]+/gi, "_")}`, base);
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
    [report.provider, report.model, report.rigor ? tOr(`semres_rigor_${report.rigor}`, report.rigor) : null, report.scope ? tOr(`semres_mode_${report.scope}`, report.scope) : null].filter(Boolean).join(" · ");

  const countsLine = (report: FinalReportData): string =>
    COUNTED.filter((state) => report.counts[state] > 0)
      .map((state) => t(`semfin_n_${state}`, { count: report.counts[state] }))
      .join(", ");

  const usageLine = (report: FinalReportData): string => t("semfin_usage", { calls: report.usage.calls, minutes: Math.max(1, Math.round(report.usage.durationMs / 60000)) });

  function findingLines(f: ReportFinding, index: number): string[] {
    const where = f.locations.length > 0 ? f.locations.map(locationText).join(", ") : t("semfin_no_location");
    return [
      `${index + 1}. [${severityName(f.severity)} · ${confirmationName(f.confirmation)}] ${where} (${oneLine(f.category)})`,
      `   ${oneLine(f.safe.title)}${f.safe.detail ? `: ${oneLine(f.safe.detail)}` : ""}`,
      `   ${t("semfin_found_by", { methods: f.sources.map((s) => methodName(s.method)).join(", ") })}`,
    ];
  }

  function openLines(report: FinalReportData, reviews: ReportReview[]): string[] {
    return reviews.map((r) => {
      const why = reviewReason(report, r);
      return `- ${methodName(r.method)} (${stateName(r.state)}): ${oneLine(why.text)}${why.details.length > 0 ? ` ${why.details.map(oneLine).join("; ")}` : ""}`;
    });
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
  function agentText(report: FinalReportData): string {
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
    push(countsLine(report));
    push(verdictOf(report).text);
    push();
    push(DATA_BEGIN);
    push(`## ${t("semfin_agent_findings", { count: report.findings.length })}`);
    if (report.findings.length === 0) push(t("semfin_findings_none"));
    report.findings.forEach((f, i) => lines.push(...findingLines(f, i)));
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
      push(`jgates semantic run --method ${again.join(",")}`);
    }
    return `${lines.join("\n")}\n`;
  }

  /** The report as a Markdown document: to attach to a ticket or keep with the change. */
  function markdownText(report: FinalReportData): string {
    const lines: string[] = [];
    const push = (line = ""): void => void lines.push(line);
    const verdict = verdictOf(report);
    push(`# ${t(report.kind === "selection" ? "semfin_title_queue" : "semfin_title_run")}`);
    push();
    push(`- ${t("semfin_md_id")}: \`${report.id}\``);
    if (report.workspace.name) push(`- ${t("semfin_md_project")}: ${report.workspace.name}`);
    if (reviewedBy(report)) push(`- ${t("semfin_md_review")}: ${reviewedBy(report)}`);
    if (report.startedAt) push(`- ${t("semfin_md_when")}: ${report.finishedAt ? t("semfin_md_span", { from: report.startedAt, to: report.finishedAt }) : report.startedAt}`);
    push(`- ${t("semfin_md_reviews")}: ${countsLine(report)}`);
    push(`- ${t("semfin_md_usage")}: ${usageLine(report)}`);
    push();
    push(`**${verdict.text}** ${verdictRest(report, verdict)}`);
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
      if (f.safe.detail) {
        push();
        push(oneLine(f.safe.detail));
      }
      push();
    });
    const open = notConcluded(report);
    if (open.length > 0) {
      push(`## ${t("semfin_open_title")}`);
      push();
      push(`| ${t("semfin_col_review")} | ${t("semfin_col_state")} | ${t("semfin_col_why")} |`);
      push("| --- | --- | --- |");
      for (const r of open) {
        const why = reviewReason(report, r);
        push(`| ${cell(methodName(r.method))} | ${cell(stateName(r.state))} | ${cell([why.text, ...why.details].join(" "))} |`);
      }
      push();
    }
    push(`_${t("semfin_rest_advisory")}_`);
    return `${lines.join("\n")}\n`;
  }

  /** The report as plain text, for a terminal. */
  function plainText(report: FinalReportData): string {
    const lines: string[] = [];
    const push = (line = ""): void => void lines.push(line);
    const verdict = verdictOf(report);
    push(`${t(report.kind === "selection" ? "semfin_title_queue" : "semfin_title_run")}: ${report.id}`);
    if (reviewedBy(report)) push(reviewedBy(report));
    push(countsLine(report));
    push();
    push(`${verdict.text} ${verdictRest(report, verdict)}`);
    push();
    push(report.records > report.findings.length ? `${t("semfin_findings_title")}: ${t("semfin_count_merged", { count: report.findings.length, records: report.records })}` : `${t("semfin_findings_title")}: ${t("semfin_count", { count: report.findings.length })}`);
    if (report.findings.length === 0) push(t("semfin_findings_none"));
    report.findings.forEach((f, i) => lines.push(...findingLines(f, i)));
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

  return { methodName, stageLabel, severityName, confirmationName, stateName, notApplicableText, headlineText, explain, reviewReason, verdictOf, verdictRest, reviewedBy, countsLine, usageLine, agentText, markdownText, plainText };
}
