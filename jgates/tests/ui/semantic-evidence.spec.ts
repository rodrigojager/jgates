import { expect, test, type Page } from "@playwright/test";
import { createFixture, openApp, startServer, type UiServer } from "./support";

// The phase cards of a settled review lead to its evidence (U2): the Seal card counts the records an independent
// verification settled, is a control with phase, state and line in its name, and pressed with the keyboard moves the
// focus to the heading of the verified section on the same screen. A phase with nothing to open stays a plain card;
// Folio opens the hand-over. The finding row shows how the verification settled its record. The run screen of the
// settled review opens the same evidence from the same cards. In pt-BR and en, at 1280
// and 375 px, with no horizontal scrolling. The run is a fake one: its routes are answered in the browser.

const RUN = "sem_20261216T120000Z_5e3a7c02";
const IDS = ["atlas", "trace", "verdict", "fit", "seal", "folio"] as const;
const TEXT = {
  "pt-BR": { seal: "Verificação independente", done: "Concluído", line: "2 de 3 registros verificados de forma independente", title: "Registros verificados de forma independente", row: "Verificação independente:", outcome: "Verificado" },
  en: { seal: "Independent verification", done: "Done", line: "2 of 3 records verified independently", title: "Records verified independently", row: "Independent verification:", outcome: "Verified" },
} as const;

const snapshot = {
  schemaVersion: 1,
  runId: RUN,
  running: false,
  cancelled: false,
  skipped: false,
  mascots: IDS.map((mascot) => ({ mascot, state: "done", stages: [{ id: `insecure-defaults/${mascot}`, state: "completed" }], progress: { completed: 1, total: 1 }, applies: true })),
};

const report = {
  runId: RUN, lifecycle: "settled", decision: "failed", complete: true, partial: false, reviewState: "completed",
  reason: null, summary: null, rigor: "standard", methods: ["insecure-defaults"], provider: "mock", model: "mock-1", mode: "full",
  units: { examinedNow: ["app.js"], reused: [], unresolved: [], outOfScope: [], withFindings: ["app.js"] },
  scope: { subjects: 1, toExamine: 1, covered: 1, repositoryFiles: 1, claim: null, completion: 1, repositoryCoverage: 1, inheritedCoverage: null },
  investigation: null,
  findings: [
    { severity: "important", confirmation: "confirmed", recordedConfirmation: "confirmed", category: "security", message: "Default admin password: the default is shipped", path: "app.js", line: 1, candidateId: "C1", ref: `${RUN}/C1`, reproducible: { runner: null, code: "TEST_RUNNER_NOT_SUPPORTED" }, evidenceBasis: null, reproduction: { state: "none", reason: null, detail: null, reproductionRunId: null, record: null, proposal: null } },
  ],
  confirmation: { confirmed: 1, "needs-validation": 0, rejected: 0 }, severity: { important: 1 },
  usage: { calls: 4, durationMs: 1200, cost: null, tokens: null, budget: null },
};

const record = (id: string, outcome: string, reason: string) => ({ ref: `${RUN}/${id}`, runId: RUN, candidateId: id, title: `Record ${id}`, outcome, confirmation: "confirmed", stage: "verify", reason, evidence: [{ path: "app.js", line: 1, note: "the default is read" }] });
const evidence = {
  schemaVersion: 1,
  report: { kind: "run", id: RUN },
  runs: [RUN],
  sections: { verified: { records: [record("C1", "verified", "The default is used in production."), record("C2", "verified", "The flag is read at start."), record("C3", "disputed", "No handler prints the stack.")], counts: { verified: 2, demoted: 0, disputed: 1 } } },
  unavailable: [],
  byOccurrence: { verified: { [`${RUN}/C1`]: { outcome: "verified", confirmation: "confirmed" } } },
  phases: { atlas: [], trace: [], verdict: [], fit: [], seal: [{ mascot: "seal", key: "semev_verified_records", count: 2, of: 3 }], folio: [] },
  occurrences: [],
};

