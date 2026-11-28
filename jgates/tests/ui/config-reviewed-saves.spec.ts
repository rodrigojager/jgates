import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createFixture, openApp, startServer, type Fixture, type UiServer } from "./support";

const root = "jgates.yml";
const tools = ".jgates/tools.yml";
const architecture = ".jgates/architecture.yml";

async function withConfig(page: Page, screen: string, run: (fixture: Fixture, url: string) => Promise<void>, prepare?: (fixture: Fixture) => void): Promise<void> {
  const fixture = createFixture();
  let server: UiServer | null = null;
  try {
    prepare?.(fixture);
    server = await startServer(fixture);
    const url = await openApp(page, server);
    await page.goto(url + "#/config/" + screen);
    await run(fixture, url);
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

async function appendComment(page: Page, comment: string): Promise<void> {
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("\n# " + comment + "\n");
}

const selectYamlFile = (page: Page, file: string) => page.getByTestId("yaml-files").locator("button[data-file='" + file + "']").first();

test("G-018 a recovered YAML draft requires a fresh disk comparison before save", async ({ page }) => {
  await withConfig(page, "yaml?file=jgates.yml", async (fixture, url) => {
    const file = path.join(fixture.dir, root);
    await expect(page.getByTestId("check-ok")).toBeVisible();
    const draft = page.waitForResponse((response) => response.url().endsWith("/api/config/yaml/draft") && response.request().method() === "PUT" && response.ok());
    await appendComment(page, "Unsaved local text");
    await draft;
    fs.appendFileSync(file, "\n# First external change\n");
    await page.goto(url + "#/config");
    await page.goto(url + "#/config/yaml?file=jgates.yml");

    const save = page.getByRole("button", { name: "Salvar", exact: true });
    await expect(page.getByTestId("draft-note")).toContainText("O arquivo mudou no disco");
    await expect(page.getByTestId("check-ok")).toBeVisible();
    await expect(save).toBeDisabled();
    await page.getByRole("button", { name: "Comparar com o disco" }).click();
    await expect(page.getByTestId("yaml-review")).toContainText("First external change");
    await expect(page.getByTestId("yaml-review")).toContainText("Unsaved local text");
    await expect(save).toBeEnabled();

    await appendComment(page, "Edit after review");
    await expect(save).toBeDisabled();
    await page.getByRole("button", { name: "Comparar com o disco" }).click();
    await expect(page.getByTestId("yaml-review")).toContainText("Edit after review");
    fs.appendFileSync(file, "# Second external change\n");
    const rejected = page.waitForResponse((response) => response.url().endsWith("/api/config/yaml/file") && response.request().method() === "PUT");
    await save.click();
    expect((await rejected).status()).toBe(409);
    await expect(save).toBeDisabled();
    expect(fs.readFileSync(file, "utf8")).toContain("Second external change");
    expect(fs.readFileSync(file, "utf8")).not.toContain("Unsaved local text");
  });
});

test("G-019 rapid YAML file and route changes preserve the buffered draft; a failed switch keeps the editor open", async ({ page }) => {
  await withConfig(page, "yaml?file=jgates.yml", async () => {
    const pane = page.getByTestId("yaml-pane");
    await expect(page.getByTestId("check-ok")).toBeVisible();
    let release = () => {};
    const hold = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/config/yaml/draft", async (route) => {
      await hold;
      await route.fulfill({ status: 500, json: { code: "DRAFT_WRITE", message: "Draft could not be stored" } });
    }, { times: 1 });
    try {
      const requested = page.waitForRequest((request) => request.url().endsWith("/api/config/yaml/draft") && request.method() === "PUT");
      await appendComment(page, "Buffered before switch");
      await selectYamlFile(page, tools).click();
      await requested;
      await expect(pane).toHaveAttribute("data-file", root);
    } finally {
      release();
    }
    await expect(pane.getByRole("alert")).toContainText("Draft could not be stored");
    await expect(pane).toHaveAttribute("data-file", root);
    await selectYamlFile(page, tools).click();
    await expect(pane).toHaveAttribute("data-file", tools);
    await selectYamlFile(page, root).click();
    await expect(page.getByTestId("draft-note")).toBeVisible();
    await page.locator(".cm-content").press("Control+End");
    await expect(page.locator(".cm-content")).toContainText("Buffered before switch");

    await appendComment(page, "Buffered before leaving");
    const persisted = page.waitForResponse((response) => response.url().endsWith("/api/config/yaml/draft") && response.request().method() === "PUT" && response.ok());
    await page.evaluate(() => { window.location.hash = "#/config"; });
    await persisted;
    await expect(pane).toHaveCount(0);
    await page.evaluate(() => { window.location.hash = "#/config/yaml?file=jgates.yml"; });
    await expect(page.getByTestId("draft-note")).toBeVisible();
    await page.locator(".cm-content").press("Control+End");
    await expect(page.locator(".cm-content")).toContainText("Buffered before leaving");
  });
});

