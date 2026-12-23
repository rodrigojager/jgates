import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { MAIN, createFixture, startServer, type Fixture, type UiServer } from "./support";

// Configuração > Templates, Arquitetura, Execução e YAML. Every control writes into the real file by patch, the
// next plan shows the change, a wrong key is reported with file and field and the draft stays, and the governed mode
// locks the fields with the reason.

const ARCHITECTURE = `# Regras de arquitetura do projeto (comentário que o patch precisa preservar).
schemaVersion: 1
architecture:
  layers:
    - id: domain
      paths: ["demo/domain/**"]
    - id: infrastructure
      paths: ["demo/infra/**"]
  rules:
    - id: domain-independent
      kind: forbidden-dependency
      from: domain
      to: [infrastructure]
      enabled: true
      severity: high
      blocking: true
      owner: generated
`;

const read = (file: string) => fs.readFileSync(file, "utf8");

async function withServer(run: (ctx: { fixture: Fixture; server: UiServer }) => Promise<void>, prepare?: (fixture: Fixture) => void): Promise<void> {
  const fixture = createFixture();
  let server: UiServer | null = null;
  try {
    prepare?.(fixture);
    server = await startServer(fixture);
    await run({ fixture, server });
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

/** The card of each configuration screen in the index of Regras e configuração. */
const INDEX_CARD: Record<string, string> = { Templates: "templates", Arquitetura: "architecture", "Execução": "execution", YAML: "yaml" };

/** From any screen, the way a person goes: Regras e configuração in the menu, then the screen's card in its index. */
async function openFromIndex(page: Page, tab: string): Promise<void> {
  await page.getByRole("navigation", { name: "Navegação principal" }).getByRole("link", { name: "Regras e configuração", exact: true }).click();
  await page.getByTestId(`config-hub-${INDEX_CARD[tab]}`).click();
}

/** Entry of the application is the Visão geral: the tab is reached through the configuration index, like a person would. */
async function openTab(page: Page, server: UiServer, tab: string, heading: string): Promise<void> {
  await page.goto(server.bootstrapUrl);
  await openFromIndex(page, tab);
  await expect(page.getByRole("heading", { name: heading, exact: true, level: 1 })).toBeVisible();
}

/** Drives the "Criar template" stepper: what it checks, where it applies, the command as an argument list, the review. */
async function createTemplate(page: Page, t: { id: string; language: string; command: string[]; evidence?: string }): Promise<void> {
  await page.getByRole("button", { name: "Criar template" }).click();
  const wizard = page.getByTestId("template-wizard");
  await wizard.getByLabel("Identificador do template").fill(t.id);
  await page.locator("#cft-w-capability").selectOption("unit");
  await page.getByTestId("tpl-next").click();
  await page.locator("#cft-w-language").selectOption(t.language);
  await page.getByTestId("pick-language").getByRole("button", { name: "Adicionar" }).click();
  await page.getByTestId("tpl-next").click();
  await wizard.getByLabel("Executável").fill(t.command[0] as string);
  for (const [i, arg] of t.command.slice(1).entries()) {
    await wizard.getByRole("button", { name: "Adicionar argumento" }).click();
    await wizard.getByLabel(`Argumento ${i + 1}`, { exact: true }).fill(arg);
  }
  await expect(page.getByTestId("command-vector")).toContainText(JSON.stringify(t.command));
  if (t.evidence) await wizard.getByLabel("Contrato de evidência").selectOption(t.evidence);
  await page.getByTestId("tpl-next").click();
  await page.getByTestId("tpl-save").click();
}

function plan(fixture: Fixture): Record<string, any> {
  const r = spawnSync(process.execPath, [MAIN, "plan", "--cwd", fixture.dir, "--json"], { env: fixture.env, encoding: "utf8", timeout: 120_000 });
  expect(r.stderr === "" || r.status !== null, r.stderr).toBeTruthy();
  return JSON.parse(r.stdout).plan;
}

test("creating a template writes it into .jgates/templates/ from the model and the list shows the badge", async ({ page }) => {
  await withServer(async ({ fixture, server }) => {
    await openTab(page, server, "Templates", "Templates");
    await expect(page.locator('[data-template="base"]')).toHaveAttribute("data-badge", "required");

    // A stack the project does not have: no component matches.
    await createTemplate(page, { id: "go-service", language: "go", command: ["go", "test", "./..."], evidence: "go-test" });

    const none = page.locator('[data-template="go-service"]');
    await expect(none).toBeVisible();
    await expect(none.getByTestId("tpl-badge")).toHaveText("Sem correspondência");

    const file = path.join(fixture.dir, ".jgates", "templates", "go-service.yml");
    const text = read(file);
    expect(text).toContain("extends:");
    expect(text).toContain("builtin:base");
    expect(text).toContain("adapter: generic-command");
    expect(text).toMatch(/args:\n\s+- test\n\s+- \.\/\.\.\./);
    expect(text).toContain("runner: go-test");
    expect(read(path.join(fixture.dir, "jgates.yml"))).toContain("source: .jgates/templates/go-service.yml");

    // A stack the project has: its component matches, and the count shows.
    await createTemplate(page, { id: "py-extra", language: "python", command: ["python", "-m", "compileall", "demo"] });
    await expect(page.locator('[data-template="py-extra"]').getByTestId("tpl-badge")).toHaveText(/^1 componente$/);

    // The files are valid configuration and the project still resolves.
    const resolved = spawnSync(process.execPath, [MAIN, "config", "validate", "--cwd", fixture.dir, "--json"], { env: fixture.env, encoding: "utf8" });
    expect(resolved.status, resolved.stdout + resolved.stderr).toBe(0);

    // The detail shows the application and the inheritance, field by field.
    await page.getByRole("button", { name: "Ver os detalhes do template py-extra" }).click();
    await expect(page.getByTestId("application")).toHaveText("Quando a stack for detectada");
    await expect(page.getByTestId("extends")).toHaveText("builtin:base");
    await expect(page.getByText("Herança, campo a campo")).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  });
});

test("turning off domain-independent writes enabled false by patch and the next plan shows it with the origin", async ({ page }) => {
  await withServer(
    async ({ fixture, server }) => {
      const file = path.join(fixture.dir, ".jgates", "architecture.yml");
      await openTab(page, server, "Arquitetura", "Arquitetura");
      const rule = page.locator('[data-rule="domain-independent"]');
      await expect(rule.getByText("Bloqueia")).toBeVisible();
      await expect(rule.getByText("Dono: gerada")).toBeVisible();
      await expect(page.getByTestId("arch-map")).toContainText("domain");
      expect(plan(fixture).architecture.rules[0].enabled).toBe(true);

      const before = read(file);
      await page.getByTestId("toggle-domain-independent").click();
      await expect(rule).toHaveAttribute("data-enabled", "false");
      await expect(rule.getByText("Desativada", { exact: true })).toBeVisible();

      const after = read(file);
      // A patch: only the value changed, the comment and the other lines are the ones that were there.
      expect(after).toBe(before.replace("enabled: true", "enabled: false"));

      const next = plan(fixture);
      expect(next.architecture.rules).toEqual([expect.objectContaining({ id: "domain-independent", enabled: false, origin: { file: ".jgates/architecture.yml", path: "architecture.rules[0].enabled" } })]);
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    },
    (fixture) => fs.writeFileSync(path.join(fixture.dir, ".jgates", "architecture.yml"), ARCHITECTURE),
  );
});

test("the Execução tab changes execution.network in jgates.yml and the next plan shows the network", async ({ page }) => {
  await withServer(async ({ fixture, server }) => {
    expect(plan(fixture).network.policy).toBe("explicit");
    await openTab(page, server, "Execução", "Execução");
    const root = path.join(fixture.dir, "jgates.yml");
    const before = read(root);

    await page.getByRole("radio", { name: "Negada" }).check();
    await page.getByRole("button", { name: /^Revisar e salvar/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Salvar", exact: true }).click();
    await expect(page.getByText("1 alteração salva em jgates.yml.")).toBeVisible();
    await expect(page.locator('[data-field="network"]').getByTestId("origin-save")).toContainText("jgates.yml");

    const after = read(root);
    expect(after).toMatch(/^execution:\n {2}network: deny$/m);
    expect(after).toContain(before.trimEnd());
    expect(plan(fixture).network.policy).toBe("deny");

    // Back to the inherited value removes the key (a draft like any other, saved with the diff).
    await page.getByRole("button", { name: "Voltar ao herdado: Rede" }).click();
    await page.getByRole("button", { name: /^Revisar e salvar/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Salvar", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("radio", { name: "Explícita" })).toBeChecked();
    expect(plan(fixture).network.policy).toBe("explicit");
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  });
});

test("an unknown key in the YAML tab shows the file and the field on 'Checar estrutura' and the draft is kept", async ({ page }) => {
  await withServer(async ({ fixture, server }) => {
    await openTab(page, server, "YAML", "Arquivos YAML");
    const root = path.join(fixture.dir, "jgates.yml");
    const original = read(root);
    await page.locator('[data-file="jgates.yml"]').first().click();
    await expect(page.getByTestId("yaml-pane")).toHaveAttribute("data-file", "jgates.yml");

    await page.locator(".cm-content").click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("\nnetwork_typo: true\n");
    await expect(page.getByTestId("yaml-state")).toHaveText("Alterações não salvas");

    await page.getByRole("button", { name: "Checar estrutura" }).click();
    const errors = page.getByTestId("check-errors");
    await expect(errors).toBeVisible();
    await expect(errors.getByTestId("diag-file").first()).toHaveText("jgates.yml");
    await expect(errors.getByTestId("diag-path").first()).toContainText("network_typo");
    expect(read(root)).toBe(original);

    // Saving the wrong text is not offered (only "Salvar mesmo assim") and nothing is written.
    await expect(page.getByRole("button", { name: "Salvar", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Salvar mesmo assim" })).toBeVisible();
    expect(read(root)).toBe(original);

    // The draft survives leaving the screen: it is kept outside the project.
    await expect.poll(() => fs.readdirSync(path.join(fixture.home, "workspaces")).flatMap((w) => fs.readdirSync(path.join(fixture.home, "workspaces", w, "drafts")).filter((n) => n.startsWith("config-"))).length).toBe(1);
    await page.reload();
    await openFromIndex(page, "YAML");
    await expect(page.getByTestId("draft-note")).toBeVisible();
    // The editor renders only the visible lines of a long file: go to its end, where the draft line was typed.
    await page.locator(".cm-content").click();
    await page.keyboard.press("Control+End");
    await expect(page.locator(".cm-content")).toContainText("network_typo: true");
    await expect(page.locator('[data-file="jgates.yml"]').first()).toContainText("Rascunho");

    // Discarding brings back the saved text.
    await page.getByRole("button", { name: "Descartar alterações" }).click();
    await expect(page.locator(".cm-content")).not.toContainText("network_typo");
    expect(read(root)).toBe(original);
    // The comment color of the shared editor (Editor.tsx) is out of this screen's reach.
    expect((await new AxeBuilder({ page }).exclude(".editor-host").analyze()).violations).toEqual([]);
  });
});

test("a valid edit in the YAML tab saves with the revision and a changed file is refused with a conflict", async ({ page }) => {
  await withServer(async ({ fixture, server }) => {
    await openTab(page, server, "YAML", "Arquivos YAML");
    const root = path.join(fixture.dir, "jgates.yml");
    await page.locator(".cm-content").click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("execution:\n  concurrency: 2\n");
    await page.getByRole("button", { name: "Checar estrutura" }).click();
    await expect(page.getByTestId("check-ok")).toBeVisible();

    // Another writer changes the file between the opening and the save.
    fs.appendFileSync(root, "# alterado por fora\n");
    await page.getByRole("button", { name: "Salvar", exact: true }).click();
    await expect(page.getByTestId("yaml-state")).toHaveText("Conflito");
    expect(read(root)).not.toContain("concurrency: 2");
  });
});

test("the governed mode shows the fields locked with the reason in the four tabs", async ({ page }) => {
  const fixture = createFixture();
  fixture.env.JGATES_POLICY_DIR = "/etc/policies/company-policy";
  fixture.env.JGATES_POLICY_SHA256 = "a".repeat(64);
  fs.writeFileSync(path.join(fixture.dir, ".jgates", "architecture.yml"), ARCHITECTURE);
  const server = await startServer(fixture);
  try {
    await openTab(page, server, "Execução", "Execução");
    await expect(page.getByTestId("governed-note")).toContainText("company-policy");
    await expect(page.locator('[data-field="network"] [data-locked="true"]')).toContainText("fixada pela política");
    await expect(page.locator("main select")).toHaveCount(0);

    await openFromIndex(page, "Arquitetura");
    await expect(page.getByTestId("toggle-domain-independent")).toBeDisabled();
    await expect(page.locator('[data-rule="domain-independent"]')).toContainText("Modo governado");

    await openFromIndex(page, "Templates");
    await expect(page.getByRole("button", { name: "Criar template" })).toBeDisabled();
    await expect(page.getByRole("switch", { name: "Usar o template base" })).toBeDisabled();
    await expect(page.locator('[data-template="base"]')).toContainText("Modo governado");

    await openFromIndex(page, "YAML");
    await expect(page.getByTestId("governed-note")).toContainText("só lê");
    await expect(page.getByRole("button", { name: "Salvar", exact: true })).toBeDisabled();

    // The server refuses the write too, whatever the screen does.
    const status = await page.evaluate(async () => {
      const session = await (await fetch("/api/session", { credentials: "same-origin" })).json();
      const r = await fetch("/api/config/execution", { method: "PUT", credentials: "same-origin", headers: { "Content-Type": "application/json", [session.csrfHeader]: session.csrfToken }, body: JSON.stringify({ expectedRevision: "0".repeat(64), changes: { network: "allow" } }) });
      return r.status;
    });
    expect(status).toBe(403);
    expect(read(path.join(fixture.dir, "jgates.yml"))).not.toContain("network: allow");
  } finally {
    await server.stop();
    fixture.cleanup();
  }
});

test("a key changed in the details of a template leaves the list usable; a change from outside offers Recarregar", async ({ page }) => {
  await withServer(
    async ({ fixture, server }) => {
      const root = path.join(fixture.dir, "jgates.yml");
      const listed = () => page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/api/config/templates");
      await openTab(page, server, "Templates", "Templates");
      await page.getByRole("button", { name: "Ver os detalhes do template Team" }).click();
      const entry = page.getByTestId("template-entry");
      await entry.locator("summary").first().click();
      const again = listed();
      await entry.locator('[data-field$=".enabled"] [role="switch"]').click();
      await expect(entry.getByTestId("df-undo")).toHaveAttribute("data-state", "saved");
      expect(read(root)).toMatch(/id: team\n(?: {4}.*\n)* {4}enabled: false/);
      await again;
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);

      // The list shows the change and writes over it.
      const team = page.getByRole("switch", { name: "Usar o template Team" });
      await expect(team).toHaveAttribute("aria-checked", "false");
      await team.click();
      await expect(team).toHaveAttribute("aria-checked", "true");
      expect(read(root)).toMatch(/id: team\n(?: {4}.*\n)* {4}enabled: true/);

      // The file changed outside the panel: nothing is written over it, and the error has a way out.
      fs.appendFileSync(root, "# edited outside\n");
      await team.click();
      const reload = page.getByRole("button", { name: "Recarregar", exact: true });
      await expect(reload).toBeVisible();
      expect(read(root)).toMatch(/id: team\n(?: {4}.*\n)* {4}enabled: true/);
      const fresh = listed();
      await reload.click();
      await fresh;
      await expect(reload).toHaveCount(0);
      await team.click();
      await expect(team).toHaveAttribute("aria-checked", "false");
      expect(read(root)).toContain("# edited outside");
    },
    (fixture) => {
      const dir = path.join(fixture.dir, ".jgates", "templates");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "team.yml"), "schemaVersion: 1\nid: team\nlabel: Team\nextends:\n  - builtin:base\n");
      const root = path.join(fixture.dir, "jgates.yml");
      fs.writeFileSync(root, read(root).replace(/^templates:\r?\n/m, "templates:\n  - id: team\n    source: .jgates/templates/team.yml\n    activation: manual\n    enabled: true\n"));
    },
  );
});

test("Arquitetura: what is typed in the keys of the file and the Undo of a switch outlive another save of the screen", async ({ page }) => {
  await withServer(
    async ({ fixture, server }) => {
      const file = path.join(fixture.dir, ".jgates", "architecture.yml");
      const screenRead = () => page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/api/config/architecture");
      await openTab(page, server, "Arquitetura", "Arquitetura");
      const form = page.getByTestId("arch-keys").getByTestId("derived-form");
      const label = form.locator('[data-field="architecture.layers[0].label"]');
      await label.getByRole("textbox").fill("Núcleo");
      await expect(label).toHaveAttribute("data-pending", "true");

      // A rule turned off above: the form reads the file again and keeps the text.
      const revision = (await form.getAttribute("data-revision")) as string;
      await page.getByTestId("toggle-domain-independent").click();
      await expect(form).not.toHaveAttribute("data-revision", revision);
      await expect(label.getByRole("textbox")).toHaveValue("Núcleo");

      // A switch of the form: Desfazer is still there after the screen read the file again, and it works.
      const before = read(file);
      const again = screenRead();
      await form.locator('[data-field="architecture.rules[0].blocking"] [role="switch"]').click();
      await again;
      const undo = form.getByTestId("df-undo");
      await expect(undo).toHaveAttribute("data-state", "saved");
      expect(read(file)).toContain("blocking: false");
      await undo.getByRole("button", { name: "Desfazer" }).click();
      await expect(undo).toHaveAttribute("data-state", "undone");
      expect(read(file)).toBe(before);

      await expect(label.getByRole("textbox")).toHaveValue("Núcleo");
      await label.getByRole("button", { name: /^Revisar e salvar/ }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Salvar", exact: true }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(read(file)).toContain("label: Núcleo");
      expect(read(file)).toContain("enabled: false");
    },
    (fixture) => fs.writeFileSync(path.join(fixture.dir, ".jgates", "architecture.yml"), ARCHITECTURE),
  );
});
