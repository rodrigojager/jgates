// The queue of a Semantic selection: several review methods asked for at once run one after the other, each as its own
// run. The queue is a card beside the panel of one review (the run screen's own body, embedded); by itself the screen
// follows the review that is running, until the person picks another one. Folded, the queue becomes a compact block
// above the panel, which then takes the whole width.
import { useEffect, useRef, useState } from "react";
import { ApiError, api } from "../../api";
import { currentQuery } from "../../app/route";
import { ErrorNotice, Loading, Pill } from "../../components/common";
import { semanticSteps } from "../../components/flows";
import { Icon, type IconName } from "../../components/icons";
import { FlowSteps, IconButton, PageHeader } from "../../components/page";
import { t, tOr } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { FinalReportView, loadFinalReport, reportMeta } from "../semantic-results/FinalReport";
import { verdictOf, type FinalReport } from "../semantic-results/handover";
import { methodName } from "../semantic-results/method-name";
import { notApplicableText } from "../semantic-results/reasons";
import { newReviewWith } from "../semantic-results/Resume";
import { SemanticRunBody } from "../semantic-run";
import "../../components/mascot-strip.css";
import "./selection.css";

export const screen: ScreenMeta = { id: "semantic-selection", path: "/semantic/selections/:id", area: "semantic", order: 53 };

type SelectionEntryState = "waiting" | "running" | "passed" | "failed" | "incomplete" | "invalid" | "cancelled" | "not-applicable" | "not-run";

/** One comparison of a series (core/semantic-scope/types.ts SeriesSlice). */
interface SeriesSlice {
  index: number;
  label: string;
  base: string;
  target: string;
  kind: "step" | "whole";
}

interface SelectionEntryView {
  method: string;
  runId: string;
  /** The slice of the series this entry reviews; null in an ordinary queue. */
  slice: SeriesSlice | null;
  state: SelectionEntryState;
  /** Stages of the entry's run that completed, of how many; null before the run has a record. */
  progress: { done: number; total: number } | null;
  summary: string | null;
  reason: string | null;
  /** For a method that does not apply: the method's code for what it lacks. */
  reasonCode?: string | null;
  findings: number;
}

/** The answer of GET /api/semantic/selections/:id (core/semantic/selection). */
interface SelectionView {
  selectionId: string;
  createdAt: string;
  total: number;
  /** Entries that ended, whatever their outcome. */
  done: number;
  /** The run that is going now, or null. */
  current: string | null;
  live: boolean;
  stopped: string | null;
  /** The series the queue runs, or null for an ordinary queue. */
  series: { base: string; commits: Array<{ ref: string; commit: string }> } | null;
  entries: SelectionEntryView[];
  /** The entries by slice: one row per slice of a series, its state done only when every applicable cell completed. */
  rows: Array<{ slice: SeriesSlice | null; cells: SelectionEntryView[]; state: SelectionEntryState }>;
}

const POLL_MS = 3000;
/** The choice of the final report instead of one review (a run ID never looks like this). */
const REPORT = "@report";
const FOLD_KEY = "jgates.semantic.queueFolded";

/** States of an entry whose run ended (or that had nothing to run): its bar is full. */
const ENDED: ReadonlySet<SelectionEntryState> = new Set<SelectionEntryState>(["passed", "failed", "incomplete", "invalid", "cancelled", "not-applicable"]);
/** States of an entry that has no run to show. */
const NO_RUN: ReadonlySet<SelectionEntryState> = new Set<SelectionEntryState>(["waiting", "not-run", "not-applicable"]);
const TONES: Partial<Record<SelectionEntryState, "green" | "gold" | "red">> = { running: "gold", passed: "green", failed: "red", incomplete: "gold", invalid: "red", cancelled: "gold" };

/** How much of an entry is done, from 0 to 1: its completed phases while it runs, all of it once it ended. */
function shareOf(entry: SelectionEntryView): number {
  if (entry.state === "running") return entry.progress && entry.progress.total > 0 ? Math.min(1, entry.progress.done / entry.progress.total) : 0;
  return ENDED.has(entry.state) ? 1 : 0;
}

