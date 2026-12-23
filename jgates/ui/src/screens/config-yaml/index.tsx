import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { ApiError, SessionLostError, api } from "../../api";
import { DiffView } from "../../components/DiffView";
import { Editor } from "../../components/Editor";
import { ErrorNotice, Loading, Pill, Updating, useAsync } from "../../components/common";
import { Icon } from "../../components/icons";
import { Fold, IconButton, PageHeader } from "../../components/page";
import { useToast } from "../../components/Toast";
import { currentPath, currentQuery, navigate, routeOnly } from "../../app/route";
import { useReviewedSave } from "../../components/reviewed-save";
import { t } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import "./config-yaml.css";

// Configuração > YAML. The real files of the JGates in the editor: the structure is checked while typing (syntax, schema,
// references) with the problems marked in the text and listed with file, key and line; save with the revision that was
// read; discard and export. What is typed and not saved is kept as a draft on the server. A link opens a file at a key:
// #/config/yaml?file=.jgates/tools.yml&path=tools.zap.target (or &line=12).
export const screen: ScreenMeta = { id: "config-yaml", path: "/config/yaml", area: "config", navLabel: "cfy_nav", navPath: "/config/yaml", order: 44, icon: "file" };

interface FileEntry {
  file: string;
  kind: string;
  exists: boolean;
  revision: string | null;
  state: "saved" | "draft" | "conflict";
}

interface FileList {
  mode: "local" | "governed";
  governed: { policy: string } | null;
  files: FileEntry[];
  missing: string[];
}

interface Opened extends FileEntry {
  text: string;
  draftPersistenceError?: unknown;
  draft: { text: string; baseRevision: string | null; updatedAt: string; stale: boolean } | null;
  at?: { path: string; line: number; column: number; resolved: boolean };
}

interface Diagnostic {
  kind: "syntax" | "schema" | "reference";
  code: string;
  file: string;
  path: string;
  message: string;
  suggestion?: string;
  line?: number;
  column?: number;
  inThisFile: boolean;
}

interface CheckPreview {
  valid: boolean;
  diagnostics: Diagnostic[];
  warnings?: Diagnostic[];
  revision: string | null;
  diff: string;
}

interface Draft {
  file: string;
  text: string;
  baseRevision: string | null;
}

interface DraftBuffer {
  pending: Draft;
  writing: Promise<void> | null;
}

// The workspace has its own page and server. Keep unacknowledged edits across hash-route changes within that page.
const draftBuffers = new Map<string, DraftBuffer>();

async function flushDraft(file: string): Promise<void> {
  const buffer = draftBuffers.get(file);
  if (!buffer) return;
  if (!buffer.writing) {
    const sent = buffer.pending;
    buffer.writing = api("PUT", "/api/config/yaml/draft", sent).then(() => {
      if (buffer.pending === sent) draftBuffers.delete(file);
    }).finally(() => {
      buffer.writing = null;
    });
  }
  await buffer.writing;
  if (draftBuffers.has(file)) await flushDraft(file);
}

async function openDocument(file: string, query: string): Promise<Opened> {
  let draftPersistenceError: unknown;
  await flushDraft(file).catch((error: unknown) => { draftPersistenceError = error; });
  const opened = await api<Opened>("GET", `/api/config/yaml/file?${query}`);
  const pending = draftBuffers.get(file)?.pending;
  return pending ? {
    ...opened,
    draftPersistenceError,
    draft: { text: pending.text, baseRevision: pending.baseRevision, stale: pending.baseRevision !== opened.revision, updatedAt: "" },
  } : opened;
}

interface Target {
  path: string;
  line: number | null;
  n: number;
}

const AUTOSAVE_MS = 500;
const CHECK_MS = 350;

function targetFromHash(n: number): Target {
  const q = currentQuery();
  const line = Number(q.get("line"));
  return { path: q.get("path") ?? "", line: Number.isInteger(line) && line > 0 ? line : null, n };
}

