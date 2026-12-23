import { Pill } from "../../components/common";
import type { ReviewHeadline } from "../../../../src/core/semantic/report-text";
import { formatDateTime, formatDuration, formatNumber } from "../../components/format";
import { Icon } from "../../components/icons";
import { formatLocale, t, tOr } from "../../i18n";
import { AsvsReviewResults, type AsvsReviewReport } from "./AsvsReview";
import { DependencyDeploymentResults, type DependencyDeploymentReport } from "./DependencyDeployment";
import { useReproduction, type ReproFinding, type ReproReport } from "./Reproduction";
import { ResumeOffer, ResumedNote, type ResumeInfo, type ResumedFrom } from "./Resume";
import { ActiveWorkNotice, useActiveWork } from "./active";
import { EvidenceSections, UnderVerdictSections, type ReviewEvidence } from "./EvidenceSections";
import { FindingEvidence } from "./FindingEvidence";
import { HandOver, loadFinalReport } from "./FinalReport";
import { severityName } from "./handover";
import { methodName } from "./method-name";
import { explain, type Explanation } from "./reasons";
import { ProviderName } from "../../components/brand-icons";
import { EffectiveRunOptions, type EffectiveRunOption } from "../semantic-config/RunChoicesForm";

/** The report of GET /api/semantic/runs/:id/report (server/routes/semantic-views.ts). */
export interface SemanticReport {
  runId: string;
  lifecycle: string;
  decision: string | null;
  complete: boolean;
  partial: boolean;
  reviewState: string | null;
  /** The outcome's code, when it has one (METHOD_NOT_APPLICABLE). */
  code?: string | null;
  /** What a targeted method examines (null for a method that reviews the whole scope). */
  focus?: string | null;
  reason: string | null;
  /** The reason as facts to word here (null: `reason` is shown as recorded). */
  explanation?: Explanation | null;
  headline?: ReviewHeadline | null;
  summary: string | null;
  rigor: string | null;
  methods: string[];
  /** The run options the review used, with their origin (absent from an older server). */
  effectiveOptions?: EffectiveRunOption[];
  provider: string | null;
  model: string | null;
  mode: string | null;
  units: {
    examinedNow: string[];
    reused: string[];
    unresolved: Array<{ id: string; reason: string }>;
    outOfScope: Array<{ id: string; reason: string; code?: string }>;
    withFindings: string[];
  };
  scope: { subjects: number; toExamine: number; covered: number; repositoryFiles: number; claim: string | null; completion: number | null; repositoryCoverage: number | null; inheritedCoverage: string | null };
  investigation: { basis: string | null; subjects: number; examined: number; notExamined: number; evidence?: { observed: number; declared: number; available: number } | null; gaps: Array<Record<string, unknown>> } | null;
  /** `ref`: the occurrence the evidence of the review shows for the finding (null: its conclusion linked no candidate). */
  findings: Array<{ severity: string; confirmation: string; category: string; message: string; path: string | null; line: number | null; ref?: string | null } & ReproFinding>;
  /** The ASVS review's answers (null when the run did not run that method). */
  asvsReview?: AsvsReviewReport | null;
  dependencyDeployment?: DependencyDeploymentReport | null;
  /** The run's methods read source code, so its needs-validation findings can be reproduced. */
  reproducible?: boolean;
  /** The reproduction state of the findings (and, for a reproduction run, the run it reproduces). */
  reproduction?: ReproReport["reproduction"];
  /** Whether a new run can continue this one, and with which stages standing. */
  resume?: ResumeInfo;
  /** The earlier run this one continues (null when it is not a resumed run). */
  resumedFrom?: ResumedFrom | null;
  /** The queue this review belongs to (its first run's ID), null for a review started on its own. */
  selection?: string | null;
  confirmation: Record<string, number>;
  severity: Record<string, number>;
  usage: {
    calls: number;
    units?: { turns: number; processes: number; processTurns: number; processesWithoutTurns: number } | null;
    durationMs: number | null;
    cost: { reported: boolean; perCall: number | null; total: number | null } | null;
    tokens: { input: number; output: number; reported: boolean; overrun?: number } | null;
    budget: { limits: Record<string, unknown> | null; reserve: Record<string, unknown> | null; exhausted: { dimension?: string; stage?: string; message?: string } | null } | null;
  };
}

export const DECISION_TONE: Record<string, "green" | "gold" | "red" | "blue"> = { passed: "green", failed: "red", incomplete: "gold", invalid: "red", cancelled: "gold" };
const CONFIRMATION_TONE: Record<string, "green" | "gold" | "red" | "blue"> = { confirmed: "red", "needs-validation": "gold", rejected: "blue" };

