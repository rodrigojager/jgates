// "Não se aplica" on a requirement, a section or a chapter: the required reason (3 to 300 characters), the entry that will
// be written to .jgates/asvs.json shown before saving (from the same code as the write: a preview request), then the write.
// The undo is offered by the screen after the write.
import { useEffect, useRef, useState } from "react";
import { SessionLostError, api } from "../../api";
import { DiffView } from "../../components/DiffView";
import { Dialog, ErrorNotice, Spinner } from "../../components/common";
import { Icon } from "../../components/icons";
import { useReviewedSave } from "../../components/reviewed-save";
import { t } from "../../i18n";

const FILE = ".jgates/asvs.json";
const REASON_MIN = 3;
const REASON_MAX = 300;

export interface Target {
  id: string;
  label: string;
  kind: "requirement" | "section" | "chapter";
  /** A suggestion's reason: the field starts filled with it and stays editable. */
  reason?: string;
}

interface Preview {
  diff: string;
  created: boolean;
  revision: string;
  reviewHash: string;
}

export interface Written {
  undo: { file: string; expectedRevision: string; previous: string | null };
}

export function NotApplicableDialog({ target, revision, lang, onClose, onWritten }: { target: Target; revision: string; lang: string; onClose: () => void; onWritten: (info: Written) => void }) {
  const [reason, setReason] = useState(() => (target.reason ?? "").slice(0, REASON_MAX));
  const [previewError, setPreviewError] = useState<unknown>(null);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const keepEditing = useRef<HTMLButtonElement>(null);

  const trimmed = reason.trim();
  const payload = { action: "not-applicable" as const, id: target.id, reason, expectedRevision: revision };
  const { reviewed, review, clear } = useReviewedSave<typeof payload, Preview>(payload);
  const preview = reviewed?.preview;
  const endpoint = `/api/coverage/asvs/decisions?lang=${encodeURIComponent(lang)}`;
  const valid = trimmed.length >= REASON_MIN && trimmed.length <= REASON_MAX;
  const dirty = trimmed !== (target.reason ?? "").slice(0, REASON_MAX).trim() && trimmed !== "";
  const refreshPreview = () => setPreviewAttempt((attempt) => attempt + 1);
  const requestClose = (): void => {
    if (saving) return;
    if (!dirty) onClose();
    else setConfirmDiscard(true);
  };
  useEffect(() => {
    if (confirmDiscard) keepEditing.current?.focus();
  }, [confirmDiscard]);

  // The entry that will be written: asked again when the reason changes.
  useEffect(() => {
    setPreviewError(null);
    setSaveError(null);
    if (!valid) {
      setLoadingPreview(false);
      return;
    }
    let live = true;
    setLoadingPreview(true);
    const timer = setTimeout(() => {
      review((snapshot) => api<Preview>("POST", endpoint, { ...snapshot, preview: true })).then(
        () => {
          if (!live) return;
          setLoadingPreview(false);
        },
        (e) => {
          if (!live) return;
          setPreviewError(e);
          setLoadingPreview(false);
        },
      );
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [valid, endpoint, review, previewAttempt]);

  const submit = async (): Promise<void> => {
    if (!reviewed || saving || confirmDiscard || loadingPreview) return;
    setSaving(true);
    setSaveError(null);
    try {
      const r = await api<Written>("POST", endpoint, { ...reviewed.payload, expectedRevision: reviewed.preview.revision, reviewHash: reviewed.preview.reviewHash });
      onWritten({ undo: r.undo });
    } catch (e) {
      if (e instanceof SessionLostError) clear();
      setSaveError(e);
      setSaving(false);
    }
  };

  return (
    <Dialog title={t("asvs_na_title", { id: target.id })} onClose={requestClose} wide keepOpen={dirty || saving}>
      <div className="stack" data-testid="asvs-na-dialog" aria-busy={saving || undefined}>
        {confirmDiscard ? (
          <div className="notice warn" role="alert" data-testid="asvs-na-discard">
            <div className="stack tight grow">
              <strong>{t("asvs_na_discard_title")}</strong>
              <div className="row wrap">
                <button type="button" className="btn primary" ref={keepEditing} onClick={() => setConfirmDiscard(false)} data-testid="asvs-na-keep">
                  <Icon name="edit" />
                  {t("asvs_na_discard_keep")}
                </button>
                <button type="button" className="btn danger" onClick={onClose} data-testid="asvs-na-discard-yes">
                  <Icon name="trash" />
                  {t("asvs_na_discard_yes")}
                </button>
              </div>
            </div>
          </div>
        ) : null}
        <p>{t(`asvs_na_lead_${target.kind}`, { target: target.label })}</p>
        <label className="stack" style={{ gap: 4 }}>
          <span>{t("asvs_na_reason_field")}</span>
          <input type="text" value={reason} maxLength={REASON_MAX} required disabled={saving} aria-describedby="asvs-na-reason-hint" onChange={(e) => setReason(e.target.value)} data-testid="asvs-na-reason" />
        </label>
        <p className="small muted" id="asvs-na-reason-hint">
          {t("asvs_na_reason_hint", { min: REASON_MIN, max: REASON_MAX })}
        </p>
        <section className="stack" style={{ gap: 6 }} aria-labelledby="asvs-na-entry-title" data-testid="asvs-na-entry">
          <strong id="asvs-na-entry-title">{t("asvs_na_entry_title", { file: FILE })}</strong>
          {!valid ? (
            <p className="small muted" data-testid="asvs-na-entry-wait">
              {t("asvs_na_entry_wait")}
            </p>
          ) : loadingPreview ? (
            <p className="small">
              <Spinner /> {t("asvs_na_entry_loading")}
            </p>
          ) : previewError ? (
            <ErrorNotice error={previewError} onRetry={refreshPreview} />
          ) : preview ? (
            <>
              <p className="small">{preview.created ? t("asvs_na_entry_created", { file: FILE }) : t("asvs_na_entry_added", { file: FILE })}</p>
              <div data-testid="asvs-na-diff">
                <DiffView diff={preview.diff} />
              </div>
            </>
          ) : null}
        </section>
        {saveError ? <ErrorNotice error={saveError} onRetry={saveError instanceof SessionLostError ? refreshPreview : undefined} /> : null}
        <div className="row wrap">
          <button type="button" className="btn primary" disabled={!reviewed || saving || loadingPreview || confirmDiscard} onClick={() => void submit()} data-testid="asvs-na-save">
            {saving ? <Spinner /> : <Icon name="check" />}
            {t(saving ? "saving" : "asvs_na")}
          </button>
          <button type="button" className="btn" disabled={saving} onClick={requestClose} data-testid="asvs-na-cancel">
            <Icon name="x" />
            {t("cancel")}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
