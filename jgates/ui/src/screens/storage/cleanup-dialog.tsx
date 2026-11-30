import { useState } from "react";
import { formatSize } from "../../components/format";
import { api } from "../../api";
import { Dialog, ErrorNotice, Loading, Pill, useAsync } from "../../components/common";
import { Icon } from "../../components/icons";
import { t } from "../../i18n";

export interface CleanScope {
  images?: boolean;
  toolsVersion?: string;
  data?: boolean;
  toolchains?: boolean;
  caches?: boolean;
  workspace?: string;
  orphans?: boolean;
  runs?: boolean;
}

export interface CleanupRequest {
  mode: "clean" | "uninstall";
  scope?: CleanScope;
  /** Dialog title. */
  title: string;
}

interface PreviewItem {
  key: string;
  identity?: string;
  resource: string;
  name: string;
  sizeBytes: number;
  action: "remove" | "skip";
  why: string;
  inUse: { code: string; detail: string } | null;
}

interface Preview {
  engine: { state: string };
  items: PreviewItem[];
  totals: { remove: number; skipped: number; removeBytes: number };
  home?: { path: string; sizeBytes: number; removable: boolean };
  keyStore?: { path: string; exists: boolean };
  applied?: {
    removed: number;
    absent: number;
    refused: number;
    freedBytes: number;
    homeRemoved: boolean;
    keyStoreRemoved: boolean;
    lines: Array<{ resource: string; id: string; outcome: "removed" | "absent" | "refused" | "in-use" | "failed"; reason?: string }>;
  };
}

type CleanupOutcome = NonNullable<Preview["applied"]>["lines"][number]["outcome"] | "not-removed";
type CleanupResult = NonNullable<Preview["applied"]> & { outcomes: Array<{ item: PreviewItem; outcome: CleanupOutcome; reason?: string }> };

/** "2,4 GB": decimal units with the comma of the language. */
export const sizeText = formatSize;

/**
 * Shows the exact list (and the sizes) of what a clean or an uninstall would remove, from a dry run, and removes only
 * those objects after the explicit button; the uninstall also needs the typed word. Esc closes it and the focus goes back
 * to the button that opened it (Dialog does that).
 */
