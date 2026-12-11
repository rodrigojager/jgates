import { useEffect, useId, useRef, useState } from "react";
import { api, ApiError } from "../../api";
import { Dialog, ErrorNotice, Loading, Pill, Spinner, useAsync } from "../../components/common";
import { formatSize } from "../../components/format";
import { Icon } from "../../components/icons";
import { ActionBar } from "../../components/page";
import { useToast } from "../../components/Toast";
import { t } from "../../i18n";
import { byteLength, entryParts, normalized, partKey, type Draft, type Entry, type InstructionMode, type PartSummary, type PartTexts, type WriteAnswer } from "./model";

// One open entry of the instructions screen: the method's own text (read-only), the project's text in an editor, the
// choice between replacing and adding when the entry is a stage, and the three actions (save, discard, restore the
// default). What is typed and not saved lives in the screen (drafts), so closing the entry or opening another method
// never loses it.

const SAVE_ROUTE = "/api/config/semantic/instructions";
/** A default text longer than this starts folded: the first lines show, the rest is one click away. */
const LONG_CHARS = 900;
const LONG_LINES = 12;

const targetQuery = (part: PartSummary, extra: Record<string, string> = {}): string => new URLSearchParams({ ...(part.method ? { method: part.method } : {}), part: part.part, ...extra }).toString();

/** The mode an entry opens in: the one the project already uses or was typing, else adding (it keeps following the default). */
function startingMode(entry: Entry, drafts: Readonly<Record<string, Draft>>): InstructionMode {
  if (!entry.append) return "replace";
  if (!entry.replace) return "append";
  const touched = (part: PartSummary): boolean => part.state === "customized" || part.problems.length > 0 || drafts[partKey(part)] !== undefined;
  return touched(entry.replace) && !touched(entry.append) ? "replace" : "append";
}

/** The method's own text: read-only, selectable, and folded when it is long. */
function DefaultText({ text, name }: { text: string; name: string }) {
  const id = useId();
  const long = text.length > LONG_CHARS || text.split("\n").length > LONG_LINES;
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="stack tight" data-testid="semins-default">
      <div className="between wrap">
        <h3>{t("semins_default_title")}</h3>
        {long ? (
          <button type="button" className="btn link-btn" aria-expanded={expanded} aria-controls={`${id}-text`} onClick={() => setExpanded(!expanded)} data-testid="semins-default-toggle">
            <Icon name="eye" />
            {t(expanded ? "semins_default_collapse" : "semins_default_expand")}
          </button>
        ) : null}
      </div>
      {/* The methods' own texts are written in English, whatever the language of the interface. */}
      <pre id={`${id}-text`} className="log semins-default" lang="en" tabIndex={0} aria-label={t("semins_default_label", { name })} {...(long && !expanded ? { "data-collapsed": "true" } : {})}>
        {text}
      </pre>
    </div>
  );
}

