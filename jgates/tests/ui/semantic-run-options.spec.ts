import { expect, test, type Page, type Route } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MAIN, createGateFixture, openApp, reloadPage, startGateServer, type GateFixture, type UiServer } from "./support";

// A run option is one labeled choice of the setup, remembered as an override, read back in the preview, and sent only
// when chosen: "inherit" sends nothing. The project's default of a saved option is a field of the semantic gate card and
// a line of its summary, and an option the policy fixes shows the value and the reason. This build ships no product
// option (the registry is filled by later slices), and the server runs in its own process, so the option is put into
// the server's answers here; the requests the screen sends are checked as they leave.

const OPTION = "check-depth";
const VALUES = ["light", "full", "exhaustive"];

/** The option as GET /api/semantic/options gives it: its spec and what a request that sends nothing inherits. */
function optionView(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: OPTION, flag: `--${OPTION}`, values: VALUES, defaults: { quick: "light", standard: "full", deep: "exhaustive" }, saved: true, requires: null, value: "full", origin: "project", locked: null, allowed: VALUES, ...patch };
}

async function withGates(page: Page, body: (ctx: { fixture: GateFixture; server: UiServer; base: string }) => Promise<void>) {
  const fixture = createGateFixture();
  let server: UiServer | null = null;
  try {
    server = await startGateServer(fixture);
    const base = await openApp(page, server);
    await body({ fixture, server, base });
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

/** Serves the option in the options, and answers the preview with the option in effect as the server would resolve it. */
async function serveOption(page: Page, view: Record<string, unknown>, previews: Array<Record<string, unknown>>, started: Array<Record<string, unknown>>): Promise<void> {
  await page.route("**/api/semantic/options*", async (route: Route) => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, runOptions: [view] } });
  });
  await page.route("**/api/semantic/scope/preview", async (route: Route) => {
    const asked = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
    previews.push(asked);
    // The server of this build does not know the option: it is asked without it, and the answer gets it back.
    const { options, ...rest } = asked as { options?: Record<string, string> };
    const response = await route.fetch({ postData: JSON.stringify(rest) });
    const json = await response.json();
    const chosen = options?.[OPTION];
    const effective = chosen ? { id: OPTION, value: chosen, origin: "request", locked: null } : { id: OPTION, value: view.value, origin: view.origin, locked: view.locked };
    await route.fulfill({ response, json: { ...json, effectiveOptions: [effective] } });
  });
  await page.route("**/api/semantic/runs", async (route: Route) => {
    if (route.request().method() !== "POST") return route.continue();
    started.push(JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>);
    return route.fulfill({ status: 202, json: { schemaVersion: 1, status: "OK", gate: "semantic", run: { runId: "sem_20261216T101500Z_ab12cd34", lifecycle: "running" }, selection: null, methods: [] } });
  });
  await page.route("**/api/semantic/active", (route) => route.fulfill({ json: { schemaVersion: 1, status: "OK", gate: "semantic", active: null } }));
}

/** Opens the choices step afresh (through another screen, so the setup reads what it remembered again). */
async function openChoices(page: Page, base: string): Promise<void> {
  await page.goto(`${base}#/tools`);
  await page.goto(`${base}#/semantic/setup?step=choices`);
  await expect(page.getByTestId(`semcfg-option-${OPTION}`)).toBeVisible({ timeout: 60_000 });
}

async function showPreview(page: Page): Promise<void> {
  await page.getByTestId("semsetup-show-preview").click();
  await expect(page.getByTestId("semsetup-preview")).toBeVisible({ timeout: 60_000 });
}