function stateText(entry: Pick<SelectionEntryView, "state" | "progress">): string {
  if (entry.state === "running" && entry.progress && entry.progress.total > 0) {
    // The phase being worked on is the one after those already completed.
    return t("semsel_state_running_phase", { phase: Math.min(entry.progress.done + 1, entry.progress.total), total: entry.progress.total });
  }
  return tOr(`semsel_state_${entry.state}`, entry.state);
}

/** A slice as people read it: the references they gave, and whether it is a step or the whole series. */
function sliceTitle(slice: SeriesSlice | null): string {
  return slice ? t("semsel_slice", { label: slice.label, kind: t(`semsel_slice_${slice.kind}`) }) : "";
}

/** The entry shown when nothing is running and the person has not chosen: the next in line while the queue is live, else the last one that ran. */
function defaultEntry(selection: SelectionView): string | null {
  const entries = selection.entries;
  if (selection.live) {
    const next = entries.find((e) => e.state === "waiting");
    if (next) return next.runId;
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as SelectionEntryView;
    if (!NO_RUN.has(entry.state)) return entry.runId;
  }
  return entries[0]?.runId ?? null;
}

function readFolded(): boolean {
  try {
    return window.localStorage.getItem(FOLD_KEY) === "1";
  } catch {
    return false;
  }
}

function writeFolded(folded: boolean): void {
  try {
    window.localStorage.setItem(FOLD_KEY, folded ? "1" : "0");
  } catch {
    // No storage in this browser: the choice lasts while the screen is open.
  }
}

/**
 * The queue, asked again every few seconds while it is being worked on and once more after it ended (that answer
 * carries every final state). The last answer stays on screen while the next one is asked for.
 */
function useSelection(id: string): { selection: SelectionView | null; error: unknown; notFound: boolean; connectionLost: boolean; retry: () => void } {
  const [selection, setSelection] = useState<SelectionView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notFound, setNotFound] = useState(false);
  const [connectionLost, setConnectionLost] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let open = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wasLive = false;
    const abort = new AbortController();
    setError(null);
    setNotFound(false);
    const ask = (): void => {
      api<{ selection: SelectionView }>("GET", `/api/semantic/selections/${encodeURIComponent(id)}`, undefined, abort.signal).then(
        (answer) => {
          if (!open) return;
          setConnectionLost(false);
          setSelection(answer.selection);
          if (answer.selection.live || wasLive) timer = setTimeout(ask, POLL_MS);
          wasLive = answer.selection.live;
        },
        (e: unknown) => {
          if (!open) return;
          if (e instanceof ApiError) {
            if (e.status === 404) setNotFound(true);
            else setError(e);
            return;
          }
          // No answer says nothing about the queue: the last known state stays and the screen asks again.
          setConnectionLost(true);
          timer = setTimeout(ask, POLL_MS);
        },
      );
    };
    ask();
    return () => {
      open = false;
      abort.abort();
      if (timer) clearTimeout(timer);
    };
  }, [id, version]);
  return { selection, error, notFound, connectionLost, retry: () => setVersion((n) => n + 1) };
}

/** The final report of a queue that ended (null while the queue runs, and until the answer comes). */
function useFinalReport(selection: SelectionView | null): { report: FinalReport | null; error: unknown } {
  const [report, setReport] = useState<FinalReport | null>(null);
  const [error, setError] = useState<unknown>(null);
  const id = selection?.selectionId ?? null;
  const ended = selection !== null && !selection.live;
  // What the report depends on: a review of an ended queue changes when a reproduction or a resumed run settles.
  const version = selection ? selection.entries.map((e) => `${e.state}:${e.findings}`).join("|") : "";
  useEffect(() => {
    if (!id || !ended) {
      setReport(null);
      return;
    }
    const abort = new AbortController();
    setError(null);
    loadFinalReport("selection", id, abort.signal).then(
      (answer) => !abort.signal.aborted && setReport(answer),
      (e: unknown) => !abort.signal.aborted && setError(e),
    );
    return () => abort.abort();
  }, [id, ended, version]);
  return { report, error };
}

/** The icon of each state of a review in the queue. */
const STATE_ICONS: Record<SelectionEntryState, IconName> = { waiting: "hourglass", running: "refresh", passed: "check", failed: "alert", incomplete: "hourglass", invalid: "alert", cancelled: "stop", "not-applicable": "info", "not-run": "stop" };
/** States that ask for the person's attention: their name is written beside the icon; the others are the icon alone. */
const ATTENTION: ReadonlySet<SelectionEntryState> = new Set<SelectionEntryState>(["running", "failed", "incomplete", "invalid", "cancelled"]);

