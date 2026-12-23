import { useMemo, useState } from "react";
import { yamlHref } from "../../../forms/derived/api";
import { api, ApiError } from "../../../api";
import { ErrorNotice, Loading, Pill, useAsync, Spinner } from "../../../components/common";
import { formatNumber } from "../../../components/format";
import { Icon } from "../../../components/icons";
import { useToast } from "../../../components/Toast";
import { FormRenderer } from "../../../forms/FormRenderer";
import { useFieldProblems } from "../../../forms/problems";
import { intentsOf, withPending, type FieldView, type FormView, type Pending } from "../../../forms/model";
import { t, tOr } from "../../../i18n";
import { runOptionLabel, runOptionValueLabel } from "../../semantic-config/RunChoicesForm";
import { PROVIDER_STEP_HREF } from "../../semantic-setup/provider-model";
import { ProviderName } from "../../../components/brand-icons";

type Origin = "project" | "user" | "default" | "unset";
interface FieldValue {
  value: string | null;
  origin: Origin;
}

interface SemanticField {
  id: string;
  path: string[];
  documentPath: string;
  widget: "boolean" | "provider" | "text" | "select" | "number";
  schema: Record<string, any>;
  state: "set" | "inherited" | "unrecognized";
  value?: unknown;
  problems: string[];
}

interface SemanticForm {
  file: string;
  section: string[];
  exists: boolean;
  revision: string | null;
  available: boolean;
  unavailable: { code: string; message: string } | null;
  editable: boolean;
  locked: { reason: "governed"; policy: string } | null;
  fields: SemanticField[];
  providers: Array<{ name: string; kind: "http" | "cli" | "connection" | "other" }>;
  advanced: string[];
  docs: { pt: string; en: string };
}

interface SemanticInfo {
  state: "off" | "configured" | "invalid";
  provider: string | null;
  model: string | null;
  problems: string[];
  effective: { kind: string; baseUrl: FieldValue; model: FieldValue; apiKeyEnv: FieldValue } | null;
  limits: { timeoutSeconds: number; maxCalls: number } | null;
  cost: { reported: boolean; perCall: number | null };
  configFile: string;
  configKey: string;
  form: SemanticForm;
}

const TONE: Record<SemanticInfo["state"], "green" | "gold" | "red" | undefined> = { off: undefined, configured: "green", invalid: "red" };

/** Where each field of the card sits: the common group (what most projects set) or the advanced one. */
const LAYOUT: Record<string, { group: "common" | "advanced"; section: string; order: number }> = {
  enabled: { group: "common", section: "provider", order: 1 },
  provider: { group: "common", section: "provider", order: 2 },
  model: { group: "common", section: "provider", order: 3 },
  timeoutSeconds: { group: "common", section: "limits", order: 4 },
  maxCalls: { group: "common", section: "limits", order: 5 },
  baseUrl: { group: "advanced", section: "gateway", order: 6 },
};
const DEFAULTS: Record<string, unknown> = { enabled: true, timeoutSeconds: 120, maxCalls: 4 };
const UNITS: Record<string, string> = { timeoutSeconds: "semantic_unit_seconds" };

/**
 * The fields of the card as the forms engine shows them (FormRenderer): the server sends the state of each field in the
 * file (set, inherited, unrecognized) and the card adds the labels; the provider is a choice among the providers and the
 * connections of the user's preferences. An inherited model or base URL shows the value in effect and where it comes from.
 */
