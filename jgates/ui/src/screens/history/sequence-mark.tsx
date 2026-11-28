import { useEffect, useState } from "react";
import { api } from "../../api";
import { Icon } from "../../components/icons";
import { t } from "../../i18n";

export interface RunSequence {
  sequenceId: string;
  /** Quality approved and the AI review not started: the sequence overview is the only place to advance or cancel it. */
  waiting: boolean;
}

interface SequencesAnswer {
  sequences: Array<{ sequenceId: string; record: { status: string; runs: Array<{ runId: string }> } }>;
}

/**
 * The sequence each run belongs to, by run ID (the same lookup as the banner of the run and result screens,
 * `screens/sequence/SequenceBanner.tsx`). The mark is a shortcut to the sequence overview: while the request has no
 * answer, or when it fails, the list simply has no marks.
 */
export function useRunSequences(): ReadonlyMap<string, RunSequence> {
  const [found, setFound] = useState<ReadonlyMap<string, RunSequence>>(() => new Map());
  useEffect(() => {
    const abort = new AbortController();
    api<SequencesAnswer>("GET", "/api/sequences?limit=200", undefined, abort.signal)
      .then((answer) => {
        if (abort.signal.aborted) return;
        const map = new Map<string, RunSequence>();
        // The list comes newest first: a run keeps the newest sequence that names it.
        for (const s of answer.sequences) {
          for (const run of s.record.runs) {
            if (!map.has(run.runId)) map.set(run.runId, { sequenceId: s.sequenceId, waiting: s.record.status === "awaiting-advancement" });
          }
        }
        setFound(map);
      })
      .catch(() => undefined);
    return () => abort.abort();
  }, []);
  return found;
}

/** The mark of a History row whose run is part of a sequence of gates: a link to that sequence's overview. */
export function SequenceMark({ runId, sequence }: { runId: string; sequence: RunSequence }) {
  const text = t(sequence.waiting ? "history_sequence_waiting" : "history_sequence");
  return (
    <a
      className={`pill${sequence.waiting ? " gold" : ""}`}
      href={`#/sequence/${encodeURIComponent(sequence.sequenceId)}`}
      // Every marked row has this link: the name carries the run so that the links of a list differ.
      aria-label={t("history_action_for", { action: text, runId })}
      title={t("history_sequence_open")}
      data-testid="history-sequence"
      data-sequence={sequence.sequenceId}
      data-waiting={sequence.waiting}
    >
      <Icon name={sequence.waiting ? "hourglass" : "layers"} />
      {text}
    </a>
  );
}
