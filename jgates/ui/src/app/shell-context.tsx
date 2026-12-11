import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ApiError, CHANGED_EVENT, api } from "../api";

/** What GET /api/shell answers: everything the frame of the application shows. */
export interface ShellInfo {
  version: string;
  mode: "local" | "governed";
  governed: { policy: string; shaPinned: boolean } | null;
  /** The interface edits a CI policy folder (jgates ui --policy), not a project. */
  policyMode: boolean;
  workspace: { id: string; name: string; path: string; configured: boolean };
  git: { branch: string | null; detached: boolean; commit: string | null; dirty: boolean | null } | null;
  runs: {
    count: number;
    latestResultId?: string | null;
    activeRunId?: string | null;
    /**
     * The validation this server runs. `id` is what `#/runs/<id>` follows: the job (`job_...`) of a validation started
     * alone, or the run (`run_...`) of the Quality gate of a sequence started by this server.
     */
    active: { id: string; startedAt: string } | null;
    /**
     * The AI review this server runs: `runId` is the review going now, `method` its method, `position` of `total` its
     * place in the selection (1 of 1 for the AI review of a sequence). Optional for a server older than the frame.
     */
    semantic?: ActiveSemanticWork | null;
  };
  workspaces: WorkspaceChoice[];
}

/** An AI review in progress on this server, as GET /api/shell reports it (the same lookup as GET /api/semantic/active). */
export interface ActiveSemanticWork {
  runId: string;
  method: string | null;
  position: number;
  total: number;
}

export interface WorkspaceChoice {
  id: string;
  name: string;
  path: string;
  lastAccess: string;
  current: boolean;
  exists: boolean;
  branch: string | null;
}

/**
 * Link with the local server: "ok"; "stopped" (it does not answer any more); "expired" (it answers but the session is
 * gone: the server was restarted or the session idled out).
 */
export type Connection = "ok" | "stopped" | "expired";

interface ShellApi {
  info: ShellInfo | null;
  connection: Connection;
  /**
   * Reads the shell data again (after a change the frame shows, or when the user asks), with a new Git status unless
   * `git: false` (the periodic refresh reads the server's last Git status and never makes it run Git).
   */
  reload(options?: { git?: boolean }): Promise<void>;
  /** Asks the server whether it still answers; sets `connection`. */
  probe(): Promise<Connection>;
}

const ShellContext = createContext<ShellApi>({ info: null, connection: "ok", reload: async () => undefined, probe: async () => "ok" });

export const useShell = (): ShellApi => useContext(ShellContext);

/** Event a screen (or ErrorNotice) fires when a request failed without an answer, so the shell checks the server now. */
export const PROBE_EVENT = "jgates:probe";

const REFRESH_MS = 10_000;
const DOWN_REFRESH_MS = 3_000;
/** A burst of writes (an action that saves several things) asks for one Git status. */
const CHANGED_DEBOUNCE_MS = 300;

async function ping(): Promise<Connection> {
  try {
    const response = await fetch("/api/session", { credentials: "same-origin", headers: { Accept: "application/json" }, cache: "no-store" });
    return response.status === 401 ? "expired" : "ok";
  } catch {
    return "stopped";
  }
}

export function ShellProvider({ children }: { children: ReactNode }) {
  const [info, setInfo] = useState<ShellInfo | null>(null);
  const [connection, setConnection] = useState<Connection>("ok");
  const busy = useRef(false);
  // A Git refresh asked while a read was on its way: one more read follows it.
  const wantGit = useRef(false);

  const probe = useCallback(async () => {
    const state = await ping();
    setConnection(state);
    return state;
  }, []);

  const reload = useCallback(async (options: { git?: boolean } = {}) => {
    if (options.git !== false) wantGit.current = true;
    if (busy.current) return;
    busy.current = true;
    try {
      do {
        const git = wantGit.current;
        wantGit.current = false;
        const next = await api<ShellInfo>("GET", git ? "/api/shell" : "/api/shell?git=cached");
        setInfo(next);
        setConnection("ok");
      } while (wantGit.current);
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401) setConnection("expired");
        // Any other answer proves the server is there; the frame keeps what it had.
        else setConnection("ok");
      } else {
        await probe();
      }
    } finally {
      busy.current = false;
    }
  }, [probe]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Refresh while the tab is in front; faster while the server is down so the screen recovers by itself. The timer
  // reads the server's last Git status; the focus and every accepted write ask for a new one (the work tree may have
  // changed meanwhile).
  useEffect(() => {
    const every = connection === "ok" ? REFRESH_MS : DOWN_REFRESH_MS;
    const tick = () => {
      if (document.visibilityState === "hidden") return;
      if (connection === "ok") void reload({ git: false });
      else void probe().then((state) => (state === "ok" ? reload() : undefined));
    };
    const timer = window.setInterval(tick, every);
    const onFocus = () => {
      if (connection === "ok") void reload();
      else tick();
    };
    const onProbe = () => void probe();
    let changed: number | undefined;
    const onChanged = () => {
      window.clearTimeout(changed);
      changed = window.setTimeout(() => void reload(), CHANGED_DEBOUNCE_MS);
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener(PROBE_EVENT, onProbe);
    window.addEventListener(CHANGED_EVENT, onChanged);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(changed);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(PROBE_EVENT, onProbe);
      window.removeEventListener(CHANGED_EVENT, onChanged);
    };
  }, [connection, reload, probe]);

  const value = useMemo(() => ({ info, connection, reload, probe }), [info, connection, reload, probe]);
  return <ShellContext.Provider value={value}>{children}</ShellContext.Provider>;
}
