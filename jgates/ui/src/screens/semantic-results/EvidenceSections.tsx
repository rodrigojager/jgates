// The evidence of a review beyond its verdict and findings (GET /api/semantic/runs/:id/evidence and
// /api/semantic/selections/:id/evidence, core/semantic-evidence): one block per section, each found by folder
// (sections/<id>/index.tsx default-exports { id, Section, Finding? }), under a heading the phase cards move the focus to.
// A section that failed on the server is shown as unavailable, with its reason and what to do next.
import { useEffect, useState, type ComponentType } from "react";
import { api } from "../../api";
import { Icon } from "../../components/icons";
import { t, tOr } from "../../i18n";
import { EVIDENCE_SECTIONS, orderedSections } from "../../../../src/core/semantic-evidence/registry";
import type { PhaseFact, ReviewEvidence } from "../../../../src/core/semantic-evidence/types";

export type { PhaseFact, ReviewEvidence } from "../../../../src/core/semantic-evidence/types";

/** What a section folder exports: its block, and what a finding card shows of it. */
export interface EvidenceSectionView {
  id: string;
  Section: ComponentType<{ data: unknown; evidence: ReviewEvidence }>;
  Finding?: ComponentType<{ value: unknown }>;
  /** under-verdict: shown directly under the verdict as its own labeled block (UnderVerdictSections), not in the list. */
  placement?: "under-verdict";
}

/** Shown under the verdict: a section placed there, or one that leads this review (EvidenceSection.lead). */
const underVerdict = (s: { id: string; leads: boolean }): boolean => s.leads || SECTION_VIEWS.get(s.id)?.placement === "under-verdict";

const found = import.meta.glob<EvidenceSectionView>("./sections/*/index.tsx", { eager: true, import: "default" });
/** The screen part of every section, by id. */
export const SECTION_VIEWS: ReadonlyMap<string, EvidenceSectionView> = new Map(Object.values(found).map((view) => [view.id, view]));

/** The id of the heading of a section: what a phase card moves the focus to. */
export const sectionHeadingId = (id: string): string => `semev-${id}`;
/** The hand-over block (copy for the agent and the exports): what the Folio card opens. */
export const HANDOVER_ID = "semfin-handover";

export const sectionTitle = (id: string): string => tOr(`semev_${id.replace(/[^a-z0-9]+/gi, "_")}_title`, id);

/** The evidence of one run or of one queue, asked for from the server. */
export function loadEvidence(kind: "run" | "selection", id: string, signal?: AbortSignal): Promise<ReviewEvidence> {
  const path = kind === "selection" ? `/api/semantic/selections/${encodeURIComponent(id)}/evidence` : `/api/semantic/runs/${encodeURIComponent(id)}/evidence`;
  return api<{ evidence: ReviewEvidence }>("GET", path, undefined, signal).then((answer) => answer.evidence);
}

/** The evidence of a settled review: undefined while it comes (or with no id), null when it could not be read. */
export function useEvidence(kind: "run" | "selection", id: string | null, key = ""): ReviewEvidence | null | undefined {
  const [evidence, setEvidence] = useState<ReviewEvidence | null | undefined>(undefined);
  useEffect(() => {
    if (!id) {
      setEvidence(undefined);
      return;
    }
    const abort = new AbortController();
    setEvidence(undefined);
    loadEvidence(kind, id, abort.signal).then(
      (value) => {
        if (!abort.signal.aborted) setEvidence(value);
      },
      () => {
        if (!abort.signal.aborted) setEvidence(null);
      },
    );
    return () => abort.abort();
  }, [kind, id, key]);
  return evidence;
}

/** The sections of the review that are shown: built, or failed, in the order of the registry. */
function shownSections(evidence: ReviewEvidence): Array<{ id: string; phase: string; primary: boolean; leads: boolean; unavailable: string | null }> {
  const known = orderedSections(EVIDENCE_SECTIONS);
  const leads = (s: (typeof known)[number]): boolean => {
    if (!s.lead || !Object.prototype.hasOwnProperty.call(evidence.sections, s.id)) return false;
    try {
      return s.lead(evidence.sections[s.id]);
    } catch {
      return false;
    }
  };
  const out = known
    .filter((s) => Object.prototype.hasOwnProperty.call(evidence.sections, s.id) || evidence.unavailable.some((u) => u.id === s.id))
    .map((s) => ({ id: s.id, phase: s.phase as string, primary: s.primary === true, leads: leads(s), unavailable: evidence.unavailable.find((u) => u.id === s.id)?.reason ?? null }));
  for (const u of evidence.unavailable) if (!known.some((s) => s.id === u.id)) out.push({ id: u.id, phase: "", primary: false, leads: false, unavailable: u.reason });
  return out;
}

