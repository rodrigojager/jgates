import { expect, test } from "@playwright/test";
import { createFixture, openApp, startServer } from "./support";

// The start screen, the Environment and the Workspace tell the same truth, and a failed request is shown as failed:
// the journey line, the "interrupted run" button, the ambiguous-component link, "Detectar novamente" and the folder
// picker that starts from a path that is not a folder. (Texts are Portuguese: the fixture's default language.)

async function withApp(page: import("@playwright/test").Page, body: (base: string) => Promise<void>) {
  const fixture = createFixture();
  const server = await startServer(fixture);
  try {
    const base = await openApp(page, server);
    await body(base);
  } finally {
    await server.stop();
    fixture.cleanup();
  }
}

test("the journey marks no step until the environment answered, and none when the facts do not decide", async ({ page }) => {
  await withApp(page, async (base) => {
    // The environment answer is held: nothing is marked while the screen does not know.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    // When it comes, it says the engine is missing (the fixture itself runs as inside the tools image, where nothing is).
    await page.route(/\/api\/environment\/state/, async (route) => {
      await held;
      const response = await route.fetch().catch(() => null);
      if (!response) return route.abort().catch(() => undefined);
      const json = await response.json();
      await route.fulfill({ response, json: { ...json, ready: false, notReady: ["engine"] } });
    });
    await page.goto(`${base}#/overview`);
    const journey = page.getByTestId("journey");
    await expect(journey).toBeVisible();
    await expect(journey.locator('[aria-current="step"]')).toHaveCount(0);
    release();
    // Answered: the environment needs something, so the first step is current.
    await expect(journey.locator('[aria-current="step"]')).toContainText("Preparar o ambiente");
  });
});

test("a failed environment read is shown as failed, with its retry, and the card is not folded into ready", async ({ page }) => {
  await withApp(page, async (base) => {
    await page.route(/\/api\/environment\/state/, (route) => route.fulfill({ status: 500, json: { status: "ERROR", code: "BOOM", message: "boom" } }));
    await page.goto(`${base}#/overview`);
    const card = page.getByTestId("overview-env");
    await expect(card).toHaveAttribute("open", "");
    await expect(card.locator("summary")).toContainText("Não foi possível ler o ambiente");
    await expect(card.getByRole("button", { name: /Tentar/i })).toBeVisible();
  });
});

test("the start screen takes ready from the server: stale data is a warning, never the first step", async ({ page }) => {
  await withApp(page, async (base) => {
    await page.route(/\/api\/environment\/state/, async (route) => {
      // A request still open when the test ends finds the server stopped: not a failure of the test.
      const response = await route.fetch().catch(() => null);
      if (!response) return route.abort().catch(() => undefined);
      const body = (await response.json()) as any;
      body.ready = true;
      body.notReady = [];
      body.mode = "container";
      for (const id of ["engine", "image"]) {
        body.sections[id].state = "ready";
        body.sections[id].reasons = [];
      }
      body.sections.dependencies.state = "none";
      body.sections.dependencies.reasons = [];
      body.sections.data.state = "stale";
      await route.fulfill({ response, json: body });
    });
    await page.goto(`${base}#/overview`);
    const data = page.getByTestId("readiness").locator('[data-readiness="data"]');
    await expect(data).toHaveAttribute("data-ready", "true");
    await expect(data).toHaveAttribute("data-warning", "true");
    await expect(page.getByTestId("data-warning")).toBeVisible();
    await expect(page.getByTestId("next-step")).not.toHaveAttribute("data-next", "readiness");
    await expect(page.getByTestId("next-steps").locator('[data-step="readiness"]')).toHaveCount(0);
  });
});