export function formatWhen(iso: string | null): string {
  return iso ? formatDateTime(iso) : "-";
}

/** Units of a group shown at once; the rest are counted on a last line. */
const UNITS_SHOWN = 300;

const percent = (value: number | null): string => (value === null ? "-" : `${Math.round(value * 100)}%`);

function UnitList({ id, title, hint, items, testId }: { id: string; title: string; hint: string; items: Array<{ id: string; reason?: string; code?: string }>; testId: string }) {
  return (
    <section className="card flat stack" aria-labelledby={id} data-testid={testId} data-count={items.length}>
      <div className="between">
        <h3 id={id}>{title}</h3>
        <strong>{items.length}</strong>
      </div>
      <p className="muted small">{hint}</p>
      {items.length > 0 ? (
        <details>
          <summary>{t("semres_units_show")}</summary>
          <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
            {items.slice(0, UNITS_SHOWN).map((u) => {
              const codeText = u.code ? tOr(`semres_unit_reason_${u.code}`, u.reason ? "" : u.code) : "";
              return (
                <li key={u.id}>
                  <code>{u.id}</code>
                  {codeText ? <span className="muted"> · {codeText}</span> : null}
                  {u.reason && u.reason !== codeText ? <span className="muted"> · {u.reason}</span> : null}
                </li>
              );
            })}
            {items.length > UNITS_SHOWN ? <li className="muted">{t("semres_list_more", { count: items.length - UNITS_SHOWN })}</li> : null}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

/** Results of a Semantic run: the four unit groups, scope completion apart from repository coverage, confirmation apart from severity, and usage. */
export function SemanticResultsView({ report, evidence }: { report: SemanticReport; evidence?: ReviewEvidence | null | undefined }) {
  const decision = report.decision ?? "-";
  const u = report.units;
  const exhausted = report.usage.budget?.exhausted ?? null;
  const { units, tokens } = report.usage;
  // What the server runs now: the other methods of the same selection, or any other review. Shown here, and the start
  // actions of this result wait for it.
  const working = useActiveWork();
  const active = working && working.runId !== report.runId ? working : null;
  const repro = useReproduction(report, active);
  const showReproduction = repro.offered || report.findings.some((f) => f.reproduction && f.reproduction.state !== "none");
  const why = explain(report.explanation, { provider: report.provider, recorded: report.reason });
  return (
    <div className="stack" data-testid="semantic-results" data-decision={decision} data-lifecycle={report.lifecycle}>
      <section className="card flat stack" aria-labelledby="semres-outcome">
        <div className="between wrap">
          <h2 id="semres-outcome">{t("semres_outcome_title")}</h2>
          <div className="row wrap" style={{ gap: 6 }}>
            {/* A method that does not apply sent nothing: said as that, not as a review that was left incomplete. */}
            {report.lifecycle === "interrupted" ? (
              // The process died before it wrote a decision: its state is that, not a decision ("-") of its own.
              <Pill tone="gold">{t("semres_interrupted")}</Pill>
            ) : report.code === "METHOD_NOT_APPLICABLE" && report.lifecycle !== "running" ? (
              <Pill tone="blue">{t("semres_not_applicable")}</Pill>
            ) : (
              <Pill tone={report.lifecycle === "running" ? "blue" : (DECISION_TONE[decision] ?? "blue")}>{report.lifecycle === "running" ? t("semres_running") : tOr(`semres_decision_${decision}`, decision)}</Pill>
            )}
            {/* An incomplete decision already says it: the second badge is for another decision that is not complete. */}
            {!report.complete && report.lifecycle === "settled" && decision !== "incomplete" ? <Pill tone="gold">{t("semres_not_complete")}</Pill> : null}
            <Pill tone="blue">{t("semres_advisory")}</Pill>
          </div>
        </div>
        {report.summary ? <p>{report.summary}</p> : null}
        {report.lifecycle === "interrupted" ? (
          <div className="notice warn" role="status" data-testid="semres-interrupted">
            <Icon name="alert" />
            <span>{t("semres_interrupted_text")}</span>
          </div>
        ) : null}
        {/* Why a run did not complete is what the person came to read: shown as a notice, not as a footnote. */}
        {why ? (
          report.complete ? (
            <p className="small muted">{why.text}</p>
          ) : (
            <div className="notice warn" role="status" data-testid="semres-reason">
              <div className="stack" style={{ gap: 6 }}>
                <p>{why.text}</p>
                {why.details.length > 0 ? (
                  <>
                    <p className="small">{t("semres_why_details")}</p>
                    <ul className="small" data-testid="semres-reason-details">
                      {why.details.map((d) => (
                        <li key={d} lang="en">
                          {d}
                        </li>
                      ))}
                    </ul>
                  </>
                ) : null}
              </div>
            </div>
          )
        ) : null}
        {active ? <ActiveWorkNotice active={active} /> : null}
        {report.resumedFrom ? <ResumedNote from={report.resumedFrom} calls={report.usage.calls} /> : null}
        {report.resume && report.lifecycle !== "running" ? <ResumeOffer runId={report.runId} resume={report.resume} methods={report.methods} busy={active !== null} /> : null}
        <dl className="kv">
          <dt>{t("semres_rigor")}</dt>
          <dd>{report.rigor ? tOr(`semres_rigor_${report.rigor}`, report.rigor) : "-"}</dd>
          <dt>{t("semres_methods")}</dt>
          <dd data-testid="semres-methods">{report.methods.length > 0 ? report.methods.map(methodName).join(", ") : "-"}</dd>
          <dt>{t("semres_backend")}</dt>
          <dd>{report.provider ? <ProviderName provider={report.provider}>{[report.provider, report.model].filter(Boolean).join(" · ")}</ProviderName> : report.model || "-"}</dd>
          <dt>{t("semres_mode")}</dt>
          <dd>{report.mode ? tOr(`semsetup_mode_${report.mode}`, report.mode) : "-"}</dd>
          <EffectiveRunOptions options={report.effectiveOptions ?? []} testPrefix="semres-option" />
        </dl>
      </section>
      {report.lifecycle !== "running" ? <UnderVerdictSections evidence={evidence} /> : null}

      {report.dependencyDeployment ? <DependencyDeploymentResults report={report.dependencyDeployment} /> : null}

      <section className="stack" aria-labelledby="semres-units">
        <h2 id="semres-units">{t("semres_units_title")}</h2>
        <div style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))" }}>
          <UnitList id="semres-examined" testId="semres-examined" title={t("semres_examined")} hint={t("semres_examined_hint")} items={u.examinedNow.map((id) => ({ id }))} />
          <UnitList id="semres-reused" testId="semres-reused" title={t("semres_reused")} hint={t("semres_reused_hint")} items={u.reused.map((id) => ({ id }))} />
          <UnitList id="semres-unresolved" testId="semres-unresolved" title={t("semres_unresolved")} hint={t("semres_unresolved_hint")} items={u.unresolved} />
          <UnitList id="semres-out" testId="semres-out" title={t("semres_out_of_scope")} hint={t("semres_out_of_scope_hint")} items={u.outOfScope} />
        </div>
      </section>

      {report.asvsReview ? <AsvsReviewResults review={report.asvsReview} /> : null}

      <section className="card flat stack" aria-labelledby="semres-coverage">
        <h2 id="semres-coverage">{t("semres_coverage_title")}</h2>
        <div style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))" }}>
          <div className="stack" style={{ gap: 4 }} data-testid="semres-scope-completion">
            <span className="small muted">{t("semres_scope_completion")}</span>
            <strong>{percent(report.scope.completion)}</strong>
            <progress max={1} value={report.scope.completion ?? 0} aria-label={t("semres_scope_completion")} />
            <span className="small">{t("semres_scope_completion_detail", { covered: report.scope.covered, subjects: report.scope.subjects })}</span>
          </div>
          <div className="stack" style={{ gap: 4 }} data-testid="semres-repository-coverage">
            <span className="small muted">{t("semres_repository_coverage")}</span>
            <strong>{percent(report.scope.repositoryCoverage)}</strong>
            <progress max={1} value={report.scope.repositoryCoverage ?? 0} aria-label={t("semres_repository_coverage")} />
            <span className="small">{t("semres_repository_coverage_detail", { covered: report.scope.covered, files: report.scope.repositoryFiles })}</span>
          </div>
        </div>
        {report.scope.claim === "scope-only" ? (
          <div className="notice" role="note">
            <Icon name="info" />
            <span>{t("semres_claim_scope_only")}</span>
          </div>
        ) : null}
        {report.investigation ? (
          <>
            <p className="small muted">{t("semres_investigation_coverage", { examined: report.investigation.examined, subjects: report.investigation.subjects, gaps: report.investigation.gaps.length })}</p>
            <p className="small muted">{report.investigation.evidence
              ? t("semres_investigation_evidence", report.investigation.evidence)
              : t("semres_investigation_evidence_unavailable")}</p>
          </>
        ) : null}
      </section>

      <section className="card flat stack" aria-labelledby="semres-findings">
        <h2 id="semres-findings">{t("semres_findings_title")}</h2>
        <p className="muted small">{t("semres_findings_lead")}</p>
        {repro.note}
        {repro.all}
        {repro.panel}
        <div className="row wrap" style={{ gap: 6 }} data-testid="semres-confirmation">
          {(["confirmed", "needs-validation", "rejected"] as const).map((c) => (
            <Pill key={c} tone={CONFIRMATION_TONE[c]}>
              {t(`semres_confirmation_${c}`)}: {report.confirmation[c] ?? 0}
            </Pill>
          ))}
        </div>
        {report.findings.length === 0 ? (
          <p>{report.lifecycle === "running" ? t("semres_findings_pending") : t("semres_findings_none")}</p>
        ) : (
          <div className="table-wrap">
            <table aria-label={t("semres_findings_title")}>
              <thead>
                <tr>
                  <th scope="col">{t("semres_col_finding")}</th>
                  <th scope="col">{t("semres_col_severity")}</th>
                  <th scope="col">{t("semres_col_confirmation")}</th>
                  <th scope="col">{t("semres_col_location")}</th>
                  {showReproduction ? <th scope="col">{t("semres_col_reproduction")}</th> : null}
                </tr>
              </thead>
              <tbody>
                {report.findings.map((f, i) => (
                  <tr key={`${f.path}:${f.line}:${i}`} data-severity={f.severity} data-confirmation={f.confirmation}>
                    <th scope="row">
                      {f.message}
                      <div className="small muted">{f.category}</div>
                      <FindingEvidence refs={[f.ref]} evidence={evidence} />
                    </th>
                    <td>{severityName(f.severity)}</td>
                    <td>
                      <Pill tone={CONFIRMATION_TONE[f.confirmation] ?? "blue"}>{tOr(`semres_confirmation_${f.confirmation}`, f.confirmation)}</Pill>
                    </td>
                    <td>{f.path ? <code>{f.line !== null ? `${f.path}:${f.line}` : f.path}</code> : "-"}</td>
                    {showReproduction ? <td>{repro.cell(f)}</td> : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {/* Copy and export the saved report even when the review stopped before recording a finding. */}
        {report.lifecycle !== "running" ? (
          <div className="stack semfin" style={{ gap: 8 }}>
            <h3>{t("semfin_handover_title")}</h3>
            <HandOver load={() => loadFinalReport("run", report.runId)} />
          </div>
        ) : null}
      </section>

      {report.lifecycle !== "running" ? <EvidenceSections evidence={evidence} /> : null}

      <section className="card flat stack" aria-labelledby="semres-usage">
        <h2 id="semres-usage">{t("semres_usage_title")}</h2>
        <dl className="kv" data-testid="semres-usage">
          <dt>{t("semres_usage_calls")}</dt>
          <dd>
            {units ? <>
              {units.turns > 0 || units.processes === 0 ? <div>{t("semres_usage_turns", { count: units.turns })}</div> : null}
              {units.processes > 0 ? <div>{t("semres_usage_processes", { count: units.processes })}</div> : null}
              {units.processes > units.processesWithoutTurns ? <div>{t("semres_usage_process_turns", { count: units.processTurns })}</div> : null}
              {units.processesWithoutTurns > 0 ? <div>{t("semres_usage_process_turns_unknown", { count: units.processesWithoutTurns })}</div> : null}
            </> : t("semres_usage_units_unavailable", { count: report.usage.calls })}
          </dd>
          <dt>{t("semres_usage_tokens")}</dt>
          <dd>{report.usage.tokens ? t(report.usage.tokens.reported ? "semres_usage_tokens_value" : "semres_usage_tokens_estimated", { input: formatNumber(report.usage.tokens.input), output: formatNumber(report.usage.tokens.output) }) : "-"}</dd>
          {tokens?.overrun ? <>
            <dt>{t("semres_usage_token_overrun")}</dt>
            <dd>{formatNumber(tokens.overrun)}</dd>
          </> : null}
          <dt>{t("semres_usage_cost")}</dt>
          <dd>{report.usage.cost?.reported && report.usage.cost.total !== null ? formatNumber(report.usage.cost.total, 6) : t("semres_usage_cost_unreported")}</dd>
          <dt>{t("semres_usage_duration")}</dt>
          <dd>{report.usage.durationMs !== null ? formatDuration(report.usage.durationMs) : "-"}</dd>
        </dl>
        {exhausted ? (
          <div className="notice warn" role="status">
            <Icon name="alert" />
            <span>{t("semres_budget_exhausted", { detail: exhausted.message ?? exhausted.dimension ?? "-" })}</span>
          </div>
        ) : null}
      </section>
    </div>
  );
}
