// The sections of the Ambiente screen. Each one is a card with a state pill, one primary action and a "Detalhes" fold;
// the raw engine text never leads, it sits in the details under the translated sentence.
import { useEffect, useState, type ReactNode } from "react";
import { api } from "../../api";
import type { EnvironmentReason, EnvironmentSection, JobEvent } from "../../api/environment";
import { CopyCommand } from "../../app/states";
import { ErrorNotice, Pill, Spinner } from "../../components/common";
import { Icon, type IconName } from "../../components/icons";
import { Fold } from "../../components/page";
import { getLocale, t, tOr } from "../../i18n";
import { useJob } from "../wizard/parts";
import { formatBytes } from "../wizard/api";

export type SectionId = "engine" | "image" | "data" | "dependencies" | "extension" | "services" | "codeql";

type Tone = "green" | "gold" | "red" | "blue" | undefined;

const TONE: Record<string, Tone> = {
  ready: "green",
  fresh: "green",
  prepared: "green",
  present: "green",
  running: "blue",
  stale: "gold",
  outdated: "gold",
  "version-mismatch": "gold",
  "low-memory": "gold",
  "not-ready": "gold",
  "not-prepared": "gold",
  missing: "red",
  failed: "red",
  stopped: "red",
  "not-installed": "red",
  unsupported: "red",
};

/**
 * A state that is normal for one section and a problem for the others has its own entry (`section:state`): the services
 * are stopped between runs (they start with a run and stop after it), so "stopped" is neutral there, not red.
 */
const SECTION_TONE: Record<string, Tone> = { "services:stopped": undefined };

/** The name of the container engine for a person: "Docker", "Podman" or the executable's file name. */
export function engineName(runtime: unknown): string {
  const base = String(runtime ?? "").split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat|cjs|js)$/i, "") ?? "";
  if (base === "" || base === "-" || base.toLowerCase() === "docker") return "Docker";
  return base.toLowerCase() === "podman" ? "Podman" : base;
}

/** The state as an icon and a word, never only a color: the icon follows the tone of the state. */
const TONE_ICON: Record<NonNullable<Tone> | "none", IconName> = { green: "check", gold: "alert", red: "x", blue: "refresh", none: "info" };

/** What each part of the environment is, at a glance (the icon beside its heading). */
const SECTION_ICON: Record<SectionId, IconName> = { engine: "server", image: "package", data: "shield", dependencies: "layers", extension: "tools", services: "globe", codeql: "search" };

/** A section of the screen: heading, the state (icon and word), the sentence, the primary action and the details. */
export function SectionCard({ id, state, summary, action, children, notices }: { id: SectionId; state: string; summary: string; action: ReactNode; children?: ReactNode; notices?: ReactNode }) {
  const headingId = `env-h-${id}`;
  const tone = `${id}:${state}` in SECTION_TONE ? SECTION_TONE[`${id}:${state}`] : TONE[state];
  return (
    <section className="card flat stack env-section" aria-labelledby={headingId} data-section={id} data-state={state}>
      <div className="between wrap">
        <h2 id={headingId} className="env-section-title">
          <Icon name={SECTION_ICON[id]} />
          {t(`env_sec_${id}`)}
        </h2>
        <Pill tone={tone}>
          <Icon name={TONE_ICON[tone ?? "none"]} />
          {tOr(`env_state_${id}_${state}`, tOr(`env_state_${state}`, state))}
        </Pill>
      </div>
      <p data-testid={`env-summary-${id}`}>{summary}</p>
      {notices}
      <div className="row wrap env-action" data-testid={`env-action-${id}`}>
        {action}
      </div>
      {children ? (
        <Fold summary={t("env_details")} icon="list">
          <div className="stack">{children}</div>
        </Fold>
      ) : null}
    </section>
  );
}

/** The action of a reason of the catalogue: a link, a route, or a command to copy; nothing for kind none. */
export function ReasonAction({ reason, primary = true }: { reason: EnvironmentReason; primary?: boolean }) {
  const a = reason.action;
  const cls = `btn${primary ? " primary" : ""}`;
  if (a.kind === "link" && a.url)
    return (
      <a className={cls} href={a.url} target="_blank" rel="noopener noreferrer">
        <Icon name="link" />
        {a.label}
      </a>
    );
  if (a.kind === "route" && a.route)
    return (
      <a className={cls} href={`#/${a.route.replace(/^\/+/, "")}`}>
        <Icon name="arrow" />
        {a.label}
      </a>
    );
  if (a.kind === "command" && a.command)
    return (
      <div className="stack grow">
        <span className="small">{a.label}</span>
        <CopyCommand command={a.command} />
      </div>
    );
  return null;
}

