import { useState } from "react";
import { api } from "../../api";
import { ErrorNotice, Loading, Pill, Spinner, useAsync } from "../../components/common";
import { Icon } from "../../components/icons";
import { PageHeader } from "../../components/page";
import { t, tOr } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { DECISION_TONE, formatWhen } from "../semantic-results/ResultsView";
import { methodName } from "../semantic-results/method-name";
import { ProviderName } from "../../components/brand-icons";
import { ComparisonView } from "../semantic-results/sections/comparison";
import { EffectiveRunOptions, type EffectiveRunOption } from "../semantic-config/RunChoicesForm";
import type { ReviewComparison } from "../../../../src/core/semantic-evidence/compare";

export const screen: ScreenMeta = { id: "semantic-history", path: "/semantic", area: "semantic", navLabel: "semhist_nav", navPath: "/semantic", order: 50, icon: "plan" };

/** One entry of GET /api/semantic/runs (core/semantic listSemanticRuns): Semantic runs only, never Quality ones. */
interface SemanticRunRow {
  runId: string;
  startedAt: string | null;
  finishedAt: string | null;
  decision: string | null;
  complete: boolean;
  partial: boolean;
  lifecycle: "running" | "settled" | "interrupted";
  cancelRequested: boolean;
  provider: string | null;
  model: string | null;
  reviewState: string | null;
  methods?: string[];
  /** The run options the review used, with where each value came from, as its result records them. */
  options?: EffectiveRunOption[];
  reproduction?: { reproduces: string | null; counts: { confirmed: number; attempted: number; none: number }; runs: string[] };
  /** The queue the review belongs to (its first run's ID), null for a review started on its own. */
  selection?: string | null;
}

interface HistoryPage {
  runs: SemanticRunRow[];
  /** How many reviews the workspace keeps in all (absent from an older server). */
  total?: number;
  /** Where the next page starts, null when this one is the last. */
  nextOffset?: number | null;
}

/** Reviews per page: the newest first, older ones on request. */
const PAGE = 50;

/** How a row names its review for a comparison: its queue when it belongs to one, else the run. */
const reviewName = (r: SemanticRunRow): string => (r.selection ? `selection:${r.selection}` : `run:${r.runId}`);

/** The comparison of two reviews of the history (GET /api/semantic/compare), with the way back to the list. */
function HistoryComparison({ earlier, later, onClose }: { earlier: string; later: string; onClose: () => void }) {
  const loaded = useAsync((signal) => api<{ comparison: ReviewComparison }>("GET", `/api/semantic/compare?earlier=${encodeURIComponent(earlier)}&later=${encodeURIComponent(later)}`, undefined, signal), `semantic-compare:${earlier}:${later}`);
  return (
    <section className="card flat stack" aria-labelledby="semhist-compare-title" data-testid="semhist-comparison">
      <div className="row wrap" style={{ justifyContent: "space-between", gap: 8 }}>
        <h2 id="semhist-compare-title" tabIndex={-1}>
          {t("semhist_compare_title")}
        </h2>
        <button type="button" className="btn" onClick={onClose} data-testid="semhist-compare-close">
          <Icon name="x" />
          {t("semhist_compare_close")}
        </button>
      </div>
      <p className="small muted" style={{ overflowWrap: "anywhere" }}>
        {t("semhist_compare_pair", { earlier, later })}
      </p>
      {loaded.loading && !loaded.data ? <Loading /> : null}
      {loaded.error ? <ErrorNotice error={loaded.error} onRetry={loaded.reload} /> : null}
      {loaded.data ? <ComparisonView data={{ ok: true, comparison: loaded.data.comparison }} /> : null}
    </section>
  );
}

