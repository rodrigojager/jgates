import { t } from "../i18n";

/** Blocker codes that mean "nobody is set to do the Semantic review": the provider step of the setup resolves them. */
export const PROVIDER_BLOCKER_CODES: ReadonlySet<string> = new Set(["SEMANTIC_NOT_CONFIGURED"]);

/**
 * Blocker codes that mean "the agent CLI that does the review is not installed or not logged in as JGates runs it":
 * the provider step resolves them too (its cards say how to install, and Log in opens the CLI's own login).
 */
export const AGENT_LOGIN_BLOCKER_CODES: ReadonlySet<string> = new Set(["SEMANTIC_AGENT_NOT_LOGGED_IN", "SEMANTIC_AGENT_NOT_INSTALLED"]);

/** The route of the provider step of the Semantic setup. */
export const PROVIDER_STEP_ROUTE = "#/semantic/setup?step=provider";

/**
 * The one action next to a "no provider" or "agent not logged in" blocker, wherever a screen lists blockers: a link
 * straight to the provider step. Renders nothing for any other code, so a screen can put it after every blocker message.
 */
export function ProviderFixLink({ code }: { code: string }) {
  const login = AGENT_LOGIN_BLOCKER_CODES.has(code);
  if (!login && !PROVIDER_BLOCKER_CODES.has(code)) return null;
  return (
    <>
      {" "}
      <a href={PROVIDER_STEP_ROUTE} data-testid="provider-fix-link">
        {t(login ? "provider_login_fix_link" : "provider_fix_link")}
      </a>
    </>
  );
}
