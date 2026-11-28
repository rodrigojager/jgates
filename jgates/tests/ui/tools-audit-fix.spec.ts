import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openApp, startServer, toolsTab, type Fixture, type UiServer } from "./support";

// Audit fixes of the tools area and the policy screen: the generic command has no "Create instance" in the catalogue,
// the rename note says what the server does, a failed availability request is not "Checking" for ever, a tool page
// without files says one thing, and the policy command is in the interface language.

function build(language: "pt-BR" | "en", tools = "schemaVersion: 1\ntools: {}\n"): Fixture {
  const fixture = createFixture();
  fs.writeFileSync(path.join(fixture.dir, ".jgates", "tools.yml"), tools);
  fs.writeFileSync(path.join(fixture.home, "preferences.json"), `${JSON.stringify({ schemaVersion: 1, theme: "system", language }, null, 2)}\n`, { mode: 0o600 });
  return fixture;
}

async function withApp(page: Page, fixture: Fixture, body: (base: string) => Promise<void>) {
  let server: UiServer | null = null;
  try {
    server = await startServer(fixture);
    await body(await openApp(page, server));
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

test("C-046: the generic command has no catalogue card with Create instance (the own-tool dialog is the way)", async ({ page }) => {
  await withApp(page, build("en"), async (base) => {
    await page.goto(`${base}#/tools`);
    await toolsTab(page, "catalog");
    await page.getByRole("radio", { name: "All" }).check();
    await page.getByRole("searchbox").fill("generic");
    const card = page.locator('[data-testid="catalog-card"][data-adapter="generic-command"]');
    await expect(card).toBeVisible();
    await expect(card.getByRole("button", { name: /Create instance/ })).toHaveCount(0);
  });
});

test("C-047: renaming an instance says selectors are rewritten (and lists the files it updated, if any)", async ({ page }) => {
  const tools = "schemaVersion: 1\ntools:\n  eslint-ui:\n    adapter: eslint\n";
  const fixture = build("en", tools);
  await withApp(page, fixture, async (base) => {
    await page.goto(`${base}#/tools`);
    await toolsTab(page, "instances");
    await page.getByRole("button", { name: "Rename eslint-ui" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("are rewritten to the new name");
    await dialog.getByLabel("Instance name").fill("eslint-web");
    await dialog.getByRole("button", { name: "Rename", exact: true }).click();
    await expect(page.getByTestId("tools-notice")).toContainText("Instance renamed to eslint-web");
    // When the server rewrote selectors in some files, the notice lists them (none here: nothing selected the old name).
    await expect(page.getByTestId("tools-notice-updated")).toHaveCount(0);
  });
});

test("C-049: a failed availability request is shown as unknown with a retry, never as Checking", async ({ page }) => {
  const fixture = build("en", "schemaVersion: 1\ntools:\n  eslint-ui:\n    adapter: eslint\n");
  await withApp(page, fixture, async (base) => {
    await page.route("**/api/tool-availability", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ status: "ERROR", error: { code: "INTERNAL", message: "boom" } }) }));
    await page.goto(`${base}#/tools`);
    await toolsTab(page, "instances");
    const failed = page.getByTestId("availability-failed").first();
    await expect(failed).toContainText("Unknown");
    await expect(failed.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(page.getByTestId("tool-availability").first()).not.toContainText("Checking");
  });
});

test("C-052: a tool without files says only that it declares none", async ({ page }) => {
  const tools = "schemaVersion: 1\ntools:\n  hand-made:\n    adapter: generic-command\n    command: true\n    capabilities: [lint]\n    config:\n      evidence:\n        kind: exit-code\n";
  await withApp(page, build("en", tools), async (base) => {
    await page.goto(`${base}#/tools/hand-made`);
    // The page opens on Options; what the tool declares as files is in its own tab.
    await page.getByRole("tab", { name: "Files" }).click();
    await expect(page.getByText("This tool declares no files.")).toBeVisible();
    await expect(page.getByText("Choose a file to open.")).toHaveCount(0);
  });
});

test("C-040: the policy command is in the interface language", async ({ page }) => {
  await withApp(page, build("en"), async (base) => {
    await page.goto(`${base}#/policy`);
    await expect(page.getByText("jgates ui --policy <policy-folder>")).toBeVisible();
    await expect(page.locator("main")).not.toContainText("pasta-da-politica");
  });
});
