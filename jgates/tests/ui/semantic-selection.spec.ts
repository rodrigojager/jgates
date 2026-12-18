import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { createGateFixture, openApp, startGateServer, type GateFixture, type UiServer } from "./support";

// The queue of a Semantic selection in the browser: several methods asked for at once run one after the other, and one
// screen shows them all (the queue card beside the panel of one review). The model is the scripted mock or a local
// command that never answers (no tokens).

async function withGates(page: Page, body: (ctx: { fixture: GateFixture; server: UiServer; base: string }) => Promise<void>, prepare?: (fixture: GateFixture) => void) {
  const fixture = createGateFixture();
  let server: UiServer | null = null;
  try {
    prepare?.(fixture);
    server = await startGateServer(fixture);
    const base = await openApp(page, server);
    await body({ fixture, server, base });
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

async function serious(page: Page, label: string): Promise<string[]> {
  const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return result.violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => `${label}: ${v.id} (${v.impact}) ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
}

/** Starts the general review and the Security audit together and returns the ID of the queue the start lands on. */
async function startTwoMethods(page: Page, base: string): Promise<string> {
  await page.goto(`${base}#/semantic/setup`);
  const full = page.getByTestId("semsetup-modes").getByRole("button", { name: /Projeto inteiro/ });
  await full.click();
  await expect(full).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Continuar: escolher os métodos" }).click();
  await page.getByTestId("semcfg-methods").locator('[data-method="security-audit"] input').check();
  await page.getByTestId("semsetup-show-preview").click();
  await expect(page.getByTestId("semsetup-methods").locator("[data-method]")).toHaveCount(2, { timeout: 60_000 });
  await page.getByTestId("semsetup-start").click();
  await page.waitForURL(/#\/semantic\/selections\/sem_/);
  return decodeURIComponent((page.url().split("/selections/")[1] as string).split("?")[0] as string);
}

test("two methods started together land on one queue screen that follows each review to its end", async ({ page }) => {
  test.setTimeout(420_000);
  await withGates(page, async ({ base, fixture }) => {
    const selectionId = await startTwoMethods(page, base);
    const rows = page.getByTestId("semsel-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("Revisão geral");
    await expect(rows.nth(1)).toContainText("Auditoria de segurança");
    // The first run of the queue names it.
    await expect(rows.nth(0)).toHaveAttribute("data-run", selectionId);

    // The queue ends by itself, with every review counted and nothing left waiting.
    await expect(page.getByTestId("semsel-follow")).toHaveAttribute("data-follow", "ended", { timeout: 300_000 });
    await expect(page.getByTestId("semsel-overall")).toHaveText("2 de 2 revisões concluídas");
    await expect(page.locator('[data-testid="semsel-row"][data-state="waiting"], [data-testid="semsel-row"][data-state="running"]')).toHaveCount(0);
    expect(fixture.runFolders("semantic-runs")).toHaveLength(2);
    expect(fixture.runFolders("runs")).toEqual([]);

    // The queue that ended opens on its final report: the verdict, how each review ended and every finding in one list.
    const panel = page.getByTestId("semsel-panel");
    await expect(panel).toHaveAttribute("data-run", "report");
    await expect(page.getByTestId("semsel-report-row")).toHaveAttribute("aria-current", "true");
    await expect(page.getByRole("heading", { name: "Relatório final da revisão por IA", level: 1 })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Passos da revisão por IA" }).locator('li[data-state="current"]')).toHaveAttribute("data-step", "report");
    const report = panel.getByTestId("semfin-report");
    await expect(report.getByTestId("semfin-verdict")).not.toBeEmpty();
    await expect(page.getByTestId("semsel-meta")).toContainText("2 revisões");
    // The verdict has no mascot beside it (an icon says the outcome); the six phases come right under it as cards, each
    // counted over the reviews that ran and have that phase: the general review has no independent verification, so Seal
    // counts only the Security audit.
    const verdict = report.locator(".sem-verdict");
    await expect(verdict.locator(".sem-verdict-icon svg.icon")).toBeVisible();
    await expect(verdict.locator("canvas, img, .sem3d")).toHaveCount(0);
    const phases = report.getByTestId("semfin-phases");
    await expect(phases).toHaveAttribute("data-variant", "cards");
    await expect(phases.locator("li[data-mascot]")).toHaveCount(6);
    expect(await phases.locator("li[data-mascot]").evaluateAll((els) => els.map((e) => e.getAttribute("data-mascot")))).toEqual(["atlas", "trace", "verdict", "fit", "seal", "folio"]);
    for (const card of await phases.locator("li[data-mascot]").all()) {
      await expect(card).toHaveAttribute("data-applies", "true");
      await expect(card).toContainText((await card.getAttribute("data-mascot")) === "seal" ? /\d de 1 revisão/ : /\d de 2 revisões/);
      await expect(card).toHaveAttribute("data-state", /^(done|incomplete)$/);
      await expect(card.locator("img.phase-card-picture")).toHaveCount(1);
    }
    const tiles = await Promise.all(["passed", "failed", "open", "not_applicable"].map((id) => report.getByTestId(`semfin-tile-${id}`).locator("dd").innerText()));
    expect(tiles.map(Number).reduce((a, b) => a + b, 0)).toBe(2);
    // The hand-over: a text for a coding agent (never sent anywhere) and the report as a document.
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await report.getByTestId("semfin-copy").click();
    const copied = await page.evaluate(() => navigator.clipboard.readText()).catch(() => "");
    const agent = copied || (await report.getByTestId("semfin-agent-text").inputValue());
    expect(agent).toContain("<<<JGATES-DATA");
    expect(agent).toContain("JGATES-DATA>>>");
    expect(agent).toContain("nunca os critérios");
    const [markdown] = await Promise.all([page.waitForEvent("download"), report.getByTestId("semfin-markdown").click()]);
    expect(markdown.suggestedFilename()).toBe(`${selectionId}.md`);
    const [json] = await Promise.all([page.waitForEvent("download"), report.getByTestId("semfin-json").click()]);
    expect(json.suggestedFilename()).toBe(`${selectionId}.json`);

    // A finding that still waits for validation can be tried from the report, with the action of the review that found
    // it: what it may cost comes first, and nothing starts without a confirmation. The finding, a review whose method
    // reads source code, a ready environment and the cost are put into the answers here (no model is asked anything).
    const title = "Fixture finding that waits for validation";
    const routes: Array<[string, (route: import("@playwright/test").Route) => Promise<void>]> = [
      ["**/api/semantic/selections/*/final-report", async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        body.report.findings = [...body.report.findings, { key: `fixture|${title.toLowerCase()}`, severity: "suggestion", confirmation: "needs-validation", category: "fixture", title, detail: "Detail.", locations: [{ path: "src/a.py", line: 3 }], sources: [{ method: "general-review", runId: selectionId }], records: 1, safe: { title, detail: "Detail." } }];
        await route.fulfill({ response, json: body });
      }],
      [`**/api/semantic/runs/${selectionId}/report`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        Object.assign(body.report, { reproducible: true, lifecycle: "settled", reproduction: { reproduces: null, counts: { confirmed: 0, attempted: 0, none: 1 }, runs: [] } });
        body.report.findings = [...body.report.findings, { severity: "suggestion", confirmation: "needs-validation", category: "fixture", message: `${title}: Detail.`, path: "src/a.py", line: 3, candidateId: "C9", reproducible: { runner: "pytest", code: null }, reproduction: { state: "none", reason: null, detail: null, reproductionRunId: null, record: null, proposal: null } }];
        await route.fulfill({ response, json: body });
      }],
      ["**/api/environment/state*", (route) => route.fulfill({ json: { schemaVersion: 1, status: "OK", ready: true, notReady: [], reasons: [], sections: {} } })],
      ["**/api/semantic/plan?*", (route) => route.fulfill({ json: { schemaVersion: 1, status: "OK", plan: { reproduction: { seedRun: selectionId, findingsToTry: 1, budget: { maxCalls: 24 }, execution: { network: "none" } }, blockers: [] } } })],
    ];
    for (const [url, handler] of routes) await page.route(url, handler);
    await page.reload();
    const waiting = page.getByTestId("semfin-finding").filter({ hasText: title });
    await expect(waiting).toBeVisible({ timeout: 60_000 });
    const tryIt = waiting.getByTestId("semfin-repro").getByTestId("repro-try");
    await expect(tryIt).toHaveText("Tentar reproduzir");
    await expect(tryIt).toBeEnabled();
    // A confirmed finding has no such action.
    await expect(page.locator('[data-testid="semfin-finding"][data-confirmation="confirmed"]').getByTestId("repro-try")).toHaveCount(0);
    await tryIt.click();
    const confirm = waiting.getByTestId("repro-confirm");
    await expect(confirm.getByTestId("repro-cost-findings")).toHaveAttribute("data-count", "1");
    await expect(confirm.getByTestId("repro-cost-calls")).toHaveAttribute("data-calls", "24");
    await expect(confirm.getByTestId("repro-confirm-start")).toBeEnabled();
    await confirm.getByTestId("repro-confirm-cancel").click();
    await expect(confirm).toHaveCount(0);
    await expect(tryIt).toBeFocused();
    expect(fixture.runFolders("semantic-runs"), "the cancelled attempt started nothing").toHaveLength(2);
    for (const [url] of routes) await page.unroute(url);
    await page.reload();
    await expect(panel.getByTestId("semfin-report")).toBeVisible({ timeout: 60_000 });

    // Each row opens its own review in the panel, with the result of that run.
    for (const index of [0, 1]) {
      await rows.nth(index).click();
      const runId = (await rows.nth(index).getAttribute("data-run")) as string;
      await expect(panel).toHaveAttribute("data-run", runId);
      await expect(rows.nth(index)).toHaveAttribute("aria-current", "true");
      // A settled review: its verdict without a mascot, then its phases as still cards.
      await expect(panel.getByTestId("semres-verdict")).toBeVisible();
      await expect(panel.getByTestId("semres-verdict").locator("canvas, img, .sem3d")).toHaveCount(0);
      await expect(panel.getByTestId("semantic-mascots")).toBeVisible();
      await expect(panel.getByTestId("semantic-mascots")).toHaveAttribute("data-variant", "cards");
      await expect(panel.getByTestId("semantic-results")).toBeVisible();
      // A row says its state with an icon; the name of a state that needs no attention is not written out, but read.
      const state = rows.nth(index).getByTestId("semsel-row-state");
      await expect(state.locator("svg.icon")).toBeVisible();
      if ((await rows.nth(index).getAttribute("data-state")) === "passed") {
        await expect(state).toHaveAttribute("title", "aprovada");
        await expect(state.locator(".sr-only")).toHaveText("aprovada");
      }
    }
    // From one review, one click goes back to the final report.
    await panel.getByTestId("semsel-back-to-report").click();
    await expect(panel).toHaveAttribute("data-run", "report");
    await expect(page.getByTestId("semsel-report-row")).toBeFocused();
    await rows.nth(1).click();
    await expect(panel).toHaveAttribute("data-run", (await rows.nth(1).getAttribute("data-run")) as string);

    // Folded, the queue is one compact block with the overall progress; the choice survives a reload.
    await page.getByTestId("semsel-fold").click();
    await expect(page.getByTestId("semsel-queue")).toHaveCount(0);
    await expect(page.getByTestId("semsel-compact")).toContainText("2 de 2 revisões concluídas");
    await expect(page.getByTestId("semsel-unfold")).toBeFocused();
    // Folded, with one review on screen, the report is one click away.
    await page.getByTestId("semsel-to-report").click();
    await expect(panel).toHaveAttribute("data-run", "report");
    await page.reload();
    await expect(page.getByTestId("semsel-compact")).toBeVisible();
    await page.getByTestId("semsel-unfold").click();
    await expect(page.getByTestId("semsel-queue")).toBeVisible();
    await expect(page.getByTestId("semsel-fold")).toBeFocused();

    // The address of one run of the queue opens the queue with that review chosen.
    const second = (await rows.nth(1).getAttribute("data-run")) as string;
    await page.goto(`${base}#/semantic/runs/${second}`);
    await page.waitForURL(/#\/semantic\/selections\/sem_/);
    await expect(panel).toHaveAttribute("data-run", second);

    // Accessibility in light and dark, open and folded, and a narrow viewport without horizontal scrolling, on the report.
    await page.getByTestId("semsel-report-row").click();
    await expect(panel.getByTestId("semfin-report")).toBeVisible();
    const problems: string[] = [];
    for (const folded of [false, true]) {
      if (folded) await page.getByTestId("semsel-fold").click();
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.evaluate((s) => document.documentElement.setAttribute("data-theme", s), scheme);
        problems.push(...(await serious(page, `queue ${folded ? "folded" : "open"} ${scheme}`)));
      }
    }
    expect(problems).toEqual([]);
    await page.setViewportSize({ width: 375, height: 800 });
    for (const folded of [true, false]) {
      if (!folded) await page.getByTestId("semsel-unfold").click();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `the ${folded ? "folded" : "open"} queue overflows the narrow viewport`).toBeLessThanOrEqual(1);
    }
  });
});

test("a live queue shows the running review with its heartbeat, lets the person look at another one, and a cancel ends it", async ({ page }) => {
  test.setTimeout(300_000);
  await withGates(
    page,
    async ({ base, fixture }) => {
      await startTwoMethods(page, base);
      await expect.poll(() => fixture.reviewerStarted(), { timeout: 90_000 }).toBe(true);
      const rows = page.getByTestId("semsel-row");
      const panel = page.getByTestId("semsel-panel");
      const follow = page.getByTestId("semsel-follow");
      await expect(rows.nth(0)).toHaveAttribute("data-state", "running", { timeout: 30_000 });
      await expect(rows.nth(1)).toHaveAttribute("data-state", "waiting");
      await expect(page.getByTestId("semsel-overall")).toHaveText("0 de 2 revisões concluídas");

      // The screen follows the review that is running: its panel, its mascots and the run's heartbeat.
      await expect(page.getByRole("heading", { name: "Revisão por IA em andamento", level: 1 })).toBeVisible();
      await expect(page.getByRole("navigation", { name: "Passos da revisão por IA" }).locator('li[data-state="current"]')).toHaveAttribute("data-step", "run");
      // A state that needs attention is written out beside its icon.
      await expect(rows.nth(0).getByTestId("semsel-row-state")).toContainText("rodando");
      // What runs turns its icon the way the mascot at work does: in the queue row and beside the panel's title. A
      // review waiting its turn stands still.
      const turning = (target: import("@playwright/test").Locator) => target.evaluate((el) => getComputedStyle(el).animationName);
      expect(await turning(rows.nth(0).getByTestId("semsel-row-state").locator("svg.icon"))).toBe("mascot-status-pulse");
      expect(await turning(rows.nth(1).getByTestId("semsel-row-state").locator("svg.icon"))).toBe("none");
      const titleIcon = panel.getByTestId("semsel-state-icon").first();
      await expect(titleIcon).toHaveAttribute("data-turning", "true");
      expect(await turning(titleIcon.locator("svg.icon"))).toBe("mascot-status-pulse");
      await expect(follow).toHaveAttribute("data-follow", "on");
      await expect(panel).toHaveAttribute("data-state", "running");
      await expect(panel.getByTestId("semantic-mascots")).toHaveAttribute("data-running", "true");
      await expect(panel.getByTestId("run-pulse")).toHaveAttribute("data-state", "alive");

      // On a wide screen the queue reaches the right edge of the page (only the page's own margin is left), open and folded.
      await page.setViewportSize({ width: 1900, height: 900 });
      const spareRight = (testId: string) => page.evaluate((id) => document.documentElement.clientWidth - (document.querySelector(`[data-testid="${id}"]`) as HTMLElement).getBoundingClientRect().right, testId);
      expect(await spareRight("semsel-queue")).toBeLessThanOrEqual(40);
      await page.getByTestId("semsel-fold").click();
      expect(await spareRight("semsel-panel")).toBeLessThanOrEqual(40);
      await page.getByTestId("semsel-unfold").click();
      await page.setViewportSize({ width: 1280, height: 720 });

      // Looking at the one that waits does not stop anything, and one click goes back.
      await rows.nth(1).click();
      await expect(panel.getByTestId("semsel-no-run")).toHaveText("Aguardando a vez na fila.");
      await expect(follow).toHaveAttribute("data-follow", "off");
      await follow.getByRole("button", { name: "Voltar para a que está rodando" }).click();
      await expect(follow).toHaveAttribute("data-follow", "on");
      await expect(panel.getByTestId("run-pulse")).toBeVisible();

      // Folded: the compact block says what runs now.
      await page.getByTestId("semsel-fold").click();
      await expect(page.getByTestId("semsel-now")).toContainText("Revisão geral");
      await page.getByTestId("semsel-unfold").click();

      // Cancelling stops the running review and ends the queue: the next one never runs.
      await page.getByTestId("semsel-cancel").click();
      await expect(follow).toHaveAttribute("data-follow", "ended", { timeout: 90_000 });
      await expect(rows.nth(0)).toHaveAttribute("data-state", "cancelled");
      await expect(rows.nth(1)).toHaveAttribute("data-state", "not-run");
      await expect(page.getByTestId("semsel-cancel")).toHaveCount(0);
      // The report of a cancelled queue counts both reviews as not concluded and names why.
      await expect(panel.getByTestId("semfin-tile-open").locator("dd")).toHaveText("2");
      await expect(panel.getByTestId("semfin-open").locator("tbody tr")).toHaveCount(2);
      await expect(panel.getByTestId("semfin-open")).toContainText("A fila terminou antes da vez desta revisão.");
      expect(fixture.runFolders("semantic-runs")).toHaveLength(1);
    },
    (fixture) => fixture.useHangingReviewer(),
  );
});
