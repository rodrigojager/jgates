import { expect, test, type Page } from "@playwright/test";
import { createFixture, openApp, startServer, type UiServer } from "./support";

// Stopping and following work always has a working control (audit R-06): Cancel of a run followed by its stored run ID
// works or is not offered (and says who owns the run), a failed stop gives Cancel back, a sequence that waits for the
// advance or was interrupted can be cancelled, a polling error on the sequence keeps the last record with a retry, and a
// result of a sequence leads back to it. The server's answers are scripted per test (page.route); the cancel by pid is
// proven against a real process in jgates/tests/run-control.test.js.

const RUN_ID = "run_20261126T100000Z_0c0c0c01";
const SEQ_ID = "seq_20261126T100000Z_0d0d0d01";

async function withApp(page: Page, body: (base: string) => Promise<void>) {
  const fixture = createFixture();
  let server: UiServer | null = null;
  try {
    server = await startServer(fixture);
    await body(await openApp(page, server));
  } finally {
    await server?.stop();
    fixture.cleanup();
  }
}

const progress = (control: Record<string, unknown> | null) => ({
  schemaVersion: 1, status: "OK", runId: RUN_ID, run: null, steps: [], mascots: null, events: [], cursor: 0,
  done: false, orphan: false, cancelRequested: false, control,
  liveness: { alive: true, beatAt: new Date().toISOString(), checkedAt: new Date().toISOString() }, activity: null, result: null,
});

const sequence = (lifecycle: string, status: string) => ({
  schemaVersion: 1, status: "OK",
  sequence: {
    sequenceId: SEQ_ID, lifecycle, live: lifecycle === "running",
    record: { status, selectedGates: ["quality", "semantic"], runs: [{ gate: "quality", runId: RUN_ID }] },
    details: { quality: { runId: RUN_ID, decision: "passed", complete: true, reduced: false }, semantic: null, assessment: null, coverage: null, timeline: [] },
  },
});

test("a run followed by its run ID offers a Cancel that works, and a failed stop gives the button back", async ({ page }) => {
  await withApp(page, async (base) => {
    await page.route((url) => url.pathname === `/api/runs/${RUN_ID}/progress`, (route) => route.fulfill({ json: progress({ cancel: "process", sequenceId: null, pid: 4242, owner: null }) }));
    let posts = 0;
    await page.route((url) => url.pathname === `/api/runs/${RUN_ID}/cancel`, (route) => {
      posts += 1;
      // The first stop fails (a passing server error); the second is accepted.
      return posts === 1
        ? route.fulfill({ status: 500, json: { status: "ERROR", code: "INTERNAL", message: "boom", fix: null } })
        : route.fulfill({ status: 202, json: { status: "OK", message: "ok", runId: RUN_ID, control: { cancel: "process", sequenceId: null, pid: 4242, owner: null } } });
    });
    await page.goto(`${base}#/runs/${RUN_ID}`);
    const button = page.getByTestId("run-cancel");
    await expect(button).toBeEnabled();
    await button.click();
    // G-008: after the failure the button is usable again and the error is the stop's own (no reconnect involved).
    await expect(page.getByRole("alert").filter({ hasText: "boom" })).toBeVisible();
    await expect(button).toBeEnabled();
    await button.click();
    await expect.poll(() => posts).toBe(2);
    await expect(button).toBeDisabled();
  });
});

test("a run nobody here may stop shows no Cancel and says who owns it; a run of a sequence says Cancel stops the sequence", async ({ page }) => {
  await withApp(page, async (base) => {
    let control: Record<string, unknown> = { cancel: "none", sequenceId: null, pid: 777, owner: "other-user" };
    await page.route((url) => url.pathname === `/api/runs/${RUN_ID}/progress`, (route) => route.fulfill({ json: progress(control) }));
    await page.goto(`${base}#/runs/${RUN_ID}`);
    await expect(page.getByTestId("run-cancel-unavailable")).toContainText("777");
    await expect(page.getByTestId("run-cancel")).toHaveCount(0);

    control = { cancel: "sequence", sequenceId: SEQ_ID, pid: null, owner: null };
    await expect(page.getByTestId("run-cancel")).toBeVisible();
    await expect(page.getByTestId("run-cancel-hint").getByRole("link")).toHaveAttribute("href", `#/sequence/${SEQ_ID}`);
  });
});

test("a run whose process died shows no phase and no step as still at work, waiting or done", async ({ page }) => {
  await withApp(page, async (base) => {
    const event = (sequence: number, type: string, data: Record<string, unknown>) => ({ schemaVersion: 1, runId: RUN_ID, sequence, type, at: "2026-11-26T10:00:01.000Z", data });
    // It stopped in the middle of the second of three steps: no step-finished, no run-finished.
    const events = [
      event(1, "run-started", {}),
      event(2, "step-started", { step: "one", label: "One" }),
      event(3, "stage", { step: "one", stageId: "one", state: "completed" }),
      event(4, "step-finished", { step: "one", status: "succeeded", durationMs: 1000 }),
      event(5, "step-started", { step: "two", label: "Two" }),
    ];
    const steps = ["one", "two", "three"].map((id) => ({ id, label: id }));
    await page.route((url) => url.pathname === `/api/runs/${RUN_ID}/progress`, (route) =>
      route.fulfill({ json: { ...progress(null), steps, events, cursor: 5, done: true, orphan: true, liveness: { alive: false, beatAt: null, checkedAt: null } } }));
    await page.goto(`${base}#/runs/${RUN_ID}`);
    await expect(page.getByTestId("run-state")).toHaveAttribute("data-state", "crashed");
    await expect(page.locator('li[data-phase="checks"]')).toHaveAttribute("data-state", "cancelled");
    await expect(page.locator('tr[data-step="one"]')).toHaveAttribute("data-state", "completed");
    await expect(page.locator('tr[data-step="two"]')).toHaveAttribute("data-state", "cancelled");
    await expect(page.locator('tr[data-step="three"]')).toHaveAttribute("data-state", "cancelled");
    await expect(page.locator('tr[data-step="three"]')).toContainText("Não rodou");
  });
});

