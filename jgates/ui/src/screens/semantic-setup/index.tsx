import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiError } from "../../api";
import { currentQuery, navigate } from "../../app/route";
import { ErrorNotice, Loading, Pill, Spinner, useAsync } from "../../components/common";
import { formatNumber } from "../../components/format";
import { Icon, type IconName } from "../../components/icons";
import { ActionBar, Fold, HubCard, IconButton, PageHeader } from "../../components/page";
import { Stepper } from "../../components/Stepper";
import { t, tOr } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { EffectiveRunOptions, MethodApplicabilityDetails, RunChoicesForm, methodLabel, type EffectiveRunOption, type MethodApplicability, type SemanticOptions } from "../semantic-config/RunChoicesForm";
import { problemsOf, readChoices, readScope, rememberOptions, requestBody, seriesOf, writeScope, type RunChoices, type ScopeChoices, type ScopeMode } from "./choices";
import { AGENT_LOGIN_BLOCKERS, PROVIDER_BLOCKERS, providerSummary, useSemanticInfo, type SemanticInfo } from "./provider-model";
import { ProviderPicker } from "./provider-step";
import "./setup.css";
import { ProviderName } from "../../components/brand-icons";
import { RepositorySummaryView } from "../semantic-results/sections/expectations";
import type { RepositorySummary } from "../../../../src/core/semantic-contributor/repository-summary";

export const screen: ScreenMeta = { id: "semantic-setup", path: "/semantic/setup", area: "semantic", navLabel: "semsetup_nav", navPath: "/semantic/setup", order: 52, icon: "spark" };

type Step = "provider" | "scope" | "choices" | "preview";
const STEPS: Step[] = ["provider", "scope", "choices", "preview"];
const MODES: ScopeMode[] = ["full", "selected", "incremental"];
/** Decimals of a cost: enough for the price of one cheap call, without the noise of the multiplication. */
const COST_DECIMALS = 6;

interface Reason {
  code: string;
  message: string;
  via?: string;
}

/** One comparison of a series (core/semantic-scope/types.ts SeriesSlice). */
interface SeriesSlice {
  index: number;
  label: string;
  base: string;
  target: string;
  kind: "step" | "whole";
}

/** The comparisons of a series before it starts: each slice with its commits, its reviews, and the budget of each review. */
function SeriesPreview({ series, queue, methods }: { series: NonNullable<Preview["resolution"]["series"]>; queue: NonNullable<Preview["queue"]>; methods: number }) {
  const each = queue.share?.maxCalls ?? 0;
  return (
    <section className="card flat stack" aria-labelledby="semsetup-series-title" data-testid="semsetup-series">
      <h2 id="semsetup-series-title">{t("semsetup_series_title")}</h2>
      <p className="small" data-testid="semsetup-series-lead" data-reviews={queue.cells.length} data-each={each}>
        {t("semsetup_series_lead", { slices: queue.slices, reviews: queue.cells.length, each, total: each * queue.cells.length })}
      </p>
      <ol className="small sem-method-list">
        {series.slices.map((s) => (
          <li key={s.index} data-kind={s.kind} data-testid="semsetup-series-slice">
            <strong>{t(`semsetup_series_kind_${s.kind}`)}</strong> {s.label}{" "}
            <span className="muted">
              · <code>{`${s.base.slice(0, 12)}..${s.target.slice(0, 12)}`}</code> · {t("semsetup_series_cells", { count: methods })}
            </span>
          </li>
        ))}
      </ol>
      <p className="small muted">{t("semsetup_series_commits")}</p>
    </section>
  );
}

/** The screen that shows and edits the instructions of the review methods (screens/semantic-instructions). */
const INSTRUCTIONS_HREF = "#/semantic/instructions";
/** A blocker of the plan that comes from the project's instruction files (.jgates/ai-review): its code starts with this. */
const INSTRUCTIONS_BLOCKER = "SEMANTIC_INSTRUCTIONS_";

