// The six Quality categories of a plan (Nova validação and Plano da validação) as the compact mascot strip: a card opens
// the category's checks right below (what runs, what does not apply and why, from the strip itself), and this panel adds
// what the full strip used to say under each mascot: the coverage of its subdimensions, the checks switched off and a
// missing required coverage.
import { useState } from "react";
import type { MascotDomain, MascotSnapshot } from "../../../../src/core/mascots/index";
import { Icon } from "../../components/icons";
import { QualityMascotStrip } from "../../components/QualityMascotStrip";
import { t } from "../../i18n";
import "./plan-mascots.css";

export function PlanMascots({ snapshot, loading }: { snapshot: MascotSnapshot | null | undefined; loading: boolean }) {
  // The strip toggles its own panel on each click; the same toggle here keeps both on the same category.
  const [open, setOpen] = useState<MascotDomain | null>(null);
  const domain = snapshot?.domains.find((d) => d.domain === open) ?? null;
  return (
    <div className="stack tight">
      <QualityMascotStrip snapshot={snapshot} loading={loading} variant="compact" onSelect={(d) => setOpen((current) => (current === d ? null : d))} />
      {domain ? (
        <div className="notice plan-coverage" data-testid="category-coverage" data-domain={domain.domain}>
          <Icon name="layers" />
          <div className="stack tight grow">
            {domain.excluded ? <span className="small">{t("mascot_excluded", { count: domain.excluded })}</span> : null}
            {domain.runOnlyExcluded ? <span className="small">{t("mascot_run_excluded", { count: domain.runOnlyExcluded })}</span> : null}
            {domain.coverageGap ? <span className="small">{t("mascot_gap")}</span> : null}
            <ul className="plan-coverage-subs" aria-label={t("mascot_subdimensions")} data-testid={`quality-mascot-subs-${domain.domain}`}>
              {domain.subdimensions.map((s) => (
                <li key={s.id} data-sub={s.id} data-covered={s.covered} data-status={s.status}>
                  <Icon name={s.covered ? "check" : "info"} />
                  {t(`mascot_sub_${s.id}`)}
                  {s.covered ? "" : ` · ${t("mascot_sub_not_covered")}`}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
    </div>
  );
}
