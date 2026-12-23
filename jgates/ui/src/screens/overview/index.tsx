import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { formatDateTime, formatRunWhen } from "../../components/format";
import { fetchEnvironmentState, useRecheckOnFocus, type EnvironmentReason, type EnvironmentState } from "../../api/environment";
import { NewChecks } from "../../components/NewChecks";
import { DoctorAvatar } from "../../components/DoctorAvatar";
import { PrerequisitesBar, type PrerequisitesFacts } from "../../components/PrerequisitesBar";
import { QualityMascotStrip } from "../../components/QualityMascotStrip";
import { SemanticMinis } from "../semantic-run/SemanticMascotStrip";
import type { MascotSnapshot } from "../../../../src/core/mascots/index";
import { FlowSteps, Fold, IconButton, PageHeader } from "../../components/page";
import { journeySteps } from "../../components/flows";
import { api } from "../../api";
import { ErrorNotice, Loading, Pill, useAsync } from "../../components/common";
import { Icon, type IconName } from "../../components/icons";
import { getLocale, t, tOr } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { approvedWithWaiversText, isApprovedWithWaivers, type Approval } from "../validations-result/ResultView";
import { usePagePrimaryLink } from "../../app/page-primary";
import "./overview.css";
import { ProviderName } from "../../components/brand-icons";

export const screen: ScreenMeta = { id: "overview", path: "/overview", area: "overview", order: 0, icon: "home" };

// The Overview is the start of the guided trail: the header, the one next step (with the screen's only primary
// action), where the project is in its journey, the doctor's prerequisites card (folded when nothing required is
// missing), three cards (last validation, AI review, project) and, below, everything else the screen has always shown.

interface Stage {
  id: string;
  label: string;
  tool?: string;
  findings?: number;
  state: string;
  reason: string | null;
}

interface LastRun {
  runId: string;
  decision: string;
  /** "Approved with N waivers" numbers, computed by the server. */
  approval?: Approval;
  complete?: boolean;
  partial?: boolean;
  /** Partial and its process still beats: the run is going on now. */
  running?: boolean;
  startedAt?: string | null;
  /** The code moved on since this validation (true), is the same (false) or cannot be told (null / absent). */
  codeChanged?: boolean | null;
  /** An interrupted run left no result file: the result screen would not find it, the run screen has what there is. */
  resultMissing?: boolean;
  durationMs?: number | null;
  branch?: string | null;
  commit?: string | null;
  summary?: string | null;
  findings?: number;
  /** The tools image (id) and the age in days of the oldest security database the run used. */
  toolsImage?: string | null;
  dataAgeDays?: number | null;
  stages: Stage[];
  /** The six categories of a settled run (the snapshot the result screen shows); null while it runs or when unknown. */
  mascots?: MascotSnapshot | null;
}

interface Category {
  id: string;
  state: "included" | "gap" | "disabled";
  checks: number;
  reason: string | null;
}

interface Overview {
  mascots?: import("../../../../src/core/mascots/index").MascotSnapshot;
  discovery: { components: number; languages: string[]; ambiguous: Array<{ id: string; root: string; reasonCode: string }>; inconsistencies: number };
  profile: { id: string; label: string | null } | null;
  plan: { planHash: string | null; approvable: boolean; blocked: string | null; uncovered: Array<{ selector: string; category: string | null; reason: string; message: string }> };
  categories: Category[];
  lastRun: LastRun | null;
  /** The checks of the plan that the last finished validation did not run (empty without a validation before). */
  newChecks?: Array<{ tool: string; label: string }>;
  /** What to do after a validation that did not pass: read its result. */
  nextStep?: { kind: "open-result"; runId: string; decision: string; route: string } | null;
}

const DECISION_TONE: Record<string, "green" | "gold" | "red" | "blue"> = { passed: "green", failed: "red", incomplete: "gold", invalid: "red", cancelled: "gold" };

function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "-";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

function runWhen(runId: string): string {
  return formatRunWhen(runId);
}

const stateLabel = (state: string): string => tOr(`overview_stage_state_${state}`, state);
const categoryLabel = (id: string): string => tOr(`overview_category_${id}`, id);
const runHref = (run: LastRun): string => (run.running || run.resultMissing ? `#/runs/${encodeURIComponent(run.runId)}` : `#/validations/result/${encodeURIComponent(run.runId)}`);

const STATE_ICON: Record<string, IconName> = { completed: "check", error: "x", timeout: "x", blocked: "lock", incomplete: "hourglass", cancelled: "stop", pending: "hourglass", running: "refresh", disabled: "stop", not_applicable: "info" };

