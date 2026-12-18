// The invariants property reasoning stated (Trace), with the operation sequences they range over: each sequence's
// property, initial state, actors and numbered steps with their checkpoints, the expected invariant, the counterexample
// steps beside the valid neighbouring sequence, the source of the guarantee and the replay seed and barriers. Every state
// carries an icon and a word; an invariant that holds reads neutral, never as a passed check. Model text is inert.
import { MascotStatus, type MascotTone } from "../../../../components/MascotStatus";
import type { IconName } from "../../../../components/icons";
import { t } from "../../../../i18n";
import type { PropertiesData, PropertiesRow, PropertyInvariantView, PropertySequenceView } from "../../../../../../src/core/semantic-evidence/sections/properties";
import type { EvidenceSectionView } from "../../EvidenceSections";

type Look = { tone: MascotTone; icon: IconName };
const STATUS: Record<string, Look> = {
  holds: { tone: "neutral", icon: "check" },
  violated: { tone: "failed", icon: "alert" },
  unknown: { tone: "alert", icon: "help" },
};
const SOURCE: Record<string, Look> = {
  contract: { tone: "neutral", icon: "doc" },
  test: { tone: "neutral", icon: "flask" },
  inference: { tone: "dim", icon: "spark" },
};
const at = (ref: { path: string; line: number | null }): string => (ref.line === null ? ref.path : `${ref.path}:${ref.line}`);
const wrap = { overflowWrap: "anywhere" as const };

function State({ looks, value, label, testId }: { looks: Record<string, Look>; value: string; label: string; testId: string }) {
  const look = looks[value] ?? { tone: "neutral" as MascotTone, icon: "info" as IconName };
  return <MascotStatus status={value} tone={look.tone} icon={look.icon} label={label} testId={testId} />;
}

