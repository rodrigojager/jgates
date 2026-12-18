// Proposal transfer (R2): the proposals a person selected in the inventory, copied as text for a coding agent. The
// person picks compact (points at the evidence, for an agent in this workspace) or full (the test bodies too), previews
// the text and its size, then copies it. The text is built by the server (core/regressions/transfer), the same as
// `jgates regressions copy`; nothing is written anywhere. What was left out is listed with its reason, and a body that
// masking changed is named as redacted. The preview is inert text in its own scrolling block.
import { useState } from "react";
import { api } from "../../../../api";
import { ErrorNotice } from "../../../../components/common";
import { Icon } from "../../../../components/icons";
import { useToast } from "../../../../components/Toast";
import { getLocale, t } from "../../../../i18n";
import type { TransferMode, TransferOmission } from "../../../../../../src/core/regressions/transfer";

interface TransferAnswer {
  text: string;
  bytes: number;
  omitted: Array<{ ref: string; reason: TransferOmission }>;
  redacted: string[];
  mode: TransferMode;
  limit: number;
}

const omissionKey = (reason: TransferOmission): string => `semev_proposals_transfer_omitted_${reason.replace(/-/g, "_")}`;

/** The copy of the selected proposals: mode, preview with its size, then copy. */
export function Transfer({ selected, onClear }: { selected: readonly string[]; onClear: () => void }) {
  const toast = useToast();
  const [mode, setMode] = useState<TransferMode>("compact");
  const [state, setState] = useState<{ busy: boolean; preview: TransferAnswer | null; error: unknown; for: string }>({ busy: false, preview: null, error: null, for: "" });
  const [manual, setManual] = useState(false);
  const key = `${mode}|${selected.join(",")}`;
  // A preview of another selection or mode is not this copy's.
  const preview = state.for === key ? state.preview : null;

  const load = () => {
    setManual(false);
    setState({ busy: true, preview: null, error: null, for: key });
    const query = `refs=${encodeURIComponent(selected.join(","))}&mode=${mode}&locale=${encodeURIComponent(getLocale())}`;
    api<{ transfer: TransferAnswer }>("GET", `/api/semantic/proposals/transfer?${query}`).then(
      (answer) => setState({ busy: false, preview: answer.transfer, error: null, for: key }),
      (error: unknown) => setState({ busy: false, preview: null, error, for: key }),
    );
  };
  const copy = async (): Promise<void> => {
    if (!preview) return;
    try {
      await navigator.clipboard.writeText(preview.text);
      setManual(false);
      toast(t("semev_proposals_transfer_copied"), "ok");
    } catch {
      // No clipboard here: the preview stays selected to be copied by hand.
      setManual(true);
      toast(t("semev_proposals_transfer_copy_manual"), "warn");
    }
  };

  return (
    <section className="stack" style={{ gap: 8, minWidth: 0 }} aria-labelledby="semev-proposals-transfer-title" data-testid="semev-proposals-transfer">
      <h4 id="semev-proposals-transfer-title" style={{ margin: 0 }}>{t("semev_proposals_transfer_title")}</h4>
      <p className="small muted" style={{ margin: 0 }}>{t("semev_proposals_transfer_hint")}</p>
      <p className="small" style={{ margin: 0 }} data-testid="semev-proposals-transfer-count">
        {t("semev_proposals_transfer_selected", { count: selected.length })}
      </p>
      <fieldset className="row wrap" style={{ gap: 12, border: 0, padding: 0, margin: 0 }}>
        <legend className="small">{t("semev_proposals_transfer_mode")}</legend>
        {(["compact", "full"] as const).map((m) => (
          <label key={m} className="row" style={{ gap: 4 }}>
            <input type="radio" name="semev-proposals-transfer-mode" value={m} checked={mode === m} onChange={() => setMode(m)} data-testid={`semev-proposals-transfer-mode-${m}`} />
            <span>{t(`semev_proposals_transfer_mode_${m}`)}</span>
          </label>
        ))}
      </fieldset>
      <p className="small muted" style={{ margin: 0 }}>{t(`semev_proposals_transfer_mode_${mode}_help`)}</p>
      {selected.length === 0 ? (
        <p className="small" data-testid="semev-proposals-transfer-empty">{t("semev_proposals_transfer_none")}</p>
      ) : (
        <div className="row wrap" style={{ gap: 8 }}>
          <button type="button" className="btn" onClick={load} disabled={state.busy} data-testid="semev-proposals-transfer-preview">
            <Icon name="eye" /> {state.busy ? t("semev_proposals_transfer_preview_busy") : t("semev_proposals_transfer_preview")}
          </button>
          {preview ? (
            <button type="button" className="btn primary" onClick={() => void copy()} data-testid="semev-proposals-transfer-copy">
              <Icon name="copy" /> {t("semev_proposals_transfer_copy")}
            </button>
          ) : null}
          <button type="button" className="btn" onClick={onClear} data-testid="semev-proposals-transfer-clear">
            {t("semev_proposals_transfer_clear")}
          </button>
        </div>
      )}
      {state.for === key && state.error ? <ErrorNotice error={state.error} onRetry={load} /> : null}
      {preview ? (
        <div className="stack" style={{ gap: 6, minWidth: 0 }} data-testid="semev-proposals-transfer-result">
          <span className="small" data-testid="semev-proposals-transfer-size">
            {t("semev_proposals_transfer_size", { bytes: preview.bytes, limit: preview.limit })}
          </span>
          {preview.omitted.length > 0 ? (
            <div className="notice warn" role="status" data-testid="semev-proposals-transfer-omitted">
              <Icon name="alert" />
              <div className="stack" style={{ gap: 2, minWidth: 0 }}>
                <span>{t("semev_proposals_transfer_omitted", { count: preview.omitted.length })}</span>
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {preview.omitted.map((o) => (
                    <li key={`${o.ref}-${o.reason}`} style={{ overflowWrap: "anywhere" }} data-reason={o.reason}>
                      <span className="small muted">{o.ref}</span> {t(omissionKey(o.reason))}
                    </li>
                  ))}
                </ul>
                {preview.omitted.some((o) => o.reason === "over-limit") ? <span className="small">{t("semev_proposals_transfer_smaller", { limit: preview.limit })}</span> : null}
              </div>
            </div>
          ) : null}
          {preview.redacted.length > 0 ? (
            <div className="notice warn" role="status" data-testid="semev-proposals-transfer-redacted">
              <Icon name="alert" />
              <span style={{ overflowWrap: "anywhere" }}>{t("semev_proposals_transfer_redacted", { refs: preview.redacted.join(", ") })}</span>
            </div>
          ) : null}
          {manual ? <p className="small">{t("semev_proposals_transfer_manual_hint")}</p> : null}
          <textarea
            readOnly
            rows={14}
            value={preview.text}
            aria-label={t("semev_proposals_transfer_text")}
            style={{ width: "100%", fontFamily: "monospace", whiteSpace: "pre", overflow: "auto" }}
            onFocus={(e) => e.currentTarget.select()}
            data-testid="semev-proposals-transfer-text"
          />
        </div>
      ) : null}
    </section>
  );
}