async function fakeRun(page: Page, answer: unknown = evidence): Promise<void> {
  await page.route((url) => url.pathname.startsWith(`/api/semantic/runs/${RUN}`), async (route) => {
    const tail = new URL(route.request().url()).pathname.slice(`/api/semantic/runs/${RUN}`.length);
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (tail === "/mascots") return json({ lifecycle: "settled", mascots: snapshot });
    if (tail === "/report") return json({ report, mascots: snapshot });
    if (tail === "/evidence") return json({ evidence: answer });
    // The run screen follows the settled run: its state and an empty, finished event log.
    if (tail === "") return json({ run: { runId: RUN, lifecycle: "settled", decision: "failed", selection: null } });
    if (tail === "/events") return json({ events: [], cursor: 0, live: false, done: true });
    return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ code: "RUN_NOT_FOUND" }) });
  });
}

async function language(page: Page, base: string, locale: "pt-BR" | "en"): Promise<void> {
  await page.evaluate(async (body) => {
    const session = await (await fetch("/api/session")).json();
    const response = await fetch("/api/preferences", { method: "PUT", headers: { "Content-Type": "application/json", [session.csrfHeader]: session.csrfToken }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`preferences: ${response.status}`);
    localStorage.setItem("jgates.language", body.language);
  }, { language: locale });
  await page.goto(`${base}#/`);
  await page.reload();
}

test("a stop of a running review that fails is said beside its button, which is offered again, and the review is still followed", async ({ page }) => {
  const fixture = createFixture();
  let server: UiServer | null = null;
  let posts = 0;
  let polls = 0;
  await page.route((url) => url.pathname.startsWith(`/api/semantic/runs/${RUN}`), (route) => {
    const tail = new URL(route.request().url()).pathname.slice(`/api/semantic/runs/${RUN}`.length);
    if (tail === "/cancel") {
      posts += 1;
      return posts === 1 ? route.fulfill({ status: 500, json: { status: "ERROR", code: "INTERNAL", message: "boom", fix: null } }) : route.fulfill({ status: 202, json: { status: "OK" } });
    }
    if (tail === "/mascots") return route.fulfill({ json: { lifecycle: "running", mascots: { ...snapshot, running: true } } });
    if (tail === "/events") {
      polls += 1;
      return route.fulfill({ json: { events: [], cursor: 0, live: false, done: false } });
    }
    return route.fulfill({ json: { run: { runId: RUN, lifecycle: "running", decision: null, selection: null } } });
  });
  try {
    server = await startServer(fixture);
    const base = await openApp(page, server);
    await page.goto(`${base}#/semantic/runs/${RUN}`);
    const button = page.getByRole("button", { name: "Cancelar a revisão" });
    await button.click();
    await expect(page.getByRole("alert").filter({ hasText: "boom" })).toBeVisible();
    await expect(button).toBeEnabled();
    const before = polls;
    await expect.poll(() => polls).toBeGreaterThan(before);
    await button.click();
    await expect(button).toBeDisabled();
    await expect(page.getByRole("alert").filter({ hasText: "boom" })).toHaveCount(0);
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
});

test("the Seal card opens the verified records with the keyboard, in pt-BR and en, at 1280 and 375 px", async ({ page }) => {
  test.setTimeout(240_000);
  const fixture = createFixture();
  let server: UiServer | null = null;
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`console: ${m.text()}`); });
  await fakeRun(page);
  try {
    server = await startServer(fixture);
    const base = await openApp(page, server);
    for (const locale of ["pt-BR", "en"] as const) {
      await language(page, base, locale);
      const text = TEXT[locale];
      for (const width of [1280, 375]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(`${base}#/semantic/results/${RUN}`);
        const cards = page.getByTestId("semantic-mascots");
        await expect(cards.locator("li[data-mascot]")).toHaveCount(6);

        // Seal: a control named by its phase, state and line, showing the line of what it produced.
        const seal = cards.locator('li[data-mascot="seal"]');
        const open = seal.getByTestId("phase-card-open");
        await expect(open).toBeVisible();
        await expect(seal.getByTestId("phase-card-facts")).toHaveText(text.line);
        // Named by its visible text (WCAG 2.5.3): phase, state, then the line of what it produced.
        await expect(open).not.toHaveAttribute("aria-label");
        await expect(open).toHaveAccessibleName(new RegExp(`^${text.seal}\\s*${text.done}.*${text.line}$`));
        // A phase with nothing to open stays a plain card, never an empty button.
        // (Verdict always opens the evidence basis of the findings: sections/basis, semantic-evidence-basis.test.js.)
        for (const id of ["atlas", "trace", "fit"]) {
          await expect(cards.locator(`li[data-mascot="${id}"]`).getByRole("button")).toHaveCount(0);
          await expect(cards.locator(`li[data-mascot="${id}"]`).getByTestId("phase-card-facts")).toHaveCount(0);
        }

        // With the keyboard: the focus moves to the heading of the section the card opens.
        await open.focus();
        await page.keyboard.press("Enter");
        const heading = page.locator("#semev-verified");
        await expect(heading).toBeFocused();
        await expect(heading).toHaveText(text.title);
        await expect(page.getByTestId("semev-section-verified")).toBeVisible();
        await expect(page.getByTestId("semev-verified-summary")).toContainText(locale === "en" ? "2 of 3 records verified independently" : "2 de 3 registros verificados");
        // A verified record is not a fixed defect: never the passed tone.
        for (const status of await page.getByTestId("semev-verified-outcome").all()) await expect(status).not.toHaveAttribute("data-tone", "passed");

        // Folio opens the hand-over block.
        await cards.locator('li[data-mascot="folio"]').getByTestId("phase-card-open").focus();
        await page.keyboard.press("Space");
        await expect(page.locator("#semfin-handover")).toBeFocused();
        await expect(page.getByTestId("semfin-detail")).toBeVisible();

        // The finding row shows how the verification settled its record.
        const row = page.getByTestId("semev-verified-finding");
        await expect(row).toContainText(text.row);
        await expect(row).toContainText(text.outcome);

        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow, `no horizontal scrolling at ${width} px`).toBeLessThanOrEqual(0);
      }

      // The run screen of the settled review shows the same cards, and they open the same evidence there.
      // (The result screen stays mounted, hidden, until the run screen has loaded: wait for the run screen first.)
      await page.goto(`${base}#/semantic/runs/${RUN}`);
      await expect(page.getByTestId("semantic-run-state")).toBeVisible();
      const runSeal = page.getByTestId("semantic-mascots").locator('li[data-mascot="seal"]');
      await expect(runSeal.getByTestId("phase-card-facts")).toBeVisible();
      await expect(runSeal.getByTestId("phase-card-facts")).toHaveText(text.line);
      await runSeal.getByTestId("phase-card-open").focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("#semev-verified")).toBeFocused();
      await expect(page.getByTestId("semev-section-verified")).toBeVisible();
    }
    expect(errors).toEqual([]);
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
});

