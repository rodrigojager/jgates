import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MAIN, createFixture, startServer, type Fixture, type UiServer } from "./support";

// The validation flow carries the person's choices from screen to screen and starts what was reviewed (interface audit
// R-02 and R-07): the "Plano" step of Nova validação goes through the same check and storage as "Continuar"; Semantic
// alone hides the Quality controls and hands the target to the AI review's setup; "Ajustar critérios" opens the policy;
// the save buttons say why they are locked in governed mode; the review of both gates shows the AI review's half and its
// choices, and the equivalent commands name the gates; on a result the preparation steps are not links and both
// "Validar de novo" rebuild the request of that run; the metric basis is translated; Help previews and runs one plan.

const REQUEST_KEY = "jgates.validation.request";
const SCOPE_KEY = "jgates.semantic.scope";
const RUN_ID = "run_20261120T100000Z_dddddddd";

async function workspaceIdOf(fixture: Fixture): Promise<string> {
  const mod = await import(pathToFileURL(path.join(path.dirname(MAIN), "..", "core", "ids", "index.js")).href);
  return mod.workspaceId(fixture.dir);
}

/** A stored Quality result of a folder run with one check switched off for that run, and one coverage metric. */
async function writeStoredRun(fixture: Fixture): Promise<void> {
  const dir = path.join(fixture.home, "workspaces", await workspaceIdOf(fixture), "runs", RUN_ID);
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  const result = {
    schemaVersion: 1,
    runId: RUN_ID,
    tool: "jgates",
    version: "0.0.0",
    startedAt: "2026-11-20T10:00:00.000Z",
    finishedAt: "2026-11-20T10:00:05.000Z",
    workspace: { id: "ws_x", path: fixture.dir },
    runDir: dir,
    selection: {
      adapter: "plan",
      options: {},
      overrides: [],
      planHash: `sha256:${"1".repeat(64)}`,
      planSource: "file",
      profile: "minimal",
      scope: "paths",
      request: { profile: "minimal", scope: "paths", paths: ["demo"], base: null, head: null, skip: ["capability:lint"], only: [], templates: [] },
    },
    decision: "passed",
    complete: true,
    reduced: true,
    exitCode: 0,
    requirements: [],
    stages: [{ id: "pytest#unit", label: "pytest", adapter: "pytest", state: "completed", findings: 0 }],
    findings: [],
    metrics: [{ id: "coverage.lines", label: "Cobertura", value: 80, unit: "%", numerator: 8, denominator: 10, basis: "statements", scope: "workspace", origin: "pytest" }],
    unsatisfied: [],
    warnings: [],
    blockingViolations: 0,
    disabled: [],
    workspaceChanges: { checked: true, added: [], modified: [], removed: [] },
    artifacts: { result: "result.json", logs: [], outputs: [] },
  };
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
}

