import type { CSSProperties } from "react";
import { Icon, type IconName } from "../../components/icons";
import { factLine, type PhaseFact } from "../semantic-results/EvidenceSections";
import { MascotStatus, type MascotTone } from "../../components/MascotStatus";
import { t, tOr } from "../../i18n";
import { stageLabel } from "../semantic-results/handover";
import { SEMANTIC_MASCOT_FALLBACKS, resolveSemanticMascot } from "../../mascots/semantic/catalog.js";
import { SemanticMascot } from "../../mascots/semantic/SemanticMascot";
import "../../components/mascot-strip.css";

/** The snapshot of GET /api/semantic/runs/:id/mascots (core/semantic-mascots); never a Quality snapshot. */
export interface SemanticMascotSnapshot {
  schemaVersion: 1;
  runId: string | null;
  running: boolean;
  cancelled: boolean;
  skipped: boolean;
  mascots: Array<{ mascot: string; state: string; stages: Array<{ id: string; state: string }>; progress: { completed: number; total: number } | null; applies: boolean }>;
}

// The name of a stage is the shared one: the terminal says the same (core/semantic/report-text).
export { stageLabel };

// The same icons and colours as Quality's status: waiting its turn is the amber warning, work turns the icon.
const STATUS: Record<string, { icon: IconName; tone: MascotTone }> = {
  waiting: { icon: "hourglass", tone: "alert" },
  working: { icon: "refresh", tone: "busy" },
  done: { icon: "check", tone: "passed" },
  failed: { icon: "alert", tone: "failed" },
  incomplete: { icon: "info", tone: "neutral" },
  cancelled: { icon: "stop", tone: "neutral" },
  skipped: { icon: "info", tone: "neutral" },
};
// A phase that is not part of the method: neutral, never the amber of work left undone.
const NOT_APPLICABLE: { icon: IconName; tone: MascotTone } = { icon: "info", tone: "neutral" };
const STAGE_TONES: Record<string, MascotTone> = { completed: "passed", done: "passed", failed: "failed", skipped: "neutral" };

/**
 * The six AI mascots of a Semantic run, one per phase, laid out like the Quality strip: each says what it does (not a
 * name), shows its status with the same icon and colour, and lists the stages it owns in small lines.
 */
