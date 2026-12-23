import { api } from "../../api";
import { ErrorNotice, Loading, useAsync } from "../../components/common";
import { ApiError } from "../../api";
import { qualitySteps } from "../../components/flows";
import { formatDateTime } from "../../components/format";
import { FlowSteps, IconButton, PageHeader } from "../../components/page";
import { t, tOr } from "../../i18n";
import type { ScreenMeta } from "../../registry";
import { SequenceBanner } from "../sequence/SequenceBanner";
import { ResultView } from "./ResultView";

export const screen: ScreenMeta = { id: "validations-result", path: "/validations/result/:id", area: "validations", order: 42 };

/** The purpose line of the header: the run id, when it started and with which profile. */
function purposeOf(id: string, result: any): string {
  const parts = [String(result?.runId ?? id)];
  if (result?.startedAt) parts.push(formatDateTime(result.startedAt));
  const profile = typeof result?.selection?.profile === "string" ? result.selection.profile.replace(/^builtin:/, "") : "";
  if (profile) parts.push(t("vres_head_profile", { profile: tOr(`vres_profile_${profile}`, profile) }));
  return parts.join(" · ");
}

/** Resultado of a stored run, opened by its id. */
export default function ValidationsResultScreen({ params }: { params: Record<string, string> }) {
  const id = params.id as string;
  const loaded = useAsync((signal) => api("GET", `/api/results/${encodeURIComponent(id)}`, undefined, signal), `result:${id}`);
  const notFound = loaded.error instanceof ApiError && loaded.error.status === 404;
  const result = (loaded.data as any)?.result;
  return (
    <div className="stack">
      <PageHeader
        icon="check-circle"
        title={t("vres_title_page")}
        purpose={purposeOf(id, result)}
        testId="result-head"
        actions={<IconButton icon="shield" label={t("vres_asvs_link")} href={`#/validations/coverage/asvs?run=${encodeURIComponent(id)}`} testId="asvs-link" />}
      />
      <FlowSteps steps={qualitySteps({ runId: id, resultId: id })} current="result" label={t("flow_quality_label")} />
      {loaded.loading ? <Loading /> : null}
      {notFound ? <p>{t("vres_not_found")}</p> : loaded.error ? <ErrorNotice error={loaded.error} onRetry={loaded.reload} /> : null}
      {/* A run of a sequence leads back to it: Advance, the transition and the AI review live on the sequence overview. */}
      {notFound ? null : <SequenceBanner runId={id} />}
      {loaded.data?.componentBasis === "current-layout" ? <p className="small muted">{t("vres_component_current_layout")}</p> : null}
      {loaded.data ? <ResultView mascots={loaded.data?.mascots} result={result} previous={(loaded.data as any).previous} crashed={result?.partial === true && loaded.data.cancelRequested !== true} /> : null}
    </div>
  );
}