function Diagnostics({ list, file, onGoto, warning = false }: { list: Diagnostic[]; file: string; onGoto: (line: number) => void; warning?: boolean }) {
  const mine = list.filter((d) => d.inThisFile);
  const others = list.filter((d) => !d.inThisFile);
  const item = (d: Diagnostic, i: number) => (
    <li key={`${d.file}:${d.path}:${d.code}:${i}`} data-diagnostic={d.code}>
      <Pill tone={warning ? "gold" : "red"}>{t(`cfy_kind_${d.kind}`)}</Pill> <code data-testid="diag-file">{d.file}</code>
      {d.path ? (
        <>
          {" "}
          {t("cfy_field")} <code data-testid="diag-path">{d.path}</code>
        </>
      ) : null}
      {d.line ? <span className="small muted"> {t("cfy_position", { line: d.line, column: d.column ?? 1 })}</span> : null}
      <div>{d.message}</div>
      {d.suggestion ? <div className="small muted">{t("cfy_suggestion", { name: d.suggestion })}</div> : null}
      {d.inThisFile && d.line ? (
        <button type="button" className="link-btn small" data-testid="diag-goto" onClick={() => onGoto(d.line as number)}>
          {t("cfy_goto", { line: d.line })}
        </button>
      ) : null}
    </li>
  );
  return (
    <div className={warning ? "notice warn" : "notice error"} role={warning ? "status" : "alert"} data-testid={warning ? "check-warnings" : "check-errors"}>
      <Icon name="alert" />
      <div className="stack tight">
        <strong>{t(warning ? "cfy_warnings" : "cfy_errors", { count: list.length })}</strong>
        <ul className="yaml-diags">{mine.map(item)}</ul>
        {others.length > 0 ? (
          <>
            <p className="small muted">{t(warning ? "cfy_warnings_other_files" : "cfy_other_files", { file })}</p>
            <ul className="yaml-diags">{others.map(item)}</ul>
          </>
        ) : null}
      </div>
    </div>
  );
}

