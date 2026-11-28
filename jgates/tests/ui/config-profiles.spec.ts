import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { MAIN, createFixture, sha256, startServer, type Fixture, type UiServer } from "./support";

// Regras e configuração. Profiles of .jgates/profiles.yml as cards, granular on/off written into the profile by
// patch, locks of the policy with the reason, "why is this on?" with the chain of `config resolve --explain`, and the
// index of every configuration screen (they are not in the menu).

const PROFILES = (f: Fixture) => path.join(f.dir, ".jgates", "profiles.yml");
const read = (file: string) => fs.readFileSync(file, "utf8");

async function open(page: Page, server: UiServer): Promise<void> {
  await page.goto(server.bootstrapUrl);
  await page.getByRole("navigation", { name: "Navegação principal" }).getByRole("link", { name: "Regras e configuração", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Regras e configuração", level: 1 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Perfis do projeto" })).toBeVisible();
}

async function withServer(run: (ctx: { fixture: Fixture; server: UiServer }) => Promise<void>): Promise<void> {
  const fixture = createFixture();
  let server: UiServer | null = null;
  try {
    server = await startServer(fixture);
    await run({ fixture, server });
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

function explain(fixture: Fixture, profile: string): Record<string, any> {
  const r = spawnSync(process.execPath, [MAIN, "config", "resolve", "--cwd", fixture.dir, "--profile", profile, "--explain", "--json"], { env: fixture.env, encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout);
}

test("creating a profile from standard writes it into profiles.yml by patch and the new card appears", async ({ page }) => {
  await withServer(async ({ fixture, server }) => {
    await open(page, server);
    const before = read(PROFILES(fixture));
    await expect(page.locator('[data-testid="profile-card"]')).toHaveCount(3);

    await page.getByRole("button", { name: "Criar perfil" }).click();
    await page.getByLabel("Criar a partir de").selectOption("standard");
    await page.getByLabel("Identificador do perfil").fill("rapido");
    await page.getByRole("button", { name: "Criar", exact: true }).click();

    const card = page.locator('[data-profile="rapido"]');
    await expect(card).toBeVisible();
    await expect(card.getByTestId("extends")).toHaveText("Equilibrado");
    await expect(card.getByTestId("estimate")).toHaveCount(0);

    const after = read(PROFILES(fixture));
    // A patch: the text that was there is still there, untouched, and the new profile follows it.
    expect(after).toContain(before.trimEnd());
    expect(after).toMatch(/^ {2}rapido:\n {4}extends: standard$/m);
    expect(after.length).toBeGreaterThan(before.length);
  });
});

test("deleting the default profile is refused with the reason and the file does not change", async ({ page }) => {
  await withServer(async ({ fixture, server }) => {
    await open(page, server);
    const before = sha256(read(PROFILES(fixture)));
    const root = sha256(read(path.join(fixture.dir, "jgates.yml")));
    const card = page.locator('[data-profile="minimal"]');
    await expect(card.getByText("Padrão", { exact: true })).toBeVisible();

    // The default card offers no delete action (nor "Tornar padrão") and says why; there is no dialog to confirm.
    await expect(page.getByRole("button", { name: "Apagar o perfil Essencial" })).toHaveCount(0);
    await expect(card.getByRole("button", { name: /^Tornar padrão/ })).toHaveCount(0);
    await expect(card.getByTestId("delete-disabled-reason")).toContainText("O perfil padrão não pode ser apagado");
    // The other cards keep both actions, as icons named by their tooltip.
    const other = page.locator('[data-profile="strict"]');
    await expect(other.getByRole("button", { name: "Apagar o perfil Rigoroso" })).toHaveAttribute("data-tip", "Apagar o perfil Rigoroso");
    await expect(other.getByRole("button", { name: "Tornar padrão: Rigoroso" })).toBeEnabled();
    expect(sha256(read(PROFILES(fixture)))).toBe(before);
    expect(sha256(read(path.join(fixture.dir, "jgates.yml")))).toBe(root);

    // A profile another one extends is refused too: the reason names the profile that depends on it.
    await page.getByRole("button", { name: "Criar perfil" }).click();
    await page.getByLabel("Criar a partir de").selectOption("strict");
    await page.getByLabel("Identificador do perfil").fill("filho");
    await page.getByRole("button", { name: "Criar", exact: true }).click();
    await expect(page.locator('[data-profile="filho"]')).toBeVisible();
    const withChild = sha256(read(PROFILES(fixture)));
    await page.getByRole("button", { name: "Apagar o perfil Rigoroso" }).click();
    await page.getByRole("button", { name: "Apagar perfil" }).click();
    await expect(page.getByTestId("delete-refusal")).toContainText("filho");
    expect(sha256(read(PROFILES(fixture)))).toBe(withChild);
  });
});

test("choosing Desligada for Testes unitários writes capability:unit enabled false in the profile and leaves the rest of the category", async ({ page }) => {
  await withServer(async ({ fixture, server }) => {
    await open(page, server);
    await page.getByRole("button", { name: "Editar o perfil Rigoroso" }).click();
    await expect(page.locator('[data-profile="strict"]')).toContainText("Em edição");

    await page.getByRole("button", { name: "Abrir a categoria Testes" }).click();
    const unit = page.getByRole("combobox", { name: "Testes unitários", exact: true });
    const coverage = page.getByRole("combobox", { name: "Cobertura", exact: true });
    const integration = page.getByRole("combobox", { name: "Testes de integração", exact: true });
    await expect(unit).toHaveValue("required");
    await expect(coverage).toHaveValue("required");
    // strict turns on every other check where a tool exists.
    await expect(integration).toHaveValue("available");
    // The origin and the file where it is saved are on the row.
    const row = page.locator('[data-selector="capability:unit"]');
    await expect(row.getByTestId("origin-source")).toContainText("Perfil");
    await expect(row.getByTestId("origin-save")).toContainText(".jgates/profiles.yml");

    const before = read(PROFILES(fixture));
    await unit.selectOption("off");
    await expect(page.locator('[data-selector="capability:unit"]')).toHaveAttribute("data-mode", "off");

    const after = read(PROFILES(fixture));
    expect(after).not.toBe(before);
    // Only the strict profile changed: capability:unit is now false, the coverage entry next to it is as it was.
    const strict = (text: string) => text.slice(text.indexOf("  strict:"));
    expect(strict(after)).toMatch(/capability:unit:\n {8}enabled: false/);
    expect(strict(after)).toMatch(/capability:coverage:\n {8}enabled: true/);
    expect(after.slice(0, after.indexOf("  strict:"))).toBe(before.slice(0, before.indexOf("  strict:")));

    // The other items of the category stay as they were, also after the screen reads the files again.
    await page.reload();
    await page.getByRole("button", { name: "Editar o perfil Rigoroso" }).click();
    await page.getByRole("button", { name: "Abrir a categoria Testes" }).click();
    await expect(page.getByRole("combobox", { name: "Testes unitários", exact: true })).toHaveValue("off");
    await expect(page.getByRole("combobox", { name: "Cobertura", exact: true })).toHaveValue("required");
    await expect(page.getByRole("combobox", { name: "Testes de integração", exact: true })).toHaveValue("available");
    const resolved = explain(fixture, "strict").selection.items as Array<{ selector: string; enabled: boolean }>;
    expect(resolved.find((i) => i.selector === "capability:unit")?.enabled).toBe(false);
    expect(resolved.find((i) => i.selector === "capability:coverage")?.enabled).toBe(true);
  });
});

test("a requirement locked by the policy shows the padlock and the reason, and its toggle cannot be turned off", async ({ page }) => {
  await withServer(async ({ fixture, server }) => {
    fs.writeFileSync(
      path.join(fixture.dir, ".jgates", "policy.yml"),
      "schemaVersion: 1\nrequiredEvidence:\n  - check: capability:lint\n    locked: true\n    reason: Exigido pela política do time\n",
    );
    await open(page, server);
    await page.getByRole("button", { name: "Abrir a categoria Qualidade" }).click();
    const locked = page.locator('[data-selector="capability:lint"]');
    await expect(locked).toHaveAttribute("data-locked", "true");
    await expect(locked.getByTestId("locked-item")).toContainText("Exigido pela política do time");
    await expect(locked.locator('[data-locked="true"] svg.icon')).toBeVisible();
    const toggle = locked.getByRole("combobox", { name: "Lint", exact: true });
    await expect(toggle).toHaveValue("required");
    await expect(toggle).toBeDisabled();

    const before = sha256(read(PROFILES(fixture)));
    await expect(toggle).toHaveValue("required");
    expect(sha256(read(PROFILES(fixture)))).toBe(before);

    // The server refuses it as well, with the reason, whatever the screen does.
    const answer = await page.evaluate(async () => {
      const session = await (await fetch("/api/session", { credentials: "same-origin" })).json();
      const response = await fetch("/api/config/selection", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", [session.csrfHeader]: session.csrfToken },
        body: JSON.stringify({ profile: "minimal", changes: [{ selector: "capability:lint", enabled: false }] }),
      });
      return { status: response.status, body: await response.json() };
    });
    expect(answer.status).toBe(422);
    expect(answer.body.message).toContain("Exigido pela política do time");
    expect(sha256(read(PROFILES(fixture)))).toBe(before);
  });
});

test("'Por que isso está ativado?' shows the chain of layers with file and field, the same as config resolve --explain", async ({ page }) => {
  await withServer(async ({ fixture, server }) => {
    await open(page, server);
    await page.getByRole("button", { name: "Abrir a categoria Qualidade" }).click();
    await page.getByRole("button", { name: "Por que isso está ativado? Lint", exact: true }).click();
    const chain = page.getByTestId("origin-chain");
    await expect(chain).toBeVisible();

    const cli = explain(fixture, "minimal");
    const field = cli.fields["/checks/capability:lint/enabled"];
    expect(field.history.length).toBeGreaterThan(1);
    const expected = [...field.history].reverse() as Array<{ layer: string; source: string; file: string | null; path: string | null; value: unknown }>;
    const items = chain.locator("li");
    await expect(items).toHaveCount(expected.length);
    for (let i = 0; i < expected.length; i++) {
      const want = expected[i]!;
      const li = items.nth(i);
      await expect(li).toHaveAttribute("data-layer", want.layer);
      await expect(li).toHaveAttribute("data-source", want.source);
      await expect(li.getByTestId("origin-file")).toHaveText(want.file ?? "sem arquivo");
      if (want.path) await expect(li.getByTestId("origin-path")).toHaveText(want.path);
      await expect(li.getByTestId("origin-value")).toHaveText(String(want.value));
    }
    await expect(items.first()).toContainText("Vale este");
    // Where to edit: the profile file and the field of the selected profile.
    await expect(page.getByTestId("origin-where")).toContainText(".jgates/profiles.yml");
    await expect(page.getByTestId("origin-where")).toContainText("profiles.minimal.checks.capability:lint.enabled");

    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
    expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
  });
});

test("the screen has no accessibility violations in both themes and fits the narrow width", async ({ page }) => {
  await withServer(async ({ server }) => {
    await open(page, server);
    await page.getByRole("button", { name: "Abrir a categoria Testes" }).click();
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
      expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), scheme).toEqual([]);
    }
    await page.setViewportSize({ width: 390, height: 800 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
});

test("strict shows every capability with its mode (required, where a tool exists, off) and what it means in this project", async ({ page }) => {
  await withServer(async ({ server }) => {
    await open(page, server);
    await page.getByRole("button", { name: "Editar o perfil Rigoroso" }).click();
    await expect(page.locator('[data-profile="strict"]')).toContainText("Em edição");
    for (const name of ["Qualidade", "Segurança", "Testes", "Arquitetura", "Dependências", "Infraestrutura"]) await page.getByRole("button", { name: `Abrir a categoria ${name}` }).click();
    await expect(page.getByTestId("capability-mode")).toHaveCount(31);
    for (const capability of ["spelling", "links", "sbom"]) {
      await expect(page.locator(`[data-selector="capability:${capability}"]`)).toHaveAttribute("data-mode", "available");
    }
    await expect(page.getByTestId("capability-summary")).toContainText("vão rodar");
    const mutation = page.locator('[data-selector="capability:mutation"]');
    await expect(mutation).toHaveAttribute("data-mode", "available");
    await expect(mutation.getByTestId("capability-status")).toContainText("Não se aplica aqui");
    await expect(mutation).toContainText("Onde não houver, aparece como não aplicável");
    const e2e = page.locator('[data-selector="capability:e2e"]');
    await expect(e2e.getByTestId("capability-status")).toContainText("Não se aplica aqui");
    const unit = page.locator('[data-selector="capability:unit"]');
    await expect(unit).toHaveAttribute("data-mode", "required");
    await expect(unit).toContainText("a validação bloqueia");
  });
});

test("a capability the profile file turns off says 'Desligada neste perfil (pelo seu arquivo)' and the select turns it on, with or without when", async ({ page }) => {
  await withServer(async ({ fixture, server }) => {
    const entry = "      capability:format-check:\n        enabled: true\n        when: available\n";
    const text = read(PROFILES(fixture));
    expect(text).toContain(entry);
    fs.writeFileSync(PROFILES(fixture), text.replace(entry, "      capability:format-check:\n        enabled: false\n"));
    await open(page, server);
    await page.getByRole("button", { name: "Editar o perfil Rigoroso" }).click();
    await expect(page.locator('[data-profile="strict"]')).toContainText("Em edição");
    await page.getByRole("button", { name: "Abrir a categoria Qualidade" }).click();
    const row = page.locator('[data-selector="capability:format-check"]');
    await expect(row).toHaveAttribute("data-mode", "off");
    await expect(row.getByTestId("capability-status")).toContainText("Desligada neste perfil (pelo seu arquivo .jgates/profiles.yml).");

    const select = row.getByRole("combobox", { name: "Verificação de formato", exact: true });
    await select.focus();
    await select.selectOption("available");
    await expect(row).toHaveAttribute("data-mode", "available");
    const strict = (t: string) => t.slice(t.indexOf("  strict:"));
    expect(strict(read(PROFILES(fixture)))).toMatch(/capability:format-check:\n {8}enabled: true\n {8}when: available/);

    // Required again: the when goes away, the entry stays.
    await row.getByRole("combobox", { name: "Verificação de formato", exact: true }).selectOption("required");
    await expect(row).toHaveAttribute("data-mode", "required");
    expect(strict(read(PROFILES(fixture)))).toMatch(/capability:format-check:\n {8}enabled: true\n(?! {8}when)/);
    const resolved = explain(fixture, "strict").selection.items as Array<{ selector: string; enabled: boolean; when?: string }>;
    expect(resolved.find((i) => i.selector === "capability:format-check")?.when).toBeUndefined();

    // Off removes the when as well.
    await row.getByRole("combobox", { name: "Verificação de formato", exact: true }).selectOption("available");
    await expect(row).toHaveAttribute("data-mode", "available");
    await row.getByRole("combobox", { name: "Verificação de formato", exact: true }).selectOption("off");
    await expect(row).toHaveAttribute("data-mode", "off");
    expect(strict(read(PROFILES(fixture)))).toMatch(/capability:format-check:\n {8}enabled: false\n(?! {8}when)/);
  });
});

test("the server refuses when: available on a check that is being turned off", async ({ page }) => {
  await withServer(async ({ fixture, server }) => {
    await open(page, server);
    const before = sha256(read(PROFILES(fixture)));
    const answer = await page.evaluate(async () => {
      const session = await (await fetch("/api/session", { credentials: "same-origin" })).json();
      const response = await fetch("/api/config/selection", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", [session.csrfHeader]: session.csrfToken },
        body: JSON.stringify({ profile: "strict", changes: [{ selector: "capability:mutation", enabled: false, when: "available" }] }),
      });
      return { status: response.status };
    });
    expect(answer.status).toBe(422);
    expect(sha256(read(PROFILES(fixture)))).toBe(before);
  });
});

// The configuration screens left the menu: this screen lists every one of them, by subject, and each card opens it.
const INDEX: Array<{ group: string; cards: Array<[string, string, string, string]> }> = [
  { group: "O que roda", cards: [["tools", "#/tools", "Ferramentas", "Ferramentas"], ["templates", "#/config/templates", "Templates", "Templates"]] },
  {
    group: "Como roda",
    cards: [
      ["execution", "#/config/execution", "Execução", "Execução"],
      ["services", "#/config/services", "Serviços", "Serviços"],
      ["dependencies", "#/config/dependencies", "Dependências", "Dependências"],
      ["image", "#/config/image", "Imagem de extensão", "Imagem de extensão"],
      ["semantic", "#/semantic/config", "Revisão por IA", ""],
    ],
  },
  {
    group: "Regras e proteção",
    cards: [
      ["architecture", "#/config/architecture", "Arquitetura", "Arquitetura"],
      ["pii", "#/tools/builtin-pii", "Dados pessoais", "Dados pessoais"],
      ["policy", "#/policy", "Política de CI", "Política de CI"],
    ],
  },
  // The YAML screen is never linked without a file: the card opens it on the project's own.
  // The guided form (C-006) had no entry: its card sits beside the YAML files.
  {
    group: "Avançado",
    cards: [
      ["yaml", "#/config/yaml?file=jgates.yml", "Arquivos YAML", "YAML"],
      ["form", "#/config/form", "Formulário guiado", ""],
    ],
  },
];

test("the index lists every configuration screen by subject with an icon and one sentence, and each card opens its screen in one click", async ({ page }) => {
  await withServer(async ({ server }) => {
    await open(page, server);
    const index = page.getByTestId("config-index");
    for (const { group, cards } of INDEX) {
      const grid = index.getByRole("region", { name: group, exact: true });
      await expect(grid, group).toBeVisible();
      for (const [id, href, title] of cards) {
        const card = grid.getByTestId(`config-hub-${id}`);
        await expect(card, id).toHaveAttribute("href", href);
        await expect(card.locator(".hub-card-title"), id).toHaveText(title);
        await expect(card.locator(".hub-card-icon svg"), id).toHaveCount(1);
        await expect(card.locator(".hub-card-text"), id).not.toBeEmpty();
      }
    }
    await expect(index.locator(".hub-card")).toHaveCount(INDEX.flatMap((g) => g.cards).length);

    // Each card opens its screen; the menu keeps Regras e configuração (or Ferramentas) as the current item and the
    // breadcrumb names the screen.
    const nav = page.getByRole("navigation", { name: "Navegação principal" });
    for (const [id, href, , crumb] of INDEX.flatMap((g) => g.cards)) {
      await page.getByTestId(`config-hub-${id}`).click();
      await expect.poll(() => new URL(page.url()).hash, id).toBe(href);
      await expect(page.locator("main h1"), id).toHaveCount(1);
      if (crumb) await expect(page.locator("nav.breadcrumb"), id).toContainText(crumb);
      if (id === "tools") await expect(nav.locator('a[data-nav="tools"]')).toHaveAttribute("aria-current", "page");
      else if (id !== "semantic") await expect(nav.locator('a[data-nav="rules"]'), id).toHaveAttribute("aria-current", "page");
      await page.goBack();
      await expect(page.getByTestId("config-index")).toBeVisible();
    }
    // A tool page keeps Ferramentas as the current item of the menu.
    await page.goto(`${page.url().split("#")[0]}#/tools/ruff`);
    await expect(nav.locator('a[data-nav="tools"]')).toHaveAttribute("aria-current", "page");
  });
});

test("Criar perfil is the screen's action, with its icon, and opens the same dialog from the standard profile", async ({ page }) => {
  await withServer(async ({ server }) => {
    await open(page, server);
    const create = page.locator("main .page-head").getByRole("button", { name: "Criar perfil" });
    await expect(create.locator("svg")).toHaveCount(1);
    await create.click();
    const dialog = page.getByRole("dialog", { name: "Criar perfil" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel("Criar a partir de")).toHaveValue("standard");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });
});
