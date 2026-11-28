import { expect, test, type Locator, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openApp, startServer, type Fixture, type UiServer } from "./support";

// The Workspace screen in a project governed by a CI policy (JGATES_POLICY_DIR), audit R-03. The server refuses
// PUT /api/workspace/settings there, and that route is where "Declarar componente", "Corrigir", "Remover declaração", the
// detection mode and the scope all end. The screen therefore says up front that the policy locks them, names the policy
// and disables each of those controls, each described by the notice, instead of failing at the click:
//   - the notice is above the tabs, so it is read on Componentes and on Detecção e escopo;
//   - what only reads stays open: "Detectar novamente", "Por que foi detectado?", "Ver YAML" and the scope preview, where
//     a pattern can still be tried (the state then says it is a preview, never "unsaved changes");
//   - the "more fields" of a declared component and the automatic detection switch are derived forms, which give the
//     policy as their reason;
//   - the declare dialog guards its own save, for the case the lock arrives while it is open;
//   - nothing is written to .jgates/workspace.yml.

const POLICY = "/etc/policies/company-policy";
const NOTE_ID = "ws-governed-note";
const DIALOG_NOTE_ID = "ws-decl-governed-note";
// One declared component (demo) next to the one discovery finds at the root (pyproject.toml).
const WORKSPACE_YML = "schemaVersion: 1\ndiscovery:\n  mode: auto\ncomponents:\n  - id: demo-lib\n    path: demo\n    language: python\n";

function workspaceFixture(governed: boolean): Fixture {
  const fixture = createFixture();
  fixture.env.JGATES_POLICY_DIR = governed ? POLICY : "";
  fixture.env.JGATES_POLICY_SHA256 = governed ? "c".repeat(64) : "";
  // Portuguese is what the assertions read.
  fs.writeFileSync(path.join(fixture.home, "preferences.json"), `${JSON.stringify({ schemaVersion: 1, theme: "system", language: "pt-BR" }, null, 2)}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(fixture.dir, ".jgates", "workspace.yml"), WORKSPACE_YML);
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

/** The control is disabled and described by the governed notice at the top of the screen. */
async function expectLocked(control: Locator): Promise<void> {
  await expect(control).toBeDisabled();
  await expect(control).toHaveAttribute("aria-describedby", NOTE_ID);
}

test("governed: the Workspace names the policy and disables every write before the click; reading, detecting again and the preview stay", async ({ page }) => {
  test.setTimeout(180_000);
  const fixture = workspaceFixture(true);
  const file = path.join(fixture.dir, ".jgates", "workspace.yml");
  await withServer(fixture, async (server) => {
    const base = await openApp(page, server);
    await page.goto(`${base}#/workspace?tab=components`);
    await expect(page.getByRole("heading", { name: "Workspace", level: 1 })).toBeVisible();

    // The reason, with the policy named, above the tabs.
    const note = page.getByTestId("governed-note");
    await expect(note).toContainText("Modo governado");
    await expect(note).toContainText("company-policy");
    await expect(page.locator(`#${NOTE_ID}`)).toContainText("company-policy");

    // Componentes: declaring, correcting and removing are disabled; the look behind the detection is not.
    await expectLocked(page.getByRole("button", { name: "Declarar componente" }));
    const declared = page.locator('article[data-component="demo-lib"]');
    await expect(declared.getByTestId("status-badge")).toHaveText("declarado");
    await expectLocked(declared.getByRole("button", { name: "Corrigir" }));
    await expectLocked(declared.getByRole("button", { name: "Remover declaração" }));
    const detected = page.locator('article[data-status="detected"]').first();
    await expect(detected).toBeVisible();
    await expectLocked(detected.getByRole("button", { name: "Declarar", exact: true }));
    // No card keeps a write button enabled (the icon button "Por que foi detectado?" is not a .btn).
    const writeButtons = page.locator("article[data-component] .ws-card-actions button.btn");
    expect(await writeButtons.count()).toBeGreaterThanOrEqual(3);
    for (const button of await writeButtons.all()) await expectLocked(button);
    await declared.getByRole("button", { name: "Por que foi detectado?" }).click();
    await expect(page.getByTestId("why-dialog")).toContainText("Declarado no .jgates/workspace.yml");
    await page.getByRole("button", { name: "Fechar" }).click();
    await expect(page.getByTestId("why-dialog")).toHaveCount(0);

    // The other keys of the declared component are a derived form: it gives the policy as the reason.
    await declared.getByTestId("component-fields").locator("summary").click();
    await expect(declared.getByTestId("df-governed")).toContainText("company-policy");

    // Detecting again only reads: the server answers and the screen shows the comparison.
    const detect = page.getByRole("button", { name: "Detectar novamente" });
    await expect(detect).toBeEnabled();
    await detect.click();
    await expect(page.getByTestId("discovery-changes")).toContainText("Nada mudou");

    // Detecção e escopo: the same notice; the mode, the automatic detection switch and "Salvar" are locked.
    await page.getByRole("tab", { name: "Detecção e escopo" }).click();
    await expect(note).toBeVisible();
    const modes = page.locator('.ws-radios input[type="radio"]');
    await expect(modes).toHaveCount(3);
    for (const mode of await modes.all()) await expectLocked(mode);
    await expect(page.getByRole("radio", { name: /Detectar/ }).first()).toBeChecked();
    await expect(page.getByTestId("ws-discovery-switch").getByTestId("df-governed")).toContainText("company-policy");
    const save = page.getByRole("button", { name: "Salvar", exact: true });
    await expectLocked(save);
    await expect(page.getByRole("button", { name: "Ver YAML" })).toBeEnabled();

    // A pattern can still be tried: the preview answers, the state says it is only a preview, and "Salvar" stays locked.
    await page.locator("#ws-exclude").fill("demo");
    const excluded = page.getByTestId("preview-excluded");
    await expect(excluded).toContainText("demo/mod.py");
    await expect(excluded).toContainText("exclude: demo");
    const state = page.getByTestId("scope-state");
    await expect(state).toHaveAttribute("data-state", "preview");
    await expect(state).toContainText("Só prévia");
    await expect(state).not.toContainText("Alterações não salvas");
    await expectLocked(save);
    await expect(page.getByRole("button", { name: "Descartar alterações" })).toBeEnabled();

    // The server agrees: the write is refused, the two reads are not.
    expect(await call(page, "PUT", "/api/workspace/settings", { expectedRevision: "0".repeat(64), mode: "explicit" })).toEqual({ status: 403, code: "GOVERNED_LOCKED" });
    expect((await call(page, "POST", "/api/workspace/discovery/run", {})).status).toBe(200);
    expect((await call(page, "POST", "/api/workspace/preview", { include: [], exclude: ["demo"] })).status).toBe(200);

    // Nothing was written.
    expect(fs.readFileSync(file, "utf8")).toBe(WORKSPACE_YML);
  });
});