/** POST /api/semantic/scope/preview: the plan a run with these choices would get, nothing started. */
interface Preview {
  methods?: Array<{
    id: string;
    title: string;
    available: boolean;
    selectedBy: "purpose" | "explicit";
    applicability: MethodApplicability;
    /** What the project (or the CI policy) changed in the method's instructions; absent from an older server. */
    instructions?: { customized: boolean; source: "project" | "policy"; parts: Array<{ part: string; file: string }> };
  }>;
  methodSelection?: "purpose" | "explicit";
  rigor: string;
  budget: { maxCalls?: number | null; maxTokens?: number | null } | null;
  /** The value of every run option the run would use, with its origin (absent from an older server). */
  effectiveOptions?: EffectiveRunOption[];
  /** What the validation option will run, forecast before any proposal exists (absent from an older server). */
  validation?: { mode: "off" | "generate" | "validate" | "compare"; upTo: number; runners: string[] };
  resolution: {
    mode: ScopeMode;
    subjects: Array<{ path: string; change: string; disposition: "examine" | "reused"; reasons: Reason[] }>;
    context: Array<{ path: string; relation: string; depth: number; bytes: number; reasons: Reason[] }>;
    impact: { unknowns: Array<{ code: string; path: string; message: string }>; recommendedExpansion: Array<{ path: string; reasons: Reason[] }> };
    exclusions: { patterns: string[]; excluded: Array<{ path: string; reason: Reason }> };
    reuse: { baselineRunId: string | null; reexamined?: Array<{ id: string; reasons: Reason[] }>; reused: Array<{ id: string; reasons: Reason[] }>; invalidated: Array<{ id: string; reasons: Reason[] }>; notCarried: Array<{ id: string; reasons: Reason[] }> };
    inheritedCoverage: { state: string; message: string };
    completion: { repositoryFiles: number; subjects: number; toExamine: number; reused: number; context: number; excluded: number; claim: string };
    warnings: Array<{ code: string; message: string }>;
    /** A dependent series: every reference with its commit and the slices that run. */
    series?: { base: string; baseRef: string; commits: Array<{ ref: string; commit: string }>; slices: SeriesSlice[] } | null;
  };
  /** A series: every cell (slice and method) it would run and the budget of each. */
  queue?: { cells: Array<{ slice: SeriesSlice | null; method: string }>; share: { maxCalls: number; maxTokens: number | null } | null; slices: number } | null;
  ready: boolean;
  blockers: Array<{ code: string; message: string }>;
  /** The Quality run attached as evidence, as the server resolved the ID sent (null: none attached or not found). */
  quality?: string | null;
  /** Only with asvs-review chosen: the requirements it will review and what it may cost. */
  asvsReview?: {
    qualityRun: string | null;
    qualityInput?: { source: "current" | "stale" | "unknown"; settings: "current" | "changed" | "unknown"; changed: string[] };
    asvsVersion: string | null;
    level: number | null;
    count: number;
    units: Array<{ id: string }>;
    budget: { maxCalls: number };
  } | null;
  /** Only for a Contributor review whose scope resolved: what the repository expects of the change, read from the base. */
  contributor?: { summary: RepositorySummary } | null;
}

/**
 * The cost line of the validation option: the proposals do not exist before the review, so it states the mode and an
 * upper bound of the test runs (containers, no model call); the result shows what ran.
 */
function ValidationForecastLine({ forecast }: { forecast: NonNullable<Preview["validation"]> }) {
  const runs = forecast.mode === "validate" || forecast.mode === "compare";
  const text = !runs
    ? t(forecast.mode === "off" ? "semsetup_est_validation_off" : "semsetup_est_validation_generate")
    : forecast.upTo === 0
      ? t("semsetup_est_validation_none")
      : t(forecast.mode === "compare" ? "semsetup_est_validation_compare" : "semsetup_est_validation_validate", { upTo: forecast.upTo, runners: forecast.runners.join(", ") });
  return (
    <>
      <dt>{t("semsetup_est_validation")}</dt>
      <dd data-testid="semsetup-validation" data-mode={forecast.mode} data-up-to={forecast.upTo}>
        {text}
      </dd>
    </>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="stack" style={{ gap: 4 }}>
      <span>{label}</span>
      {children}
      {hint ? <span className="small muted">{hint}</span> : null}
    </label>
  );
}

function PreviewList({ id, title, count, children }: { id: string; title: string; count: number; children: ReactNode }) {
  return (
    <section className="card flat stack" aria-labelledby={id} data-testid={id} data-count={count}>
      <div className="between">
        <h3 id={id}>{title}</h3>
        <strong>{count}</strong>
      </div>
      {children}
    </section>
  );
}

/** Entries of a preview list shown at once; the rest are counted on a last line. */
const LIST_SHOWN = 200;
const GAPS_SHOWN = 100;
function MoreLine({ total, shown }: { total: number; shown: number }) {
  return total > shown ? <li className="muted">{t("semres_list_more", { count: total - shown })}</li> : null;
}

const reasonText = (reasons: Reason[]): string => reasons.map((r) => (r.via ? `${r.message} (${r.via})` : r.message)).join("; ");

const MODE_ICONS: Record<ScopeMode, IconName> = { full: "folder", selected: "list", incremental: "compare" };

