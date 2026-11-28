// The steps of the two tasks that span screens, the same wherever they are shown (FlowSteps in page.tsx).
import { t } from "../i18n";
import type { FlowStep } from "./page";

/**
 * A validation: what to validate, the plan, the run, the result. A step that needs a run links only when it has one.
 *
 * With `run` (the screen of a run or of a result), "What to validate" and "Plan" are not links: those screens prepare
 * the next validation with the project's current selection, so from a finished run they would show another plan than
 * the one that produced it. Without `run` (the preparation screens), they link back as before.
 */
export function qualitySteps(run?: { runId?: string | null; resultId?: string | null }): FlowStep[] {
  const runId = run?.runId ?? null;
  const resultId = run?.resultId ?? runId;
  const preparing = run === undefined;
  return [
    { id: "choose", label: t("flow_q_choose"), ...(preparing ? { href: "#/validations/choose" } : {}) },
    { id: "plan", label: t("flow_q_plan"), ...(preparing ? { href: "#/validations/review" } : {}) },
    { id: "run", label: t("flow_q_run"), ...(runId ? { href: `#/runs/${encodeURIComponent(runId)}` } : {}) },
    { id: "result", label: t("flow_q_result"), ...(resultId ? { href: `#/validations/result/${encodeURIComponent(resultId)}` } : {}) },
  ];
}

/**
 * An AI review: the four steps of its preparation, then the run and the report.
 *
 * With `run` (the screen of a review that exists), the four preparation steps are not links, for the same reason as
 * in `qualitySteps`: the setup prepares the next review, not this one. "Run" links to `runHref` and "Report" to
 * `reportHref` when they are given.
 */
export function semanticSteps(run?: { runHref?: string | null; reportHref?: string | null }): FlowStep[] {
  const preparing = run === undefined;
  const prep = (id: string, label: string, href: string): FlowStep => ({ id, label, ...(preparing ? { href } : {}) });
  return [
    prep("who", t("flow_s_who"), "#/semantic/setup?step=provider"),
    prep("what", t("flow_s_what"), "#/semantic/setup?step=scope"),
    prep("methods", t("flow_s_methods"), "#/semantic/setup?step=choices"),
    prep("preview", t("flow_s_preview"), "#/semantic/setup?step=preview"),
    { id: "run", label: t("flow_s_run"), ...(run?.runHref ? { href: run.runHref } : {}) },
    { id: "report", label: t("flow_s_report"), ...(run?.reportHref ? { href: run.reportHref } : {}) },
  ];
}

/** Where the project is: the environment, a validation, an AI review, then fixing and repeating. */
export function journeySteps(): FlowStep[] {
  return [
    { id: "prepare", label: t("flow_j_prepare"), href: "#/environment" },
    { id: "validate", label: t("flow_j_validate"), href: "#/validations/choose" },
    { id: "review", label: t("flow_j_review"), href: "#/semantic/setup" },
    { id: "fix", label: t("flow_j_fix"), href: "#/validations" },
  ];
}
