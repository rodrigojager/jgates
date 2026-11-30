import { useState } from "react";
import { ApiError, SessionLostError, api } from "../../api";
import { Dialog, ErrorNotice, Loading, Pill, Spinner, Updating, useAsync } from "../../components/common";
import { DiffView } from "../../components/DiffView";
import { Icon } from "../../components/icons";
import { ActionBar, IconButton, PageHeader } from "../../components/page";
import { LockedField } from "../../components/LockedField";
import { OriginLine, type OriginRef, type SaveTarget } from "../../components/origin";
import { useToast } from "../../components/Toast";
import { useReviewedSave } from "../../components/reviewed-save";
import { t, tOr } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { ConfigDiagnostics, type ConfigDiagnostic } from "../config-profiles/diagnostics";
import "../../forms/derived/derived.css";
import "./config-execution.css";

// Configuração > Execução. Concurrency, network, fail-fast, advisory data age, extension images, trust and budgets: policy
// of the repository (execution.* in jgates.yml), never a personal preference. Every control edits a draft; one "Revisar e
// salvar" shows the diff of jgates.yml and writes all the changes at once. The retention of runs is per user and lives in
// Armazenamento.
export const screen: ScreenMeta = { id: "config-execution", path: "/config/execution", area: "config", navLabel: "cfe_nav", navPath: "/config/execution", order: 43, icon: "settings" };

type Value = string | number | boolean | null;

interface Field {
  key: string;
  kind: "enum" | "integer" | "boolean";
  options: string[] | null;
  presets: number[] | null;
  unit: "seconds" | "days" | "megabytes" | null;
  applied: boolean;
  value: Value;
  /** The value the engine uses when nothing is set. */
  default: Value;
  explicit: boolean;
  inheritedConcurrency?: number | null;
  origin: OriginRef;
  saveTo: SaveTarget;
}

interface View {
  mode: "local" | "governed";
  governed: { policy: string } | null;
  file: string;
  revision: string | null;
  fields: Field[];
  /** Problems of the configuration files (file, key, line); the values above are what the files hold. */
  diagnostics?: ConfigDiagnostic[];
}

interface Preview {
  changed: boolean;
  diff: string;
  revision: string;
}

const GROUPS: Array<{ id: string; keys: string[] }> = [
  { id: "run", keys: ["concurrency", "network", "failFast", "timeoutSeconds"] },
  { id: "ci", keys: ["dataMaxAgeDays", "extensionImage", "trustSelfReported"] },
  { id: "budgets", keys: ["budgets.totalSeconds", "budgets.memoryMegabytes", "budgets.processes", "budgets.logMegabytes"] },
];

const OTHER = "__other__";
const UNSET = "__unset__";
const MAX_NUMBER = 10_000_000;
const enteredNumber = (text: string): number | undefined => {
  const n = Number(text);
  return Number.isInteger(n) && n >= 1 && n <= MAX_NUMBER ? n : undefined;
};

function unsetLabel(field: Field): string {
  if (field.key === "concurrency") {
    return field.inheritedConcurrency == null ? t("cfe_automatic") : t("cfe_inherited_value", { n: field.inheritedConcurrency });
  }
  return typeof field.default === "number" ? t("cfe_inherited_default", { value: amount(field, field.default) }) : t("cfe_unset");
}

function currentValue(field: Field): Value {
  return field.kind === "integer" && !field.explicit && (field.key === "concurrency" || field.origin.layer === "defaults") ? null : field.value;
}

function amount(field: Field, n: number): string {
  if (field.unit === "seconds") return t("cfe_unit_seconds", { n });
  if (field.unit === "days") return t("cfe_unit_days", { n });
  if (field.unit === "megabytes") return t("cfe_unit_megabytes", { n });
  return String(n);
}

function show(field: Field, value: Value): string {
  if (value === null || value === undefined) return field.kind === "integer" ? unsetLabel(field) : t("cfe_unset_choice");
  if (field.kind === "boolean") return t(value ? "cfe_on" : "cfe_off");
  if (field.kind === "enum") return tOr(`cfe_opt_${field.key}_${value}`, String(value));
  return typeof value === "number" ? amount(field, value) : String(value);
}

function Switch({ id, labelId, helpId, checked, disabled, onChange }: { id: string; labelId: string; helpId: string; checked: boolean; disabled: boolean; onChange: (next: boolean) => void }) {
  return (
    <div className="row df-switch-row">
      <button id={id} type="button" role="switch" className="df-switch" aria-checked={checked} aria-labelledby={labelId} aria-describedby={helpId} disabled={disabled} onClick={() => onChange(!checked)}>
        <span className="df-switch-knob" aria-hidden="true" />
      </button>
      <span className="small" aria-hidden="true">
        {t(checked ? "cfe_on" : "cfe_off")}
      </span>
    </div>
  );
}

