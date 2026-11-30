import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { expect, test, type Page, type Response } from "@playwright/test";
import { createGateFixture, MAIN, openApp, startGateServer, type GateFixture } from "./support";

async function review(
  page: Page,
  gates: "quality" | "semantic" | "both",
  check: (preview: Response | undefined, fixture: GateFixture) => Promise<void>,
  options: { prepare?: (fixture: GateFixture) => void; previewEndpoint?: string } = {},
) {
  const fixture = createGateFixture();
  try {
    options.prepare?.(fixture);
    const server = await startGateServer(fixture);
    try {
      const base = await openApp(page, server);
      await page.evaluate((choice) => {
        sessionStorage.setItem("jgates.validation.request", JSON.stringify({ gates: choice, target: "full" }));
      }, gates);
      const { previewEndpoint } = options;
      const [preview] = await Promise.all([
        previewEndpoint && page.waitForResponse((response) => postTo(response.request(), previewEndpoint), { timeout: 90_000 }),
        page.goto(base + "#/validations/review"),
      ]);
      await check(preview || undefined, fixture);
    } finally {
      await server.stop();
    }
  } finally {
    fixture.cleanup();
  }
}

const startPaths = ["/api/runs", "/api/sequences", "/api/semantic/runs"];
const EXIT_USAGE = 3;
const postTo = (request: { method(): string; url(): string }, endpoint: string) =>
  request.method() === "POST" && new URL(request.url()).pathname === endpoint;

// Exercise the browser's start action without launching a background job. The Node tests exercise the real start handlers.
async function observeStart(page: Page, button: string) {
  await page.route("**/api/**", async (route) => {
    if (startPaths.some((endpoint) => postTo(route.request(), endpoint))) {
      await route.fulfill({ status: 409, json: { code: "TEST_START_CAPTURED", message: "Start captured by the test." } });
    } else {
      await route.continue();
    }
  });
  const start = page.getByTestId(button);
  await expect(start).toBeEnabled({ timeout: 90_000 });
  const [submitted] = await Promise.all([
    page.waitForRequest((request) => startPaths.some((endpoint) => postTo(request, endpoint))),
    start.click(),
  ]);
  return submitted;
}