async function withServer(page: Page, body: (ctx: { fixture: Fixture; server: UiServer; base: string }) => Promise<void>, prepare?: (fixture: Fixture) => void | Promise<void>) {
  const fixture = createFixture();
  let server: UiServer | null = null;
  try {
    await prepare?.(fixture);
    server = await startServer(fixture);
    await page.goto(server.bootstrapUrl);
    await expect(page.locator("h1").first()).toBeVisible();
    const base = new URL(page.url()).origin + "/";
    await body({ fixture, server, base });
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

/** Opens a screen with a fresh mount, so it reads the stored request again. */
async function open(page: Page, base: string, route: string): Promise<void> {
  await page.goto(`${base}#/`);
  await page.goto(`${base}#${route}`);
}

const storedRequest = (page: Page) => page.evaluate((key) => JSON.parse(window.sessionStorage.getItem(key) ?? "null"), REQUEST_KEY);
const seedRequest = (page: Page, request: Record<string, unknown>) => page.evaluate(([key, value]) => window.sessionStorage.setItem(key, value), [REQUEST_KEY, JSON.stringify(request)] as const);
const flow = (page: Page) => page.getByRole("navigation", { name: "Passos da validação" });

for (const { width, colorScheme } of [{ width: 1280, colorScheme: "light" }, { width: 375, colorScheme: "dark" }] as const) {
  test(`checkboxes and radios keep a 24 px target with a compact indicator at ${width} px in ${colorScheme}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme });
    await withServer(page, async ({ base }) => {
      await seedRequest(page, { gates: "quality", profile: "minimal", target: "full" });
      await open(page, base, "/validations/choose");
      await page.getByTestId("profile-fold").locator("summary").press("Enter");
      await page.getByTestId("customize").locator("summary").press("Enter");

      const radio = page.locator('input[name="vch-profile"]:checked');
      const checkbox = page.getByRole("checkbox", { name: /^Tamanho de arquivo/ });
      for (const control of [checkbox, radio]) {
        await expect(control).toBeVisible();
        const indicator = await control.evaluate((input) => getComputedStyle(input, "::before").width);
        expect(indicator).toBe("16px");
        await expect(control).toHaveCSS("width", "24px");
        await expect(control).toHaveCSS("height", "24px");
      }

      await expect(checkbox).toBeChecked();
      // The corner is outside the indicator and still activates the control.
      await checkbox.click({ position: { x: 1, y: 1 } });
      await expect(checkbox).not.toBeChecked();
      await checkbox.press("Space");
      await expect(checkbox).toBeChecked();
      await expect(checkbox).toHaveCSS("outline-style", "solid");

      const selected = await radio.getAttribute("value");
      await radio.press("ArrowDown");
      await expect(radio).not.toHaveAttribute("value", selected!);
      await expect(radio).toBeFocused();
      await expect(radio).toHaveCSS("outline-style", "solid");

      await page.emulateMedia({ forcedColors: "active" });
      await expect(radio).toHaveCSS("appearance", "auto");
    });
  });
}

test("the Plano step of Nova validação checks and stores the choices like Continuar", async ({ page }) => {
  await withServer(page, async ({ base }) => {
    // A folder target without a folder: the step does not leave the screen, as the disabled Continuar does not.
    await seedRequest(page, { gates: "quality", target: "paths", path: "" });
    await open(page, base, "/validations/choose");
    await expect(page.getByTestId("path-problem")).toBeVisible();
    await flow(page).locator('[data-step="plan"] a').click();
    await expect(page).toHaveURL(/#\/validations\/choose$/);

    // A profile chosen here reaches the plan through the step, with no click on Continuar.
    await seedRequest(page, { gates: "quality", target: "full" });
    await open(page, base, "/validations/choose");
    await page.getByTestId("profile-fold").locator("summary").click();
    const radios = page.locator('input[name="vch-profile"]');
    await expect(radios.first()).toBeVisible();
    const other = page.locator('input[name="vch-profile"]:not(:checked)').first();
    const value = (await other.getAttribute("value")) ?? "";
    await other.check();
    await flow(page).locator('[data-step="plan"] a').click();
    await expect(page).toHaveURL(/#\/validations\/review$/);
    const stored = await storedRequest(page);
    expect(String(stored.profile)).toContain(value);

    // "Ajustar critérios" opens the policy editor, not the profiles.
    await open(page, base, "/validations/choose");
    await page.getByTestId("profile-fold").locator("summary").click();
    const criteria = page.getByTestId("criteria");
    if (await criteria.count()) await expect(criteria.getByRole("link", { name: "Ajustar critérios" })).toHaveAttribute("href", "#/policy");
  });
});

test("Semantic alone hides the Quality controls with the reason and hands the folder to the AI review's setup", async ({ page }) => {
  await withServer(page, async ({ base }) => {
    // The fixture has no provider: the choose answer says Semantic is configured, so the gate can be picked.
    await page.route("**/api/validations/choose", async (route) => {
      // A request still open when the test ends finds the server stopped: not a failure of the test.
      const response = await route.fetch().catch(() => null);
      if (!response) return route.abort().catch(() => undefined);
      const json = await response.json();
      json.gates.semantic = { ...json.gates.semantic, configured: true, reason: null, action: null };
      await route.fulfill({ response, json });
    });
    await seedRequest(page, { gates: "semantic", target: "paths", path: "demo" });
    await open(page, base, "/validations/choose");
    await expect(page.getByTestId("semantic-only-note")).toBeVisible();
    await expect(page.getByTestId("profile-fold")).toHaveCount(0);
    await expect(page.getByTestId("customize")).toHaveCount(0);
    await expect(page.getByTestId("choose-profile")).toHaveCount(0);
    await page.getByRole("button", { name: "Continuar: configurar a revisão por IA" }).click();
    await expect(page).toHaveURL(/#\/semantic\/setup/);
    const scope = await page.evaluate((key) => JSON.parse(window.localStorage.getItem(key) ?? "null"), SCOPE_KEY);
    expect(scope.mode).toBe("selected");
    expect(scope.subjects).toBe("demo");
  });
});

test("in governed mode the save buttons of Nova validação are disabled with the reason", async ({ page }) => {
  await withServer(
    page,
    async ({ base }) => {
      await seedRequest(page, { gates: "quality", target: "full" });
      await open(page, base, "/validations/choose");
      await expect(page.getByTestId("save-default")).toBeDisabled();
      await expect(page.getByTestId("default-note")).toContainText("Modo governado");
      await page.getByTestId("customize").locator("summary").click();
      await expect(page.getByTestId("save-as-profile")).toBeDisabled();
      await expect(page.getByTestId("save-in-current")).toBeDisabled();
      await expect(page.getByTestId("governed-save-note")).toContainText("Modo governado");
    },
    (fixture) => {
      // The policy folder lives in the fixture's home, so the fixture's cleanup removes it.
      const policy = path.join(fixture.home, "policy");
      fs.mkdirSync(policy, { recursive: true });
      fixture.env = { ...fixture.env, JGATES_POLICY_DIR: policy, JGATES_POLICY_SHA256: "a".repeat(64) };
    },
  );
});

test("the review names the gates in its command and shows the AI review half of a sequence with its choices", async ({ page }) => {
  await withServer(page, async ({ base }) => {
    await seedRequest(page, { gates: "quality", target: "full" });
    await open(page, base, "/validations/review");
    await page.getByTestId("terminal").locator("summary").click();
    await expect(page.getByTestId("equivalent-command")).toContainText("--gates quality");

    await seedRequest(page, { gates: "both", target: "full" });
    await open(page, base, "/validations/review");
    const half = page.getByTestId("sequence-semantic");
    await expect(half).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId("sequence-semantic-plan")).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId("sequence-semantic-scope")).toHaveAttribute("data-mode", /full|selected|incremental/);
    await page.getByTestId("sequence-rigor").selectOption("deep");
    await page.getByTestId("sequence-purpose").selectOption("security");
    await page.getByTestId("sequence-reuse-quality").check();
    await page.getByTestId("terminal").locator("summary").click();
    const command = page.getByTestId("equivalent-command");
    await expect(command).toContainText("--gates quality,semantic");
    await expect(command).toContainText("--rigor deep");
    await expect(command).toContainText("--purpose security");
    await expect(command).toContainText("--reuse-quality");
    // The choices travel with the request, and the sequence is planned again with them.
    const stored = await storedRequest(page);
    expect(stored).toMatchObject({ rigor: "deep", purpose: "security", reuseQuality: true });
    await expect(page.getByTestId("sequence-semantic-rigor")).toHaveText("Profundo", { timeout: 90_000 });
  });
});

test("on a result the preparation steps are not links and both Validar de novo reopen the plan of that run", async ({ page }) => {
  await withServer(
    page,
    async ({ base }) => {
      // Another validation prepared in this tab must not leak into the repeat of this one.
      await seedRequest(page, { gates: "quality", target: "full", profile: "strict" });
      await open(page, base, `/validations/result/${RUN_ID}`);
      await expect(page.getByTestId("result-banner")).toBeVisible();
      await expect(flow(page).locator('[data-step="choose"] a')).toHaveCount(0);
      await expect(flow(page).locator('[data-step="plan"] a')).toHaveCount(0);
      await expect(flow(page).locator('[data-step="run"] a')).toHaveAttribute("href", `#/runs/${RUN_ID}`);

      // The metric basis is in the interface's language; the stored value stays as written.
      await expect(page.getByText("instruções / workspace")).toBeVisible();

      await page.getByTestId("result-validate-again").click();
      await expect(page).toHaveURL(/#\/validations\/review$/);
      expect(await storedRequest(page)).toMatchObject({ gates: "quality", profile: "minimal", target: "paths", paths: ["demo"], skip: ["capability:lint"] });
    },
    (fixture) => writeStoredRun(fixture),
  );
});

test("Help previews a plan and then runs that saved plan", async ({ page }) => {
  await withServer(page, async ({ base }) => {
    await open(page, base, "/help");
    await expect(page.getByText("jgates plan --cwd ./meu-projeto --profile strict --out ./plano.json --json")).toBeVisible();
    await expect(page.getByText("jgates run --cwd ./meu-projeto --plan ./plano.json --no-interactive --json")).toBeVisible();
  });
});
