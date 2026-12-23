import { useEffect, useState } from "react";
import { ApiError, api } from "../../api";
import { ErrorNotice, Loading } from "../../components/common";
import { semanticSteps } from "../../components/flows";
import { Heartbeat } from "../../components/Heartbeat";
import { Icon } from "../../components/icons";
import { FlowSteps, IconButton, PageHeader } from "../../components/page";
import "../../components/run-summary.css";
import { t, tOr } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { openPhase, phaseFacts, useEvidence } from "../semantic-results/EvidenceSections";
import { SemanticResultsView, type SemanticReport } from "../semantic-results/ResultsView";
import { ReviewVerdict } from "../semantic-results/Verdict";
import { SemanticMascotStrip, stageLabel, type SemanticMascotSnapshot } from "./SemanticMascotStrip";
import { ValidationBlock } from "./ValidationBlock";

export const screen: ScreenMeta = { id: "semantic-run", path: "/semantic/runs/:id", area: "semantic", order: 53 };

interface RunEvent {
  sequence: number;
  type: string;
  at: string;
  data: Record<string, unknown>;
}

interface RunState {
  runId: string;
  lifecycle: "running" | "settled" | "interrupted";
  decision?: string | null;
  cancelRequested?: boolean;
  startedAt?: string | null;
}

/** How long the screen waits before asking a server it lost contact with again. */
const RETRY_MS = 3000;

function eventText(e: RunEvent): string {
  const d = e.data;
  // The agent process of one phase: when it started with which limit, and how it ended after how long.
  if (e.type === "process-started" || e.type === "process-finished") {
    const context = String(d.context ?? "");
    const phase = context === "version" ? t("semrun_process_version") : stageLabel(context.split(":")[0] ?? context);
    const seconds = (ms: unknown) => Math.round(Number(ms) / 1000);
    if (e.type === "process-started") {
      return [t("semrun_event_process-started"), phase, typeof d.limitSeconds === "number" ? t("semrun_process_limit", { seconds: d.limitSeconds }) : ""].filter(Boolean).join(" · ");
    }
    const how = d.timedOut === true ? t("semrun_process_timed_out") : d.cancelled === true ? t("semrun_process_cancelled") : d.exitCode === 0 ? t("semrun_process_ok") : t("semrun_process_failed", { code: String(d.exitCode ?? "-") });
    return [t("semrun_event_process-finished"), phase, typeof d.durationMs === "number" ? t("semrun_process_took", { seconds: seconds(d.durationMs) }) : "", how, typeof d.log === "string" && d.exitCode !== 0 ? d.log : ""].filter(Boolean).join(" · ");
  }
  const rawStage = String(d.stageId ?? d.stage ?? d.step ?? "");
  const stage = rawStage ? stageLabel(rawStage) : "";
  const state = typeof d.state === "string" ? tOr(`semrun_mascot_state_${d.state}`, d.state) : "";
  const base = tOr(`semrun_event_${e.type}`, e.type);
  // A stage of a resumed run that stands from the earlier run: it was not run again here.
  const reused = d.reused === true ? t("semrun_stage_reused", { runId: String(d.from ?? "") }) : "";
  return [base, stage, state, reused].filter(Boolean).join(" · ");
}

/**
 * An active (or finished) Semantic run on its own screen. A run that belongs to a queue (several methods asked for at
 * once) is shown inside its queue instead: the address is replaced by the queue's, with this run selected.
 */
export default function SemanticRunScreen({ params }: { params: Record<string, string> }) {
  const id = params.id as string;
  useEffect(() => {
    const abort = new AbortController();
    // The run itself says which queue it belongs to (null for a run started on its own).
    api<{ run: { selection?: string | null } }>("GET", `/api/semantic/runs/${encodeURIComponent(id)}`, undefined, abort.signal).then(
      (answer) => {
        const queue = answer.run.selection;
        if (!abort.signal.aborted && typeof queue === "string") window.location.replace(`#/semantic/selections/${encodeURIComponent(queue)}?run=${encodeURIComponent(id)}`);
      },
      // A failure says nothing about a queue: the run stays on its own screen, which reports it.
      () => undefined,
    );
    return () => abort.abort();
  }, [id]);
  return <SemanticRunBody id={id} />;
}

/**
 * The body of a Semantic run: its phases through the AI mascots, its events, cancel, and its results at the end.
 * `embedded`: inside the queue screen, which already names the review and cancels the whole queue, so the page title,
 * the back link and the run's own cancel are left out; everything else is the same.
 */