// An audit that did not finish leads with its coverage (CF5): the coverage section stands under the verdict, before the
// list of the other sections, and the Trace card opens it.
test("an unfinished review shows its coverage under the verdict, and the Trace card opens it", async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = createFixture();
  let server: UiServer | null = null;
  const coverage = {
    runs: [], units: { examined: 3, total: 8 }, files: { read: 2, due: 5 }, gaps: 1, stopped: true, unfinished: true,
    absent: [{ path: "vendor/lib", kind: "submodule", methods: ["insecure-defaults"], unfinished: ["insecure-defaults"] }], absentMore: 0, notRun: [],
  };
  const unfinished = {
    ...evidence,
    sections: { ...evidence.sections, coverage },
    phases: { ...evidence.phases, trace: [{ mascot: "trace", key: "semev_coverage_units", count: 3, of: 8 }] },
  };
  await fakeRun(page, unfinished);
  try {
    server = await startServer(fixture);
    const base = await openApp(page, server);
    await language(page, base, "en");
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${base}#/semantic/results/${RUN}`);
    const lead = page.getByTestId("semev-section-coverage");
    await expect(lead).toBeVisible();
    await expect(lead.getByTestId("semev-coverage-unfinished")).toContainText("3 of 8");
    await expect(page.getByTestId("semev-sections").getByTestId("semev-section-coverage")).toHaveCount(0);
    await expect(page.getByTestId("semev-sections").getByTestId("semev-section-verified")).toBeVisible();
    const order = await page.evaluate(() => {
      const coverageBlock = document.querySelector('[data-testid="semev-section-coverage"]');
      const list = document.querySelector('[data-testid="semev-sections"]');
      return coverageBlock && list ? Boolean(coverageBlock.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING) : null;
    });
    expect(order, "the coverage comes before the other sections").toBe(true);
    const trace = page.getByTestId("semantic-mascots").locator('li[data-mascot="trace"]').getByTestId("phase-card-open");
    await trace.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#semev-coverage")).toBeFocused();
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
});
