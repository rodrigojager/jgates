import { useEffect, useRef, useState } from "react";
import { ApiError, api } from "../../api";
import { Dialog, ErrorNotice, Spinner } from "../../components/common";
import { Icon } from "../../components/icons";
import { DerivedForm } from "../../forms/derived/DerivedForm";
import type { DerivedField } from "../../forms/derived/types";
import { useToast } from "../../components/Toast";
import { t } from "../../i18n";
import { reasonText, type Classification } from "./components-tab";
import { lockedControl } from "./lock";

type Mode = "auto" | "explicit" | "report-only";
const discoveryEnabled = (field: DerivedField) => field.path[1] === "enabled";
const MODES: Mode[] = ["auto", "explicit", "report-only"];

export interface Settings {
  file: string;
  exists: boolean;
  revision: string | null;
  text: string;
  mode: Mode;
  include: string[];
  exclude: string[];
  valid: boolean;
  diagnostics: Array<{ message: string }>;
}

interface FileRow {
  path: string;
  rule: string | null;
  leaving: boolean;
  entering: boolean;
}

interface Preview {
  counts: { included: number; excluded: number; ambiguous: number; leaving: number; entering: number };
  truncated: boolean;
  listLimit: number;
  files: { included: FileRow[]; excluded: FileRow[]; ambiguous: FileRow[] };
  unsupported: Classification[];
  /** Languages the bundled JGates Semgrep pack has rules for. */
  packLanguages?: string[];
  conflicting: Classification[];
}

const toLines = (text: string): string[] =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

function ruleText(row: FileRow, group: string): string {
  if (!row.rule) return "";
  if (row.rule === "include") return t("ws_preview_rule", { rule: t("ws_preview_rule_include") });
  if (group === "ambiguous") return t("ws_preview_rule", { rule: reasonText(row.rule) });
  return t("ws_preview_rule", { rule: row.rule });
}

