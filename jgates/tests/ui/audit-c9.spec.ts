import { expect, test, type Page, type Response } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createGateFixture, openApp, startGateServer, type GateFixture } from "./support";

const MODEL = "claude-haiku-5-5";
const DEFAULT_MODEL = "opus";
const CHOICES = "jgates.semantic.choices";

async function stubClaude(page: Page) {
  await page.route("**/api/providers/cli-status**", (route) => {
    const { searchParams } = new URL(route.request().url());
    const only = searchParams.get("only");
    const claude = {
      id: "claude-code", name: "Claude Code", command: "claude", installed: true,
      path: "C:/stub/claude.cmd", version: "2.1.321",
      login: { state: "logged-in", reason: "STATUS_COMMAND", method: "Claude", checkedWith: "claude auth status" },
      models: searchParams.get("models") === "0" ? null : {
        source: "suggested", list: ["sonnet", DEFAULT_MODEL, "haiku"], configured: DEFAULT_MODEL,
        suggestedDefault: DEFAULT_MODEL, truncated: false, configuredIn: "~/.stub", problem: null,
      },
      loginCommand: { command: "claude", args: ["auth", "login"], display: "claude auth login" },
      install: "npm install -g claude-stub",
    };
    return route.fulfill({ json: {
      schemaVersion: 1, status: "OK", checkedAt: new Date().toISOString(), timeoutMs: 8000,
      providers: !only || only === claude.id ? [claude] : [],
    } });
  });
}

async function withProject(
  page: Page,
  body: (fixture: GateFixture, base: string) => Promise<void>,
  prepare?: (fixture: GateFixture) => void,
) {
  const fixture = createGateFixture();
  try {
    fs.writeFileSync(path.join(fixture.home, "preferences.json"), JSON.stringify({ schemaVersion: 1, theme: "system", language: "en" }));
    prepare?.(fixture);
    await page.addInitScript(() => localStorage.setItem("jgates.language", "en"));
    await stubClaude(page);
    const server = await startGateServer(fixture);
    try {
      await body(fixture, await openApp(page, server));
    } finally {
      await server.stop();
    }
  } finally {
    fixture.cleanup();
  }
}

function updateYaml(fixture: GateFixture, edit: (yaml: string) => string) {
  const yaml = fs.readFileSync(path.join(fixture.dir, "jgates.yml"), "utf8");
  fixture.write("jgates.yml", edit(yaml));
}

