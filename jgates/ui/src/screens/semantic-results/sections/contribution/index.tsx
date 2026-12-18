// The contribution assessment (Folio), shown directly under the verdict as its own labeled block: the change's ends,
// the findings of its changed files, the others not yet attributed to it, the optional improvements, and what this
// standalone assessment did not run. It is advisory: it never borrows the verdict's icon, tone or wording of approval,
// and nothing unassessed reads as approved. Finding titles are model text, rendered as inert text that wraps.
import { MascotStatus, type MascotTone } from "../../../../components/MascotStatus";
import type { IconName } from "../../../../components/icons";
import { t } from "../../../../i18n";
import type { ContributionData, ContributionRow } from "../../../../../../src/core/semantic-evidence/sections/contribution";
import type { Occurrence, ReviewEvidence } from "../../../../../../src/core/semantic-evidence/types";
import type { EvidenceSectionView } from "../../EvidenceSections";

const LOOK: Record<ContributionRow, { tone: MascotTone; icon: IconName }> = {
  related: { tone: "alert", icon: "search" },
  unattributed: { tone: "neutral", icon: "help" },
  optional: { tone: "neutral", icon: "info" },
};

const rowKey = (row: ContributionRow): string => `semev_contribution_row_${row}`;
const short = (commit: string): string => (commit ? commit.slice(0, 12) : "-");

function Findings({ row, refs, evidence }: { row: ContributionRow; refs: string[]; evidence: ReviewEvidence }) {
  const byRef = new Map<string, Occurrence>(evidence.occurrences.map((o) => [o.ref, o]));
  return (
    <div className="stack" style={{ gap: 4, minWidth: 0 }} data-testid={`semev-contribution-${row}`} data-count={refs.length}>
      <h4 style={{ margin: 0 }}>{t(`semev_contribution_group_${row}`, { count: refs.length })}</h4>
      {refs.length === 0 ? (
        <p className="small muted">{t(`semev_contribution_empty_${row}`)}</p>
      ) : (
        <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 4 }}>
          {refs.map((ref) => {
            const o = byRef.get(ref);
            return (
              <li key={ref} className="stack" style={{ gap: 2, minWidth: 0 }} data-ref={ref}>
                <span style={{ overflowWrap: "anywhere" }}>{o?.title || t("semev_contribution_untitled")}</span>
                <span className="small muted" style={{ overflowWrap: "anywhere" }}>
                  {o ? t("semev_contribution_where", { path: o.path || "-", line: o.line ?? "-", ref }) : ref}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function Section({ data, evidence }: { data: unknown; evidence: ReviewEvidence }) {
  const c = data as ContributionData;
  return (
    <div className="stack" style={{ gap: 10, minWidth: 0 }} data-testid="semev-contribution">
      <p data-testid="semev-contribution-advisory">{t("semev_contribution_advisory")}</p>
      <p className="small" data-testid="semev-contribution-ends" style={{ overflowWrap: "anywhere" }}>
        {t("semev_contribution_ends", { base: c.base.ref || "-", baseCommit: short(c.base.commit), head: short(c.head.commit) })}
        {c.head.dirty ? ` ${t("semev_contribution_dirty")}` : ""}
      </p>
      <Findings row="related" refs={c.related} evidence={evidence} />
      <Findings row="unattributed" refs={c.unattributed} evidence={evidence} />
      <Findings row="optional" refs={c.optional} evidence={evidence} />
      <div className="stack" style={{ gap: 4 }} data-testid="semev-contribution-notrun">
        <h4 style={{ margin: 0 }}>{t("semev_contribution_notrun_title")}</h4>
        <ul style={{ margin: 0, paddingLeft: 18 }}>
          {c.notRun.map((n) => (
            <li key={n.what} data-what={n.what}>
              {t("semev_contribution_notrun_line", { what: t(`semev_contribution_notrun_${n.what.replace(/-/g, "_")}`), reason: t(`semev_contribution_reason_${n.reason.replace(/-/g, "_")}`) })}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function Finding({ value }: { value: unknown }) {
  const row = value as ContributionRow;
  const look = LOOK[row] ?? LOOK.unattributed;
  return (
    <div className="row wrap" style={{ gap: 6, minWidth: 0 }} data-testid="semev-contribution-finding" data-row={row}>
      <span className="muted">{t("semev_contribution_finding")}</span>
      <MascotStatus status={row} tone={look.tone} icon={look.icon} label={t(rowKey(row))} testId="semev-contribution-label" />
    </div>
  );
}

const view: EvidenceSectionView = { id: "contribution", Section, Finding, placement: "under-verdict" };
export default view;
