import { expect, test, type Page, type Route } from "@playwright/test";
import { createGateFixture, openApp, startGateServer, type GateFixture, type UiServer } from "./support";

// The AI review flow starts what was shown, always offers a next action, and its history and reports show everything:
// the setup attaches the Quality run it displayed and shows the cost of the whole selection; the reproduction dialog
// honours zero eligible findings; a stopped review says why it cannot be resumed and offers a new review; an
// interrupted review says so; a review of a queue leads back to the queue; the ASVS link keeps the recorded Quality run
// and level; the history pages; the phase cards of a final report never count a missing snapshot as done. The answers
// the server would give for stored runs are put into the routes here: no model is asked anything.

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

const RUN = "sem_20261120T100000Z_feed0001";
const QUEUE = "sem_20261120T090000Z_feed0000";
const QUALITY = "run_20261119T100000Z_abcdef01";

/** The report of GET /api/semantic/runs/:id/report for a stored review, with what a case changes. */
function report(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: RUN,
    lifecycle: "settled",
    decision: "cancelled",
    complete: false,
    partial: false,
    reviewState: null,
    code: null,
    focus: null,
    reason: null,
    explanation: null,
    summary: null,
    purpose: null,
    rigor: "standard",
    methods: ["general-review"],
    provider: "mock",
    model: "scripted-model",
    mode: "full",
    units: { examinedNow: [], reused: [], unresolved: [], outOfScope: [], withFindings: [] },
    scope: { subjects: 2, toExamine: 2, covered: 0, repositoryFiles: 2, claim: null, completion: 0, repositoryCoverage: 0, inheritedCoverage: null },
    investigation: null,
    findings: [],
    asvsReview: null,
    dependencyDeployment: null,
    reproduction: { reproduces: null, counts: { confirmed: 0, attempted: 0, none: 0 }, runs: [] },
    reproducible: true,
    resumedFrom: null,
    confirmation: { confirmed: 0, "needs-validation": 0, rejected: 0 },
    severity: {},
    usage: { calls: 0, durationMs: null, cost: null, tokens: null, budget: null },
    resume: { available: false, code: "RESUME_RUN_COMPLETE" },
    selection: null,
    ...patch,
  };
}

const SNAPSHOT = { schemaVersion: 1, runId: RUN, running: false, cancelled: false, mascots: [] };

/** Serves the stored review's report (and what its screen asks around it) from `answer`. */
async function serveReport(page: Page, answer: Record<string, unknown>): Promise<void> {
  await page.route(`**/api/semantic/runs/${RUN}/report`, (route) => route.fulfill({ json: { schemaVersion: 1, status: "OK", gate: "semantic", report: answer, mascots: SNAPSHOT } }));
  await page.route("**/api/semantic/active", (route) => route.fulfill({ json: { schemaVersion: 1, status: "OK", gate: "semantic", active: null } }));
  await page.route("**/api/environment/state*", (route) => route.fulfill({ json: { schemaVersion: 1, status: "OK", ready: true, notReady: [], reasons: [], sections: {} } }));
}