function Opened({ list, entry, target, onChanged, beforeLeave, navigating }: {
  list: FileList;
  entry: FileEntry;
  target: Target;
  onChanged: () => void;
  beforeLeave: MutableRefObject<(() => Promise<boolean>) | null>;
  navigating: boolean;
}) {
  const toast = useToast();
  const [loadTick, setLoadTick] = useState(0);
  // The editor starts over only when another text comes in: after a save the cursor stays where the person was typing.
  const [round, setRound] = useState(0);
  const query = `file=${encodeURIComponent(entry.file)}${target.path ? `&path=${encodeURIComponent(target.path)}` : ""}`;
  const opened = useAsync<Opened>(() => openDocument(entry.file, query), `yaml:${query}:${loadTick}`);
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState("");
  const [baseRevision, setBaseRevision] = useState<string | null>(null);
  const [recovered, setRecovered] = useState<Opened["draft"]>(null);
  const [compareRequested, setCompareRequested] = useState(false);
  const [checkError, setCheckError] = useState<unknown>(null);
  const [draftError, setDraftError] = useState<unknown>(null);
  const [saveDiagnostics, setSaveDiagnostics] = useState<Diagnostic[] | null>(null);
  const [checkTick, setCheckTick] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const [jump, setJump] = useState(0);
  const [jumpLine, setJumpLine] = useState<number | null>(null);
  const timer = useRef<number | null>(null);
  const payload = { file: entry.file, text, baseRevision, compareRequested };
  const { reviewed, review, clear } = useReviewedSave<typeof payload, CheckPreview>(payload);

  // A new document arrived (another file, a reload, a save): the screen state starts from it.
  useEffect(() => {
    const d = opened.data;
    if (!d) return;
    setSaved(d.text);
    setBaseRevision(d.draft ? d.draft.baseRevision : d.revision);
    const next = d.draft ? d.draft.text : d.text;
    if (next !== text) setRound((n) => n + 1);
    setText(next);
    setRecovered(d.draft);
    setDraftError(d.draftPersistenceError ?? null);
    setSaveDiagnostics(null);
    setCompareRequested(false);
    clear();
    setCheckError(null);
    setCheckTick((n) => n + 1);
    setConflict(false);
    setError(null);
    // The text on screen is only compared with the one that arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened.data, clear]);

  // A pause after the last key checks this text and compares it with one disk revision.
  useEffect(() => {
    if (text === null) return;
    let live = true;
    const handle = window.setTimeout(() => {
      void review(({ file, text }) => api("POST", "/api/config/yaml/check", { file, text, compare: true })).catch((e) => {
        if (live) setCheckError(e);
      });
    }, CHECK_MS);
    return () => {
      live = false;
      window.clearTimeout(handle);
    };
  }, [text, checkTick, review]);

  const dirty = text !== null && text !== saved;
  const governed = list.mode === "governed";
  const reason = governed ? t("cfy_governed_reason", { policy: list.governed?.policy ?? "" }) : null;
  const result = reviewed?.preview;
  const stale = conflict || (recovered?.stale ?? false) || (result !== undefined && result.revision !== baseRevision);
  const canSave = !!reviewed && reviewed.preview.revision !== null && (!stale || reviewed.payload.compareRequested);
  const diagnostics = saveDiagnostics ?? (result && !result.valid ? result.diagnostics : null);
  const warnings = result?.warnings ?? [];
  const mine = (diagnostics ?? []).filter((d) => d.inThisFile);
  const blocked = mine.length > 0;

  const persist = useCallback(async (saving = false): Promise<boolean> => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    if (!draftBuffers.has(entry.file)) return true;
    try {
      await flushDraft(entry.file);
      setDraftError(null);
      onChanged();
      return true;
    } catch (e) {
      if (e instanceof SessionLostError) {
        clear();
        if (saving) throw e;
      }
      setDraftError(e);
      return false;
    }
  }, [clear, entry.file, onChanged]);

  useEffect(() => {
    beforeLeave.current = async () => !writing.current && await persist();
    return () => {
      beforeLeave.current = null;
      if (!writing.current) void persist().then((ok) => {
        if (!ok) toast(t("cfy_draft_retry", { file: entry.file }), "error");
      });
    };
  }, [beforeLeave, persist, entry.file, toast]);

  if (opened.error) return <ErrorNotice error={opened.error} onRetry={opened.reload} />;
  if (!opened.data || text === null) return <Loading />;

  const onChange = (next: string) => {
    setText(next);
    setSaveDiagnostics(null);
    setCompareRequested(false);
    setCheckError(null);
    const pending = { file: entry.file, text: next, baseRevision };
    const buffer = draftBuffers.get(entry.file);
    if (buffer) buffer.pending = pending;
    else draftBuffers.set(entry.file, { pending, writing: null });
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void persist(), AUTOSAVE_MS);
  };

  const recheck = () => {
    clear();
    setCompareRequested(true);
    setSaveDiagnostics(null);
    setError(null);
    setCheckError(null);
    setCheckTick((n) => n + 1);
  };

  const save = async (allowInvalid: boolean) => {
    if (!canSave || !reviewed || writing.current) return;
    writing.current = true;
    setBusy(true);
    setError(null);
    try {
      await persist(true);
      const { file, text } = reviewed.payload;
      const answer = await api<Opened>("PUT", "/api/config/yaml/file", { file, text, expectedRevision: reviewed.preview.revision, ...(allowInvalid ? { allowInvalid: true } : {}) });
      draftBuffers.delete(file);
      clear();
      toast(t("cfy_saved", { file: entry.file }), "ok");
      opened.prime(answer, "yaml:" + query + ":" + (loadTick + 1));
      setLoadTick((n) => n + 1);
      onChanged();
    } catch (e) {
      if (e instanceof SessionLostError) clear();
      if (e instanceof ApiError && e.code === "CONFIG_INVALID") {
        const details = (e.body.details as { diagnostics?: Diagnostic[] } | undefined)?.diagnostics;
        if (details) setSaveDiagnostics(details);
      }
      if (e instanceof ApiError && e.code === "REVISION_CONFLICT") {
        setConflict(true);
        setCompareRequested(false);
        clear();
      }
      setError(e);
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };

  const discard = async () => {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    try {
      await persist();
      await api("DELETE", `/api/config/yaml/draft?file=${encodeURIComponent(entry.file)}`);
      draftBuffers.delete(entry.file);
      clear();
      toast(t("cfy_discarded", { file: entry.file }), "info");
      setLoadTick((n) => n + 1);
      onChanged();
    } catch (e) {
      setError(e);
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };

  const exportFile = () => {
    const url = URL.createObjectURL(new Blob([text], { type: "text/yaml" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = entry.file.split("/").pop() ?? "jgates.yml";
    a.click();
    URL.revokeObjectURL(url);
  };

  const goto = (line: number) => {
    setJumpLine(line);
    setJump((n) => n + 1);
  };
  // The first opening lands on the key of the link (the line of the key, else the line asked for); later loads keep the cursor.
  const landing = loadTick === 0 ? (opened.data.at ? opened.data.at.line : target.line) : null;
  const editorLine = jumpLine ?? landing;
  const keyMissing = loadTick === 0 && opened.data.at !== undefined && !opened.data.at.resolved;

  const locked = busy || navigating || opened.reloading;
  return (
    <div className="stack" data-testid="yaml-pane" data-file={entry.file}>
      <div className="between wrap">
        <div className="row wrap">
          <h2>
            <code>{entry.file}</code>
          </h2>
          <span data-testid="yaml-state">
            <Pill tone={stale ? "red" : dirty ? undefined : "green"}>{stale ? t("cfy_state_conflict") : dirty ? t("cfy_state_dirty") : t("cfy_state_saved")}</Pill>
          </span>
          <Updating active={opened.reloading} />
        </div>
        <div className="row wrap">
          <button type="button" className="btn" disabled={locked} onClick={recheck}>
            <Icon name="check-circle" /> {t(stale ? "cfy_compare" : "cfy_check")}
          </button>
          <button type="button" className="btn primary" disabled={locked || !dirty || governed || !canSave || blocked} title={governed ? t("reason_governed") : blocked ? t("reason_fix_errors") : !dirty ? t("nothing_changed") : undefined} onClick={() => void save(false)}>
            <Icon name="check" /> {t("cfy_save")}
          </button>
          {blocked && dirty && !governed ? (
            <button type="button" className="btn" disabled={locked || !canSave} title={t("cfy_save_anyway_hint")} onClick={() => void save(true)}>
              <Icon name="alert" /> {t("cfy_save_anyway")}
            </button>
          ) : null}
          <button type="button" className="btn" disabled={locked || (!dirty && !recovered)} title={!dirty && !recovered ? t("nothing_changed") : undefined} onClick={discard}>
            <Icon name="back" /> {t("cfy_discard")}
          </button>
          <button type="button" className="btn" onClick={exportFile}>
            <Icon name="download" /> {t("cfy_export")}
          </button>
        </div>
      </div>

      {reason ? (
        <div className="notice warn" role="status" data-testid="governed-note">
          <Icon name="lock" />
          <p className="small">{reason}</p>
        </div>
      ) : null}
      {stale || recovered ? (
        <div className="notice" role="status" data-testid="draft-note">
          <Icon name="info" />
          <p className="small">{t(stale ? "cfy_draft_stale" : "cfy_draft_kept")}</p>
        </div>
      ) : null}
      {canSave && dirty && result ? (
        <Fold key={String(stale)} summary={t("cfy_diff")} icon="eye" open={stale ? true : undefined} testId="yaml-review">
          <DiffView diff={result.diff} />
        </Fold>
      ) : null}
      {keyMissing ? (
        <div className="notice" role="status" data-testid="key-missing">
          <Icon name="info" />
          <p className="small">{t("cfy_at_missing", { path: target.path })}</p>
        </div>
      ) : null}
      {result?.valid && !saveDiagnostics ? (
        <div className="notice ok" role="status" data-testid="check-ok">
          <Icon name="check-circle" />
          <p className="small">{warnings.length > 0 ? t("cfy_check_ok_warnings", { count: warnings.length }) : t("cfy_check_ok")}</p>
        </div>
      ) : null}
      {diagnostics ? <Diagnostics list={diagnostics} file={entry.file} onGoto={goto} /> : null}
      {warnings.length > 0 ? <Diagnostics list={warnings} file={entry.file} onGoto={goto} warning /> : null}
      {error ? <ErrorNotice error={error} onRetry={error instanceof SessionLostError ? recheck : undefined} /> : null}
      {checkError ? <ErrorNotice error={checkError} onRetry={checkError instanceof SessionLostError ? recheck : undefined} /> : null}
      {draftError ? <ErrorNotice error={draftError} onRetry={() => void persist().then((ok) => {
        if (ok && draftError instanceof SessionLostError) recheck();
      })} /> : null}

      <Editor
        key={`${entry.file}:${round}`}
        value={text}
        format="yaml"
        readOnly={governed || locked}
        label={t("cfy_editor_label", { file: entry.file })}
        line={editorLine}
        lineJump={jump}
        markers={mine.filter((d) => d.line).map((d) => ({ line: d.line as number, message: d.message }))}
        onChange={onChange}
      />
      <p className="small muted">{t("cfy_keys")}</p>
    </div>
  );
}

export default function ConfigYamlScreen() {
  const toast = useToast();
  const [tick, setTick] = useState(0);
  // A link can name the file to open and the key in it (#/config/yaml?file=.jgates/tools.yml&path=tools.zap.target).
  const [selected, setSelected] = useState<string | null>(() => currentQuery().get("file"));
  const [target, setTarget] = useState<Target>(() => targetFromHash(0));
  const [creating, setCreating] = useState<string | null>(null);
  const [createError, setCreateError] = useState<unknown>(null);
  const [navigating, setNavigating] = useState(false);
  const transition = useRef(false);
  const beforeLeave = useRef<(() => Promise<boolean>) | null>(null);
  const list = useAsync<FileList>(() => api("GET", "/api/config/yaml"), `yaml-list:${tick}`);
  const refresh = useCallback(() => setTick((n) => n + 1), []);

  const afterDraft = useCallback(async (action: () => void | Promise<void>) => {
    if (transition.current) return;
    transition.current = true;
    setNavigating(true);
    try {
      if (!beforeLeave.current || await beforeLeave.current()) await action();
    } finally {
      transition.current = false;
      setNavigating(false);
    }
  }, []);

  // The same screen reached again by another link (another file or key) opens there.
  useEffect(() => {
    const onHash = () => {
      const file = currentQuery().get("file");
      if (routeOnly(currentPath()) !== "/config/yaml" || !file) return;
      void afterDraft(() => {
        setSelected(file);
        setTarget((old) => targetFromHash(old.n + 1));
      });
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [afterDraft]);

  const select = (file: string) => {
    if (file === selected) return;
    void afterDraft(() => {
      setSelected(file);
      setTarget((old) => ({ path: "", line: null, n: old.n + 1 }));
    });
  };

  const create = (file: string) => afterDraft(async () => {
    setCreating(file);
    setCreateError(null);
    try {
      await api("POST", "/api/config/yaml/create", { file });
      toast(t("cfy_created", { file }), "ok");
      setSelected(file);
      setTarget((old) => ({ path: "", line: null, n: old.n + 1 }));
      refresh();
    } catch (e) {
      setCreateError(e);
    } finally {
      setCreating(null);
    }
  });

  if (list.error) return <ErrorNotice error={list.error} onRetry={list.reload} />;
  if (!list.data) return <Loading />;
  const files = list.data.files;
  const missing = list.data.missing ?? [];
  const wantsMissing = selected !== null && missing.includes(selected);
  const current = wantsMissing ? undefined : (files.find((f) => f.file === selected) ?? files[0]);
  const governed = list.data.mode === "governed";

  return (
    <div className="stack">
      <PageHeader icon="doc" title={t("cfy_title")} purpose={t("cfy_lead")} actions={<IconButton icon="back" label={t("nav_rules")} disabled={navigating} onClick={() => void afterDraft(() => navigate("/config"))} />}>
        <Updating active={list.reloading} />
      </PageHeader>
      {createError ? <ErrorNotice error={createError} /> : null}
      {!current && !wantsMissing && missing.length === 0 ? (
        <p className="small muted">{t("cfy_none")}</p>
      ) : (
        <div className="yaml-layout">
          <nav aria-label={t("cfy_files_label")}>
            <ul className="yaml-files" data-testid="yaml-files">
              {files.map((f) => (
                <li key={f.file}>
                  <button type="button" className="file-item" aria-current={f.file === current?.file ? "true" : undefined} data-file={f.file} disabled={navigating} onClick={() => select(f.file)}>
                    <span className="grow">
                      <code>{f.file}</code>
                    </span>
                    {f.state !== "saved" ? <Pill tone={f.state === "conflict" ? "red" : undefined}>{t(f.state === "conflict" ? "cfy_state_conflict" : "cfy_state_draft")}</Pill> : null}
                  </button>
                </li>
              ))}
              {missing.map((file) => (
                <li key={file} data-missing={file}>
                  <div className="file-item row" aria-current={wantsMissing && selected === file ? "true" : undefined}>
                    <button type="button" className="link-btn grow" data-file={file} disabled={navigating} onClick={() => select(file)}>
                      <code>{file}</code> <span className="small muted">{t("cfy_missing_tag")}</span>
                    </button>
                    <button type="button" className="btn small" data-testid="create-file" data-file={file} disabled={governed || creating !== null || navigating} onClick={() => void create(file)}>
                      <Icon name="plus" /> {t("cfy_create")}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </nav>
          {current ? (
            <Opened key={`${current.file}:${target.n}`} list={list.data} entry={current} target={target} onChanged={refresh} beforeLeave={beforeLeave} navigating={navigating} />
          ) : (
            <div className="stack" data-testid="yaml-missing" data-file={selected ?? undefined}>
              <h2>
                <code>{selected}</code>
              </h2>
              <p>{t("cfy_missing_file", { file: selected ?? "" })}</p>
              <div className="row">
                <button type="button" className="btn primary" disabled={governed || creating !== null || navigating} onClick={() => selected && void create(selected)}>
                  <Icon name="plus" /> {t("cfy_create")}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
