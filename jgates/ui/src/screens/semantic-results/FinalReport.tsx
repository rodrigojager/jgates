// The final report of Semantic work as a person reads it: the verdict in one sentence, how each review ended, every
// finding of every method in one list (the same problem found by more than one method once), what did not conclude
// and why, and the hand-over to a coding agent. The queue screen shows it when the queue ends; the result of one run
// offers the same hand-over.
import { useMemo, useState } from "react";
import { api } from "../../api";
import { ErrorNotice, Pill } from "../../components/common";
import { formatDateTime } from "../../components/format";
import { Icon } from "../../components/icons";
import { useToast } from "../../components/Toast";
import { t, tOr } from "../../i18n";
import { SemanticMascot } from "../../mascots/semantic/SemanticMascot";
import { agentText, confirmationName, locationText, markdownText, notConcluded, reviewReason, severityName, stateName, verdictOf, verdictRest, type FinalFinding, type FinalReport, type ReviewState } from "./handover";
import { methodName } from "./method-name";
import "./final-report.css";

const SEVERITY_TONE: Record<string, "red" | "gold" | "blue"> = { blocking: "red", important: "red", suggestion: "blue" };
const STATE_TONE: Partial<Record<ReviewState, "green" | "gold" | "red">> = { passed: "green", failed: "red", incomplete: "gold", invalid: "red", cancelled: "gold" };
const MASCOT_STATE: Record<"red" | "gold" | "green", string> = { red: "failed", gold: "incomplete", green: "done" };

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
 * it, the result of one run asks for it at the click.
 */
export function HandOver({ load }: { load: () => Promise<FinalReport> }) {
  const toast = useToast();
  const [error, setError] = useState<unknown>(null);
  const [manual, setManual] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(action: (report: FinalReport) => Promise<void> | void): Promise<void> {
    setError(null);
    setBusy(true);
    try {
      await action(await load());
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  const copy = (): Promise<void> =>
    run(async (report) => {
      const text = agentText(report);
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

  return (
    <div className="stack semfin-handover" data-testid="semfin-handover">
      <div className="row wrap">
        <button type="button" className="btn primary" onClick={copy} disabled={busy} data-testid="semfin-copy">
          <Icon name="copy" />
          {t("semfin_copy")}
        </button>
        <button type="button" className="btn" onClick={() => run((report) => download(`${report.id}.md`, markdownText(report), "text/markdown"))} disabled={busy} data-testid="semfin-markdown">
          <Icon name="file" />
          {t("semfin_export_markdown")}
        </button>
        <button type="button" className="btn" onClick={() => run((report) => download(`${report.id}.json`, `${JSON.stringify(report, null, 2)}\n`, "application/json"))} disabled={busy} data-testid="semfin-json">
          <Icon name="file" />
          {t("semfin_export_json")}
        </button>
      </div>
      <p className="muted small">{t("semfin_copy_hint")}</p>
      {error ? <ErrorNotice error={error} /> : null}
      {manual !== null ? (
        <label className="stack" style={{ gap: 6 }}>
          <span>{t("semfin_agent_label")}</span>
          <textarea readOnly rows={14} value={manual} data-testid="semfin-agent-text" onFocus={(e) => e.currentTarget.select()} />
        </label>
      ) : null}
    </div>
  );
}

function FindingCard({ finding, onOpenRun }: { finding: FinalFinding; onOpenRun?: ((runId: string) => void) | undefined }) {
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
      <div className="row wrap small muted semfin-finding-foot">
        <span>
          {t("semfin_found_by", { methods: finding.sources.map((s) => methodName(s.method)).join(", ") })}
          {finding.records > 1 ? ` ${t("semfin_merged", { count: finding.records })}` : ""}
        </span>
        {onOpenRun
          ? finding.sources.map((s) => (
              <button key={s.runId} type="button" className="linklike" onClick={() => onOpenRun(s.runId)}>
                {finding.sources.length > 1 ? t("semfin_open_review_of", { method: methodName(s.method) }) : t("semfin_open_review")}
              </button>
            ))
          : null}
      </div>
    </li>
  );
}

/** The findings as one list from the most to the least serious, or under the method that found each. */
function Findings({ report, onOpenRun }: { report: FinalReport; onOpenRun?: ((runId: string) => void) | undefined }) {
  const [grouping, setGrouping] = useState<"severity" | "method">("severity");
  const [severity, setSeverity] = useState("all");
  const [confirmation, setConfirmation] = useState("all");
  const severities = useMemo(() => [...new Set(report.findings.map((f) => f.severity))], [report.findings]);
  const shown = report.findings.filter((f) => (severity === "all" || f.severity === severity) && (confirmation === "all" || f.confirmation === confirmation));
  const groups: Array<{ id: string; title: string; findings: FinalFinding[] }> =
    grouping === "severity"
      ? severities.map((s) => ({ id: s, title: severityName(s), findings: shown.filter((f) => f.severity === s) }))
      : report.reviews.map((r) => ({ id: r.runId ?? r.method, title: methodName(r.method), findings: shown.filter((f) => f.sources.some((s) => s.runId === r.runId)) }));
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
              {report.records > report.findings.length ? t("semfin_count_merged", { count: report.findings.length, records: report.records }) : t("semfin_count", { count: report.findings.length })}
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
                    <FindingCard key={f.key} finding={f} onOpenRun={onOpenRun} />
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
                <tr key={r.runId ?? r.method} data-state={r.state}>
                  <th scope="row">
                    {report.reviews.indexOf(r) + 1}. {methodName(r.method)}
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

const TILES: Array<{ id: string; states: ReviewState[] }> = [
  { id: "passed", states: ["passed"] },
  { id: "failed", states: ["failed"] },
  { id: "open", states: ["incomplete", "invalid", "cancelled", "not-run"] },
  { id: "not_applicable", states: ["not-applicable"] },
];

const tileCount = (report: FinalReport, states: ReviewState[]): number => states.reduce((sum, s) => sum + report.counts[s], 0);

export function FinalReportView({ report, onOpenRun }: { report: FinalReport; onOpenRun?: (runId: string) => void }) {
  const verdict = verdictOf(report);
  return (
    <div className="stack semfin" data-testid="semfin-report" data-verdict={verdict.tone}>
      <HandOver load={() => Promise.resolve(report)} />
      <div className="semfin-verdict" data-tone={verdict.tone} role="status">
        <SemanticMascot mascot="folio" state={MASCOT_STATE[verdict.tone]} label={t("semfin_mascot")} className="semfin-mascot" />
        <div>
          <strong data-testid="semfin-verdict">{verdict.text}</strong>
          <p>{verdictRest(report, verdict)}</p>
        </div>
      </div>
      <dl className="semfin-tiles">
        {TILES.map((tile) => (
          <div key={tile.id} data-testid={`semfin-tile-${tile.id}`}>
            <dd>{tileCount(report, tile.states)}</dd>
            <dt>{t(`semfin_tile_${tile.id}`, { count: tileCount(report, tile.states) })}</dt>
          </div>
        ))}
        <div data-testid="semfin-tile-findings">
          <dd>{report.findings.length}</dd>
          <dt>{t("semfin_tile_findings", { confirmed: verdict.confirmed })}</dt>
        </div>
      </dl>
      <Findings report={report} onOpenRun={onOpenRun} />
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
