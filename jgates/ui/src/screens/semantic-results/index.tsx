import { ApiError, api } from "../../api";
import { ErrorNotice, Loading, useAsync } from "../../components/common";
import { semanticSteps } from "../../components/flows";
import { Icon } from "../../components/icons";
import { FlowSteps, IconButton, PageHeader } from "../../components/page";
import { t } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { SemanticMascotStrip, type SemanticMascotSnapshot } from "../semantic-run/SemanticMascotStrip";
import { openPhase, phaseFacts, useEvidence } from "./EvidenceSections";
import { SemanticResultsView, type SemanticReport } from "./ResultsView";
import { ReviewVerdict } from "./Verdict";

export const screen: ScreenMeta = { id: "semantic-results", path: "/semantic/results/:id", area: "semantic", order: 54 };

/** Results of one stored Semantic run, opened by its sem_ ID: the verdict, the phases as cards, then the details. */
export default function SemanticResultsScreen({ params }: { params: Record<string, string> }) {
  const id = params.id as string;
  const loaded = useAsync(() => api<{ report: SemanticReport; mascots: SemanticMascotSnapshot }>("GET", `/api/semantic/runs/${encodeURIComponent(id)}/report`), `semantic-report:${id}`);
  const notFound = loaded.error instanceof ApiError && loaded.error.status === 404;
  const running = loaded.data?.report.lifecycle === "running";
  const queue = loaded.data?.report.selection ?? null;
  // The evidence of a settled review: the phase cards count it and open it; a running review has none yet.
  const settled = loaded.data && !running ? id : null;
  const evidence = useEvidence("run", settled, loaded.data ? `${loaded.data.report.lifecycle}:${loaded.data.report.decision ?? ""}` : "");
  // The coverage map of an ASVS review opens against the Quality run and level that decided what it reviewed, not
  // against today's defaults (a newer Quality run or another level would show other requirements).
  const asvs = loaded.data?.report.asvsReview ?? null;
  const asvsQuery = new URLSearchParams({ semanticRun: id });
  if (asvs?.qualityRun) asvsQuery.set("run", asvs.qualityRun);
  if (asvs?.level) asvsQuery.set("level", String(asvs.level));
  return (
    <div className="stack">
      <PageHeader
        icon={running ? "refresh" : "doc"}
        title={t("semres_title")}
        purpose={<code style={{ overflowWrap: "anywhere" }}>{id}</code>}
        actions={
          <>
            {/* A review of a queue leads back to the queue and its Final report, which merges every method. */}
            {queue ? (
              <a className="btn" href={`#/semantic/selections/${encodeURIComponent(queue)}`} data-testid="semres-queue-link">
                <Icon name="list" />
                {t("semres_queue_link")}
              </a>
            ) : null}
            <a className="btn" href={`#/validations/coverage/asvs?${asvsQuery.toString()}`} data-testid="asvs-link">
              <Icon name="shield" />
              {t("semres_asvs_link")}
            </a>
            <IconButton icon="history" label={t("semres_back")} href="#/semantic" />
          </>
        }
      />
      <FlowSteps steps={semanticSteps({ runHref: `#/semantic/runs/${encodeURIComponent(id)}`, reportHref: running ? null : `#/semantic/results/${encodeURIComponent(id)}` })} current={running ? "run" : "report"} label={t("flow_semantic_label")} />
      {loaded.loading && !loaded.data ? <Loading /> : null}
      {notFound ? <p>{t("semres_not_found")}</p> : loaded.error ? <ErrorNotice error={loaded.error} onRetry={loaded.reload} /> : null}
      {loaded.data ? (
        <>
          {running ? (
            <p>
              <a href={`#/semantic/runs/${encodeURIComponent(id)}`}>{t("semres_follow_live")}</a>
            </p>
          ) : null}
          <ReviewVerdict report={loaded.data.report} />
          <SemanticMascotStrip snapshot={loaded.data.mascots} variant="cards" facts={phaseFacts(evidence)} onOpen={(mascot) => openPhase(mascot, evidence)} />
          <SemanticResultsView report={loaded.data.report} evidence={evidence} />
        </>
      ) : null}
    </div>
  );
}
