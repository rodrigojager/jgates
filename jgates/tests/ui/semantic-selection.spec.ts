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
  await page.getByRole("radio", { name: /Projeto inteiro/ }).check();
  await page.getByRole("button", { name: "Avançar" }).click();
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
    const report = panel.getByTestId("semfin-report");
    await expect(report.getByTestId("semfin-verdict")).not.toBeEmpty();
    await expect(page.getByTestId("semsel-meta")).toContainText("2 revisões");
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

    // Each row opens its own review in the panel, with the result of that run.
    for (const index of [0, 1]) {
      await rows.nth(index).click();
      const runId = (await rows.nth(index).getAttribute("data-run")) as string;
      await expect(panel).toHaveAttribute("data-run", runId);
      await expect(rows.nth(index)).toHaveAttribute("aria-current", "true");
      await expect(panel.getByTestId("semantic-mascots")).toBeVisible();
      await expect(panel.getByTestId("semantic-results")).toBeVisible();
    }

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
