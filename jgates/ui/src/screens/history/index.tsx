import { useState } from "react";
import { formatDateTime, formatDuration } from "../../components/format";
import { formatLocale } from "../../i18n/locale";
import { api } from "../../api";
import { ErrorNotice, Loading, Pill, Updating, useAsync } from "../../components/common";
import { Icon } from "../../components/icons";
import { IconButton, PageHeader } from "../../components/page";
import { useToast } from "../../components/Toast";
import { t, tOr } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { approvedWithWaiversText, isApprovedWithWaivers, type Approval } from "../validations-result/ResultView";
import { Comparison } from "./comparison";
import { SequenceMark, useRunSequences } from "./sequence-mark";
import { useLiveRefresh } from "./live-refresh";
import "./history.css";

export const screen: ScreenMeta = { id: "history", path: "/validations", area: "validations", navLabel: "history_nav", navPath: "/validations", order: 5, icon: "check-circle" };

export interface RunRow {
  runId: string;
  startedAt: string | null;
  durationMs: number | null;
  decision: string | null;
  /** "Approved with N waivers" numbers, computed by the server. */
  approval?: Approval;
  complete: boolean;
  partial: boolean;
  reduced: boolean;
  unfinished: boolean;
  /** Unfinished and its process still beats: running now, not interrupted. */
  running?: boolean;
  baseline: boolean;
  preserved: boolean;
  profile: string | null;
  scope: string | null;
  commit: string | null;
  attribution?: { approved: boolean; code: string | null; localChanges: number };
  findings: { total: number; active: number; blocking: number; informational?: number; review?: number };
  severities: string[];
  categories: string[];
  components: string[];
}

interface HistoryData {
  runs: RunRow[];
  page: { offset: number; limit: number; total: number; unfilteredTotal: number };
  filters: { severities: string[]; categories: string[]; components: string[] };
}

type ResultFilter = "all" | "pending" | "passed";
type FindingMatch = "same-finding" | "any-finding";
const RESULT_FILTERS: ResultFilter[] = ["all", "pending", "passed"];
const TONE: Record<string, "green" | "gold" | "red" | "blue"> = { passed: "green", failed: "red", incomplete: "gold", invalid: "red", cancelled: "gold" };

export function formatWhen(iso: string | null): string {
  return iso ? formatDateTime(iso) : "-";
}

