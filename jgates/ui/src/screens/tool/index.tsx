import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { formatDateTime } from "../../components/format";
import { formatLocale } from "../../i18n/locale";
import { ApiError, SessionLostError, api, documentPath, entryQuery } from "../../api";
import { useShell } from "../../app/shell-context";
import { Dialog, ErrorNotice, Loading, Pill, Updating, useAsync, Spinner } from "../../components/common";
import { DiffView } from "../../components/DiffView";
import { Editor } from "../../components/Editor";
import { Icon } from "../../components/icons";
import { PageHeader } from "../../components/page";
import { useReviewedSave } from "../../components/reviewed-save";
import { t, tOr } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { RulesList } from "../tool-area/rules";
import { Refusal } from "../tools/dialogs";
import { EditOwnTool } from "../tools/edit-own";
import { OwnTest } from "../tools/own-test";
import type { FileTarget, ToolTabModule } from "../../forms/tab";
import { EditBar } from "../tool-area/editbar";
import { discardDraft, fetchDraft, useDraftSync, type DraftView } from "../tool-area/editbar/drafts";
import { eb } from "../tool-area/editbar/messages";
import { ExecutionPanel, type ExecutionData } from "../tool-area/execution";
import OptionsTab from "../tool-area/options";

interface ToolExecutionData extends ExecutionData {
  target: { where: "tools-image" | "extension-image" | "ready-image" | "host"; reference: string | null };
  versionOrigin: "adapter" | "image-inventory" | "not-reported";
}

// Extra tabs of the tool area: each screens/tool-area/<tab>/index.tsx that exports `tab` and a default component
// (contract in forms/tab.ts). Files is built in (order 20).
const tabModules = Object.values(import.meta.glob<Partial<ToolTabModule>>("../tool-area/*/index.tsx", { eager: true })).filter(
  (m): m is ToolTabModule => typeof m.tab === "object" && m.tab !== null && typeof m.default === "function",
);

export const screen: ScreenMeta = { id: "tool", path: "/tools/:instance", area: "config", order: 60 };

interface Selection {
  binding: string;
  entry: string | null;
}

interface Conflict {
  base: { revision: string | null; text: string | null };
  local: { revision: string | null; text: string | null };
  current: { revision: string | null; text: string | null; exists: boolean };
  diff: string;
}

const STATE_TONE: Record<string, "green" | "gold" | "blue"> = { editable: "green", "read-only": "gold", governed: "blue", package: "gold" };

function shortRevision(revision: string | null): string {
  return revision ? revision.slice(0, 12) : "-";
}

function ValidationLine({ validation }: { validation: any }) {
  if (!validation) return null;
  if (validation.status === "valid") return <div className="notice ok" role="status"><Icon name="check" /><p>{t("validation_ok")}</p></div>;
  if (validation.status === "invalid") {
    // The service answers `errors: [{message, line, column}]`; the first one is the one to fix.
    const first = (validation.errors as Array<{ message?: string; line?: number | null; column?: number | null }> | undefined)?.[0] ?? validation;
    return (
      <div className="notice error" role="status">
        <Icon name="alert" />
        <p>
          {t("validation_invalid", { message: first.message ?? "" })} {first.line ? t("validation_invalid_at", { line: first.line, column: first.column ?? 1 }) : ""}
        </p>
      </div>
    );
  }
  return <div className="notice" role="status"><p>{t("validation_unavailable")}</p></div>;
}