test("the setup attaches the Quality run it displayed, previews it, and shows the cost of every review of the selection (G-011, C-027)", async ({ page }) => {
  await withGates(page, async ({ base }) => {
    // The newest Quality run the options name; the preview of a run that does not exist here is answered as found.
    await page.route("**/api/semantic/options*", async (route: Route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, latestQualityRun: QUALITY } });
    });
    const previews: Array<Record<string, unknown>> = [];
    await page.route("**/api/semantic/scope/preview", async (route: Route) => {
      const asked = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
      previews.push(asked);
      const { quality: _quality, ...rest } = asked;
      const response = await route.fetch({ postData: JSON.stringify(rest) });
      const body = await response.json();
      const first = body.methods[0];
      // Two methods: each runs as its own review with the same budget.
      await route.fulfill({ response, json: { ...body, quality: asked.quality ?? null, methods: [first, { ...first, id: "security-audit", title: "Security audit" }] } });
    });
    const started: Array<Record<string, unknown>> = [];
    await page.route("**/api/semantic/runs", async (route: Route) => {
      if (route.request().method() !== "POST") return route.continue();
      started.push(JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>);
      return route.fulfill({ status: 202, json: { schemaVersion: 1, status: "OK", gate: "semantic", run: { runId: RUN, lifecycle: "running" }, selection: null, methods: [] } });
    });

    await page.goto(`${base}#/semantic/setup?step=choices`);
    const attach = page.getByTestId("semsetup-attach-quality");
    await expect(attach).toBeVisible({ timeout: 60_000 });
    await expect(attach.locator("xpath=..")).toContainText(QUALITY);
    await attach.check();
    await page.getByTestId("semsetup-show-preview").click();
    await expect(page.getByTestId("semsetup-preview")).toBeVisible({ timeout: 60_000 });
    expect(previews.at(-1)?.quality).toBe(QUALITY);
    await expect(page.getByTestId("semsetup-quality")).toContainText(QUALITY);

    // The ceiling of pressing Start: the total of the two reviews, with the figure of one.
    const calls = page.getByTestId("semsetup-calls");
    const each = Number(await calls.getAttribute("data-each"));
    expect(each).toBeGreaterThan(0);
    await expect(calls).toHaveAttribute("data-total", String(each * 2));
    await expect(calls).toContainText(String(each * 2));
    await expect(page.getByTestId("semsetup-budget-each")).toBeVisible();

    await page.getByTestId("semsetup-start").click();
    await expect.poll(() => started.length).toBe(1);
    // The ID that was displayed, never "latest".
    expect(started[0]?.quality).toBe(QUALITY);
  });
});

test("the reproduction dialog shows zero eligible findings with the reason, and Start stays off (G-016)", async ({ page }) => {
  await withGates(page, async ({ base }) => {
    const finding = { severity: "important", confirmation: "needs-validation", recordedConfirmation: "needs-validation", category: "injection", message: "SQL built from input: detail", path: "src/core/a.js", line: 1, candidateId: "C1", reproducible: { runner: "node:test", code: null }, reproduction: { state: "none", reason: null, detail: null, reproductionRunId: null, record: null, proposal: null } };
    await serveReport(page, report({ decision: "failed", complete: true, findings: [finding], confirmation: { confirmed: 0, "needs-validation": 1, rejected: 0 } }));
    await page.route("**/api/semantic/plan?*", (route) =>
      route.fulfill({
        json: {
          schemaVersion: 1,
          status: "OK",
          plan: {
            reproduction: { seedRun: RUN, findingsToTry: 0, budget: { maxCalls: 24 }, execution: { network: "none" } },
            blockers: [],
            methods: [{ id: "confirm-by-reproduction", applicability: { state: "not-applicable", code: "REPRODUCTION_NO_NEEDS_VALIDATION", reason: "no needs-validation finding can be reproduced" } }],
          },
        },
      }),
    );
    await page.goto(`${base}#/semantic/results/${RUN}`);
    const tryIt = page.locator('[data-testid="repro-cell"][data-candidate="C1"]').getByTestId("repro-try");
    await expect(tryIt).toBeEnabled({ timeout: 60_000 });
    await tryIt.click();
    const confirm = page.getByTestId("repro-confirm");
    await expect(confirm.getByTestId("repro-cost-findings")).toHaveAttribute("data-count", "0");
    await expect(confirm.getByTestId("repro-nothing")).toBeVisible();
    await expect(confirm.getByTestId("repro-confirm-start")).toBeDisabled();
  });
});

test("a stopped review that cannot be resumed says why and offers a new review with its methods (C-025)", async ({ page }) => {
  await withGates(page, async ({ base }) => {
    const message = `The run ${RUN} cannot be resumed: none of its stages completed.`;
    await serveReport(page, report({ resume: { available: false, code: "RESUME_NOTHING_COMPLETED", message, fix: "Start a new review instead." }, methods: ["security-audit"] }));
    await page.goto(`${base}#/semantic/results/${RUN}`);
    const refused = page.getByTestId("semres-resume-refused");
    await expect(refused).toBeVisible({ timeout: 60_000 });
    await expect(refused).toHaveAttribute("data-code", "RESUME_NOTHING_COMPLETED");
    await expect(refused).toContainText(message);
    await refused.getByTestId("semres-new-review").click();
    await expect.poll(() => new URL(page.url()).hash).toMatch(/^#\/semantic\/setup\?step=choices/);
    // The new review starts from the methods of the one that stopped.
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("jgates.semantic.choices") ?? "{}").methods)).toEqual(["security-audit"]);
  });
});