/** A duration, size or count: presets plus "Outro valor", and "Sem limite" where the setting has no default. */
function NumberControl({ field, id, labelId, helpId, label, value, raw, onRaw, onChange }: { field: Field; id: string; labelId: string; helpId: string; label: string; value: Value; raw: string | undefined; onRaw: (text: string | undefined) => void; onChange: (next: number | null) => void }) {
  const current = typeof value === "number" ? value : null;
  const presets = field.presets ?? [];
  const choices = current !== null && !presets.includes(current) ? [...presets, current].sort((a, b) => a - b) : presets;
  const typing = raw !== undefined;
  const text = raw ?? (current === null ? "" : String(current));
  const problem = typing && enteredNumber(text) === undefined ? t("cfe_number_invalid") : null;
  const box = (
    <input
      id={presets.length > 0 ? `${id}-other` : id}
      type="number"
      inputMode="numeric"
      min={1}
      max={MAX_NUMBER}
      className="input number"
      value={text}
      autoFocus={presets.length > 0}
      aria-label={presets.length > 0 ? t("cfe_other_of", { name: label }) : undefined}
      aria-labelledby={presets.length > 0 ? undefined : labelId}
      aria-describedby={helpId}
      aria-invalid={problem ? true : undefined}
      data-free-text="number"
      onChange={(e) => {
        const next = e.target.value;
        onRaw(next);
        const n = enteredNumber(next);
        if (n !== undefined) onChange(n);
      }}
    />
  );
  if (presets.length === 0) {
    return (
      <div className="stack tight">
        {box}
        {problem ? (
          <span className="small field-problem" role="alert">
            {problem}
          </span>
        ) : null}
      </div>
    );
  }
  return (
    <div className="stack tight">
      <select
        id={id}
        className="input"
        value={typing ? OTHER : current === null ? UNSET : String(current)}
        aria-labelledby={labelId}
        aria-describedby={helpId}
        onChange={(e) => {
          if (e.target.value === OTHER) {
            onRaw(current === null ? "" : String(current));
            return;
          }
          onRaw(undefined);
          onChange(e.target.value === UNSET ? null : Number(e.target.value));
        }}
      >
        <option value={UNSET}>{unsetLabel(field)}</option>
        {choices.map((n) => (
          <option key={n} value={String(n)}>
            {amount(field, n)}
          </option>
        ))}
        <option value={OTHER}>{t("cfe_other_value")}</option>
      </select>
      {typing ? (
        <div className="row wrap">
          {box}
          <button type="button" className="btn" onClick={() => onRaw(undefined)}>
            <Icon name="list" /> {t("cfe_back_to_list")}
          </button>
        </div>
      ) : null}
      {problem ? (
        <span className="small field-problem" role="alert">
          {problem}
        </span>
      ) : null}
    </div>
  );
}

function Choice({ field, id, labelId, helpId, value, disabled, onChange }: { field: Field; id: string; labelId: string; helpId: string; value: Value; disabled: boolean; onChange: (next: string | null) => void }) {
  const options = [...(field.default === null ? [UNSET] : []), ...(field.options ?? [])];
  const text = (o: string) => (o === UNSET ? t("cfe_unset_choice") : tOr(`cfe_opt_${field.key}_${o}`, o));
  const chosen = value === null || value === undefined ? UNSET : String(value);
  return (
    <div className="row wrap df-radios" role="radiogroup" id={id} aria-labelledby={labelId} aria-describedby={helpId}>
      {options.map((o) => (
        <label key={o} className="row choice df-choice">
          <input type="radio" name={id} value={o} checked={chosen === o} disabled={disabled} onChange={() => onChange(o === UNSET ? null : o)} />
          {text(o)}
        </label>
      ))}
    </div>
  );
}

