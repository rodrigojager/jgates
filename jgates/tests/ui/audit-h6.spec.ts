import { expect, test, type Locator, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openApp, startServer, type UiServer } from "./support";

const extensionTool = "jq-extension";
const readyTool = "version-ready";
const readyImage = "alpine:3.20";

function runtimeOf(header: Locator) {
  return header.locator("dt").filter({ hasText: /^Runtime environment$/ }).locator("xpath=following-sibling::dd[1]");
}

async function withTools(page: Page, body: (base: string, ruffVersion: string) => Promise<void>) {
  const fixture = createFixture();
  let server: UiServer | undefined;
  try {
    const custom = {
      adapter: "generic-command",
      enabled: true,
      capabilities: ["lint"],
      config: {
        effects: { readsCode: false, writesOutputs: false, mayChangeCode: false, executesProjectCode: false, usesNetwork: false },
        evidence: { kind: "exit-code" },
      },
    };
    fs.writeFileSync(path.join(fixture.dir, ".jgates", "tools.yml"), JSON.stringify({
      schemaVersion: 1,
      tools: {
        [extensionTool]: { ...custom, image: "extension", command: "jq", args: ["--version"] },
        [readyTool]: { ...custom, image: readyImage, command: "cat", args: ["/etc/alpine-release"] },
        ruff: { adapter: "ruff" },
      },
    }));
    const imageDir = path.join(fixture.dir, ".jgates", "image");
    fs.mkdirSync(imageDir, { recursive: true });
    fs.writeFileSync(path.join(imageDir, "Dockerfile"), "ARG JGATES_TOOLS\nFROM ${JGATES_TOOLS}\n");
    fs.writeFileSync(path.join(fixture.home, "preferences.json"), JSON.stringify({ schemaVersion: 1, theme: "system", language: "en" }));
    delete fixture.env.JGATES_RUFF;
    delete fixture.env.JGATES_PYTHON;
    const inventory = JSON.parse(fs.readFileSync(fixture.env.JGATES_IMAGE_JSON!, "utf8"));
    server = await startServer(fixture);
    await body(await openApp(page, server), inventory.tools.ruff);
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

test("QA-24: the extension target and version origin stay accurate before and after Test now", async ({ page }) => {
  await withTools(page, async (base) => {
    // Replay a successful smoke run at its HTTP boundary. Tool detail and execution still come from the server.
    await page.route("**/api/tools/custom/test", async (route) => {
      expect(route.request().postDataJSON()).toEqual({ instance: extensionTool });
      await route.fulfill({
        json: {
          schemaVersion: 1,
          status: "OK",
          result: { state: "ok", instance: extensionTool, reason: null, findingCount: 0, blockingCount: 0, sample: [], blockers: [], build: null, runId: null, runDir: null },
        },
      });
    });
    await page.goto(base + "#/tools/" + extensionTool);
    const header = page.getByTestId("tool-header");
    const runtime = runtimeOf(header);
    const version = header.getByTestId("tool-version");

    await expect.soft(runtime, "configured image before the smoke test").toContainText(/extension image/i);
    await expect.soft(runtime).not.toContainText(/native/i);
    await expect.soft(version).toHaveText("Not reported by this tool");

    const refreshed = page.waitForResponse((response) => response.url().endsWith("/api/tools/" + extensionTool + "/execution") && response.ok());
    await page.getByRole("button", { name: "Test now: " + extensionTool, exact: true }).click();
    await expect(page.getByTestId("own-test-result")).toHaveAttribute("data-state", "ok");
    const { execution } = await (await refreshed).json();
    expect.soft(execution).toMatchObject({
      target: { image: "extension", where: "extension-image" },
      versionOrigin: "not-reported",
    });
    await expect.soft(runtime, "configured image after the smoke test").toContainText(/extension image/i);
    await expect.soft(runtime).not.toContainText(/native/i);
    await expect.soft(version).toHaveText("Not reported by this tool");
  });
});

test("QA-24: a ready-image tool names the declared image in its header", async ({ page }) => {
  await withTools(page, async (base) => {
    await page.goto(base + "#/tools/" + readyTool);
    const header = page.getByTestId("tool-header");
    const runtime = runtimeOf(header);
    await expect.soft(runtime).toContainText(readyImage);
    await expect.soft(runtime).not.toContainText(/native/i);
    await expect(header.getByTestId("tool-version")).toHaveText("Not reported by this tool");
  });
});

test("125: the tools-image Ruff header still shows its inventory version", async ({ page }) => {
  await withTools(page, async (base, ruffVersion) => {
    await page.goto(base + "#/tools/ruff");
    expect(ruffVersion).toBeTruthy();
    const header = page.getByTestId("tool-header");
    await expect(header.getByTestId("tool-version")).toContainText(ruffVersion);
    const runtime = runtimeOf(header);
    await expect(runtime).toContainText("JGates tools image");
    const reference = runtime.locator("code");
    await expect(reference).toBeHidden();
    await runtime.getByText("Image reference", { exact: true }).click();
    await expect(reference).toBeVisible();
    await expect(reference).toHaveText(/@sha256:[0-9a-f]{64}$/);
  });
});

test("125: a host observation still uses the native runtime label", async ({ page }) => {
  await withTools(page, async (base) => {
    await page.route("**/api/tools/ruff/execution", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.execution.target = { image: "tools", where: "host", reference: null };
      data.execution.versionOrigin = "adapter";
      await route.fulfill({ response, json: data });
    });
    await page.goto(base + "#/tools/ruff");
    await expect(runtimeOf(page.getByTestId("tool-header"))).toHaveText("Native, on the system");
  });
});