test("a review whose process died opens as interrupted, never as a blank state (C-026)", async ({ page }) => {
  await withGates(page, async ({ base }) => {
    await serveReport(page, report({ lifecycle: "interrupted", decision: null, partial: true, resume: { available: false, code: "RESUME_RUN_ACTIVE" } }));
    await page.goto(`${base}#/semantic/results/${RUN}`);
    await expect(page.getByTestId("semantic-results")).toHaveAttribute("data-lifecycle", "interrupted", { timeout: 60_000 });
    await expect(page.getByTestId("semres-interrupted")).toBeVisible();
    await expect(page.getByTestId("semres-verdict-interrupted")).toBeVisible();
  });
});

test("a review of a queue leads back to the queue, its steps lead to its own run, and the ASVS link keeps its Quality run and level (C-024, C-003, G-015)", async ({ page }) => {
  await withGates(page, async ({ base }) => {
    const asvsReview = { asvsVersion: "5.0.0", level: 2, qualityRun: QUALITY, hasLedger: true, examined: [], notExaminable: [] };
    await serveReport(page, report({ decision: "passed", complete: true, selection: QUEUE, asvsReview, methods: ["asvs-review"] }));
    await page.goto(`${base}#/semantic/results/${RUN}`);
    await expect(page.getByTestId("semres-queue-link")).toHaveAttribute("href", `#/semantic/selections/${QUEUE}`, { timeout: 60_000 });
    const asvs = new URLSearchParams((await page.getByTestId("asvs-link").getAttribute("href"))?.split("?")[1] ?? "");
    expect([asvs.get("semanticRun"), asvs.get("run"), asvs.get("level")]).toEqual([RUN, QUALITY, "2"]);
    // The preparation steps prepare the next review, so they are not links here; the run step is this review's run.
    const steps = page.locator("nav.flow-steps");
    for (const id of ["who", "what", "methods", "preview"]) await expect(steps.locator(`[data-step="${id}"] a`)).toHaveCount(0);
    await expect(steps.locator('[data-step="run"] a')).toHaveAttribute("href", `#/semantic/runs/${RUN}`);
  });
});

test("the history names the queue of each review, says when it shows only part, and loads the older reviews (G-060, G-014)", async ({ page }) => {
  await withGates(page, async ({ base }) => {
    const row = (runId: string, selection: string | null) => ({ runId, startedAt: "2026-11-20T10:00:00.000Z", finishedAt: null, decision: "passed", complete: true, partial: false, lifecycle: "settled", cancelRequested: false, provider: "mock", model: "scripted-model", reviewState: "completed", methods: ["general-review"], selection });
    const older = "sem_20261101T100000Z_feed0009";
    await page.route("**/api/semantic/runs?*", (route) => {
      const offset = new URL(route.request().url()).searchParams.get("offset");
      const body = offset ? { runs: [row(older, null)], total: 3, offset: 2, nextOffset: null } : { runs: [row(RUN, QUEUE), row(QUEUE, QUEUE)], total: 3, offset: 0, nextOffset: 2 };
      return route.fulfill({ json: { schemaVersion: 1, status: "OK", gate: "semantic", ...body } });
    });
    await page.goto(`${base}#/semantic`);
    await expect(page.locator(`tr[data-run="${RUN}"]`).getByTestId("semhist-queue")).toHaveAttribute("href", `#/semantic/selections/${QUEUE}`, { timeout: 60_000 });
    await expect(page.getByTestId("semhist-shown")).toContainText("3");
    await page.getByTestId("semhist-load-more").click();
    await expect(page.locator(`tr[data-run="${older}"]`)).toBeVisible();
    await expect(page.locator(`tr[data-run="${older}"]`).getByTestId("semhist-queue")).toHaveCount(0);
    // Everything is listed: no notice and no button any more.
    await expect(page.getByTestId("semhist-more")).toHaveCount(0);
  });
});

