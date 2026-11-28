import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openApp, startServer, type Fixture } from "./support";

const COMPOSE = "services:\n  api:\n    image: example/api:1\n    build: .\n    ports: ['8080:8080']\n  extra:\n    image: example/extra:1\n    profiles: [debug]\n";
const goStep = (page: Page, id: string) => page.locator(`button[data-step="${id}"]`).click();

async function services(page: Page, configure: ((fixture: Fixture) => void) | undefined, run: () => Promise<void>) {
  const fixture = createFixture();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    fs.writeFileSync(path.join(fixture.dir, "compose.yml"), COMPOSE);
    fs.writeFileSync(path.join(fixture.home, "preferences.json"), '{"schemaVersion":1,"language":"en","theme":"system"}');
    configure?.(fixture);
    server = await startServer(fixture);
    const base = await openApp(page, server);
    await page.goto(`${base}#/config/services`);
    await expect(page.getByRole("checkbox", { name: "compose.yml", exact: true })).toBeVisible();
    await run();
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

test("a changed form invalidates an in-flight preview and Save uses the replacement snapshot", async ({ page }) => {
  await services(page, undefined, async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/services/preview", async (route) => {
      const response = await route.fetch();
      await gate;
      await route.fulfill({ response });
    }, { times: 1 });
    await goStep(page, "review");
    await page.getByTestId("svc-customize").locator("summary").click();
    const firstPreview = page.waitForRequest("**/api/services/preview");
    await page.getByTestId("svc-preview").click();
    await firstPreview;
    await page.getByTestId("svc-timeout").selectOption("300");
    release();
    await expect(page.getByTestId("svc-preview")).toBeEnabled();
    await expect(page.getByTestId("svc-preview-panel")).toHaveCount(0);
    const replacement = page.waitForResponse("**/api/services/preview");
    await page.getByTestId("svc-preview").click();
    const response = await replacement;
    const preview = await response.json();
    await expect(page.getByTestId("svc-preview-panel")).toContainText("timeoutSeconds: 300");
    const save = page.waitForRequest((request) => request.method() === "PUT" && request.url().endsWith("/api/services"));
    await page.getByTestId("svc-save").click();
    expect((await save).postDataJSON()).toMatchObject({ ...response.request().postDataJSON(), revisions: preview.revisions });
    await expect(page.getByTestId("svc-saved")).toBeVisible();
  });
});

test("startup shows the resolved selection, surfaces cleanup failure and clears an obsolete result", async ({ page }) => {
  await services(page, undefined, async () => {
    await page.route("**/api/services/test", (route) => route.fulfill({
      json: { result: { state: "ready", failed: null, services: ["api"], states: [], log: "[exit 1]", stopped: false } },
    }));
    await goStep(page, "target");
    await expect(page.getByTestId("svc-test-services")).toHaveText("Services that will start: api");
    const probe = page.waitForRequest("**/api/services/test");
    await page.getByTestId("svc-test").click();
    expect((await probe).postDataJSON().expectedServices).toEqual(["api"]);
    const result = page.getByTestId("svc-test-result");
    await expect(result).toHaveAttribute("role", "alert");
    await expect(result).toContainText("Cleanup failed");
    await page.getByTestId("svc-app-health").fill("/new-health");
    await expect(result).toHaveCount(0);
  });
});

test("changing the timeout keeps automatic file discovery and an explicit profiled service", async ({ page }) => {
  await services(page, (fixture) => {
    fs.appendFileSync(path.join(fixture.dir, "jgates.yml"), "\nservices:\n  start: [extra]\n");
  }, async () => {
    await goStep(page, "target");
    await expect(page.getByTestId("svc-test-services")).toHaveText("Services that will start: extra");
    await goStep(page, "review");
    await page.getByTestId("svc-customize").locator("summary").click();
    await page.getByTestId("svc-timeout").selectOption("300");
    const response = page.waitForResponse("**/api/services/preview");
    await page.getByTestId("svc-preview").click();
    expect((await response).request().postDataJSON()).toMatchObject({ automaticCompose: true, start: ["extra"] });
    await expect(page.getByTestId("svc-preview-panel")).toContainText("timeoutSeconds: 300");
    await page.getByTestId("svc-save").click();
    await expect(page.getByTestId("svc-saved")).toBeVisible();
  });
});

test("toggling preserves configured override order and clearing files disables startup", async ({ page }) => {
  await services(page, (fixture) => {
    for (const name of ["compose.a.yml", "compose.b.yml"]) fs.writeFileSync(path.join(fixture.dir, name), COMPOSE);
    fs.appendFileSync(path.join(fixture.dir, "jgates.yml"), "\nservices:\n  compose: [compose.b.yml, compose.yml]\n  start: [api]\n");
  }, async () => {
    const names = page.getByTestId("services-screen").locator(".svc-list label code");
    const file = (name: string) => page.getByRole("checkbox", { name, exact: true });
    await expect(names).toHaveText(["compose.b.yml", "compose.yml", "compose.a.yml"]);
    // The box changes when the server has read the new list (a file that cannot be read is never ticked), so it is
    // clicked and then awaited, not "checked".
    await file("compose.a.yml").click();
    await expect(file("compose.a.yml")).toBeChecked();
    await expect(names).toHaveText(["compose.b.yml", "compose.yml", "compose.a.yml"]);
    await page.getByRole("button", { name: "Move compose.a.yml up" }).click();
    await expect(names).toHaveText(["compose.b.yml", "compose.a.yml", "compose.yml"]);
    for (const name of ["compose.b.yml", "compose.a.yml", "compose.yml"]) {
      await file(name).click();
      await expect(file(name)).not.toBeChecked();
    }
    await goStep(page, "target");
    await expect(page.getByTestId("svc-test")).toBeDisabled();
    await expect(page.getByTestId("svc-test-services")).toHaveText("No services are selected to start.");
    await goStep(page, "review");
    await page.getByTestId("svc-preview").click();
    await expect(page.getByTestId("svc-preview-panel")).toContainText("compose: []");
  });
});