/** One tile per stage: the name of the check, its state as an icon and as text, never only a color. */
function Segments({ stages }: { stages: Stage[] }) {
  const done = stages.filter((s) => s.state === "completed").length;
  return (
    <div>
      <ul className="ov-segments" aria-label={t("overview_stages_label")} data-testid="stage-segments">
        {stages.map((s) => (
          <li key={s.id} className={`ov-seg s-${s.state}`} data-stage={s.id} data-state={s.state} title={s.reason ? `${s.label}: ${stateLabel(s.state)} - ${s.reason}` : `${s.label}: ${stateLabel(s.state)}`}>
            <span className="ov-seg-name">{s.label}</span>
            <span className="ov-seg-state">
              <Icon name={STATE_ICON[s.state] ?? "info"} />
              {stateLabel(s.state)}
            </span>
          </li>
        ))}
      </ul>
      <p className="small" data-testid="stage-summary">
        {t("overview_stages_summary", { done, total: stages.length })}
      </p>
    </div>
  );
}

function CardTitle({ icon, children }: { icon: IconName; children: ReactNode }) {
  return (
    <h2 className="ov-card-title">
      <Icon name={icon} />
      {children}
    </h2>
  );
}

/** The last validation: its decision, when, how long; the checks and the run's details one click away. */
function LastRunCard({ run, image }: { run: LastRun | null; image: { id?: string; version?: string } | null }) {
  if (!run) {
    return (
      <section className="card ov-card" data-testid="last-run-empty">
        <CardTitle icon="check-circle">{t("overview_last")}</CardTitle>
        <p>{t("overview_last_empty")}</p>
        <p className="small">{t("overview_last_empty_hint")}</p>
      </section>
    );
  }
  const decision = run.running ? "running" : run.decision in DECISION_TONE ? run.decision : "unknown";
  // A run that passed with waivers is "Approved with N waivers" here too, never a plain approval.
  const withWaivers = !run.running && run.decision === "passed" && isApprovedWithWaivers(run.approval);
  return (
    <section className="card ov-card" data-testid="last-run">
      <div className="between wrap ov-card-head">
        <CardTitle icon="check-circle">{t("overview_last")}</CardTitle>
        <Pill tone={run.running || withWaivers ? "blue" : (DECISION_TONE[run.decision] ?? "blue")}>
          <Icon name={run.running ? "refresh" : withWaivers ? "info" : run.decision === "passed" ? "check" : "alert"} />
          <span data-testid="last-run-decision" data-kind={withWaivers ? "passed-waivers" : decision}>{withWaivers ? approvedWithWaiversText(run.approval as Approval) : t(`overview_decision_${decision}`)}</span>
        </Pill>
      </div>
      {run.running || !run.mascots ? null : <QualityMascotStrip snapshot={run.mascots} variant="mini" />}
      <p className="ov-meta">
        <span>{runWhen(run.runId)}</span>
        <span>
          {t("overview_duration")}: <span data-testid="run-duration">{duration(run.durationMs)}</span>
        </span>
        <span>{run.findings === 1 ? t("overview_findings_one") : t("overview_findings", { count: run.findings ?? 0 })}</span>
      </p>
      {run.branch ? <h3 className="ov-run-title">{run.branch}</h3> : null}
      {run.running ? <p className="small">{t("overview_run_running")}</p> : run.partial ? <p className="small">{t("overview_run_partial")}</p> : null}
      {run.summary ? <p className="small">{run.summary}</p> : null}
      <Fold summary={run.stages.length > 0 ? t("overview_stages_fold_count", { done: run.stages.filter((s) => s.state === "completed").length, total: run.stages.length }) : t("overview_stages_fold")} icon="list" testId="last-run-details">
        {run.stages.length > 0 ? <Segments stages={run.stages} /> : null}
        <div className="ov-meta">
          {run.commit ? (
            <span>
              {t("overview_commit")} <code>{run.commit.slice(0, 7)}</code>
            </span>
          ) : null}
          {run.toolsImage ? (
            <span data-testid="run-image">
              {t("overview_run_image")}{" "}
              <code>{image?.id === run.toolsImage && image.version ? image.version : run.toolsImage.replace("sha256:", "").slice(0, 12)}</code>
            </span>
          ) : null}
          {typeof run.dataAgeDays === "number" && run.dataAgeDays > 0 ? <span data-testid="run-data-age">{t("overview_run_data_age", { days: run.dataAgeDays })}</span> : null}
        </div>
      </Fold>
      <div className="row wrap ov-card-actions">
        <a className="btn" href={runHref(run)} data-testid="last-run-open">
          <Icon name="eye" />
          {run.running ? t("overview_follow_run") : run.resultMissing ? t("overview_card_run") : t("overview_card_result")}
        </a>
        <a className="btn" href="#/validations">
          <Icon name="history" />
          {t("overview_card_history")}
        </a>
      </div>
    </section>
  );
}

interface ReviewInfo {
  runId: string;
  startedAt: string | null;
  decision: string | null;
  lifecycle: string;
  methods: string[];
  provider: string | null;
}

