// The capabilities of a proposal (F1): the package it is about, the test framework the evidence established, and the
// four capabilities of that framework there, each a labeled fact with an icon and a word (never a colour alone). An
// unavailable capability is text with its reason, never a disabled button without one. A portable scenario is shown as
// a scenario, with its structured behaviour, and never drawn as an executed test. Everything from the repository or a
// model is inert text that wraps.
import { MascotStatus } from "../../../../components/MascotStatus";
import { t } from "../../../../i18n";
import type { ProposalItem } from "../../../../../../src/core/semantic-evidence/sections/proposals";
import type { RecipeCapabilities } from "../../../../../../src/core/regressions/runner";
import type { PortableScenario } from "../../../../../../src/core/regressions/scenario";

const KEYS: readonly (keyof RecipeCapabilities)[] = ["scenario", "nativeSource", "isolatedValidation", "qualityExecution"];
const SCENARIO_FIELDS: readonly (keyof PortableScenario)[] = ["initialState", "inputs", "steps", "observe", "expected", "forbidden", "controls", "teardown", "paths", "prerequisites", "unsupported"];
const wrap = { overflowWrap: "anywhere" as const, whiteSpace: "pre-wrap" as const };

/** The package, framework and the four capabilities of a proposal, each with its reason when unavailable. */
export function Capabilities({ item }: { item: ProposalItem }) {
  const target = item.target;
  if (!target) return <span className="small muted" data-testid="semev-proposals-caps-none">{t("semev_proposals_caps_none")}</span>;
  return (
    <section className="stack" style={{ gap: 4, minWidth: 0 }} aria-label={t("semev_proposals_caps_title")} data-testid="semev-proposals-caps" data-framework={target.framework ?? ""}>
      <span className="small" style={wrap}>
        {target.packageRoot === "" ? t("semev_proposals_caps_package_root") : t("semev_proposals_caps_package", { root: target.packageRoot })}
        {" · "}
        {target.framework === null
          ? t("semev_proposals_caps_framework_none", { reason: target.unsupported ?? "-" })
          : target.basis
            ? t("semev_proposals_caps_framework_default", { framework: target.framework, basis: target.basis })
            : t("semev_proposals_caps_framework", { framework: target.framework })}
      </span>
      {target.importBase ? <span className="small muted" style={wrap}>{t("semev_proposals_caps_import_base", { base: target.importBase })}</span> : null}
      {target.helpers.length > 0 ? <span className="small muted" style={wrap}>{t("semev_proposals_caps_helpers", { helpers: target.helpers.join(", ") })}</span> : null}
      {target.example ? <span className="small muted" style={wrap}>{t("semev_proposals_caps_example", { path: target.example.path })}</span> : null}
      {target.command && target.framework ? <span className="small muted" style={wrap}>{t("semev_proposals_caps_command", { command: target.command })}</span> : null}
      {target.conflicts.map((c) => (
        <span key={c} className="small" style={wrap} data-testid="semev-proposals-caps-conflict">{t("semev_proposals_caps_conflict", { conflict: c })}</span>
      ))}
      <ul className="stack small" style={{ listStyle: "none", margin: 0, padding: 0, gap: 2 }}>
        {KEYS.map((k) => {
          const on = target.capabilities[k];
          const reason = target.reasons[k];
          return (
            <li key={k} className="stack" style={{ gap: 0, minWidth: 0 }} data-testid="semev-proposals-cap" data-capability={k} data-available={on ? "true" : "false"}>
              <MascotStatus status={on ? "available" : "unavailable"} tone={on ? "neutral" : "dim"} icon={on ? "check" : "lock"} label={`${t(`semev_proposals_caps_${k}`)}: ${t(on ? "semev_proposals_caps_available" : "semev_proposals_caps_unavailable")}`} />
              {!on && reason ? <span className="muted" style={wrap} data-testid="semev-proposals-cap-reason">{t("semev_proposals_caps_reason", { reason })}</span> : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** A portable scenario: its structured behaviour, marked as no test written or executed. */
export function Scenario({ scenario }: { scenario: PortableScenario }) {
  return (
    <section className="stack" style={{ gap: 4, minWidth: 0 }} data-testid="semev-proposals-scenario">
      <MascotStatus status="scenario" tone="neutral" icon="doc" label={t("semev_proposals_scenario_title")} />
      <dl className="small" style={{ margin: 0 }}>
        {SCENARIO_FIELDS.map((field) => {
          const value = scenario[field];
          const values = Array.isArray(value) ? value : value === null || value === "" ? [] : [value];
          if (values.length === 0) return null;
          return (
            <div key={field} style={{ minWidth: 0 }} data-testid="semev-proposals-scenario-field" data-field={field}>
              <dt className="muted">{t(`semev_proposals_scenario_${field}`)}</dt>
              <dd style={{ margin: "0 0 4px 0", ...wrap }}>
                {values.length === 1 && !Array.isArray(value) ? (
                  values[0]
                ) : field === "steps" ? (
                  <ol style={{ margin: 0, paddingLeft: 18 }}>{values.map((v, i) => <li key={i}>{v}</li>)}</ol>
                ) : (
                  <ul style={{ margin: 0, paddingLeft: 18 }}>{values.map((v, i) => <li key={i}>{v}</li>)}</ul>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}
