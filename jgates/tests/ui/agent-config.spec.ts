import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAIN, createFixture, openApp, pageGet, reloadPage, startServer, type Fixture, type UiServer } from "./support";

// Agent configuration security in the interface (ADR-0032, no new screen): the profile editor shows Agent configuration
// under Security with the ten labelled, switchable rules of agent-config and Secrets with env-files and its four; a rule switched
// off and on is saved with its origin; the tool pages list what the check reads, its rules with their severities, its
// license and origin (safe-anything, MIT) and the option form, and an option saved there changes the next plan; the
// result of a fixture with findings of both checks shows them under Security with the blocking and "To review" counts,
// never a secret's value, and a waiver action that works by keyboard with Esc closing its dialog. pt-BR and English,
// 1280 and 375 px, light and dark, axe.

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, "..", "fixtures", "agent-config", "ui");
/** Values of the fixture that must never reach a screen. */
const SECRETS = ["s6fixtureMcpTok3nZq81", "s6fixtureEnvTok3nQ7mZ"];
// Ten switchable rules: the eleventh entry of the rule table (unparseable-config) is never a finding nor a switch,
// it leaves the check incomplete with the file named (ADR-0026).
const AGENT_RULES = 10;
const ENV_RULES = 4;
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

test.use({ actionTimeout: 30_000 });

interface Look {
  language: "pt-BR" | "en";
  theme: "light" | "dark";
  width: number;
}
const LOOKS: Look[] = [
  { language: "pt-BR", theme: "light", width: 1280 },
  { language: "en", theme: "dark", width: 375 },
];

const TEXTS = {
  "pt-BR": {
    security: "Segurança",
    agentConfig: "Configuração de agentes",
    secrets: "Segredos",
    rulesTitle: "Regras desta verificação",
    origin: /Portadas de safe-anything v1\.2\.0 \(MIT\)/,
    review: "Para revisar",
    high: "Alta",
    profileLink: "abrir o editor de perfis",
    waive: "Dispensar",
    reviewBanner: /para revisar/,
    save: "Salvar",
  },
  en: {
    security: "Security",
    agentConfig: "Agent configuration",
    secrets: "Secrets",
    rulesTitle: "Rules of this check",
    origin: /Ported from safe-anything v1\.2\.0 \(MIT\)/,
    review: "To review",
    high: "High",
    profileLink: "open the profile editor",
    waive: "Waive",
    reviewBanner: /to review/,
    save: "Save",
  },
} as const;

/** The fixture project: the minimal profile (the base template brings both checks) and the agent and env files. */
function projectWithAgentFiles(look: Look): Fixture {
  const fixture = createFixture();
  fs.cpSync(FIXTURE, fixture.dir, { recursive: true });
  // Dot files are kept under a neutral name in the repository and get their real name in the project.
  fs.renameSync(path.join(fixture.dir, "_env.example"), path.join(fixture.dir, ".env.example"));
  fs.renameSync(path.join(fixture.dir, "_gitignore"), path.join(fixture.dir, ".gitignore"));
  fs.writeFileSync(path.join(fixture.home, "preferences.json"), `${JSON.stringify({ schemaVersion: 1, theme: look.theme, language: look.language }, null, 2)}\n`, { mode: 0o600 });
  return fixture;
}

