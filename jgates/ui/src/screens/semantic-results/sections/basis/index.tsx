// The evidence basis of each finding (Verdict): how many findings rest on more than a suspicion, then each finding with
// its own severity and recorded status beside every basis that supports it, and what supports it as secondary text.
// A basis is never a fixed defect: only "Regression proven" takes the passed tone; a suspicion and an inconclusive
// investigation read as alerts, every other basis is neutral, each with an icon and a word.
import { MascotStatus, type MascotTone } from "../../../../components/MascotStatus";
import type { IconName } from "../../../../components/icons";
import { t } from "../../../../i18n";
import { basisKey, type BasisData, type BasisEntry, type BasisRow, type EvidenceBasis } from "../../../../../../src/core/semantic-evidence/sections/basis";
import type { EvidenceSectionView } from "../../EvidenceSections";

const LOOK: Record<EvidenceBasis, { tone: MascotTone; icon: IconName }> = {
  suspicion: { tone: "alert", icon: "help" },
  "traced-code": { tone: "neutral", icon: "search" },
  "independent-confirmation": { tone: "neutral", icon: "eye" },
  "runtime-reproduction": { tone: "neutral", icon: "play" },
  "regression-proven": { tone: "passed", icon: "check-circle" },
  "deterministic-verification": { tone: "neutral", icon: "flask" },
  inconclusive: { tone: "alert", icon: "alert" },
};


/** One basis: its icon and word, then what supports it and where, as secondary text. */
function Basis({ entry }: { entry: BasisEntry }) {
  const look = LOOK[entry.basis] ?? LOOK.inconclusive;
  return (
    <li className="row wrap" style={{ gap: 6, minWidth: 0 }} data-testid="semev-basis-entry" data-basis={entry.basis}>
      <MascotStatus status={entry.basis} tone={look.tone} icon={look.icon} label={t(basisKey(entry.basis))} testId="semev-basis-label" />
      {entry.by ? <span className="small muted" style={{ overflowWrap: "anywhere" }}>{t("semev_basis_by", { by: entry.by })}</span> : null}
      {entry.link ? <code className="small" style={{ overflowWrap: "anywhere" }}>{entry.link}</code> : null}
    </li>
  );
}

function BasisList({ basis }: { basis: BasisEntry[] }) {
  return (
    <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 4 }} aria-label={t("semev_basis_list")}>
      {basis.map((b) => (
        <Basis key={b.basis} entry={b} />
      ))}
    </ul>
  );
}

const supported = (basis: BasisEntry[]): boolean => basis.some((b) => b.basis !== "suspicion" && b.basis !== "inconclusive");

function Section({ data }: { data: unknown }) {
  const basis = data as BasisData;
  return (
    <div className="stack" style={{ gap: 8, minWidth: 0 }} data-testid="semev-basis">
      <p data-testid="semev-basis-summary">{t("semev_basis_summary", { supported: basis.supported, total: basis.findings.length })}</p>
      <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 10 }}>
        {basis.findings.map((f) => (
          <li key={f.ref} className="stack" style={{ gap: 4, minWidth: 0 }} data-ref={f.ref} data-severity={f.severity} data-status={f.recordedStatus}>
            <strong style={{ overflowWrap: "anywhere" }}>{f.title || t("semev_basis_untitled")}</strong>
            <span className="small">
              {t("semev_basis_severity_status", { severity: t(`semev_basis_severity_${f.severity}`), status: t(`semev_basis_status_${f.recordedStatus.replace(/-/g, "_")}`) })}
            </span>
            <span className="small muted">{t("semev_basis_candidate", { candidate: f.candidateId, run: f.runId })}</span>
            <BasisList basis={f.basis} />
            {f.supported ? null : <span className="small" data-testid="semev-basis-unproven">{t("semev_basis_unproven")}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Finding({ value }: { value: unknown }) {
  const row = value as BasisRow;
  return (
    <div className="stack" style={{ gap: 4, minWidth: 0 }} data-testid="semev-basis-finding">
      <span className="muted">{t("semev_basis_finding")}</span>
      <BasisList basis={row} />
      {supported(row) ? null : <span className="small">{t("semev_basis_unproven")}</span>}
    </div>
  );
}

const view: EvidenceSectionView = { id: "basis", Section, Finding };
export default view;