function ScopeStep({ scope, onChange }: { scope: ScopeChoices; onChange: (next: ScopeChoices) => void }) {
  const set = (patch: Partial<ScopeChoices>) => onChange({ ...scope, ...patch });
  // The rare options start open only when they already hold a choice, so nothing chosen is hidden.
  const [optionsOpen] = useState(() => scope.exclusions.trim() !== "" || scope.baseline);
  const series = seriesOf(scope).length > 0;
  return (
    <section className="stack" aria-labelledby="semsetup-scope">
      <h2 id="semsetup-scope">{t("semsetup_scope_title")}</h2>
      <div role="group" aria-labelledby="semsetup-scope" className="semsetup-modes" data-testid="semsetup-modes">
        {MODES.map((mode) => (
          <HubCard
            key={mode}
            icon={MODE_ICONS[mode]}
            title={t(`semsetup_mode_${mode}`)}
            text={t(`semsetup_mode_${mode}_hint`)}
            selected={scope.mode === mode}
            onClick={() => set({ mode })}
            badge={mode === "full" ? <Pill tone="green">{t("semsetup_recommended")}</Pill> : undefined}
            testId={`semsetup-mode-${mode}`}
          />
        ))}
      </div>
      {scope.mode === "selected" ? (
        <div className="card flat" style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))" }} data-testid="semsetup-mode-fields">
          <Field label={t("semsetup_subjects")} hint={t("semsetup_one_per_line")}>
            <textarea rows={4} value={scope.subjects} onChange={(e) => set({ subjects: e.target.value })} placeholder="src/core" />
          </Field>
          <Field label={t("semsetup_subsystems")} hint={t("semsetup_subsystems_hint")}>
            <textarea rows={4} value={scope.subsystems} onChange={(e) => set({ subsystems: e.target.value })} />
          </Field>
        </div>
      ) : null}
      {scope.mode === "incremental" ? (
        <div className="card flat stack" style={{ gap: 8 }} data-testid="semsetup-mode-fields">
          <div style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))" }}>
            <Field label={t("semsetup_base")} hint={t("semsetup_base_hint")}>
              <input value={scope.base} onChange={(e) => set({ base: e.target.value })} placeholder="main" />
            </Field>
            {series ? null : (
              <Field label={t("semsetup_target")} hint={t("semsetup_target_hint")}>
                <input value={scope.target} onChange={(e) => set({ target: e.target.value })} placeholder="HEAD" />
              </Field>
            )}
          </div>
          <Field label={t("semsetup_series")} hint={t("semsetup_series_hint")}>
            <textarea rows={3} value={scope.series} onChange={(e) => set({ series: e.target.value })} placeholder={"feature-a\nfeature-b"} data-testid="semsetup-series-refs" />
          </Field>
          {series ? (
            // A series ends at its last reference and reviews commits only: the target and the uncommitted changes do not apply.
            <p className="small muted" data-testid="semsetup-series-committed">{t("semsetup_series_committed_only")}</p>
          ) : (
            <fieldset className="stack" style={{ gap: 6, border: 0, padding: 0, margin: 0 }}>
              <legend>{t("semsetup_dirty")}</legend>
              {(["none", "all", "paths"] as const).map((d) => (
                <label key={d} className="row" style={{ gap: 8 }}>
                  <input type="radio" name="semsetup-dirty" value={d} checked={scope.dirty === d} onChange={() => set({ dirty: d })} />
                  <span>{t(`semsetup_dirty_${d}`)}</span>
                </label>
              ))}
              {scope.dirty === "paths" ? <textarea rows={3} aria-label={t("semsetup_dirty_paths")} value={scope.dirtyPaths} onChange={(e) => set({ dirtyPaths: e.target.value })} /> : null}
            </fieldset>
          )}
        </div>
      ) : null}
      <Fold summary={t("semsetup_scope_options")} icon="sliders" open={optionsOpen} testId="semsetup-scope-options">
        <Field label={t("semsetup_exclusions")} hint={t("semsetup_exclusions_hint")}>
          <textarea rows={2} value={scope.exclusions} onChange={(e) => set({ exclusions: e.target.value })} placeholder="**/fixtures/**" />
        </Field>
        <label className="row" style={{ gap: 8 }}>
          <input type="checkbox" checked={scope.baseline} onChange={(e) => set({ baseline: e.target.checked })} />
          <span>
            {t("semsetup_baseline")}
            <span className="muted small"> · {t("semsetup_baseline_hint")}</span>
          </span>
        </label>
      </Fold>
    </section>
  );
}

/** "Quem revisa: Codex CLI · modelo X" with "Trocar": the saved provider, always visible after the provider step. */
function ProviderBar({ semantic, onChange }: { semantic: SemanticInfo; onChange: () => void }) {
  return (
    <div className="notice ok semprov-bar" data-testid="semprov-summary">
      <Icon name="check-circle" />
      <p className="grow">
        <strong>{semantic.provider ? <ProviderName provider={semantic.provider}>{providerSummary(semantic)}</ProviderName> : semantic.contributor ? t("semprov_contributor_only") : providerSummary(semantic)}</strong>
      </p>
      <button type="button" className="btn" data-testid="semprov-change" onClick={onChange}>
        <Icon name="edit" />
        {t("semprov_change")}
      </button>
    </div>
  );
}