/** "Restore the default": the project's file of the part is deleted, after the person confirms. */
function RestoreDialog({ part, unsaved, onClose, onDone }: { part: PartTexts; unsaved: boolean; onClose: () => void; onDone: (answer: WriteAnswer) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      onDone(await api<WriteAnswer>("DELETE", `${SAVE_ROUTE}?${targetQuery(part, part.sha256 ? { expected: part.sha256 } : {})}`));
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  };
  return (
    <Dialog title={t("semins_restore_title")} onClose={onClose}>
      <div className="stack">
        <p>{t(part.mode === "replace" ? "semins_restore_text_replace" : "semins_restore_text_append", { file: part.file })}</p>
        {unsaved ? <p className="small">{t("semins_restore_unsaved")}</p> : null}
        {error ? <ErrorNotice error={error} /> : null}
        <div className="row wrap">
          <button type="button" className="btn danger" disabled={busy} onClick={() => void remove()} data-testid="semins-restore-confirm" {...(busy ? { "aria-busy": true } : {})}>
            {busy ? <Spinner /> : <Icon name="trash" />}
            {t("semins_restore")}
          </button>
          <button type="button" className="btn" onClick={onClose}>
            <Icon name="x" />
            {t("cancel")}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

/** Why a save was refused: the server's own sentences, or the way out of a file that changed meanwhile. */
function Refusal({ error, onReload }: { error: unknown; onReload: () => void }) {
  if (!(error instanceof ApiError)) return <ErrorNotice error={error} />;
  if (error.code === "REVISION_CONFLICT") {
    return (
      <div className="notice warn" role="alert" data-testid="semins-conflict">
        <Icon name="alert" />
        <div className="grow stack tight">
          <strong>{t("semins_conflict_title")}</strong>
          <p>{error.message}</p>
          <div>
            <button type="button" className="btn" onClick={onReload} data-testid="semins-conflict-reload">
              <Icon name="refresh" />
              {t("semins_conflict_reload")}
            </button>
          </div>
        </div>
      </div>
    );
  }
  const problems: Array<{ message: string }> = Array.isArray(error.body.problems) ? error.body.problems.filter((p: unknown): p is { message: string } => typeof (p as { message?: unknown })?.message === "string") : [];
  if (problems.length === 0) return <ErrorNotice error={error} />;
  return (
    <div className="notice error" role="alert" data-testid="semins-refusal">
      <Icon name="alert" />
      <div className="grow stack tight">
        <strong>{t("semins_refused_title")}</strong>
        {problems.map((p) => (
          <p key={p.message}>{p.message}</p>
        ))}
      </div>
    </div>
  );
}

interface EntryBodyProps {
  entry: Entry;
  /** The entry's title, to name its texts. */
  name: string;
  limitBytes: number;
  /** The mode asked for by a link to this entry. */
  startMode?: InstructionMode;
  /** The governed mode fixes the configuration: everything is read-only, and every control that writes says why. */
  locked: boolean;
  drafts: Readonly<Record<string, Draft>>;
  onDraft: (key: string, draft: Draft | null) => void;
  /** A write happened: the list of the screen is replaced by the one the server answered. */
  onWritten: (answer: WriteAnswer) => void;
  /** The texts just read do not match the list (a file changed outside the screen): the list must be read again. */
  onStale: () => void;
  /** Puts the focus back on the entry's own header (after an action whose button is no longer available). */
  focusHead: () => void;
}

export function EntryBody({ entry, name, limitBytes, startMode, locked, drafts, onDraft, onWritten, onStale, focusHead }: EntryBodyProps) {
  const id = useId();
  const toast = useToast();
  const parts = entryParts(entry);
  const loaded = useAsync<Record<string, PartTexts>>(async (signal) => {
    const answers = await Promise.all(parts.map((p) => api<{ part: PartTexts }>("GET", `/api/semantic/instructions/part?${targetQuery(p)}`, undefined, signal)));
    return Object.fromEntries(answers.map((a) => [a.part.part, a.part]));
  }, entry.id);
  const [mode, setMode] = useState<InstructionMode>(() => startMode ?? startingMode(entry, drafts));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ key: string; error: unknown } | null>(null);
  const [restoring, setRestoring] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  // After a restore the dialog hands the focus back to the button that opened it, which then has nothing left to
  // remove: once the dialog is gone the focus goes to the entry's own line instead.
  const restored = useRef(false);
  useEffect(() => {
    if (restoring || !restored.current) return;
    restored.current = false;
    focusHead();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restoring]);

  // A file created, changed or removed outside the screen shows when its part is read: the list (the pills, the
  // warning) is then read again, once for each reading.
  const checked = useRef<unknown>(null);
  useEffect(() => {
    const read = loaded.data;
    if (!read || checked.current === read) return;
    checked.current = read;
    const differs = (part: PartSummary): boolean => {
      const now = read[part.part];
      return now !== undefined && (now.sha256 !== part.sha256 || now.state !== part.state || now.problems.length !== part.problems.length);
    };
    if (parts.some(differs)) onStale();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded.data]);

  if (loaded.error) return <ErrorNotice error={loaded.error} onRetry={loaded.reload} />;
  if (!loaded.data) return <Loading />;

  const summary = ((mode === "replace" ? entry.replace : entry.append) ?? parts[0]) as PartSummary;
  const texts = loaded.data[summary.part];
  if (!texts) return <ErrorNotice error={new ApiError(404, "INSTRUCTION_PART_NOT_FOUND", summary.part, null, {})} onRetry={loaded.reload} />;
  const both = entry.replace !== null && entry.append !== null;
  const defaultText = entry.replace ? (loaded.data[entry.replace.part]?.defaultText ?? null) : null;
  const key = partKey(summary);
  const draft = drafts[key];
  const saved = texts.currentText ?? "";
  const value = draft?.text ?? saved;
  const dirty = draft?.dirty === true;
  const blank = normalized(value) === "";
  const used = byteLength(normalized(value));
  const over = used > limitBytes;
  // A file with a problem exists although no text could be read from it: it can still be replaced or removed.
  const hasFile = texts.state === "customized" || texts.problems.length > 0;
  // Read-only with nothing to show: a sentence takes the place of an empty editor.
  const noEditor = locked && saved === "";
  const hintId = `${id}-hint`;
  const problemsId = `${id}-problems`;

  const change = (next: string) => {
    if (failure) setFailure(null);
    // The typing keeps the text it started from as its base, whatever is read later.
    onDraft(key, next === saved ? null : { text: next, base: draft ? draft.base : texts.sha256, dirty: normalized(next) !== saved });
  };

  const written = (answer: WriteAnswer) => {
    onDraft(key, null);
    setFailure(null);
    if (answer.part) loaded.prime({ ...loaded.data, [answer.part.part]: answer.part });
    onWritten(answer);
  };

  const save = async () => {
    setBusy(true);
    setFailure(null);
    try {
      // What must still be on disk is what the typing started from (no file at all included), not what was read since.
      written(await api<WriteAnswer>("PUT", SAVE_ROUTE, { method: summary.method, part: summary.part, text: value, expected: draft ? draft.base : texts.sha256 }));
      toast(t("semins_saved", { file: summary.file }), "ok");
      focusHead();
    } catch (e) {
      setFailure({ key, error: e });
      // The file is not what this screen believed: the list shows its real state while the person decides.
      if (e instanceof ApiError && e.code === "REVISION_CONFLICT") onStale();
    } finally {
      setBusy(false);
    }
  };

  const discard = () => {
    onDraft(key, null);
    setFailure(null);
    editor.current?.focus();
  };

  // The file changed outside the screen: what was typed is dropped and the part is read again.
  const reload = () => {
    onDraft(key, null);
    setFailure(null);
    loaded.reload();
  };

  const saveReason = locked ? t("reason_governed") : !dirty ? t("nothing_changed") : blank ? t("semins_reason_empty") : over ? t("semins_reason_too_large", { used: formatSize(used), limit: formatSize(limitBytes) }) : undefined;
  const discardReason = locked ? t("reason_governed") : draft === undefined ? t("nothing_changed") : undefined;
  const restoreReason = locked ? t("reason_governed") : !hasFile ? t("semins_reason_no_file") : undefined;
  const label = mode === "replace" ? "semins_editor_label_replace" : entry.kind === "stage" ? "semins_editor_label_append" : "semins_editor_label_extra";

  return (
    <>
      {defaultText !== null ? <DefaultText text={defaultText} name={name} /> : <p className="small">{t(entry.kind === "global" ? "semins_append_global_text" : "semins_append_extra_text")}</p>}
      {entry.kind === "criteria" ? <p className="small muted">{t("semins_criteria_note")}</p> : null}
      {both ? (
        <fieldset className="semins-modes" data-testid="semins-modes">
          <legend className="field-label">{t("semins_mode_legend")}</legend>
          {(["append", "replace"] as const).map((m) => {
            const part = (m === "replace" ? entry.replace : entry.append) as PartSummary;
            return (
              <div key={m} className="semins-mode" data-mode={m}>
                <label className="row choice">
                  <input type="radio" name={`${id}-mode`} value={m} checked={mode === m} onChange={() => setMode(m)} aria-describedby={`${id}-mode-${m}`} />
                  <span className="row wrap semins-mode-name">
                    {t(`semins_mode_${m}`)}
                    {part.state === "customized" ? <Pill tone="green">{t("semins_mode_in_use")}</Pill> : null}
                    {part.problems.length > 0 ? <Pill tone="red">{t("semins_state_problem")}</Pill> : null}
                    {drafts[partKey(part)]?.dirty ? <Pill tone="gold">{t("semins_state_unsaved")}</Pill> : null}
                  </span>
                </label>
                <p className="small muted semins-mode-hint" id={`${id}-mode-${m}`}>
                  {t(`semins_mode_${m}_hint`)}
                </p>
              </div>
            );
          })}
        </fieldset>
      ) : entry.replace ? (
        <p className="small muted">{t("semins_mode_replace_hint")}</p>
      ) : null}

      <div className="stack tight" data-testid="semins-field" data-part={summary.part}>
        <div className="between wrap">
          {noEditor ? (
            <span className="field-label">{t(label)}</span>
          ) : (
            <label className="field-label" htmlFor={`${id}-text`}>
              {t(label)}
            </label>
          )}
          {mode === "replace" && defaultText !== null && blank && !locked ? (
            <button type="button" className="btn link-btn" onClick={() => change(defaultText)} data-testid="semins-use-default">
              <Icon name="copy" />
              {t("semins_use_default")}
            </button>
          ) : null}
        </div>
        {noEditor ? (
          <p className="small muted" data-testid="semins-no-text">
            {t("semins_no_text_locked")}
          </p>
        ) : (
          <textarea
            id={`${id}-text`}
            ref={editor}
            className="input semins-editor"
            rows={10}
            value={value}
            readOnly={locked}
            aria-describedby={texts.problems.length > 0 ? `${hintId} ${problemsId}` : hintId}
            aria-invalid={texts.problems.length > 0 || over ? true : undefined}
            onChange={(e) => change(e.target.value)}
            data-testid="semins-editor"
          />
        )}
        <p className="small muted" id={hintId}>
          {locked ? null : (
            <>
              <span className={over ? "field-problem" : undefined} data-testid="semins-size">
                {t("semins_editor_size", { used: formatSize(used), limit: formatSize(limitBytes) })}
              </span>
              {" · "}
            </>
          )}
          {t(hasFile ? "semins_file_exists" : "semins_file_new")} <code data-testid="semins-file">{summary.file}</code>
        </p>
        {texts.sameAsDefault && !dirty ? <p className="small muted">{t("semins_same_as_default")}</p> : null}
      </div>

      {texts.problems.length > 0 ? (
        <div className="notice error" role="alert" id={problemsId} data-testid="semins-part-problems">
          <Icon name="alert" />
          <div className="grow stack tight">
            <strong>{t("semins_part_problems_title")}</strong>
            {texts.problems.map((p) => (
              <p key={`${p.code}:${p.file}`}>{p.message}</p>
            ))}
            {locked ? null : <p className="small">{t("semins_part_problems_fix")}</p>}
          </div>
        </div>
      ) : null}
      {failure && failure.key === key ? <Refusal error={failure.error} onReload={reload} /> : null}

      <ActionBar
        testId="semins-actions"
        secondary={
          <>
            <button type="button" className="btn" disabled={busy || discardReason !== undefined} title={discardReason} onClick={discard} data-testid="semins-discard">
              <Icon name="back" />
              {t("semins_discard")}
            </button>
            <button type="button" className="btn danger" disabled={busy || restoreReason !== undefined} title={restoreReason} onClick={() => setRestoring(true)} data-testid="semins-restore">
              <Icon name="trash" />
              {t("semins_restore")}
            </button>
          </>
        }
        primary={
          <button type="button" className="btn primary" disabled={busy || saveReason !== undefined} title={saveReason} onClick={() => void save()} data-testid="semins-save" {...(busy ? { "aria-busy": true } : {})}>
            {busy ? <Spinner /> : <Icon name="check" />}
            {t("save")}
          </button>
        }
      />
      {restoring ? (
        <RestoreDialog
          part={texts}
          unsaved={draft !== undefined}
          onClose={() => setRestoring(false)}
          onDone={(answer) => {
            restored.current = true;
            setRestoring(false);
            written(answer);
            toast(t("semins_restored", { file: summary.file }), "ok");
          }}
        />
      ) : null}
    </>
  );
}