test("a sequence asked to stop says it is stopping and does not offer Cancel again", async ({ page }) => {
  await withApp(page, async (base) => {
    const running = sequence("running", "running");
    await page.route((url) => url.pathname === `/api/sequences/${SEQ_ID}`, (route) => route.fulfill({ json: { ...running, sequence: { ...running.sequence, cancelRequested: true } } }));
    await page.route((url) => url.pathname === `/api/sequences/${SEQ_ID}/mascots`, (route) => route.fulfill({ json: { semantic: null } }));
    await page.goto(`${base}#/sequence/${SEQ_ID}`);
    await expect(page.getByTestId("sequence-cancelling")).toBeVisible();
    await expect(page.getByTestId("sequence-cancel")).toBeDisabled();
  });
});

test("a sequence that waits for the advance can be cancelled from its screen", async ({ page }) => {
  await withApp(page, async (base) => {
    let state = sequence("waiting", "awaiting-advancement");
    let cancelled = false;
    await page.route((url) => url.pathname === `/api/sequences/${SEQ_ID}`, (route) => route.fulfill({ json: state }));
    await page.route((url) => url.pathname === `/api/sequences/${SEQ_ID}/mascots`, (route) => route.fulfill({ json: { semantic: null } }));
    await page.route((url) => url.pathname === `/api/sequences/${SEQ_ID}/cancel`, (route) => {
      cancelled = true;
      state = sequence("settled", "cancelled");
      return route.fulfill({ status: 202, json: { status: "OK", sequenceId: SEQ_ID, cancel: "settled", message: "ok" } });
    });
    await page.goto(`${base}#/sequence/${SEQ_ID}`);
    await expect(page.getByTestId("sequence-overview")).toHaveAttribute("data-lifecycle", "waiting");
    await expect(page.getByTestId("sequence-cancel-hint")).toBeVisible();
    await page.getByTestId("sequence-cancel").click();
    await expect.poll(() => cancelled).toBe(true);
    await expect(page.getByTestId("sequence-overview")).toHaveAttribute("data-status", "cancelled");
    await expect(page.getByTestId("sequence-cancel")).toHaveCount(0);
  });
});

test("an interrupted sequence offers Cancel too", async ({ page }) => {
  await withApp(page, async (base) => {
    await page.route((url) => url.pathname === `/api/sequences/${SEQ_ID}`, (route) => route.fulfill({ json: sequence("interrupted", "running") }));
    await page.route((url) => url.pathname === `/api/sequences/${SEQ_ID}/mascots`, (route) => route.fulfill({ json: { semantic: null } }));
    await page.goto(`${base}#/sequence/${SEQ_ID}`);
    await expect(page.getByTestId("sequence-overview")).toHaveAttribute("data-lifecycle", "interrupted");
    await expect(page.getByTestId("sequence-cancel")).toBeVisible();
  });
});

test("a polling error keeps the last record of a sequence on screen with a notice and a retry", async ({ page }) => {
  await withApp(page, async (base) => {
    let fail = false;
    await page.route((url) => url.pathname === `/api/sequences/${SEQ_ID}`, (route) =>
      fail ? route.fulfill({ status: 500, json: { status: "ERROR", code: "INTERNAL", message: "boom", fix: null } }) : route.fulfill({ json: sequence("running", "running") }));
    await page.route((url) => url.pathname === `/api/sequences/${SEQ_ID}/mascots`, (route) => route.fulfill({ json: { semantic: null } }));
    await page.goto(`${base}#/sequence/${SEQ_ID}`);
    await expect(page.getByTestId("sequence-overview")).toHaveAttribute("data-lifecycle", "running");
    fail = true;
    await expect(page.getByTestId("sequence-update-failed")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("sequence-overview")).toBeVisible();
    fail = false;
    await page.getByTestId("sequence-retry").click();
    await expect(page.getByTestId("sequence-update-failed")).toHaveCount(0);
    await expect(page.getByTestId("sequence-overview")).toHaveAttribute("data-lifecycle", "running");
  });
});

test("the result of a run of a sequence leads back to the sequence, and says when it waits for the advance", async ({ page }) => {
  await withApp(page, async (base) => {
    await page.route((url) => url.pathname === "/api/sequences", (route) =>
      route.fulfill({ json: { schemaVersion: 1, status: "OK", sequences: [sequence("waiting", "awaiting-advancement").sequence] } }));
    // The result itself does not matter here (and may fail to load): the way back to the sequence is there regardless.
    await page.route((url) => url.pathname === `/api/results/${RUN_ID}`, (route) => route.fulfill({ status: 500, json: { status: "ERROR", code: "INTERNAL", message: "boom", fix: null } }));
    await page.goto(`${base}#/validations/result/${RUN_ID}`);
    const banner = page.getByTestId("sequence-banner");
    await expect(banner).toHaveAttribute("data-status", "awaiting-advancement");
    await expect(banner.getByRole("link")).toHaveAttribute("href", `#/sequence/${SEQ_ID}`);
  });
});
