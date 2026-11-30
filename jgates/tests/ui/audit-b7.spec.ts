import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createGateFixture, openApp, pageGet, startGateServer, type GateFixture, type UiServer } from "./support";

const REQUEST_KEY = "jgates.validation.request";
const SCOPE_KEY = "jgates.semantic.scope";
const CHOOSE = "**/api/validations/choose";

async function withProject(
  page: Page,
  scenario: (fixture: GateFixture, server: UiServer, base: string) => Promise<void>,
  savedPaths: string[] = [],
) {
  const fixture = createGateFixture();
  let server: UiServer | undefined;
  try {
    fixture.write("api/handler.js", "export const handler = () => 'ok';\n");
    fixture.write("web/view.js", "export const view = () => 'ok';\n");
    if (savedPaths.length > 0) {
      const root = fs.readFileSync(path.join(fixture.dir, "jgates.yml"), "utf8");
      fixture.write("jgates.yml", root.replace("  profile: seq\n", `  profile: seq\n  scope: paths\n  paths: ${JSON.stringify(savedPaths)}\n`));
    }
    fixture.git("add", "-A");
    fixture.git("commit", "-q", "-m", "Add validation targets");
    fs.writeFileSync(path.join(fixture.home, "preferences.json"), JSON.stringify({ schemaVersion: 1, theme: "system", language: "en" }));
    await page.addInitScript(() => localStorage.setItem("jgates.language", "en"));
    server = await startGateServer(fixture);
    const base = await openApp(page, server);
    await scenario(fixture, server, base);
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

test("08: saving and reopening a two-folder default in Choose retains both folders and submits the displayed revision", async ({ page }) => {
  await withProject(page, async (_fixture, _server, base) => {
    const loaded = page.waitForResponse(CHOOSE);
    await page.goto(`${base}#/validations/choose`);
    const displayed = (await (await loaded).json()).saved;
    const target = page.locator('[data-target="paths"]');
    await expect(target.getByRole("radio")).toBeChecked();

    const saved = page.waitForResponse((response) => response.url().endsWith("/api/validations/selection") && response.request().method() === "PUT");
    await page.getByTestId("save-default").click();
    const response = await saved;
    const submitted = response.request().postDataJSON();
    expect.soft(submitted.paths).toEqual(["api", "web"]);
    expect.soft(displayed.revision).toEqual(expect.any(String));
    expect.soft(submitted.expectedRevision).toBe(displayed.revision);
    expect(response.ok()).toBe(true);
    await expect(page.getByTestId("default-saved")).toBeVisible();

    await page.reload();
    // Reload can discard response bodies from the previous document.
    const reopened = await pageGet(page, "/api/validations/choose");
    expect(reopened.saved.paths).toEqual(["api", "web"]);
    await expect(target.getByRole("radio")).toBeChecked();
    await expect(target.getByText("api", { exact: true }).and(target.locator(":visible"))).toBeVisible();
    await expect(target.getByText("web", { exact: true }).and(target.locator(":visible"))).toBeVisible();
  }, ["api", "web"]);
});

for (const entry of [
  { route: "/setup", prefix: "wizard", button: "Set up the Semantic review", name: "the wizard", wizard: true },
  { route: "/validations/choose", prefix: "vch", button: "Continue: set up the AI review", name: "Choose (control)", wizard: false },
]) {
  test(`10: ${entry.name} replaces the old full Semantic scope with api in storage, preview and start`, async ({ page }) => {
    await withProject(page, async (fixture, server, base) => {
      if (entry.wizard) {
        const workspace = path.join(fixture.home, "workspaces", server.info.workspace.id);
        fs.mkdirSync(workspace, { recursive: true });
        fs.writeFileSync(path.join(workspace, "setup.json"), JSON.stringify({
          schemaVersion: 1,
          step: "review",
          done: ["docker", "tools", "project", "profile"],
          skipped: ["dependencies"],
          dependencies: "skipped",
        }));
      }
      await page.evaluate((key) => {
        localStorage.setItem(key, JSON.stringify({ mode: "full", subjects: "" }));
      }, SCOPE_KEY);

      const loaded = page.waitForResponse(CHOOSE);
      await page.goto(`${base}#${entry.route}`);
      expect((await loaded).ok()).toBe(true);
      await page.locator(`input[name="${entry.prefix}-gates"][value="semantic"]`).check();
      if (!entry.wizard) await page.getByTestId("more-targets").locator("summary").click();
      const target = page.locator('[data-target="paths"]');
      await target.getByRole("radio").check();
      await target.locator('[data-picker="project-folder"] select').selectOption("api");
      await page.getByRole("button", { name: entry.button, exact: true }).click();

      await expect(page).toHaveURL(/#\/semantic\/setup$/);
      const stored = await page.evaluate(([scope, request]) => ({
        scope: JSON.parse(localStorage.getItem(scope) ?? "null"),
        request: JSON.parse(sessionStorage.getItem(request) ?? "null"),
      }), [SCOPE_KEY, REQUEST_KEY] as const);
      expect(stored.request).toMatchObject({ gates: "semantic", target: "paths" });
      expect(stored.scope).toMatchObject({ mode: "selected", subjects: "api" });
      await expect(page.getByTestId("semsetup-mode-selected")).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByPlaceholder("src/core", { exact: true })).toHaveValue("api");

      const scope = { mode: "selected", subjects: [{ kind: "path", value: "api" }] };
      await page.getByRole("button", { name: "Continue: choose the methods", exact: true }).click();
      const planned = page.waitForResponse("**/api/semantic/scope/preview");
      await page.getByTestId("semsetup-show-preview").click();
      const preview = await planned;
      expect(preview.ok()).toBe(true);
      expect(preview.request().postDataJSON().scope).toMatchObject(scope);
      const subjects = page.getByTestId("semsetup-subjects");
      await expect(subjects).toHaveAttribute("data-count", "1");
      await expect(subjects).toContainText("api/handler.js");

      // Observe the submitted target without starting a review or invoking a provider.
      await page.route("**/api/semantic/runs", (route) => {
        if (route.request().method() !== "POST") return route.continue();
        return route.fulfill({ status: 202, json: { run: { runId: "sem_20261128T100000Z_feed0001" } } });
      });
      const submitted = page.waitForRequest((request) => request.url().endsWith("/api/semantic/runs") && request.method() === "POST");
      await page.getByTestId("semsetup-start").click();
      expect((await submitted).postDataJSON().scope).toMatchObject(scope);
    });
  });
}
