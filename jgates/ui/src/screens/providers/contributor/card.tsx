// Reviews as a contributor (GET/PUT /api/contributor/settings): the provider, model and limits a Contributor review
// uses in a repository that has no AI-review settings of its own. Kept in the user's preferences, never in a project;
// a project with its own settings keeps using them. The CLI equivalent is `jgates providers contributor`.
import { useEffect, useId, useRef, useState } from "react";
import { api, ApiError } from "../../../api";
import { ErrorNotice, Loading, useAsync } from "../../../components/common";
import { Icon } from "../../../components/icons";
import { useToast } from "../../../components/Toast";
import { t } from "../../../i18n";
import { keepTyped } from "../model";

interface ContributorView {
  preference: { provider: string; model: string | null; reasoningEffort: string | null; timeoutSeconds: number | null; maxCalls: number | null } | null;
  problems: string[];
  blocked: boolean;
  writable: boolean;
  revision: string | null;
}

interface Draft {
  provider: string;
  model: string;
  maxCalls: string;
  timeoutSeconds: string;
}

const draftOf = (p: ContributorView["preference"]): Draft => ({ provider: p?.provider ?? "", model: p?.model ?? "", maxCalls: p?.maxCalls != null ? String(p.maxCalls) : "", timeoutSeconds: p?.timeoutSeconds != null ? String(p.timeoutSeconds) : "" });

const limitOf = (text: string): number | null | "bad" => {
  const v = text.trim();
  if (v === "") return null;
  return /^[1-9][0-9]{0,5}$/.test(v) ? Number(v) : "bad";
};

/** `onChanged`: the preferences file was written, or has to be read again; the provider cards above write the same file. */
export function ContributorSettings({ providers, tick, onChanged }: { providers: string[]; tick: number; onChanged: () => void }) {
  const id = useId();
  const toast = useToast();
  const data = useAsync(() => api<ContributorView>("GET", "/api/contributor/settings"), `contributor:${tick}`);
  const [draft, setDraft] = useState<Draft>(() => draftOf(null));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const p = data.data?.preference ?? null;
  // What the fields showed when they were last read (or saved): what is typed since then stays when they are read again.
  const read = useRef(draft);
  useEffect(() => {
    const before = read.current;
    const now = draftOf(p);
    read.current = now;
    setDraft((typed) => keepTyped(typed, before, now));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p?.provider, p?.model, p?.maxCalls, p?.timeoutSeconds]);

  if (data.error) return <ErrorNotice error={data.error} onRetry={data.reload} />;
  if (!data.data) return <Loading />;
  const view = data.data;
  const maxCalls = limitOf(draft.maxCalls);
  const timeout = limitOf(draft.timeoutSeconds);
  const problem = draft.provider === "" ? t("pkc_needs_provider") : maxCalls === "bad" || timeout === "bad" ? t("pkc_bad_limit") : null;

  const save = async (remove: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const body = remove
        ? { expectedRevision: view.revision, provider: null }
        : { expectedRevision: view.revision, provider: draft.provider, model: draft.model.trim() === "" ? null : draft.model.trim(), maxCalls, timeoutSeconds: timeout };
      await api("PUT", "/api/contributor/settings", body);
      toast(t(remove ? "pkc_removed" : "pkc_saved"), "ok");
      read.current = draft;
      onChanged();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const locked = !view.writable;
  return (
    <div className="card flat stack" data-testid="contributor-settings" data-set={p !== null}>
      <p className="small" data-testid="contributor-settings-state">
        {view.blocked ? t("pkc_blocked") : p ? t("pkc_state_set", { provider: p.provider, model: p.model ?? t("pkc_default_model") }) : t("pkc_state_none")}
      </p>
      {view.problems.length > 0 ? (
        <div className="notice warn" role="status">
          <Icon name="alert" />
          <ul className="small" style={{ margin: 0 }}>
            {view.problems.map((x) => (
              <li key={x} style={{ overflowWrap: "anywhere" }}>
                {x}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="stack" style={{ gap: 8 }}>
        <label className="stack tight" htmlFor={`${id}-provider`}>
          <span>{t("pkc_provider")}</span>
          <select id={`${id}-provider`} data-testid="contributor-provider" value={draft.provider} disabled={locked || busy} onChange={(e) => setDraft({ ...draft, provider: e.target.value })}>
            <option value="">{t("pkc_provider_choose")}</option>
            {providers.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className="stack tight" htmlFor={`${id}-model`}>
          <span>{t("pkc_model")}</span>
          <input id={`${id}-model`} data-testid="contributor-model" value={draft.model} disabled={locked || busy} placeholder={t("pkc_default_model")} onChange={(e) => setDraft({ ...draft, model: e.target.value })} />
        </label>
        <label className="stack tight" htmlFor={`${id}-calls`}>
          <span>{t("pkc_max_calls")}</span>
          <input id={`${id}-calls`} data-testid="contributor-max-calls" inputMode="numeric" value={draft.maxCalls} disabled={locked || busy} placeholder={t("pkc_default_limit")} onChange={(e) => setDraft({ ...draft, maxCalls: e.target.value })} />
        </label>
        <label className="stack tight" htmlFor={`${id}-timeout`}>
          <span>{t("pkc_timeout")}</span>
          <input id={`${id}-timeout`} data-testid="contributor-timeout" inputMode="numeric" value={draft.timeoutSeconds} disabled={locked || busy} placeholder={t("pkc_default_limit")} onChange={(e) => setDraft({ ...draft, timeoutSeconds: e.target.value })} />
        </label>
      </div>
      {locked ? <p className="small muted">{t("pkc_locked")}</p> : problem ? <p className="small muted" data-testid="contributor-problem">{problem}</p> : null}
      {error ? (
        <div className="row wrap">
          <p className="small" role="alert" style={{ overflowWrap: "anywhere" }}>{error instanceof ApiError ? error.message : String(error)}</p>
          {error instanceof ApiError && error.code === "REVISION_CONFLICT" ? (
            <button
              type="button"
              className="btn"
              data-testid="contributor-reload"
              onClick={() => {
                setError(null);
                onChanged();
              }}
            >
              <Icon name="refresh" />
              {t("pk_reload")}
            </button>
          ) : null}
        </div>
      ) : null}
      {!locked ? (
        <div className="row wrap" style={{ gap: 8 }}>
          <button type="button" className="btn primary" data-testid="contributor-save" disabled={busy || problem !== null} title={problem ?? undefined} onClick={() => void save(false)}>
            <Icon name="check" />
            {t("pkc_save")}
          </button>
          {p ? (
            <button type="button" className="btn" data-testid="contributor-remove" disabled={busy} onClick={() => void save(true)}>
              <Icon name="trash" />
              {t("pkc_remove")}
            </button>
          ) : null}
        </div>
      ) : null}
      <p className="small muted">{t("pkc_cli")}</p>
    </div>
  );
}