export function SemanticMascotStrip({ snapshot, variant = "full", facts, onOpen }: { snapshot: SemanticMascotSnapshot | null | undefined; variant?: "full" | "cards"; facts?: PhaseCardFacts; onOpen?: (mascot: string) => void }) {
  if (!snapshot) return null;
  // A settled review reads as its phases in cards (still pictures, the outcome marked); a running one as the animated strip.
  if ((variant === "cards" || snapshot.skipped) && !snapshot.running) {
    return (
      <PhaseCards
        testId="semantic-mascots"
        phases={snapshot.mascots.map((m) => {
          const id = resolveSemanticMascot(m.mascot) ?? m.mascot;
          return { mascot: id, state: m.state, applies: m.applies, line: m.progress ? t("semrun_mascot_progress", { done: m.progress.completed, total: m.progress.total }) : null };
        })}
        {...(facts ? { facts } : {})}
        {...(onOpen ? { onOpen } : {})}
      />
    );
  }
  return (
    <section className="semantic-mascots stack" aria-label={t("semrun_mascots_label")} data-testid="semantic-mascots" data-running={snapshot.running} data-cancelled={snapshot.cancelled}>
      <ul className="mascot-strip-grid">
        {snapshot.mascots.map((m) => {
          // A stored run may still carry an old role id (scout, tracker, challenger, verifier): it shows its phase mascot.
          const id = resolveSemanticMascot(m.mascot) ?? m.mascot;
          const role = tOr(`semrun_mascot_${id}_role`, id);
          // A phase the method does not have reads so, in the neutral tone: it is not work left undone.
          const state = m.applies === false ? t("semrun_mascot_not_applicable") : tOr(`semrun_mascot_state_${m.state}`, m.state);
          const status = m.applies === false ? NOT_APPLICABLE : STATUS[m.state] ?? STATUS.incomplete!;
          return (
            <li key={m.mascot} className="mascot-strip-item" data-mascot={id} data-state={m.state} data-applies={m.applies !== false}>
              <SemanticMascot className="mascot-strip-viewport" mascot={id} state={m.state} label={`${role}: ${state}`} />
              <strong>{role}</strong>
              <MascotStatus status={m.state} tone={status.tone} icon={status.icon} label={state} testId="semantic-mascot-state" />
              {m.progress ? <small>{t("semrun_mascot_progress", { done: m.progress.completed, total: m.progress.total })}</small> : null}
              {m.stages.length > 0 ? (
                <ul className="mascot-strip-lines" aria-label={t("semrun_mascot_stages")}>
                  {m.stages.map((s) => (
                    <li key={s.id} data-stage={s.id} data-state={s.state} data-tone={STAGE_TONES[s.state]}>
                      {stageLabel(s.id)} · {tOr(`semrun_mascot_state_${s.state}`, s.state)}
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The outcome of a phase as a card reads it: done (green, a check), or not done (amber, a warning), or waiting. */
const phaseTone = (state: string, applies?: boolean): "ok" | "warn" | "bad" | "neutral" => (applies === false ? "neutral" : state === "done" || state === "completed" ? "ok" : state === "failed" ? "bad" : state === "waiting" || state === "working" || state === "skipped" ? "neutral" : "warn");

/** The facts of each phase of a review (core/semantic-evidence): what a card counts, by mascot. */
export type PhaseCardFacts = Partial<Record<string, PhaseFact[]>>;

/** A card is a control as a whole: it keeps the look of a card, with the focus ring of a control. */
const CARD_BUTTON: CSSProperties = { display: "flex", flexDirection: "column", alignItems: "center", gap: 3, width: "100%", minWidth: 0, padding: 0, margin: 0, border: 0, background: "transparent", color: "inherit", font: "inherit", textAlign: "center", cursor: "pointer", borderRadius: 10 };

/**
 * The six phases of an AI review as cards, in the pattern of the Quality categories of a result: the still picture of
 * each mascot (worth a static image: nothing moves in a settled result), its name, the outcome marked with an icon and
 * a colour, and one line under it (how many phases or reviews). Used by one review and by the final report of a queue.
 * A phase the method does not have (`applies` false) keeps its card and reads "not part of this method", neutral.
 * With `facts`, a card adds the line of what its phase produced; with `onOpen`, a card that has something to open
 * (facts of its phase, or the hand-over for Folio) is a button that opens it. A card with nothing to open stays plain.
 */
export function PhaseCards({ phases, testId, facts, onOpen }: { phases: Array<{ mascot: string; state: string; applies?: boolean; line?: string | null }>; testId?: string; facts?: PhaseCardFacts; onOpen?: (mascot: string) => void }) {
  return (
    <ul className="phase-cards" aria-label={t("semrun_mascots_label")} {...(testId ? { "data-testid": testId } : {})} data-variant="cards">
      {phases.map((p) => {
        const id = resolveSemanticMascot(p.mascot);
        const mascot = id ?? p.mascot;
        const role = tOr(`semrun_mascot_${mascot}_role`, p.mascot);
        const tone = phaseTone(p.state, p.applies);
        const status = p.applies === false ? NOT_APPLICABLE : STATUS[p.state] ?? STATUS.incomplete!;
        const label = p.applies === false ? t("semrun_mascot_not_applicable") : tOr(`semrun_mascot_state_${p.state}`, p.state);
        const produced = factLine(facts?.[mascot]);
        const opens = onOpen !== undefined && (produced !== null || mascot === "folio");
        const content = (
          <>
            {id ? <img className="phase-card-picture" src={SEMANTIC_MASCOT_FALLBACKS[id]} alt="" draggable={false} /> : null}
            <strong>{role}</strong>
            <MascotStatus status={p.state} tone={tone === "ok" ? "passed" : tone === "bad" ? "failed" : tone === "warn" ? "alert" : status.tone} icon={tone === "ok" ? "check" : tone === "bad" || tone === "warn" ? "alert" : status.icon} label={label} testId="semantic-mascot-state" />
            {p.line ? <small>{p.line}</small> : null}
            {produced ? <small data-testid="phase-card-facts">{produced}</small> : null}
          </>
        );
        return (
          <li key={p.mascot} className="phase-card" data-mascot={mascot} data-state={p.state} data-tone={tone} data-applies={p.applies !== false} data-opens={opens}>
            {opens ? (
              <button
                type="button"
                style={CARD_BUTTON}
                title={t("semev_card_open")}
                onClick={() => onOpen?.(mascot)}
                data-testid="phase-card-open"
              >
                {content}
              </button>
            ) : (
              content
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** The six AI mascots in miniature, each with the mark of its outcome (a summary on a card that links elsewhere). */
export function SemanticMinis({ phases }: { phases: Array<{ mascot: string; state: string; applies?: boolean }> }) {
  return (
    <span className="mascot-minis" role="img" aria-label={phases.map((p) => `${tOr(`semrun_mascot_${p.mascot}_role`, p.mascot)}: ${p.applies === false ? t("semrun_mascot_not_applicable") : tOr(`semrun_mascot_state_${p.state}`, p.state)}`).join(". ")}>
      {phases.map((p) => {
        const id = resolveSemanticMascot(p.mascot);
        const tone = phaseTone(p.state, p.applies);
        return (
          <span key={p.mascot} className="mascot-mini" data-tone={tone}>
            {id ? <img src={SEMANTIC_MASCOT_FALLBACKS[id]} alt="" draggable={false} /> : null}
            {tone !== "neutral" ? <Icon name={tone === "ok" ? "check" : "alert"} /> : null}
          </span>
        );
      })}
    </span>
  );
}