/** The last AI review (its outcome, when, the six phases in miniature) and the way to a new one; an invitation when there is none. */
function ReviewCard({ list }: { list: { data: { runs: ReviewInfo[] } | null; error: unknown; reload: () => void } }) {
  const last = list.data?.runs[0] ?? null;
  const phases = useAsync(
    () => (last ? api<{ mascots?: { mascots: Array<{ mascot: string; state: string }> } }>("GET", `/api/semantic/runs/${encodeURIComponent(last.runId)}/mascots`) : Promise.resolve(null)),
    `ov-review-mascots:${last?.runId ?? "none"}`,
  );
  // Each new answer of the list (a running review is asked again every few seconds) reads the phases again too.
  const answered = useRef(list.data);
  useEffect(() => {
    const before = answered.current;
    if (!list.data) return;
    answered.current = list.data;
    if (before && before !== list.data && before.runs[0]?.runId === last?.runId) phases.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.data]);
  const minis = phases.data?.mascots?.mascots ?? null;
  const decision = last?.lifecycle === "running" ? "running" : (last?.decision ?? null);
  return (
    <section className="card ov-card" data-testid="overview-ai">
      <div className="between wrap ov-card-head">
        <CardTitle icon="spark">{last ? t("overview_ai_last_title") : t("overview_ai_title")}</CardTitle>
        {decision ? (
          <Pill tone={decision === "passed" ? "green" : decision === "running" ? "blue" : decision === "failed" || decision === "invalid" ? "red" : "gold"}>
            <Icon name={decision === "passed" ? "check" : decision === "running" ? "refresh" : "alert"} />
            {tOr(`overview_ai_decision_${decision}`, decision)}
          </Pill>
        ) : null}
      </div>
      {last ? (
        <>
          {minis ? <SemanticMinis phases={minis} /> : null}
          <p className="ov-meta small">
            {last.startedAt ? <span>{formatDateTime(last.startedAt)}</span> : null}
            {last.methods.length > 0 ? <span>{t("overview_ai_methods", { count: last.methods.length })}</span> : null}
            {last.provider ? <ProviderName provider={last.provider} /> : null}
          </p>
        </>
      ) : list.data ? (
        <p className="small">{t("overview_ai_text")}</p>
      ) : list.error ? (
        <ErrorNotice error={list.error} onRetry={list.reload} />
      ) : (
        <Loading />
      )}
      <div className="row wrap ov-card-actions">
        {last ? (
          <a className="btn" href={`#/semantic/results/${encodeURIComponent(last.runId)}`} data-testid="overview-ai-open">
            <Icon name="doc" />
            {t("overview_ai_open")}
          </a>
        ) : null}
        <a className="btn" href="#/semantic/setup" data-testid="overview-ai-new">
          <Icon name="spark" />
          {t("overview_ai_new")}
        </a>
        <IconButton icon="history" label={t("overview_ai_history")} href="#/semantic" testId="overview-ai-history" />
      </div>
    </section>
  );
}

/** The project in four facts (components, languages, profile, checks) and the way to its rules. */
function ProjectCard({ data }: { data: Overview }) {
  const languages = data.discovery.languages;
  const checks = data.categories.filter((c) => c.state === "included").reduce((sum, c) => sum + c.checks, 0);
  return (
    <section className="card ov-card" data-testid="overview-project">
      <CardTitle icon="folder">{t("overview_project_title")}</CardTitle>
      <dl className="kv ov-kv" data-testid="strip">
        <dt>{t("overview_project_components")}</dt>
        <dd>
          <strong data-testid="count-components">
            {data.discovery.components} <span>{data.discovery.components === 1 ? t("overview_components_one") : t("overview_components")}</span>
          </strong>
          {data.discovery.ambiguous.length > 0 ? <small> · {t("overview_ambiguous_note", { count: data.discovery.ambiguous.length })}</small> : null}
        </dd>
        <dt>{t("overview_project_languages")}</dt>
        <dd>
          <strong data-testid="count-languages">
            {languages.length} <span>{languages.length === 1 ? t("overview_languages_one") : t("overview_languages")}</span>
          </strong>
          <small> · {languages.length > 0 ? languages.join(", ") : t("overview_languages_none")}</small>
        </dd>
        <dt>{t("overview_profile")}</dt>
        <dd>
          <strong data-testid="profile">{data.profile ? data.profile.label ?? data.profile.id : t("overview_profile_none")}</strong>
        </dd>
        <dt>{t("overview_project_checks")}</dt>
        <dd data-testid="count-checks">{t("overview_project_checks_count", { count: checks })}</dd>
      </dl>
      <div className="row wrap ov-card-actions">
        <a className="btn" href="#/config" data-testid="overview-config">
          <Icon name="settings" />
          {t("overview_project_config")}
        </a>
      </div>
    </section>
  );
}

interface Step {
  n: string;
  icon: IconName;
  title: string;
  text: string;
  pending: string | null;
  href: string;
  open: string;
  /** A readiness step carries the id of its pill and the visible label of the action. */
  readiness?: ReadinessId;
  actionLabel?: string;
  external?: boolean;
  /** The step that opens the result of a validation that did not pass. */
  result?: boolean;
}

