// The records an independent verification settled (Seal): how many it verified, demoted or disputed, then each record
// with its outcome, the verifier's reason and evidence. A verified record is not a fixed defect, so it never takes the
// passed tone: verified reads neutral, demoted and disputed read as alerts, each with an icon and a word.
import { MascotStatus, type MascotTone } from "../../../../components/MascotStatus";
import type { IconName } from "../../../../components/icons";
import { t } from "../../../../i18n";
import type { VerifiedData, VerifiedRow, VerificationOutcome } from "../../../../../../src/core/semantic-evidence/sections/verified";
import type { EvidenceSectionView } from "../../EvidenceSections";

const OUTCOME: Record<VerificationOutcome, { tone: MascotTone; icon: IconName }> = {
  verified: { tone: "neutral", icon: "check" },
  demoted: { tone: "alert", icon: "alert" },
  disputed: { tone: "alert", icon: "alert" },
};

function Outcome({ outcome }: { outcome: VerificationOutcome }) {
  const look = OUTCOME[outcome] ?? OUTCOME.disputed;
  return <MascotStatus status={outcome} tone={look.tone} icon={look.icon} label={t(`semev_verified_outcome_${outcome}`)} testId="semev-verified-outcome" />;
}

function Section({ data }: { data: unknown }) {
  const verified = data as VerifiedData;
  return (
    <div className="stack" style={{ gap: 8, minWidth: 0 }} data-testid="semev-verified">
      <p data-testid="semev-verified-summary">
        {t("semev_verified_summary", { verified: verified.counts.verified, demoted: verified.counts.demoted, disputed: verified.counts.disputed, total: verified.records.length })}
      </p>
      <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 10 }}>
        {verified.records.map((r) => (
          <li key={r.ref} className="stack" style={{ gap: 4, minWidth: 0 }} data-ref={r.ref} data-outcome={r.outcome}>
            <div className="row wrap" style={{ gap: 8 }}>
              <strong style={{ overflowWrap: "anywhere" }}>{r.title || t("semev_verified_untitled")}</strong>
              <Outcome outcome={r.outcome} />
            </div>
            <span className="small muted">{t("semev_verified_candidate", { candidate: r.candidateId, run: r.runId })}</span>
            {r.reason ? <p style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap", margin: 0 }}>{r.reason}</p> : null}
            {r.evidence.length > 0 ? (
              <ul className="small" style={{ margin: 0, paddingLeft: 18 }} aria-label={t("semev_verified_evidence")}>
                {r.evidence.map((e, i) => (
                  <li key={`${e.path}:${e.line ?? ""}:${i}`} style={{ overflowWrap: "anywhere" }}>
                    <code>{e.line === null ? e.path : `${e.path}:${e.line}`}</code>
                    {e.note ? <span className="muted"> · {e.note}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Finding({ value }: { value: unknown }) {
  const row = value as VerifiedRow;
  return (
    <span className="row wrap" style={{ gap: 6 }} data-testid="semev-verified-finding">
      <span className="muted">{t("semev_verified_finding")}</span>
      <Outcome outcome={row.outcome} />
    </span>
  );
}

const view: EvidenceSectionView = { id: "verified", Section, Finding };
export default view;