export function SemanticRunBody({ id, embedded = false }: { id: string; embedded?: boolean }) {
  const [run, setRun] = useState<RunState | null>(null);
  const [mascots, setMascots] = useState<SemanticMascotSnapshot | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [report, setReport] = useState<SemanticReport | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notFound, setNotFound] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<unknown>(null);
  const [connectionLost, setConnectionLost] = useState(false);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let stopped = false;
    const abort = new AbortController();
    setRun(null);
    setMascots(null);
    setEvents([]);
    setReport(null);
    setError(null);
    setNotFound(false);
    setCancelling(false);
    setCancelError(null);
    let cursor = 0;
    async function follow() {
      try {
        for (;;) {
          let page: { events: RunEvent[]; cursor: number; live: boolean; done: boolean };
          let state: { run: RunState };
          let snapshot: { lifecycle: RunState["lifecycle"]; mascots: SemanticMascotSnapshot } | null = null;
          try {
            // A short wait, so the mascots refresh every few seconds even when no event comes.
            page = await api("GET", `/api/semantic/runs/${encodeURIComponent(id)}/events?cursor=${cursor}&wait=4000`, undefined, abort.signal);
            state = await api("GET", `/api/semantic/runs/${encodeURIComponent(id)}`, undefined, abort.signal);
            snapshot = await api<{ lifecycle: RunState["lifecycle"]; mascots: SemanticMascotSnapshot }>("GET", `/api/semantic/runs/${encodeURIComponent(id)}/mascots`, undefined, abort.signal).catch((e: unknown) => {
              // The child has not written its folder yet: no mascots until it has.
              if (e instanceof ApiError && e.status === 404) return null;
              throw e;
            });
          } catch (e) {
            if (stopped) return;
            if (!(e instanceof ApiError)) {
              setConnectionLost(true);
              await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
              if (stopped) return;
              continue;
            }
            throw e;
          }
          if (stopped) return;
          setConnectionLost(false);
          cursor = page.cursor;
          // The mascots route says "running" too in the moment between the run's plan and its first checkpoint.
          const lifecycle = snapshot?.lifecycle ?? state.run.lifecycle;
          setRun({ ...state.run, lifecycle });
          if (snapshot) setMascots(snapshot.mascots);
          if (page.events.length > 0) {
            setEvents((old) => {
              const seen = new Set(old.map((e) => e.sequence));
              const fresh = page.events.filter((e) => !seen.has(e.sequence));
              return fresh.length === 0 ? old : [...old, ...fresh].sort((a, b) => a.sequence - b.sequence);
            });
          }
          if (lifecycle === "running" && !page.live) await new Promise((resolve) => setTimeout(resolve, 1000));
          if (lifecycle !== "running") {
            // The run settled after this page was read: take the events written since, until the server says done.
            for (let more = !page.done; more && !stopped; ) {
              const rest: { events: RunEvent[]; cursor: number; done: boolean } = await api("GET", `/api/semantic/runs/${encodeURIComponent(id)}/events?cursor=${cursor}`, undefined, abort.signal);
              cursor = rest.cursor;
              if (rest.events.length > 0) {
                setEvents((old) => {
                  const seen = new Set(old.map((e) => e.sequence));
                  const fresh = rest.events.filter((e) => !seen.has(e.sequence));
                  return [...old, ...fresh].sort((a, b) => a.sequence - b.sequence);
                });
              }
              more = !rest.done;
            }
            const full = await api<{ report: SemanticReport; mascots: SemanticMascotSnapshot }>("GET", `/api/semantic/runs/${encodeURIComponent(id)}/report`, undefined, abort.signal);
            if (stopped) return;
            setReport(full.report);
            setMascots(full.mascots);
            return;
          }
        }
      } catch (e) {
        if (stopped) return;
        if (e instanceof ApiError && e.status === 404) setNotFound(true);
        else setError(e);
      }
    }
    void follow();
    return () => {
      stopped = true;
      abort.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, version]);

  // Stopping has its own error, beside the button that failed and is offered again; the review goes on being followed.
  async function cancel() {
    setCancelling(true);
    setCancelError(null);
    try {
      await api("POST", `/api/semantic/runs/${encodeURIComponent(id)}/cancel`);
    } catch (e) {
      setCancelling(false);
      if (!(e instanceof ApiError && e.code === "RUN_NOT_ACTIVE")) setCancelError(e);
    }
  }

  const running = run?.lifecycle === "running";
  const uiState = running ? "running" : run?.lifecycle === "interrupted" ? "interrupted" : report?.decision === "cancelled" ? "cancelled" : "finished";
  const started = new Set(events
    .filter((e) => e.type === "stage" && e.data.state === "running")
    .map((e) => e.data.stageId));
  const stages = (mascots?.mascots.flatMap((m) => m.stages) ?? [])
    .filter((s) => s.state !== "skipped" && (s.state === "working" || started.has(s.id)));
  const closed = stages.filter((s) => s.state !== "waiting" && s.state !== "working").length;
  const current = stages.find((s) => s.state === "working");

  // Until the run answers it is taken as running: that is what a run's own address is opened for.
  const ended = run !== null && !running;
  // The evidence of the review once it settled, as on its result screen: the phase cards count it and open it.
  const evidence = useEvidence("run", report ? id : null, report ? `${report.lifecycle}:${report.decision ?? ""}` : "");
  return (
    <div className="stack">
      {embedded ? null : (
        <>
          <PageHeader
            icon={ended ? "doc" : "refresh"}
            title={ended ? t("semrun_title_done") : t("semrun_title")}
            purpose={<code style={{ overflowWrap: "anywhere" }}>{id}</code>}
            actions={<IconButton icon="history" label={t("semrun_back")} href="#/semantic" />}
          />
          {/* This review's own steps: the preparation is not a link (the setup prepares the next review), the run is this
              screen and the report opens once the run ended. */}
          <FlowSteps steps={semanticSteps({ runHref: `#/semantic/runs/${encodeURIComponent(id)}`, reportHref: ended ? `#/semantic/results/${encodeURIComponent(id)}` : null })} current={ended ? "report" : "run"} label={t("flow_semantic_label")} />
        </>
      )}
      {notFound ? <p>{t("semrun_not_found")}</p> : null}
      {error ? <ErrorNotice error={error} onRetry={() => setVersion((n) => n + 1)} /> : null}
      {!run && !notFound && !error ? <Loading /> : null}
      {run ? (
        <section className="run-summary" data-running={running} aria-label={t("semrun_summary")}>
          <div className="run-summary-header">
            {/* The same state line as the Quality run screen: a spinner while it runs, an icon once it ended. */}
            <div className="run-summary-state" role="status">
              <span className={running ? "run-summary-spinner" : "run-summary-icon"} data-state={uiState} aria-hidden="true">
                {running ? null : <Icon name={uiState === "finished" ? "check" : uiState === "cancelled" ? "stop" : "alert"} />}
              </span>
              <strong data-testid="semantic-run-state" data-state={uiState}>
                {t(`semrun_state_${uiState}`)}
              </strong>
            </div>
            {running && !embedded ? (
              <button type="button" className="btn" onClick={cancel} disabled={cancelling || run.cancelRequested === true}>
                <Icon name="stop" />
                {t("semrun_cancel")}
              </button>
            ) : null}
          </div>
          {running || uiState === "interrupted" ? <Heartbeat state={connectionLost ? "unknown" : running ? "alive" : "dead"} detail={connectionLost ? t("pulse_connection_lost") : running ? t("semrun_alive") : t("semrun_interrupted_detail")} /> : null}
          {mascots?.skipped ? (
            <span className="small muted" data-testid="semantic-run-progress">{t("semrun_phases_skipped")}</span>
          ) : stages.length > 0 ? (
            <div className="run-summary-progress">
              <span className="small muted" data-testid="semantic-run-progress">
                {current ? t("semrun_current", { stage: stageLabel(current.id) }) : t("semrun_phases_done", { done: closed, total: stages.length })}
              </span>
              <progress max={stages.length} value={closed} aria-label={t("semrun_progress_label")} aria-valuetext={t("semrun_phases_done", { done: closed, total: stages.length })} />
            </div>
          ) : running ? (
            <span className="small muted">{t("semrun_preparing")}</span>
          ) : null}
          {/* Embedded, the queue holds the cancel and its hint: only a cancel already asked for is said here. */}
          {running && (!embedded || run.cancelRequested) ? <p className="muted small">{cancelling || run.cancelRequested ? t("semrun_cancelling") : t("semrun_cancel_hint")}</p> : null}
          {cancelError ? <ErrorNotice error={cancelError} /> : null}
        </section>
      ) : null}
      {connectionLost ? (
        <div className="notice warn" role="status">
          <Icon name="refresh" />
          <p>{t("semrun_connection_lost")}</p>
        </div>
      ) : null}
      {/* Settled: the verdict (never with a mascot beside it), then the six phases as cards; running: the animated strip. */}
      {report ? <ReviewVerdict report={report} /> : null}
      <SemanticMascotStrip snapshot={mascots} variant="cards" {...(report ? { facts: phaseFacts(evidence), onOpen: (mascot: string) => openPhase(mascot, evidence) } : {})} />
      <ValidationBlock events={events} />
      {run ? (
        <section aria-labelledby="semrun-events" className="stack">
          <h2 id="semrun-events">{t("semrun_events")}</h2>
          {events.length === 0 ? (
            <p>{t("semrun_events_empty")}</p>
          ) : (
            <div className="log" role="log" aria-live="off" aria-label={t("semrun_events")} tabIndex={0}>
              <ol style={{ listStyle: "none", margin: 0, padding: 0 }}>
                {events.map((e) => (
                  <li key={e.sequence} data-seq={e.sequence} data-type={e.type}>
                    {eventText(e)}
                  </li>
                ))}
              </ol>
            </div>
          )}
        </section>
      ) : null}
      {report ? (
        <>
          <p>
            <a href={`#/semantic/results/${encodeURIComponent(id)}`}>{t("semrun_open_results")}</a>
          </p>
          <SemanticResultsView report={report} evidence={evidence} />
        </>
      ) : null}
    </div>
  );
}