function FieldRow({ field, locked, draft, raw, onRaw, onChange }: { field: Field; locked: string | null; draft: Map<string, Value>; raw: string | undefined; onRaw: (text: string | undefined) => void; onChange: (field: Field, next: Value) => void }) {
  const label = t(`cfe_f_${field.key}`);
  const id = `cfe-${field.key}`;
  const labelId = `${id}-label`;
  const helpId = `${id}-help`;
  const pending = draft.has(field.key);
  const current = currentValue(field);
  const next = draft.get(field.key);
  const value = pending ? next ?? (field.kind === "integer" ? null : field.default) : current;
  if (locked) {
    return (
      <div data-field={field.key}>
        <LockedField label={label} value={show(field, current)} reason={locked} />
      </div>
    );
  }
  return (
    <div className={`field${pending ? " changed" : ""}`} data-field={field.key} data-pending={pending ? "true" : undefined} {...(field.applied ? {} : { "data-control-unavailable": t("cfe_not_applied") })}>
      <div className="row wrap">
        <label id={labelId} htmlFor={id} className="field-label">
          {label}
        </label>
        {pending ? <Pill tone="gold">{t("cfe_pending")}</Pill> : null}
        {!field.applied ? <Pill>{t("cfe_not_applied")}</Pill> : null}
      </div>
      <p className="small muted" id={helpId}>
        {t(`cfe_h_${field.key}`)}
      </p>
      {field.kind === "boolean" ? (
        <Switch id={id} labelId={labelId} helpId={helpId} checked={value === true} disabled={false} onChange={(next) => onChange(field, next)} />
      ) : field.kind === "enum" ? (
        <Choice field={field} id={id} labelId={labelId} helpId={helpId} value={value} disabled={false} onChange={(next) => onChange(field, next)} />
      ) : (
        <NumberControl key={`${field.key}:${String(field.value)}`} field={field} id={id} labelId={labelId} helpId={helpId} label={label} value={value} raw={raw} onRaw={onRaw} onChange={(next) => onChange(field, next)} />
      )}
      <div className="row wrap">
        {field.explicit && !pending && (field.key === "concurrency" || field.value !== field.default) ? (
          <button type="button" className="btn" aria-label={t("cfe_reset_aria", { name: label })} onClick={() => { onRaw(undefined); onChange(field, null); }}>
            <Icon name="refresh" /> {t("cfe_reset")}
          </button>
        ) : null}
      </div>
      <OriginLine origin={field.origin} saveTo={field.saveTo} />
    </div>
  );
}