export function CleanupDialog({ request, onClose, onDone }: { request: CleanupRequest; onClose: () => void; onDone: () => void }) {
  const uninstall = request.mode === "uninstall";
  const preview = useAsync(() => api<Preview>("POST", "/api/storage/cleanup", { mode: request.mode, ...(request.scope ? { scope: request.scope } : {}), dryRun: true }), `cleanup:${request.mode}:${JSON.stringify(request.scope ?? {})}`);
  const [word, setWord] = useState("");
  const [keepNotes, setKeepNotes] = useState(false);
  const [keys, setKeys] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CleanupResult | null>(null);
  const data = preview.data;
  const removable = data?.items.filter((i) => i.action === "remove") ?? [];
  const skipped = data?.items.filter((i) => i.action === "skip") ?? [];
  const expected = t("storage_uninstall_word");
  const typed = !uninstall || word.trim().toLowerCase() === expected.toLowerCase();

  const run = async () => {
    if (!data) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<Preview>("POST", "/api/storage/cleanup", {
        mode: request.mode,
        ...(request.scope ? { scope: request.scope } : {}),
        dryRun: false,
        items: removable.map((i) => i.key),
        runIdentities: Object.fromEntries(removable.flatMap((i) => i.identity ? [[i.key, i.identity]] : [])),
        confirm: uninstall ? word.trim() : "clean",
        ...(uninstall ? { keepConfigNotes: keepNotes, includeKeyStore: keys } : {}),
      });
      if (!r.applied) return;
      const applied = new Map(r.applied.lines.map((line) => [`${line.resource}:${line.id}`, line]));
      const nowInUse = new Set(r.items.filter((item) => item.action === "skip").map((item) => item.key));
      const outcomes = removable.map((item): CleanupResult["outcomes"][number] => {
        const line = applied.get(item.key);
        return { item, outcome: line?.outcome ?? (nowInUse.has(item.key) ? "in-use" : "not-removed"), ...(line?.reason ? { reason: line.reason } : {}) };
      });
      setResult({ ...r.applied, outcomes });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title={request.title} keepOpen={busy} onClose={() => { if (!busy) (result ? onDone : onClose)(); }}>
      <div className="stack">
        {preview.loading ? <Loading /> : null}
        {preview.error ? <ErrorNotice error={preview.error} /> : null}
        {data && !result ? (
          <>
            {request.scope?.runs ? <p className="small">{t("storage_cleanup_retention_only")}</p> : null}
            {!request.scope?.runs && data.engine.state === "unavailable" ? <p className="small">{t("storage_cleanup_engine_off")}</p> : null}
            <p data-testid="cleanup-summary" aria-live="polite">
              {removable.length === 0 ? t("storage_cleanup_nothing") : t("storage_cleanup_summary", { count: removable.length, size: sizeText(data.totals.removeBytes) })}
            </p>
            {removable.length > 0 ? (
              <ul className="storage-list" data-testid="cleanup-list" aria-label={t("storage_cleanup_list")} tabIndex={0}>
                {removable.map((i) => (
                  <li key={i.key} data-key={i.key}>
                    <span className="small muted">{t(`storage_res_${i.resource}`)}</span> <code>{i.name}</code> <span>{sizeText(i.sizeBytes)}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {skipped.length > 0 ? (
              <div>
                <h3>{t("storage_cleanup_skipped")}</h3>
                <ul className="storage-list" data-testid="cleanup-skipped">
                  {skipped.map((i) => (
                    <li key={i.key}>
                      <Pill tone="gold">{t("storage_in_use")}</Pill> <code>{i.name}</code> <span>{sizeText(i.sizeBytes)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {uninstall && data.home ? (
              <div className="stack tight">
                <p className="small">{t(data.home.removable ? "storage_uninstall_home" : "storage_uninstall_home_unavailable", { path: data.home.path, size: sizeText(data.home.sizeBytes) })}</p>
                <label className="row">
                  <input type="checkbox" checked={keepNotes} onChange={(e) => setKeepNotes(e.target.checked)} />
                  <span>{t("storage_uninstall_keep_notes")}</span>
                </label>
                {data.keyStore?.exists ? (
                  <label className="row">
                    <input type="checkbox" checked={keys} onChange={(e) => setKeys(e.target.checked)} />
                    <span>{t("storage_uninstall_keys")}</span>
                  </label>
                ) : null}
                <p className="small">{t("storage_uninstall_cli_note")}</p>
                <label className="storage-field">
                  <span>{t("storage_uninstall_type", { word: expected })}</span>
                  <input type="text" value={word} onChange={(e) => setWord(e.target.value)} autoComplete="off" spellCheck={false} data-testid="uninstall-word" data-free-text="identifier" />
                </label>
              </div>
            ) : null}
          </>
        ) : null}
        {result ? (
          <div role="status" data-testid="cleanup-result" className="stack tight">
            <p>
              {t("storage_cleanup_done", { count: result.removed, size: sizeText(result.freedBytes) })}
            </p>
            {result.absent > 0 ? <p>{t("storage_cleanup_absent_count", { count: result.absent })}</p> : null}
            {result.refused > 0 ? <p>{t("storage_cleanup_refused_count", { count: result.refused })}</p> : null}
            {result.outcomes.length > 0 ? (
              <ul className="storage-list" tabIndex={0}>
                {result.outcomes.map(({ item, outcome, reason }) => (
                  <li key={item.key}>
                    <Pill tone={outcome === "removed" ? "green" : "gold"}>{t(`storage_cleanup_outcome_${outcome}`)}</Pill>{" "}
                    <code>{item.name}</code>
                    {reason ? <span> {t(`storage_cleanup_reason_${reason}`)}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {uninstall ? (
              <>
                <p>{t(result.homeRemoved ? (keepNotes ? "storage_uninstall_home_notes_kept" : "storage_uninstall_home_removed") : "storage_uninstall_home_left")}</p>
                {keys ? <p>{t(result.keyStoreRemoved ? "storage_uninstall_keys_removed" : "storage_uninstall_keys_left")}</p> : null}
                {!result.homeRemoved || (keys && !result.keyStoreRemoved) ? <p>{t("storage_uninstall_retry")}</p> : null}
              </>
            ) : null}
          </div>
        ) : null}
        {error ? <ErrorNotice error={error} /> : null}
        <div className="row">
          {!result ? (
            <button type="button" className="btn danger" disabled={!data || busy || (removable.length === 0 && !uninstall) || !typed} onClick={run} data-testid="cleanup-confirm">
              <Icon name="x" />
              {uninstall ? t("storage_uninstall_confirm") : t("storage_cleanup_confirm", { count: removable.length })}
            </button>
          ) : null}
          <button type="button" className="btn" disabled={busy} onClick={result ? onDone : onClose}>
            <Icon name={result ? "check" : "x"} />
            {result ? t("close") : t("storage_delete_cancel")}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