function formViewOf(info: SemanticInfo): FormView {
  const form = info.form;
  const inherited = (v: FieldValue | undefined): string | undefined => (v?.value && v.origin !== "project" ? `${v.value} (${t(`semantic_origin_${v.origin}`)})` : undefined);
  const fields: FieldView[] = form.fields.map((f) => {
    // A saved run option (defaults.<id>): the project's default of that option, labeled with the option's own words.
    const option = f.path.length === 2 && f.path[0] === "defaults" ? (f.path[1] as string) : null;
    if (option !== null) {
      return {
        id: f.id,
        path: f.path,
        documentPath: f.documentPath,
        label: runOptionLabel(option),
        help: tOr(`semopt_${option}_help`, t("semopt_card_help")),
        group: "common" as const,
        section: "options",
        widget: "select" as const,
        order: 50,
        unit: null,
        example: null,
        ordered: false,
        schema: f.schema,
        state: f.state,
        ...(f.state !== "inherited" ? { value: f.value } : {}),
        problems: f.problems,
        position: null,
      };
    }
    const layout = LAYOUT[f.id] ?? { group: "advanced" as const, section: "gateway", order: 99 };
    const schema = f.widget === "provider" ? { type: "string", enum: form.providers.map((p) => p.name) } : f.schema;
    const effective = f.id === "model" ? inherited(info.effective?.model) : f.id === "baseUrl" ? inherited(info.effective?.baseUrl) : undefined;
    const fallback = DEFAULTS[f.id] ?? effective;
    return {
      id: f.id,
      path: f.path,
      documentPath: f.documentPath,
      label: t(`semantic_f_${f.id}`),
      help: t(`semantic_h_${f.id}`),
      group: layout.group,
      section: layout.section,
      widget: f.widget === "provider" ? "select" : f.widget,
      order: layout.order,
      unit: UNITS[f.id] ? t(UNITS[f.id] as string) : null,
      example: null,
      ordered: false,
      schema,
      state: f.state,
      ...(f.state !== "inherited" ? { value: f.value } : {}),
      ...(fallback !== undefined ? { defaultValue: fallback } : {}),
      problems: f.problems,
      position: null,
    };
  });
  return {
    form: { id: "semantic-gate", adapter: "semantic-gate", title: t("semantic_title") },
    instance: "semantic-gate",
    binding: "jgates.yml",
    document: { relPath: form.file, format: "yaml", exists: form.exists, state: form.editable ? "editable" : "read-only", sharedWith: [] },
    revision: form.revision,
    section: form.section,
    available: form.available,
    unavailable: form.unavailable ? { ...form.unavailable, position: null } : null,
    editable: form.editable,
    sections: [
      ...["provider", "limits", "gateway"].map((id) => ({ id, label: t(`semantic_s_${id}`) })),
      ...(fields.some((f) => f.section === "options") ? [{ id: "options", label: t("semopt_card_section") }] : []),
    ],
    fields,
    unsupported: [],
  };
}

/** The form of the card: the forms engine over jgates.yml > extensions.semantic-gate, saved with the revision read. */
function SemanticForm({ info, onSaved, onClose }: { info: SemanticInfo; onSaved: () => void; onClose: () => void }) {
  const toast = useToast();
  const view = useMemo(() => formViewOf(info), [info]);
  const [pending, setPending] = useState<Map<string, Pending>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const problems = useFieldProblems();
  const conflict = error instanceof ApiError && error.code === "REVISION_CONFLICT";
  const connections = info.form.providers.filter((p) => p.kind === "connection").map((p) => p.name);

  const save = async () => {
    if (problems.problem !== null) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ save: { status: "saved" | "unchanged" } }>("PUT", "/api/config/semantic", { expectedRevision: info.form.revision, intents: intentsOf(pending) });
      toast(r.save.status === "saved" ? t("semantic_saved", { file: info.form.file }) : t("semantic_unchanged"), r.save.status === "saved" ? "ok" : "info");
      setPending(new Map());
      onSaved();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="stack"
      aria-label={t("semantic_form_label")}
      data-testid="semantic-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <p className="small muted">{t("semantic_form_lead", { file: info.form.file, key: info.form.section.join(".") })}</p>
      <p className="small muted" data-testid="semantic-connections">
        {connections.length > 0 ? t("semantic_connections", { names: connections.join(", ") }) : t("semantic_connections_none")} <a href="#/semantic/providers">{t("semantic_providers_link")}</a>
      </p>
      <FormRenderer view={view} pending={pending} query="" readOnly={busy || conflict} onPending={(field, next) => setPending((p) => withPending(p, field, next))} openAt={(line) => (window.location.hash = `${yamlHref(info.form.file, info.form.section.join("."))}${line ? `&line=${line}` : ""}`)} onProblem={problems.report} resetKey={problems.resetKey} />
      <div className="notice" data-testid="semantic-advanced">
        <Icon name="info" />
        <p className="small">
          {t("semantic_advanced", { keys: info.form.advanced.length > 0 ? info.form.advanced.join(", ") : t("semantic_advanced_none") })} <code>{info.form.docs.pt}</code> <span className="muted">({info.form.docs.en})</span>
        </p>
      </div>
      {error ? <ErrorNotice error={error} {...(conflict ? { onRetry: onSaved } : {})} /> : null}
      <div className="edit-bar">
        <span className="small" role="status">
          {pending.size === 0 ? t("semantic_pending_none") : t(pending.size === 1 ? "semantic_pending_one" : "semantic_pending", { count: pending.size })}
        </span>
        <div className="row wrap">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            {t("semantic_close_form")}
          </button>
          <button type="button" className="btn" disabled={busy || (pending.size === 0 && problems.problem === null)} onClick={() => (setPending(new Map()), problems.reset())}>
            {t("semantic_discard")}
          </button>
          <button type="submit" className="btn primary" disabled={busy || pending.size === 0 || conflict || problems.problem !== null} title={problems.problem ?? undefined}>
            {busy ? <Spinner /> : <Icon name="check" />}
            {busy ? t("semantic_saving") : t("semantic_save", { file: info.form.file })}
          </button>
        </div>
      </div>
    </form>
  );
}