type ReadinessId = "engine" | "image" | "data" | "dependencies" | "services";

interface ReadinessItem {
  id: ReadinessId;
  state: string;
  /** green: ready; gold: needs attention; undefined: nothing to say (not applicable, not known). */
  ok: boolean | null;
  /** Ready by the server's definition, but worth a look (stale security data): a warning, never the first step. */
  warning: boolean;
  reason: EnvironmentReason | null;
}

/** The security data is ready when the server says so; this is only its warning: the data is not as fresh as it should be. */
const DATA_FRESH = "fresh";

/**
 * One pill per element of the environment; Serviços only when the project configures them. Ready is the server's one
 * definition (`notReady`: engine, image, dependencies), the same as the Environment screen and the menu; the advisory
 * data and the services never decide it, they only carry a warning.
 */
function readinessOf(env: EnvironmentState | null): ReadinessItem[] {
  if (!env) return [];
  const s = env.sections as unknown as Record<string, { state: string; reasons: EnvironmentReason[]; configured?: boolean }>;
  const inImage = env.mode === "in-image";
  // With the engine not running, the tools image and the security data cannot be looked at (both live in it): they are
  // "not checked", never "needs attention" or "stale", and the one thing to do is the engine.
  const engineDown = !inImage && (env.notReady ?? []).includes("engine" as never);
  const ids: ReadinessId[] = ["engine", "image", "data", "dependencies"];
  if (s.services?.configured) ids.push("services");
  return ids.map((id) => {
    const section = s[id] as { state: string; reasons: EnvironmentReason[] };
    // Inside the tools image there is no engine to ask and the data is whatever the job mounted.
    if (inImage && (id === "engine" || id === "image" || id === "data")) return { id, state: id === "data" ? "unknown" : "ready", ok: id === "data" ? null : true, warning: false, reason: null };
    if (engineDown && (id === "image" || id === "data")) return { id, state: "unknown", ok: null, warning: false, reason: null };
    const reason = section.reasons.find((r) => r.action.kind !== "none") ?? section.reasons[0] ?? null;
    if (id === "data") return { id, state: section.state, ok: true, warning: section.state !== DATA_FRESH || section.reasons.length > 0, reason };
    // The services are stopped between runs: that is their normal state, never a warning.
    if (id === "services") return { id, state: section.state, ok: true, warning: false, reason };
    return { id, state: section.state, ok: !(env.notReady ?? []).includes(id as never), warning: false, reason };
  });
}

/** The first element that is not ready becomes the first step: its sentence and its action. */
function readinessStep(items: ReadinessItem[]): Step | null {
  const first = items.find((i) => i.ok === false);
  if (!first) return null;
  const a = first.reason?.action;
  // The services have their own screen (Configuração > Serviços).
  const own = first.id === "services" ? null : a?.kind === "link" && a.url ? a.url : a?.kind === "route" && a.route ? `#/${a.route.replace(/^\/+/, "")}` : null;
  const href = first.id === "services" ? "#/config/services" : (own ?? `#/environment?section=${first.id}`);
  const label = own && a ? a.label : t(`overview_ready_action_${first.id}`);
  return {
    n: "00",
    icon: "tools",
    title: t(`overview_ready_${first.id}`),
    text: t("overview_ready_pending"),
    pending: first.reason?.message ?? t(`overview_ready_fallback_${first.id}`),
    href,
    open: label,
    readiness: first.id,
    actionLabel: label,
    external: a?.kind === "link",
  };
}

function Readiness({ items, doctor }: { items: ReadinessItem[]; doctor: boolean }) {
  if (items.length === 0) return null;
  const list = (
    <ul className="ov-readiness" aria-label={t("overview_ready_label")} data-testid="readiness">
      {items.map((i) => (
        <li key={i.id} data-readiness={i.id} data-ready={i.ok === null ? "unknown" : String(i.ok)} data-warning={String(i.warning)}>
          <a href={i.id === "data" && i.warning ? "#/environment?section=data" : "#/environment"}>
            <Pill tone={i.ok === null ? undefined : i.ok && !i.warning ? "green" : "gold"}>
              <Icon name={i.ok === false || i.warning ? "alert" : i.ok === null ? "info" : "check"} />
              {t(`overview_ready_${i.id}`)}
              <span className="ov-ready-state">{t(i.ok === null ? "overview_ready_state_unknown" : i.warning ? "overview_ready_state_warning" : i.ok ? "overview_ready_state_ok" : "overview_ready_state_attention")}</span>
            </Pill>
          </a>
        </li>
      ))}
    </ul>
  );
  // The doctor speaks for the environment here when the prerequisites bar (which has him) is not on view.
  if (!doctor) return list;
  return (
    <div className="ov-doctor row" data-testid="overview-doctor">
      <DoctorAvatar state={items.some((i) => i.ok === false) ? "needs-you" : "ok"} />
      {list}
    </div>
  );
}

