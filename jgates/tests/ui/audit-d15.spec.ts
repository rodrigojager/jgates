import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MAIN, createFixture, openApp, startServer, type Fixture } from "./support";

const RUN = "run_20261127T212628Z_d1500000";
const WARNING = "A local variable is unused";
const WAIVED = "A previously waived lint finding";
const FIRST = "a-first";

const copy = {
  en: {
    result: "Validation result",
    warnings: /^(?:warnings|non[- ]blocking warnings)\s*\(1\)$/i,
    blocking: "Blocking and waived findings",
    continues: "checks continue",
    stopped: /(?:check(?:ing|s)? (?:has |have |was |were )?stopped|stopped (?:checking|at the first failure))/i,
    failFast: "Stopped at the first failure",
    finished: "Finished · no decision",
    templateEdit: "Edit the template Audit checks",
    review: "Review",
    uncredited: /(?:without|requires?|needs?|cannot|does not).*(?:evidence|report|runner)|(?:evidence|exit code).*(?:does not|cannot|insufficient)/i,
    testNow: "Test now: syntax-check",
    smokeOk: "The tool ran and the report was read: no findings.",
    smokeFailed: /fail/i,
  },
  "pt-BR": {
    result: "Resultado da validação",
    warnings: /^(?:avisos(?: não bloqueantes)?|alertas(?: não bloqueantes)?)\s*\(1\)$/i,
    blocking: "Achados bloqueantes e dispensados",
    continues: "verificações continuam",
    stopped: /(?:verificaç(?:ão|ões)\s+(?:(?:foi|foram) )?(?:interromp|par)|interromp|parou)/i,
    failFast: /primeira falha/i,
    finished: "Concluído · sem decisão",
    templateEdit: "Editar o template Audit checks",
    review: "Revisão",
    uncredited: /(?:sem|precisa|exige|não).*(?:evidência|relatório|executor)|(?:evidência|código de saída).*(?:não|insuficiente)/i,
    testNow: "Testar agora: syntax-check",
    smokeOk: "A ferramenta rodou e o relatório foi lido: nenhum achado.",
    smokeFailed: /falh|reprov/i,
  },
} as const;

type Language = keyof typeof copy;

async function withWorkspace(language: Language, page: Page, body: (fixture: Fixture, base: string) => Promise<void>) {
  const fixture = createFixture();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    fixture.env.JGATES_LOCALE = language;
    fs.writeFileSync(path.join(fixture.home, "preferences.json"), JSON.stringify({ schemaVersion: 1, theme: "system", language }));
    await page.addInitScript((locale) => localStorage.setItem("jgates.language", locale), language);
    server = await startServer(fixture);
    await body(fixture, await openApp(page, server));
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

async function writeWarningResult(fixture: Fixture, waived: boolean) {
  const { workspaceId } = await import(pathToFileURL(path.join(path.dirname(MAIN), "..", "core", "ids", "index.js")).href);
  const id = workspaceId(fixture.dir);
  const runDir = path.join(fixture.home, "workspaces", id, "runs", RUN);
  const finding = {
    stageId: "eslint#lint", tool: "eslint", ruleId: "no-unused-vars", category: "quality",
    severity: "warning", normalizedSeverity: "low", blocking: false, waived,
    fingerprint: "jgf1:" + "a".repeat(64), location: { path: "demo/mod.py", line: 1 },
    message: waived ? WAIVED : WARNING,
  };
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "result.json"), JSON.stringify({
    schemaVersion: 1,
    runId: RUN,
    tool: "jgates",
    version: "0.0.0",
    startedAt: "2026-11-27T21:26:28.000Z",
    finishedAt: "2026-11-27T21:26:29.000Z",
    workspace: { id, path: fixture.dir },
    runDir,
    selection: { adapter: "plan", options: {}, overrides: [], profile: "minimal", scope: "workspace" },
    decision: "passed",
    complete: true,
    reduced: true,
    exitCode: 0,
    requirements: [],
    stages: [{ id: "eslint#lint", label: "ESLint", adapter: "eslint", state: "completed", interpreted: true, findings: 1, blockingViolations: 0 }],
    findings: [finding],
    blockingViolations: 0,
    unsatisfied: [],
    disabled: [],
    warnings: [],
    artifacts: { result: "result.json", logs: [], outputs: [] },
  }));
}