test("an option chosen in the setup is remembered after a reload and read in the preview; inherit sends nothing", async ({ page }) => {
  await withGates(page, async ({ base }) => {
    const previews: Array<Record<string, unknown>> = [];
    const started: Array<Record<string, unknown>> = [];
    await serveOption(page, optionView(), previews, started);
    await openChoices(page, base);
    const select = page.getByTestId(`semcfg-option-${OPTION}`);
    // The first value is "inherit", naming what applies and where it comes from.
    await expect(select).toHaveValue("");
    await expect(select.locator("option").first()).toHaveText("Herdar: full (padrão do projeto)");
    await expect(page.getByTestId("semcfg-run-options")).toContainText("Opções da revisão");
    await select.selectOption("exhaustive");

    await page.reload();
    await openChoices(page, base);
    await expect(page.getByTestId(`semcfg-option-${OPTION}`)).toHaveValue("exhaustive");
    await showPreview(page);
    expect(previews.at(-1)?.options).toEqual({ [OPTION]: "exhaustive" });
    const shown = page.getByTestId(`semsetup-option-${OPTION}`);
    await expect(shown).toHaveAttribute("data-value", "exhaustive");
    await expect(shown).toHaveAttribute("data-origin", "request");
    await expect(shown).toContainText("escolhido para esta revisão");

    // Back to inherit: nothing is sent, and the preview names the project's default.
    await openChoices(page, base);
    await page.getByTestId(`semcfg-option-${OPTION}`).selectOption("");
    await showPreview(page);
    expect(previews.at(-1)).not.toHaveProperty("options");
    await expect(page.getByTestId(`semsetup-option-${OPTION}`)).toHaveAttribute("data-origin", "project");
    await expect(page.getByTestId(`semsetup-option-${OPTION}`)).toContainText("padrão do projeto");
    await page.getByTestId("semsetup-start").click();
    await expect.poll(() => started.length).toBe(1);
    expect(started[0]).not.toHaveProperty("options");

    await page.reload();
    await openChoices(page, base);
    await expect(page.getByTestId(`semcfg-option-${OPTION}`)).toHaveValue("");
  });
});

test("an option the policy fixes shows the value and the reason", async ({ page }) => {
  await withGates(page, async ({ base }) => {
    const reason = "A política deste projeto exige full.";
    await serveOption(page, optionView({ origin: "policy", locked: reason, allowed: ["full"] }), [], []);
    await openChoices(page, base);
    const locked = page.getByTestId(`semcfg-option-${OPTION}-locked`);
    await expect(locked).toContainText("Fixada pela política");
    await expect(locked).toContainText(reason);
    await expect(page.getByTestId(`semcfg-option-${OPTION}`).locator("option").first()).toHaveText("Herdar: full (política)");
  });
});

test("the project's default of a saved option is a field of the semantic gate card and a line of its summary", async ({ page }) => {
  await withGates(page, async ({ base }) => {
    await page.route("**/api/semantic", async (route: Route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const json = await response.json();
      const field = { id: `defaults.${OPTION}`, path: ["defaults", OPTION], documentPath: `extensions.semantic-gate.defaults.${OPTION}`, widget: "select", schema: { type: "string", enum: VALUES }, state: "set", value: "light", problems: [] };
      await route.fulfill({ response, json: { ...json, form: { ...json.form, fields: [...json.form.fields, field] } } });
    });
    await page.goto(`${base}#/tools`);
    await expect(page.getByRole("heading", { name: "Ferramentas", level: 1 })).toBeVisible({ timeout: 60_000 });
    const card = page.getByTestId("semantic-card");
    const summary = card.getByTestId(`semantic-option-${OPTION}`);
    await expect(summary).toHaveAttribute("data-value", "light");
    await expect(summary).toContainText("padrão do projeto");
    const edit = card.getByTestId("semantic-edit");
    if (await edit.isVisible()) {
      await edit.click();
      await expect(card.getByTestId("semantic-form")).toContainText("Padrões das opções da revisão");
    }
  });
});

// The history: each review lists the options it ran with, one line each with its origin, read from its own result (the
// server never resolves them again), worded as the result of the same review words them.
const STORED = "sem_20261216T090000Z_cd34ef56";
const UNRECORDED = "sem_20261216T080000Z_ab12cd34";

async function workspaceIdOf(fixture: GateFixture): Promise<string> {
  const mod = await import(pathToFileURL(path.join(path.dirname(MAIN), "..", "core", "ids", "index.js")).href);
  return mod.workspaceId(fixture.dir);
}