test("a phase whose snapshot could not be read is unknown in the final report, never done (G-017)", async ({ page }) => {
  await withGates(page, async ({ base }) => {
    const second = "sem_20261120T090001Z_feed0002";
    const entry = (runId: string, method: string) => ({ method, runId, state: "passed", progress: { done: 2, total: 2 }, summary: null, reason: null, findings: 0 });
    await page.route(`**/api/semantic/selections/${QUEUE}`, (route) =>
      route.fulfill({ json: { schemaVersion: 1, status: "OK", gate: "semantic", selection: { selectionId: QUEUE, createdAt: "2026-11-20T09:00:00.000Z", total: 2, done: 2, current: null, live: false, stopped: null, entries: [entry(QUEUE, "general-review"), entry(second, "security-audit")] } } }),
    );
    const review = (runId: string, method: string) => ({ method, runId, state: "passed", complete: true, explanation: null, reason: null, findings: 0, calls: 1, durationMs: 1000 });
    const counts = { waiting: 0, running: 0, passed: 2, failed: 0, incomplete: 0, invalid: 0, cancelled: 0, "not-applicable": 0, "not-run": 0 };
    await page.route(`**/api/semantic/selections/${QUEUE}/final-report`, (route) =>
      route.fulfill({ json: { schemaVersion: 1, status: "OK", gate: "semantic", report: { schemaVersion: 1, kind: "selection", id: QUEUE, startedAt: null, finishedAt: null, live: false, workspace: { name: null }, provider: "mock", model: "scripted-model", rigor: "standard", scope: "full", counts, records: 0, findings: [], reviews: [review(QUEUE, "general-review"), review(second, "security-audit")], usage: { calls: 2, durationMs: 2000 } } } }),
    );
    // The first review answers with every phase done; the second one's snapshot fails.
    const done = ["atlas", "trace", "verdict", "fit", "seal", "folio"].map((mascot) => ({ mascot, state: "done", stages: [], progress: null }));
    await page.route(`**/api/semantic/runs/${QUEUE}/mascots`, (route) => route.fulfill({ json: { schemaVersion: 1, status: "OK", gate: "semantic", runId: QUEUE, lifecycle: "settled", mascots: { ...SNAPSHOT, runId: QUEUE, mascots: done } } }));
    await page.route(`**/api/semantic/runs/${second}/mascots`, (route) => route.fulfill({ status: 500, json: { status: "ERROR", code: "BOOM", message: "boom" } }));
    await page.route("**/api/semantic/active", (route) => route.fulfill({ json: { schemaVersion: 1, status: "OK", gate: "semantic", active: null } }));
    await page.goto(`${base}#/semantic/selections/${QUEUE}`);
    const phases = page.getByTestId("semfin-phases");
    await expect(phases).toBeVisible({ timeout: 60_000 });
    await expect(phases.locator('li[data-state="unknown"]')).toHaveCount(6);
    await expect(phases.locator('li[data-state="done"]')).toHaveCount(0);
  });
});

test("the method list of a new review has no confirm-by-reproduction, and Saved settings never lists unsaved choices (C-028, C-030)", async ({ page }) => {
  await withGates(page, async ({ base }) => {
    await page.goto(`${base}#/semantic/config`);
    await expect(page.getByTestId("semcfg-methods").locator("[data-method]").first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("semcfg-methods").locator('[data-method="confirm-by-reproduction"]')).toHaveCount(0);
    // The kept methods are in the run-only card, and ticking a box does not change them until Keep.
    await expect(page.getByTestId("semcfg-saved").getByTestId("semcfg-modules")).toHaveCount(0);
    const kept = page.getByTestId("semcfg-run-only").getByTestId("semcfg-modules");
    const before = await kept.textContent();
    await page.getByTestId("semcfg-select-all").click();
    await expect(kept).toHaveText(before ?? "");
  });
});