/** A refusal of the tools routes in the catalog language; any other failure keeps the generic notice. */
function Failure({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (error instanceof ApiError && tOr("tools_err_" + error.code, "") !== "") return <Refusal error={error} />;
  return <ErrorNotice error={error} onRetry={onRetry} />;
}

const SUPPORT_TONE: Record<string, "green" | "gold" | "red" | "blue"> = { full: "green", assisted: "blue", "editable-file": "blue", unavailable: "gold", incompatible: "red" };

/** Dialog of "Selecionar arquivo": the workspace path the binding should point at. */
function SelectFileDialog({ instance, binding, current, onClose, onDone }: { instance: string; binding: string; current: string; onClose: () => void; onDone: () => void }) {
  const [value, setValue] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("PUT", "/api/tools/" + encodeURIComponent(instance) + "/bindings/" + encodeURIComponent(binding), { path: value.trim() });
      onDone();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog title={t("tool_select_title")} keepOpen={busy} onClose={() => { if (!busy) onClose(); }}>
      <form className="stack" onSubmit={submit}>
        <label className="stack tight">
          <span>{t("tool_select_label")}</span>
          <input className="input" data-free-text="project-path" value={value} required autoComplete="off" spellCheck={false} aria-describedby="tool-select-help" onChange={(e) => setValue(e.target.value)} />
          <span className="small muted" id="tool-select-help">
            {t("tool_select_help")}
          </span>
        </label>
        {error ? <Failure error={error} /> : null}
        <div className="row wrap">
          <button type="submit" className="btn primary" disabled={busy || value.trim() === ""}>
            <Icon name="check" />
            {t("tool_select_action")}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            <Icon name="x" />
            {t("tool_cancel")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function FilesTab({ instance, target, onChanged }: { instance: any; target: (FileTarget & { nonce: number }) | null; onChanged: () => void }) {
  const shell = useShell();
  const governedMode = shell.info?.mode === "governed";
  const [selecting, setSelecting] = useState(false);
  const [overrideNote, setOverrideNote] = useState<string | null>(null);
  const bindings: any[] = instance.bindings ?? [];
  // Line to place the cursor on, from the "open at the position in the file" link of another tab.
  const [goLine, setGoLine] = useState<number | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [doc, setDoc] = useState<any | null>(null);
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [review, setReview] = useState<{ allowInvalid: boolean; mode: "save" | "diff" } | null>(null);
  // Revision the text is typed over: the one of the file as read, or the one a restored draft was typed over.
  const [editBase, setEditBase] = useState<string | null>(null);
  // The diff of the review dialog and the save share one snapshot: the text, the file it belongs to and the revision
  // it was typed over. Anything that changes one of them expires the diff, so Save cannot send another text.
  const reviewedSave = useReviewedSave<{ binding: string | null; entry: string | null; text: string; expectedRevision: string | null }, any>({
    binding: selection?.binding ?? null,
    entry: selection?.entry ?? null,
    text,
    expectedRevision: editBase,
  });
  const reviewed = review ? reviewedSave.reviewed : null;
  const closeReview = () => {
    setReview(null);
    reviewedSave.clear();
  };
  // A template waiting to be reviewed: the review starts once the editor holds its text.
  const [templateReview, setTemplateReview] = useState(false);
  const [restored, setRestored] = useState<DraftView | null>(null);
  // Syntax check of the typed text while it differs from the file, and the answer of the Validate button.
  const [live, setLive] = useState<any | null>(null);
  const [checked, setChecked] = useState<any | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [busy, setBusy] = useState(false);
  const [working, setWorking] = useState<"validate" | "diff" | "save" | null>(null);
  const [saveError, setSaveError] = useState<{ error: unknown; mode?: "save" | "diff" } | null>(null);
  const [rulesKey, setRulesKey] = useState(0);

  const dirty = doc !== null && text !== (doc.text ?? "");
  const editable = doc !== null && doc.state === "editable" && (doc.text !== null || !doc.exists);
  const draft = useDraftSync({
    instance: instance.id,
    binding: selection?.binding ?? null,
    entry: selection?.entry ?? null,
    doc: doc ? { text: doc.text, exists: doc.exists } : null,
    baseRevision: editBase,
    text,
    enabled: editable,
    hasDraft: restored !== null,
  });

  // The file asked for last: the answer of an earlier one that arrives later is dropped.
  const asked = useRef(0);

  /** Shows a document read from the disk, or its draft when one was typed over it and not saved. */
  const show = useCallback(
    async (next: Selection, document: any, useDraft: boolean, mine: number) => {
      let shown: string = document.text ?? "";
      let base: string | null = document.revision;
      let from: DraftView | null = null;
      if (useDraft && document.state === "editable") {
        const d = await fetchDraft(instance.id, next.binding, next.entry).catch(() => null);
        if (mine !== asked.current) return;
        if (d && d.text !== (document.text ?? "")) {
          shown = d.text;
          base = d.baseRevision;
          from = d;
        }
      }
      setDoc(document);
      setText(shown);
      setEditBase(base);
      setRestored(from);
      setLive(from?.validation ?? null);
      setChecked(null);
    },
    [instance.id],
  );

  const open = useCallback(
    async (next: Selection): Promise<boolean> => {
      // The typed text is kept as a draft in the data folder, so leaving the file does not lose it.
      if (dirty && draft.state !== "saved" && !window.confirm(t("doc_discard_confirm"))) return true;
      const mine = ++asked.current;
      setSelection(next);
      setLoading(true);
      setError(null);
      setSaved(null);
      setSaveError(null);
      setDoc(null);
      try {
        const r = await api("GET", documentPath(instance.id, next.binding) + entryQuery(next.entry));
        if (mine === asked.current) await show(next, r.document, true, mine);
      } catch (e) {
        if (mine === asked.current) setError(e);
      } finally {
        if (mine === asked.current) setLoading(false);
      }
      return mine === asked.current;
    },
    [dirty, draft.state, instance.id, show],
  );

  useEffect(() => {
    if (!target) return;
    setGoLine(null);
    void open({ binding: target.binding, entry: target.entry ?? null }).then((latest) => {
      if (latest) setGoLine(target.line ?? null);
    });
    // Only a new request (nonce) opens the file again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.nonce]);

  const base = doc?.text ?? "";

  useEffect(() => {
    if (!doc || !selection || !editable || !dirty) {
      setLive(null);
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      api("POST", documentPath(instance.id, selection.binding, "/validate"), { text, ...(selection.entry ? { entry: selection.entry } : {}) }).then(
        (r) => current && setLive(r.validation),
        () => current && setLive(null),
      );
    }, 400);
    return () => {
      current = false;
      clearTimeout(timer);
    };
    // Re-check when the text, the document or the file changes.
  }, [text, doc, selection, editable, dirty, instance.id]);

  useEffect(() => setChecked(null), [text]);

  async function validateNow() {
    if (!selection || !doc) return;
    setBusy(true);
    setWorking("validate");
    setSaveError(null);
    try {
      const r = await api("POST", documentPath(instance.id, selection.binding, "/validate"), { text, ...(selection.entry ? { entry: selection.entry } : {}) });
      setChecked(r.validation);
    } catch (e) {
      setSaveError({ error: e });
    } finally {
      setBusy(false);
      setWorking(null);
    }
  }

  async function startReview(mode: "save" | "diff" = "save") {
    if (!selection || !doc) return;
    const binding = selection.binding;
    setBusy(true);
    setWorking(mode);
    setSaveError(null);
    setSaved(null);
    try {
      let preview: any = null;
      await reviewedSave.review(async (snapshot) => {
        const r = await api("POST", documentPath(instance.id, binding, "/preview"), { text: snapshot.text, ...(snapshot.entry ? { entry: snapshot.entry } : {}) });
        preview = r.preview;
        return r.preview;
      });
      if (!preview?.changed) {
        reviewedSave.clear();
        setSaved(t("doc_unchanged"));
        return;
      }
      setReview({ allowInvalid: false, mode });
    } catch (e) {
      setSaveError({ error: e, mode });
    } finally {
      setBusy(false);
      setWorking(null);
    }
  }

  async function confirmSave() {
    if (!selection || !doc || !review || !reviewed) return;
    const mine = asked.current;
    setBusy(true);
    setSaveError(null);
    try {
      const r = await api("PUT", documentPath(instance.id, selection.binding), {
        // The text of the diff on screen, over the revision it was typed on (the one of a restored draft): a file
        // that moved since, also between the diff and this save, is a conflict.
        expectedRevision: reviewed.payload.expectedRevision,
        text: reviewed.payload.text,
        ...(restored ? {} : { baseText: base }),
        ...(review.allowInvalid ? { allowInvalid: true } : {}),
        ...(reviewed.payload.entry ? { entry: reviewed.payload.entry } : {}),
      });
      closeReview();
      await draft.discard();
      const fresh = await api("GET", documentPath(instance.id, selection.binding) + entryQuery(selection.entry));
      if (mine === asked.current) {
        await show(selection, fresh.document, false, mine);
        setSaved(t("doc_saved", { revision: shortRevision(r.save.revision ?? fresh.document.revision) }));
      }
      setRulesKey((n) => n + 1);
    } catch (e) {
      closeReview();
      if (e instanceof ApiError && e.code === "REVISION_CONFLICT") setConflict({ ...(e.body.conflict as Omit<Conflict, "diff">), diff: String(e.body.diff ?? "") });
      else setSaveError({ error: e, mode: review.mode });
    } finally {
      setBusy(false);
    }
  }

  async function reloadFromDisk() {
    setConflict(null);
    if (!selection) return;
    const mine = ++asked.current;
    setLoading(true);
    try {
      // Reloading from the disk is the explicit choice to give up the typed text, so its draft goes too.
      await draft.discard();
      const r = await api("GET", documentPath(instance.id, selection.binding) + entryQuery(selection.entry));
      if (mine !== asked.current) return;
      await show(selection, r.document, false, mine);
      setSaved(null);
    } catch (e) {
      if (mine === asked.current) setError(e);
    } finally {
      if (mine === asked.current) setLoading(false);
    }
  }

  /** "Criar com template": the template goes into the editor and its diff is shown before anything is written. */
  async function createFromTemplate() {
    if (!selection || !doc) return;
    setBusy(true);
    setSaveError(null);
    try {
      const r = await api<{ template: { text: string } }>("GET", "/api/tools/" + encodeURIComponent(instance.id) + "/bindings/" + encodeURIComponent(selection.binding) + "/template");
      setText(r.template.text);
      setTemplateReview(true);
    } catch (e) {
      setSaveError({ error: e });
      setBusy(false);
    }
  }
  // The review of a template is asked for after the render that put its text in the editor: the diff is then requested
  // from the same snapshot a save sends, like any other text of the editor.
  useEffect(() => {
    if (!templateReview) return;
    setTemplateReview(false);
    void startReview("save");
    // Only the flag starts it; startReview belongs to the render that holds the template text.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [templateReview]);

  /** "Criar override local": copies the read-only file into the project and points the binding at the copy. */
  async function makeOverride() {
    if (!selection) return;
    setBusy(true);
    setSaveError(null);
    try {
      const r = await api<{ override: { path: string } }>("POST", "/api/tools/" + encodeURIComponent(instance.id) + "/bindings/" + encodeURIComponent(selection.binding) + "/override", {});
      setOverrideNote(t("tool_override_done", { path: r.override.path }));
      onChanged();
    } catch (e) {
      setSaveError({ error: e });
    } finally {
      setBusy(false);
    }
  }

  /** The open rule file was renamed in the list: the editor follows it to the new name and keeps what was typed. */
  async function followRename(from: string, to: string) {
    if (!selection || selection.entry !== from) return;
    const typed = text;
    const wasDirty = dirty;
    const next: Selection = { binding: selection.binding, entry: to };
    const mine = ++asked.current;
    setLoading(true);
    setError(null);
    try {
      // The draft of the old name would be orphaned; the typed text is written again under the new one.
      await discardDraft(instance.id, selection.binding, from).catch(() => undefined);
      setSelection(next);
      const r = await api("GET", documentPath(instance.id, next.binding) + entryQuery(next.entry));
      if (mine !== asked.current) return;
      await show(next, r.document, false, mine);
      if (wasDirty) setText(typed);
    } catch (e) {
      if (mine === asked.current) setError(e);
    } finally {
      if (mine === asked.current) setLoading(false);
    }
  }

  // The binding moved (override or another file selected): read the document again from where it is now.
  const bindingsKey = JSON.stringify(bindings.map((b) => [b.id, b.declared, b.root, b.exists]));
  const firstKey = useRef(bindingsKey);
  useEffect(() => {
    if (firstKey.current === bindingsKey) return;
    firstKey.current = bindingsKey;
    if (selection) void open(selection);
    // Only a change of the bindings re-opens the file.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bindingsKey]);

  return (
    <div className="files">
      {instance.adapter === "semgrep" ? <RulesList instance={instance.id} component={instance.component ?? null} current={selection?.entry ?? null} refreshKey={rulesKey} onOpen={(binding, entry) => open({ binding, entry })} onRenamed={(from, to) => void followRename(from, to)} onChanged={() => setRulesKey((n) => n + 1)} /> : null}
      <section aria-label={t("tool_files_label")} className="card flat">
        {bindings.length === 0 ? (
          <p>{t("tool_no_files")}</p>
        ) : (
          <ul className="file-list">
            {bindings.map((b) => (
              <li key={b.id}>
                {b.kind === "file" ? (
                  <button type="button" className="file-item" disabled={b.refused} aria-current={selection?.binding === b.id ? "true" : undefined} onClick={() => open({ binding: b.id, entry: null })}>
                    <Icon name="file" />
                    <span className="grow">
                      <strong>{b.relPath ?? b.declared}</strong>
                      <br />
                      <span className="muted small">
                        {tOr(`role_${b.role}`, b.role)}
                        {b.refused ? ` - ${t("tool_binding_refused")}` : !b.exists ? ` - ${t("tool_binding_missing")}` : ""}
                      </span>
                    </span>
                  </button>
                ) : (
                  <>
                    <div className="file-item">
                      <Icon name="folder" />
                      <span className="grow">
                        <strong>{b.relPath ?? b.declared}</strong>
                        <br />
                        <span className="muted small">{tOr(`role_${b.role}`, b.role)}</span>
                      </span>
                    </div>
                    {(b.files as any[]).length === 0 ? (
                      <p className="small file-sub">{t("tool_dir_empty")}</p>
                    ) : (
                      <ul className="file-sub">
                        {(b.files as any[]).map((f) => (
                          <li key={f.path}>
                            <button type="button" className="file-item" aria-current={selection?.binding === b.id && selection?.entry === f.path ? "true" : undefined} onClick={() => open({ binding: b.id, entry: f.path })}>
                              <Icon name="file" />
                              <code>{f.path}</code>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="stack" aria-live="polite">
        {!selection && bindings.length > 0 ? <p>{t("tool_pick_file")}</p> : null}
        {loading ? <Loading /> : null}
        {error ? <ErrorNotice error={error} /> : null}
        {doc ? (
          <>
            <div className="card flat stack">
              <div className="between wrap">
                <h2>
                  <code>{doc.relPath ?? doc.path}</code>
                </h2>
                <div className="row wrap">
                  <Pill tone={STATE_TONE[doc.state] ?? "blue"}>
                    {doc.state !== "editable" ? <Icon name="lock" /> : null}
                    {tOr(`doc_state_${doc.state}`, doc.state)}
                  </Pill>
                </div>
              </div>
              <dl className="kv">
                <dt>{t("doc_format")}</dt>
                <dd>{doc.format}</dd>
                <dt>{t("doc_revision")}</dt>
                <dd>
                  <code data-testid="revision" title={doc.revision ?? undefined}>{doc.revision ? doc.revision.replace(/^sha256:/, "").slice(0, 12) : "-"}</code>
                </dd>
                {doc.sharedWith.length > 0 ? (
                  <>
                    <dt>{t("doc_shared_with")}</dt>
                    <dd data-testid="shared-with">
                      <div className="row wrap">
                        {(doc.sharedWith as any[]).map((s) => (
                          <Pill key={`${s.tool}/${s.binding}`} tone="blue">
                            <Icon name="link" />
                            {t("doc_shared_item", { tool: s.tool, binding: s.binding })}
                          </Pill>
                        ))}
                      </div>
                    </dd>
                  </>
                ) : null}
              </dl>
              {(doc.reasons as any[]).map((r) => (
                <p key={r.code} className="small">
                  {r.message}
                </p>
              ))}
              {doc.text === null && doc.exists ? <div className="notice warn"><Icon name="alert" /><p>{t("doc_not_text")}</p></div> : null}
              {!doc.exists ? (
                <div className="notice" data-testid="doc-missing">
                  <Icon name="info" />
                  <div className="stack tight grow">
                    <p>{t("doc_missing")}</p>
                    {editable && !selection?.entry ? (
                      <div className="row wrap">
                        <button type="button" className="btn primary" disabled={busy} onClick={createFromTemplate}>
                          <Icon name="file" />
                          {t("tool_create_template")}
                        </button>
                        <button type="button" className="btn" disabled={busy} onClick={() => setSelecting(true)}>
                          <Icon name="folder" />
                          {t("tool_select_file")}
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}
              {doc.state === "package" || doc.state === "governed" ? (
                <div className="notice" data-testid="doc-override">
                  <Icon name="lock" />
                  <div className="stack tight grow">
                    <p>{doc.state === "package" ? t("tool_override_package") : t("tool_override_governed")}</p>
                    <div>
                      <button type="button" className="btn" disabled={busy || governedMode} onClick={makeOverride}>
                        <Icon name="copy" />
                        {t("tool_override_create")}
                      </button>
                    </div>
                    {governedMode ? <p className="small">{t("tool_override_blocked_governed")}</p> : null}
                  </div>
                </div>
              ) : null}
              {overrideNote ? (
                <div className="notice ok" role="status" data-testid="override-note">
                  <Icon name="check" />
                  <p>{overrideNote}</p>
                </div>
              ) : null}
            </div>

            {doc.text !== null || !doc.exists ? (
              <>
                <Editor key={`${doc.identity}:${doc.revision}`} value={text} format={doc.format} readOnly={!editable} label={t("doc_editor_label", { file: doc.relPath ?? doc.path })} onChange={setText} line={goLine} />
                {restored ? (
                  <div className="notice" role="status" data-testid="draft-restored">
                    <Icon name="alert" />
                    <div className="stack tight">
                      <p>{eb("restored", { when: formatDateTime(restored.updatedAt) })}</p>
                      {restored.stale ? <p className="small">{eb("restored_stale")}</p> : null}
                    </div>
                  </div>
                ) : null}
                <EditBar
                  dirty={dirty}
                  busy={busy}
                  working={working}
                  editable={editable}
                  draftState={draft.state}
                  hasDraft={draft.exists}
                  onValidate={validateNow}
                  onDiff={() => startReview("diff")}
                  onSave={() => startReview("save")}
                  onReload={reloadFromDisk}
                  onDiscardDraft={reloadFromDisk}
                />
                {checked ?? (live?.status === "invalid" ? live : null) ? <ValidationLine validation={checked ?? live} /> : null}
                {dirty && (checked ?? live)?.status === "invalid" ? (
                  <div className="notice warn" role="status" data-testid="visual-suspended">
                    <Icon name="lock" />
                    <p>{eb("visual_suspended")}</p>
                  </div>
                ) : null}
              </>
            ) : null}
            {saved ? <div className="notice ok" role="status"><Icon name="check" /><p>{saved}</p></div> : null}
            {saveError ? <Failure error={saveError.error} onRetry={saveError.error instanceof SessionLostError && saveError.mode ? () => void startReview(saveError.mode) : undefined} /> : null}
          </>
        ) : null}
      </section>

      {selecting && selection ? (
        <SelectFileDialog
          instance={instance.id}
          binding={selection.binding}
          current={bindings.find((b) => b.id === selection.binding)?.relPath ?? ""}
          onClose={() => setSelecting(false)}
          onDone={() => {
            setSelecting(false);
            onChanged();
          }}
        />
      ) : null}

      {review && reviewed ? (
        <Dialog title={review.mode === "diff" ? eb("diff_only_title") : t("diff_title")} keepOpen={busy} onClose={() => { if (!busy) closeReview(); }} wide>
          <DiffView diff={reviewed.preview.diff} />
          <ValidationLine validation={reviewed.preview.validation} />
          {review.mode === "save" && reviewed.preview.validation?.status === "invalid" ? (
            <label className="row">
              <input type="checkbox" checked={review.allowInvalid} onChange={(e) => setReview({ ...review, allowInvalid: e.target.checked })} />
              {t("validation_allow_invalid")}
            </label>
          ) : null}
          <div className="row wrap">
            {review.mode === "save" ? (
              <button type="button" className="btn primary" disabled={busy || (reviewed.preview.validation?.status === "invalid" && !review.allowInvalid)} onClick={confirmSave}>
                {busy ? <Spinner /> : <Icon name="check" />}
                {busy ? t("saving") : t("save")}
              </button>
            ) : null}
            <button type="button" className="btn" disabled={busy} onClick={closeReview}>
              <Icon name="back" />
              {t("back_to_editor")}
            </button>
          </div>
        </Dialog>
      ) : null}

      {conflict ? (
        <Dialog title={t("conflict_title")} onClose={() => setConflict(null)} wide>
          <div className="notice warn" role="alert">
            <Icon name="alert" />
            <p>{t("conflict_lead")}</p>
          </div>
          <div className="three">
            <div className="pane" data-testid="conflict-base">
              <h3>{t("conflict_base")}</h3>
              <span className="muted small">{t("conflict_revision", { revision: shortRevision(conflict.base.revision) })}</span>
              <pre>{conflict.base.text ?? ""}</pre>
            </div>
            <div className="pane" data-testid="conflict-local">
              <h3>{t("conflict_local")}</h3>
              <span className="muted small">{t("conflict_revision", { revision: shortRevision(conflict.local.revision) })}</span>
              <pre>{conflict.local.text ?? ""}</pre>
            </div>
            <div className="pane" data-testid="conflict-current">
              <h3>{t("conflict_current")}</h3>
              <span className="muted small">{conflict.current.exists ? t("conflict_revision", { revision: shortRevision(conflict.current.revision) }) : t("conflict_removed")}</span>
              <pre>{conflict.current.text ?? ""}</pre>
            </div>
          </div>
          <h3>{t("conflict_diff")}</h3>
          <DiffView diff={conflict.diff} />
          <div className="row wrap">
            <button type="button" className="btn primary" onClick={() => setConflict(null)}>
              <Icon name="edit" />
              {t("conflict_keep_editing")}
            </button>
            <button type="button" className="btn danger" onClick={reloadFromDisk}>
              <Icon name="refresh" />
              {t("conflict_reload")}
            </button>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

export default function ToolScreen({ params }: { params: Record<string, string> }) {
  const id = params.instance as string;
  const tools = useAsync(() => api("GET", "/api/tools/" + encodeURIComponent(id)), "tool:" + id);
  const execution = useAsync(() => api<{ execution: ToolExecutionData }>("GET", "/api/tools/" + encodeURIComponent(id) + "/execution"), "tool-exec:" + id);
  // A tool the project does not know at all answers 404 here too (the page already says so); any other failure is shown.
  const executionFailed = execution.error !== null && !(execution.error instanceof ApiError && execution.error.status === 404);
  const origins = useAsync(() => api<{ tested: Record<string, string> }>("GET", "/api/tool-origins").catch(() => null), "tool-origins");
  const [editing, setEditing] = useState(false);
  const failure = tools.error instanceof ApiError && tools.error.status === 404;
  const instance = (tools.data as any)?.instance;
  const reloadAll = () => {
    tools.reload();
    execution.reload();
    origins.reload();
  };
  return (
    <div className="stack">
      <PageHeader
        icon="tools"
        title={t("tool_title", { tool: id })}
        actions={
          <a className="btn" href="#/tools">
            <Icon name="back" />
            {t("tool_all_tools")}
          </a>
        }
      />
      <Updating active={tools.reloading || execution.reloading} />
      {tools.loading && !instance ? <Loading /> : null}
      {failure ? <DeclaredInstance id={id} /> : tools.error ? <ErrorNotice error={tools.error} onRetry={tools.reload} /> : null}
      {instance ? <ToolHeader instance={instance} execution={execution.data?.execution ?? null} loading={execution.loading} /> : null}
      {instance ? <CheckRulesPanel adapter={instance.adapter} /> : null}
      {instance?.adapter === "generic-command" ? <OwnToolPanel id={id} tested={origins.data ? id in origins.data.tested : null} onEdit={() => setEditing(true)} onTested={reloadAll} /> : null}
      {instance ? <ToolTabs instance={instance} onChanged={reloadAll} /> : null}
      {execution.data?.execution ? <ExecutionPanel execution={execution.data.execution} /> : null}
      {executionFailed ? <ErrorNotice error={execution.error} onRetry={execution.reload} /> : null}
      {editing ? (
        <EditOwnTool
          id={id}
          onClose={(saved) => {
            setEditing(false);
            if (saved) reloadAll();
          }}
        />
      ) : null}
    </div>
  );
}

/** An own tool: what it is, the six-step edit and "Testar agora" (with the `Não testada` state). */
function OwnToolPanel({ id, tested, onEdit, onTested }: { id: string; tested: boolean | null; onEdit: () => void; onTested: () => void }) {
  const governed = useShell().info?.mode === "governed";
  return (
    <section className="card flat stack" aria-labelledby="own-tool-title" data-testid="own-tool-panel">
      <div className="between wrap">
        <h2 id="own-tool-title">{t("tools_own_edit_title")}</h2>
        <div className="row wrap">
          <Pill tone="blue">{t("tools_origin_own")}</Pill>
          {tested === false ? <Pill tone="gold">{t("tools_origin_untested")}</Pill> : null}
        </div>
      </div>
      <p className="small">{t("tools_own_edit_lead")}</p>
      <div className="row wrap">
        <button type="button" className="btn primary" disabled={governed} data-testid="own-tool-edit" onClick={onEdit}>
          <Icon name="terminal" />
          {t("tools_card_edit_own", { tool: id })}
        </button>
      </div>
      <OwnTest id={id} onTested={onTested} />
    </section>
  );
}

/**
 * An instance that is not in tools.yml: when a template declares it and it has a settings form (oasdiff of the OpenAPI
 * template), the form is shown and its first save creates the entry; otherwise the plain "not found".
 */
function DeclaredInstance({ id }: { id: string }) {
  // Every instance the effective configuration has (the tools file's or a template's) has a derived settings form.
  const form = useAsync(() => api<{ form: { instance: { adapter: string } } }>("GET", "/api/forms/derived/instance/" + encodeURIComponent(id)).catch(() => null), "declared-form:" + id);
  if (form.loading) return <Loading />;
  const adapter = form.data?.form.instance.adapter;
  if (!adapter) return <p>{t("tool_missing", { tool: id })}</p>;
  return (
    <div className="stack">
      <div className="notice" role="status" data-testid="tool-declared">
        <Icon name="info" />
        <p className="small">{t("tool_declared_by_template", { tool: id })}</p>
      </div>
      <CheckRulesPanel adapter={adapter} />
      <OptionsTab instance={{ id, adapter, hasForm: true }} active openFile={() => undefined} />
    </div>
  );
}

interface CheckRulesView {
  reads: string | null;
  license: string | null;
  portedFrom: { project: string; version: string; license: string; url: string };
  rules: Array<{ id: string; label: string; severity: "high" | "medium" | "low"; review: boolean }>;
}

const SEVERITY_TONE: Record<string, "red" | "gold" | "blue"> = { high: "red", medium: "gold", low: "blue" };

/**
 * A native text check (agent-config, env-files): what it reads, its rules with their severities, its license and the
 * project its rules came from. Read only: a rule is switched in the profile editor, where the origin of the choice shows.
 */
function CheckRulesPanel({ adapter }: { adapter: string }) {
  const view = useAsync(() => api<{ check: CheckRulesView | null }>("GET", "/api/tool-rules/" + encodeURIComponent(adapter)).catch(() => null), "tool-rules:" + adapter);
  const check = view.data?.check;
  if (!check) return null;
  return (
    <section className="card flat stack" aria-labelledby="check-rules-title" data-testid="check-rules">
      <h2 id="check-rules-title">{t("tool_rules_title")}</h2>
      {check.reads ? (
        <div className="stack tight">
          <h3>{t("tool_rules_reads")}</h3>
          <p className="small" data-testid="check-reads">{check.reads}</p>
        </div>
      ) : null}
      <h3>{t("tool_rules_list", { count: check.rules.length })}</h3>
      <ul className="stack tight" data-testid="check-rule-list">
        {check.rules.map((rule) => (
          <li key={rule.id} className="between wrap" data-rule={rule.id}>
            <span className="grow">
              {rule.label}
              <br />
              <code className="small muted">{rule.id}</code>
            </span>
            <span className="row wrap">
              <Pill tone={SEVERITY_TONE[rule.severity] ?? "blue"}>
                <Icon name={rule.severity === "low" ? "info" : "alert"} />
                <span className="sr-only">{t("tool_rules_severity")}: </span>
                {t(`tool_rules_severity_${rule.severity}`)}
              </Pill>
              {rule.review ? (
                <Pill tone="blue">
                  <Icon name="eye" />
                  {t("tool_rules_review")}
                </Pill>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
      <p className="small">{t("tool_rules_blocking")}</p>
      <dl className="kv">
        <dt>{t("tool_rules_license")}</dt>
        <dd data-testid="check-license">{check.license ?? "-"}</dd>
        <dt>{t("tool_rules_origin")}</dt>
        <dd data-testid="check-origin">
          <a href={check.portedFrom.url} target="_blank" rel="noreferrer noopener">
            {t("tool_rules_origin_value", { project: check.portedFrom.project, version: check.portedFrom.version, license: check.portedFrom.license })}
          </a>
        </dd>
      </dl>
      <p className="small">
        {t("tool_rules_switch")}{" "}
        <a href="#/config" data-testid="check-profile-link">
          {t("tool_rules_switch_link")}
        </a>
      </p>
    </section>
  );
}

function runtimeLabel(target: ToolExecutionData["target"]): string {
  switch (target.where) {
    case "extension-image":
      return target.reference ? t("tool_header_runtime_extension", { image: target.reference }) : t("tool_header_runtime_extension_missing");
    case "ready-image":
      return t("tool_header_runtime_ready", { image: target.reference ?? "" });
    case "tools-image":
      return t("tool_header_runtime_tools");
    case "host":
      return t("tool_header_runtime_native");
  }
}

/** Name, component, runtime, version, availability and support level of the instance. */
function ToolHeader({ instance, execution, loading }: { instance: any; execution: ToolExecutionData | null; loading: boolean }) {
  const availability = execution?.availability;
  const version = execution?.toolVersion ?? null;
  const runtime = execution?.target ? runtimeLabel(execution.target)
    : t(instance.runner === "container" ? "tools_card_runner_container" : "tools_card_runner_local");
  const toolsImageReference = execution?.target?.where === "tools-image" ? execution.target.reference : null;
  let versionLabel = t("tool_header_version_unknown");
  if (execution?.versionOrigin === "not-reported") versionLabel = t("tool_header_version_not_reported");
  else if (version !== null) {
    if (execution?.versionOrigin === "image-inventory") versionLabel = t("tool_header_version_inventory", { version });
    else if (execution?.versionOrigin === "adapter") {
      versionLabel = t(execution.target?.where === "host" ? "tool_header_version_host" : "tool_header_version_adapter", { version });
    } else versionLabel = version;
  }
  return (
    <section className="card flat stack" aria-label={t("tool_header_label")} data-testid="tool-header">
      <div className="row wrap">
        <Pill tone={SUPPORT_TONE[instance.supportLevel] ?? "blue"}>
          <span className="sr-only">{t("tool_header_support")}: </span>
          {tOr("support_" + instance.supportLevel, instance.supportLevel)}
        </Pill>
        {availability ? (
          <Pill tone={availability.status === "available" ? "green" : "gold"}>
            <span className="sr-only">{t("tool_header_availability")}: </span>
            {tOr("tools_availability_" + availability.status, availability.status)}
          </Pill>
        ) : loading ? (
          <Pill>{t("tools_availability_checking")}</Pill>
        ) : null}
        <Pill tone={instance.enabled ? "green" : "gold"}>
          <Icon name={instance.enabled ? "check" : "power"} />
          {instance.enabled ? t("tools_enabled") : t("tools_disabled")}
        </Pill>
      </div>
      <dl className="kv">
        <dt>{t("tool_header_adapter")}</dt>
        <dd>{instance.adapter}</dd>
        <dt>{t("tool_header_component")}</dt>
        <dd>{instance.component ?? t("tools_workspace_wide")}</dd>
        <dt>{t("tool_header_runtime")}</dt>
        <dd>
          {runtime}
          {toolsImageReference ? (
            <details>
              <summary>{t("tool_header_image_reference")}</summary>
              <code>{toolsImageReference}</code>
            </details>
          ) : null}
        </dd>
        <dt>{t("tool_header_version")}</dt>
        <dd data-testid="tool-version">{versionLabel}</dd>
      </dl>
      {availability?.reason ? <p className="small">{availability.reason}</p> : null}
    </section>
  );
}

/**
 * Tabs of the tool area: Options first (when the tool has a form), then Files and the others found in screens/tool-area
 * that apply to the instance. The first tab is the one the area opens on. Every panel stays mounted (hidden when not
 * selected), so a draft in one tab survives a switch to another.
 */
function ToolTabs({ instance, onChanged }: { instance: any; onChanged: () => void }) {
  const extra = tabModules.filter((m) => m.tab.applies?.(instance) ?? true);
  const tabs = [{ id: "files", label: t("tool_tab_files"), order: 20 }, ...extra.map((m) => m.tab)].sort((a, b) => a.order - b.order);
  const [selected, setSelected] = useState(() => tabs[0]?.id ?? "files");
  const [target, setTarget] = useState<(FileTarget & { nonce: number }) | null>(null);
  const openFile = (next: FileTarget) => {
    setTarget((prev) => ({ ...next, nonce: (prev?.nonce ?? 0) + 1 }));
    setSelected("files");
  };
  const onKey = (e: KeyboardEvent, index: number) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const next = tabs[(index + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    if (next) {
      setSelected(next.id);
      document.getElementById("tab-" + next.id)?.focus();
    }
  };
  return (
    <>
      <div className="tabs" role="tablist">
        {tabs.map((tab, i) => (
          <button
            key={tab.id}
            type="button"
            className="tab"
            role="tab"
            id={"tab-" + tab.id}
            aria-selected={selected === tab.id}
            aria-controls={"panel-" + tab.id}
            tabIndex={selected === tab.id ? 0 : -1}
            onClick={() => setSelected(tab.id)}
            onKeyDown={(e) => onKey(e, i)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="panel-files" aria-labelledby="tab-files" hidden={selected !== "files"}>
        <FilesTab instance={instance} target={target} onChanged={onChanged} />
      </div>
      {extra.map((m) => {
        const Tab = m.default;
        return (
          <div key={m.tab.id} role="tabpanel" id={"panel-" + m.tab.id} aria-labelledby={"tab-" + m.tab.id} hidden={selected !== m.tab.id}>
            <Tab instance={instance} active={selected === m.tab.id} openFile={openFile} onChanged={onChanged} />
          </div>
        );
      })}
    </>
  );
}