function Effective({ label, field }: { label: string; field: FieldValue | undefined }) {
  if (!field || field.value === null) return null;
  return (
    <>
      <dt>{label}</dt>
      <dd>
        <code>{field.value}</code> <span className="muted">({t(`semantic_origin_${field.origin}`)})</span>
      </dd>
    </>
  );
}

/** Card of the optional semantic gate in the Ferramentas tab: off by default; the essential fields are edited in place. */
export function SemanticCard() {
  const [tick, setTick] = useState(0);
  const [editing, setEditing] = useState(false);
  const info = useAsync(() => api<SemanticInfo>("GET", "/api/semantic"), `semantic-card:${tick}`);
  if (info.loading && !info.data) return <Loading />;
  if (info.error || !info.data) return <ErrorNotice error={info.error} onRetry={info.reload} />;
  const d = info.data;
  const form = d.form;
  return (
    <section className="card stack" aria-labelledby="semantic-title" data-testid="semantic-card">
      <div className="between wrap">
        <h2 id="semantic-title" className="row">
          <Icon name="sliders" />
          {t("semantic_title")}
        </h2>
        <span data-testid="semantic-state">
          <Pill {...(TONE[d.state] ? { tone: TONE[d.state] } : {})}>{t(`semantic_state_${d.state}`)}</Pill>
        </span>
      </div>
      <p className="small">{t("semantic_lead")}</p>
      <p className="small">{d.state === "off" ? t("semantic_off_hint", { key: d.configKey, file: d.configFile }) : t("semantic_configured_hint")}</p>
      {d.problems.length > 0 ? (
        <div className="notice warn" role="status">
          <Icon name="alert" />
          <div>
            <strong>{t("semantic_problems")}</strong>
            <ul>
              {d.problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
      <dl className="kv">
        <dt>{t("semantic_provider")}</dt>
        <dd data-testid="semantic-provider">{d.provider ? <ProviderName provider={d.provider} /> : t("semantic_not_set")}</dd>
        <dt>{t("semantic_model")}</dt>
        <dd data-testid="semantic-model">
          {d.model ?? t("semantic_not_set")} {d.effective?.model.value ? <span className="muted">({t(`semantic_origin_${d.effective.model.origin}`)})</span> : null}
        </dd>
        <Effective label={t("semantic_base_url")} field={d.effective?.baseUrl} />
        <Effective label={t("semantic_key_name")} field={d.effective?.apiKeyEnv} />
        {d.limits ? (
          <>
            <dt>{t("semantic_limits")}</dt>
            <dd>{t("semantic_limits_value", { seconds: d.limits.timeoutSeconds, calls: d.limits.maxCalls })}</dd>
          </>
        ) : null}
        <dt>{t("semantic_cost")}</dt>
        <dd>{d.cost.reported ? t("semantic_cost_reported", { value: formatNumber(d.cost.perCall ?? 0, 6) }) : t("semantic_cost_unknown")}</dd>
        {/* The project's default of each saved run option, as written in jgates.yml (a value the form does not accept too). */}
        {form.fields.filter((f) => f.path[0] === "defaults" && f.state !== "inherited").map((f) => {
          const option = String(f.path[1]);
          return (
            <div key={f.id} style={{ display: "contents" }}>
              <dt>{runOptionLabel(option)}</dt>
              <dd data-testid={`semantic-option-${option}`} data-value={String(f.value)}>
                {typeof f.value === "string" ? runOptionValueLabel(option, f.value) : String(f.value)} <span className="muted">({t("semopt_origin_project")})</span>
              </dd>
            </div>
          );
        })}
      </dl>
      {form.locked ? (
        <div className="notice warn" role="status" data-testid="semantic-locked">
          <Icon name="lock" />
          <p className="small">{t("semantic_locked", { policy: form.locked.policy })}</p>
        </div>
      ) : !form.available ? (
        <div className="notice warn" role="status" data-testid="semantic-unavailable">
          <Icon name="alert" />
          <p className="small">{form.unavailable?.message}</p>
        </div>
      ) : editing ? (
        <SemanticForm
          key={form.revision ?? "none"}
          info={d}
          onClose={() => setEditing(false)}
          onSaved={() => setTick((n) => n + 1)}
        />
      ) : (
        <div className="row wrap">
          {d.provider === null ? (
            <a className="btn" href={PROVIDER_STEP_HREF} data-testid="semantic-choose-provider">
              <Icon name="play" />
              {t("semantic_choose_provider")}
            </a>
          ) : null}
          <button type="button" className="btn" data-testid="semantic-edit" onClick={() => setEditing(true)}>
            <Icon name="settings" />
            {t("semantic_edit")}
          </button>
          <a className="btn" href="#/semantic/providers">
            <Icon name="lock" />
            {t("semantic_providers_link")}
          </a>
        </div>
      )}
    </section>
  );
}