function providerPreference(fixture: GateFixture): string | undefined {
  const file = path.join(fixture.store, "config.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).providers?.["claude-code"]?.model : undefined;
}

function seedPreference(fixture: GateFixture) {
  fs.writeFileSync(path.join(fixture.store, "config.json"), JSON.stringify({ providers: { "claude-code": { model: MODEL } } }));
}

const providerCard = (page: Page) => page.getByTestId("provider-claude-code");
const displayedModel = (page: Page) => page.getByTestId("model-claude-code");
const savePreferences = (page: Page) => providerCard(page).getByRole("button", { name: "Save the preferences of claude-code" });

async function configureModel(page: Page) {
  await providerCard(page).getByRole("button", { name: "Configure claude-code", exact: true }).click();
  const picker = page.getByTestId("pk-cli-model-claude-code");
  const select = picker.getByLabel("Default model", { exact: true });
  await expect(select.locator("option[value='__default__']")).toContainText(DEFAULT_MODEL);
  return { picker, select };
}

for (const [description, value] of [["blank", ""], ["whitespace-only", "   "]] as const) {
  test(`106: QA-17 refuses a ${description} Other model and preserves the exact preference after reload`, async ({ page }) => {
    await withProject(page, async (fixture, base) => {
      await page.goto(`${base}#/preferences/providers`);
      await expect(displayedModel(page)).toContainText(MODEL);
      const { picker, select } = await configureModel(page);
      await select.selectOption({ label: "Other…" });
      await picker.getByLabel("Model name").fill(value);
      await expect(savePreferences(page)).toBeDisabled();
      await expect(providerCard(page)).toContainText(/(?:enter|required|provide).*model|model.*(?:required|cannot be blank)/i);
      await page.reload();
      await expect(displayedModel(page)).toContainText(MODEL);
      expect(providerPreference(fixture)).toBe(MODEL);
    }, seedPreference);
  });
}

test("106: QA-17 persists a valid custom replacement across reload", async ({ page }) => {
  await withProject(page, async (fixture, base) => {
    const replacement = "claude-sonnet-exact-audit";
    await page.goto(`${base}#/preferences/providers`);
    const { picker, select } = await configureModel(page);
    await select.selectOption({ label: "Other…" });
    await picker.getByLabel("Model name").fill(replacement);
    await savePreferences(page).click();
    await expect(displayedModel(page)).toContainText(replacement);
    await page.reload();
    await expect(displayedModel(page)).toContainText(replacement);
    expect(providerPreference(fixture)).toBe(replacement);
  }, seedPreference);
});

test("106: QA-17 choosing the own-default option discloses the removed preference and resulting default before saving", async ({ page }) => {
  await withProject(page, async (fixture, base) => {
    await page.goto(`${base}#/preferences/providers`);
    const { select } = await configureModel(page);
    await select.selectOption("__default__");
    const form = providerCard(page).getByRole("form", { name: "Preferences of claude-code" });
    await expect(form.getByRole("paragraph").filter({ hasText: new RegExp(`${MODEL}.*${DEFAULT_MODEL}`, "i") })).toBeVisible();
    await savePreferences(page).click();
    await expect(displayedModel(page)).toContainText(DEFAULT_MODEL);
    expect(providerPreference(fixture)).toBeUndefined();
  }, seedPreference);
});

test("106: QA-17 Restore defaults still clears a saved preference", async ({ page }) => {
  await withProject(page, async (fixture, base) => {
    await page.goto(`${base}#/preferences/providers`);
    await providerCard(page).getByRole("button", { name: "Restore defaults of claude-code" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Restore the defaults" }).click();
    await expect(displayedModel(page)).toContainText(DEFAULT_MODEL);
    expect(providerPreference(fixture)).toBeUndefined();
  }, seedPreference);
});

async function toMethods(page: Page) {
  await page.getByRole("button", { name: "Continue: choose the methods" }).click();
}

async function preview(page: Page) {
  await page.getByTestId("semsetup-show-preview").click();
  await expect(page.getByTestId("semsetup-preview")).toBeVisible();
}

test("QA-45: a preview using seven calls preserves the saved cap of six for the next review", async ({ page }) => {
  await withProject(page, async (fixture, base) => {
    await page.evaluate((key) => localStorage.setItem(key, JSON.stringify({ maxCalls: "6" })), CHOICES);
    const savedCap = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "{}").maxCalls, CHOICES);
    await page.goto(`${base}#/semantic/setup`);
    await toMethods(page);
    await expect(page.getByText("This run only", { exact: true })).toBeVisible();
    const cap = page.getByRole("textbox", { name: /^Maximum model calls\b/ });
    await expect(cap).toHaveValue("6");
    await cap.fill("7");
    await preview(page);
    await expect(page.getByTestId("semsetup-calls")).toHaveAttribute("data-each", "7");
    expect(await savedCap()).toBe("6");
    await page.getByRole("link", { name: "History of the AI reviews" }).click();
    await page.getByTestId("semhist-new-run").click();
    await toMethods(page);
    await expect(cap).toHaveValue("6");
    expect(fixture.runFolders("semantic-runs")).toEqual([]);
  });
});

test("QA-52: the provider step explains project AI is off and offers reviewed keep-off and turn-on actions", async ({ page }) => {
  await withProject(page, async (_fixture, base) => {
    await page.goto(`${base}#/semantic/setup`);
    const provider = page.getByTestId("semprov-step");
    await expect(provider.getByRole("paragraph").filter({ hasText: /AI review.*(?:\boff\b|disabled)/i })).toBeVisible();
    await expect(provider.getByText(/jgates\.yml/i)).toBeVisible();
    await expect(page.getByRole("button", { name: "Save and keep AI review off" })).toBeEnabled();
    await expect(page.getByRole("button", { name: "Save and turn AI review on" })).toBeEnabled();
  }, (fixture) => updateYaml(fixture, (yaml) => yaml.replace("provider: mock\n    model: scripted-model", `provider: claude-code\n    model: ${MODEL}\n    enabled: false`)));
});

function responseFor(response: Response, pathname: string) {
  return response.request().method() === "POST" && new URL(response.url()).pathname === pathname;
}

test("QA-54: a stale ready preview refuses launch with the off reason and refreshes into a blocked plan", async ({ page }) => {
  await withProject(page, async (fixture, base) => {
    await page.goto(`${base}#/semantic/setup`);
    await toMethods(page);
    await page.getByRole("textbox", { name: /^Maximum model calls\b/ }).fill("0");
    await preview(page);
    const start = page.getByTestId("semsetup-start");
    await expect(start).toBeEnabled();
    updateYaml(fixture, (yaml) => yaml.replace("    provider: mock", "    enabled: false\n    provider: mock"));
    const refused = page.waitForResponse((response) => responseFor(response, "/api/semantic/runs"));
    await start.click();
    const refusal = await refused;
    expect(refusal.status()).toBe(422);
    const body = await refusal.json();
    expect(body).toMatchObject({ code: "SEMANTIC_NOT_READY" });
    const reason = /AI review is switched off in jgates\.yml/i;
    await expect(page.getByRole("alert").filter({ hasText: reason })).toBeVisible();
    const refresh = page.getByRole("button", { name: "Refresh the plan" });
    await expect(refresh).toBeEnabled();
    await refresh.click();
    await expect(page.getByTestId("semsetup-blockers")).toContainText(reason);
    await expect(start).toBeDisabled();
    expect(fixture.runFolders("semantic-runs")).toEqual([]);
  });
});

test("88: QA-09 combined review shows the snapshot provider and full model and can refresh after a change", async ({ page }) => {
  // This test exercises four real plans and two complete Quality-to-Semantic sequences.
  test.setTimeout(480_000);
  await withProject(page, async (fixture, base) => {
    const sequencePlanResponse = () => page.waitForResponse(
      (response) => responseFor(response, "/api/sequence/plan"),
      { timeout: 120_000 },
    );
    const openPlan = async () => {
      await page.goto(`${base}#/validations/choose`);
      await page.getByTestId("gate-choice").getByRole("radio", { name: /Quality.*(?:then|followed by).*Semantic/i }).check();
      const planned = sequencePlanResponse();
      await page.getByRole("button", { name: "Continue: see the plan" }).click();
      expect((await planned).ok()).toBe(true);
    };
    const summary = page.getByTestId("sequence-semantic");
    const provider = summary.getByText(/^mock$/i);
    const modelText = (model: string) => summary.getByText(model, { exact: true });
    const change = page.getByRole("link", { name: "Change provider and model" });
    const launchAndVerify = async (model: string) => {
      await expect(provider).toBeVisible();
      await expect(modelText(model)).toBeVisible();
      const shownProvider = (await provider.innerText()).trim().toLowerCase();
      const shownModel = (await modelText(model).innerText()).trim();
      await page.getByRole("button", { name: "Run", exact: true }).first().click();
      await page.waitForURL(/#\/sequence\/seq_/);
      const overview = page.getByTestId("sequence-overview");
      await expect(overview).toHaveAttribute("data-status", "completed", { timeout: 90_000 });
      await expect(page.getByTestId("sequence-transition")).toHaveAttribute("data-code", "QUALITY_APPROVED");
      const review = page.getByTestId("sequence-semantic");
      await expect(review).toHaveAttribute("data-run", /^sem_/);
      const runId = await review.getAttribute("data-run");
      const workspaces = path.join(fixture.home, "workspaces");
      const record = fs.readdirSync(workspaces)
        .map((id) => path.join(workspaces, id, "semantic-runs", runId ?? "", "result.json"))
        .find((file) => fs.existsSync(file));
      expect(record).toBeDefined();
      const result = JSON.parse(fs.readFileSync(record!, "utf8"));
      expect(result.semanticRun.outcome).toMatchObject({ provider: shownProvider, model: shownModel });
      return runId;
    };

    await openPlan();
    await expect(modelText("scripted-model")).toBeVisible();
    await expect(change).toHaveAttribute("href", "#/semantic/setup?step=provider");
    const first = await launchAndVerify("scripted-model");

    await openPlan();
    await expect(modelText("scripted-model")).toBeVisible();
    updateYaml(fixture, (yaml) => yaml.replace("model: scripted-model", "model: audit-exact-model-v2"));
    const replanned = sequencePlanResponse();
    await page.getByRole("button", { name: "Refresh the plan" }).click();
    const refreshed = await replanned;
    expect(refreshed.ok()).toBe(true);
    expect((await refreshed.json()).plan.semantic.settings.model).toBe("audit-exact-model-v2");
    await expect(modelText("audit-exact-model-v2")).toBeVisible();
    await expect(modelText("scripted-model")).toHaveCount(0);
    expect(await launchAndVerify("audit-exact-model-v2")).not.toBe(first);

    await openPlan();
    await change.click();
    await expect(page).toHaveURL(/#\/semantic\/setup\?step=provider$/);
    await expect(page.getByTestId("semprov-step")).toBeVisible();
  });
});