/** The reasons of a section as sentences, the raw engine text folded under each. */
export function Reasons({ reasons }: { reasons: EnvironmentReason[] }) {
  if (reasons.length === 0) return null;
  return (
    <div className="stack tight">
      {reasons.map((r) => (
        <div className="notice warn" key={r.code} data-reason={r.code}>
          <Icon name="info" />
          <div className="grow stack tight">
            <p>{r.message}</p>
            {r.details ? (
              <details>
                <summary className="small">{t("env_raw_details")}</summary>
                <pre className="env-pre" tabIndex={0}>{r.details}</pre>
              </details>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  );
}

/** The commands that fix an engine problem (install or start Docker): shown to copy, never run by the screen. */
export function RecipeCommands({ reason }: { reason: EnvironmentReason & { recipe?: { commands?: string[] } } }) {
  const commands = reason.recipe?.commands ?? [];
  if (commands.length === 0) return null;
  return (
    <div className="stack grow" data-testid="recipe">
      {reason.action.label ? <span className="small">{reason.action.label}</span> : null}
      <p className="small muted">{t("env_recipe_hint")}</p>
      {commands.map((c) => (
        <CopyCommand key={c} command={c} />
      ))}
    </div>
  );
}

export const firstActionable = (reasons: EnvironmentReason[]): EnvironmentReason | null => reasons.find((r) => r.action.kind !== "none") ?? null;

// ---- a job started from a section -------------------------------------------------------------------------------------

export type JobKindName = "pull" | "data" | "dependencies" | "codeql";

export interface SectionJob {
  state: "idle" | "starting" | "running" | "done" | "failed";
  events: JobEvent[];
  error: unknown;
  start: () => void;
}

/** Starts one environment job and follows it; `onEnd` runs when it ends, so the screen reads the state again. */
export function useSectionJob(kind: JobKindName, onEnd: () => void, extra: Record<string, unknown> = {}): SectionJob {
  const [id, setId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const followed = useJob(id);
  const finished = followed?.state === "done" || followed?.state === "failed" || followed?.state === "unknown";
  useEffect(() => {
    if (id && finished) onEnd();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, finished]);
  const start = () => {
    setStarting(true);
    setError(null);
    api("POST", "/api/environment/jobs", { kind, locale: getLocale(), ...extra })
      .then((r: any) => setId(r.job.id as string))
      .catch(setError)
      .finally(() => setStarting(false));
  };
  const state: SectionJob["state"] = starting ? "starting" : !id ? "idle" : followed?.state === "done" ? "done" : followed?.state === "running" || !followed ? "running" : "failed";
  return { state, events: followed?.events ?? [], error, start };
}

/** The button that starts a job, with its progress line while it runs and its outcome after. */
export function JobButton({ job, label, running, disabled, reason, primary = true, icon = "refresh", children }: { job: SectionJob; label: string; running: string; disabled?: boolean; reason?: string; primary?: boolean; icon?: IconName; children?: ReactNode }) {
  const busy = job.state === "starting" || job.state === "running";
  return (
    <>
      <button type="button" className={`btn${primary ? " primary" : ""}`} onClick={job.start} disabled={busy || disabled} title={!busy && disabled ? reason : undefined}>
        {busy ? <Spinner /> : <Icon name={icon} />}
        {busy ? running : label}
      </button>
      {children}
      {job.error ? <ErrorNotice error={job.error} /> : null}
    </>
  );
}

/** "9 dias" / "nunca": the age of a database. */
export function ageText(days: number | null): string {
  return days === null ? t("env_age_never") : days === 0 ? t("env_age_today") : t("env_age_days", { days });
}

/** The last progress event of a pull as bytes. */
export function pullProgress(events: JobEvent[]): { downloaded: number; total: number } | null {
  const last = [...events].reverse().find((e) => e.type === "image-pull") as { downloaded?: number; total?: number } | undefined;
  return last ? { downloaded: Number(last.downloaded ?? 0), total: Number(last.total ?? 0) } : null;
}

export function PullProgress({ events }: { events: JobEvent[] }) {
  const p = pullProgress(events);
  if (!p) return <p className="small muted" role="status">{t("env_pull_starting")}</p>;
  return (
    <div className="stack tight grow" role="status">
      <progress max={p.total > 0 ? p.total : undefined} value={p.total > 0 ? p.downloaded : undefined} aria-label={t("env_pull_progress_label")} />
      <span className="small">{p.total > 0 ? t("env_pull_progress", { done: formatBytes(p.downloaded), total: formatBytes(p.total) }) : t("env_pull_starting")}</span>
    </div>
  );
}

export const mb = (value: number | null | undefined): string => (value === null || value === undefined ? t("env_unknown") : formatBytes(value * 1024 * 1024));

export type Sections = Record<SectionId, EnvironmentSection & Record<string, any>>;