function writeChecks(fixture: Fixture, { failFast = false, unit = false, reduced = false } = {}) {
  const capability = unit ? "unit" : "lint";
  const steps = unit
    ? { "syntax-check": ["--check", "{workspace}/catalog.js"], ...(reduced ? { "lint-check": ["--check", "{workspace}/catalog.js"] } : {}) }
    : { [FIRST]: ["-e", "process.exit(1)"], "b-later": ["-e", "setTimeout(() => {}, 15000)"] };
  const tools = Object.fromEntries(Object.entries(steps).map(([id, args]) => [id, {
    adapter: "generic-command", enabled: true, capabilities: [id === "lint-check" ? "lint" : capability], command: process.execPath, args,
    config: {
      effects: { readsCode: true, writesOutputs: false, mayChangeCode: false, executesProjectCode: true, usesNetwork: false },
      evidence: { kind: "exit-code" },
    },
  }]));
  const source = ".jgates/templates/audit-checks.yml";
  fs.mkdirSync(path.join(fixture.dir, ".jgates", "templates"), { recursive: true });
  fs.writeFileSync(path.join(fixture.dir, source), JSON.stringify({ schemaVersion: 1, id: "audit-checks", label: "Audit checks", config: { tools } }));
  fs.writeFileSync(path.join(fixture.dir, ".jgates", "tools.yml"), JSON.stringify({ schemaVersion: 1, tools: {} }));
  fs.writeFileSync(path.join(fixture.dir, ".jgates", "profiles.yml"), JSON.stringify({
    schemaVersion: 1,
    profiles: { audit: { checks: { [`capability:${capability}`]: { enabled: true, ...(reduced ? { when: "available" } : {}) } } } },
  }));
  fs.writeFileSync(path.join(fixture.dir, "jgates.yml"), JSON.stringify({
    schemaVersion: 1,
    extends: [".jgates/profiles.yml"],
    selection: { profile: "audit" },
    templates: [{ id: "audit-checks", source, activation: "always" }],
    execution: { failFast, concurrency: 1 },
  }));
  fs.writeFileSync(path.join(fixture.dir, "catalog.js"), "exports.add = (a, b) => a + b;\n");
}

async function startQuality(page: Page, only: string[] = []) {
  return page.evaluate(async (only) => {
    const session = await (await fetch("/api/session")).json();
    const headers = { "Content-Type": "application/json", [session.csrfHeader]: session.csrfToken };
    const built = await (await fetch("/api/plans", { method: "POST", headers, body: JSON.stringify({ scope: "full", only }) })).json();
    if (!built.approvable) throw new Error(JSON.stringify(built.plan?.blockers ?? built));
    const response = await fetch("/api/runs", { method: "POST", headers, body: JSON.stringify({ planHash: built.planHash }) });
    const started = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(started));
    return started.run.id as string;
  }, only);
}