function StatePill({ entry }: { entry: SelectionEntryView }) {
  const tone = TONES[entry.state];
  return (
    <Pill {...(tone ? { tone } : {})}>
      {/* A review that runs turns its icon, like the mascot at work below it. */}
      <span className={entry.state === "running" ? "icon-turning" : undefined} data-testid="semsel-state-icon" data-turning={entry.state === "running" ? "true" : "false"}>
        <Icon name={STATE_ICONS[entry.state]} />
      </span>
      {stateText(entry)}
    </Pill>
  );
}

/** The state of a row of the queue: always its icon, its name only when it needs attention (the name stays as a tooltip and for assistive technology). */
function RowState({ entry }: { entry: Pick<SelectionEntryView, "state" | "progress"> }) {
  const text = stateText(entry);
  const shown = ATTENTION.has(entry.state);
  return (
    <span className={entry.state === "running" ? "semsel-state icon-turning" : "semsel-state"} data-tone={TONES[entry.state] ?? "neutral"} data-testid="semsel-row-state" {...(shown ? {} : { title: text })}>
      <Icon name={STATE_ICONS[entry.state]} />
      {shown ? <span>{text}</span> : <span className="sr-only">{text}</span>}
    </span>
  );
}

/** What the final report says in two words, beside its row. */
function ReportPill({ report }: { report: FinalReport }) {
  const verdict = verdictOf(report);
  if (verdict.confirmed > 0) return <Pill tone="red">{t("semsel_report_to_fix", { count: verdict.confirmed })}</Pill>;
  if (verdict.pending > 0) return <Pill tone="gold">{t("semsel_report_to_validate", { count: verdict.pending })}</Pill>;
  if (verdict.open > 0) return <Pill tone="gold">{t("semsel_report_open", { count: verdict.open })}</Pill>;
  return <Pill tone="green">{t("semsel_report_clean")}</Pill>;
}

