// The occurrences of a run: each candidate of its investigation record, under the ref a finding of the report names it
// by ("<runId>/<candidateId>"). The executor writes the candidate id on every finding it concludes, so a finding finds
// its candidate by id, never by its position among the others.
import crypto from "node:crypto";
import type { CandidateStatus, FindingSeverity } from "../semantic-executor/types.js";
import { investigationRecordOf } from "../semantic/final-report.js";
import type { RunReproduction } from "../semantic/reproduction.js";
import type { SemanticRunView } from "../semantic/store.js";
import type { Occurrence, OccurrenceRef } from "./types.js";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const STATUSES: readonly CandidateStatus[] = ["open", "confirmed", "rejected", "needs-validation", "unresolved"];
const SEVERITIES: readonly FindingSeverity[] = ["blocking", "important", "suggestion", "nit"];
const statusOf = (v: unknown): CandidateStatus => (STATUSES.includes(v as CandidateStatus) ? (v as CandidateStatus) : "open");
const severityOf = (v: unknown): FindingSeverity => (SEVERITIES.includes(v as FindingSeverity) ? (v as FindingSeverity) : "suggestion");

/** The ref of one candidate of one run. */
export const occurrenceRef = (runId: string, candidateId: string): OccurrenceRef => `${runId}/${candidateId}`;

const normalPath = (p: string): string => p.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/{2,}/g, "/").trim();
const normalTitle = (title: string): string => title.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * A candidate match across reviews: "jgo1:" and the first 32 hex of the SHA-256 of [category, durable], where durable
 * is the first present of details.fingerprint, details.root_cause_key, details.guarantee_key, and otherwise the
 * normalized path with the normalized title. Two occurrences with one key are never taken as one finding by this alone.
 */
export function matchKeyOf(input: { category: string; path: string; title: string; details?: Record<string, unknown> | null }): string {
  const details = input.details ?? {};
  const named = [details.fingerprint, details.root_cause_key, details.guarantee_key].find((v): v is string => typeof v === "string" && v.trim() !== "");
  const durable = named ?? `${normalPath(input.path)}\u0000${normalTitle(input.title)}`;
  return `jgo1:${crypto.createHash("sha256").update(JSON.stringify([input.category, durable])).digest("hex").slice(0, 32)}`;
}

/** Every candidate of a run's investigation, as an occurrence; `reproduction` says which a reproduction confirmed since. */
export function occurrencesOf(view: SemanticRunView, reproduction: RunReproduction | null = null): Occurrence[] {
  const method = view.methods[0] ?? "";
  const confirmed = new Set((reproduction?.findings ?? []).filter((f) => f.state === "confirmed").map((f) => f.candidateId));
  const out: Occurrence[] = [];
  for (const c of list(investigationRecordOf(view)?.candidates).filter(isRec)) {
    if (typeof c.id !== "string" || c.id === "") continue;
    const recordedStatus = statusOf(c.status);
    const category = typeof c.category === "string" && c.category !== "" ? c.category : "general";
    const title = typeof c.title === "string" ? c.title : "";
    const filePath = typeof c.path === "string" ? c.path : "";
    const details = isRec(c.details) ? c.details : {};
    out.push({
      ref: occurrenceRef(view.runId, c.id),
      runId: view.runId,
      method,
      candidateId: c.id,
      status: confirmed.has(c.id) ? "confirmed" : recordedStatus,
      recordedStatus,
      severity: severityOf(c.severity),
      category,
      title,
      path: filePath,
      line: typeof c.line === "number" ? c.line : null,
      matchKey: matchKeyOf({ category, path: filePath, title, details }),
      details,
    });
  }
  return out;
}