/** The cost confirmation of the ASVS review: how many requirements it reviews and what it may spend, confirmed before Start. */
function AsvsReviewConfirm({ plan, confirmed, onChange }: { plan: NonNullable<Preview["asvsReview"]>; confirmed: boolean; onChange: (next: boolean) => void }) {
  // A refused plan (no Quality run, nothing to review) has no count: the blocker above says why, and there is nothing to confirm.
  if (plan.count === 0) return null;
  const input = plan.qualityInput;
  return (
    <section className="card flat stack" aria-labelledby="semsetup-asvs" data-testid="semsetup-asvs" data-count={plan.count}>
      <h2 id="semsetup-asvs">{t("semsetup_asvs_title")}</h2>
      <p data-testid="semsetup-asvs-count">{t("semsetup_asvs_count", { count: plan.count, version: plan.asvsVersion ?? "-", level: plan.level ?? "-", qualityRun: plan.qualityRun ?? "-", units: plan.units.length, calls: plan.budget.maxCalls })}</p>
      <p className="small muted">{t("semsetup_asvs_ai")}</p>
      {input && (input.source !== "current" || input.settings !== "current") ? (
        <div className="notice warn stack" role="status" data-testid="semsetup-asvs-quality-input">
          {input.source === "stale" ? <p>{t("semsetup_asvs_stale_source")}</p> : null}
          {input.source === "unknown" ? <p>{t("semsetup_asvs_unknown_source")}</p> : null}
          {input.settings === "changed" ? <p>{t("semsetup_asvs_stale_settings", { files: input.changed.join(", ") })}</p> : null}
          {input.settings === "unknown" ? <p>{t("semsetup_asvs_unknown_settings")}</p> : null}
          <div><a className="btn" href="#/validations/choose"><Icon name="play" />{t("semsetup_asvs_run_quality")}</a></div>
        </div>
      ) : null}
      <label className="row" style={{ gap: 8 }}>
        <input type="checkbox" checked={confirmed} onChange={(e) => onChange(e.target.checked)} data-testid="semsetup-asvs-confirm" />
        <span>{t("semsetup_asvs_confirm")}</span>
      </label>
    </section>
  );
}

