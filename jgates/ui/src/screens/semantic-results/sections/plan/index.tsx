// What the general review's planning stated about behavior (Atlas): each guarantee as the transition it promises, the
// source of that expectation and any ambiguity, the failure classes selected for it and the meaningful omissions, what
// hunting found and how each challenge of a candidate judged it; then the questions left without a usable answer.
// Every state carries an icon and a word; an upheld guarantee reads neutral, never as a passed check.
import { MascotStatus, type MascotTone } from "../../../../components/MascotStatus";
import type { IconName } from "../../../../components/icons";
import { t } from "../../../../i18n";
import type { PlanData, PlanGap, PlanGuaranteeView, PlanRef, PlanRow } from "../../../../../../src/core/semantic-evidence/sections/plan";
import type { EvidenceSectionView } from "../../EvidenceSections";

type Look = { tone: MascotTone; icon: IconName };
const SOURCE: Record<string, Look> = {
  contract: { tone: "neutral", icon: "doc" },
  test: { tone: "neutral", icon: "flask" },
  inference: { tone: "dim", icon: "spark" },
};
const KIND: Record<string, Look> = {
  "not-relevant": { tone: "dim", icon: "x" },
  unsupported: { tone: "alert", icon: "lock" },
  "not-examined": { tone: "alert", icon: "hourglass" },
};
const HUNT: Record<string, Look> = {
  clean: { tone: "neutral", icon: "check" },
  issue: { tone: "alert", icon: "flag" },
  "missing-evidence": { tone: "alert", icon: "help" },
};
const CHALLENGE: Record<string, Look> = {
  violated: { tone: "failed", icon: "alert" },
  upheld: { tone: "neutral", icon: "check" },
  uncertain: { tone: "alert", icon: "help" },
};
const word = (id: string): string => id.replace(/-/g, "_");
const at = (ref: PlanRef): string => (ref.line === null ? ref.path : `${ref.path}:${ref.line}`);

function State({ looks, value, label, testId }: { looks: Record<string, Look>; value: string; label: string; testId: string }) {
  const look = looks[value] ?? { tone: "neutral" as MascotTone, icon: "info" as IconName };
  return <MascotStatus status={value} tone={look.tone} icon={look.icon} label={label} testId={testId} />;
}

