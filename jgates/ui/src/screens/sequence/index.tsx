import { useEffect, useRef, useState } from "react";
import { formatTime } from "../../components/format";
import { ApiError, api } from "../../api";
import { ErrorNotice, Loading, Pill, errorText } from "../../components/common";
import { Icon } from "../../components/icons";
import { PageHeader } from "../../components/page";
import { t, tOr } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { SemanticMascotStrip, type SemanticMascotSnapshot } from "../semantic-run/SemanticMascotStrip";
import { approvedWithWaiversText, isApprovedWithWaivers, type Approval } from "../validations-result/ResultView";
import { gateState, type GateView, type SequenceDto } from "./model";

export const screen: ScreenMeta = { id: "sequence", path: "/sequence/:id", area: "validations", order: 43 };

const RETRY_MS = 3000;
const TONE: Record<string, "green" | "gold" | "red" | "blue" | undefined> = { passed: "green", failed: "red", invalid: "red", incomplete: "gold", cancelled: "gold", running: "blue", waiting: "blue", "not-started": undefined };

function reasonText(reason: { code: string; message: string }, sequenceId: string, qualityRunId: string | null, semanticRunId: string | null): string {
  const key = `seq_reason_${reason.code}`;
  const template = tOr(key, "");
  if (!template) return reason.message;
  const runId = reason.code === "SEMANTIC_CANCELLED" ? semanticRunId : qualityRunId;
  if (runId === null && template.includes("{runId}")) return reason.message;
  return t(key, { runId: runId ?? "", id: sequenceId });
}