test("governed: the declare dialog locks its own save when the lock arrives while it is open", async ({ page }) => {
  test.setTimeout(180_000);
  // A local server whose GET /api/shell starts to say "governed" after the dialog is open: the buttons that open the
  // dialog are disabled in governed mode, so this is the only way to see the dialog's own guard.
  const fixture = workspaceFixture(false);
  const file = path.join(fixture.dir, ".jgates", "workspace.yml");
  let governedNow = false;
  await page.route("**/api/shell*", async (route) => {
    // The interface asks again on its own (the frame refreshes): a request still open when the test ends finds the
    // server stopped, which is not a failure of the test.
    const response = await route.fetch().catch(() => null);
    if (!response) return route.abort().catch(() => undefined);
    if (!governedNow || !response.ok()) return route.fulfill({ response });
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, mode: "governed", governed: { policy: "company-policy", shaPinned: true } } });
  });
  await withServer(fixture, async (server) => {
    const base = await openApp(page, server);
    await page.goto(`${base}#/workspace?tab=components`);

    // Outside the governed mode there is no notice and the buttons are plain, enabled buttons.
    await expect(page.getByRole("heading", { name: "Workspace", level: 1 })).toBeVisible();
    const declare = page.getByRole("button", { name: "Declarar componente" });
    await expect(declare).toBeEnabled();
    await expect(declare).not.toHaveAttribute("aria-describedby", /.+/);
    await expect(page.getByTestId("governed-note")).toHaveCount(0);

    const card = page.locator('article[data-component="demo-lib"]');
    await card.getByRole("button", { name: "Corrigir" }).click();
    const dialog = page.getByRole("dialog", { name: "Corrigir demo-lib" });
    const save = dialog.getByRole("button", { name: "Gravar no workspace.yml" });
    await expect(dialog.getByTestId("declare-form")).toBeVisible();
    await expect(save).toBeEnabled();
    await expect(dialog.getByTestId("declare-governed")).toHaveCount(0);

    // The shell reads the mode again when the window gets the focus (and every ten seconds).
    governedNow = true;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const note = dialog.getByTestId("declare-governed");
    await expect(note).toContainText("company-policy", { timeout: 30_000 });
    await expect(dialog.locator(`#${DIALOG_NOTE_ID}`)).toContainText("Modo governado");
    await expect(save).toBeDisabled();
    await expect(save).toHaveAttribute("aria-describedby", DIALOG_NOTE_ID);
    // Cancelling still works, and the screen behind is locked too.
    await dialog.getByRole("button", { name: "Cancelar" }).click();
    await expect(dialog).toHaveCount(0);
    await expectLocked(declare);

    expect(fs.readFileSync(file, "utf8")).toBe(WORKSPACE_YML);
  });
});
