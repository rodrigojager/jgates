// The final report of Semantic work as a person reads it: the verdict in one sentence, how each review ended, every
// finding of every method in one list (the same problem found by more than one method once), what did not conclude
// and why, and the hand-over to a coding agent. The queue screen shows it when the queue ends; the result of one run
// offers the same hand-over.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "../../api";
import { ErrorNotice, Pill } from "../../components/common";
import { formatDateTime } from "../../components/format";
import { Icon, type IconName } from "../../components/icons";
import { IconButton } from "../../components/page";
import { useToast } from "../../components/Toast";
import { t, tOr } from "../../i18n";
import { countSemanticPhases } from "../../../../src/core/semantic-mascots/index";
import { slicePhaseCounts, sliceRows, type ReportSliceRow } from "../../../../src/core/semantic/report-text";
import { PhaseCards, type SemanticMascotSnapshot } from "../semantic-run/SemanticMascotStrip";
import { useActiveWork, type ActiveWork } from "./active";
import { ReportReproduction } from "./ReportReproduction";
import { newReviewWith } from "./Resume";
import { EvidenceSections, HANDOVER_ID, loadEvidence, openPhase, phaseFacts, UnderVerdictSections, useEvidence, type ReviewEvidence } from "./EvidenceSections";
import { FindingEvidence } from "./FindingEvidence";
import { agentText, confirmationName, locationText, markdownText, notConcluded, reviewName, reviewReason, seriesNotes, severityName, sliceName, stateName, verdictOf, verdictRest, type EvidenceDetail, type FinalFinding, type FinalReport, type ReviewState } from "./handover";
import { methodName } from "./method-name";
import { Verdict } from "./Verdict";
import "./final-report.css";

const SEVERITY_TONE: Record<string, "red" | "gold" | "blue"> = { blocking: "red", important: "red", suggestion: "blue" };
const STATE_TONE: Partial<Record<ReviewState, "green" | "gold" | "red">> = { passed: "green", failed: "red", incomplete: "gold", invalid: "red", cancelled: "gold" };