function FileList({ group, rows, total, limit }: { group: "included" | "excluded" | "ambiguous"; rows: FileRow[]; total: number; limit: number }) {
  const titleKey = `ws_preview_${group}`;
  return (
    <section className="stack" aria-labelledby={`ws-files-${group}`} data-testid={`preview-${group}`}>
      <h3 id={`ws-files-${group}`}>
        {t(titleKey)} ({total})
      </h3>
      {rows.length === 0 ? (
        <p className="small">{t("ws_preview_none")}</p>
      ) : (
        <ul className="ws-files" tabIndex={0} aria-labelledby={`ws-files-${group}`}>
          {rows.map((row) => (
            <li key={row.path} data-leaving={row.leaving ? "true" : undefined}>
              <code>{row.path}</code>
              {row.leaving ? <span className="pill red">{t("ws_preview_leaves")}</span> : null}
              {row.entering ? <span className="pill green">{t("ws_preview_enters")}</span> : null}
              <span className="muted" data-testid="file-rule">
                {ruleText(row, group)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {total > rows.length ? <p className="small">{t("ws_preview_more", { limit })}</p> : null}
    </section>
  );
}

export function ScopeTab({
  settings,
  refreshKey,
  locked,
  onChanged,
}: {
  settings: Settings;
  refreshKey: number;
  /** The governed mode: the detection mode and the scope are written to .jgates/workspace.yml, which the server refuses. */
  locked: boolean;
  onChanged: () => void;
}) {
  const toast = useToast();
  // What saves is disabled and described by the notice at the top of the screen. The pattern fields stay editable: the
  // preview they feed only reads (the server leaves it open), so a pattern can still be tried without being saved.
  const lock = lockedControl(locked);
  const [include, setInclude] = useState(settings.include.join("\n"));
  const [exclude, setExclude] = useState(settings.exclude.join("\n"));
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  // The revision a save produced, until the screen has read it back: a change made before that would carry the old one.
  const [awaiting, setAwaiting] = useState<string | null>(null);
  const busy = saving || awaiting !== null;
  const [showYaml, setShowYaml] = useState(false);
  const includeList = toLines(include);
  const excludeList = toLines(exclude);
  // The patterns of the last reading of the file, and those this tab last saved.
  const seen = useRef({ include: settings.include, exclude: settings.exclude });
  const wrote = useRef<{ include: string[]; exclude: string[] } | null>(null);
  const showFile = () => {
    setInclude(settings.include.join("\n"));
    setExclude(settings.exclude.join("\n"));
  };

  // A new revision of the file: fields nobody touched show what it says. Patterns typed and not saved stay when the write
  // was of something else (the mode, a component); when the patterns themselves changed under them, it is a conflict.
  useEffect(() => {
    const samePatterns = (x: { include: string[]; exclude: string[] }) => sameList(x.include, settings.include) && sameList(x.exclude, settings.exclude);
    const before = seen.current;
    seen.current = { include: settings.include, exclude: settings.exclude };
    const untouched = sameList(includeList, before.include) && sameList(excludeList, before.exclude);
    if (untouched || samePatterns({ include: includeList, exclude: excludeList })) {
      showFile();
      setConflict(false);
    } else setConflict(!samePatterns(before) && !(wrote.current !== null && samePatterns(wrote.current)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.revision]);

  const dirty = !sameList(includeList, settings.include) || !sameList(excludeList, settings.exclude);

  // The preview follows what is typed, before anything is saved.
  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(() => {
      api<Preview>("POST", "/api/workspace/preview", { include: includeList, exclude: excludeList }).then(
        (p) => live && (setPreview(p), setError(null)),
        (e) => live && setError(e),
      );
    }, 250);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [include, exclude, settings.revision, settings.mode, refreshKey]);

  const save = async (body: Record<string, unknown>) => {
    setSaving(true);
    setError(null);
    try {
      const saved = await api<{ revision?: string }>("PUT", "/api/workspace/settings", { expectedRevision: settings.revision, ...body });
      if (Array.isArray(body.include) && Array.isArray(body.exclude)) wrote.current = { include: body.include as string[], exclude: body.exclude as string[] };
      if (typeof saved?.revision === "string" && saved.revision !== settings.revision) setAwaiting(saved.revision);
      toast(t("ws_saved_toast"), "ok");
      onChanged();
    } catch (e) {
      if (e instanceof ApiError && e.code === "REVISION_CONFLICT") setConflict(true);
      else setError(e);
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    if (awaiting === null) return undefined;
    if (settings.revision === awaiting) {
      setAwaiting(null);
      return undefined;
    }
    // Should the read back never arrive, the screen is not left locked.
    const timer = setTimeout(() => setAwaiting(null), 5000);
    return () => clearTimeout(timer);
  }, [awaiting, settings.revision]);

  // Patterns typed in governed mode are a trial for the preview, never "unsaved changes": they cannot be saved.
  const state = conflict ? "conflict" : dirty ? (locked ? "preview" : "unsaved") : settings.exists ? "saved" : "absent";

  return (
    <div className="stack">
      <div>
        <h2>{t("ws_scope_title")}</h2>
        <p>{t("ws_scope_lead")}</p>
      </div>

      <div className={`notice ${state === "conflict" ? "warn" : state === "unsaved" || state === "preview" ? "info" : "ok"}`} role="status" data-testid="scope-state" data-state={state}>
        <Icon name={state === "saved" ? "check" : "alert"} />
        <div>
          <strong>{t(`ws_state_${state}`)}</strong>
          {state === "conflict" ? (
            <div className="row">
              <button
                type="button"
                className="btn"
                onClick={() => {
                  // Reloading is the choice to take what the file says.
                  showFile();
                  setConflict(false);
                  onChanged();
                }}
              >
                <Icon name="refresh" />
                {t("ws_conflict_reload")}
              </button>
            </div>
          ) : null}
        </div>
      </div>
      {!settings.valid ? (
        <div className="notice warn" role="alert">
          <Icon name="alert" />
          <span>{t("ws_invalid_file", { message: settings.diagnostics[0]?.message ?? "" })}</span>
        </div>
      ) : null}
      {error ? <ErrorNotice error={error} /> : null}

      <fieldset className="ws-radios">
        <legend>
          <strong>{t("ws_mode_legend")}</strong>
        </legend>
        {MODES.map((mode) => (
          <label key={mode}>
            <input type="radio" name="ws-mode" value={mode} checked={settings.mode === mode} disabled={busy} onChange={() => save({ mode })} {...lock} />
            <div>
              <strong>{t(`ws_mode_${mode}`)}</strong>
              <div className="small">{t(`ws_mode_hint_${mode}`)}</div>
            </div>
          </label>
        ))}
      </fieldset>
      {settings.mode === "explicit" ? <p className="small">{t("ws_mode_note_explicit")}</p> : null}
      <section className="stack" aria-labelledby="ws-discovery-title" data-testid="ws-discovery-switch">
        <h3 id="ws-discovery-title">{t("ws_discovery_title")}</h3>
        <DerivedForm refreshKey={settings.revision} waiting={busy} source={{ file: ".jgates/workspace.yml" }} under={["discovery"]} include={discoveryEnabled} onWrite={onChanged} headingLevel={4} />
      </section>

      <div className="row">
        <button type="button" className="btn" onClick={() => setShowYaml(true)}>
          <Icon name="file" />
          {t("ws_view_yaml")}
        </button>
      </div>

      <div className="ws-split two">
        <div className="stack">
          <label htmlFor="ws-include">
            <strong>{t("ws_include")}</strong>
          </label>
          <textarea id="ws-include" className="ws-patterns" value={include} onChange={(e) => setInclude(e.target.value)} spellCheck={false} aria-describedby="ws-include-hint" />
          <p className="small" id="ws-include-hint">
            {t("ws_include_hint")}
          </p>
        </div>
        <div className="stack">
          <label htmlFor="ws-exclude">
            <strong>{t("ws_exclude")}</strong>
          </label>
          <textarea id="ws-exclude" className="ws-patterns" value={exclude} onChange={(e) => setExclude(e.target.value)} spellCheck={false} aria-describedby="ws-exclude-hint" />
          <p className="small" id="ws-exclude-hint">
            {t("ws_patterns_hint")}
          </p>
        </div>
      </div>

      <section className="stack" aria-labelledby="ws-preview-title">
        <h2 id="ws-preview-title">{t("ws_preview_title")}</h2>
        {!preview ? (
          <p className="spinner-text" role="status">
            {t("ws_preview_loading")}
          </p>
        ) : (
          <div className="stack" data-testid="scope-preview">
            <p role="status" data-testid="preview-summary">
              {t("ws_preview_counts", preview.counts)}{" "}
              {preview.counts.leaving > 0
                ? t("ws_preview_leaving", { count: preview.counts.leaving })
                : preview.counts.entering > 0
                  ? t("ws_preview_entering", { count: preview.counts.entering })
                  : t("ws_preview_nochange")}
            </p>
            {preview.truncated ? <p className="small">{t("ws_preview_truncated")}</p> : null}
            <div className="ws-split two">
              <FileList group="excluded" rows={preview.files.excluded} total={preview.counts.excluded} limit={preview.listLimit} />
              <FileList group="ambiguous" rows={preview.files.ambiguous} total={preview.counts.ambiguous} limit={preview.listLimit} />
            </div>
            <FileList group="included" rows={preview.files.included} total={preview.counts.included} limit={preview.listLimit} />
          </div>
        )}
        <div className="row">
          <button type="button" className="btn primary" disabled={!dirty || busy || conflict} onClick={() => save({ include: includeList, exclude: excludeList })} {...lock}>
            {saving ? <Spinner /> : <Icon name="check" />}
            {saving ? t("ws_saving") : t("ws_save")}
          </button>
          <button
            type="button"
            className="btn"
            disabled={!dirty || busy}
            title={!dirty ? t("nothing_changed") : undefined}
            onClick={showFile}
          >
            <Icon name="x" />
            {t("ws_discard")}
          </button>
        </div>
      </section>

      <div className="ws-split two">
        <section className="stack" aria-labelledby="ws-unsupported-title" data-testid="unsupported">
          <h2 id="ws-unsupported-title">{t("ws_unsupported_title")}</h2>
          {preview && preview.unsupported.length === 0 ? <p>{t("ws_unsupported_none")}</p> : null}
          <ul>
            {(preview?.unsupported ?? []).map((c, i) => (
              <li key={`${c.componentRoot}:${c.language}:${i}`}>
                <strong>{t("ws_unsupported_item", { language: c.language ?? "?", path: c.componentRoot })}</strong>
                <div className="small">{t(c.language && preview?.packLanguages?.includes(c.language) ? "ws_unsupported_reason_pack" : "ws_unsupported_reason")}</div>
                <div className="small">
                  <code>{c.evidencePaths.join(", ")}</code>
                </div>
              </li>
            ))}
          </ul>
        </section>
        <section className="stack" aria-labelledby="ws-conflict-title" data-testid="lockfile-conflicts">
          <h2 id="ws-conflict-title">{t("ws_conflict_title")}</h2>
          {preview && preview.conflicting.length === 0 ? <p>{t("ws_conflict_none")}</p> : null}
          <ul>
            {(preview?.conflicting ?? []).map((c, i) => (
              <li key={`${c.componentRoot}:${i}`}>
                <strong>{t("ws_conflict_item", { path: c.componentRoot, files: c.evidencePaths.filter((p) => /lock|\.yaml$|\.lockb$/i.test(p)).join(", ") || c.evidencePaths.join(", ") })}</strong>
                <div className="small">{t("ws_conflict_reason")}</div>
              </li>
            ))}
          </ul>
        </section>
      </div>

      {showYaml ? (
        <Dialog title={t("ws_yaml_title")} onClose={() => setShowYaml(false)} wide>
          {settings.exists ? (
            <pre className="command" data-testid="yaml-text" tabIndex={0}>
              {settings.text}
            </pre>
          ) : (
            <p>{t("ws_yaml_missing")}</p>
          )}
        </Dialog>
      ) : null}
    </div>
  );
}