/** A finished general review stored the way the Semantic service writes it; `options` is what its result records. */
function writeStoredReview(fixture: GateFixture, workspace: string, runId: string, startedAt: string, options: Array<Record<string, unknown>> | null): void {
  const dir = path.join(fixture.home, "workspaces", workspace, "semantic-runs", runId);
  fs.mkdirSync(dir, { recursive: true });
  const result = {
    schemaVersion: 1,
    gate: "semantic",
    decision: "passed",
    complete: true,
    partial: false,
    exitCode: 0,
    startedAt,
    finishedAt: startedAt,
    summary: "Stored general review.",
    stages: [],
    semanticRun: {
      methods: ["general-review"],
      ...(options ? { effectiveOptions: options } : {}),
      outcome: { state: "complete", provider: "mock", model: "scripted-model", calls: 2, conclusion: { findings: [] }, investigation: { module: { id: "general-review" }, candidates: [], stages: [], coverage: null } },
    },
  };
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
}

test("the history lists the options each review ran with, as its result shows them, in both languages", async ({ page }) => {
  const WORDS = {
    "pt-BR": { column: "Opções da revisão", labels: ["Validação de testes", "Forma de avaliar"], validation: "Gerar e comparar (escolhido para esta revisão)", assessment: "Comum (padrão)" },
    en: { column: "Review options", labels: ["Test validation", "Way of assessing"], validation: "Generate and compare (chosen for this review)", assessment: "Ordinary (default)" },
  } as const;
  const recorded = [
    { id: "validation", value: "compare", origin: "request", locked: null, allowed: ["off", "generate", "validate", "compare"] },
    { id: "assessment", value: "ordinary", origin: "default", locked: null, allowed: ["ordinary", "contributor"] },
  ];
  for (const language of ["pt-BR", "en"] as const) {
    const words = WORDS[language];
    const fixture = createGateFixture();
    fs.writeFileSync(path.join(fixture.home, "preferences.json"), `${JSON.stringify({ language }, null, 2)}\n`, { mode: 0o600 });
    const workspace = await workspaceIdOf(fixture);
    writeStoredReview(fixture, workspace, STORED, "2026-12-16T09:00:00.000Z", recorded);
    writeStoredReview(fixture, workspace, UNRECORDED, "2026-12-16T08:00:00.000Z", null);
    let server: UiServer | null = null;
    try {
      server = await startGateServer(fixture);
      const base = await openApp(page, server);
      await page.goto(`${base}#/semantic`);
      // The first visit in a language other than the cached one reloads the app once: settle that reload first.
      await reloadPage(page);
      await expect(page.getByRole("columnheader", { name: words.column, exact: true })).toBeVisible({ timeout: 60_000 });
      const row = page.locator(`tr[data-run="${STORED}"]`);
      await expect(row.getByTestId("semhist-options").locator("dt")).toHaveText([...words.labels]);
      const validation = row.getByTestId("semhist-option-validation");
      await expect(validation).toHaveAttribute("data-value", "compare");
      await expect(validation).toHaveAttribute("data-origin", "request");
      await expect(validation).toHaveText(words.validation);
      const assessment = row.getByTestId("semhist-option-assessment");
      await expect(assessment).toHaveAttribute("data-origin", "default");
      await expect(assessment).toHaveText(words.assessment);
      // A review whose result records no option says so, and invents none.
      await expect(page.locator(`tr[data-run="${UNRECORDED}"]`).getByTestId("semhist-options")).toHaveText("-");
      // Each value keeps room to be read (never one letter per line), and the page does not scroll sideways.
      const size = page.viewportSize()!;
      for (const width of [1366, 1100, 700, 375]) {
        await page.setViewportSize({ width, height: 900 });
        await expect.poll(async () => (await validation.boundingBox())!.width, { message: `the option value at ${width} px` }).toBeGreaterThan(140);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `no sideways scroll at ${width} px`).toBeLessThanOrEqual(0);
      }
      await page.setViewportSize(size);

      // The result of the same review names the same options with the same words.
      await page.goto(`${base}#/semantic/results/${STORED}`);
      await expect(page.getByTestId("semres-option-validation")).toHaveText(words.validation, { timeout: 60_000 });
      await expect(page.getByTestId("semres-option-assessment")).toHaveText(words.assessment);
    } finally {
      await server?.stop();
      fixture.cleanup();
    }
  }
});