function GateCard({ gate, view, children }: { gate: "quality" | "semantic"; view: GateView; children?: React.ReactNode }) {
  const href = view.runId ? (gate === "quality" ? `#/validations/result/${view.runId}` : `#/semantic/results/${view.runId}`) : null;
  const followHref = view.runId ? (gate === "quality" ? `#/runs/${view.runId}` : `#/semantic/runs/${view.runId}`) : null;
  // The Quality step of an approval with waivers is never worded as a plain approval.
  const withWaivers = gate === "quality" && view.state === "passed" && isApprovedWithWaivers(view.approval);
  return (
    <section className="card flat stack" aria-labelledby={`seq-${gate}`} data-testid={`sequence-${gate}`} data-gate={gate} data-state={view.state} data-approval={withWaivers ? "with-waivers" : ""} data-run={view.runId ?? ""}>
      <div className="between wrap">
        <h2 id={`seq-${gate}`}>{t(`seq_gate_${gate}`)}</h2>
        <Pill tone={withWaivers ? "blue" : TONE[view.state]}>
          {withWaivers ? <Icon name="info" /> : null}
          <span data-testid={`sequence-${gate}-state`}>{withWaivers ? approvedWithWaiversText(view.approval as Approval) : t(gate === "semantic" && view.state === "failed" ? "seq_state_failed_semantic" : `seq_state_${view.state.replace(/-/g, "_")}`)}</span>
        </Pill>
      </div>
      <p className="muted small">{t(`seq_gate_${gate}_lead`)}</p>
      {view.runId ? (
        <dl className="kv">
          <dt>{t("seq_run")}</dt>
          <dd>
            <code>{view.runId}</code>
          </dd>
          {view.complete !== null ? (
            <>
              <dt>{t("seq_complete")}</dt>
              <dd>{view.complete ? t("seq_yes") : t("seq_no")}</dd>
            </>
          ) : null}
          {view.reduced ? (
            <>
              <dt>{t("seq_reduced")}</dt>
              <dd>{t("seq_yes")}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
      {view.runId ? (
        <div className="row wrap">
          {view.state === "running" && followHref ? (
            <a className="btn" href={followHref}>
              <Icon name="play" />
              {t("seq_follow")}
            </a>
          ) : href ? (
            <a className="btn" href={href}>
              <Icon name="check" />
              {t("seq_open_result")}
            </a>
          ) : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** The overview of one sequence: its Quality run and its Semantic run side by side, never merged. */
export default function SequenceScreen({ params }: { params: Record<string, string> }) {
  const id = params.id as string;
  const [sequence, setSequence] = useState<SequenceDto | null>(null);
  const [semanticMascots, setSemanticMascots] = useState<SemanticMascotSnapshot | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notFound, setNotFound] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [version, setVersion] = useState(0);
  const followedId = useRef<string | null>(null);

  useEffect(() => {
    let stopped = false;
    const abort = new AbortController();
    // A retry (or the refresh after an action) keeps the record on screen; only another sequence starts from nothing.
    if (followedId.current !== id) {
      setSequence(null);
      setSemanticMascots(null);
      followedId.current = id;
    }
    setError(null);
    setNotFound(false);
    let missing = 0;
    async function follow() {
      for (;;) {
        try {
          const r = await api<{ sequence: SequenceDto }>("GET", `/api/sequences/${encodeURIComponent(id)}`, undefined, abort.signal);
          if (stopped) return;
          setSequence(r.sequence);
          setError(null);
          const m = await api<{ semantic: { mascots: SemanticMascotSnapshot } | null }>("GET", `/api/sequences/${encodeURIComponent(id)}/mascots`, undefined, abort.signal).catch(() => null);
          if (stopped) return;
          setSemanticMascots(m?.semantic?.mascots ?? null);
          // A sequence waiting for the user's advance keeps being followed: the advance starts Semantic from another request.
          if (r.sequence.lifecycle !== "running" && r.sequence.lifecycle !== "waiting") return;
        } catch (e) {
          if (stopped) return;
          // A sequence that was just created may not be on disk yet: only a repeated 404 means it does not exist.
          if (e instanceof ApiError && e.status === 404 && ++missing > 5) {
            setNotFound(true);
            return;
          }
          if (e instanceof ApiError && e.status !== 404) {
            // The last record stays visible with a notice and a retry (G-010); polling restarts only when asked.
            setError(e);
            return;
          }
          // No answer at all: say so while trying again, instead of showing an old state as if it were current.
          if (!(e instanceof ApiError)) setError(e);
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
        if (stopped) return;
      }
    }
    void follow();
    return () => {
      stopped = true;
      abort.abort();
    };
  }, [id, version]);

  async function act(path: "advance" | "cancel") {
    setBusy(true);
    setActionError(null);
    try {
      await api("POST", `/api/sequences/${encodeURIComponent(id)}/${path}`);
      setVersion((n) => n + 1);
    } catch (e) {
      setActionError(e);
    } finally {
      setBusy(false);
    }
  }

  if (notFound) {
    return (
      <div className="stack">
        <PageHeader icon="arrow" title={t("seq_title")} />
        <div className="notice error" role="alert">
          <Icon name="alert" />
          <span>{t("seq_not_found")}</span>
        </div>
      </div>
    );
  }
  // A sequence whose process has not written its record yet (the server answers `record: null`) is still starting.
  if (!sequence || !sequence.record) return error ? <ErrorNotice error={error} onRetry={() => setVersion((n) => n + 1)} /> : <Loading />;

  const quality = gateState(sequence, "quality");
  const semantic = gateState(sequence, "semantic");
  const record = sequence.record;
  const assessment = sequence.details?.assessment ?? null;
  const coverage = sequence.details?.coverage ?? null;
  const localReason = (reason: { code: string; message: string }) => reasonText(reason, sequence.sequenceId, quality.runId, semantic.runId);
  const timeline = sequence.details?.timeline ?? [];
  const awaiting = record.status === "awaiting-advancement";
  const running = sequence.lifecycle === "running";
  // A sequence nobody drives any more (waiting for the advance, or whose process died) is still open: the core settles
  // it as cancelled on request, so it gets Cancel too (C-011).
  const cancelling = running && sequence.cancelRequested === true;
  const cancellable = running || sequence.lifecycle === "waiting" || sequence.lifecycle === "interrupted";

  return (
    <div className="stack" data-testid="sequence-overview" data-sequence={sequence.sequenceId} data-status={record.status} data-lifecycle={sequence.lifecycle}>
      <PageHeader
        icon="arrow"
        title={t("seq_title")}
        purpose={t("seq_lead")}
        actions={
          <>
            {cancellable ? (
              <button type="button" className="btn" disabled={busy || cancelling} onClick={() => act("cancel")} data-testid="sequence-cancel">
                <Icon name="stop" />
                {t("seq_cancel")}
              </button>
            ) : null}
            <a className="btn" href="#/validations/choose">
              <Icon name="play" />
              {t("seq_new")}
            </a>
          </>
        }
      >
        <p className="small">
          <code>{sequence.sequenceId}</code> · {tOr(`seq_status_${record.status.replace(/-/g, "_")}`, record.status)}
        </p>
      </PageHeader>
      {error ? (
        <div className="notice warn" role="status" data-testid="sequence-update-failed">
          <Icon name="alert" />
          <div className="grow stack" style={{ gap: 4 }}>
            <p>{t("seq_update_failed")}</p>
            <p className="small">{errorText(error).message}</p>
            <div>
              <button type="button" className="btn" onClick={() => setVersion((n) => n + 1)} data-testid="sequence-retry">
                <Icon name="refresh" />
                {t("retry")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {actionError ? <ErrorNotice error={actionError} /> : null}
      {sequence.lifecycle === "interrupted" ? (
        <div className="notice warn" role="status">
          <Icon name="alert" />
          <span>
            {t("seq_interrupted")} {t("seq_cancel_interrupted_hint")}
          </span>
        </div>
      ) : null}
      {cancelling ? (
        <p className="spinner-text" role="status" data-testid="sequence-cancelling">
          {t("seq_cancelling")}
        </p>
      ) : null}
      {sequence.lifecycle === "waiting" ? <p className="muted small" data-testid="sequence-cancel-hint">{t("seq_cancel_waiting_hint")}</p> : null}

      <div className="grid" style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))" }}>
        <GateCard gate="quality" view={quality} />
        <GateCard gate="semantic" view={semantic}>
          {semantic.state === "not-started" ? (
            <div className="stack" style={{ gap: 8 }} data-testid="semantic-not-started">
              <p>{record.reason ? localReason(record.reason) : t(running ? "seq_semantic_waiting" : "seq_semantic_not_started_note")}</p>
              {record.reason?.code ? <code className="small">{record.reason.code}</code> : null}
              <div className="row wrap">
                {awaiting ? (
                  <button type="button" className="btn primary" disabled={busy} onClick={() => act("advance")}>
                    <Icon name="play" />
                    {t("seq_advance")}
                  </button>
                ) : null}
                {!running ? (
                  <a className="btn" href="#/semantic/setup">
                    <Icon name="plan" />
                    {t("seq_semantic_only")}
                  </a>
                ) : null}
              </div>
              {!running && !awaiting ? <p className="muted small">{t("seq_semantic_only_hint")}</p> : null}
            </div>
          ) : null}
        </GateCard>
      </div>

      {assessment ? (
        <section className="card flat stack" aria-labelledby="seq-transition" data-testid="sequence-transition" data-code={assessment.code}>
          <h2 id="seq-transition">{t("seq_transition_title")}</h2>
          <p>
            <Pill tone={assessment.approved ? "green" : "gold"}>{assessment.approved ? t("seq_transition_approved") : t("seq_transition_refused")}</Pill> <code>{assessment.code}</code>
          </p>
          <p>{localReason(assessment)}</p>
          {assessment.reasons.length > 1 ? (
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {assessment.reasons.map((r) => (
                <li key={r.code}>
                  <code>{r.code}</code> · {localReason(r)}
                </li>
              ))}
            </ul>
          ) : null}
          <p className="muted small">{t("seq_transition_note")}</p>
        </section>
      ) : null}

      {coverage ? (
        <section className="card flat stack" aria-labelledby="seq-coverage" data-testid="sequence-coverage">
          <h2 id="seq-coverage">{t("seq_coverage_title")}</h2>
          <p>{coverage.message}</p>
        </section>
      ) : null}

      <SemanticMascotStrip snapshot={semanticMascots} />

      {timeline.length > 0 ? (
        <section className="card flat stack" aria-labelledby="seq-timeline">
          <h2 id="seq-timeline">{t("seq_timeline_title")}</h2>
          <ol style={{ margin: 0, paddingLeft: 18 }}>
            {timeline.map((e, i) => (
              <li key={`${e.at}-${i}`} data-event={e.event}>
                <span className="muted small">{formatTime(e.at)}</span> · {tOr(`seq_event_${e.event.replace(/-/g, "_")}`, e.event)}
                {e.code ? <code className="small"> {e.code}</code> : null}
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </div>
  );
}