/** After a validation that did not pass, the first step is to read its result (the decision names why). */
function resultStep(data: Overview): Step | null {
  const next = data.nextStep;
  if (!next) return null;
  const decision = tOr(`overview_decision_${next.decision}`, next.decision);
  // An interrupted run without a result file has no result to read: the step opens its run screen and says so.
  const noResult = data.lastRun?.resultMissing === true;
  const text = noResult ? t("overview_next_run_text") : t("overview_next_result_text", { decision });
  return {
    n: "result",
    icon: "alert",
    title: noResult ? t("overview_next_run_title") : t("overview_next_result_title"),
    text,
    pending: text,
    href: `#/${next.route}`,
    open: noResult ? t("overview_next_run_action") : t("overview_next_result_action"),
    actionLabel: noResult ? t("overview_next_run_action") : t("overview_next_result_action"),
    result: true,
  };
}

function steps(data: Overview, readiness: Step | null): Step[] {
  const d = data.discovery;
  const result = resultStep(data);
  const gaps = data.categories.filter((c) => c.state === "gap");
  let step1: string | null = null;
  if (d.ambiguous.length > 0) step1 = t("overview_step1_pending", { count: d.ambiguous.length, ids: d.ambiguous.map((a) => a.root).join(", ") });
  else if (d.inconsistencies > 0) step1 = t("overview_step1_inconsistent", { count: d.inconsistencies });
  let step2: string | null = null;
  if (data.plan.blocked && !data.plan.planHash) step2 = t("overview_step2_pending_plan", { reason: data.plan.blocked });
  else if (gaps.length > 0) step2 = t("overview_step2_pending_gaps", { count: gaps.length, ids: gaps.map((g) => categoryLabel(g.id)).join(", ") });
  return [
    ...(readiness ? [readiness] : []),
    ...(result ? [result] : []),
    { n: "01", icon: "folder", title: t("overview_step1_title"), text: t("overview_step1_text"), pending: step1, href: d.ambiguous.length > 0 ? "#/workspace?tab=components" : "#/workspace", open: t("overview_step1_open") },
    { n: "02", icon: "settings", title: t("overview_step2_title"), text: t("overview_step2_text"), pending: step2, href: "#/config", open: t("overview_step2_open") },
    { n: "03", icon: "play", title: t("overview_step3_title"), text: t("overview_step3_text"), pending: data.lastRun ? null : t("overview_step3_pending"), href: "#/validations/choose", open: t("overview_step3_open") },
  ];
}

