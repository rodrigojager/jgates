// Read archived findings and compare the evidence of two validation runs.
import fs from "node:fs";
import path from "node:path";
import { translator } from "../../i18n/index.js";
import type { BaselineComparison, ComparisonClassCounts, ComparisonDimension, ComparisonFindingClass, ResultFinding, RunResult } from "../run/types.js";
import { assignFingerprints, FINGERPRINT_PREFIX, findingGroupKey, normalizeFindingPath } from "./fingerprint.js";
import { isInformational, isReview } from "./wording.js";

const t = translator("baseline");
type ComparisonInput = Pick<RunResult, "findings" | "provenance" | "selection" | "reduced" | "partial" | "complete">;

function comparableFindings(findings: ResultFinding[]): ResultFinding[] {
  if (findings.every((f) => f.fingerprint?.startsWith(FINGERPRINT_PREFIX))) return findings;
  const normalized = assignFingerprints(findings);
  // Keep identities that were already recorded as v1.
  return normalized.map((f, i) => findings[i]!.fingerprint?.startsWith(FINGERPRINT_PREFIX) ? findings[i]! : f);
}

export function normalizeForComparison(result: RunResult): RunResult {
  return { ...result, findings: comparableFindings(result.findings ?? []) };
}

export function readComparableResult(runDir: string): RunResult | null {
  try {
    const result = JSON.parse(fs.readFileSync(path.join(runDir, "result.json"), "utf8")) as RunResult | null;
    if (!result || typeof result !== "object" || Array.isArray(result)) return null;
    return normalizeForComparison(result);
  } catch {
    return null;
  }
}

export function coverageOf(result: Pick<RunResult, "partial" | "complete">): "complete" | "incomplete" | "unfinished" {
  if (result.partial === true) return "unfinished";
  return result.complete === false ? "incomplete" : "complete";
}

const hashesOf = (r: Pick<RunResult, "provenance">): Record<string, string> => {
  const hashes = (r.provenance as { hashes?: Record<string, string> } | undefined)?.hashes;
  return hashes && typeof hashes === "object" ? hashes : {};
};

function dimensionOf(base?: string, head?: string): ComparisonDimension {
  if (!base || !head) return "unknown";
  return base === head ? "same" : "different";
}

function rulesDimension(base: Record<string, string>, head: Record<string, string>): ComparisonDimension {
  const dimensions = ["config", "templates", "tools", "nativeFiles"].map((key) => dimensionOf(base[key], head[key]));
  if (dimensions.includes("different")) return "different";
  return dimensions.includes("unknown") ? "unknown" : "same";
}

function scopeKey(selection: RunResult["selection"] | undefined): string | undefined {
  if (!selection?.scope && !selection?.request) return undefined;
  const request = selection.request ? { ...selection.request } : null;
  if (request) {
    for (const key of ["paths", "skip", "only"]) {
      const values = request[key];
      if (Array.isArray(values) && values.every((value) => typeof value === "string")) {
        request[key] = [...new Set(values.map(normalizeFindingPath))].sort();
      }
    }
  }
  return JSON.stringify([selection.scope ?? null, request]);
}

/** A dismissed Review finding stays out of the active counts. */
export function findingClass(finding: ResultFinding): ComparisonFindingClass | undefined {
  if (isInformational(finding)) return "informational";
  if (isReview(finding)) return "review";
  return finding.review === true ? undefined : "blocking";
}

function baselineFinding(f: ResultFinding): BaselineComparison["resolved"][number] {
  return {
    fingerprint: f.fingerprint!,
    ruleId: f.ruleId,
    tool: f.tool,
    ...(f.location?.path ? { path: f.location.path } : {}),
    ...(typeof f.location?.line === "number" ? { line: f.location.line } : {}),
    class: findingClass(f) ?? "review",
  };
}