export default function HistoryScreen() {
  const toast = useToast();
  const [result, setResult] = useState<ResultFilter>("all");
  const [severity, setSeverity] = useState("");
  const [category, setCategory] = useState("");
  const [component, setComponent] = useState("");
  const [match, setMatch] = useState<FindingMatch>("same-finding");
  const [offset, setOffset] = useState(0);
  const [picked, setPicked] = useState<Array<Pick<RunRow, "runId" | "startedAt">>>([]);
  const [comparing, setComparing] = useState<{ base: string; head: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Which rows are runs of a sequence of gates (the overview of a sequence is reachable from its runs only).
  const sequences = useRunSequences();

  const filters = new URLSearchParams({ limit: "50", offset: String(offset), result, match });
  if (severity) filters.set("severity", severity);
  if (category) filters.set("category", category);
  if (component) filters.set("component", component);
  const url = `/api/history?${filters}`;
  const history = useAsync(async () => ({ ...(await api<HistoryData>("GET", url)), url }), url);
  // A validation that runs now reads as finished here as soon as it ends, without a reload.
  useLiveRefresh(!history.loading && history.data?.url === url && history.data.runs.some((r) => r.running === true), async (signal) => {
    const next = await api<HistoryData>("GET", url, undefined, signal);
    if (!signal.aborted) history.prime({ ...next, url });
  });
  if (history.loading && !history.data) return <Loading />;
  if (history.error) return <ErrorNotice error={history.error} onRetry={history.reload} />;
  const data = history.data;
  if (!data) return <Loading />;
  const changingPage = data.url !== url;
  const { runs: rows, page } = data;
  const clearFilters = () => {
    setResult("all");
    setSeverity("");
    setCategory("");
    setComponent("");
    setMatch("same-finding");
    setOffset(0);
  };

  const mark = async (run: RunRow, patch: { baseline?: boolean; preserved?: boolean }, done: string) => {
    setBusy(run.runId);
    try {
      await api("POST", `/api/history/${encodeURIComponent(run.runId)}/marks`, patch);
      toast(t(done, { runId: run.runId }), "ok");
      history.reload();
    } catch (error) {
      toast((error as Error).message, "error");
    } finally {
      setBusy(null);
    }
  };

  const toggle = ({ runId, startedAt }: RunRow) => {
    setComparing(null);
    setPicked((current) => current.some((r) => r.runId === runId)
      ? current.filter((r) => r.runId !== runId)
      : [...current, { runId, startedAt }].slice(-2));
  };

  const compare = () => {
    const [a, b] = picked;
    if (!a || !b) return;
    // The older run is the "before": the comparison always reads from old to new.
    const [base, head] = (a.startedAt ?? "") <= (b.startedAt ?? "") ? [a, b] : [b, a];
    setComparing({ base: base.runId, head: head.runId });
  };

  const select = (label: string, value: string, set: (v: string) => void, options: string[], translate: (v: string) => string) =>
    options.length === 0 ? null : (
      <label className="history-filter">
        <span>{label}</span>
        <select value={value} onChange={(e) => { set(e.target.value); setOffset(0); }}>
          <option value="">{t("history_filter_any")}</option>
          {options.map((o) => (
            <option key={o} value={o}>
              {translate(o)}
            </option>
          ))}
        </select>
      </label>
    );

  return (
    <div className="stack">
      <PageHeader
        icon="history"
        title={t("history_title")}
        purpose={t("history_lead")}
        actions={
          <a className="btn primary" href="#/validations/choose" data-testid="history-new-run">
            <Icon name="play" />
            {t("history_new_run")}
          </a>
        }
      />

      <div className="history-toolbar">
        <div className="history-segmented" role="group" aria-label={t("history_filter_result")}>
          {RESULT_FILTERS.map((f) => (
            <button key={f} type="button" aria-pressed={result === f} className={result === f ? "active" : ""} onClick={() => { setResult(f); setOffset(0); }}>
              {t(`history_result_${f}`)}
            </button>
          ))}
        </div>
        {select(t("history_filter_severity"), severity, setSeverity, data.filters.severities, (v) => tOr(`history_severity_${v}`, v))}
        {select(t("history_filter_category"), category, setCategory, data.filters.categories, (v) => tOr(`vrev_cat_${v}`, v))}
        {select(t("history_filter_component"), component, setComponent, data.filters.components, (v) => v)}
        <label className="history-filter">
          <span>{t("history_filter_match")}</span>
          <select value={match} aria-describedby="history-match-help" onChange={(e) => { setMatch(e.target.value as FindingMatch); setOffset(0); }}>
            <option value="same-finding">{t("history_match_same")}</option>
            <option value="any-finding">{t("history_match_any")}</option>
          </select>
        </label>
        <span className="small muted grow" role="status">{changingPage ? "" : t("history_count", { count: page.total })}</span>
        <button type="button" className="btn" disabled={picked.length !== 2} title={picked.length !== 2 ? t("history_pick_two") : undefined} onClick={compare}>
          <Icon name="compare" />
          {t("history_compare")}
        </button>
      </div>
      <p id="history-match-help" className="small muted">{t(match === "same-finding" ? "history_match_same_help" : "history_match_any_help")}</p>
      {picked.length === 1 ? <p className="small muted">{t("history_pick_second")}</p> : null}

      {comparing ? <Comparison key={`${comparing.base}:${comparing.head}`} base={comparing.base} head={comparing.head} onClose={() => setComparing(null)} /> : null}

      <Updating active={changingPage || history.reloading} />
      {changingPage ? null : rows.length === 0 ? (
        <div className="notice" role="status">
          <Icon name="info" />
          <span>{t(page.unfilteredTotal ? "history_empty_filtered" : "history_empty")}</span>
          {page.unfilteredTotal ? <button type="button" className="btn" onClick={clearFilters}>{t("history_clear_filters")}</button> : null}
        </div>
      ) : (
        <div className="card flat table-wrap">
          <table className="stack-table" aria-label={t("history_table")}>
            <thead>
              <tr>
                <th scope="col">
                  <span className="sr-only">{t("history_col_pick")}</span>
                </th>
                <th scope="col">{t("history_col_run")}</th>
                <th scope="col">{t("history_col_result")}</th>
                <th scope="col">{t("history_col_profile")}</th>
                <th scope="col">{t("history_col_findings")}</th>
                <th scope="col">{t("history_col_duration")}</th>
                <th scope="col">{t("history_col_actions")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.runId} data-run={r.runId}>
                  <td className="st-pick">
                    <input type="checkbox" aria-label={t("history_pick", { runId: r.runId })} checked={picked.some((p) => p.runId === r.runId)} disabled={r.unfinished} onChange={() => toggle(r)} />
                  </td>
                  <th scope="row">
                    <span className="history-when">{formatWhen(r.startedAt)}</span>
                    <div className="small muted">
                      <code>{r.runId}</code>
                      {r.commit ? (
                        <>
                          {" · "}
                          <code>{r.commit.slice(0, 7)}</code>
                        </>
                      ) : null}
                    </div>
                  </th>
                  <td data-label={t("history_col_result")}>
                    <div className="history-pills">
                      {!r.running && !r.unfinished && r.decision === "passed" && isApprovedWithWaivers(r.approval) ? (
                        <Pill tone="blue">
                          <Icon name="info" />
                          <span data-testid="history-decision" data-kind="passed-waivers">{approvedWithWaiversText(r.approval)}</span>
                        </Pill>
                      ) : (
                        <Pill tone={r.running ? "blue" : (TONE[r.decision ?? ""] ?? "blue")}><Icon name={r.running ? "refresh" : r.unfinished ? "hourglass" : r.decision === "passed" ? "check" : "alert"} /><span data-testid="history-decision" data-kind={r.decision ?? ""}>{r.running ? t("history_running") : r.unfinished ? t("history_unfinished") : tOr(`history_decision_${r.decision}`, r.decision ?? "-")}</span></Pill>
                      )}
                      {r.partial && !r.unfinished ? <Pill tone="gold">{t("history_partial")}</Pill> : null}
                      {r.commit && r.attribution?.code && r.attribution.code !== "COMMIT_APPROVED" ? (
                        <Pill tone="gold">{t(r.attribution.localChanges > 0 || r.attribution.code === "DIRTY_WORKING_TREE"
                          ? "history_local_changes" : "history_commit_approval_withheld")}</Pill>
                      ) : null}
                      {r.baseline ? <Pill tone="blue"><Icon name="star" />{t("history_baseline")}</Pill> : null}
                      {r.preserved ? <Pill tone="green"><Icon name="archive" />{t("history_preserved")}</Pill> : null}
                      {sequences.has(r.runId) ? <SequenceMark runId={r.runId} sequence={sequences.get(r.runId)!} /> : null}
                    </div>
                  </td>
                  <td data-label={t("history_col_profile")}>{r.profile ? tOr(`vres_profile_${r.profile.replace(/^builtin:/, "")}`, r.profile.replace(/^builtin:/, "")) : "-"}</td>
                  <td data-label={t("history_col_findings")}>
                    <div>{t("history_findings_classes", { blocking: r.findings.blocking, informational: r.findings.informational ?? 0 })}</div>
                    <div data-testid="history-review-count">{t("history_review_count", { count: r.findings.review ?? 0 })}</div>
                  </td>
                  <td className="muted" data-label={t("history_col_duration")}>{r.durationMs === null ? "-" : formatDuration(r.durationMs)}</td>
                  <td data-label={t("history_col_actions")}>
                    <div className="history-actions">
                      <a className="btn" href={r.unfinished ? `#/runs/${encodeURIComponent(r.runId)}` : `#/validations/result/${encodeURIComponent(r.runId)}`} aria-label={t("history_action_for", { action: t("history_open"), runId: r.runId })}>
                        <Icon name="eye" />
                        {t("history_open")}
                      </a>
                      <IconButton
                        icon="star"
                        label={t("history_action_for", { action: t(r.baseline ? "history_baseline_remove" : "history_baseline_make"), runId: r.runId })}
                        disabled={busy === r.runId || r.unfinished}
                        pressed={r.baseline === true}
                        onClick={() => mark(r, { baseline: !r.baseline }, r.baseline ? "history_baseline_cleared" : "history_baseline_set")}
                      />
                      <IconButton
                        icon="archive"
                        label={t("history_action_for", { action: t(r.preserved ? "history_preserve_remove" : "history_preserve_make"), runId: r.runId })}
                        disabled={busy === r.runId}
                        pressed={r.preserved === true}
                        onClick={() => mark(r, { preserved: !r.preserved }, r.preserved ? "history_preserve_cleared" : "history_preserve_set")}
                      />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {page.total > page.limit ? (
        <div className="row wrap" role="group" aria-label={t("history_pagination")}>
          <button type="button" className="btn" disabled={changingPage || page.offset === 0} onClick={() => setOffset(page.offset - page.limit)}>{t("history_previous_page")}</button>
          <span role="status">{t("history_page_range", { from: page.offset + 1, to: page.offset + rows.length, total: page.total })}</span>
          <button type="button" className="btn" disabled={changingPage || page.offset + rows.length >= page.total} onClick={() => setOffset(page.offset + page.limit)}>{t("history_next_page")}</button>
        </div>
      ) : null}

      <div className="notice">
        <Icon name="info" />
        <div>
          <strong>{t("history_context_title")}</strong> {t("history_context_body")}
        </div>
      </div>
    </div>
  );
}