function download(filename: string, content: string, type: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/**
 * Copy for a coding agent, and the report as Markdown or JSON. `load` gives the report: the queue screen already has
 * it, the result of one run asks for it at the click. The evidence of the same review goes with it.
 */
export function HandOver({ load }: { load: () => Promise<FinalReport> }) {
  const handover = useHandOver(load);
  return (
    <div className="stack semfin-handover">
      {handover.actions}
      {handover.details}
    </div>
  );
}

/** The evidence of the review a report is about; a review whose evidence cannot be read is handed over without it. */
const evidenceOf = (report: FinalReport): Promise<ReviewEvidence | null> => loadEvidence(report.kind, report.id).catch(() => null);

/**
 * The hand-over in two parts, so a verdict can hold its actions: `actions` (copy for the agent, the main one, the
 * choice between the concise and the detailed copy, and the two exports as icon buttons) and `details` (what the copy
 * is, and the text to copy by hand when the browser refuses). `actions` is what the Folio phase card opens.
 */
function useHandOver(load: () => Promise<FinalReport>, known?: ReviewEvidence | null): { actions: ReactNode; details: ReactNode } {
  const toast = useToast();
  const [error, setError] = useState<unknown>(null);
  const [manual, setManual] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<EvidenceDetail>("concise");

  async function run(action: (report: FinalReport, evidence: ReviewEvidence | null) => Promise<void> | void): Promise<void> {
    setError(null);
    setBusy(true);
    try {
      const report = await load();
      await action(report, known !== undefined ? known : await evidenceOf(report));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  const copy = (): Promise<void> =>
    run(async (report, evidence) => {
      const text = agentText(report, evidence, detail);
      try {
        await navigator.clipboard.writeText(text);
        setManual(null);
        toast(t("semfin_copy_done"), "ok");
      } catch {
        // No clipboard here (permission, or a page that is not focused): the text is shown to be copied by hand.
        setManual(text);
        toast(t("semfin_copy_manual"), "warn");
      }
    });

  return {
    actions: (
      <div className="row wrap semfin-handover-actions" data-testid="semfin-handover" id={HANDOVER_ID} tabIndex={-1}>
        <button type="button" className="btn primary" onClick={copy} disabled={busy} data-testid="semfin-copy">
          <Icon name="copy" />
          {t("semfin_copy")}
        </button>
        <select value={detail} onChange={(e) => setDetail(e.target.value === "detailed" ? "detailed" : "concise")} aria-label={t("semev_detail_label")} data-testid="semfin-detail">
          <option value="concise">{t("semev_detail_concise")}</option>
          <option value="detailed">{t("semev_detail_detailed")}</option>
        </select>
        <IconButton icon="markdown" label={t("semfin_export_markdown")} onClick={() => void run((report, evidence) => download(`${report.id}.md`, markdownText(report, evidence, detail), "text/markdown"))} disabled={busy} testId="semfin-markdown" />
        <IconButton icon="json" label={t("semfin_export_json")} onClick={() => void run((report, evidence) => download(`${report.id}.json`, `${JSON.stringify(evidence ? { ...report, evidence } : report, null, 2)}\n`, "application/json"))} disabled={busy} testId="semfin-json" />
      </div>
    ),
    details: (
      <>
        <p className="muted small">{t("semfin_copy_hint")}</p>
        <p className="muted small">{t("semev_detail_hint")}</p>
        {error ? <ErrorNotice error={error} /> : null}
        {manual !== null ? (
          <label className="stack" style={{ gap: 6 }}>
            <span>{t("semfin_agent_label")}</span>
            <textarea readOnly rows={14} value={manual} data-testid="semfin-agent-text" onFocus={(e) => e.currentTarget.select()} />
          </label>
        ) : null}
      </>
    ),
  };
}

function FindingCard({ finding, onOpenRun, active, evidence, notes = [] }: { finding: FinalFinding; onOpenRun?: ((runId: string) => void) | undefined; active: ActiveWork | null; evidence: ReviewEvidence | null | undefined; notes?: string[] }) {
  return (
    <li className="semfin-finding" data-testid="semfin-finding" data-severity={finding.severity} data-confirmation={finding.confirmation}>
      <div className="row wrap semfin-finding-top">
        <Pill {...(SEVERITY_TONE[finding.severity] ? { tone: SEVERITY_TONE[finding.severity] as "red" | "blue" } : {})}>{severityName(finding.severity)}</Pill>
        <Pill tone={finding.confirmation === "confirmed" ? "red" : "gold"}>{confirmationName(finding.confirmation)}</Pill>
        <strong lang="en">{finding.title}</strong>
      </div>
      <div className="row wrap small muted">
        {finding.locations.map((l) => (
          <code key={locationText(l)}>{locationText(l)}</code>
        ))}
        <span>{finding.category}</span>
      </div>
      {finding.detail ? <p lang="en">{finding.detail}</p> : null}
      {/* A series: what the slices observed of this finding, each with the state of the slice it rests on. */}
      {notes.length > 0 ? (
        <ul className="small semfin-series-notes" data-testid="semfin-series-notes" style={{ listStyle: "none", padding: 0, margin: 0 }}>
          {notes.map((note) => (
            <li key={note}>
              <Icon name="info" /> {note}
            </li>
          ))}
        </ul>
      ) : null}
      <FindingEvidence refs={finding.refs ?? []} evidence={evidence} />
      <div className="row wrap small muted semfin-finding-foot">
        <span>
          {t("semfin_found_by", { methods: finding.sources.map((s) => methodName(s.method)).join(", ") })}
          {finding.records > 1 ? ` ${t("semfin_merged", { count: finding.records })}` : ""}
        </span>
        {onOpenRun
          ? finding.sources.map((s) => (
              <button key={s.runId} type="button" className="btn semfin-open" onClick={() => onOpenRun(s.runId)}>
                <Icon name="eye" />
                {finding.sources.length > 1 ? t("semfin_open_review_of", { method: methodName(s.method) }) : t("semfin_open_review")}
              </button>
            ))
          : null}
      </div>
      {/* A finding that waits for validation can be tried here, with the action of the review that found it; one that a
          reproduction confirmed keeps the way to that evidence (a finding the review confirmed by itself shows nothing). */}
      <ReportReproduction finding={finding} active={active} evidenceOnly={finding.confirmation === "confirmed"} />
    </li>
  );
}

/** The findings as one list from the most to the least serious, or under the method that found each. */
function Findings({ report, onOpenRun, active, evidence }: { report: FinalReport; onOpenRun?: ((runId: string) => void) | undefined; active: ActiveWork | null; evidence: ReviewEvidence | null | undefined }) {
  const [grouping, setGrouping] = useState<"severity" | "method">("severity");
  const [severity, setSeverity] = useState("all");
  const [confirmation, setConfirmation] = useState("all");
  const severities = useMemo(() => [...new Set(report.findings.map((f) => f.severity))], [report.findings]);
  const shown = report.findings.filter((f) => (severity === "all" || f.severity === severity) && (confirmation === "all" || f.confirmation === confirmation));
  const groups: Array<{ id: string; title: string; findings: FinalFinding[] }> =
    grouping === "severity"
      ? severities.map((s) => ({ id: s, title: severityName(s), findings: shown.filter((f) => f.severity === s) }))
      : report.reviews.map((r) => ({ id: r.runId ?? `${r.method}:${r.slice?.index ?? ""}`, title: reviewName(r), findings: shown.filter((f) => f.sources.some((s) => s.runId === r.runId)) }));
  return (
    <section className="stack" aria-labelledby="semfin-findings-title">
      <div>
        <h3 id="semfin-findings-title">{t("semfin_findings_title")}</h3>
        <p className="muted small">{t("semfin_findings_lead")}</p>
      </div>
      {report.findings.length === 0 ? (
        <p data-testid="semfin-none">{t("semfin_findings_none")}</p>
      ) : (
        <>
          <div className="row wrap semfin-filters">
            <div className="semfin-seg" role="group" aria-label={t("semfin_group_label")}>
              <button type="button" aria-pressed={grouping === "severity"} onClick={() => setGrouping("severity")} data-testid="semfin-by-severity">
                {t("semfin_group_severity")}
              </button>
              <button type="button" aria-pressed={grouping === "method"} onClick={() => setGrouping("method")} data-testid="semfin-by-method">
                {t("semfin_group_method")}
              </button>
            </div>
            <select value={severity} onChange={(e) => setSeverity(e.target.value)} aria-label={t("semfin_filter_severity")}>
              <option value="all">{t("semfin_filter_severity_all")}</option>
              {severities.map((s) => (
                <option key={s} value={s}>
                  {severityName(s)}
                </option>
              ))}
            </select>
            <select value={confirmation} onChange={(e) => setConfirmation(e.target.value)} aria-label={t("semfin_filter_confirmation")}>
              <option value="all">{t("semfin_filter_confirmation_all")}</option>
              <option value="confirmed">{confirmationName("confirmed")}</option>
              <option value="needs-validation">{confirmationName("needs-validation")}</option>
            </select>
            <span className="muted small" data-testid="semfin-count">
              {shown.length < report.findings.length ? t("semfin_count_shown", { shown: shown.length, total: report.findings.length }) : report.records > report.findings.length ? t("semfin_count_merged", { count: report.findings.length, records: report.records }) : t("semfin_count", { count: report.findings.length })}
            </span>
          </div>
          {shown.length === 0 ? <p className="muted">{t("semfin_filter_empty")}</p> : null}
          {groups
            .filter((g) => g.findings.length > 0)
            .map((g) => (
              <div key={g.id} className="stack" style={{ gap: 8 }}>
                <h4 className="eyebrow">{g.title}</h4>
                <ul className="semfin-findings">
                  {g.findings.map((f) => (
                    <FindingCard key={f.key} finding={f} onOpenRun={onOpenRun} active={active} evidence={evidence} notes={seriesNotes(report, f)} />
                  ))}
                </ul>
              </div>
            ))}
        </>
      )}
    </section>
  );
}

/** The reviews that gave no answer about the code, each with its reason and the way to its own screen. */
function NotConcluded({ report, onOpenRun }: { report: FinalReport; onOpenRun?: ((runId: string) => void) | undefined }) {
  const rows = notConcluded(report);
  if (rows.length === 0) return null;
  const notRun = rows.filter((r) => r.state === "not-run").map((r) => r.method);
  return (
    <section className="stack" aria-labelledby="semfin-open-title">
      <div>
        <h3 id="semfin-open-title">{t("semfin_open_title")}</h3>
        <p className="muted small">{t("semfin_open_lead")}</p>
      </div>
      <div className="table-wrap">
        <table className="semfin-table" data-testid="semfin-open">
          <thead>
            <tr>
              <th scope="col">{t("semfin_col_review")}</th>
              <th scope="col">{t("semfin_col_state")}</th>
              <th scope="col">{t("semfin_col_why")}</th>
              <th scope="col">
                <span className="sr-only">{t("semfin_col_open")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const why = reviewReason(report, r);
              const tone = STATE_TONE[r.state];
              return (
                <tr key={r.runId ?? `${r.method}:${r.slice?.index ?? ""}`} data-state={r.state}>
                  <th scope="row">
                    {report.reviews.indexOf(r) + 1}. {reviewName(r)}
                  </th>
                  <td>
                    <Pill {...(tone ? { tone } : {})}>{stateName(r.state)}</Pill>
                  </td>
                  <td>
                    {why.text}
                    {why.details.length > 0 ? (
                      <ul className="small muted">
                        {why.details.map((d) => (
                          <li key={d} lang="en">
                            {d}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </td>
                  <td>
                    {onOpenRun && r.runId && r.state !== "not-applicable" ? (
                      <button type="button" className="linklike" onClick={() => onOpenRun(r.runId as string)}>
                        {t("semfin_open_review")}
                      </button>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {/* Methods the queue never reached have no review to open: their way on is a new review with just them. */}
      {notRun.length > 0 ? (
        <div>
          <button type="button" className="btn" data-testid="semfin-run-rest" onClick={() => newReviewWith(notRun)}>
            <Icon name="spark" />
            {t("semres_run_rest", { count: notRun.length })}
          </button>
        </div>
      ) : null}
    </section>
  );
}

/** A series: one row per slice with its state, how many of its reviews completed, and each review with the way to it. */
function SeriesSlices({ report, onOpenRun }: { report: FinalReport; onOpenRun?: ((runId: string) => void) | undefined }) {
  const rows = sliceRows(report);
  if (rows.length === 0) return null;
  return (
    <section className="stack" aria-labelledby="semfin-series-title" data-testid="semfin-series">
      <div>
        <h3 id="semfin-series-title">{t("semfin_series_title")}</h3>
        <p className="muted small">{t("semfin_series_observed")}</p>
      </div>
      <ol className="stack" style={{ gap: 8, margin: 0, paddingLeft: 20 }}>
        {rows.map((row) => {
          const tone = STATE_TONE[row.state];
          return (
            <li key={row.slice.index} data-testid="semfin-series-slice" data-state={row.state} data-kind={row.slice.kind}>
              <div className="row wrap">
                <strong style={{ overflowWrap: "anywhere" }}>{sliceName(row.slice)}</strong>
                <Pill {...(tone ? { tone } : {})}>{stateName(row.state)}</Pill>
                <span className="muted small">{t("semfin_series_complete", { complete: row.complete, total: row.applicable })}</span>
              </div>
              <ul className="row wrap small muted" style={{ listStyle: "none", padding: 0, margin: "4px 0 0" }}>
                {row.reviews.map((r) => (
                  <li key={r.runId ?? r.method}>
                    {onOpenRun && r.runId && r.state !== "not-applicable" ? (
                      <button type="button" className="linklike" onClick={() => onOpenRun(r.runId as string)}>
                        {methodName(r.method)}
                      </button>
                    ) : (
                      methodName(r.method)
                    )}{" "}
                    ({stateName(r.state)})
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** The one line under the title: who reviewed, how, and when. */
export function reportMeta(report: FinalReport): string {
  return [
    t("semfin_meta_reviews", { count: report.reviews.length }),
    report.provider,
    report.model,
    report.rigor ? tOr(`semres_rigor_${report.rigor}`, report.rigor) : null,
    report.scope ? tOr(`semres_mode_${report.scope}`, report.scope) : null,
    report.startedAt ? formatDateTime(report.startedAt) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

const TILES: Array<{ id: string; icon: IconName; states: ReviewState[] }> = [
  { id: "passed", icon: "check", states: ["passed"] },
  { id: "failed", icon: "alert", states: ["failed"] },
  { id: "open", icon: "hourglass", states: ["incomplete", "invalid", "cancelled", "not-run"] },
  { id: "not_applicable", icon: "info", states: ["not-applicable"] },
];

const tileCount = (report: FinalReport, states: ReviewState[]): number => states.reduce((sum, s) => sum + report.counts[s], 0);

/** The reviews that ran (so they have phases to count); a review that did not apply or never ran has none. */
const RAN: ReadonlySet<ReviewState> = new Set<ReviewState>(["passed", "failed", "incomplete", "invalid", "cancelled"]);

/**
 * The six phases over the reviews of the report: a phase is done when it completed in every review that ran, and
 * incomplete otherwise, with how many of them it completed in. Each run's phases are its mascots snapshot (GET
 * /api/semantic/runs/:id/mascots, the one the run screen reads). The count is over the reviews that ran, answered or
 * not: a run whose snapshot cannot be read leaves every phase it may have missed "unknown", never done. Null when no
 * review ran; undefined until the snapshots came.
 */
function usePhaseTotals(report: FinalReport): Array<{ mascot: string; state: string; applies: boolean; line: string }> | null | undefined {
  const ran = report.reviews.filter((r) => r.runId !== null && RAN.has(r.state));
  const runs = ran.map((r) => r.runId as string);
  // What the count depends on: a review of an ended queue changes when a resumed run or a reproduction settles.
  const key = report.reviews.map((r) => `${r.runId ?? "-"}:${r.state}`).join("|");
  // One place per review asked for: null where its snapshot did not come.
  const [snapshots, setSnapshots] = useState<Array<SemanticMascotSnapshot | null> | null>(null);
  useEffect(() => {
    if (runs.length === 0) {
      setSnapshots([]);
      return;
    }
    const abort = new AbortController();
    setSnapshots(null);
    void Promise.allSettled(runs.map((id) => api<{ mascots: SemanticMascotSnapshot | null }>("GET", `/api/semantic/runs/${encodeURIComponent(id)}/mascots`, undefined, abort.signal))).then((answers) => {
      if (abort.signal.aborted) return;
      setSnapshots(answers.map((a) => (a.status === "fulfilled" && a.value.mascots ? a.value.mascots : null)));
    });
    return () => abort.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  // Undefined while the snapshots are on their way: the report holds the room of the cards, so nothing below jumps.
  if (snapshots === null) return undefined;
  // A series counts its slices: a slice whose reviews never ran still counts, and never as done.
  if (report.series) return seriesPhaseTotals(sliceRows(report), (review) => (ran.includes(review) ? (snapshots[ran.indexOf(review)] ?? null) : undefined));
  if (snapshots.length === 0) return null;
  return phaseTotals(snapshots);
}

/**
 * The six phases over the slices of a series: each slice counts its own reviews that ran (`snapshotOf` gives undefined
 * for a review that did not run, null for one whose snapshot did not come), and the core (slicePhaseCounts) counts the
 * slices, a slice that did not finish never done. Null when no slice applies.
 */
export function seriesPhaseTotals(rows: ReportSliceRow[], snapshotOf: (review: ReportSliceRow["reviews"][number]) => SemanticMascotSnapshot | null | undefined): Array<{ mascot: string; state: string; applies: boolean; line: string }> | null {
  if (rows.length === 0) return null;
  const counts = slicePhaseCounts(
    rows.map((row) => {
      const snapshots = row.reviews.map(snapshotOf).filter((s): s is SemanticMascotSnapshot | null => s !== undefined);
      return { state: row.state, phases: countSemanticPhases(snapshots) };
    }),
  );
  return counts.map(({ mascot, state, applies, done, total, missing }) => ({
    mascot,
    state,
    applies,
    line: !applies ? t("semrun_mascot_not_applicable") : missing > 0 ? t("semfin_series_slices_unknown", { done, total, missing }) : t("semfin_series_slices", { done, total }),
  }));
}

/**
 * The six phases over the reviews asked for (`null`: a review whose snapshot did not come). A phase is done only when
 * every review answered and completed it; when it is not done in the reviews that answered it is incomplete; when it
 * is done in all of them but some did not answer, it is unknown. A phase is counted only over the reviews where it
 * applies (a general review has no independent verification): a review whose method does not have the phase neither
 * lowers nor raises its count, and a phase no review has reads "not part of this method". The counting is the core's
 * (countSemanticPhases); this words it.
 */
export function phaseTotals(snapshots: Array<SemanticMascotSnapshot | null>): Array<{ mascot: string; state: string; applies: boolean; line: string }> {
  return countSemanticPhases(snapshots).map(({ mascot, state, applies, done, total, missing }) => ({
    mascot,
    state,
    applies,
    line: !applies ? t("semrun_mascot_not_applicable") : missing > 0 ? t("semres_phase_reviews_unknown", { done, total, missing }) : t("semres_phase_reviews", { done, total }),
  }));
}

export function FinalReportView({ report, onOpenRun }: { report: FinalReport; onOpenRun?: (runId: string) => void }) {
  const verdict = verdictOf(report);
  // The evidence of the same review (a queue adds up its reviews): the cards count it and open it, the copy carries it.
  const evidence = useEvidence(report.kind, report.live ? null : report.id, report.reviews.map((r) => `${r.runId ?? "-"}:${r.state}`).join("|"));
  const handover = useHandOver(() => Promise.resolve(report), evidence);
  const phases = usePhaseTotals(report);
  // What the server runs now (another review): the reproduction actions of the findings wait for it.
  const active = useActiveWork();
  return (
    <div className="stack semfin" data-testid="semfin-report" data-verdict={verdict.tone}>
      <Verdict className="semfin-verdict" tone={verdict.tone} title={verdict.text} rest={verdictRest(report, verdict)} actions={handover.actions} titleTestId="semfin-verdict" />
      {handover.details}
      {!report.live ? <UnderVerdictSections evidence={evidence} /> : null}
      {phases === undefined ? <div className="phase-cards-reserved" aria-hidden="true" /> : phases ? <PhaseCards phases={phases} testId="semfin-phases" facts={phaseFacts(evidence)} onOpen={(mascot) => openPhase(mascot, evidence)} /> : null}
      <dl className="semfin-tiles">
        {TILES.map((tile) => (
          <div key={tile.id} data-testid={`semfin-tile-${tile.id}`} data-tile={tile.id}>
            <dd>
              <Icon name={tile.icon} />
              {tileCount(report, tile.states)}
            </dd>
            <dt>{t(`semfin_tile_${tile.id}`, { count: tileCount(report, tile.states) })}</dt>
          </div>
        ))}
        <div data-testid="semfin-tile-findings" data-tile="findings">
          <dd>
            <Icon name="search" />
            {report.findings.length}
          </dd>
          <dt>{t("semfin_tile_findings", { confirmed: verdict.confirmed })}</dt>
        </div>
      </dl>
      <SeriesSlices report={report} onOpenRun={onOpenRun} />
      <Findings report={report} onOpenRun={onOpenRun} active={active} evidence={evidence} />
      {!report.live ? <EvidenceSections evidence={evidence} /> : null}
      <NotConcluded report={report} onOpenRun={onOpenRun} />
      <p className="muted small">{t("semfin_usage", { calls: report.usage.calls, minutes: Math.max(1, Math.round(report.usage.durationMs / 60000)) })}</p>
    </div>
  );
}

/** The report of a queue or of one run, asked for from the server. */
export function loadFinalReport(kind: "selection" | "run", id: string, signal?: AbortSignal): Promise<FinalReport> {
  const path = kind === "selection" ? `/api/semantic/selections/${encodeURIComponent(id)}/final-report` : `/api/semantic/runs/${encodeURIComponent(id)}/final-report`;
  return api<{ report: FinalReport }>("GET", path, undefined, signal).then((answer) => answer.report);
}