export function classCountsOf(cmp: BaselineComparison): ComparisonClassCounts {
  const typed = cmp.resolved.every((item) => item.class !== undefined);
  const resolved = (kind: ComparisonFindingClass): number => cmp.resolved.filter((item) => item.class === kind).length;
  const informational = typed ? resolved("informational") : cmp.resolvedInformational ?? 0;
  const review = typed ? resolved("review") : cmp.resolvedReview ?? 0;
  return {
    blocking: { new: cmp.new, kept: cmp.kept, resolved: cmp.resolved.length - informational - review },
    informational: { new: cmp.newInformational ?? 0, kept: cmp.keptInformational ?? 0, resolved: informational },
    review: { new: cmp.newReview ?? 0, kept: cmp.keptReview ?? 0, resolved: review },
  };
}

export interface RunComparison {
  summary: BaselineComparison;
  added: ResultFinding[];
  kept: ResultFinding[];
  resolved: ResultFinding[];
  unverified: ResultFinding[];
}

export function compareRuns(base: ComparisonInput & Pick<RunResult, "runId">, head: ComparisonInput): RunComparison {
  const baseCoverage = coverageOf(base);
  const headCoverage = coverageOf(head);
  const baseHashes = hashesOf(base);
  const headHashes = hashesOf(head);
  const dimensions = {
    policy: dimensionOf(baseHashes.policy, headHashes.policy),
    rules: rulesDimension(baseHashes, headHashes),
    scope: dimensionOf(scopeKey(base.selection), scopeKey(head.selection)),
  };
  const codes: string[] = [];
  if (baseCoverage === "unfinished") codes.push("BASELINE_PARTIAL");
  if (headCoverage === "unfinished") codes.push("HEAD_PARTIAL");
  if (baseCoverage === "incomplete") codes.push("BASELINE_INCOMPLETE");
  if (headCoverage === "incomplete") codes.push("HEAD_INCOMPLETE");
  if (base.reduced || head.reduced) codes.push("REDUCED_RUN");
  if (dimensions.policy === "different") codes.push("POLICY_CHANGED");
  if (dimensions.rules === "different") codes.push("RULES_CHANGED");
  if (dimensions.scope === "different") codes.push("SCOPE_CHANGED");

  const before = comparableFindings(base.findings ?? []);
  const after = comparableFindings(head.findings ?? []);
  const match = matchFindings(before, after);
  const added = after.filter((_, i) => !match.keptFlags[i]);
  const kept = after.filter((_, i) => match.keptFlags[i]);
  const canResolve = headCoverage === "complete" && baseCoverage !== "unfinished";
  const resolved = canResolve ? match.resolved : [];
  const unverified = canResolve ? [] : match.resolved;
  const count = (findings: ResultFinding[], kind: ComparisonFindingClass): number =>
    findings.filter((finding) => findingClass(finding) === kind).length;
  const resolvedItems = resolved.map(baselineFinding);
  const summary: BaselineComparison = {
    runId: base.runId,
    comparable: codes.length === 0,
    warnings: codes.map((code) => ({ code, message: t(`baseline_warning_${code}`) })),
    dimensions,
    new: count(added, "blocking"),
    kept: count(kept, "blocking"),
    newInformational: count(added, "informational"),
    keptInformational: count(kept, "informational"),
    resolvedInformational: resolvedItems.filter((item) => item.class === "informational").length,
    newReview: count(added, "review"),
    keptReview: count(kept, "review"),
    resolvedReview: resolvedItems.filter((item) => item.class === "review").length,
    resolved: resolvedItems,
    unverified: unverified.map(baselineFinding),
    unverifiedCount: unverified.length,
    matchedBy: match.matchedBy,
  };
  summary.classes = classCountsOf(summary);
  return { summary, added, kept, resolved, unverified };
}

export function compareWithBaseline(base: ComparisonInput & Pick<RunResult, "runId">, head: ComparisonInput): BaselineComparison {
  return compareRuns(base, head).summary;
}

/** Marks each finding of the current run as new or kept against the baseline. */
export function markBaselineState(findings: ResultFinding[], baseline: Pick<RunResult, "findings">): ResultFinding[] {
  const m = matchFindings(baseline.findings ?? [], findings);
  return findings.map((f, i) => ({ ...f, baselineState: m.keptFlags[i] ? ("unchanged" as const) : ("new" as const) }));
}

