import { expect, test, type Page } from "@playwright/test";
import { createFixture, openApp, startServer, type UiServer } from "./support";

// History marks the validations that are runs of a sequence of gates, with a link to the sequence overview (audit
// C-012): the overview is where the advance and the transition decision live, and History is the list a person comes
// back to. The mark is a shortcut: a failed lookup leaves the list as it was. The server's answers are scripted.

const SEQ_RUN = "run_20261126T100000Z_0c0c0c01";
const WAITING_RUN = "run_20261126T110000Z_0c0c0c02";
const PLAIN_RUN = "run_20261126T120000Z_0c0c0c03";
const SEQ_ID = "seq_20261126T100000Z_0d0d0d01";
const WAITING_SEQ_ID = "seq_20261126T110000Z_0d0d0d02";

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

const row = (runId: string, startedAt: string) => ({
  runId, startedAt, durationMs: 1000, decision: "passed", complete: true, partial: false, reduced: false, unfinished: false,
  baseline: false, preserved: false, profile: "balanced", scope: null, commit: null,
  findings: { total: 0, active: 0, blocking: 0, informational: 0, review: 0 }, severities: [], categories: [], components: ["root"],
});

const history = {
  runs: [row(PLAIN_RUN, "2026-11-26T12:00:00.000Z"), row(WAITING_RUN, "2026-11-26T11:00:00.000Z"), row(SEQ_RUN, "2026-11-26T10:00:00.000Z")],
  page: { offset: 0, limit: 50, total: 3, unfilteredTotal: 3 },
  filters: { severities: [], categories: [], components: ["root"] },
};

const sequence = (sequenceId: string, status: string, runId: string) => ({
  sequenceId, lifecycle: status === "awaiting-advancement" ? "waiting" : "finished", live: false,
  record: { status, selectedGates: ["quality", "semantic"], runs: [{ gate: "quality", runId }] },
});

test("History marks the runs of a sequence with a link to the sequence, and says when it waits for the person", async ({ page }) => {
  await withApp(page, async (base) => {
    await page.route((url) => url.pathname === "/api/history", (route) => route.fulfill({ json: history }));
    let asked = "";
    await page.route((url) => url.pathname === "/api/sequences", (route) => {
      asked = new URL(route.request().url()).search;
      return route.fulfill({ json: { schemaVersion: 1, status: "OK", sequences: [sequence(WAITING_SEQ_ID, "awaiting-advancement", WAITING_RUN), sequence(SEQ_ID, "completed", SEQ_RUN)] } });
    });
    await page.goto(`${base}#/validations`);

    const done = page.locator(`tr[data-run="${SEQ_RUN}"]`).getByTestId("history-sequence");
    await expect(done).toHaveAttribute("href", `#/sequence/${SEQ_ID}`);
    await expect(done).toHaveAttribute("data-waiting", "false");
    await expect(done).toHaveText("Sequência de gates");

    const waiting = page.locator(`tr[data-run="${WAITING_RUN}"]`).getByTestId("history-sequence");
    await expect(waiting).toHaveAttribute("href", `#/sequence/${WAITING_SEQ_ID}`);
    await expect(waiting).toHaveAttribute("data-waiting", "true");
    await expect(waiting).toHaveText("Sequência esperando você");

    // A validation that was started alone has no mark.
    await expect(page.locator(`tr[data-run="${PLAIN_RUN}"]`)).toBeVisible();
    await expect(page.locator(`tr[data-run="${PLAIN_RUN}"]`).getByTestId("history-sequence")).toHaveCount(0);
    // The same lookup as the banner of the run and result screens.
    expect(asked).toBe("?limit=200");

    await waiting.click();
    await expect(page).toHaveURL(new RegExp(`#/sequence/${WAITING_SEQ_ID}$`));
  });
});

test("History lists the validations without marks when the sequences cannot be read", async ({ page }) => {
  await withApp(page, async (base) => {
    await page.route((url) => url.pathname === "/api/history", (route) => route.fulfill({ json: history }));
    let asked = 0;
    await page.route((url) => url.pathname === "/api/sequences", (route) => {
      asked += 1;
      return route.fulfill({ status: 500, json: { status: "ERROR", code: "INTERNAL", message: "boom", fix: null } });
    });
    await page.goto(`${base}#/validations`);
    await expect(page.locator("tr[data-run]")).toHaveCount(3);
    await expect.poll(() => asked).toBeGreaterThan(0);
    await expect(page.getByTestId("history-sequence")).toHaveCount(0);
    // The failed lookup is silent: the list shows no error.
    await expect(page.getByText("boom")).toHaveCount(0);
    await expect(page.locator(`tr[data-run="${SEQ_RUN}"]`).getByRole("link", { name: /Abrir/ })).toHaveAttribute("href", `#/validations/result/${SEQ_RUN}`);
  });
});
