import { Pill } from "../../components/common";
import { Icon } from "../../components/icons";
import { t, tOr } from "../../i18n";
import { notApplicableText } from "../semantic-results/reasons";
import type { Rigor, RunChoices } from "../semantic-setup/choices";

/** One selectable method of the catalog (core/semantic semanticMethodCatalog). */
export interface SemanticMethodInfo {
  id: string;
  title: string;
  available: boolean;
  reason: string | null;
  checksApplicability: boolean;
}

/** The applicability preview of a planned method (the run checks it again before any context starts). */
export interface MethodApplicability {
  state: "applicable" | "not-applicable" | "always" | "unchecked" | "error" | "unavailable";
  unmet?: Array<{ code: string; reason: string }>;
  withheld?: Array<{ path: string; code: string; reason: string }>;
  code?: string;
  missing?: string;
  reason?: string;
}

export function MethodApplicabilityDetails({ applicability }: { applicability: MethodApplicability }) {
  const { state, unmet, withheld, reason, code } = applicability;
  const tone = state === "always" || state === "applicable" ? "green" : state === "unchecked" ? "blue" : "gold";
  return (
    <>
      <Pill tone={tone}>{t(`semsetup_applicability_${state}`)}</Pill>
      {unmet && unmet.length > 0 ? (
        <ul className="muted">
          {unmet.map((item) => <li key={item.code}>{notApplicableText(item.code, item.reason)}</li>)}
        </ul>
      ) : reason ? <span className="muted"> · {notApplicableText(code, reason)}</span> : null}
      {withheld && withheld.length > 0 ? (
        <ul className="muted">
          {withheld.map((item) => <li key={item.path}>{t("semsetup_applicability_withheld", { reason: item.reason })}</li>)}
        </ul>
      ) : null}
    </>
  );
}

/** The label of a method: the UI catalog's, or the title the server gave. */
export const methodLabel = (m: { id: string; title?: string }): string => tOr(`semcfg_method_${m.id}`, m.title ?? m.id);