export interface FindingMatch {
  /** Per current finding: matched a baseline finding. */
  keptFlags: boolean[];
  /** Baseline findings with no match, in baseline order. */
  resolved: ResultFinding[];
  matchedBy: NonNullable<BaselineComparison["matchedBy"]>;
}

type MatchMode = Exclude<FindingMatch["matchedBy"], "mixed">;

/** Each tool, rule and normalized path group uses one key shared by both sides. */
export function matchFindings(before: ResultFinding[], now: ResultFinding[], occurrenceOnly = false): FindingMatch {
  const groups = new Map<string, { b: ResultFinding[]; c: ResultFinding[] }>();
  const slot = (f: ResultFinding) => {
    const key = findingGroupKey(f);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { b: [], c: [] }));
    return g;
  };
  for (const f of before) slot(f).b.push(f);
  for (const f of now) slot(f).c.push(f);

  const groupModes = new Map<string, MatchMode>();
  const usedModes = new Set<MatchMode>();
  for (const [key, { b, c }] of groups) {
    if (b.length === 0 || c.length === 0) continue;
    const allHave = (field: "identity" | "anchor") => b.every((f) => !!f[field]) && c.every((f) => !!f[field]);
    const mode = allHave("identity") ? "identity" : allHave("anchor") ? "anchor" : "fingerprint";
    groupModes.set(key, mode);
    usedModes.add(mode);
  }
  const keyOf = (f: ResultFinding): string | undefined => f[groupModes.get(findingGroupKey(f)) ?? "fingerprint"];

  if (occurrenceOnly) {
    const occurrenceKey = (f: ResultFinding): string => {
      const key = keyOf(f);
      return key ? JSON.stringify([findingGroupKey(f), key]) : "";
    };
    const blocking = (finding: ResultFinding): boolean => finding.blocking && !finding.waived;
    const available = new Map<string, { blocking: number[]; other: number[] }>();
    before.forEach((finding, index) => {
      const key = occurrenceKey(finding);
      if (!key) return;
      let group = available.get(key);
      if (!group) available.set(key, (group = { blocking: [], other: [] }));
      (blocking(finding) ? group.blocking : group.other).push(index);
    });
    const used = new Set<number>();
    const keptFlags = now.map(() => false);
    for (const mustBlock of [true, false]) now.forEach((finding, index) => {
      if (blocking(finding) !== mustBlock) return;
      const group = available.get(occurrenceKey(finding));
      const matched = mustBlock ? group?.blocking.pop() : group?.other.pop() ?? group?.blocking.pop();
      if (matched === undefined) return;
      used.add(matched);
      keptFlags[index] = true;
    });
    return {
      keptFlags,
      resolved: before.filter((_, index) => !used.has(index)),
      matchedBy: usedModes.size > 1 ? "mixed" : usedModes.values().next().value ?? "fingerprint",
    };
  }

  const known = new Set<string>();
  for (const f of before) {
    const k = keyOf(f);
    if (k) known.add(findingGroupKey(f) + "\n" + k);
  }
  const seen = new Set<string>();
  const keptFlags = now.map((f) => {
    const k = keyOf(f);
    const full = k ? findingGroupKey(f) + "\n" + k : "";
    if (k && known.has(full)) {
      seen.add(full);
      return true;
    }
    return false;
  });
  const emitted = new Set<string>();
  const resolved: ResultFinding[] = [];
  for (const f of before) {
    const k = keyOf(f);
    if (!k) continue;
    const full = findingGroupKey(f) + "\n" + k;
    if (seen.has(full) || emitted.has(full)) continue;
    emitted.add(full);
    resolved.push(f);
  }
  const matchedBy = usedModes.size > 1 ? "mixed" : usedModes.values().next().value ?? "fingerprint";
  return { keptFlags, resolved, matchedBy };
}

/** New head occurrences against a snapshot of the base, in head order. */
export function newFindingsAgainst(base: ResultFinding[], head: ResultFinding[]): ResultFinding[] {
  const { keptFlags } = matchFindings(assignFingerprints(base), assignFingerprints(head));
  return head.filter((_, index) => !keptFlags[index]);
}
