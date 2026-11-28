import { useShell } from "../app/shell-context";
import { t } from "../i18n";

/** The governed mode as a screen needs it: whether the CI policy locks the project, which policy, and the sentence to show. */
export interface GovernedState {
  /** The project is governed by a CI policy (JGATES_POLICY_DIR): the server refuses every write of its configuration. */
  governed: boolean;
  /** The name of the policy folder; "" outside the governed mode. */
  policy: string;
  /** The screen's own reason, with the policy named, or null outside the governed mode. Show it with GovernedNotice. */
  reason: string | null;
}

/**
 * The one source of the governed mode for the screens: the shell (GET /api/shell), which every screen already has. The
 * screen passes the catalog key of its own sentence (it receives `{policy}`), so the notice says what is locked on that
 * screen; it disables each control that writes the project when `governed` is true, before the person clicks.
 */
export function useGoverned(reasonKey: string): GovernedState {
  const { info } = useShell();
  if (info?.mode !== "governed") return { governed: false, policy: "", reason: null };
  const policy = info.governed?.policy ?? "";
  return { governed: true, policy, reason: t(reasonKey, { policy }) };
}
