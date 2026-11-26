// What the local server is running now. A selection of several methods runs them one after the other, each as its
// own run, so the result of the first one is on screen while the others still run. The result says so, with a link to
// the run that is going, and holds its own start actions (reproduce, resume) until that work ends: a person never has
// to click to find out that something else is running.
import { useEffect, useState } from "react";
import { api } from "../../api";
import { Icon } from "../../components/icons";
import { t } from "../../i18n";
import { methodName as nameOfMethod } from "./method-name";

export interface ActiveWork {
  /** The first run of the selection (the ID the start answered with). */
  first: string;
  /** The run that is going now. */
  runId: string;
  method: string | null;
  position: number;
  total: number;
}

const POLL_MS = 5000;

/** The work the server runs now (null when none), asked again every few seconds while the screen is open. */
export function useActiveWork(): ActiveWork | null {
  const [active, setActive] = useState<ActiveWork | null>(null);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = (): void => {
      api<{ active: ActiveWork | null }>("GET", "/api/semantic/active")
        .then(
          (r) => live && setActive(r.active),
          // No answer says nothing about what runs: the last known state stays until the next answer.
          () => undefined,
        )
        .finally(() => {
          if (live) timer = setTimeout(ask, POLL_MS);
        });
    };
    ask();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, []);
  return active;
}

const methodName = (id: string | null): string => (id ? nameOfMethod(id) : "-");

/** Says what is running now and where to follow it. `starting` words it as the reason a start action is on hold. */
export function ActiveWorkNotice({ active, starting = false }: { active: ActiveWork; starting?: boolean }) {
  return (
    <p className="notice" role="status" data-testid="semres-active" data-run={active.runId}>
      <Icon name="info" />{" "}
      {t(starting ? "semres_active_hold" : "semres_active_running", { method: methodName(active.method), position: active.position, total: active.total })}{" "}
      <a href={`#/semantic/runs/${encodeURIComponent(active.runId)}`}>{t("semres_active_follow")}</a>
    </p>
  );
}