test("11: a saved Semantic request opens its own preview and starts only Semantic", async ({ page }) => {
  const qualityRequests: string[] = [];
  page.on("request", (request) => {
    const endpoint = new URL(request.url()).pathname;
    if (["/api/plans", "/api/runs", "/api/sequence/plan", "/api/sequences"].includes(endpoint)) {
      qualityRequests.push(endpoint);
    }
  });
  await review(page, "semantic", async () => {
    await expect(page).toHaveURL(/#\/semantic\/setup$/);
    await expect(page.getByRole("heading", { name: "Nova revisão por IA", level: 1 })).toBeVisible();
    await page.getByRole("button", { name: "Continuar: escolher os métodos" }).click();
    await expect(page.getByTestId("semsetup-show-preview")).toBeEnabled();
    const [preview] = await Promise.all([
      page.waitForRequest((request) => postTo(request, "/api/semantic/scope/preview")),
      page.getByTestId("semsetup-show-preview").click(),
    ]);
    await expect(page.getByTestId("semsetup-preview")).toBeVisible();
    const submitted = await observeStart(page, "semsetup-start");
    expect(new URL(submitted.url()).pathname).toBe("/api/semantic/runs");
    expect(submitted.postDataJSON()).toEqual(preview.postDataJSON());
    await expect(page.getByTestId("equivalent-command")).toHaveCount(0);
    expect(qualityRequests).toEqual([]);
  });
});

for (const [gates, argument, endpoint] of [
  ["quality", "quality", "/api/runs"],
  ["both", "quality,semantic", "/api/sequences"],
] as const) {
  test("11: direct review keeps the " + gates + " preview, command and start aligned", async ({ page }) => {
    await review(page, gates, async () => {
      const hash = page.getByTestId("plan-hash");
      await expect(hash).toHaveText(/^sha256:[0-9a-f]{64}$/, { timeout: 90_000 });
      await expect(page.getByTestId("sequence-plan")).toHaveCount(gates === "both" ? 1 : 0);
      await expect(page.getByTestId("equivalent-command")).toContainText("--gates " + argument + " ");
      await expect(page.getByTestId("run-plan")).toHaveText("Executar");
      const submitted = await observeStart(page, "run-plan");
      expect(new URL(submitted.url()).pathname).toBe(endpoint);
      expect(submitted.postDataJSON()).toMatchObject({
        planHash: await hash.textContent(),
        ...(gates === "both" ? { gates: ["quality", "semantic"] } : {}),
      });
    });
  });
}

test("12: combined review submits the Semantic settings hash it displayed", async ({ page }) => {
  await review(page, "both", async (response) => {
    if (!response) throw new Error("The combined review did not return a preview.");
    expect(response.status()).toBe(200);
    const { plan } = await response.json();
    expect(plan.semanticSettingsHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    const submitted = await observeStart(page, "run-plan");
    expect(new URL(submitted.url()).pathname).toBe("/api/sequences");
    expect(submitted.postDataJSON()).toMatchObject({
      planHash: plan.quality.planHash,
      semanticSettingsHash: plan.semanticSettingsHash,
    });
  }, { previewEndpoint: "/api/sequence/plan" });
});

test("13: the UI, API and CLI agree on the same forced incompatible plan", async ({ page }) => {
  await review(page, "quality", async (response, fixture) => {
    if (!response) throw new Error("The Quality review did not return a preview.");
    expect(response.status()).toBe(201);
    const { plan, planHash } = await response.json();
    const reason = plan.incompatibilities[0].message;
    const blocker = page.getByTestId("blockers").locator('[data-blocker="TEMPLATE_INCOMPATIBLE"]');
    await expect(blocker).toHaveCount(1);
    await expect(blocker).toContainText("Template obrigatório sem componente compatível");
    await expect(blocker).toContainText(reason);
    await expect(page.getByTestId("run-plan")).toBeDisabled();

    const file = path.join(fixture.home, "reviewed-plan.json");
    fs.writeFileSync(file, JSON.stringify(plan));
    const cli = spawnSync(process.execPath, [MAIN, "run", "--cwd", fixture.dir, "--gates", "quality", "--plan", file, "--json", "--no-interactive", "--locale", "pt-BR"], {
      cwd: fixture.dir, env: fixture.env, encoding: "utf8", timeout: 60_000,
    });
    const api = await page.evaluate(async (hash) => {
      const { csrfHeader, csrfToken } = await (await fetch("/api/session")).json();
      const started = await fetch("/api/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json", [csrfHeader]: csrfToken },
        body: JSON.stringify({ planHash: hash }),
      });
      return { status: started.status, body: await started.json() };
    }, planHash);
    const refusal = { code: "PLAN_NOT_APPROVABLE", blockers: [expect.objectContaining({ code: "TEMPLATE_INCOMPATIBLE", message: reason })] };
    expect(api.status, JSON.stringify(api.body)).toBe(422);
    expect(api.body).toMatchObject(refusal);
    expect(cli.status, cli.stdout + cli.stderr).toBe(EXIT_USAGE);
    expect(JSON.parse(cli.stdout)).toMatchObject({ ...refusal, executed: false });
  }, {
    previewEndpoint: "/api/plans",
    prepare(fixture) {
      fixture.write(".jgates/templates/go.yml", "schemaVersion: 1\nid: go\nmatch:\n  languages: [go]\n");
      const root = fs.readFileSync(path.join(fixture.dir, "jgates.yml"), "utf8");
      fixture.write("jgates.yml", root.replace("\nextensions:", "\n  - id: go\n    source: .jgates/templates/go.yml\n    activation: always\nextensions:"));
    },
  });
});
