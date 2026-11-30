import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { createFixture, openApp, startServer, type Fixture, type UiServer } from "./support";

const SESSION_LOST = "This tab's editing session ended, probably because the workspace was opened in another tab. Nothing was lost: your draft is still here.";
const LEVEL_SAVED = "Level 3 is now this project's choice and was written to .jgates/asvs.json.";

async function openEnglish(page: Page, server: UiServer): Promise<string> {
  await page.context().addInitScript(() => localStorage.setItem("jgates.language", "en"));
  const base = await openApp(page, server);
  await page.waitForURL((url) => url.hash !== "");
  return base;
}

async function withWorkspace(
  page: Page,
  use: (fixture: Fixture, base: string) => Promise<void>,
  env: Record<string, string> = {},
): Promise<void> {
  const fixture = createFixture();
  let server: UiServer | undefined;
  try {
    Object.assign(fixture.env, { JGATES_POLICY_DIR: "", JGATES_POLICY_SHA256: "" }, env);
    fs.writeFileSync(path.join(fixture.home, "preferences.json"), JSON.stringify({ schemaVersion: 1, theme: "system", language: "en" }));
    server = await startServer(fixture);
    await use(fixture, await openEnglish(page, server));
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

async function openPii(page: Page, base: string) {
  await page.goto(`${base}#/tools/builtin-pii`);
  await expect(page.getByRole("heading", { name: "Personal data (PII)", level: 1 })).toBeVisible();
  return page.locator('tr[data-entity="credit-card"]').getByRole("checkbox");
}

const piiPath = (fixture: Fixture) => path.join(fixture.dir, ".jgates", "pii.yml");
const piiSettings = (enabled: boolean) => ({
  schemaVersion: 1, entities: { "credit-card": { enabled } },
});
const PII_ON = "schemaVersion: 1\nentities:\n  credit-card:\n    enabled: true\n";
const asvsPath = (fixture: Fixture) => path.join(fixture.dir, ".jgates", "asvs.json");
const row = 'li[data-state]';

function renew(page: Page) {
  const alert = page.getByRole("alert").filter({ hasText: SESSION_LOST });
  return alert.getByRole("button", { name: /refresh|renew/i });
}

async function openMap(page: Page, base: string) {
  await page.goto(`${base}#/validations/coverage/asvs`);
  await expect(page.getByRole("heading", { name: "ASVS coverage map", level: 1 })).toBeVisible();
  await expect(page.getByTestId("asvs-level-1")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(row)).toHaveCount(70);
}

test("123: the original tab can renew and save its PII choice after switching workspaces and reopening it", async ({ page, context }) => {
  await withWorkspace(page, async (first, base) => {
    const second = createFixture();
    let secondServer: UiServer | undefined;
    try {
      second.env.JGATES_HOME = first.home;
      second.env.JGATES_POLICY_DIR = "";
      second.env.JGATES_POLICY_SHA256 = "";
      secondServer = await startServer(second);
      fs.writeFileSync(piiPath(first), PII_ON);
      fs.writeFileSync(piiPath(second), PII_ON);

      const original = await openPii(page, base);
      await expect(original).toBeChecked();
      await page.locator("button.workspace-switch").click();
      const switcher = page.getByRole("dialog", { name: "Select workspace" });
      await switcher.locator("#ws-path").fill(second.dir);
      const another = context.waitForEvent("page");
      await switcher.getByRole("button", { name: "Open folder", exact: true }).click();
      const secondTab = await another;
      await secondTab.waitForURL((url) => url.hash !== "");
      const secondBase = secondTab.url().split("#")[0];
      expect(new URL(secondBase).origin).not.toBe(new URL(base).origin);
      const secondToggle = await openPii(secondTab, secondBase);
      await expect(secondToggle).toBeChecked();
      await secondToggle.click();
      await expect(secondTab.getByTestId("pii-status")).toHaveText("Change written to .jgates/pii.yml.");
      expect(parseYaml(fs.readFileSync(piiPath(second), "utf8"))).toEqual(piiSettings(false));
      await page.keyboard.press("Escape");
      await expect(switcher).toHaveCount(0);

      await secondTab.locator("button.workspace-switch").click();
      const firstRow = secondTab.getByRole("dialog", { name: "Select workspace" })
        .locator("li[data-workspace]").filter({ hasText: path.basename(first.dir) });
      const reopened = context.waitForEvent("page");
      await firstRow.getByRole("button", { name: /^Open / }).click();
      const reopenedTab = await reopened;
      await reopenedTab.waitForURL((url) => url.hash !== "");
      expect(new URL(reopenedTab.url()).origin).toBe(new URL(base).origin);

      await original.click();
      await expect(page.getByText(SESSION_LOST, { exact: true })).toBeVisible();
      expect(fs.readFileSync(piiPath(first), "utf8")).toBe(PII_ON);
      const sessionRead = page.waitForResponse((response) =>
        new URL(response.url()).pathname === "/api/session" && response.request().method() === "GET");
      await renew(page).click();
      expect(await (await sessionRead).finished()).toBeNull();
      await expect(original).toBeEnabled();
      expect(fs.readFileSync(piiPath(first), "utf8")).toBe(PII_ON);
      await original.click();
      await expect(page.getByTestId("pii-status")).toHaveText("Change written to .jgates/pii.yml.");
      await expect(original).not.toBeChecked();
      expect(parseYaml(fs.readFileSync(piiPath(first), "utf8"))).toEqual(piiSettings(false));

      const reopenedToggle = await openPii(reopenedTab, base);
      await expect(reopenedToggle).not.toBeChecked();
      await reopenedToggle.click();
      await expect(reopenedTab.getByTestId("pii-status")).toHaveText("Change written to .jgates/pii.yml.");
      expect(parseYaml(fs.readFileSync(piiPath(first), "utf8"))).toEqual(piiSettings(true));
      expect(parseYaml(fs.readFileSync(piiPath(second), "utf8"))).toEqual(piiSettings(false));
    } finally {
      await secondServer?.stop();
      second.cleanup();
    }
  });
});

// Use the normal launcher and consume its one-time URL in a separate tab of the same browser context.
async function replaceSession(page: Page, fixture: Fixture, base: string): Promise<void> {
  const session = await (await page.request.get(new URL("/api/session", base).href)).json();
  const opened = await page.request.post(new URL("/api/workspaces/open", base).href, {
    headers: { Origin: new URL(base).origin, [session.csrfHeader]: session.csrfToken },
    data: { path: fixture.dir },
  });
  expect(opened.status()).toBe(200);
  const next = await page.context().newPage();
  try {
    await next.goto((await opened.json()).url);
    await next.waitForURL((url) => !url.pathname.startsWith("/session"));
  } finally {
    await next.close();
  }
}

test("123: renewing a reviewed save keeps the draft, requests a new preview, and waits for confirmation", async ({ page }) => {
  await withWorkspace(page, async (fixture, base) => {
    await openMap(page, base);
    const requirement = page.locator(row).first();
    const decision = requirement.getByRole("button", { name: /^Not applicable:/ });
    await decision.click();
    const dialog = page.getByTestId("asvs-na-dialog");
    const reason = "This fixture has no corresponding feature.";
    const draft = dialog.getByTestId("asvs-na-reason");
    await draft.fill(reason);
    await expect(dialog.getByTestId("asvs-na-diff")).toContainText(reason);
    await replaceSession(page, fixture, base);

    const save = dialog.getByTestId("asvs-na-save");
    await save.click();
    await expect(dialog.getByText(SESSION_LOST, { exact: true })).toBeVisible();
    await expect(draft).toHaveValue(reason);
    expect(fs.existsSync(asvsPath(fixture))).toBe(false);

    const preview = page.waitForResponse((response) => {
      const request = response.request();
      return new URL(response.url()).pathname === "/api/coverage/asvs/decisions"
        && request.method() === "POST" && request.postDataJSON()?.preview === true;
    });
    await renew(page).click();
    expect((await preview).status()).toBe(200);
    await expect(draft).toHaveValue(reason);
    await expect(dialog.getByTestId("asvs-na-diff")).toContainText(reason);
    await expect(save).toBeEnabled();
    expect(fs.existsSync(asvsPath(fixture))).toBe(false);

    await save.click();
    await expect(dialog).toHaveCount(0);
    await expect(requirement).toHaveAttribute("data-state", "not-applicable");
    expect(JSON.parse(fs.readFileSync(asvsPath(fixture), "utf8")).notApplicable).toEqual([
      expect.objectContaining({ reason }),
    ]);
  });
});

test("123: an unrelated token rejection keeps its own message and offers no renewal", async ({ page }) => {
  await withWorkspace(page, async (fixture, base) => {
    fs.writeFileSync(piiPath(fixture), PII_ON);
    const message = "The request is missing its Origin header.";
    await page.route("**/api/pii", (route) => route.request().method() === "PUT"
      ? route.fulfill({ status: 403, json: { code: "ORIGIN_REQUIRED", message } })
      : route.continue());
    const toggle = await openPii(page, base);
    await expect(toggle).toBeChecked();
    await toggle.click();
    const alert = page.getByRole("alert").filter({ hasText: message });
    await expect(alert).toBeVisible();
    await expect(alert.getByRole("button", { name: /renew|refresh|reload/i })).toHaveCount(0);
    expect(fs.readFileSync(piiPath(fixture), "utf8")).toBe(PII_ON);
  });
});

test("123: a session that cannot be renewed offers to reload the page", async ({ page }) => {
  await withWorkspace(page, async (fixture, base) => {
    fs.writeFileSync(piiPath(fixture), PII_ON);
    const toggle = await openPii(page, base);
    await toggle.click();
    await expect(page.getByTestId("pii-status")).toHaveText("Change written to .jgates/pii.yml.");
    await expect(toggle).not.toBeChecked();
    const sessionUrl = new URL("/api/session", base).href;
    const session = await (await page.request.get(sessionUrl)).json();
    const logout = await page.request.delete(sessionUrl, {
      headers: { Origin: new URL(base).origin, [session.csrfHeader]: session.csrfToken },
    });
    expect(logout.status()).toBe(200);

    await toggle.click();
    const alert = page.getByRole("alert").filter({ hasText: SESSION_LOST });
    await expect(alert.getByRole("button", { name: "Reload the page", exact: true })).toBeVisible();
    await expect(alert.getByRole("button", { name: /renew|refresh/i })).toHaveCount(0);
    expect(parseYaml(fs.readFileSync(piiPath(fixture), "utf8"))).toEqual(piiSettings(false));
  });
});

test("QA-32: choosing Level 3 immediately reports the recorded project choice and writes it", async ({ page }) => {
  await withWorkspace(page, async (fixture, base) => {
    await openMap(page, base);
    const file = asvsPath(fixture);
    expect(fs.existsSync(file)).toBe(false);

    await page.getByTestId("asvs-level-3").click();
    const saved = page.getByText(LEVEL_SAVED, { exact: true });
    await expect(saved).toBeVisible();
    await expect(page.locator(row)).toHaveCount(345);
    await expect(page.getByTestId("asvs-level-source")).toHaveText("Level 3, as recorded for this project.");
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ level: 3, version: "5.0.0" });

    await page.getByRole("checkbox", { name: "Deterministic checks only" }).click();
    await expect(saved).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId("asvs-level-3")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("asvs-level-source")).toHaveText("Level 3, as recorded for this project.");
  });
});

test("QA-32: a governed Level 3 choice stays view-only and keeps the governed message", async ({ page }) => {
  await withWorkspace(page, async (fixture, base) => {
    await openMap(page, base);
    await page.getByTestId("asvs-level-3").click();
    await expect(page.locator(row)).toHaveCount(345);
    await expect(page.getByTestId("asvs-level-source")).toHaveText(
      "Governed mode: the level only changes this view, it is not recorded in the project.",
    );
    await expect(page.getByText(LEVEL_SAVED, { exact: true })).toHaveCount(0);
    expect(fs.existsSync(asvsPath(fixture))).toBe(false);
  }, { JGATES_POLICY_DIR: "/etc/policies/company-policy", JGATES_POLICY_SHA256: "a".repeat(64) });
});