async function withProject(page: Page, look: Look, body: (ctx: { fixture: Fixture; server: UiServer; base: string }) => Promise<void>, before?: (fixture: Fixture) => void): Promise<void> {
  const fixture = projectWithAgentFiles(look);
  let server: UiServer | null = null;
  try {
    before?.(fixture);
    await page.setViewportSize({ width: look.width, height: 900 });
    server = await startServer(fixture);
    const base = await openApp(page, server);
    await body({ fixture, server, base });
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

async function axeClean(page: Page, selector: string): Promise<void> {
  const axe = await new AxeBuilder({ page }).include(selector).withTags(AXE_TAGS).analyze();
  expect(axe.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => `${v.id} ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
}

async function noHorizontalScroll(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
}

/**
 * Every element of a region fits the viewport and scrolls nothing sideways. The result screen is measured by region: a
 * long "Turned off by ..." line of the strip's evidence list (any minimal-profile result) is wider than 375 px before
 * this change, in a component this change does not touch.
 */
async function regionFits(page: Page, selector: string): Promise<void> {
  const wide = await page.locator(selector).evaluateAll((els) =>
    els.flatMap((el) => [el, ...el.querySelectorAll("*")]).filter((e) => e.getBoundingClientRect().right > document.documentElement.clientWidth + 1 || e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX === "visible").map((e) => `${e.tagName}.${e.className}`),
  );
  expect(wide).toEqual([]);
}

async function tabTo(page: Page, target: Locator, max = 600): Promise<void> {
  await expect(target).toBeVisible();
  for (let i = 0; i < max; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`the keyboard never reached ${await target.evaluate((el) => el.outerHTML.slice(0, 200))}`);
}

async function expectNoSecret(page: Page): Promise<void> {
  const text = await page.evaluate(() => document.documentElement.outerHTML);
  for (const secret of SECRETS) expect(text.includes(secret), `the value ${secret.slice(0, 4)}... is not on the page`).toBe(false);
}

const profilesFile = (f: Fixture) => path.join(f.dir, ".jgates", "profiles.yml");
const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

/** Opens a category of "What do you want to protect?" and the tools of one of its capabilities. */
async function openCapability(page: Page, category: string, capability: string): Promise<Locator> {
  const section = page.locator(`[data-category="${category}"]`);
  await expect(section).toBeVisible();
  const opener = section.locator(".check-main").first().getByRole("button").first();
  if ((await opener.getAttribute("aria-expanded")) !== "true") await opener.click();
  const cap = section.locator(`[data-capability="${capability}"]`);
  await expect(cap).toBeVisible();
  const tools = cap.locator(".tools-toggle");
  if ((await tools.getAttribute("aria-expanded")) !== "true") await tools.click();
  return cap;
}

for (const look of LOOKS) {
  test(`profile editor: Agent configuration and Secrets list the rules with labels, and a rule switch saves with its origin (${look.language}, ${look.width} px, ${look.theme})`, async ({ page }) => {
    test.setTimeout(240_000);
    const words = TEXTS[look.language];
    await withProject(page, look, async ({ fixture, base }) => {
      await page.goto(`${base}#/config`);
      await reloadPage(page);
      const agent = await openCapability(page, "security", "agent-config");
      await expect(page.locator('[data-category="security"] h3').first()).toHaveText(words.security);
      await expect(agent).toContainText(words.agentConfig);
      const agentTool = agent.locator('[data-tool="agent-config"]');
      await expect(agentTool).toBeVisible();
      const agentRules = agentTool.locator(".rules-block .check-row");
      await expect(agentRules).toHaveCount(AGENT_RULES);
      // Every rule has its label (not its id) and a switch named by that label.
      for (const row of await agentRules.all()) {
        const label = (await row.locator("strong").innerText()).trim();
        expect(label.length).toBeGreaterThan(10);
        expect(label).not.toMatch(/^[a-z-]+$/);
        await expect(row.getByRole("switch")).toBeVisible();
      }
      await expect(agentTool.getByRole("link", { name: new RegExp(words.agentConfig) })).toHaveAttribute("href", "#/tools/agent-config");

      const secrets = await openCapability(page, "security", "secrets");
      await expect(secrets).toContainText(words.secrets);
      const envTool = secrets.locator('[data-tool="env-files"]');
      await expect(envTool).toBeVisible();
      await expect(envTool.locator(".rules-block .check-row")).toHaveCount(ENV_RULES);
      await noHorizontalScroll(page);
      await axeClean(page, '[data-category="security"]');

      // Off and on again by keyboard: each write goes to the profile and the row says where its state comes from.
      const row = agentTool.locator('.rules-block .check-row[data-selector="rule:agent-config/hidden-unicode"]');
      const rowSwitch = row.getByRole("switch");
      await expect(row).toHaveAttribute("data-enabled", "true");
      await rowSwitch.focus();
      await page.keyboard.press("Space");
      await expect(row).toHaveAttribute("data-enabled", "false");
      await expect.poll(() => read(profilesFile(fixture))).toMatch(/rule:agent-config\/hidden-unicode:\n\s+enabled: false/);
      await expect(row).toContainText("profiles.yml");
      await row.getByRole("switch").focus();
      await page.keyboard.press("Space");
      await expect(row).toHaveAttribute("data-enabled", "true");
      await expect.poll(() => read(profilesFile(fixture))).toMatch(/rule:agent-config\/hidden-unicode:\n\s+enabled: true/);
    });
  });

  test(`tool pages: what the check reads, its rules with severities, license and origin, and the option form (${look.language}, ${look.width} px, ${look.theme})`, async ({ page }) => {
    test.setTimeout(240_000);
    const words = TEXTS[look.language];
    await withProject(page, look, async ({ base }) => {
      for (const [tool, count] of [["agent-config", AGENT_RULES], ["env-files", ENV_RULES]] as const) {
        await page.goto(`${base}#/tools/${tool}`);
        await reloadPage(page);
        const panel = page.getByTestId("check-rules");
        await expect(panel.getByRole("heading", { name: words.rulesTitle })).toBeVisible();
        await expect(panel.getByTestId("check-reads")).not.toBeEmpty();
        const rules = panel.getByTestId("check-rule-list").locator("li");
        await expect(rules).toHaveCount(count);
        // Severity is a word with an icon, never a colour alone.
        await expect(rules.first()).toContainText(words.high);
        await expect(panel.getByTestId("check-license")).toHaveText("MIT");
        await expect(panel.getByTestId("check-origin")).toContainText(words.origin);
        await expect(panel.getByRole("link", { name: words.profileLink })).toHaveAttribute("href", "#/config");
        if (tool === "agent-config") await expect(panel.locator('[data-rule="prompt-injection"]')).toContainText(words.review);
        // The option form derived from the schema is on the page.
        await expect(page.locator(`[data-field*="${tool === "agent-config" ? "instructionFiles" : "publicPrefixes"}"]`).first()).toBeVisible();
        await noHorizontalScroll(page);
        await axeClean(page, "main");
      }
    });
  });
}

