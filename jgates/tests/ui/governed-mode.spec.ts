import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openApp, startServer, type Fixture, type UiServer } from "./support";

// The governed mode and the policy mode hold on every screen (audit R-03):
//   - in a project governed by JGATES_POLICY_DIR, Regras e configuração (profiles, the tree, the editor, the project
//     defaults), Dados pessoais, Dependências and the guided form say up front that the policy locks them, name the policy
//     and disable what writes; a derived form gives the policy as the reason, never "JGates cannot edit this file";
//   - the server refuses the writes the old prefix list missed (services, "save as profile") and lets an own tool's test
//     through (it writes nothing in the project);
//   - in the policy mode (jgates ui --policy) every screen whose actions the server refuses says so at entry;
//   - the configuration index opens the guided form; a save in the profile editor asks the plan again (G-024).

const POLICY = "/etc/policies/company-policy";

async function withServer(run: (ctx: { fixture: Fixture; server: UiServer }) => Promise<void>, options: { governed?: boolean; policy?: boolean } = {}): Promise<void> {
  const fixture = createFixture();
  fixture.env.JGATES_POLICY_DIR = options.governed ? POLICY : "";
  fixture.env.JGATES_POLICY_SHA256 = options.governed ? "c".repeat(64) : "";
  let server: UiServer | null = null;
  try {
    server = await startServer(fixture, { policy: options.policy === true });
    await run({ fixture, server });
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

test("governed: the profile screen says the policy locks it and disables every write before the click", async ({ page }) => {
  test.setTimeout(180_000);
  await withServer(
    async ({ fixture, server }) => {
      const base = await openApp(page, server);
      await page.goto(`${base}#/config`);
      await expect(page.getByRole("heading", { name: "Perfis do projeto" })).toBeVisible();
      await expect(page.getByTestId("governed-note")).toContainText("company-policy");
      await expect(page.getByRole("button", { name: "Criar perfil" })).toBeDisabled();
      // A card that is not the default: duplicate, rename, make default and delete are all disabled; "Editar" still shows it.
      const card = page.locator('[data-testid="profile-card"][data-profile="strict"]');
      for (const button of await card.locator(".profile-icon-actions button").all()) await expect(button).toBeDisabled();
      await expect(card.locator(".profile-actions > button").first()).toBeEnabled();
      // The tree of checks and the own-tool button.
      await expect(page.getByTestId("governed-profile")).toContainText("company-policy");
      for (const toggle of await page.locator('[data-testid^="category-"]').all()) await expect(toggle).toBeDisabled();
      await expect(page.getByTestId("add-own-tool")).toBeDisabled();
      // The project defaults: read-only because of the policy, not because of the file.
      const defaults = page.getByTestId("project-defaults");
      await expect(defaults.getByTestId("df-governed")).toContainText("company-policy");
      await expect(defaults).not.toContainText("O JGates não pode editar este arquivo");
      // The configuration did not change.
      expect(fs.readFileSync(path.join(fixture.dir, ".jgates", "profiles.yml"), "utf8")).not.toContain("novo");
    },
    { governed: true },
  );
});

test("governed: personal data, dependencies and the guided form show the lock and disable their controls", async ({ page }) => {
  test.setTimeout(180_000);
  await withServer(
    async ({ server }) => {
      const base = await openApp(page, server);
      await page.goto(`${base}#/tools/builtin-pii`);
      await expect(page.getByTestId("governed-note")).toContainText("company-policy");
      const detect = page.locator("tr[data-entity] input[type=checkbox]");
      expect(await detect.count()).toBeGreaterThan(0);
      for (const box of await detect.all()) await expect(box).toBeDisabled();
      for (const select of await page.locator("tr[data-entity] select").all()) await expect(select).toBeDisabled();

      await page.goto(`${base}#/config/dependencies`);
      await expect(page.getByTestId("governed-note")).toContainText("company-policy");

      await page.goto(`${base}#/config/form?file=jgates.yml`);
      await expect(page.getByTestId("governed-note")).toContainText("company-policy");
      await expect(page.getByTestId("df-governed")).toContainText("company-policy");
    },
    { governed: true },
  );
});

test("governed: the server refuses the writes the prefix list missed and lets an own tool's test through", async ({ page }) => {
  await withServer(
    async ({ server }) => {
      await openApp(page, server);
      const services = await call(page, "PUT", "/api/services", { expectedRevision: "0".repeat(64), services: [] });
      expect(services).toEqual({ status: 403, code: "GOVERNED_LOCKED" });
      const profile = await call(page, "POST", "/api/validations/profile", { id: "novo", from: "standard" });
      expect(profile).toEqual({ status: 403, code: "GOVERNED_LOCKED" });
      // The tool does not exist, so the test fails for that reason: never for the governed lock.
      const own = await call(page, "POST", "/api/tools/custom/test", { instance: "missing-tool" });
      expect(own.code).not.toBe("GOVERNED_LOCKED");
    },
    { governed: true },
  );
});

test("policy mode: the AI review, the environment, the setup and a sequence say at entry that they need a project", async ({ page }) => {
  test.setTimeout(180_000);
  await withServer(
    async ({ server }) => {
      const base = await openApp(page, server);
      for (const hash of ["#/semantic/setup", "#/semantic", "#/environment", "#/setup", "#/sequence/seq_unknown"]) {
        await page.goto(`${base}${hash}`);
        await expect(page.getByTestId("policy-unavailable"), hash).toBeVisible();
      }
      // The screens that edit the policy itself stay.
      for (const hash of ["#/config", "#/semantic/providers", "#/tools"]) {
        await page.goto(`${base}${hash}`);
        await expect(page.locator("main h1").first(), hash).toBeVisible();
        await expect(page.getByTestId("policy-unavailable"), hash).toHaveCount(0);
      }
      // The menu (Sidebar draws navForMode from app/areas.ts) offers none of the refused screens.
      for (const id of ["home", "new-validation", "validation-history", "new-review", "review-history"]) await expect(page.locator(`a[data-nav="${id}"]`), id).toHaveCount(0);
      for (const id of ["rules", "tools", "providers"]) await expect(page.locator(`a[data-nav="${id}"]`), id).toHaveCount(1);
    },
    { policy: true },
  );
});

test("the configuration index opens the guided form, and a save in the profile editor asks the plan of the profile again", async ({ page }) => {
  test.setTimeout(180_000);
  await withServer(async ({ fixture, server }) => {
    const base = await openApp(page, server);
    await page.goto(`${base}#/config`);
    const card = page.getByTestId("config-hub-form");
    await expect(card).toBeVisible();
    await expect(page.getByTestId("config-index-advanced").getByTestId("config-hub-form")).toHaveCount(1);
    await card.click();
    await expect(page.getByTestId("config-form")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Formulário guiado", level: 1 })).toBeVisible();

    // G-024: the plan (availability and mascots) is asked again after a save of the profile's own keys.
    await page.goto(`${base}#/config`);
    const editor = page.getByTestId("profile-editor");
    await expect(editor).toBeVisible();
    const id = (await editor.getAttribute("data-editing")) as string;
    const description = editor.locator(`[data-field="profiles.${id}.description"]`).first();
    await description.getByRole("textbox").fill("Plano novo");
    await description.getByRole("button", { name: /Revisar e salvar/ }).click();
    const review = page.getByRole("dialog");
    const replanned = page.waitForRequest((r) => r.method() === "GET" && r.url().includes("/api/config/profile/plan"));
    await review.getByRole("button", { name: "Salvar", exact: true }).click();
    await replanned;
    await expect.poll(() => fs.readFileSync(path.join(fixture.dir, ".jgates", "profiles.yml"), "utf8")).toContain("Plano novo");
  });
});
