import type { ResultSemantic } from "../../../../src/core/run/types";
import { Pill } from "../../components/common";
import { Icon } from "../../components/icons";
import { t, tOr } from "../../i18n";

const STATE_TONE = {
  completed: "green",
  "not-configured": "gold",
  unavailable: "gold",
  timeout: "gold",
  "budget-exhausted": "gold",
  blocked: "red",
  invalid: "red",
} as const satisfies Record<ResultSemantic["state"], "green" | "gold" | "red">;

export function AttachedReview({ review }: { review: ResultSemantic }) {
  const { state, provider, model, calls, reason, code, conclusion } = review;
  const conclusionReasons = Array.isArray(conclusion?.reasons)
    ? conclusion.reasons.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
  const diagnostic = reason || conclusionReasons.join(" · ");
  const diagnosticCode = code || (typeof conclusion?.reasonCode === "string" ? conclusion.reasonCode : null);
  const summary = typeof conclusion?.summary === "string" ? conclusion.summary : null;
  return (
    <section className="card flat stack" aria-labelledby="attached-review-title" data-testid="attached-review">
      <div className="between wrap">
        <h3 id="attached-review-title">{t("vres_attached_review")}</h3>
        <Pill tone={STATE_TONE[state]}>
          <Icon name={state === "completed" ? "check-circle" : "alert"} />
          {tOr(`vres_semantic_state_${state.replace(/-/g, "_")}`, state)}
        </Pill>
      </div>
      <div className="row wrap small muted">
        {provider ? <span>{t("vres_semantic_provider", { provider })}</span> : null}
        {model ? <span>{t("vres_semantic_model", { model })}</span> : null}
        {typeof calls === "number" ? <span>{t("vres_semantic_calls", { count: calls })}</span> : null}
      </div>
      {diagnosticCode ? <p><code>{diagnosticCode}</code></p> : null}
      {diagnostic || summary ? <p>{diagnostic || summary}</p> : null}
    </section>
  );
}
