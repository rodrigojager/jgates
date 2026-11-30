// Metrics of a result: unit, numerator and denominator when they apply, component, scope and origin. Percentages are
// never added up without weighting, so each metric stands alone with the numbers it came from.
import type { ResultFinding, ResultMetric } from "../run/types.js";

export function validateRatioCounts(numerator: number, denominator: number): string | null {
  if (!Number.isInteger(numerator) || numerator < 0 || !Number.isInteger(denominator) || denominator < 0) {
    return `counts must be finite non-negative integers (covered ${numerator}, total ${denominator})`;
  }
  if (numerator > denominator) return `covered ${numerator} is larger than total ${denominator}`;
  return null;
}

export type RatioLimit = { percent: number; direction: "atLeast" | "atMost" };
export type RatioCheck =
  | { status: "invalid"; problem: string }
  | { status: "unmeasured" }
  | { status: "measured"; numerator: number; denominator: number; percent: number; meets: boolean | null };

/** Display a validated ratio with a positive denominator, preserving both endpoints. */
export function displayPercent(numerator: number, denominator: number): number {
  if (denominator === 0) throw new RangeError("the ratio denominator is zero");
  if (numerator === denominator) return 100;
  if (numerator === 0) return 0;
  const total = BigInt(denominator);
  const rounded = Number((BigInt(numerator) * 20_000n + total) / (2n * total));
  return Math.min(9_999, Math.max(1, rounded)) / 100;
}

export function compareRatio(numerator: number, denominator: number, limit: RatioLimit | null): RatioCheck {
  const problem = validateRatioCounts(numerator, denominator);
  if (problem !== null) return { status: "invalid", problem };
  if (denominator === 0) return { status: "unmeasured" };
  let meets: boolean | null = null;
  if (limit !== null) {
    if (!Number.isFinite(limit.percent)) return { status: "invalid", problem: "the ratio limit must be finite" };
    // Use the configured decimal digits, including numbers serialized in scientific notation.
    const [mantissa = "", exponent = "0"] = String(limit.percent).split("e");
    const [whole = "", fraction = ""] = mantissa.split(".");
    const places = fraction.length - Number(exponent);
    const left = 100n * BigInt(numerator) * 10n ** BigInt(Math.max(0, places));
    const right = BigInt(whole + fraction) * BigInt(denominator) * 10n ** BigInt(Math.max(0, -places));
    meets = limit.direction === "atLeast" ? left >= right : left <= right;
  }
  return { status: "measured", numerator, denominator, percent: displayPercent(numerator, denominator), meets };
}

export function ratioMetric(m: Omit<ResultMetric, "value" | "unit"> & { numerator: number; denominator: number; unit?: "percent" | "ratio" }): ResultMetric {
  const problem = validateRatioCounts(m.numerator, m.denominator);
  if (problem !== null || m.denominator === 0) throw new RangeError(problem ?? "the ratio denominator is zero");
  const unit = m.unit ?? "percent";
  return { ...m, unit, value: unit === "percent" ? displayPercent(m.numerator, m.denominator) : m.numerator / m.denominator };
}

/** Counts every run gets: findings in total, not waived and blocking. */
export function findingMetrics(findings: ResultFinding[], scope: string): ResultMetric[] {
  const count = (id: string, label: string, n: number): ResultMetric => ({ id, label, unit: "count", value: n, scope, origin: "jgates" });
  return [
    count("findings.total", "Findings", findings.length),
    count("findings.active", "Findings not waived", findings.filter((f) => !f.waived).length),
    count("findings.blocking", "Blocking findings", findings.filter((f) => f.blocking).length),
  ];
}