test("C-041 creation errors are visible while another YAML file is open", async ({ page }) => {
  await withConfig(page, "yaml?file=jgates.yml", async (fixture) => {
    const file = ".jgates/policy.yml";
    const create = page.getByTestId("create-file").and(page.locator("button[data-file='" + file + "']"));
    await expect(create).toBeVisible();
    fs.writeFileSync(path.join(fixture.dir, file), "schemaVersion: 1\n");
    const rejected = page.waitForResponse((response) => response.url().endsWith("/api/config/yaml/create"));
    await create.click();
    expect((await rejected).status()).toBe(409);
    await expect(page.locator("main").getByRole("alert")).toContainText(file);
    await expect(page.getByTestId("yaml-pane")).toHaveAttribute("data-file", root);
  }, (fixture) => fs.rmSync(path.join(fixture.dir, ".jgates", "policy.yml"), { force: true }));
});

test("G-057 entering an invalid or empty custom execution limit expires the valid draft", async ({ page }) => {
  await withConfig(page, "execution", async () => {
    const review = page.getByRole("button", { name: /Revisar e salvar/ });
    await page.locator("#cfe-concurrency").selectOption("__other__");
    const input = page.locator('[data-field="concurrency"] input[type="number"]');
    await input.fill("3");
    await expect(review).toBeEnabled();
    await input.fill("0");
    await expect(review).toBeDisabled();
    await input.fill("");
    await expect(review).toBeDisabled();
    await input.fill("7");
    await review.click();
    await expect(page.getByTestId("cfe-review")).toContainText("concurrency: 7");
  });
});

test("G-056 execution can switch from automatic concurrency to one and back", async ({ page }) => {
  await withConfig(page, "execution", async (fixture) => {
    const file = path.join(fixture.dir, root);
    const field = page.locator("#cfe-concurrency");
    const review = page.getByRole("button", { name: /Revisar e salvar/ });
    const save = page.getByRole("dialog").getByRole("button", { name: "Salvar", exact: true });
    await expect(field.locator("option:checked")).toHaveText("Automática");
    await field.selectOption("1");
    await review.click();
    await expect(page.getByTestId("cfe-review")).toContainText("concurrency: 1");
    await save.click();
    await expect(page.getByTestId("cfe-review")).toHaveCount(0);
    expect(fs.readFileSync(file, "utf8")).toMatch(/^\s+concurrency: 1$/m);
    await page.getByRole("button", { name: /^Voltar ao herdado:/ }).click();
    await review.click();
    await save.click();
    await expect(field.locator("option:checked")).toHaveText("Automática");
    await expect(page.getByTestId("cfe-review")).toHaveCount(0);
    expect(fs.readFileSync(file, "utf8")).not.toMatch(/^\s+concurrency:/m);
  });
});