test("the dialog of a prerequisite stays open while its fix runs, and says the failure", async ({ page }) => {
  await withApp(page, async (base) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const report = {
      schemaVersion: 1,
      status: "OK",
      ready: false,
      platform: "linux",
      items: [{ id: "image", kind: "image-pull", classification: "essential", names: ["ghcr.io/example/jgates-tools:9"], commands: ["docker pull ghcr.io/example/jgates-tools:9"], action: "run", hosts: ["ghcr.io"], message: null, fix: "jgates setup" }],
    };
    await page.route(/\/api\/prerequisites(\?|$)/, (route) => route.fulfill({ json: report }));
    await page.route(/\/api\/prerequisites\/fix(\?|$)/, async (route) => {
      await held;
      await route.fulfill({ json: { ...report, outcome: { id: "image", status: "failed", message: "no space left on the disk" } } }).catch(() => undefined);
    });
    await page.goto(`${base}#/overview`);
    await page.getByTestId("prq-run-image").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByTestId("prq-confirm").click();
    await expect(dialog.getByTestId("prq-running")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog.getByTestId("prq-running")).toBeVisible();
    release();
    await expect(dialog.getByRole("alert")).toContainText("no space left on the disk");
    // Once it is over, Escape closes the dialog again.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });
});

test("the Environment leaves out of the engine's sentence what the engine did not say", async ({ page }) => {
  await withApp(page, async (base) => {
    await page.route(/\/api\/environment\/state/, async (route) => {
      const response = await route.fetch().catch(() => null);
      if (!response) return route.abort().catch(() => undefined);
      const body = (await response.json()) as any;
      body.sections.engine = { ...body.sections.engine, state: "ready", runtime: "docker", serverVersion: null, memoryMb: null, cpus: null, reasons: [] };
      await route.fulfill({ response, json: body });
    });
    await page.goto(`${base}#/environment`);
    await expect(page.locator('[data-section="engine"]').getByText("Docker funcionando.", { exact: true })).toBeVisible();
  });
});

test("an interrupted run without a result sends the person to its run screen", async ({ page }) => {
  await withApp(page, async (base) => {
    const runId = "20260101-000000-abcd";
    await page.route(/\/api\/overview(\?|$)/, async (route) => {
      // A request still open when the test ends finds the server stopped: not a failure of the test.
      const response = await route.fetch().catch(() => null);
      if (!response) return route.abort().catch(() => undefined);
      const body = (await response.json()) as any;
      body.lastRun = { runId, decision: "incomplete", partial: true, running: false, resultMissing: true, stages: [] };
      body.nextStep = { kind: "open-result", runId, decision: "incomplete", route: `runs/${runId}` };
      await route.fulfill({ response, json: body });
    });
    await page.goto(`${base}#/overview`);
    await expect(page.getByTestId("last-run-open")).toHaveAttribute("href", `#/runs/${runId}`);
    await expect(page.getByTestId("next-step-action")).toHaveAttribute("href", `#/runs/${runId}`);
  });
});

test("the Workspace opens on the tab the link asks for, before the remembered one", async ({ page }) => {
  await withApp(page, async (base) => {
    await page.goto(`${base}#/workspace`);
    await page.getByRole("tab", { name: "Detecção e escopo" }).click();
    await page.goto(`${base}#/overview`);
    await page.goto(`${base}#/workspace?tab=components`);
    await expect(page.getByRole("tab", { name: "Componentes" })).toHaveAttribute("aria-selected", "true");
  });
});

test("Detectar novamente shows the diagnostics of the new read and reads the saved scope again", async ({ page }) => {
  await withApp(page, async (base) => {
    let settingsReads = 0;
    page.on("request", (request) => {
      if (/\/api\/workspace\/settings(\?|$)/.test(request.url()) && request.method() === "GET") settingsReads++;
    });
    await page.route(/\/api\/workspace\/discovery\/run/, async (route) => {
      // A request still open when the test ends finds the server stopped: not a failure of the test.
      const response = await route.fetch().catch(() => null);
      if (!response) return route.abort().catch(() => undefined);
      const body = (await response.json()) as any;
      body.diagnostics = [{ message: "the new read found a problem" }];
      await route.fulfill({ response, json: body });
    });
    await page.goto(`${base}#/workspace`);
    await expect(page.getByTestId("ws-summary")).toBeVisible();
    const before = settingsReads;
    await page.getByRole("button", { name: "Detectar novamente" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "the new read found a problem" })).toBeVisible();
    await expect.poll(() => settingsReads).toBeGreaterThan(before);
  });
});

test("the folder picker leaves an initial path that is not a folder", async ({ page }) => {
  await withApp(page, async (base) => {
    await page.goto(`${base}#/overview`);
    await page.locator("button.workspace-switch").click();
    await page.locator("#ws-path").fill("Z:\\this\\is\\not\\a\\folder");
    await page.getByRole("button", { name: "Procurar..." }).click();
    const picker = page.getByTestId("folder-browser");
    // The error stays on screen, and the folder beside the current workspace is listed so Up and Home work.
    await expect(picker.getByRole("alert")).toBeVisible();
    await expect(picker.getByRole("button", { name: /Início|Home|Pasta pessoal/ }).first()).toBeEnabled();
  });
});
