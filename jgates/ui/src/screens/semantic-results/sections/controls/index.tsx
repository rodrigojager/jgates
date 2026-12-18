// The controls of each finding (Verdict): the failing scenario with its trigger, expected outcome and actual behavior
// apart, then the cases a correct fix must keep (valid neighbour, boundary, unaffected operation, recovery) and the
// evidence the challenge could not establish. A control that holds is neutral (a held control is never a fixed defect),
// one that does not hold is failed, and a finding without a valid neighbour reads as an alert: it stands, with a weaker
// proof. Every state has an icon and a word; every model text is inert and wraps.
import { MascotStatus, type MascotTone } from "../../../../components/MascotStatus";
import type { IconName } from "../../../../components/icons";
import { t } from "../../../../i18n";
import { CONTROL_CASES, NO_VALID_NEIGHBOUR, type ControlCase, type Controls } from "../../../../../../src/core/semantic-evidence/controls";
import type { ControlsData, ControlsRow } from "../../../../../../src/core/semantic-evidence/sections/controls";
import type { EvidenceSectionView } from "../../EvidenceSections";

const WRAP = { overflowWrap: "anywhere" as const, whiteSpace: "pre-wrap" as const };
const LIST = { listStyle: "none", margin: 0, padding: 0 } as const;

const look = (holds: boolean): { tone: MascotTone; icon: IconName; status: string } => (holds ? { tone: "neutral", icon: "check-circle", status: "holds" } : { tone: "failed", icon: "alert", status: "breaks" });

/** The case a control names and whether it holds. */
function caseOf(c: Controls, k: ControlCase): { text: string; holds: boolean; label: string } | null {
  if (k === "valid_neighbour" && c.valid_neighbour) return { text: c.valid_neighbour.case, holds: c.valid_neighbour.holds, label: t(c.valid_neighbour.holds ? "semev_controls_holds" : "semev_controls_breaks") };
  if (k === "boundary" && c.boundary) return { text: c.boundary.case, holds: c.boundary.holds, label: t(c.boundary.holds ? "semev_controls_holds" : "semev_controls_breaks") };
  if (k === "unaffected" && c.unaffected) return { text: c.unaffected.operation, holds: c.unaffected.holds, label: t(c.unaffected.holds ? "semev_controls_holds" : "semev_controls_breaks") };
  if (k === "recovery" && c.recovery) return { text: c.recovery.after, holds: c.recovery.possible, label: t(c.recovery.possible ? "semev_controls_recoverable" : "semev_controls_not_recoverable") };
  return null;
}

function Failing({ c }: { c: Controls }) {
  const observed = c.failing.actual.kind === "observed";
  return (
    <dl className="stack" style={{ gap: 2, margin: 0, minWidth: 0 }} data-testid="semev-controls-failing">
      <dt className="small muted">{t("semev_controls_trigger_label")}</dt>
      <dd style={{ margin: 0, ...WRAP }}>{c.failing.trigger}</dd>
      <dt className="small muted">{t("semev_controls_expected_label")}</dt>
      <dd style={{ margin: 0, ...WRAP }}>{c.failing.expected}</dd>
      <dt className="small muted">{t("semev_controls_actual_label")}</dt>
      <dd className="row wrap" style={{ margin: 0, gap: 6, minWidth: 0 }}>
        <span style={WRAP}>{c.failing.actual.text}</span>
        <MascotStatus status={c.failing.actual.kind} tone="neutral" icon={observed ? "eye" : "help"} label={t(`semev_controls_kind_${c.failing.actual.kind}`)} testId="semev-controls-kind" />
      </dd>
    </dl>
  );
}

function ControlList({ c }: { c: Controls }) {
  const present = CONTROL_CASES.map((k) => [k, caseOf(c, k)] as const).filter((e): e is readonly [ControlCase, NonNullable<ReturnType<typeof caseOf>>] => e[1] !== null);
  if (present.length === 0) return null;
  return (
    <ul className="stack" style={{ ...LIST, gap: 4 }} aria-label={t("semev_controls_list")}>
      {present.map(([k, v]) => {
        const l = look(v.holds);
        return (
          <li key={k} className="row wrap" style={{ gap: 6, minWidth: 0 }} data-testid="semev-controls-case" data-case={k} data-holds={String(v.holds)}>
            <span className="small muted">{t(`semev_controls_case_${k}`)}</span>
            <span style={WRAP}>{v.text}</span>
            <MascotStatus status={l.status} tone={l.tone} icon={l.icon} label={v.label} testId="semev-controls-holds" />
            {k === "valid_neighbour" && c.valid_neighbour
              ? c.valid_neighbour.evidence.map((e) => (
                  <code key={`${e.path}:${e.line ?? "-"}`} className="small" style={WRAP}>
                    {e.line !== null ? `${e.path}:${e.line}` : e.path}
                  </code>
                ))
              : null}
          </li>
        );
      })}
    </ul>
  );
}

function Missing({ c }: { c: Controls }) {
  const weaker = c.valid_neighbour === null;
  const other = c.missing.filter((m) => m !== NO_VALID_NEIGHBOUR);
  return (
    <>
      {weaker ? (
        <div className="stack" style={{ gap: 2, minWidth: 0 }} data-testid="semev-controls-weaker">
          <MascotStatus status="no-neighbour" tone="alert" icon="help" label={t("semev_controls_weaker_label")} testId="semev-controls-weaker-label" />
          <span className="small">{t("semev_controls_weaker")}</span>
          <span className="small muted">{t("semev_controls_weaker_next")}</span>
        </div>
      ) : null}
      {other.length > 0 ? (
        <div className="stack" style={{ gap: 2, minWidth: 0 }}>
          <span className="small muted">{t("semev_controls_missing_label")}</span>
          <ul className="stack" style={{ ...LIST, gap: 2 }} data-testid="semev-controls-missing">
            {other.map((m) => (
              <li key={m} className="small" style={WRAP}>
                {m}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

function ControlsView({ c }: { c: Controls }) {
  return (
    <div className="stack" style={{ gap: 6, minWidth: 0 }}>
      <Failing c={c} />
      <ControlList c={c} />
      <Missing c={c} />
    </div>
  );
}

function Section({ data }: { data: unknown }) {
  const d = data as ControlsData;
  return (
    <div className="stack" style={{ gap: 8, minWidth: 0 }} data-testid="semev-controls">
      <p data-testid="semev-controls-summary">{t("semev_controls_summary", { preserved: d.counts.preserved, total: d.counts.findings, missing: d.counts.noNeighbour })}</p>
      <ul className="stack" style={{ ...LIST, gap: 12 }}>
        {d.findings.map((f) => (
          <li key={f.ref} className="stack" style={{ gap: 4, minWidth: 0 }} data-ref={f.ref} data-weaker={String(f.weaker)}>
            <strong style={WRAP}>{f.title || t("semev_controls_untitled")}</strong>
            <span className="small muted">{t("semev_controls_candidate", { candidate: f.candidateId, run: f.runId })}</span>
            <ControlsView c={f.controls} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function Finding({ value }: { value: unknown }) {
  return (
    <div className="stack" style={{ gap: 4, minWidth: 0 }} data-testid="semev-controls-finding">
      <span className="muted">{t("semev_controls_finding")}</span>
      <ControlsView c={value as ControlsRow} />
    </div>
  );
}

const view: EvidenceSectionView = { id: "controls", Section, Finding };
export default view;