function NextSteps({ data, readiness }: { data: Overview; readiness: Step | null }) {
  return (
    <ol className="card flat ov-next" style={{ listStyle: "none", margin: 0 }} data-testid="next-steps">
      {steps(data, readiness).map((s) => (
        <li key={s.n} className={`ov-next-row${s.pending ? " pending" : ""}${data.nextStep && !s.result && !s.readiness && !s.pending ? " quiet" : ""}`} data-step={s.readiness ? "readiness" : s.n} data-readiness={s.readiness} data-pending={s.pending ? "true" : "false"}>
          <span className="step-number">{s.readiness || s.result ? "!" : s.n}</span>
          <Icon name={s.icon} />
          <div className="grow">
            <strong>{s.title}</strong>
            <p>{s.pending ?? s.text}</p>
            {s.actionLabel ? (
              <a className="ov-link" href={s.href} data-testid="readiness-action" {...(s.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
                {s.actionLabel} <Icon name="chevron" />
              </a>
            ) : null}
          </div>
          {/* While a result waits to be read, the steps that are fine say so with an icon, not a repeated "Em dia". */}
          {data.nextStep && !s.result && !s.readiness && !s.pending ? (
            <span className="ov-quiet-done" role="img" aria-label={t("overview_next_done")}>
              <Icon name="check" />
            </span>
          ) : (
            <Pill tone={s.pending ? "gold" : "green"}>{s.pending ? t("overview_next_pending") : t("overview_next_done")}</Pill>
          )}
          {s.actionLabel ? null : <IconButton icon="chevron" label={s.open} href={s.href} />}
        </li>
      ))}
    </ol>
  );
}

/** What the next step block says, from the same steps as the list ("Seu próximo passo"): its first pending one. */
interface Guide {
  step: Step;
  /** A validation is going on: following it is the next step. */
  running?: LastRun;
}

function guideOf(data: Overview | null, readiness: Step | null): Guide | null {
  if (readiness) return { step: readiness };
  if (!data) return null;
  const run = data.lastRun;
  if (run?.running) {
    return { step: { n: "running", icon: "refresh", title: t("overview_guide_running_title"), text: t("overview_run_running"), pending: null, href: runHref(run), open: t("overview_follow_run") }, running: run };
  }
  const all = steps(data, null);
  // Nothing pending: the project is ready for its next validation.
  return { step: all.find((s) => s.pending) ?? (all[all.length - 1] as Step) };
}

/**
 * The next step: the most useful action now, with the screen's one primary button. The doctor leads it when the
 * environment needs the person; reading a result shows an icon, never a category mascot beside a verdict.
 */
function NextStepBlock({ guide, onRecheck }: { guide: Guide; onRecheck: () => void }) {
  const s = guide.step;
  const env = s.readiness !== undefined;
  // The environment's sentence: what is not ready as the title, the doctor's reason under it.
  const title = env ? t(`overview_ready_fallback_${s.readiness}`) : s.title;
  const text = env ? (s.pending && s.pending !== title ? `${s.pending} ${t("overview_ready_pending")}` : t("overview_ready_pending")) : (s.pending ?? s.text);
  const icon: IconName = s.result ? "doc" : s.icon;
  // The top bar shows its own shortcut to the same result as a secondary button while this primary is on screen.
  usePagePrimaryLink(s.external ? null : s.href);
  return (
    <section className={`ov-guide${env ? " warn" : ""}`} aria-labelledby="ov-guide-title" data-testid="next-step" data-next={env ? "readiness" : s.n} data-readiness={s.readiness}>
      {env ? (
        <DoctorAvatar state="needs-you" />
      ) : (
        <span className="ov-guide-icon" aria-hidden="true">
          <Icon name={icon} />
        </span>
      )}
      <div className="ov-guide-text">
        <span className="eyebrow">{(env ? t("overview_guide_eyebrow_env") : t("overview_guide_eyebrow")).toUpperCase()}</span>
        <h2 id="ov-guide-title">{title}</h2>
        <p>{text}</p>
      </div>
      <div className="ov-guide-actions">
        <a className="btn primary" href={s.href} data-testid="next-step-action" {...(s.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
          <Icon name={s.external ? "link" : guide.running ? "eye" : "arrow"} />
          {s.actionLabel ?? s.open}
        </a>
        {env ? (
          <button type="button" className="btn" onClick={onRecheck} data-testid="next-step-recheck">
            <Icon name="refresh" />
            {t("overview_guide_recheck")}
          </button>
        ) : null}
      </div>
    </section>
  );
}

const CATEGORY_TONE = { included: "green", gap: "gold", disabled: undefined } as const;
const CATEGORY_ICON: Record<Category["state"], IconName> = { included: "check", gap: "alert", disabled: "stop" };

function Protection({ categories }: { categories: Category[] }) {
  if (categories.length === 0) return <p>{t("overview_protection_empty")}</p>;
  return (
    <ul className="card flat ov-cats" style={{ listStyle: "none", margin: 0 }} data-testid="categories">
      {categories.map((c) => (
        <li key={c.id} className="ov-cat" data-category={c.id} data-state={c.state}>
          <div className="grow">
            <h3>{categoryLabel(c.id)}</h3>
            {c.state === "included" ? <p>{t(c.checks === 1 ? "overview_category_checks_one" : "overview_category_checks", { count: c.checks })}</p> : c.reason ? <p>{c.reason}</p> : null}
            {c.state === "gap" ? (
              <a className="ov-link" href={`#/validations/review?category=${encodeURIComponent(c.id)}`} data-testid="category-action" aria-label={`${t("overview_category_action")}: ${categoryLabel(c.id)}`}>
                {t("overview_category_action")} <Icon name="chevron" />
              </a>
            ) : null}
          </div>
          <Pill tone={CATEGORY_TONE[c.state]}>
            <Icon name={CATEGORY_ICON[c.state]} />
            {t(`overview_category_${c.state}`)}
          </Pill>
        </li>
      ))}
    </ul>
  );
}

/**
 * Where the project is in its journey, from what the screen already loads. Steps before it read as done. Null when the
 * facts do not decide (something is still loading or failed, or nothing is left to do): then no step is marked.
 *  - prepare: the environment needs something (the server's `notReady`);
 *  - validate: no validation yet, one is running, the last one did not finish, or the code moved on since it;
 *  - review: the last validation passed and no AI review followed it;
 *  - fix: the last validation was rejected, or the AI review that followed asks for changes.
 */
function journeyStep(env: EnvironmentState | null, data: Overview | null, reviews: ReviewInfo[] | null): "prepare" | "validate" | "review" | "fix" | null {
  if (!env || !data) return null;
  if ((env.notReady ?? []).length > 0) return "prepare";
  const run = data.lastRun;
  if (!run || run.running || run.partial) return "validate";
  if (run.codeChanged === true) return "validate";
  if (run.decision === "failed") return "fix";
  // Incomplete, invalid or cancelled: it did not give a verdict, so it is validated again.
  if (run.decision !== "passed") return "validate";
  if (reviews === null) return null;
  const review = reviews[0];
  const ranAt = Date.parse(run.startedAt ?? "");
  const reviewedAt = Date.parse(review?.startedAt ?? "");
  if (!review) return "review";
  // Without both dates the order of the two cannot be told.
  if (!Number.isFinite(ranAt) || !Number.isFinite(reviewedAt)) return null;
  if (reviewedAt < ranAt || review.lifecycle === "running") return "review";
  if (review.decision === "failed") return "fix";
  return review.decision === "passed" ? null : "review";
}

export default function OverviewScreen() {
  const loaded = useAsync((signal) => api<Overview & Record<string, unknown>>("GET", "/api/overview", undefined, signal), "overview");
  const data = loaded.data;
  // The last AI review: its card and the journey line both read it.
  const reviews = useAsync((signal) => api<{ runs: ReviewInfo[] }>("GET", "/api/semantic/runs?limit=1", undefined, signal), "ov-last-review");
  const uncovered = data?.plan.uncovered ?? [];
  const first = data !== null && data.lastRun === null;
  // The environment, read apart so the overview does not wait for the engine; it is read again when the person comes back.
  const [env, setEnv] = useState<EnvironmentState | null>(null);
  // The prerequisites bar carries the Doctor while it is on view; once it leaves, the readiness pills carry him.
  const [prerequisitesShown, setPrerequisitesShown] = useState(true);
  // "Conferir de novo" in the next step asks the bar again too (a new bar reads the prerequisites anew).
  const [barKey, setBarKey] = useState(0);
  // A failed read is shown as failed (with its retry), never as "checking" for ever or as ready.
  const [envError, setEnvError] = useState<unknown>(null);
  const loadEnv = useCallback(() => {
    fetchEnvironmentState(getLocale()).then(
      (next) => {
        setEnv(next);
        setEnvError(null);
      },
      (error) => setEnvError(error),
    );
  }, []);
  useEffect(loadEnv, [loadEnv]);
  useRecheckOnFocus(loadEnv);
  const readiness = readinessOf(env);
  const readinessFirst = readinessStep(readiness);
  const envBody = useRef<HTMLDivElement>(null);
  // What the prerequisites bar lists: whether something essential is missing, how many optional items.
  const [bar, setBar] = useState<PrerequisitesFacts>({ essential: false, optional: 0, known: false, failed: false });

  // While a run is going on, look again every few seconds, so the card turns into its result when it ends (or into
  // "Interrompida" when its process dies) without a reload.
  const lastRunning = data?.lastRun?.running === true;
  const reload = useRef(loaded.reload);
  reload.current = loaded.reload;
  useEffect(() => {
    if (!lastRunning) return;
    const timer = setInterval(() => reload.current(), 5000);
    return () => clearInterval(timer);
  }, [lastRunning]);
  // The same for the last AI review.
  const reviewRunning = reviews.data?.runs[0]?.lifecycle === "running";
  const reloadReviews = useRef(reviews.reload);
  reloadReviews.current = reviews.reload;
  useEffect(() => {
    if (!reviewRunning) return;
    const timer = setInterval(() => reloadReviews.current(), 5000);
    return () => clearInterval(timer);
  }, [reviewRunning]);

  const recheck = () => {
    loaded.reload();
    reviews.reload();
    loadEnv();
    setBarKey((n) => n + 1);
  };

  const guide = guideOf(data, readinessFirst);
  // The next step block is the environment's (it shows the Doctor): nothing below repeats him.
  const envGuide = guide?.step.readiness !== undefined;
  // Something required is missing: the environment's readiness or an essential item of the doctor's list.
  const required = readiness.filter((i) => i.ok === false).length;
  const needsYou = required > 0 || bar.essential;
  // The doctor's card folds into one line only when both answers are in (the environment and the prerequisites), neither
  // failed, and nothing required is missing: until then it stays open, with the error and its retry when there is one.
  const failedRead = envError !== null || bar.failed;
  const answered = env !== null && bar.known;
  const folded = answered && !failedRead && !needsYou;
  const warnings = readiness.filter((i) => i.warning).length;
  const journey = journeyStep(env, data, reviews.data?.runs ?? null);
  const done = data ? steps(data, readinessFirst).filter((s) => !s.pending).length : 0;
  const total = data ? steps(data, readinessFirst).length : 0;

  return (
    <div className="stack" data-testid="overview">
      <PageHeader
        icon="home"
        title={t("overview_title")}
        purpose={t("overview_subtitle")}
        actions={
          <a className="btn" href="#/validations/choose" data-testid="new-run">
            <Icon name="play" />
            {t("overview_new_run")}
          </a>
        }
      >
        <p className="small">
          <a className="ov-link" href="#/validations/coverage/asvs" data-testid="asvs-link">
            <Icon name="shield" />
            {t("overview_asvs_link")}
          </a>
        </p>
      </PageHeader>

      {guide ? <NextStepBlock guide={guide} onRecheck={recheck} /> : null}

      {/* No step is marked when the facts do not decide; the steps before the current one read as done. */}
      <FlowSteps steps={journeySteps()} current={journey ?? ""} label={t("flow_journey_label")} testId="journey" />

      <Fold
        testId="overview-env"
        open={!folded}
        icon={!answered || failedRead ? "refresh" : needsYou ? "alert" : "check-circle"}
        summary={
          <span className="ov-env-summary">
            {folded ? (
              <span className="ov-env-doctor">
                <DoctorAvatar state="ok" />
              </span>
            ) : null}
            <span>
              {failedRead
                ? t("overview_env_failed")
                : !answered
                  ? t("overview_env_checking")
                  : needsYou
                    ? required > 0
                      ? `${t("overview_env_attention")} · ${t("overview_env_required", { count: required })}`
                      : t("overview_env_attention")
                    : [t("overview_env_ready"), ...(warnings > 0 ? [t("overview_env_data_warning")] : []), ...(bar.optional > 0 ? [t("overview_env_optional", { count: bar.optional })] : [])].join(" · ")}
            </span>
          </span>
        }
      >
        <div className="stack ov-env-body" ref={envBody}>
          {envError !== null ? <ErrorNotice error={envError} onRetry={loadEnv} /> : null}
          {/* When the next step above is the environment's, it already has the Doctor and the sentence: the list below
              keeps the items and their actions, without saying the same thing a second time. */}
          <PrerequisitesBar key={barKey} plain={envGuide} onChanged={() => { loaded.reload(); loadEnv(); }} onVisibleChange={setPrerequisitesShown} onReport={setBar} />
          <Readiness items={readiness} doctor={!prerequisitesShown && !envGuide} />
          {/* Stale security data does not block a validation (it runs, with that check incomplete): a warning, not a step. */}
          {readiness.some((i) => i.id === "data" && i.warning) ? (
            <div className="notice warn" data-testid="data-warning">
              <Icon name="alert" />
              <p>
                {t("overview_data_warning")}{" "}
                <a className="ov-link" href="#/environment?section=data">
                  {t("overview_ready_action_data")}
                </a>
              </p>
            </div>
          ) : null}
          <p className="small">
            <a className="ov-link" href="#/environment" data-testid="overview-env-open">
              <Icon name="check-circle" />
              {t("overview_env_open")}
            </a>
          </p>
        </div>
      </Fold>

      {loaded.loading && !data ? <Loading /> : null}
      {loaded.error ? <ErrorNotice error={loaded.error} onRetry={loaded.reload} /> : null}

      {data ? (
        <>
          <div className="ov-cards">
            <LastRunCard run={data.lastRun} image={env && env.sections.image.state === "ready" ? (env.sections.image as { id?: string; version?: string }) : null} />
            <ReviewCard list={reviews} />
            <ProjectCard data={data} />
          </div>

          <NewChecks checks={data.newChecks} where="overview" />

          {uncovered.length > 0 ? (
            <section className="ov-uncovered" data-testid="uncovered">
              <h2>{t("overview_uncovered")}</h2>
              <p className="small">{t("overview_uncovered_text")}</p>
              <ul>
                {uncovered.map((u) => (
                  <li key={u.selector}>
                    <code>{u.selector}</code>: {u.message}{" "}
                    <a className="ov-link" href={`#/validations/review${u.selector.startsWith("capability:") ? `?capability=${encodeURIComponent(u.selector.slice(11))}` : u.category ? `?category=${encodeURIComponent(u.category)}` : ""}`} aria-label={`${t("overview_category_action")}: ${u.selector}`}>
                      {t("overview_category_action")}
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <section className="stack ov-protection" aria-labelledby="ov-protection-title" data-testid="overview-protection">
            <div className="ov-section-head">
              <h2 id="ov-protection-title">{t("overview_protection")}</h2>
              <a className="ov-link" href="#/config">
                <Icon name="settings" />
                {t("overview_customize")}
              </a>
            </div>
            <QualityMascotStrip snapshot={data.mascots} />
            <Protection categories={data.categories} />
          </section>

          <Fold summary={t("overview_road_summary", { done, total })} icon="flag" open={first} testId="overview-road">
            <div className="ov-hero">
              <span className="eyebrow">{t("overview_hero_eyebrow").toUpperCase()}</span>
              <h2>{t("overview_hero_title")}</h2>
              <p>{first ? t("overview_hero_text_first") : t("overview_hero_text")}</p>
              {/* One primary action per page (the next step, above); reviewing the plan first is a deliberate detour. */}
              <a className="ov-link" href="#/validations/review" data-testid="hero-review">
                {t("overview_hero_review")} <Icon name="chevron" />
              </a>
            </div>
            <div className="ov-section-head">
              <h2>{t("overview_next")}</h2>
              <span className="eyebrow">{t("overview_next_eyebrow").toUpperCase()}</span>
            </div>
            <NextSteps data={data} readiness={readinessFirst} />
          </Fold>
        </>
      ) : null}
    </div>
  );
}
