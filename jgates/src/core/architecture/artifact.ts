import fs from "node:fs";
import path from "node:path";
import type { ArchitectureEvaluation, ArchitecturePolicies, ArchitectureState, DiscoveryCoverage, GraphCoverage } from "./types.js";

export const COVERAGE_ARTIFACT = "coverage.json";

export interface CoverageArtifact {
  schemaVersion: 1;
  tool: string;
  instance: string;
  state: ArchitectureState;
  verified: boolean;
  reason: string | null;
  coverage: GraphCoverage;
  rules: ArchitectureEvaluation["rules"];
  policies?: ArchitecturePolicies;
  discovery?: DiscoveryCoverage;
  skippedRules?: Array<{ ruleId: string; reason: string }>;
  translation?: Array<{ ruleId: string; layer: string; role: "from" | "to"; modules: number }>;
}

type LegacyCoverageArtifact = Omit<CoverageArtifact, "state" | "verified"> & {
  state: ArchitectureState | null;
  verified: boolean | null;
};

export type CoverageArtifactRead =
  | { ok: true; shape: "current" | "envelope"; artifact: CoverageArtifact }
  | { ok: true; shape: "legacy-flat"; artifact: LegacyCoverageArtifact }
  | { ok: false; problem: "missing" | "unreadable" | "malformed"; detail: string };

export function writeCoverageArtifact(outDir: string, artifact: CoverageArtifact): void {
  fs.writeFileSync(path.join(outDir, COVERAGE_ARTIFACT), JSON.stringify(artifact, null, 2), { mode: 0o600 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isDiscovery(value: unknown): boolean {
  return isRecord(value) && typeof value.complete === "boolean" && isCount(value.limit) && isCount(value.visited);
}

function isRecordList(value: unknown, valid: (entry: Record<string, unknown>) => boolean): boolean {
  return Array.isArray(value) && value.every((entry) => isRecord(entry) && valid(entry));
}

function invalidCoverageField(coverage: unknown): string | null {
  if (!isRecord(coverage)) return "coverage";
  if (coverage.status !== "complete" && coverage.status !== "partial" && coverage.status !== "empty") return "status";
  if (coverage.extractor !== null && typeof coverage.extractor !== "string") return "extractor";
  for (const field of ["nodes", "edges", "unresolved"]) {
    if (!isCount(coverage[field])) return field;
  }
  if (!isRecordList(coverage.unresolvedSample, (sample) => typeof sample.from === "string"
    && typeof sample.specifier === "string" && (sample.reason === undefined || typeof sample.reason === "string"))) {
    return "unresolvedSample";
  }
  if (!isRecordList(coverage.reasons, (reason) => typeof reason.code === "string" && typeof reason.message === "string")) {
    return "reasons";
  }
  if (coverage.discovery !== undefined && !isDiscovery(coverage.discovery)) return "discovery";
  return null;
}

function invalidEnvelopeField(envelope: Record<string, unknown>, flat: boolean): string | null {
  const { state, verified } = envelope;
  if (state !== "passed" && state !== "failed" && state !== "incomplete" && !(flat && state === null)) return "state";
  if (typeof verified !== "boolean" && !(flat && verified === null)) return "verified";
  if (envelope.reason !== null && typeof envelope.reason !== "string") return "reason";
  if (!isRecordList(envelope.rules, (rule) => typeof rule.id === "string" && typeof rule.evaluated === "boolean"
    && isCount(rule.findings) && (rule.kind === "forbidden-dependency" || rule.kind === "component-boundary"
      || rule.kind === "no-cycles" || rule.kind === "fan-limit"))) return "rules";
  const { policies, discovery, skippedRules, translation } = envelope;
  if (policies !== undefined && !(isRecord(policies) && isCount(policies.evaluated) && isCount(policies.native)
    && isCount(policies.declared) && typeof policies.graphOnly === "boolean")) return "policies";
  if (discovery !== undefined && !isDiscovery(discovery)) return "discovery";
  if (skippedRules !== undefined && !isRecordList(skippedRules, (rule) => typeof rule.ruleId === "string"
    && typeof rule.reason === "string")) return "skippedRules";
  if (translation !== undefined && !isRecordList(translation, (entry) => typeof entry.ruleId === "string"
    && typeof entry.layer === "string" && (entry.role === "from" || entry.role === "to") && isCount(entry.modules))) return "translation";
  return null;
}

function malformed(detail: string): CoverageArtifactRead {
  return { ok: false, problem: "malformed", detail };
}

export function readCoverageArtifact(file: string, identity: { tool: string; instance: string }): CoverageArtifactRead {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, problem: code === "ENOENT" ? "missing" : "unreadable", detail: COVERAGE_ARTIFACT };
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return malformed("JSON");
  }
  if (!isRecord(value)) return malformed("JSON");

  const versioned = Object.hasOwn(value, "schemaVersion");
  if (versioned) {
    if (value.schemaVersion !== 1) return malformed("schemaVersion");
    if (value.tool !== identity.tool) return malformed("tool");
    if (value.instance !== identity.instance) return malformed("instance");
  }
  const flat = !versioned && !Object.hasOwn(value, "coverage");
  const coverage = flat ? value : value.coverage;
  const invalidCoverage = invalidCoverageField(coverage);
  if (invalidCoverage) return malformed(invalidCoverage);

  // Flat archives can carry measurements without any recorded evaluation.
  const envelope = flat ? { state: null, verified: null, reason: null, rules: [], ...value, coverage } : value;
  const invalidEnvelope = invalidEnvelopeField(envelope, flat);
  if (invalidEnvelope) return malformed(invalidEnvelope);
  const artifact = { ...envelope, schemaVersion: 1 as const, ...identity };
  if (flat) return { ok: true, shape: "legacy-flat", artifact: artifact as LegacyCoverageArtifact };
  return { ok: true, shape: versioned ? "current" : "envelope", artifact: artifact as CoverageArtifact };
}