/** The methods selector, the one choice of what to run: at least one; each checked one runs as its own semantic run. */
export function MethodsField({ catalog, selected, onChange, latestQualityRun }: { catalog: SemanticMethodInfo[]; selected: string[]; onChange: (next: string[]) => void; latestQualityRun?: string | null }) {
  const toggle = (id: string, on: boolean) => onChange(on ? [...selected.filter((m) => m !== id), id] : selected.filter((m) => m !== id));
  // Every method this build can run, selected at once (the ones already checked keep their order).
  const selectable = catalog.filter((m) => m.available).map((m) => m.id);
  const allSelected = selectable.length > 0 && selectable.every((id) => selected.includes(id));
  const selectAll = () => onChange([...selected.filter((id) => catalog.some((m) => m.id === id)), ...selectable.filter((id) => !selected.includes(id))]);
  // The ASVS review reviews what the latest Quality run's map left unexamined: without that run it cannot start.
  const asvsWithoutQuality = selected.includes("asvs-review") && latestQualityRun === null;
  return (
    <fieldset className="stack" style={{ gap: 8, border: 0, padding: 0, margin: 0 }} data-testid="semcfg-methods" {...(selected.length === 0 ? { "aria-describedby": "semcfg-methods-error" } : {})}>
      <legend>
        <strong>{t("semcfg_methods")}</strong>
      </legend>
      {selected.length === 0 ? (
        <div className="notice error" id="semcfg-methods-error" role="alert" data-testid="semcfg-methods-error">
          {t("semcfg_methods_none")}
        </div>
      ) : (
        <p className="small muted">{t(selected.length === 1 ? "semcfg_methods_selected_one" : "semcfg_methods_selected", { count: selected.length })}</p>
      )}
      <div className="row wrap" style={{ gap: 8 }}>
        <button type="button" className="btn" data-testid="semcfg-select-all" onClick={selectAll} disabled={allSelected}>
          <Icon name="check-circle" />
          {t("semcfg_methods_select_all")}
        </button>
        <button type="button" className="btn" data-testid="semcfg-select-none" onClick={() => onChange([])} disabled={selected.length === 0}>
          <Icon name="x" />
          {t("semcfg_methods_clear")}
        </button>
      </div>
      {asvsWithoutQuality ? (
        <div className="notice warn" role="status" data-testid="semcfg-asvs-no-quality">
          {t("semcfg_asvs_no_quality")}
        </div>
      ) : null}
      {catalog.map((m) => (
        <label key={m.id} className="row" style={{ gap: 8, alignItems: "flex-start" }} data-method={m.id}>
          <input type="checkbox" value={m.id} checked={selected.includes(m.id)} disabled={!m.available && !selected.includes(m.id)} onChange={(e) => toggle(m.id, e.target.checked)} />
          <span>
            <strong>{methodLabel(m)}</strong> <code className="small">{m.id}</code>
            <span className="muted small"> · {tOr(`semcfg_method_${m.id}_hint`, m.title)}</span>
            {m.checksApplicability ? <span className="muted small"> · {t("semcfg_method_checks_applicability")}</span> : null}
            {!m.available ? <span className="small"> · {t("semcfg_method_unavailable", { reason: m.reason ?? "-" })}</span> : null}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/** GET /api/semantic/options (server/routes/semantic-views.ts). */
export interface SemanticOptions {
  rigors: Array<{ id: Rigor; reserve: number; defaultCalls: number }>;
  methods: Array<{ id: string }>;
  /** Every method this build knows, for an explicit selection. */
  catalog: SemanticMethodInfo[];
  settings: {
    state: "off" | "configured" | "invalid";
    provider: string | null;
    model: string | null;
    limits: { timeoutSeconds: number; maxCalls: number } | null;
    costPerCall: number | null;
    problems: string[];
  };
  controls: { context: { limits: { maxFiles: { default: number }; maxDepth: { default: number }; maxBytes: { default: number } } } };
  prerequisites: Array<{ id: string; ok: boolean; required: boolean; message: string }>;
  ready: boolean;
  blockers: Array<{ code: string; message: string }>;
  latestQualityRun: string | null;
  /** Every run option with what a review of this workspace inherits (absent from an older server). */
  runOptions?: RunOptionView[];
}

export type RunOptionOrigin = "policy" | "request" | "project" | "default";

/** A run option as GET /api/semantic/options gives it: its spec, and the value a request that sends nothing gets. */
export interface RunOptionView {
  id: string;
  flag: string;
  values: string[];
  saved: boolean;
  value: string;
  origin: RunOptionOrigin;
  /** Why the policy fixes the value (null: the person may choose among `allowed`). */
  locked: string | null;
  allowed: string[];
}

/** The value of a run option in effect, with its origin (the preview, the result, the history). */
export interface EffectiveRunOption {
  id: string;
  value: string;
  origin: string;
  /** Why the policy fixes the value; absent where a run's record is read back (the history). */
  locked?: string | null;
  /** What of the policy was accepted and not applied because it would make the review less strict (null: nothing). */
  notApplied?: string | null;
}

/** The name of a run option and of one of its values in the reader's language. */
export const runOptionLabel = (id: string): string => tOr(`semopt_${id}_label`, id);
export const runOptionValueLabel = (id: string, value: string): string => tOr(`semopt_${id}_${value}`, value);
export const runOptionOrigin = (origin: string): string => tOr(`semopt_origin_${origin}`, origin);

/** Each run option in effect as a row of a key-value list (the preview, the result and the history say the same). */
export function EffectiveRunOptions({ options, testPrefix }: { options: EffectiveRunOption[]; testPrefix: string }) {
  return (
    <>
      {options.map((o) => (
        <div key={o.id} style={{ display: "contents" }}>
          <dt>{runOptionLabel(o.id)}</dt>
          <dd data-testid={`${testPrefix}-${o.id}`} data-value={o.value} data-origin={o.origin}>
            {t("semopt_effective_value", { value: runOptionValueLabel(o.id, o.value), origin: runOptionOrigin(o.origin) })}
            {o.locked ? <span className="small muted"> · {o.locked}</span> : null}
            {o.notApplied ? (
              <span className="small muted" data-testid={`${testPrefix}-${o.id}-not-applied`}>
                {" "}
                · {o.notApplied}
              </span>
            ) : null}
          </dd>
        </div>
      ))}
    </>
  );
}

/**
 * One labeled choice per run option. The first value is "inherit", which sends nothing (the server resolves the
 * policy, the project's default or the option's default); any other value is an override of this review. A value the
 * policy fixes is shown with its reason, and stays open while the policy allows a stricter value.
 */
export function RunOptionsField({ specs, chosen, onChange }: { specs: RunOptionView[]; chosen: Record<string, string>; onChange: (next: Record<string, string>) => void }) {
  if (specs.length === 0) return null;
  const set = (id: string, value: string) => {
    const { [id]: _previous, ...rest } = chosen;
    onChange(value === "" ? rest : { ...rest, [id]: value });
  };
  return (
    <fieldset className="stack" style={{ gap: 8, border: 0, padding: 0, margin: 0 }} data-testid="semcfg-run-options">
      <legend>
        <strong>{t("semopt_title")}</strong>
      </legend>
      <p className="small muted">{t("semopt_lead")}</p>
      {specs.map((spec) => {
        const selectId = `semcfg-option-${spec.id}`;
        const current = chosen[spec.id] ?? "";
        // A kept choice the policy no longer allows stays visible, so the person sees what the preview refuses.
        const values = [...spec.allowed, ...(current !== "" && !spec.allowed.includes(current) ? [current] : [])];
        return (
          <div key={spec.id} className="stack" style={{ gap: 4 }} data-option={spec.id}>
            <label htmlFor={selectId}>
              <strong>{runOptionLabel(spec.id)}</strong>
            </label>
            {spec.locked ? (
              <p className="small" data-testid={`${selectId}-locked`}>
                <strong>{t("semopt_locked_label")}:</strong> {runOptionValueLabel(spec.id, spec.value)} · {spec.locked}
              </p>
            ) : null}
            <select id={selectId} data-testid={selectId} value={current} disabled={spec.locked !== null && spec.allowed.length <= 1 && current === ""} aria-describedby={`${selectId}-help`} onChange={(e) => set(spec.id, e.target.value)}>
              <option value="">{t("semopt_inherit", { value: runOptionValueLabel(spec.id, spec.value), origin: runOptionOrigin(spec.origin) })}</option>
              {values.map((v) => (
                <option key={v} value={v}>
                  {runOptionValueLabel(spec.id, v)}
                </option>
              ))}
            </select>
            <span id={`${selectId}-help`} className="small muted">
              {tOr(`semopt_${spec.id}_help`, "")}
            </span>
          </div>
        );
      })}
    </fieldset>
  );
}

/** A number field of the run-only choices; empty means "the saved or default limit". */
export function NumberField({ label, hint, value, placeholder, onChange, testId }: { label: string; hint?: string; value: string; placeholder: string; onChange: (v: string) => void; testId?: string }) {
  return (
    <label className="stack" style={{ gap: 4 }}>
      <span>{label}</span>
      <input inputMode="numeric" value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} {...(testId ? { "data-testid": testId } : {})} />
      {hint ? <span className="small muted">{hint}</span> : null}
    </label>
  );
}

/** The run-only choices (methods, rigor, budget, context limits), shared by this screen and the setup screen. */
export function RunChoicesForm({ options, choices, onChange }: { options: SemanticOptions; choices: RunChoices; onChange: (next: RunChoices) => void }) {
  const set = (patch: Partial<RunChoices>) => onChange({ ...choices, ...patch });
  const limits = options.controls.context.limits;
  const rigor = options.rigors.find((r) => r.id === choices.rigor);
  return (
    <div className="stack">
      {options.catalog ? <MethodsField catalog={options.catalog} selected={choices.methods} onChange={(methods) => set({ methods })} latestQualityRun={options.latestQualityRun} /> : null}
      <fieldset className="stack" style={{ gap: 8, border: 0, padding: 0, margin: 0 }}>
        <legend>
          <strong>{t("semcfg_rigor")}</strong>
        </legend>
        {options.rigors.map((r) => (
          <label key={r.id} className="row" style={{ gap: 8, alignItems: "flex-start" }}>
            <input type="radio" name="semcfg-rigor" value={r.id} checked={choices.rigor === r.id} onChange={() => set({ rigor: r.id })} />
            <span>
              <strong>{tOr(`semres_rigor_${r.id}`, r.id)}</strong>
              <span className="muted small"> · {t("semcfg_rigor_hint", { reserve: Math.round(r.reserve * 100), calls: r.defaultCalls })}</span>
            </span>
          </label>
        ))}
        <p className="small muted">{t("semcfg_rigor_independent")}</p>
      </fieldset>
      <div className="stack" style={{ gap: 8 }}>
        <strong>{t("semcfg_budget")}</strong>
        <div style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))" }}>
          <NumberField label={t("semcfg_max_calls")} value={choices.maxCalls} placeholder={String(rigor?.defaultCalls ?? options.settings.limits?.maxCalls ?? "")} onChange={(maxCalls) => set({ maxCalls })} hint={t("semcfg_max_calls_hint")} testId="semcfg-max-calls" />
          <NumberField label={t("semcfg_max_tokens")} value={choices.maxTokens} placeholder={t("semcfg_no_limit")} onChange={(maxTokens) => set({ maxTokens })} />
        </div>
      </div>
      <div className="stack" style={{ gap: 8 }}>
        <strong>{t("semcfg_context")}</strong>
        <div role="radiogroup" aria-label={t("semcfg_context_policy")} className="row wrap" style={{ gap: 16 }}>
          {(["strict", "bounded"] as const).map((policy) => (
            <label key={policy} className="row" style={{ gap: 8 }}>
              <input type="radio" name="semcfg-policy" value={policy} checked={choices.contextPolicy === policy} onChange={() => set({ contextPolicy: policy })} />
              <span>
                <strong>{t(`semcfg_policy_${policy}`)}</strong>
                <span className="muted small"> · {t(`semcfg_policy_${policy}_hint`)}</span>
              </span>
            </label>
          ))}
        </div>
        <div style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}>
          <NumberField label={t("semcfg_max_files")} value={choices.maxFiles} placeholder={String(limits.maxFiles.default)} onChange={(maxFiles) => set({ maxFiles })} />
          <NumberField label={t("semcfg_max_depth")} value={choices.maxDepth} placeholder={String(limits.maxDepth.default)} onChange={(maxDepth) => set({ maxDepth })} />
          <NumberField label={t("semcfg_max_bytes")} value={choices.maxBytes} placeholder={String(limits.maxBytes.default)} onChange={(maxBytes) => set({ maxBytes })} />
        </div>
      </div>
      <RunOptionsField specs={options.runOptions ?? []} chosen={choices.options ?? {}} onChange={(next) => set({ options: next })} />
    </div>
  );
}