/** The Semantic history of the workspace: its own runs, apart from the Quality history. */
export default function SemanticHistoryScreen() {
  const history = useAsync(() => api<HistoryPage>("GET", `/api/semantic/runs?limit=${PAGE}`), "semantic-history");
  // Older pages asked for with "load more", kept below the first one until the screen is reloaded.
  const [older, setOlder] = useState<{ runs: SemanticRunRow[]; nextOffset: number | null } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<unknown>(null);
  // "Compare with": the later review chosen on its row, then the earlier one chosen from the rows before it.
  const [comparing, setComparing] = useState<SemanticRunRow | null>(null);
  const [pair, setPair] = useState<{ earlier: string; later: string } | null>(null);
  if (history.loading && !history.data) return <Loading />;
  if (history.error) return <ErrorNotice error={history.error} onRetry={history.reload} />;
  const first = history.data?.runs ?? [];
  const seen = new Set(first.map((r) => r.runId));
  const runs = [...first, ...(older?.runs ?? []).filter((r) => !seen.has(r.runId))];
  const total = history.data?.total ?? runs.length;
  const nextOffset = older ? older.nextOffset : (history.data?.nextOffset ?? null);

  async function loadMore(): Promise<void> {
    if (nextOffset === null) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const next = await api<HistoryPage>("GET", `/api/semantic/runs?limit=${PAGE}&offset=${nextOffset}`);
      setOlder((prev) => ({ runs: [...(prev?.runs ?? []), ...next.runs], nextOffset: next.nextOffset ?? null }));
    } catch (e) {
      setMoreError(e);
    } finally {
      setLoadingMore(false);
    }
  }
  return (
    <div className="stack">
      <PageHeader
        icon="history"
        title={t("semhist_title")}
        purpose={t("semhist_lead")}
        actions={
          <>
            <a className="btn" href="#/semantic/config" data-testid="semhist-config">
              <Icon name="settings" />
              {t("semhist_config")}
            </a>
            <a className="btn primary" href="#/semantic/setup" data-testid="semhist-new-run">
              <Icon name="spark" />
              {t("semhist_new_run")}
            </a>
          </>
        }
      />

      {pair ? <HistoryComparison earlier={pair.earlier} later={pair.later} onClose={() => setPair(null)} /> : null}

      {comparing ? (
        <div className="notice" role="status" data-testid="semhist-compare-choosing">
          <Icon name="compare" />
          <div className="row wrap" style={{ gap: 8, minWidth: 0 }}>
            <span style={{ overflowWrap: "anywhere" }}>{t("semhist_compare_choose", { when: formatWhen(comparing.startedAt) })}</span>
            <button type="button" className="btn" onClick={() => setComparing(null)} data-testid="semhist-compare-cancel">
              <Icon name="x" />
              {t("semhist_compare_cancel")}
            </button>
          </div>
        </div>
      ) : null}

      {runs.length === 0 ? (
        <div className="notice" role="status">
          <Icon name="info" />
          <span>{t("semhist_empty")}</span>
        </div>
      ) : (
        <div className="card flat table-wrap">
          <table aria-label={t("semhist_table")}>
            <thead>
              <tr>
                <th scope="col">{t("semhist_col_run")}</th>
                <th scope="col">{t("semhist_col_methods")}</th>
                <th scope="col">{t("semopt_title")}</th>
                <th scope="col">{t("semhist_col_result")}</th>
                <th scope="col">{t("semhist_col_backend")}</th>
                <th scope="col">{t("semhist_col_actions")}</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => {
                const running = r.lifecycle === "running";
                const interrupted = r.lifecycle === "interrupted";
                const label = running ? t("semhist_running") : interrupted ? t("semhist_interrupted") : tOr(`semres_decision_${r.decision}`, r.decision ?? "-");
                return (
                  <tr key={r.runId} data-run={r.runId} data-lifecycle={r.lifecycle}>
                    <th scope="row">
                      <span style={{ fontWeight: 650 }}>{formatWhen(r.startedAt)}</span>
                      <div className="small muted">
                        <code>{r.runId}</code>
                      </div>
                    </th>
                    <td className="small" data-testid="semhist-methods">
                      {r.methods && r.methods.length > 0 ? r.methods.map(methodName).join(", ") : "-"}
                    </td>
                    {/* One line per option the review ran with, as the preview and the result show it. */}
                    <td data-testid="semhist-options">
                      {r.options && r.options.length > 0 ? (
                        <dl className="kv">
                          <EffectiveRunOptions options={r.options} testPrefix="semhist-option" />
                        </dl>
                      ) : (
                        <span className="small">-</span>
                      )}
                    </td>
                    <td>
                      <div className="row wrap" style={{ gap: 6 }}>
                        <Pill tone={running ? "blue" : interrupted ? "gold" : (DECISION_TONE[r.decision ?? ""] ?? "blue")}>
                          <Icon name={running ? "refresh" : interrupted ? "hourglass" : r.decision === "passed" ? "check" : "alert"} />
                          {label}
                        </Pill>
                        {!running && !r.complete ? <Pill tone="gold">{t("semres_not_complete")}</Pill> : null}
                        {r.cancelRequested ? <Pill tone="gold">{t("semhist_cancel_requested")}</Pill> : null}
                      </div>
                      {r.reproduction?.reproduces ? (
                        <div className="small" data-testid="semhist-reproduces">
                          {t("semhist_reproduces")} <a href={`#/semantic/results/${encodeURIComponent(r.reproduction.reproduces)}`}>{r.reproduction.reproduces}</a>
                        </div>
                      ) : null}
                      {r.reproduction && r.reproduction.counts.confirmed + r.reproduction.counts.attempted > 0 ? (
                        <div className="small muted" data-testid="semhist-reproduction">
                          {t("semhist_reproduction_counts", { confirmed: r.reproduction.counts.confirmed, attempted: r.reproduction.counts.attempted })}
                        </div>
                      ) : null}
                    </td>
                    <td className="small">{r.provider ? <ProviderName provider={r.provider}>{[r.provider, r.model].filter(Boolean).join(" · ")}</ProviderName> : r.model || "-"}</td>
                    <td>
                      <div className="row wrap" style={{ gap: 6 }}>
                        {running ? (
                          <a className="btn" href={`#/semantic/runs/${encodeURIComponent(r.runId)}`} aria-label={`${t("semhist_follow")}: ${r.runId}`}>
                            <Icon name="play" />
                            {t("semhist_follow")}
                          </a>
                        ) : (
                          <a className="btn" href={`#/semantic/results/${encodeURIComponent(r.runId)}`} aria-label={`${t("semhist_open_results")}: ${r.runId}`}>
                            <Icon name="eye" />
                            {t("semhist_open_results")}
                          </a>
                        )}
                        {/* A review of a queue also leads to the queue: its Final report merges every method. */}
                        {r.selection ? (
                          <a className="btn" href={`#/semantic/selections/${encodeURIComponent(r.selection)}`} data-testid="semhist-queue" aria-label={`${t("semhist_open_queue")}: ${r.selection}`}>
                            <Icon name="list" />
                            {t("semhist_open_queue")}
                          </a>
                        ) : null}
                        {/* Compare: this review with an earlier one of the list, chosen next on the rows before it. */}
                        {!running && !comparing ? (
                          <button type="button" className="btn" onClick={() => setComparing(r)} data-testid="semhist-compare-with" aria-label={`${t("semhist_compare_with")}: ${r.runId}`}>
                            <Icon name="compare" />
                            {t("semhist_compare_with")}
                          </button>
                        ) : null}
                        {comparing && !running && reviewName(r) !== reviewName(comparing) && (r.startedAt ?? "") < (comparing.startedAt ?? "") ? (
                          <button
                            type="button"
                            className="btn primary"
                            onClick={() => {
                              setPair({ earlier: reviewName(r), later: reviewName(comparing) });
                              setComparing(null);
                            }}
                            data-testid="semhist-compare-pick"
                            aria-label={`${t("semhist_compare_pick")}: ${r.runId}`}
                          >
                            <Icon name="check" />
                            {t("semhist_compare_pick")}
                          </button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* The list says when it shows only part of the reviews the workspace keeps, with the way to the older ones. */}
      {runs.length > 0 && total > runs.length ? (
        <div className="row wrap" style={{ gap: 8 }} data-testid="semhist-more">
          <span className="small muted" role="status" data-testid="semhist-shown">
            {t("semhist_shown_of", { shown: runs.length, total })}
          </span>
          {nextOffset !== null ? (
            <button type="button" className="btn" onClick={() => void loadMore()} disabled={loadingMore} data-testid="semhist-load-more">
              {loadingMore ? <Spinner /> : <Icon name="history" />}
              {t("semhist_load_more")}
            </button>
          ) : null}
        </div>
      ) : null}
      {moreError ? <ErrorNotice error={moreError} onRetry={() => void loadMore()} /> : null}

      <div className="notice">
        <Icon name="info" />
        <div>
          <strong>{t("semhist_separate_title")}</strong> {t("semhist_separate_body")}
        </div>
      </div>
    </div>
  );
}
