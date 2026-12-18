// The evidence labels of a proposed test (core/regressions/observations): each one an icon and a word in the tone
// vocabulary of the mascot status, never a colour alone. Only "Regression proven" takes the passed tone; "Invalid" is
// failed, "Inconclusive" alert, and "Generated", "Executable", "Passed" and "Reproduced" neutral: a test that passed
// on one snapshot must never look like a fixed defect. The reason of each label, and why the test is not proven, are
// shown on request.
import { MascotStatus, type MascotTone } from "../../../../components/MascotStatus";
import type { IconName } from "../../../../components/icons";
import { t } from "../../../../i18n";
import type { EvidenceLabel } from "../../../../../../src/core/regressions/observations";

const LOOK: Record<EvidenceLabel, { tone: MascotTone; icon: IconName }> = {
  generated: { tone: "neutral", icon: "spark" },
  executable: { tone: "neutral", icon: "play" },
  passed: { tone: "neutral", icon: "check" },
  reproduced: { tone: "neutral", icon: "flag" },
  "regression-proven": { tone: "passed", icon: "check-circle" },
  invalid: { tone: "failed", icon: "x" },
  inconclusive: { tone: "alert", icon: "help" },
};

const key = (prefix: string, code: string): string => `${prefix}${code.replace(/-/g, "_")}`;
const labelWord = (label: EvidenceLabel): string => t(key("semev_proposals_label_", label));
const reasonWord = (code: string): string => t(key("semev_proposals_because_", code));

/** The labels as icon-and-word chips, inline (a finding card lists them beside a proposal's title). */
export function LabelChips({ labels }: { labels: readonly EvidenceLabel[] }) {
  return (
    <span className="row wrap" style={{ gap: 8 }} aria-label={t("semev_proposals_labels_title")} data-testid="semev-proposals-label-chips">
      {labels.map((label) => (
        <MascotStatus key={label} status={label} tone={LOOK[label].tone} icon={LOOK[label].icon} label={labelWord(label)} testId="semev-proposals-label" />
      ))}
    </span>
  );
}

/** The labels with the reason of each and why the test is not proven, on request. */
export function Labels({ labels, because }: { labels: readonly EvidenceLabel[]; because: Record<string, string> }) {
  const notProven = because["not-proven"];
  return (
    <div className="stack" style={{ gap: 4, minWidth: 0 }} data-testid="semev-proposals-labels">
      <LabelChips labels={labels} />
      {Object.keys(because).length > 0 ? (
        <details data-testid="semev-proposals-because">
          <summary className="small">{t("semev_proposals_why")}</summary>
          <ul className="small" style={{ margin: "4px 0 0 0", paddingLeft: 18 }}>
            {labels.map((label) => (
              <li key={label} style={{ overflowWrap: "anywhere" }}>
                {labelWord(label)}: {reasonWord(because[label] ?? "known-origin")}
              </li>
            ))}
            {notProven ? (
              <li style={{ overflowWrap: "anywhere" }} data-testid="semev-proposals-not-proven">
                {t("semev_proposals_not_proven", { reason: reasonWord(notProven) })}
              </li>
            ) : null}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