function Guarantee({ g }: { g: PlanGuaranteeView }) {
  return (
    <li className="stack" style={{ gap: 4, minWidth: 0 }} data-key={g.key} data-source={g.source} data-testid="semev-plan-guarantee">
      <div className="row wrap" style={{ gap: 8 }}>
        <strong style={{ overflowWrap: "anywhere" }}>{g.transition}</strong>
        <State looks={SOURCE} value={g.source} label={t(`semev_plan_source_${g.source}`)} testId="semev-plan-source" />
        {g.uncertainty ? <MascotStatus status="uncertain" tone="alert" icon="help" label={t("semev_plan_uncertain_label")} testId="semev-plan-uncertain" /> : null}
      </div>
      <span className="small muted" style={{ overflowWrap: "anywhere" }}>
        {t("semev_plan_key", { key: g.key })}
        {g.sourceRef ? (
          <>
            {" · "}
            <code>{at(g.sourceRef)}</code>
          </>
        ) : null}
      </span>
      <dl className="small" style={{ margin: 0, display: "grid", gridTemplateColumns: "max-content minmax(0, 1fr)", gap: "2px 8px" }}>
        <dt className="muted">{t("semev_plan_actor")}</dt>
        <dd style={{ margin: 0, overflowWrap: "anywhere" }}>{g.actor}</dd>
        <dt className="muted">{t("semev_plan_trigger")}</dt>
        <dd style={{ margin: 0, overflowWrap: "anywhere" }}>{g.trigger}</dd>
        <dt className="muted">{t("semev_plan_prior")}</dt>
        <dd style={{ margin: 0, overflowWrap: "anywhere" }}>{g.priorState}</dd>
        <dt className="muted">{t("semev_plan_outcome")}</dt>
        <dd style={{ margin: 0, overflowWrap: "anywhere" }}>{g.outcome}</dd>
        <dt className="muted">{t("semev_plan_forbidden_label")}</dt>
        <dd style={{ margin: 0, overflowWrap: "anywhere" }}>{g.forbidden}</dd>
        <dt className="muted">{t("semev_plan_counterexample")}</dt>
        <dd style={{ margin: 0, overflowWrap: "anywhere" }}>{g.counterexample}</dd>
        <dt className="muted">{t("semev_plan_refuted_by")}</dt>
        <dd style={{ margin: 0, overflowWrap: "anywhere" }}>{g.refutedBy}</dd>
        {g.uncertainty ? (
          <>
            <dt className="muted">{t("semev_plan_uncertain")}</dt>
            <dd style={{ margin: 0, overflowWrap: "anywhere" }}>{g.uncertainty}</dd>
          </>
        ) : null}
      </dl>
      {g.selected.length > 0 || g.omitted.length > 0 ? (
        <ul className="small" style={{ margin: 0, paddingLeft: 18 }} aria-label={t("semev_plan_classes_label")} data-testid="semev-plan-classes">
          {g.selected.map((s) => (
            <li key={`s:${s.class}`} data-class={s.class} data-selected="true" style={{ overflowWrap: "anywhere" }}>
              <MascotStatus status="selected" tone="neutral" icon="search" label={t("semev_plan_selected")} />{" "}
              <strong>{t(`semev_plan_class_${word(s.class)}`)}</strong> · {s.reason}
            </li>
          ))}
          {g.omitted.map((o) => (
            <li key={`o:${o.class}`} data-class={o.class} data-kind={o.kind} style={{ overflowWrap: "anywhere" }}>
              <State looks={KIND} value={o.kind} label={t(`semev_plan_kind_${word(o.kind)}`)} testId="semev-plan-omitted" /> <strong>{t(`semev_plan_class_${word(o.class)}`)}</strong> · {o.reason}
            </li>
          ))}
        </ul>
      ) : null}
      {g.hunt ? (
        <div className="row wrap small" style={{ gap: 6 }} data-testid="semev-plan-hunt">
          <State looks={HUNT} value={g.hunt.result} label={t(`semev_plan_hunt_${word(g.hunt.result)}`)} testId="semev-plan-hunt-result" />
          <span style={{ overflowWrap: "anywhere" }}>{g.hunt.note}</span>
          {g.hunt.ref ? <code>{at(g.hunt.ref)}</code> : null}
        </div>
      ) : null}
      {g.challenges.length > 0 ? (
        <ul className="small" style={{ margin: 0, paddingLeft: 18 }} aria-label={t("semev_plan_challenges_label")}>
          {g.challenges.map((c) => (
            <li key={c.ref} data-ref={c.ref} data-outcome={c.outcome} style={{ overflowWrap: "anywhere" }} data-testid="semev-plan-challenge">
              <span className="muted">{t("semev_plan_challenge", { candidate: c.candidateId })}</span> {c.title ? <strong>{c.title}</strong> : null}{" "}
              <State looks={CHALLENGE} value={c.outcome} label={t(`semev_plan_challenge_${c.outcome}`)} testId="semev-plan-challenge-outcome" /> {c.reason}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function Gap({ gap }: { gap: PlanGap }) {
  return (
    <li data-state={gap.state} data-question={gap.question} data-stage={gap.stage} style={{ overflowWrap: "anywhere" }} data-testid="semev-plan-gap">
      <MascotStatus status={gap.state} tone="alert" icon="alert" label={t(`semev_plan_gap_state_${gap.state}`)} />{" "}
      {t(`semev_plan_gap_${gap.state}`, { question: gap.question, stage: t(`semev_plan_stage_${gap.stage}`) })}
      {gap.candidateId ? <span className="muted"> ({t("semev_plan_gap_candidate", { candidate: gap.candidateId })})</span> : null}
      {gap.problem ? <span className="muted"> {gap.problem}</span> : null}
    </li>
  );
}

function Section({ data }: { data: unknown }) {
  const plan = data as PlanData;
  const c = plan.counts;
  return (
    <div className="stack" style={{ gap: 8, minWidth: 0 }} data-testid="semev-plan">
      <p data-testid="semev-plan-summary">
        {t("semev_plan_summary", { guarantees: c.guarantees, uncertain: c.uncertain, selected: c.selected, unsupported: c.unsupported, notExamined: c.notExamined, challenged: c.challenged })}
      </p>
      {plan.runs.map((run) => (
        <div key={run.runId} className="stack" style={{ gap: 8, minWidth: 0 }} data-run={run.runId}>
          {plan.runs.length > 1 ? <span className="small muted">{t("semev_plan_run", { run: run.runId })}</span> : null}
          {run.guarantees.length === 0 ? (
            <p className="muted" data-testid="semev-plan-empty">
              {t("semev_plan_empty")}
            </p>
          ) : (
            <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 12 }}>
              {run.guarantees.map((g) => (
                <Guarantee key={g.key} g={g} />
              ))}
            </ul>
          )}
          {run.gaps.length > 0 ? (
            <div className="stack" style={{ gap: 4 }}>
              <p className="small" style={{ margin: 0 }}>
                {t("semev_plan_gaps", { count: run.gaps.length })} {t("semev_plan_gaps_next")}
              </p>
              <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
                {run.gaps.map((gap, i) => (
                  <Gap key={`${gap.stage}:${gap.question}:${gap.candidateId ?? ""}:${i}`} gap={gap} />
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function Finding({ value }: { value: unknown }) {
  const row = value as PlanRow;
  return (
    <span className="row wrap" style={{ gap: 6 }} data-testid="semev-plan-finding">
      <span className="muted">{t("semev_plan_finding")}</span>
      <span style={{ overflowWrap: "anywhere" }}>{row.transition}</span>
      <State looks={SOURCE} value={row.source} label={t(`semev_plan_source_${row.source}`)} testId="semev-plan-finding-source" />
      {row.challenge ? <State looks={CHALLENGE} value={row.challenge} label={t(`semev_plan_challenge_${row.challenge}`)} testId="semev-plan-finding-challenge" /> : null}
    </span>
  );
}

const view: EvidenceSectionView = { id: "plan", Section, Finding };
export default view;
