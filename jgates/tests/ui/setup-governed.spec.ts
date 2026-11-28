import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openApp, pageGet, startServer, wizardFixture, type Fixture, type UiServer } from "./support";

// The guided setup in a project governed by a CI policy (JGATES_POLICY_DIR). The server refuses
// POST /api/setup/advance there, because the steps write the project's configuration. The wizard therefore says up front
// that the policy locks it, names the policy and disables what concludes a step ("Continuar", "Pular"), instead of
// failing at the first click with no explanation:
//   - a project without jgates.yml still opens on the wizard, with the notice above the step;
//   - a configured project sees the same notice on "Refazer a configuração guiada", before and after opening the wizard;
//   - the setup view (GET /api/setup) names the policy, and nothing is written in the project.

const POLICY = "/etc/policies/company-policy";
const NOTE_ID = "wizard-governed-note";

function govern(fixture: Fixture): Fixture {
  fixture.env.JGATES_POLICY_DIR = POLICY;
  fixture.env.JGATES_POLICY_SHA256 = "c".repeat(64);
  return fixture;
}

async function withServer(fixture: Fixture, run: (server: UiServer) => Promise<void>): Promise<void> {
  let server: UiServer | null = null;
  try {
    server = await startServer(fixture);
    await run(server);
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

/** Calls the API from the page with the session and the CSRF token, as the screens do. */
function call(page: Page, method: string, url: string, body: unknown): Promise<{ status: number; code: string | null }> {
  return page.evaluate(
    async ({ method, url, body }) => {
      const session = await (await fetch("/api/session", { credentials: "same-origin" })).json();
      const r = await fetch(url, { method, credentials: "same-origin", headers: { "Content-Type": "application/json", [session.csrfHeader]: session.csrfToken }, body: JSON.stringify(body) });
      const json = await r.json().catch(() => ({}));
      return { status: r.status, code: (json as { code?: string }).code ?? null };
    },
    { method, url, body },
  );
}

test("governed: the wizard of a project without jgates.yml names the policy and disables what concludes a step", async ({ page }) => {
  test.setTimeout(180_000);
  const fixture = govern(wizardFixture("pt-BR"));
  await withServer(fixture, async (server) => {
    await openApp(page, server);
    const wizard = page.locator('[data-state="wizard"]');
    await expect(wizard).toBeVisible();
    await expect(wizard).toHaveAttribute("data-step", "docker");

    // The reason, with the policy named, above the step.
    const note = wizard.getByTestId("wizard-governed");
    await expect(note).toContainText("Modo governado");
    await expect(note).toContainText("company-policy");
    await expect(wizard.locator(`#${NOTE_ID}`)).toContainText("company-policy");

    // The engine is ready (the step itself would let the person go on), and "Continuar" is locked by the policy.
    await expect(wizard.getByTestId("wizard-engine")).toHaveAttribute("data-engine", "ready");
    const next = wizard.getByTestId("wizard-next");
    await expect(next).toHaveText("Continuar");
    await expect(next).toBeDisabled();
    await expect(next).toHaveAttribute("aria-describedby", NOTE_ID);

    // The view the wizard reads says the same, and the server refuses the step the button would ask for.
    const view = await pageGet<{ open: boolean; governed: { policy: string } | null }>(page, "/api/setup");
    expect(view.open).toBe(true);
    expect(view.governed).toEqual({ policy: "company-policy" });
    expect(await call(page, "POST", "/api/setup/advance", { step: "docker" })).toEqual({ status: 403, code: "GOVERNED_LOCKED" });

    // No configuration was written in the project.
    expect(fs.existsSync(path.join(fixture.dir, "jgates.yml"))).toBe(false);
    expect(fs.existsSync(path.join(fixture.dir, ".jgates", "profiles.yml"))).toBe(false);
    expect(fs.existsSync(path.join(fixture.dir, ".jgates", "workspace.yml"))).toBe(false);
  });
});

test("governed: 'Refazer a configuração guiada' says the policy locks the steps before and after the wizard opens", async ({ page }) => {
  test.setTimeout(180_000);
  const fixture = govern(createFixture());
  // Portuguese is what the assertions read.
  fs.writeFileSync(path.join(fixture.home, "preferences.json"), `${JSON.stringify({ schemaVersion: 1, theme: "system", language: "pt-BR" }, null, 2)}\n`, { mode: 0o600 });
  const before = fs.readFileSync(path.join(fixture.dir, "jgates.yml"), "utf8");
  await withServer(fixture, async (server) => {
    const base = await openApp(page, server);
    await page.goto(`${base}#/setup`);
    const reopen = page.locator('[data-state="wizard-reopen"]');
    await expect(reopen).toBeVisible();
    await expect(reopen.getByTestId("wizard-governed")).toContainText("company-policy");

    // Opening the wizard only writes its own state in the data folder: it opens, locked, and can be closed again.
    await reopen.getByRole("button", { name: "Abrir o assistente" }).click();
    const wizard = page.locator('[data-state="wizard"]');
    await expect(wizard).toBeVisible();
    await expect(wizard.getByTestId("wizard-governed")).toContainText("company-policy");
    const next = wizard.getByTestId("wizard-next");
    await expect(next).toBeDisabled();
    await expect(next).toHaveAttribute("aria-describedby", NOTE_ID);
    await expect(wizard.getByRole("button", { name: "Fechar o assistente" })).toBeEnabled();

    expect(fs.readFileSync(path.join(fixture.dir, "jgates.yml"), "utf8")).toBe(before);
  });
});