/** The overall line and bar: ended entries plus the share of the one running, of all entries. */
function Overall({ selection, withNow }: { selection: SelectionView; withNow: boolean }) {
  const running = selection.entries.find((e) => e.runId === selection.current);
  const fraction = selection.total > 0 ? Math.min(1, (selection.done + (running ? shareOf(running) : 0)) / selection.total) : 0;
  const percent = Math.round(fraction * 100);
  const text = t("semsel_overall", { done: selection.done, total: selection.total });
  return (
    <div className="semsel-overall">
      <p>
        <strong data-testid="semsel-overall">{text}</strong>
        {withNow && running ? (
          <span data-testid="semsel-now">
            {" · "}
            {t("semsel_now")} <b>{methodName(running.method)}</b>
          </span>
        ) : null}
        {withNow && !selection.live ? <span> · {t("semsel_all_ended")}</span> : null}
      </p>
      <progress role="progressbar" max={100} value={percent} aria-label={t("semsel_overall_label")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={text} />
    </div>
  );
}

/** Says whether the screen follows the running review, with the way back when the person is looking at another one. */
function FollowLine({ selection, following, onFollow }: { selection: SelectionView; following: boolean; onFollow: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  if (!selection.live) {
    const text = selection.stopped === null ? t("semsel_ended") : tOr(`semsel_stopped_${selection.stopped.replace(/[^a-z0-9]+/gi, "_")}`, t("semsel_stopped"));
    return (
      <div className="semsel-follow" data-follow="ended" data-testid="semsel-follow">
        <span role="status">{text}</span>
      </div>
    );
  }
  return (
    <div ref={box} className="semsel-follow" data-follow={following ? "on" : "off"} data-testid="semsel-follow" tabIndex={-1}>
      {following ? <span className="semsel-dot" aria-hidden="true" /> : null}
      <span role="status">{following ? t("semsel_following") : t("semsel_viewing_other")}</span>
      {following ? null : (
        <button
          type="button"
          className="btn"
          onClick={() => {
            onFollow();
            // The button leaves with the click: the focus stays on this line instead of being lost.
            box.current?.focus();
          }}
        >
          {t("semsel_back_to_running")}
        </button>
      )}
    </div>
  );
}

/** One review as its own screen shows it; an entry without a run says why there is nothing to show. */
function EntryBody({ entry, notRun }: { entry: SelectionEntryView; notRun: string[] }) {
  if (entry.state === "waiting" || entry.state === "not-run" || entry.state === "not-applicable") {
    // What a method lacks to apply is worded by its code; the recorded text only when the code has no wording.
    const text = entry.state === "waiting" ? t("semsel_entry_waiting") : entry.state === "not-run" ? t("semsel_entry_not_run") : [t("semsel_entry_not_applicable"), notApplicableText(entry.reasonCode, entry.reason)].filter(Boolean).join(" ");
    return (
      <div className="stack" style={{ gap: 8 }}>
        <p className="muted" data-testid="semsel-no-run">
          {text}
        </p>
        {/* A method the queue never reached has a way on: a new review with the methods that did not run. */}
        {entry.state === "not-run" && notRun.length > 0 ? (
          <div>
            <button type="button" className="btn" data-testid="semsel-run-rest" onClick={() => newReviewWith(notRun)}>
              <Icon name="spark" />
              {t("semres_run_rest", { count: notRun.length })}
            </button>
          </div>
        ) : null}
      </div>
    );
  }
  return <SemanticRunBody key={entry.runId} id={entry.runId} embedded />;
}

export default function SemanticSelectionScreen({ params }: { params: Record<string, string> }) {
  const id = params.id as string;
  const { selection, error, notFound, connectionLost, retry } = useSelection(id);
  // The review the person chose to look at (null: the screen follows the one running). `?run=` chooses one from the address.
  const [pinned, setPinned] = useState<string | null>(() => currentQuery().get("run"));
  // The last review seen running: it stays on screen between two runs and after the queue ended.
  const [lastCurrent, setLastCurrent] = useState<string | null>(null);
  const [folded, setFolded] = useState(readFolded);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelAsked, setCancelAsked] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<unknown>(null);
  const foldButton = useRef<HTMLButtonElement>(null);
  const unfoldButton = useRef<HTMLButtonElement>(null);
  const reportRow = useRef<HTMLButtonElement>(null);
  const focusAfterFold = useRef(false);

  // Folding replaces the button that was clicked by its counterpart: the focus goes with it.
  useEffect(() => {
    if (!focusAfterFold.current) return;
    focusAfterFold.current = false;
    (folded ? unfoldButton : foldButton).current?.focus();
  }, [folded]);

  if (selection?.current && selection.current !== lastCurrent) setLastCurrent(selection.current);
  // Choosing the review that is running is following it; a choice that is not in this queue is no choice.
  if (selection && pinned !== null && pinned !== REPORT && (pinned === selection.current || !selection.entries.some((e) => e.runId === pinned))) setPinned(null);
  // The report is of a queue that ended; a queue that runs follows its reviews.
  if (selection?.live && pinned === REPORT) setPinned(null);
  const final = useFinalReport(selection);

  const fold = (next: boolean): void => {
    focusAfterFold.current = true;
    writeFolded(next);
    setFolded(next);
  };

  async function cancelQueue(): Promise<void> {
    const current = selection?.current;
    if (!current) return;
    setCancelBusy(true);
    setCancelError(null);
    try {
      // A cancelled run ends the whole queue.
      await api("POST", `/api/semantic/runs/${encodeURIComponent(current)}/cancel`);
      setCancelAsked(current);
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "RUN_NOT_ACTIVE")) setCancelError(e);
    } finally {
      setCancelBusy(false);
    }
  }

  const entries = selection?.entries ?? [];
  // A queue that ended opens on its final report; one review is shown when the person picks it.
  const showReport = selection !== null && !selection.live && (pinned === null || pinned === REPORT);
  const selectedId = selection ? (pinned !== null && pinned !== REPORT ? pinned : (selection.current ?? lastCurrent ?? defaultEntry(selection))) : null;
  const selectedIndex = Math.max(0, entries.findIndex((e) => e.runId === selectedId));
  const selected = entries[selectedIndex];
  const following = pinned === null;
  const cancelRequested = cancelAsked !== null && cancelAsked === selection?.current;
  const follow = selection ? <FollowLine selection={selection} following={following} onFollow={() => setPinned(null)} /> : null;
  const ended = selection !== null && !selection.live;

  return (
    <div className="stack semsel">
      <PageHeader
        icon={ended ? "doc" : "refresh"}
        title={ended ? t("semsel_title_report") : t("semsel_title_running")}
        purpose={
          // Who reviews and how, once the report says it; how many methods and the queue's ID until then.
          <span data-testid="semsel-meta">
            {final.report ? (
              reportMeta(final.report)
            ) : (
              <>
                {selection ? `${t("semsel_queued", { total: selection.total })} · ` : null}
                <code style={{ overflowWrap: "anywhere" }}>{selection?.selectionId ?? id}</code>
              </>
            )}
          </span>
        }
        actions={
          <>
            {selection?.live ? (
              <button type="button" className="btn danger" onClick={cancelQueue} disabled={cancelBusy || cancelRequested || selection.current === null} data-testid="semsel-cancel">
                <Icon name="stop" />
                {t("semsel_cancel")}
              </button>
            ) : null}
            <IconButton icon="history" label={t("semsel_history")} href="#/semantic" />
          </>
        }
      >
        {selection?.live ? <p className="muted small">{cancelRequested ? t("semsel_cancelling") : t("semsel_cancel_hint")}</p> : null}
      </PageHeader>
      {/* The queue is the run of this review and, once it ended, its report: both steps lead here, never to a new setup. */}
      <FlowSteps steps={semanticSteps({ runHref: `#/semantic/selections/${encodeURIComponent(id)}`, reportHref: ended ? `#/semantic/selections/${encodeURIComponent(id)}` : null })} current={ended ? "report" : "run"} label={t("flow_semantic_label")} />
      {notFound ? (
        <p>
          {t("semsel_not_found")} <a href="#/semantic">{t("semsel_history")}</a>
        </p>
      ) : null}
      {error ? <ErrorNotice error={error} onRetry={retry} /> : null}
      {cancelError ? <ErrorNotice error={cancelError} /> : null}
      {!selection && !notFound && !error ? <Loading /> : null}
      {/* A review with a run says itself that the server does not answer; the queue says it when no run is on screen. */}
      {connectionLost && (!selected || NO_RUN.has(selected.state)) ? (
        <div className="notice warn" role="status">
          <Icon name="refresh" />
          <p>{t("semsel_connection_lost")}</p>
        </div>
      ) : null}
      {selection && selected && !notFound ? (
        <>
          {folded ? (
            <section className="card semsel-compact" aria-label={t("semsel_queue_title")} data-testid="semsel-compact">
              <div className="semsel-compact-main">
                <Overall selection={selection} withNow />
                {follow}
              </div>
              {!selection.live && !showReport ? (
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setPinned(REPORT);
                    // This button leaves with the click: the focus goes to the one beside it instead of being lost.
                    unfoldButton.current?.focus();
                  }}
                  data-testid="semsel-to-report"
                >
                  {t("semsel_report_row")}
                </button>
              ) : null}
              <button ref={unfoldButton} type="button" className="btn semsel-unfold" onClick={() => fold(false)} aria-expanded={false} data-testid="semsel-unfold">
                <Icon name="chevron" />
                {t("semsel_unfold")}
              </button>
            </section>
          ) : null}
          <div className="semsel-layout" data-folded={folded}>
            {folded ? null : (
              <section className="card semsel-queue" aria-labelledby="semsel-queue-title" data-testid="semsel-queue">
                <div className="semsel-queue-head">
                  <h2 id="semsel-queue-title" className="eyebrow">
                    {t("semsel_queue_title")}
                  </h2>
                  <button ref={foldButton} type="button" className="icon-btn" onClick={() => fold(true)} aria-label={t("semsel_fold")} title={t("semsel_fold")} aria-expanded={true} data-testid="semsel-fold">
                    <Icon name="chevron" />
                  </button>
                </div>
                <Overall selection={selection} withNow={false} />
                {follow}
                {selection.live ? null : (
                  <button ref={reportRow} type="button" className="semsel-row semsel-report-row" aria-current={showReport ? "true" : undefined} onClick={() => setPinned(REPORT)} data-testid="semsel-report-row">
                    <span className="semsel-row-top">
                      <span className="semsel-row-name">
                        <Icon name="doc" /> {t("semsel_report_row")}
                      </span>
                      {final.report ? <ReportPill report={final.report} /> : null}
                    </span>
                  </button>
                )}
                {selection.series ? (
                  // A series: one row per slice, its state over its cells, and its cells (one per method) inside.
                  <ol className="semsel-rows" aria-label={t("semsel_slices_label")} data-testid="semsel-slices">
                    {(selection.rows ?? []).map((row, rowIndex) => (
                      <li key={row.slice?.index ?? `row-${rowIndex}`} className="stack" style={{ gap: 2 }} data-testid="semsel-slice" data-state={row.state} data-kind={row.slice?.kind ?? "step"}>
                        <span className="semsel-row-top" style={{ padding: "6px 10px 0" }}>
                          <span className="semsel-row-name">
                            <span className="semsel-row-n">{rowIndex + 1}</span> {sliceTitle(row.slice)}
                          </span>
                          <RowState entry={{ state: row.state, progress: null }} />
                        </span>
                        <ol className="semsel-rows" aria-label={sliceTitle(row.slice)} style={{ paddingLeft: 12 }}>
                          {row.cells.map((entry) => (
                            <li key={entry.runId}>
                              <button
                                type="button"
                                className="semsel-row"
                                aria-current={!showReport && entry.runId === selected.runId ? "true" : undefined}
                                onClick={() => setPinned(entry.runId === selection.current ? null : entry.runId)}
                                data-testid="semsel-row"
                                data-run={entry.runId}
                                data-state={entry.state}
                              >
                                <span className="semsel-row-top">
                                  <span className="semsel-row-name">{methodName(entry.method)}</span>
                                  <RowState entry={entry} />
                                </span>
                                <progress className="semsel-mini" max={1} value={shareOf(entry)} aria-hidden="true" />
                              </button>
                            </li>
                          ))}
                        </ol>
                      </li>
                    ))}
                  </ol>
                ) : (
                <ol className="semsel-rows" aria-label={t("semsel_rows_label")}>
                  {entries.map((entry, index) => (
                    <li key={entry.runId}>
                      <button
                        type="button"
                        className="semsel-row"
                        aria-current={!showReport && entry.runId === selected.runId ? "true" : undefined}
                        // Picking the review that is running goes back to following it.
                        onClick={() => setPinned(entry.runId === selection.current ? null : entry.runId)}
                        data-testid="semsel-row"
                        data-run={entry.runId}
                        data-state={entry.state}
                      >
                        <span className="semsel-row-top">
                          <span className="semsel-row-name">
                            <span className="semsel-row-n">{index + 1}</span> {methodName(entry.method)}
                          </span>
                          <RowState entry={entry} />
                        </span>
                        <progress className="semsel-mini" max={1} value={shareOf(entry)} aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ol>
                )}
              </section>
            )}
            {showReport ? (
              <section className="card stack semsel-panel" aria-labelledby="semsel-panel-title" data-testid="semsel-panel" data-run="report" data-state="report">
                <div className="semsel-panel-head">
                  <h2 id="semsel-panel-title">{t("semsel_report_title")}</h2>
                </div>
                {final.error ? <ErrorNotice error={final.error} /> : null}
                {final.report ? <FinalReportView report={final.report} onOpenRun={setPinned} /> : final.error ? null : <Loading />}
              </section>
            ) : (
              <section className="card stack semsel-panel" aria-labelledby="semsel-panel-title" data-testid="semsel-panel" data-run={selected.runId} data-state={selected.state}>
                <div className="semsel-panel-head">
                  <h2 id="semsel-panel-title">
                    {selectedIndex + 1}. {methodName(selected.method)}
                    {selected.slice ? ` · ${sliceTitle(selected.slice)}` : null}
                  </h2>
                  <StatePill entry={selected} />
                  {ended ? (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        setPinned(REPORT);
                        // This button leaves with the click: the focus goes to the way back to the report that stays.
                        (folded ? unfoldButton : reportRow).current?.focus();
                      }}
                      data-testid="semsel-back-to-report"
                    >
                      <Icon name="back" />
                      {t("semsel_back_to_report")}
                    </button>
                  ) : null}
                </div>
                <EntryBody entry={selected} notRun={entries.filter((e) => e.state === "not-run").map((e) => e.method)} />
              </section>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
