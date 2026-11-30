import type { SetupView, ToolsInfo } from "./api";
import type { FollowedJob } from "./parts";

type ToolsStatus = Pick<ToolsInfo, "mode"> & {
  image: Pick<ToolsInfo["image"], "state">;
  data: Pick<ToolsInfo["data"], "state"> & {
    databases: Array<Pick<ToolsInfo["data"]["databases"][number], "state">>;
  };
};
type JobStatus = Pick<FollowedJob, "state"> | null;
export type ToolsReadiness = "ready" | "downloading" | "failed" | "needed";

export function toolsImagePresent(info: ToolsStatus | null): boolean {
  return info?.mode === "in-image" || info?.image.state === "ready";
}

export function toolsReadiness(info: ToolsStatus | null, pull: JobStatus, data: JobStatus): ToolsReadiness {
  if (pull?.state === "running" || data?.state === "running") return "downloading";
  if (info && toolsImagePresent(info) && info.data.state !== "missing" && !info.data.databases.some((database) => database.state === "missing")) return "ready";
  return pull?.state === "failed" || data?.state === "failed" ? "failed" : "needed";
}

export function dependencyPhase({ setup, job, preparations, planLoaded }: {
  setup: Pick<SetupView["setup"], "dependencies">;
  job: JobStatus;
  preparations: Array<{ id: string }>;
  planLoaded: boolean;
}): string {
  if (job?.state === "running" || job?.state === "failed") return job.state;
  if (planLoaded && !preparations.some((item) => item.id === "dependencies")) return "ready";
  if (setup.dependencies === "skipped" || setup.dependencies === "queued") return setup.dependencies;
  return job?.state ?? (setup.dependencies === "idle" ? "on-run" : "unknown");
}
