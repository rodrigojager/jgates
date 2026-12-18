import { MascotStatus, type MascotTone } from "../../components/MascotStatus";
import type { IconName } from "../../components/icons";
import { t, tOr } from "../../i18n";

/** One event of the run, as the run screen reads it. */
export interface ValidationRunEvent {
  sequence: number;
  type: string;
  data: Record<string, unknown>;
}

interface Observed {
  sequence: number;
  proposal: string;
  role: string;
  executed: boolean;
  outcome: string;
  timedOut: boolean;
  code: string | null;
  reason: string | null;
  placement: string;
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function observedOf(e: ValidationRunEvent): Observed {
  const d = e.data;
  return {
    sequence: e.sequence,
    proposal: str(d.proposal) ?? "-",
    role: str(d.role) ?? "target",
    executed: d.executed === true,
    outcome: str(d.outcome) ?? "not-run",
    timedOut: d.timedOut === true,
    code: str(d.code),
    reason: str(d.reason),
    placement: str(d.placement) ?? "container",
  };
}

/**
 * What one attempt shows, as an icon and a word. A result on one tree is a fact about that tree, never a fixed or a
 * proven defect: a pass and a failure are neutral; what did not reach a verdict (a skip, a timeout, an error) is an alert.
 */
function statusOf(o: Observed): { status: string; tone: MascotTone; icon: IconName; label: string } {
  if (o.timedOut || o.code === "TEST_TIMEOUT") return { status: "timeout", tone: "alert", icon: "hourglass", label: t("semrun_validation_outcome_timeout") };
  if (!o.executed && o.code !== null) return { status: "skipped", tone: "alert", icon: "alert", label: t("semrun_validation_outcome_skipped") };
  if (!o.executed) return { status: "not-run", tone: "alert", icon: "stop", label: t("semrun_validation_outcome_not_run") };
  if (o.outcome === "passed") return { status: "passed", tone: "neutral", icon: "check", label: t("semrun_validation_outcome_passed") };
  if (o.outcome === "failed") return { status: "failed", tone: "neutral", icon: "x", label: t("semrun_validation_outcome_failed") };
  return { status: "error", tone: "alert", icon: "alert", label: t("semrun_validation_outcome_error") };
}

/**
 * The validation block of a run, under the strip: what the run's validation option selected, each attempt as it is
 * observed (on the reviewed target, and on the reference under compare) and how the step ended. It reads the run's
 * own events, so it fills in while the run goes and stays the same once it ended. Nothing here changes the review's
 * verdict, and the block says so. Absent while the run has not reached the step.
 */
export function ValidationBlock({ events }: { events: readonly ValidationRunEvent[] }) {
  const started = events.find((e) => e.type === "validation-started");
  if (!started) return null;
  const ended = events.find((e) => e.type === "validation-ended");
  const observed = events.filter((e) => e.type === "validation-observed").map(observedOf);
  const mode = str(started.data.mode) ?? "generate";
  const selected = num(started.data.selected);
  const skipped = Array.isArray(started.data.skipped) ? started.data.skipped.length : 0;
  const broken = ended ? str(ended.data.error) : null;
  return (
    <section aria-labelledby="semrun-validation" className="stack" data-testid="semantic-run-validation" data-mode={mode}>
      <h2 id="semrun-validation">{t("semrun_validation_title")}</h2>
      <p className="small muted">
        {tOr(`semrun_validation_mode_${mode}`, mode)} · {t("semrun_validation_counts", { selected, skipped })}
      </p>
      {selected === 0 ? (
        <p data-testid="semantic-run-validation-none">{mode === "validate" || mode === "compare" ? t("semrun_validation_none_eligible") : t("semrun_validation_none_mode")}</p>
      ) : null}
      {observed.length > 0 ? (
        <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {observed.map((o) => {
            const s = statusOf(o);
            return (
              <li key={o.sequence} data-testid="semantic-run-validation-attempt" data-status={s.status} data-role={o.role}>
                <MascotStatus status={s.status} tone={s.tone} icon={s.icon} label={s.label} />{" "}
                <span>{tOr(`semrun_validation_role_${o.role}`, o.role)}</span>
                {o.placement === "in-image" ? <span className="small muted"> · {t("semrun_validation_in_image")}</span> : null}
                <div className="small muted" style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
                  <code>{o.proposal}</code>
                  {o.code ? <> · <code>{o.code}</code></> : null}
                  {o.reason ? <> · {o.reason}</> : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      {observed.some((o) => statusOf(o).tone === "alert") ? <p className="small">{t("semrun_validation_retry_hint")}</p> : null}
      {broken ? (
        <p className="notice warn" role="status">{t("semrun_validation_broken", { reason: broken })}</p>
      ) : ended ? (
        <p className="small muted" data-testid="semantic-run-validation-ended">{t("semrun_validation_ended", { attempts: num(ended.data.attempts), executed: num(ended.data.executed), skipped: num(ended.data.skipped) })}</p>
      ) : selected > 0 ? (
        <p className="small muted" role="status">{t("semrun_validation_running", { done: observed.length })}</p>
      ) : null}
      <p className="small muted">{t("semrun_validation_note")}</p>
    </section>
  );
}