test("saving an option on the tool page changes the next plan", async ({ page }) => {
  test.setTimeout(240_000);
  const look = LOOKS[0] as Look;
  await withProject(page, look, async ({ fixture, base }) => {
    await page.goto(`${base}#/tools/env-files`);
    await reloadPage(page);
    const field = page.locator('[data-field*="publicPrefixes"]').first();
    await expect(field).toBeVisible();
    const input = field.locator("input, textarea").first();
    await input.fill("ACME_PUBLIC_");
    const add = field.getByRole("button", { name: /Adicionar|Add/ });
    if (await add.count()) await add.first().click();
    await page.getByRole("button", { name: /Revisar e salvar/ }).first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.locator(".diff-line.add", { hasText: "ACME_PUBLIC_" })).toHaveCount(1);
    await dialog.getByRole("button", { name: TEXTS[look.language].save, exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => read(path.join(fixture.dir, ".jgates", "tools.yml"))).toContain("ACME_PUBLIC_");
    const r = spawnSync(process.execPath, [MAIN, "plan", "--cwd", fixture.dir, "--json"], { env: fixture.env, encoding: "utf8", timeout: 120_000 });
    const plan = JSON.parse(r.stdout);
    const invocation = (plan.plan ?? plan).invocations.find((i: any) => i.adapter === "env-files");
    expect(invocation.command.args).toEqual(expect.arrayContaining(["--public-prefix", "ACME_PUBLIC_"]));
  });
});

for (const look of LOOKS) {
  test(`result: findings of both checks under Security with the blocking and To review counts, no secret value, and a keyboard waiver (${look.language}, ${look.width} px, ${look.theme})`, async ({ page }) => {
    test.setTimeout(300_000);
    const words = TEXTS[look.language];
    let runId = "";
    await withProject(
      page,
      look,
      async ({ base }) => {
        await page.goto(`${base}#/validations/result/${runId}`);
        await reloadPage(page);
        const banner = page.getByTestId("result-banner");
        await expect(banner).toBeVisible();
        await expect(page.getByTestId("result-banner-review")).toContainText(words.reviewBanner);

        const detail = await pageGet(page, `/api/results/${runId}`);
        const findings: any[] = detail.result?.findings ?? detail.findings ?? [];
        const agent = findings.filter((f) => f.tool === "agent-config");
        const env = findings.filter((f) => f.tool === "env-files");
        expect(agent.length).toBeGreaterThan(0);
        expect(env.length).toBeGreaterThan(0);
        expect(agent.some((f) => f.ruleId === "agent-config.prompt-injection" && f.review === true && f.blocking === false)).toBe(true);
        const blocking = findings.filter((f) => f.blocking === true && !f.waived);
        expect(blocking.length).toBeGreaterThan(0);

        // Both checks count under Security.
        const strip = page.getByTestId("quality-mascots");
        const security = strip.locator('.quality-mascot[data-domain="security"]');
        await expect(security).toBeVisible();
        // The card counts the findings that are not "To review" (those are counted apart, in the verdict).
        await expect(strip.getByTestId("mascot-count-security")).toContainText(String([...agent, ...env].filter((f) => f.review !== true).length));
        await security.focus();
        await page.keyboard.press("Enter");
        await expect(security).toHaveAttribute("aria-pressed", "true");
        await expect(page.getByTestId("findings-domain")).toContainText(words.security);
        await expect(page.getByTestId("review-cards").getByTestId("finding-card")).toHaveCount(agent.filter((f) => f.review === true).length);
        await expectNoSecret(page);

        // A waiver action on a blocking finding of the agent check, by keyboard; Esc closes its dialog.
        const card = page.getByTestId("finding-card").filter({ has: page.locator('[data-testid="finding-rule"]', { hasText: /^agent-config\.bypass-permissions$/ }) }).first();
        const waive = card.getByRole("button", { name: words.waive, exact: true });
        await tabTo(page, waive);
        await page.keyboard.press("Enter");
        const dialog = page.getByTestId("waive-dialog");
        await expect(dialog).toBeVisible();
        await expect(dialog.getByTestId("waive-finding-rule")).toContainText("bypass-permissions");
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        await regionFits(page, '[data-testid="result-banner"], .quality-mascot[data-domain="security"], [data-testid="finding-card"]');
        await axeClean(page, "main");
      },
      (fixture) => {
        const r = spawnSync(process.execPath, [MAIN, "run", "--cwd", fixture.dir, "--only", "tool:agent-config", "--only", "tool:env-files", "--no-interactive", "--json", "--locale", look.language], {
          env: fixture.env,
          encoding: "utf8",
          timeout: 170_000,
          maxBuffer: 64 * 1024 * 1024,
        });
        const doc = JSON.parse(r.stdout);
        runId = doc.runId ?? doc.result?.runId;
        expect(runId, r.stdout.slice(0, 500) + r.stderr.slice(0, 500)).toMatch(/^run_/);
        for (const secret of SECRETS) expect(r.stdout.includes(secret)).toBe(false);
      },
    );
  });
}
