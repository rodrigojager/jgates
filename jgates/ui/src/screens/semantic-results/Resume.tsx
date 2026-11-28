// Resuming a run that stopped before its last stage. The result says which earlier run it continues (when it is a
// resumed run) and offers to continue it (when it stopped and left completed stages). A resumed run is a new run: the
// earlier one is never changed, its completed stages stand in the new one and only the stages after them run.
import { useState } from "react";
import { api } from "../../api";
import { ErrorNotice } from "../../components/common";
import { Icon } from "../../components/icons";
import { t } from "../../i18n";
import { stageLabel } from "../semantic-run/SemanticMascotStrip";
import { readChoices, writeChoices } from "../semantic-setup/choices";

export interface ResumeInfo {
  available: boolean;
  /** Why the run cannot be resumed (the server's code), when it cannot. */
  code?: string;
  /** The server's sentence for that code and the next step it suggests, in the person's language. */
  message?: string;
  fix?: string | null;
  /** The stages that stand in a resumed run. */
  completed?: string[];
  /** The stages a resumed run runs. */
  remaining?: string[];
}

export interface ResumedFrom {
  runId: string;
  stages: string[];
  /** The model calls the earlier run made. */
  calls: number;
}

const names = (ids: string[]): string => ids.map((id) => stageLabel(id)).join(", ");

/** What a resumed run took from the run it continues. */
export function ResumedNote({ from, calls }: { from: ResumedFrom; calls: number }) {
  return (
    <p className="notice" role="note" data-testid="semres-resumed-from">
      {t("semres_resumed_from", { runId: from.runId, count: from.stages.length, stages: names(from.stages) })}{" "}
      <a href={`#/semantic/runs/${encodeURIComponent(from.runId)}`}>{t("semres_resumed_open")}</a>
      <br />
      <span className="small">{t("semres_resumed_calls", { earlier: from.calls, now: calls, total: from.calls + calls })}</span>
    </p>
  );
}

/**
 * Opens the setup of a new review on the methods step with these methods chosen (the other run choices stay as the
 * person last left them): the way on for work that cannot be continued, or for methods of a queue that never ran.
 */
export function newReviewWith(methods: string[]): void {
  if (methods.length > 0) writeChoices({ ...readChoices(), methods });
  window.location.hash = "#/semantic/setup?step=choices";
}

/** Codes that need no next step on a result: the run is going, finished all its work, or does not exist. */
const NOTHING_TO_OFFER = new Set(["RESUME_RUN_ACTIVE", "RESUME_RUN_COMPLETE", "RESUME_RUN_NOT_FOUND"]);

/** Why a run that stopped cannot be continued, and the way to a new review with the same methods. */
function ResumeRefused({ resume, methods }: { resume: ResumeInfo; methods: string[] }) {
  return (
    <div className="notice warn" role="status" data-testid="semres-resume-refused" data-code={resume.code ?? ""}>
      <Icon name="info" />
      <div className="stack" style={{ gap: 6 }}>
        <p>{[resume.message ?? t("semres_resume_refused"), resume.fix].filter(Boolean).join(" ")}</p>
        <div>
          <button type="button" className="btn" data-testid="semres-new-review" onClick={() => newReviewWith(methods)}>
            <Icon name="spark" />
            {t("semres_new_review_same")}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * The offer to continue a run that stopped, with what stands and what runs. Starting it opens the new run. When it
 * cannot be continued, the reason the server gave and a new review with the same methods instead.
 */
export function ResumeOffer({ runId, resume, methods = [], busy: held = false }: { runId: string; resume: ResumeInfo; methods?: string[]; busy?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  if (!resume.available) return resume.code && NOTHING_TO_OFFER.has(resume.code) ? null : <ResumeRefused resume={resume} methods={methods} />;
  async function start() {
    setBusy(true);
    setError(null);
    try {
      const started = await api<{ run: { runId: string } }>("POST", "/api/semantic/runs", { resume: runId });
      window.location.hash = `#/semantic/runs/${encodeURIComponent(started.run.runId)}`;
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  }
  return (
    <div className="stack" style={{ gap: 6 }} data-testid="semres-resume">
      <p>{t("semres_resume_text", { completed: names(resume.completed ?? []), remaining: names(resume.remaining ?? []) })}</p>
      <p className="small muted">{t("semres_resume_conditions")}</p>
      <div>
        <button type="button" className="btn primary" data-testid="semres-resume-start" disabled={busy || held} onClick={() => void start()}>
          <Icon name="play" />
          {t(busy ? "semres_resume_starting" : "semres_resume_action")}
        </button>
      </div>
      {held ? <p className="small muted">{t("semres_resume_held")}</p> : null}
      {error ? <ErrorNotice error={error} /> : null}
    </div>
  );
}