for (const language of ["en", "pt-BR"] as const) {
  const words = copy[language];

  test(`102: the template editor shows why exit-code evidence cannot satisfy Unit (${language})`, async ({ page }) => {
    await withWorkspace(language, page, async (fixture, base) => {
      writeChecks(fixture, { unit: true });
      await page.goto(`${base}#/config/templates`);
      await page.getByRole("button", { name: words.templateEdit, exact: true }).click();
      const wizard = page.getByTestId("template-wizard");
      await wizard.getByRole("button", { name: words.review, exact: true }).click();
      await expect(wizard.getByTestId("tpl-save")).toBeEnabled();
      await expect(wizard.getByTestId("template-review")).toContainText(words.uncredited);
    });
  });

  for (const { file, state } of [
    { file: "missing.js", state: "failed" },
    { file: "catalog.js", state: "ok" },
  ]) {
    test(`QA-29: Test now for ${file} shows a ${state} headline (${language})`, async ({ page }) => {
      await withWorkspace(language, page, async (fixture, base) => {
        fs.writeFileSync(path.join(fixture.dir, "catalog.js"), "exports.add = (a, b) => a + b;\n");
        fs.writeFileSync(path.join(fixture.dir, ".jgates", "tools.yml"), JSON.stringify({
          schemaVersion: 1,
          tools: {
            "syntax-check": {
              enabled: true, adapter: "generic-command", capabilities: ["lint"],
              command: process.execPath, args: ["--check", `{workspace}/${file}`],
              config: {
                effects: { readsCode: true, writesOutputs: false, mayChangeCode: false, executesProjectCode: true, usesNetwork: false },
                evidence: { kind: "exit-code" },
              },
            },
          },
        }));
        await page.goto(`${base}#/tools/syntax-check`);
        await page.getByTestId("own-test").getByRole("button", { name: words.testNow, exact: true }).click();
        const result = page.getByTestId("own-test-result");
        await expect(result).toHaveAttribute("data-state", state);
        await expect(result.locator("strong")).toHaveText(state === "ok" ? words.smokeOk : words.smokeFailed);
      });
    });
  }

  test(`QA-31: a warning-only result groups its one nonblocking warning under Warnings (${language})`, async ({ page }) => {
    await withWorkspace(language, page, async (fixture, base) => {
      await writeWarningResult(fixture, false);
      await page.goto(`${base}#/validations/result/${RUN}`);
      await expect(page.getByRole("heading", { name: words.result, exact: true })).toBeVisible();
      const heading = page.getByRole("heading", { level: 4, name: words.warnings });
      await expect(heading).toBeVisible();
      const group = heading.locator("xpath=ancestor::section[1]");
      await expect(group.getByTestId("finding-card")).toHaveCount(1);
      await expect(group.getByTestId("finding-card")).toContainText(WARNING);
      await expect(page.getByRole("heading", { level: 4, name: words.blocking, exact: true })).toHaveCount(0);
    });
  });

  test(`QA-31: a waived finding stays under Blocking and waived findings (${language})`, async ({ page }) => {
    await withWorkspace(language, page, async (fixture, base) => {
      await writeWarningResult(fixture, true);
      await page.goto(`${base}#/validations/result/${RUN}`);
      const heading = page.getByRole("heading", { level: 4, name: words.blocking, exact: true });
      await expect(heading).toBeVisible();
      const group = heading.locator("xpath=ancestor::section[1]");
      await expect(group.getByTestId("finding-card")).toHaveCount(1);
      await expect(group.getByTestId("finding-card")).toContainText(WAIVED);
      await expect(page.getByRole("heading", { level: 4, name: words.warnings })).toHaveCount(0);
    });
  });

  test(`QA-33: the live strip and the stored fail-fast result say that checking stopped (${language})`, async ({ page }) => {
    await withWorkspace(language, page, async (fixture, base) => {
      writeChecks(fixture, { failFast: true });
      const runId = await startQuality(page);
      await page.goto(`${base}#/runs/${runId}`);
      await expect(page.getByTestId("run-open-result")).toBeVisible({ timeout: 30_000 });
      const live = page.getByTestId("quality-mascots");
      await expect(live).toHaveAttribute("data-variant", "full");
      await expect.soft(live.locator('span[aria-live="polite"]')).toContainText(words.stopped, { timeout: 5_000 });
      await expect.soft(live.locator('[data-domain="quality"] small').filter({ hasText: words.stopped })).toBeVisible({ timeout: 5_000 });
      await expect.soft(live).not.toContainText(words.continues, { timeout: 5_000 });

      await page.getByTestId("run-open-result").click();
      await expect(page.getByText(words.failFast, { exact: false }).first()).toBeVisible();
      const stored = page.getByTestId("quality-mascots");
      await expect(stored).toHaveAttribute("data-variant", "cards");
      await expect(stored.locator('span[aria-live="polite"]')).toContainText(words.stopped);
      await expect(stored).not.toContainText(words.continues);
    });
  });

  test(`QA-33: a run with an issue and checks still in progress says that checks continue (${language})`, async ({ page }) => {
    await withWorkspace(language, page, async (fixture, base) => {
      writeChecks(fixture);
      const runId = await startQuality(page);
      await page.goto(`${base}#/runs/${runId}`);
      const strip = page.getByTestId("quality-mascots");
      const quality = strip.locator('[data-domain="quality"]');
      await expect(quality).toHaveAttribute("data-status", "processing");
      await expect(quality.locator("small").filter({ hasText: words.continues })).toBeVisible();
      await expect(strip.locator('span[aria-live="polite"]')).toContainText(words.continues);
      await expect(page.getByTestId("run-open-result")).toBeVisible({ timeout: 30_000 });
    });
  });

  test(`QA-13: the Tests card shows a syntax-only check finished without a decision and names its evidence limit (${language})`, async ({ page }) => {
    await withWorkspace(language, page, async (fixture, base) => {
      writeChecks(fixture, { unit: true, reduced: true });
      const runId = await startQuality(page, ["tool:syntax-check"]);
      await page.goto(`${base}#/runs/${runId}`);
      await page.getByTestId("run-open-result").click({ timeout: 30_000 });
      const strip = page.getByTestId("quality-mascots");
      const card = strip.locator('[data-domain="tests"]');
      await expect(card).toHaveAttribute("data-status", "finished", { timeout: 15_000 });
      await expect(card).toContainText(words.finished);
      await card.click();
      const check = strip.locator(".quality-mascot-evidence li").filter({ hasText: "syntax-check" });
      await expect(check).toContainText(language === "en" ? "without a verifiable evidence contract" : "sem um contrato de evidência verificável");
      await expect(check).toContainText(language === "en" ? "boolean check" : "verificação booleana");
    });
  });
}
