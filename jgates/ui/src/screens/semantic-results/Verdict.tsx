// The verdict of AI review work in one sentence, the same block for the final report of a queue and for one review:
// an icon in a square that says the outcome (a warning, a check), the sentence, one line under it, and the actions
// that settle it. A verdict never has a mascot beside it: the phases come right under it as cards.
import type { ReactNode } from "react";
import { createReportText } from "../../../../src/core/semantic/report-text";
import { Icon, type IconName } from "../../components/icons";
import { t, tOr } from "../../i18n";
import type { SemanticReport } from "./ResultsView";
import "./verdict.css";

export type VerdictTone = "red" | "gold" | "green" | "blue";

const ICON: Record<VerdictTone, IconName> = { red: "alert", gold: "alert", green: "check", blue: "info" };

export function Verdict({ tone, title, rest, actions, className, testId, titleTestId }: { tone: VerdictTone; title: ReactNode; rest?: ReactNode; actions?: ReactNode; className?: string; testId?: string; titleTestId?: string }) {
  return (
    <div className={className ? `sem-verdict ${className}` : "sem-verdict"} data-tone={tone} {...(testId ? { "data-testid": testId } : {})}>
      <div className="sem-verdict-main" role="status">
        <span className="sem-verdict-icon" aria-hidden="true">
          <Icon name={ICON[tone]} />
        </span>
        <div className="sem-verdict-text">
          <strong {...(titleTestId ? { "data-testid": titleTestId } : {})}>{title}</strong>
          {rest ? <p>{rest}</p> : null}
        </div>
      </div>
      {actions ? <div className="sem-verdict-actions">{actions}</div> : null}
    </div>
  );
}

const DECISION_TONE: Record<string, VerdictTone> = { passed: "green", failed: "red", invalid: "red", incomplete: "gold", cancelled: "gold" };
const { headlineText } = createReportText({ t, tOr });

/** The verdict of one review once it settled (nothing while it runs, or before it has a decision). */
export function ReviewVerdict({ report }: { report: SemanticReport }) {
  if (report.lifecycle === "running") return null;
  // A run whose process died has a state of its own even without a decision: said as the verdict, never left blank.
  if (report.lifecycle === "interrupted") {
    return <Verdict tone="gold" title={t("semres_interrupted")} rest={t("semres_verdict_findings", { confirmed: report.confirmation.confirmed ?? 0, pending: report.confirmation["needs-validation"] ?? 0 })} testId="semres-verdict" titleTestId="semres-verdict-interrupted" />;
  }
  if (!report.decision) return null;
  // A method that does not apply sent nothing: said as that, not as a review that was left incomplete.
  const notApplicable = report.code === "METHOD_NOT_APPLICABLE";
  const tone: VerdictTone = notApplicable ? "blue" : (DECISION_TONE[report.decision] ?? "gold");
  const title = notApplicable ? t("semres_verdict_not_applicable")
    : headlineText(report.headline) ?? tOr(`semres_verdict_${report.decision}`, tOr(`semres_decision_${report.decision}`, report.decision));
  const rest = t("semres_verdict_findings", { confirmed: report.confirmation.confirmed ?? 0, pending: report.confirmation["needs-validation"] ?? 0 });
  return <Verdict tone={tone} title={title} rest={rest} testId="semres-verdict" />;
}