function Steps({ seq, selection, label, testId }: { seq: PropertySequenceView; selection: number[]; label: string; testId: string }) {
  return (
    <div className="stack small" style={{ gap: 2, minWidth: 0 }} data-testid={testId} data-steps={selection.join(",")}>
      <span className="muted">{label}</span>
      <ol style={{ margin: 0, paddingLeft: 18 }}>
        {selection.map((n) => (
          <li key={n} value={n} style={wrap}>
            <strong>{seq.steps[n - 1]?.actor}</strong> · {seq.steps[n - 1]?.action}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Sequence({ seq }: { seq: PropertySequenceView }) {
  const ce = seq.counterexample;
  return (
    <div className="stack" style={{ gap: 6, minWidth: 0 }} data-property={seq.property} data-testid="semev-properties-sequence">
      <dl className="small" style={{ margin: 0, display: "grid", gridTemplateColumns: "max-content minmax(0, 1fr)", gap: "2px 8px" }}>
        <dt className="muted">{t("semev_properties_initial")}</dt>
        <dd style={{ margin: 0, ...wrap }}>{seq.initialState}</dd>
        <dt className="muted">{t("semev_properties_actors_label")}</dt>
        <dd style={{ margin: 0, ...wrap }}>{seq.actors.join(", ")}</dd>
        <dt className="muted">{t("semev_properties_expected")}</dt>
        <dd style={{ margin: 0, ...wrap }}>{seq.expected}</dd>
      </dl>
      <ol className="small" style={{ margin: 0, paddingLeft: 18 }} aria-label={t("semev_properties_steps_label")} data-testid="semev-properties-steps">
        {seq.steps.map((st, k) => (
          <li key={k} style={wrap}>
            <strong>{st.actor}</strong> · {st.action}
            {st.checkpoint ? (
              <>
                {" · "}
                <code>{st.checkpoint}</code>
              </>
            ) : null}
          </li>
        ))}
      </ol>
      <div className="row wrap" style={{ gap: 6 }}>
        <State looks={SOURCE} value={seq.source} label={t(`semev_properties_source_${seq.source}`)} testId="semev-properties-source" />
      </div>
      <div className="row wrap" style={{ gap: 16, alignItems: "flex-start" }}>
        {ce ? (
          <div className="stack" style={{ gap: 4, minWidth: 0, flex: "1 1 240px" }} data-testid="semev-properties-counterexample">
            <div className="row wrap" style={{ gap: 6 }}>
              <MascotStatus status="counterexample" tone="failed" icon="alert" label={t(ce.minimal ? "semev_properties_minimal_label" : "semev_properties_smallest_label")} testId="semev-properties-ce-label" />
              <MascotStatus status={ce.kind} tone={ce.kind === "observed" ? "neutral" : "dim"} icon={ce.kind === "observed" ? "search" : "spark"} label={t(`semev_properties_kind_${ce.kind}`)} testId="semev-properties-ce-kind" />
            </div>
            <Steps seq={seq} selection={ce.steps} label={t("semev_properties_ce_steps")} testId="semev-properties-ce-steps" />
            <span className="small" style={wrap}>{ce.violation}</span>
          </div>
        ) : null}
        <div className="stack" style={{ gap: 4, minWidth: 0, flex: "1 1 240px" }} data-testid="semev-properties-neighbour">
          <MascotStatus status="neighbour" tone="neutral" icon="check" label={t("semev_properties_neighbour_label")} testId="semev-properties-neighbour-label" />
          <Steps seq={seq} selection={seq.neighbour} label={t("semev_properties_neighbour_steps")} testId="semev-properties-neighbour-steps" />
        </div>
      </div>
      {seq.replay.seed !== null || seq.replay.barriers.length > 0 ? (
        <div className="stack small" style={{ gap: 2 }} data-testid="semev-properties-replay">
          <span className="muted">{t("semev_properties_replay")}</span>
          {seq.replay.seed !== null ? <span style={wrap}>{t("semev_properties_seed", { seed: seq.replay.seed })}</span> : null}
          {seq.replay.barriers.length > 0 ? (
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {seq.replay.barriers.map((b, k) => (
                <li key={k} style={wrap}>
                  {b}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Invariant({ inv }: { inv: PropertyInvariantView }) {
  return (
    <li className="stack" style={{ gap: 4, minWidth: 0 }} data-id={inv.id} data-status={inv.status} data-testid="semev-properties-invariant">
      <div className="row wrap" style={{ gap: 8 }}>
        <strong style={wrap}>{inv.statement}</strong>
        <State looks={STATUS} value={inv.status} label={t(`semev_properties_status_${inv.status}`)} testId="semev-properties-status" />
        {inv.sequence ? <MascotStatus status={inv.sequence.property} tone="neutral" icon="flag" label={t(`semev_properties_property_${inv.sequence.property}`)} testId="semev-properties-property" /> : null}
      </div>
      <span className="small muted" style={wrap}>
        {t("semev_properties_key", { id: inv.id })}
        {" · "}
        <code>{at(inv.target)}</code>
        {inv.proposal ? ` · ${t("semev_properties_proposal", { proposal: inv.proposal })}` : null}
      </span>
      {inv.domain ? (
        <span className="small" style={wrap}>
          <span className="muted">{t("semev_properties_domain")}</span> {inv.domain}
        </span>
      ) : null}
      {inv.unknownReason ? (
        <p className="small" style={{ margin: 0, ...wrap }} data-testid="semev-properties-unknown-reason">
          <span className="muted">{t("semev_properties_unknown_reason")}</span> {inv.unknownReason} {t("semev_properties_unknown_next")}
        </p>
      ) : null}
      {inv.sequence ? <Sequence seq={inv.sequence} /> : null}
    </li>
  );
}

function Section({ data }: { data: unknown }) {
  const d = data as PropertiesData;
  const c = d.counts;
  return (
    <div className="stack" style={{ gap: 8, minWidth: 0 }} data-testid="semev-properties">
      <p data-testid="semev-properties-summary">{t("semev_properties_summary", { stated: c.stated, sequences: c.sequences, holds: c.holds, violated: c.violated, unknown: c.unknown })}</p>
      {c.rejected > 0 ? <p className="small">{t("semev_properties_rejected", { count: c.rejected })}</p> : null}
      {d.runs.map((run) => (
        <div key={run.runId} className="stack" style={{ gap: 8, minWidth: 0 }} data-run={run.runId}>
          {d.runs.length > 1 ? <span className="small muted">{t("semev_properties_run", { run: run.runId })}</span> : null}
          {run.invariants.length === 0 ? (
            <p className="muted" data-testid="semev-properties-empty">
              {t("semev_properties_empty")}
            </p>
          ) : (
            <ul className="stack" style={{ listStyle: "none", margin: 0, padding: 0, gap: 12 }}>
              {run.invariants.map((inv) => (
                <Invariant key={inv.id} inv={inv} />
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}

function Finding({ value }: { value: unknown }) {
  const row = value as PropertiesRow;
  return (
    <span className="row wrap" style={{ gap: 6 }} data-testid="semev-properties-finding">
      <span className="muted">{t("semev_properties_finding", { id: row.invariantId })}</span>
      {row.property ? <MascotStatus status={row.property} tone="neutral" icon="flag" label={t(`semev_properties_property_${row.property}`)} testId="semev-properties-finding-property" /> : null}
      {row.steps ? <span>{t(row.minimal ? "semev_properties_finding_minimal" : "semev_properties_finding_steps", { steps: row.steps.join(", ") })}</span> : null}
      {row.kind ? <span className="muted">{t(`semev_properties_kind_${row.kind}`)}</span> : null}
    </span>
  );
}

const view: EvidenceSectionView = { id: "properties", Section, Finding };
export default view;