/** Where a phase card leads: Folio to the hand-over, any other phase to its primary section, else its first one. */
export function phaseTarget(mascot: string, evidence: ReviewEvidence | null | undefined): string | null {
  if (mascot === "folio") return HANDOVER_ID;
  if (!evidence) return null;
  const own = shownSections(evidence).filter((s) => s.phase === mascot && s.unavailable === null);
  const target = own.find((s) => s.primary) ?? own[0];
  return target ? sectionHeadingId(target.id) : null;
}

/** The facts of each phase, for the cards: only the phases with a section to open. */
export function phaseFacts(evidence: ReviewEvidence | null | undefined): Partial<Record<string, PhaseFact[]>> {
  if (!evidence) return {};
  const out: Partial<Record<string, PhaseFact[]>> = {};
  for (const [mascot, facts] of Object.entries(evidence.phases)) if (facts.length > 0 && phaseTarget(mascot, evidence)) out[mascot] = facts;
  return out;
}

/** Moves to what a phase card opens and puts the focus on it. */
export function openPhase(mascot: string, evidence: ReviewEvidence | null | undefined): void {
  const id = phaseTarget(mascot, evidence);
  const target = id ? document.getElementById(id) : null;
  if (!target) return;
  if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
  target.focus();
  const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  target.scrollIntoView({ block: "start", behavior: still ? "auto" : "smooth" });
}

/** The one line of a phase card: what its facts count, worded by their own keys. */
export function factLine(facts: PhaseFact[] | undefined): string | null {
  if (!facts || facts.length === 0) return null;
  return facts.map((f) => t(f.key, { count: f.count, of: f.of ?? 0 })).join(" · ");
}

/** Every section of a review, each under its heading; nothing when the review has none. */
export function EvidenceSections({ evidence }: { evidence: ReviewEvidence | null | undefined }) {
  if (evidence === undefined) return null;
  if (evidence === null) {
    return (
      <div className="notice warn" role="status" data-testid="semev-failed">
        <Icon name="alert" />
        <span>{t("semev_evidence_failed")}</span>
      </div>
    );
  }
  const shown = shownSections(evidence).filter((s) => !underVerdict(s));
  if (shown.length === 0) return null;
  return (
    <section className="card flat stack" aria-labelledby="semev-title" data-testid="semev-sections">
      <div>
        <h2 id="semev-title">{t("semev_evidence_title")}</h2>
        <p className="muted small">{t("semev_evidence_lead")}</p>
      </div>
      {shown.map((s) => {
        const view = SECTION_VIEWS.get(s.id);
        return (
          <section key={s.id} className="stack" style={{ gap: 8, minWidth: 0 }} aria-labelledby={sectionHeadingId(s.id)} data-testid={`semev-section-${s.id}`} data-section={s.id} data-phase={s.phase} data-unavailable={s.unavailable !== null}>
            <h3 id={sectionHeadingId(s.id)} tabIndex={-1}>
              {sectionTitle(s.id)}
            </h3>
            {s.unavailable !== null ? (
              <div className="notice warn" role="status" data-testid="semev-unavailable">
                <Icon name="alert" />
                <div className="stack" style={{ gap: 4, minWidth: 0 }}>
                  <span style={{ overflowWrap: "anywhere" }}>{t("semev_section_unavailable", { reason: s.unavailable })}</span>
                  <span className="small">{t("semev_section_unavailable_next")}</span>
                </div>
              </div>
            ) : view ? (
              <view.Section data={evidence.sections[s.id]} evidence={evidence} />
            ) : null}
          </section>
        );
      })}
    </section>
  );
}

/** The sections a review shows directly under its verdict, each as its own labeled block (the contribution assessment, the coverage of an unfinished audit). */
export function UnderVerdictSections({ evidence }: { evidence: ReviewEvidence | null | undefined }) {
  if (!evidence) return null;
  const shown = shownSections(evidence).filter((s) => underVerdict(s));
  return (
    <>
      {shown.map((s) => {
        const view = SECTION_VIEWS.get(s.id);
        return (
          <section key={s.id} className="card flat stack" style={{ minWidth: 0 }} aria-labelledby={sectionHeadingId(s.id)} data-testid={`semev-section-${s.id}`} data-section={s.id} data-phase={s.phase} data-unavailable={s.unavailable !== null}>
            <h2 id={sectionHeadingId(s.id)} tabIndex={-1}>
              {sectionTitle(s.id)}
            </h2>
            {s.unavailable !== null ? (
              <div className="notice warn" role="status" data-testid="semev-unavailable">
                <Icon name="alert" />
                <div className="stack" style={{ gap: 4, minWidth: 0 }}>
                  <span style={{ overflowWrap: "anywhere" }}>{t("semev_section_unavailable", { reason: s.unavailable })}</span>
                  <span className="small">{t("semev_section_unavailable_next")}</span>
                </div>
              </div>
            ) : view ? (
              <view.Section data={evidence.sections[s.id]} evidence={evidence} />
            ) : null}
          </section>
        );
      })}
    </>
  );
}
