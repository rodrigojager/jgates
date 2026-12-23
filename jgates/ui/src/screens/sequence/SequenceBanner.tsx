import { useEffect, useState } from "react";
import { api } from "../../api";
import { Icon } from "../../components/icons";
import { t } from "../../i18n";

interface Found {
  sequenceId: string;
  status: string;
}

/**
 * A link to the sequence a run belongs to, shown on that run's own screens (the run and its result; nothing when it is
 * not part of a sequence). A sequence that waits for the person (Quality approved, AI review not started) says so, since
 * the overview is the only place to advance or cancel it. `refresh`: a change of it asks again (the run ended, so the
 * sequence may now wait for the person), keeping what is shown until the answer.
 */
export function SequenceBanner({ runId, refresh }: { runId: string; refresh?: boolean }) {
  const [found, setFound] = useState<Found | null>(null);
  useEffect(() => setFound(null), [runId]);
  useEffect(() => {
    if (!/^(run|sem)_/.test(runId)) return;
    const abort = new AbortController();
    api<{ sequences: Array<{ sequenceId: string; record: { status: string; runs: Array<{ runId: string }> } }> }>("GET", "/api/sequences?limit=200", undefined, abort.signal)
      .then((r) => {
        if (abort.signal.aborted) return;
        const s = r.sequences.find((x) => x.record.runs.some((run) => run.runId === runId));
        setFound(s ? { sequenceId: s.sequenceId, status: s.record.status } : null);
      })
      // The banner is a shortcut: without an answer the screen simply has none.
      .catch(() => undefined);
    return () => abort.abort();
  }, [runId, refresh]);
  if (!found) return null;
  const waiting = found.status === "awaiting-advancement";
  return (
    <p className={waiting ? "notice" : "muted small"} data-testid="sequence-banner" data-sequence={found.sequenceId} data-status={found.status}>
      {waiting ? <Icon name="info" /> : null}
      <span>
        {t(waiting ? "seq_banner_waiting" : "seq_banner")} <a href={`#/sequence/${found.sequenceId}`}>{t("seq_banner_open")}</a>
      </span>
    </p>
  );
}
