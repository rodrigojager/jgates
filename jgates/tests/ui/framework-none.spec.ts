import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openApp, startServer, type UiServer } from "./support";

// The framework of a declared component has three meanings, and the "Declarar componente" dialog shows and saves each
// (audit G-028): the key left out lets discovery decide ("Detectar pela pasta"); the stored `framework: none` is the
// explicit "Nenhum", which the guided setup also saves, and keeps a detected framework from coming back; any other value
// is that framework. A component stored with `none` opens on "Nenhum", never on "Outro…" with the text "none".

test("a component stored with framework none opens on Nenhum; Detectar pela pasta and Nenhum are saved as the key left out and as none", async ({ page }) => {
  test.setTimeout(180_000);
  const fixture = createFixture();
  // Portuguese is what the assertions read.
  fs.writeFileSync(path.join(fixture.home, "preferences.json"), `${JSON.stringify({ schemaVersion: 1, theme: "system", language: "pt-BR" }, null, 2)}\n`, { mode: 0o600 });
  // A folder where discovery finds Next.js, declared with the explicit "no framework".
  fs.mkdirSync(path.join(fixture.dir, "web"));
  fs.writeFileSync(path.join(fixture.dir, "web", "package.json"), '{"name":"web","dependencies":{"next":"15.0.0"}}\n');
  const file = path.join(fixture.dir, ".jgates", "workspace.yml");
  fs.writeFileSync(file, "schemaVersion: 1\ndiscovery:\n  mode: auto\ncomponents:\n  - id: web\n    path: web\n    framework: none\n");
  const read = () => fs.readFileSync(file, "utf8");

  let server: UiServer | null = null;
  try {
    server = await startServer(fixture);
    const base = await openApp(page, server);
    await page.goto(`${base}#/workspace`);
    const card = page.locator('article[data-component="web"]');
    // The sentinel holds in discovery: the card shows no framework although the folder has Next.js.
    await expect(card.getByTestId("card-framework")).toHaveText("-");

    const dialog = page.getByRole("dialog", { name: "Corrigir web" });
    const framework = dialog.getByLabel("Framework", { exact: true });
    const save = dialog.getByRole("button", { name: "Gravar no workspace.yml" });

    // Stored `none` is the choice "Nenhum", next to "Detectar pela pasta"; no free-text field with "none".
    await card.getByRole("button", { name: "Corrigir" }).click();
    await expect(dialog.getByTestId("declare-form")).toBeVisible();
    await expect(framework.locator("option").nth(0)).toHaveText("Detectar pela pasta");
    await expect(framework.locator("option").nth(1)).toHaveText("Nenhum");
    await expect(framework).toHaveValue("none");
    await expect(framework.locator("option:checked")).toHaveText("Nenhum");
    await expect(dialog.getByLabel("Qual framework?")).toHaveCount(0);

    // "Detectar pela pasta" leaves the key out: discovery proposes the framework again.
    await framework.selectOption("");
    await save.click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(read).not.toContain("framework:");
    await expect(card.getByTestId("card-framework")).toHaveText("Next.js");

    // "Nenhum" stores the sentinel: the detected framework does not come back.
    await card.getByRole("button", { name: "Corrigir" }).click();
    await expect(dialog.getByTestId("declare-form")).toBeVisible();
    await framework.selectOption("none");
    await expect(dialog.getByLabel("Qual framework?")).toHaveCount(0);
    await save.click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(read).toContain("framework: none");
    await expect(card.getByTestId("card-framework")).toHaveText("-");
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
});