export default function ConfigExecutionScreen() {
  const toast = useToast();
  const view = useAsync<View>(() => api("GET", "/api/config/execution"), "execution");
  const [draft, setDraft] = useState<Map<string, Value>>(new Map());
  const [raw, setRaw] = useState<Map<string, string>>(new Map());
  const [dialog, setDialog] = useState<{ error: unknown; busy: "preview" | "save" | null } | null>(null);
  const payload = { file: view.data?.file ?? "jgates.yml", revision: view.data?.revision ?? null, changes: Object.fromEntries(draft), raw: Object.fromEntries(raw) };
  const { reviewed, review, clear } = useReviewedSave<typeof payload, Preview>(payload);
  const invalid = [...raw.values()].some((text) => enteredNumber(text) === undefined);
  const discard = () => {
    setRaw(new Map());
    setDraft(new Map());
    clear();
  };
  const closeReview = () => {
    clear();
    setDialog(null);
  };

  if (view.error && !view.data) return <ErrorNotice error={view.error} onRetry={view.reload} />;
  if (!view.data) return <Loading />;
  const v = view.data;
  const locked = v.mode === "governed" ? t("cfe_governed_reason", { policy: v.governed?.policy ?? "" }) : null;

  // A change that brings a field back to what it already holds is no change.
  const change = (field: Field, next: Value) => {
    setDraft((prev) => {
      const map = new Map(prev);
      const same = next === null ? !field.explicit : next === currentValue(field);
      if (same) map.delete(field.key);
      else map.set(field.key, next);
      return map;
    });
  };
  const changeRaw = (key: string, text: string | undefined) => {
    setRaw((prev) => {
      const map = new Map(prev);
      if (text === undefined) map.delete(key);
      else map.set(key, text);
      return map;
    });
  };

  const openReview = async () => {
    if (invalid || draft.size === 0) return;
    setDialog({ error: null, busy: "preview" });
    try {
      await review(({ changes }) => api("POST", "/api/config/execution/preview", { changes }));
      setDialog((current) => current && { error: null, busy: null });
    } catch (error) {
      setDialog((current) => current && { error, busy: null });
    }
  };

  const save = async () => {
    if (invalid || !reviewed?.preview.changed) return;
    setDialog({ busy: "save", error: null });
    try {
      const { changes } = reviewed.payload;
      // The answer is the same payload as the GET: the screen takes it instead of asking again.
      const answer = await api<View>("PUT", "/api/config/execution", { expectedRevision: reviewed.preview.revision, changes });
      toast(t("cfe_saved", { count: Object.keys(changes).length }), "ok");
      discard();
      closeReview();
      if (answer?.fields) view.prime(answer);
      else view.reload();
    } catch (error) {
      if (error instanceof SessionLostError) clear();
      setDialog({ error, busy: null });
    }
  };

  const conflict = dialog?.error instanceof ApiError && dialog.error.code === "REVISION_CONFLICT";
  const preview = reviewed?.preview;

  return (
    <div className="stack" aria-busy={view.reloading}>
      <PageHeader icon="play" title={t("cfe_title")} purpose={t("cfe_lead")} actions={<IconButton icon="back" label={t("nav_rules")} href="#/config" />}>
        <Updating active={view.reloading} />
      </PageHeader>
      {/* A key written by hand that the schema refuses (in any file): the values are still those the files hold. */}
      {(v.diagnostics ?? []).length > 0 ? <ConfigDiagnostics readable diagnostics={v.diagnostics ?? []} onRetry={view.reload} /> : null}
      {locked ? (
        <div className="notice warn" role="status" data-testid="governed-note">
          <Icon name="lock" />
          <p className="small">{locked}</p>
        </div>
      ) : null}

      {GROUPS.map((group) => (
        <section key={group.id} className="card pad stack" aria-labelledby={`cfe-${group.id}-title`}>
          <h2 id={`cfe-${group.id}-title`}>{t(`cfe_group_${group.id}`)}</h2>
          {group.id === "ci" ? <p className="small muted">{t("cfe_group_ci_lead")}</p> : null}
          {group.keys.map((key) => {
            const field = v.fields.find((f) => f.key === key);
            return field ? <FieldRow key={`${key}:${v.revision}`} field={field} locked={locked} draft={draft} raw={raw.get(key)} onRaw={(text) => changeRaw(key, text)} onChange={change} /> : null;
          })}
        </section>
      ))}

      {!locked ? (
        <div className="cfe-actions" role="group" aria-label={t("cfe_actions")}>
          <ActionBar
            secondary={
              <button type="button" className="btn" disabled={draft.size === 0 && raw.size === 0} title={draft.size === 0 && raw.size === 0 ? t("nothing_changed") : undefined} onClick={discard}>
                <Icon name="back" /> {t("cfe_discard")}
              </button>
            }
            primary={
              <button type="button" className="btn primary" disabled={draft.size === 0 || invalid || dialog !== null} title={invalid ? t("reason_fix_errors") : draft.size === 0 ? t("nothing_changed") : undefined} onClick={() => void openReview()}>
                <Icon name="eye" /> {t("cfe_review", { count: draft.size })}
              </button>
            }
          />
        </div>
      ) : null}

      <div className="notice ok">
        <Icon name="info" />
        <p className="small">
          {t("cfe_retention_note")} <a href="#/preferences/storage">{t("cfe_retention_link")}</a>
        </p>
      </div>

      {dialog ? (
        <Dialog title={t("cfe_review_title")} onClose={closeReview} keepOpen={dialog.busy !== null} wide>
          <div className="stack" data-testid="cfe-review">
            <p className="small">{t("cfe_review_lead", { file: "jgates.yml" })}</p>
            {dialog.busy === "preview" ? <Loading /> : null}
            {preview?.changed ? <DiffView diff={preview.diff} /> : !dialog.busy && !dialog.error ? <p className="notice" role="status">{t(preview ? "cfe_review_unchanged" : "cfe_review_again")}</p> : null}
            {conflict ? (
              <div className="notice warn" role="alert">
                <Icon name="alert" />
                <div className="stack tight">
                  <p className="small">{t("cfe_conflict")}</p>
                  <div>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        closeReview();
                        discard();
                        view.reload();
                      }}
                    >
                      <Icon name="refresh" />
                      {t("cfe_conflict_reload")}
                    </button>
                  </div>
                </div>
              </div>
            ) : dialog.error ? (
              <ErrorNotice error={dialog.error} onRetry={dialog.error instanceof SessionLostError ? openReview : undefined} />
            ) : null}
            <div className="row wrap">
              <button type="button" className="btn primary" disabled={!preview?.changed || invalid || dialog.busy !== null || conflict} onClick={() => void save()}>
                {dialog.busy === "save" ? <Spinner /> : <Icon name="check" />}
                {t("save")}
              </button>
              <button type="button" className="btn" disabled={dialog.busy !== null} onClick={closeReview}>
                <Icon name="x" /> {t("cancel")}
              </button>
            </div>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}