const architectureText = [
  "schemaVersion: 1",
  "architecture:",
  "  layers:",
  "    - id: domain",
  "      paths: [demo/domain/**]",
  "    - id: application",
  "      paths: [demo/app/**]",
  "    - id: infrastructure",
  "      paths: [demo/infra/**]",
  "  rules:",
  "    - id: domain-first",
  "      kind: forbidden-dependency",
  "      from: domain",
  "      to: [infrastructure]",
  "      enabled: true",
  "    - id: infrastructure-boundary",
  "      kind: forbidden-dependency",
  "      from: infrastructure",
  "      to: [domain, application]",
  "      enabled: true",
  "",
].join("\n");

const addArchitecture = (fixture: Fixture) => fs.writeFileSync(path.join(fixture.dir, architecture), architectureText);

test("G-067 changing a rule during architecture preview expires the in-flight result", async ({ page }) => {
  await withConfig(page, "architecture", async (fixture) => {
    let release = () => {};
    const hold = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/config/architecture/preview", async (route) => {
      await hold;
      await route.continue();
    }, { times: 1 });
    try {
      await page.getByTestId("edit-guided").click();
      const next = page.getByTestId("arch-next");
      await next.click();
      await page.getByRole("button", { name: "Adicionar regra" }).click();
      const requested = page.waitForRequest((request) => request.url().endsWith("/api/config/architecture/preview"));
      await next.click();
      expect((await requested).postDataJSON().removeRules).toEqual([]);
      await page.locator('[data-edit-rule="domain-first"] input[type="checkbox"]').first().uncheck();
    } finally {
      release();
    }
    await expect(page.getByTestId("architecture-review")).toContainText("O formulário mudou");
    await expect(page.getByTestId("arch-save")).toBeDisabled();
    expect(fs.readFileSync(path.join(fixture.dir, architecture), "utf8")).toBe(architectureText);
  }, addArchitecture);
});

test("G-068 the architecture map labels both directions and non-neighbour restrictions", async ({ page }) => {
  await withConfig(page, "architecture", async () => {
    const map = page.getByTestId("arch-map");
    await expect(map.locator('[data-from="domain"][data-to="infrastructure"]')).toContainText(/domain.*infrastructure/i);
    await expect(map.locator('[data-from="infrastructure"][data-to="domain"]')).toContainText(/infrastructure.*domain/i);
    await expect(map.locator('[data-from="infrastructure"][data-to="application"]')).toContainText(/infrastructure.*application/i);
  }, addArchitecture);
});

const templateFile = ".jgates/templates/project-check.yml";

function addTemplate(fixture: Fixture): void {
  fs.writeFileSync(path.join(fixture.dir, root), [
    "schemaVersion: 1",
    "templates:",
    "  - id: project-check",
    "    source: .jgates/templates/project-check.yml",
    "    activation: always",
    "",
  ].join("\n"));
  const absolute = path.join(fixture.dir, templateFile);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, [
    "schemaVersion: 1",
    "id: project-check",
    "label: Original check",
    "config:",
    "  tools:",
    "    project-check-check:",
    "      adapter: generic-command",
    "      capabilities: [unit]",
    "      command: node",
    "",
  ].join("\n"));
}

test("G-022 editing a template while preview is in flight invalidates Save", async ({ page }) => {
  await withConfig(page, "templates", async () => {
    let release = () => {};
    const hold = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/config/template-preview", async (route) => {
      await hold;
      await route.continue();
    }, { times: 1 });
    try {
      await page.getByRole("button", { name: "Editar o template Original check" }).click();
      const label = page.locator("#cft-w-label");
      await expect(label).toHaveValue("Original check");
      await label.fill("First name");
      const requested = page.waitForRequest((request) => request.url().endsWith("/api/config/template-preview"));
      await page.getByTestId("template-wizard").getByRole("button", { name: "Revisão", exact: true }).click();
      expect((await requested).postDataJSON().label).toBe("First name");
      await label.fill("Second name");
    } finally {
      release();
    }
    await expect(page.getByTestId("template-review")).toContainText("O formulário mudou");
    await expect(page.getByTestId("tpl-save")).toBeDisabled();
  }, addTemplate);
});
