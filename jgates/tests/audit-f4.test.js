import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { applyWaivers, parseWaiverFlag, parseWaivers } from "../dist/core/results/waivers.js";
import { prepareAdd } from "../dist/core/waiver-file/index.js";

const invalidDates = [
  "2026-13-01",
  "2026-12-32",
  "2026-02-30",
  "2026-12-01oops",
  "2026-1-1",
  "2026-02-29",
  "0000-01-01",
];
const reason = "Accepted for this occurrence";
const finding = {
  stageId: "scan",
  tool: "scanner",
  ruleId: "scan.risky",
  fingerprint: "jgf1:" + "ab".repeat(16),
  location: { path: "src/app.js", line: 10 },
  blocking: true,
  waived: false,
};
const stage = { id: "scan", state: "completed", blockingViolations: 1 };
const projectDir = fileURLToPath(new URL(".", import.meta.url));
const beforeLeapDay = new Date("2024-02-28T12:00:00Z");

function flagWithExpiry(expires) {
  return parseWaiverFlag(`rule=${finding.ruleId};reason=${reason};expires=${expires}`);
}

function prepareWithExpiry(until) {
  return prepareAdd(projectDir, {
    result: { findings: [finding] },
    findings: [finding.fingerprint],
    until,
    reason,
    now: beforeLeapDay,
  });
}

function applyAt(waiver, time) {
  return applyWaivers([finding], [stage], [waiver], new Date(time));
}

function assertExpired(waiver, time, source) {
  const applied = applyAt(waiver, time);
  assert.equal(applied.findings[0].blocking, true);
  assert.equal(applied.findings[0].waived, false);
  assert.equal(applied.stages[0].blockingViolations, 1);
  assert.equal(applied.record.count, 0);
  assert.equal(applied.record.findings, 0);
  assert.deepEqual(applied.record.applied, []);
  assert.deepEqual(
    applied.record.expired.map(({ expires, findings, source }) => ({ expires, findings, source })),
    [{ expires: waiver.expires, findings: 0, source }],
  );
}

for (const expires of invalidDates) {
  test(`46: --waiver refuses expiry ${expires}`, () => {
    assert.deepEqual(flagWithExpiry(expires), { problem: "expires must be a date YYYY-MM-DD" });
  });

  test(`46: stored expiry ${expires} leaves the finding blocking`, () => {
    const entry = { rule: finding.ruleId, reason, expires };
    const parsed = parseWaivers({ waivers: [entry] });
    assert.deepEqual(parsed.waivers, [entry]);
    // Use an instant before any rollover, including JavaScript's mapping of year 0 to 1900.
    assertExpired(parsed.waivers[0], "1899-12-31T00:00:00Z", "project");
  });

  test(`46: prepareAdd refuses expiry ${expires}`, () => {
    assert.deepEqual(prepareWithExpiry(expires), {
      ok: false,
      code: "WAIVER_UNTIL_INVALID",
      message: `"${expires}" is not a date (YYYY-MM-DD)`,
      details: { until: expires },
    });
  });
}

test("46: stored waivers report every invalid expiry and preserve each original value", () => {
  const valid = { rule: finding.ruleId, reason, created: "2024-02-28", expires: "2024-02-29" };
  const entries = [valid, ...invalidDates.map((expires) => ({ rule: finding.ruleId, reason, expires }))];
  const { waivers, problem } = parseWaivers({ waivers: entries });
  assert.deepEqual(waivers, entries);
  assert.equal(typeof problem, "string");
  for (const [index, expires] of invalidDates.entries()) {
    const message = `waiver ${index + 2}: expires "${expires}" is not a date YYYY-MM-DD`;
    assert.ok(problem.includes(message), `Missing diagnostic: ${message}`);
  }
});

test("46: --waiver accepts a trimmed leap-day expiry", () => {
  assert.deepEqual(flagWithExpiry(" 2024-02-29 "), {
    waiver: { rule: finding.ruleId, reason, expires: "2024-02-29", source: "flag" },
  });
});

test("46: prepareAdd accepts a trimmed leap-day expiry and keeps the creation date", () => {
  const prepared = prepareWithExpiry(" 2024-02-29 ");
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.equal(prepared.entries.length, 1);
  assert.equal(prepared.entries[0].created, "2024-02-28");
  assert.equal(prepared.entries[0].expires, "2024-02-29");
});

test("46: stored leap-day expiry remains valid on its named day", () => {
  const entry = { rule: finding.ruleId, reason, created: "2024-02-28", expires: "2024-02-29" };
  const parsed = parseWaivers([entry]);
  assert.equal(parsed.problem, undefined);
  assert.deepEqual(parsed.waivers, [entry]);
  assert.equal(applyAt(parsed.waivers[0], "2024-02-29T12:00:00Z").record.findings, 1);
});

test("46: a stored expiry accepts surrounding whitespace", () => {
  const parsed = parseWaivers([{ rule: finding.ruleId, reason, expires: " 2026-12-01 " }]);
  assert.equal(parsed.problem, undefined);
  assert.equal(parsed.waivers.length, 1);
  assert.equal(applyAt(parsed.waivers[0], "2026-12-01T12:00:00Z").record.findings, 1);
});

function assertUtcDayBoundary(waiver, source) {
  for (const time of ["2026-12-01T23:59:59Z", "2026-12-01T23:59:59.999Z"]) {
    const applied = applyAt(waiver, time);
    assert.equal(applied.findings[0].waived, true);
    assert.equal(applied.findings[0].blocking, false);
    assert.equal(applied.findings[0].waiverReason, reason);
    assert.equal(applied.findings[0].waiverSource, source);
    assert.equal(applied.stages[0].blockingViolations, 0);
    assert.equal(applied.record.count, 1);
    assert.equal(applied.record.findings, 1);
    assert.deepEqual(applied.record.expired, []);
  }
  assertExpired(waiver, "2026-12-02T00:00:00Z", source);
}

test("46: a --waiver expiry includes the last millisecond of the named UTC day", () => {
  const parsed = flagWithExpiry("2026-12-01");
  assert.ok(parsed.waiver, parsed.problem);
  assertUtcDayBoundary(parsed.waiver, "flag");
});

for (const key of ["expires", "expiresAt"]) {
  test(`46: a stored ${key} includes the last millisecond of the named UTC day`, () => {
    const parsed = parseWaivers({ waivers: [{ rule: finding.ruleId, reason, [key]: "2026-12-01" }] });
    assert.equal(parsed.problem, undefined);
    assert.deepEqual(parsed.waivers, [{ rule: finding.ruleId, reason, expires: "2026-12-01" }]);
    assertUtcDayBoundary(parsed.waivers[0], "project");
  });
}