function PreviewStep({ preview, options, choices, attachedQuality, onProvider, asvsConfirmed, onAsvsConfirmed }: { preview: Preview; options: SemanticOptions; choices: RunChoices; attachedQuality: string | null; onProvider: () => void; asvsConfirmed: boolean; onAsvsConfirmed: (next: boolean) => void }) {
  const r = preview.resolution;
  const rigor = options.rigors.find((x) => x.id === choices.rigor);
  // The ceiling of one review: each selected method runs as its own review with this same budget, so pressing Start
  // can spend it once per method. The figures shown are the total of the selection, with the share of one review.
  // A series: every cell is its own review with its share of the budget (the budget of one review divided by the slices).
  const cellQueue = preview.queue && preview.queue.share ? preview.queue : null;
  const calls = cellQueue?.share?.maxCalls ?? preview.budget?.maxCalls ?? rigor?.defaultCalls ?? options.settings.limits?.maxCalls ?? 0;
  const reviews = cellQueue ? Math.max(cellQueue.cells.length, 1) : Math.max(preview.methods?.length ?? 1, 1);
  const reserved = rigor ? Math.ceil(calls * rigor.reserve) : 0;
  const cost = options.settings.costPerCall !== null ? calls * options.settings.costPerCall : null;
  const perReview = (total: number, each: number, decimals = 0): string => (reviews > 1 ? t("semsetup_est_total_value", { total: formatNumber(total, decimals), each: formatNumber(each, decimals), reviews }) : formatNumber(each, decimals));
  const contextBytes = r.context.reduce((sum, c) => sum + c.bytes, 0);
  const gaps = r.impact.unknowns.length + r.impact.recommendedExpansion.length + r.warnings.length;
  return (
    <div className="stack" data-testid="semsetup-preview">
      {preview.blockers.length > 0 ? (
        <div className="notice error" role="alert" data-testid="semsetup-blockers">
          <Icon name="alert" />
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {preview.blockers.map((b, index) => (
              // Two instruction files may have the same kind of problem, so the code alone does not tell them apart.
              <li key={`${b.code}:${index}`} data-blocker={b.code}>
                {PROVIDER_BLOCKERS.has(b.code) ? (
                  <>
                    {t("semprov_blocker")}{" "}
                    <button type="button" className="semprov-linkbtn" data-testid="semsetup-blocker-provider" onClick={onProvider}>
                      {t("semprov_blocker_action")}
                    </button>
                  </>
                ) : AGENT_LOGIN_BLOCKERS.has(b.code) ? (
                  <>
                    {b.message}{" "}
                    <button type="button" className="semprov-linkbtn" data-testid="semsetup-blocker-login" onClick={onProvider}>
                      {t("provider_login_fix_link")}
                    </button>
                  </>
                ) : b.code.startsWith(INSTRUCTIONS_BLOCKER) ? (
                  <>
                    {b.message}{" "}
                    <a href={INSTRUCTIONS_HREF} data-testid="semsetup-blocker-instructions">
                      {t("semins_blocker_link")}
                    </a>
                  </>
                ) : (
                  b.message
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <section className="card flat stack" aria-labelledby="semsetup-estimates">
        <h2 id="semsetup-estimates">{t("semsetup_estimates_title")}</h2>
        <dl className="kv" data-testid="semsetup-estimates">
          <dt>{t("semsetup_est_to_examine")}</dt>
          <dd>{t("semsetup_est_to_examine_value", { examine: r.completion.toExamine, subjects: r.completion.subjects, files: r.completion.repositoryFiles })}</dd>
          <dt>{t("semsetup_est_context")}</dt>
          <dd>{t("semsetup_est_context_value", { files: r.context.length, kb: Math.round(contextBytes / 1024) })}</dd>
          <dt>{t("semsetup_est_calls")}</dt>
          <dd data-testid="semsetup-calls" data-total={calls * reviews} data-each={calls}>{perReview(calls * reviews, calls)}</dd>
          <dt>{t("semsetup_est_reserve")}</dt>
          <dd data-testid="semsetup-reserve">{rigor ? t(reviews > 1 ? "semsetup_est_reserve_value_each" : "semsetup_est_reserve_value", { calls: reserved, percent: Math.round(rigor.reserve * 100) }) : "-"}</dd>
          <dt>{t("semsetup_est_cost")}</dt>
          <dd data-testid="semsetup-cost">{cost !== null ? perReview(cost * reviews, cost, COST_DECIMALS) : t("semres_usage_cost_unreported")}</dd>
          {attachedQuality ? (
            <>
              <dt>{t("semsetup_est_quality")}</dt>
              <dd data-testid="semsetup-quality">{preview.quality ? <code>{preview.quality}</code> : t("semsetup_est_quality_missing", { runId: attachedQuality })}</dd>
            </>
          ) : null}
          <EffectiveRunOptions options={preview.effectiveOptions ?? []} testPrefix="semsetup-option" />
          {preview.validation ? <ValidationForecastLine forecast={preview.validation} /> : null}
        </dl>
        {reviews > 1 ? <p className="small muted" data-testid="semsetup-budget-each">{t(cellQueue ? "semsetup_est_each_cell" : "semsetup_est_each_review", { reviews })}</p> : null}
        {r.completion.claim === "scope-only" ? <p className="small muted">{t("semres_claim_scope_only")}</p> : null}
      </section>
      {cellQueue && r.series ? <SeriesPreview series={r.series} queue={cellQueue} methods={Math.max(preview.methods?.length ?? 1, 1)} /> : null}
      {preview.asvsReview ? <AsvsReviewConfirm plan={preview.asvsReview} confirmed={asvsConfirmed} onChange={onAsvsConfirmed} /> : null}
      {preview.contributor?.summary ? (
        <section className="card flat stack" aria-labelledby="semsetup-expectations" data-testid="semsetup-expectations">
          <h2 id="semsetup-expectations">{t("semsetup_expectations_title")}</h2>
          <p className="small muted">{t("semsetup_expectations_lead")}</p>
          <RepositorySummaryView summary={preview.contributor.summary} headingLevel={3} />
        </section>
      ) : null}
      {preview.methods && preview.methods.length > 0 ? (
        <section className="card flat stack" aria-labelledby="semsetup-methods" data-testid="semsetup-methods">
          <h2 id="semsetup-methods">{t("semsetup_pv_methods")}</h2>
          {preview.methods.length > 1 ? <p className="small muted">{t("semsetup_pv_methods_separate")}</p> : null}
          <ul className="small sem-method-list">
            {preview.methods.map((m) => (
              <li key={m.id} data-method={m.id} data-applicability={m.applicability.state}>
                <strong>{methodLabel(m)}</strong> <code>{m.id}</code>{" "}
                <MethodApplicabilityDetails applicability={m.applicability} />
                {m.instructions?.customized ? (
                  <div className="muted" data-testid="semsetup-method-instructions" data-source={m.instructions.source}>
                    {t(m.instructions.source === "policy" ? "semins_plan_customized_policy" : "semins_plan_customized", { count: m.instructions.parts.length })}{" "}
                    <a href={`${INSTRUCTIONS_HREF}?method=${encodeURIComponent(m.id)}`}>{t("semins_plan_link")}</a>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
          {preview.methods.some((m) => m.applicability.state === "not-applicable") ? <p className="small muted">{t("semsetup_pv_not_applicable_hint")}</p> : null}
        </section>
      ) : null}
      <div className="sem-preview-grid">
        <PreviewList id="semsetup-subjects" title={t("semsetup_pv_subjects")} count={r.subjects.length}>
          <ul className="small">
            {r.subjects.slice(0, LIST_SHOWN).map((s) => (
              <li key={s.path} data-disposition={s.disposition}>
                <code>{s.path}</code> <span className="muted">· {tOr(`semsetup_disposition_${s.disposition}`, s.disposition)}{s.change !== "unchanged" ? ` · ${tOr(`semsetup_change_${s.change}`, s.change)}` : ""}</span>
              </li>
            ))}
            <MoreLine total={r.subjects.length} shown={LIST_SHOWN} />
          </ul>
        </PreviewList>
        <PreviewList id="semsetup-context" title={t("semsetup_pv_context")} count={r.context.length}>
          {r.context.length === 0 ? <p className="small muted">{t("semsetup_pv_none")}</p> : null}
          <ul className="small">
            {r.context.slice(0, LIST_SHOWN).map((c) => (
              <li key={c.path}>
                <code>{c.path}</code> <span className="muted">· {reasonText(c.reasons) || c.relation}</span>
              </li>
            ))}
            <MoreLine total={r.context.length} shown={LIST_SHOWN} />
          </ul>
        </PreviewList>
        <PreviewList id="semsetup-exclusions" title={t("semsetup_pv_exclusions")} count={r.exclusions.excluded.length}>
          {r.exclusions.excluded.length === 0 ? <p className="small muted">{t("semsetup_pv_none")}</p> : null}
          <ul className="small">
            {r.exclusions.excluded.slice(0, LIST_SHOWN).map((e) => (
              <li key={e.path}>
                <code>{e.path}</code> <span className="muted">· {e.reason.message}</span>
              </li>
            ))}
            <MoreLine total={r.exclusions.excluded.length} shown={LIST_SHOWN} />
          </ul>
        </PreviewList>
        <PreviewList id="semsetup-reuse" title={t("semsetup_pv_reuse")} count={r.reuse.reused.length + (r.reuse.reexamined?.length ?? 0)}>
          <p className="small">{t("semsetup_pv_reuse_value", { reused: r.reuse.reused.length, invalidated: r.reuse.invalidated.length, notCarried: r.reuse.notCarried.length })}</p>
          <p className="small muted">{r.inheritedCoverage.message}</p>
          {r.reuse.reexamined?.length ? (
            <ul className="small">
              {r.reuse.reexamined.map((unit) => (
                <li key={unit.id}><code>{unit.id}</code> <span className="muted">· {reasonText(unit.reasons)}</span></li>
              ))}
            </ul>
          ) : null}
        </PreviewList>
        <PreviewList id="semsetup-gaps" title={t("semsetup_pv_gaps")} count={gaps}>
          {gaps === 0 ? <p className="small muted">{t("semsetup_pv_none")}</p> : null}
          <ul className="small">
            {r.impact.unknowns.slice(0, GAPS_SHOWN).map((u) => (
              <li key={`${u.code}:${u.path}`}>
                <code>{u.path}</code> <span className="muted">· {u.message}</span>
              </li>
            ))}
            <MoreLine total={r.impact.unknowns.length} shown={GAPS_SHOWN} />
            {r.impact.recommendedExpansion.slice(0, GAPS_SHOWN).map((x) => (
              <li key={`exp:${x.path}`}>
                {t("semsetup_pv_recommended")} <code>{x.path}</code> <span className="muted">· {reasonText(x.reasons)}</span>
              </li>
            ))}
            <MoreLine total={r.impact.recommendedExpansion.length} shown={GAPS_SHOWN} />
            {r.warnings.map((w) => (
              <li key={`w:${w.code}`}>{w.message}</li>
            ))}
          </ul>
        </PreviewList>
      </div>
    </div>
  );
}

/** Setup of a Semantic run: the scope, the run-only choices, then the impact and context preview before starting. */
export default function SemanticSetupScreen() {
  const semantic = useSemanticInfo();
  // ?step=provider (the link of every "no provider" message) opens the provider step; ?step=scope|choices|preview (the
  // steps of the review shown on the other screens) open theirs once the project has a provider. Without it the screen
  // opens on the scope, or on the provider step when the project has no provider yet.
  const [asked, setAsked] = useState<Step | null>(requestedStep);
  const [step, setStep] = useState<Step | null>(() => (requestedStep() === "provider" ? "provider" : null));
  const sem = semantic.data;
  // A repository without AI-review settings can still be reviewed as a contributor with the person's own settings: the
  // steps open, and an ordinary review chosen there is refused by the preview with its reason.
  const configured = sem !== null && ((sem.enabled !== false && sem.provider !== null && sem.state !== "off") || sem.contributor === true);
  // The address can change while the screen is open (a link to another step of the same setup).
  useEffect(() => {
    const onHash = (): void => {
      const next = requestedStep();
      if (next) setAsked(next);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const [scope, setScope] = useState<ScopeChoices>(() => readScope());
  const [choices, setChoices] = useState<RunChoices>(() => readChoices());
  // The Quality run the person ticked, by the ID the box showed: a newer run finishing before Start never replaces it.
  const [attachedQuality, setAttachedQuality] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  // The ASVS review starts only after the person confirmed its cost; any new preview asks again.
  const [asvsConfirmed, setAsvsConfirmed] = useState(false);
  const [busy, setBusy] = useState<"preview" | "start" | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const startRefused = failure instanceof ApiError && failure.code === "SEMANTIC_NOT_READY";
  const options = useAsync(() => api<SemanticOptions>("GET", "/api/semantic/options"), "semantic-options");
  const problems = problemsOf(choices, scope);
  // What the screen would ask for now: a preview answered after a choice changed describes a review nobody would start.
  const body = { ...requestBody(choices, scope), ...(attachedQuality ? { quality: attachedQuality } : {}) };
  const wanted = useRef("");
  wanted.current = JSON.stringify(body);

  async function showPreview() {
    setBusy("preview");
    setFailure(null);
    try {
      writeScope(scope);
      setAsvsConfirmed(false);
      const answer = await api<Preview>("POST", "/api/semantic/scope/preview", body);
      if (wanted.current !== JSON.stringify(body)) return;
      setPreview(answer);
      setStep("preview");
    } catch (e) {
      setFailure(e);
    } finally {
      setBusy(null);
    }
  }

  async function start() {
    setBusy("start");
    setFailure(null);
    try {
      // The ID that was displayed and previewed, never "latest": what starts is what the preview showed.
      const started = await api<{ run: { runId: string }; selection?: string | null }>("POST", "/api/semantic/runs", body);
      // Several methods run one after the other as a queue, which has a screen of its own; one method is one run.
      navigate(started.selection ? `/semantic/selections/${encodeURIComponent(started.selection)}` : `/semantic/runs/${encodeURIComponent(started.run.runId)}`);
    } catch (e) {
      if (e instanceof ApiError && e.code === "SEMANTIC_NOT_READY") {
        setPreview((current) => current && { ...current, ready: false });
        const messages = Array.isArray(e.body.blockers)
          ? e.body.blockers.flatMap((blocker) => typeof blocker?.message === "string" ? [blocker.message] : [])
          : [];
        setFailure(new ApiError(e.status, e.code, messages.join(" ") || e.message, null, e.body));
      } else {
        setFailure(e);
      }
      setBusy(null);
    }
  }

  const go = (next: Step) => {
    if (next === "preview") void showPreview();
    else setStep(next);
  };

  // The step the address asked for, once the provider is known: a later step needs a provider, the preview needs
  // choices without problems (otherwise the person lands on the choices, which say what is missing).
  useEffect(() => {
    if (!sem) return;
    if (asked === null) {
      if (step === null) setStep(configured ? "scope" : "provider");
      return;
    }
    setAsked(null);
    if (asked === "provider" || !configured) setStep("provider");
    else if (asked === "preview") {
      setStep("choices");
      if (problems.length === 0) void showPreview();
    } else setStep(asked);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked, step, sem, configured]);

  const at = step === null ? -1 : STEPS.indexOf(step);
  const stepHint = (s: Step): string | undefined => (busy !== null ? undefined : s !== "provider" && !configured ? t("semsetup_step_needs_provider") : s === "preview" && problems.length > 0 ? t("semsetup_step_needs_choices") : undefined);
  const stepLabels: Record<Step, string> = { provider: t("flow_s_who"), scope: t("flow_s_what"), choices: t("flow_s_methods"), preview: t("flow_s_preview") };
  const back: Partial<Record<Step, Step>> = { scope: "provider", choices: "scope", preview: "choices" };
  const previous = step !== null ? back[step] : undefined;

  return (
    <div className="stack">
      <PageHeader icon="spark" title={t("semsetup_title")} purpose={t("semsetup_lead")} actions={<IconButton icon="history" label={t("semsetup_back")} href="#/semantic" />} />
      <Stepper
        label={t("semsetup_steps")}
        current={step}
        onSelect={(id) => {
          if ((STEPS as string[]).includes(id)) go(id as Step);
        }}
        steps={[
          ...STEPS.map((s, i) => {
            const hint = stepHint(s);
            return { id: s, label: stepLabels[s], done: i < at, disabled: busy !== null || (s !== "provider" && !configured) || (s === "preview" && problems.length > 0), ...(hint ? { hint } : {}) };
          }),
          // The run and its report follow the preview on screens of their own: shown, so the whole task is in view.
          { id: "run", label: t("flow_s_run"), disabled: true, hint: t("semsetup_step_run_hint") },
          { id: "report", label: t("flow_s_report"), disabled: true, hint: t("semsetup_step_report_hint") },
        ]}
      />
      {(options.loading && !options.data) || (!sem && !semantic.error) ? <Loading /> : null}
      {options.error ? <ErrorNotice error={options.error} onRetry={options.reload} /> : null}
      {semantic.error ? <ErrorNotice error={semantic.error} onRetry={semantic.reload} /> : null}
      {failure ? <ErrorNotice error={failure} {...(startRefused ? { onRetry: () => void showPreview(), retryLabel: t("semsetup_refresh_plan") } : {})} /> : null}
      {step === "provider" && sem ? (
        <ProviderPicker
          semantic={sem}
          saveLabel={t("semprov_save_continue")}
          onReload={semantic.reload}
          {...(configured ? { onCancel: () => setStep("scope") } : {})}
          onSaved={(next) => {
            semantic.replace(next);
            options.reload();
            setPreview(null);
            setStep(next.enabled === false ? "provider" : "scope");
          }}
        />
      ) : null}
      {step !== null && step !== "provider" && sem && configured ? <ProviderBar semantic={sem} onChange={() => setStep("provider")} /> : null}
      {step !== null && step !== "provider" && sem && sem.problems.length > 0 ? (
        <div className="notice warn" role="status" data-testid="semsetup-settings-problems">
          <Icon name="alert" />
          <div className="stack tight">
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {sem.problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
            <a href="#/tools">{t("semprov_settings_fix")}</a>
          </div>
        </div>
      ) : null}
      {problems.filter((p) => !(step === "choices" && p === "semsetup_problem_methods")).length > 0 && step !== "preview" && step !== "provider" && step !== null ? (
        <div className="notice warn" role="status">
          <Icon name="alert" />
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {problems.filter((p) => !(step === "choices" && p === "semsetup_problem_methods")).map((p) => (
              <li key={p}>{t(p)}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {step === "scope" ? <ScopeStep scope={scope} onChange={(next) => { setScope(next); setPreview(null); }} /> : null}
      {step === "choices" && options.data ? (
        <section className="card flat stack" aria-labelledby="semsetup-choices">
          <div className="between wrap">
            <h2 id="semsetup-choices">{t("semsetup_choices_title")}</h2>
            <Pill tone="blue">{t("semcfg_run_badge")}</Pill>
          </div>
          <RunChoicesForm
            options={options.data}
            choices={choices}
            onChange={(next) => {
              // A run option chosen here is remembered at once as the default of the next setup (an override; an option
              // left on "inherit" is not kept).
              if (next.options !== choices.options) rememberOptions(next.options);
              setChoices(next);
              setPreview(null);
            }}
          />
          {options.data.latestQualityRun || attachedQuality ? (
            <label className="row" style={{ gap: 8 }}>
              <input
                type="checkbox"
                data-testid="semsetup-attach-quality"
                checked={attachedQuality !== null}
                onChange={(e) => {
                  setAttachedQuality(e.target.checked ? options.data?.latestQualityRun ?? null : null);
                  setPreview(null);
                }}
              />
              <span>
                {t("semsetup_attach_quality", { runId: attachedQuality ?? options.data.latestQualityRun ?? "-" })}
                <span className="muted small"> · {t("semsetup_attach_quality_hint")}</span>
              </span>
            </label>
          ) : null}
        </section>
      ) : null}
      {step === "preview" && preview && options.data ? <PreviewStep preview={preview} options={options.data} choices={choices} attachedQuality={attachedQuality} onProvider={() => setStep("provider")} asvsConfirmed={asvsConfirmed} onAsvsConfirmed={setAsvsConfirmed} /> : null}
      {step !== null && step !== "provider" ? (
        <ActionBar
          testId="semsetup-actions"
          secondary={
            previous ? (
              <button type="button" className="btn" onClick={() => setStep(previous)} disabled={busy !== null}>
                <Icon name="back" />
                {t("semsetup_previous")}
              </button>
            ) : null
          }
          primary={
            <>
              {step === "scope" ? (
                <button type="button" className="btn primary" onClick={() => setStep("choices")}>
                  <Icon name="arrow" />
                  {t("semsetup_next")}
                </button>
              ) : null}
              {step === "choices" ? (
                <button type="button" className="btn primary" onClick={() => void showPreview()} disabled={busy !== null || problems.length > 0} data-testid="semsetup-show-preview">
                  {busy === "preview" ? <Spinner /> : <Icon name="plan" />}
                  {t("semsetup_show_preview")}
                </button>
              ) : null}
              {step === "preview" && preview ? (
                <button type="button" className="btn primary" onClick={() => void start()} disabled={busy !== null || !preview.ready || (preview.asvsReview != null && preview.asvsReview.count > 0 && !asvsConfirmed)} data-testid="semsetup-start">
                  {busy === "start" ? <Spinner /> : <Icon name="play" />}
                  {t("semsetup_start")}
                </button>
              ) : null}
            </>
          }
        />
      ) : null}
    </div>
  );
}

/** The setup step named by the address (`?step=`), if it names one. */
function requestedStep(): Step | null {
  const asked = currentQuery().get("step");
  return asked !== null && (STEPS as string[]).includes(asked) ? (asked as Step) : null;
}
