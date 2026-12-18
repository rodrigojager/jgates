// The proposal inventory (the Fit phase): every regression proposal the runs of a review recorded, grouped by the status
// of the finding each is about as it stands now. It is built from the runs' proposals files, never by walking the
// findings, so a preventive proposal of an approved review is listed too. A proposal is joined to its finding only
// through the occurrence its method recorded, never by text or line. A file that changed since its run recorded it,
// that cannot be read or that is not a proposals document lists no item, and is reported as what it is.
//
// A section imports nothing at run time but types and pure helpers: the interface bundles the registry for the words of the copy.
import type { ProposalsFileState, RegressionProposal } from "../../regressions/proposals.js";
import type { EvidenceLabel, EvidenceLabels } from "../../regressions/observations.js";
import type { ProposalTarget } from "../../regressions/capabilities.js";
import type { PortableScenario } from "../../regressions/scenario.js";
import type { EvidenceContext, EvidenceSection, OccurrenceRef } from "../types.js";

/** "<runId>/<proposalId>": a proposal of one run (two runs may both have a P1). */
export type ProposalRef = string;
export type ProposalGroup = "confirmed" | "needsValidation" | "unresolved" | "dismissed" | "preventive";
export const PROPOSAL_GROUPS: readonly ProposalGroup[] = ["confirmed", "needsValidation", "unresolved", "dismissed", "preventive"];
/** Why a proposal is listed under no finding: its recorded finding is not one of this workspace, or it recorded none. */
export type UnlinkedReason = "occurrence-not-found" | "no-finding";

/** One proposal as the inventory lists it: no body (it is loaded on demand). */
export interface ProposalItem {
  ref: ProposalRef;
  kind: RegressionProposal["kind"];
  /** The SHA-256 of a test's content; null for a scenario. */
  digest: string | null;
  runId: string;
  method: string;
  stage: string;
  /** Scrubbed model text. */
  title: string;
  /** Why it was proposed (the method's rationale), scrubbed. */
  purpose: string;
  runner: string | null;
  file: string | null;
  occurrence: OccurrenceRef | null;
  invariant: string | null;
  /** The evidence labels derived from the attempts of the test (core/regressions/observations): never stored. */
  labels: EvidenceLabel[];
  /** The reason code of each label, and under `not-proven` why it is not a proven regression. */
  because: EvidenceLabels["because"];
  /** The package the proposal is about and the four capabilities there, with the reason of each that is false; null when the method recorded none. */
  target: ProposalTarget | null;
  /** A scenario's structured behaviour (scrubbed); null for a test. A scenario is never counted or drawn as an executed test. */
  scenario: PortableScenario | null;
}

export interface ProposalInventory {
  /** Distinct proposals listed. */
  total: number;
  /** Of them, those with execution evidence the method recorded. */
  executed: number;
  /** Of them, those whose attempts prove a regression. */
  proven: number;
  groups: Record<ProposalGroup, ProposalRef[]>;
  unlinked: Array<{ ref: ProposalRef; reason: UnlinkedReason }>;
  items: ProposalItem[];
  /** The proposals file of every run of the review, and what reading it found. */
  files: Array<{ runId: string; state: ProposalsFileState }>;
}

/** The part of a context the inventory reads (the terminal builds it over every run of a workspace). */
export type InventoryContext = Pick<EvidenceContext, "runs" | "proposalsOf" | "occurrenceOf" | "scrub"> & Partial<Pick<EvidenceContext, "evidenceLabelsOf">>;

/** The labels of a proposal no attempt is known for: generated, never proven. */
const generatedOnly = (p: RegressionProposal): EvidenceLabels => ({ labels: ["generated"], because: { generated: "known-origin", "not-proven": p.kind === "test" ? "no-attempt" : "scenario" } });

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** The group of a finding's status now: confirmed, needs validation, open or unresolved, rejected. */
function groupOfStatus(status: string): ProposalGroup {
  if (status === "confirmed") return "confirmed";
  if (status === "needs-validation") return "needsValidation";
  if (status === "rejected") return "dismissed";
  return "unresolved";
}

/** The method recorded an execution of it (an executed reproducer, a before-and-after of a patch). */
const executedByMethod = (p: RegressionProposal): boolean => isRec(p.execution) && typeof p.execution.executedAt === "string" && p.execution.executedAt !== "";

const localNumber = (id: string): number => Number(id.replace(/^P/, "")) || 0;

/** A recorded target with every text that came from the repository scrubbed. */
function scrubTarget(target: ProposalTarget, scrub: (text: string) => string): ProposalTarget {
  const reasons: ProposalTarget["reasons"] = {};
  for (const [k, v] of Object.entries(target.reasons)) if (typeof v === "string") reasons[k as keyof ProposalTarget["reasons"]] = scrub(v);
  return { ...target, conflicts: target.conflicts.map(scrub), unsupported: target.unsupported === null ? null : scrub(target.unsupported), reasons, command: target.command === null ? null : scrub(target.command) };
}

/** A scenario with every field scrubbed (model text). */
function scrubScenario(s: PortableScenario, scrub: (text: string) => string): PortableScenario {
  return {
    initialState: scrub(s.initialState),
    inputs: scrub(s.inputs),
    steps: s.steps.map(scrub),
    observe: s.observe.map(scrub),
    expected: scrub(s.expected),
    forbidden: scrub(s.forbidden),
    controls: s.controls.map(scrub),
    teardown: s.teardown === null ? null : scrub(s.teardown),
    paths: s.paths.map(scrub),
    prerequisites: s.prerequisites.map(scrub),
    unsupported: scrub(s.unsupported),
  };
}

/** The inventory of the proposals of the context's runs. */
export function proposalInventory(ctx: InventoryContext): ProposalInventory {
  const groups: Record<ProposalGroup, ProposalRef[]> = { confirmed: [], needsValidation: [], unresolved: [], dismissed: [], preventive: [] };
  const unlinked: ProposalInventory["unlinked"] = [];
  const items: ProposalItem[] = [];
  const files: ProposalInventory["files"] = [];
  let executed = 0;
  let proven = 0;
  for (const run of ctx.runs) {
    const read = ctx.proposalsOf(run.runId);
    files.push({ runId: run.runId, state: read.state });
    if (read.state !== "ok") continue;
    for (const p of [...read.proposals].sort((a, b) => localNumber(a.id) - localNumber(b.id))) {
      const ref = `${run.runId}/${p.id}`;
      if (items.some((i) => i.ref === ref)) continue;
      const evidence = ctx.evidenceLabelsOf?.(run.runId, p) ?? generatedOnly(p);
      items.push({
        ref,
        kind: p.kind,
        digest: p.kind === "test" ? p.sha256 : null,
        runId: run.runId,
        method: p.origin.method,
        stage: p.origin.stage,
        title: ctx.scrub(p.title),
        purpose: ctx.scrub(p.rationale),
        runner: p.kind === "test" ? p.runner : null,
        file: p.kind === "test" ? p.file : null,
        occurrence: p.origin.occurrence,
        invariant: p.origin.invariant,
        ...evidence,
        target: p.target ? scrubTarget(p.target, ctx.scrub) : null,
        scenario: p.kind === "scenario" && p.scenario ? scrubScenario(p.scenario, ctx.scrub) : null,
      });
      if (executedByMethod(p)) executed += 1;
      if (evidence.labels.includes("regression-proven")) proven += 1;
      if (p.origin.occurrence !== null) {
        const occurrence = ctx.occurrenceOf(p.origin.occurrence);
        if (occurrence) groups[groupOfStatus(occurrence.status)].push(ref);
        else unlinked.push({ ref, reason: "occurrence-not-found" });
      } else if (p.origin.invariant !== null) {
        // A test of an invariant no candidate violated: the method proposed it to keep the invariant holding.
        groups.preventive.push(ref);
      } else {
        unlinked.push({ ref, reason: "no-finding" });
      }
    }
  }
  return { total: items.length, executed, proven, groups, unlinked, items, files };
}

/** The group an item is listed in, or null when it is unlinked. */
export function groupOf(inventory: ProposalInventory, ref: ProposalRef): ProposalGroup | null {
  return PROPOSAL_GROUPS.find((g) => inventory.groups[g].includes(ref)) ?? null;
}

/** The catalog key that words why a proposal is unlinked. */
export const unlinkedKey = (reason: UnlinkedReason): string => `semev_proposals_unlinked_${reason.replace(/-/g, "_")}`;

/** The catalog key that words an evidence label. */
export const labelKey = (label: EvidenceLabel): string => `semev_proposals_label_${label.replace(/-/g, "_")}`;

/** The catalog key that words the reason code of a label (observations.ts LabelReason). */
export const becauseKey = (reason: string): string => `semev_proposals_because_${reason.replace(/-/g, "_")}`;

/**
 * Why a proposal cannot be previewed for the Quality destination (core/regressions/adopt): a scenario has no test to run,
 * and a test no attempt ran to a verdict is not executable. Null when it can be. Evidence only and the native
 * destination are open to every proposal.
 */
export type QualityBlocker = "scenario" | "not-supported" | "not-executable";
export function qualityBlocker(item: Pick<ProposalItem, "kind" | "labels"> & { target?: ProposalTarget | null }): QualityBlocker | null {
  if (item.kind !== "test") return "scenario";
  // The interface offers an action only where the recipe's capability is true (the reason is the target's).
  if (item.target && !item.target.capabilities.qualityExecution) return "not-supported";
  return item.labels.includes("executable") ? null : "not-executable";
}

/**
 * Why a test cannot be exported as a native test: its package allows no native source (no example of its framework,
 * a conflict, a rule against new tests). Null when it can, and for a scenario (its native destination is its text).
 */
export function nativeBlocker(item: Pick<ProposalItem, "kind"> & { target?: ProposalTarget | null }): string | null {
  if (item.kind !== "test" || !item.target || item.target.capabilities.nativeSource) return null;
  return item.target.reasons.nativeSource ?? item.target.unsupported ?? "";
}

/**
 * The regression of the project's manifest a proposal was adopted as (core/regressions/adopt adoptedRegressions, served
 * by GET /api/regressions/manifest), joined only by the proposal's ref; null when it is not adopted.
 */
export function adoptedAs<T extends { ref: string }>(adopted: readonly T[], ref: ProposalRef): T | null {
  return adopted.find((a) => a.ref === ref) ?? null;
}

/** The files of the inventory that are not intact: what the screen and the terminal report as such. */
export const brokenFiles = (inventory: ProposalInventory): ProposalInventory["files"] => inventory.files.filter((f) => f.state !== "ok" && f.state !== "absent");

/** The value a finding card shows: the proposals about it. */
export interface ProposalsRow {
  proposals: Array<{ ref: ProposalRef; title: string; kind: RegressionProposal["kind"]; labels: EvidenceLabel[] }>;
}

function build(ctx: EvidenceContext): ProposalInventory | null {
  const inventory = proposalInventory(ctx);
  // A review whose runs wrote no proposals file has nothing for the section.
  return inventory.files.every((f) => f.state === "absent") ? null : inventory;
}

export const PROPOSALS_SECTION: EvidenceSection<ProposalInventory> = {
  id: "proposals",
  phase: "fit",
  order: 400,
  primary: true,
  build,
  facts: (data) => [
    { mascot: "fit", key: "semev_proposals_recorded", count: data.total },
    { mascot: "fit", key: "semev_proposals_executed", count: data.executed, of: data.total },
    { mascot: "fit", key: "semev_proposals_proven", count: data.proven, of: data.total },
  ],
  words(data, text, detail) {
    const lines = [
      text.t("semev_proposals_summary", {
        total: data.total,
        executed: data.executed,
        confirmed: data.groups.confirmed.length,
        needsValidation: data.groups.needsValidation.length,
        unresolved: data.groups.unresolved.length,
        dismissed: data.groups.dismissed.length,
        preventive: data.groups.preventive.length,
        unlinked: data.unlinked.length,
      }),
    ];
    for (const f of brokenFiles(data)) lines.push(text.t(`semev_proposals_file_${f.state}`, { run: f.runId }));
    if (detail === "concise") return lines;
    for (const item of data.items) {
      const group = groupOf(data, item.ref);
      const where = group ? text.t(`semev_proposals_group_${group}`) : text.t(unlinkedKey(data.unlinked.find((u) => u.ref === item.ref)?.reason ?? "no-finding"));
      // A scenario says why it is not a test; it is never written as an executed one.
      const what = item.kind === "test" ? `${item.runner ?? ""} ${text.data(item.file ?? "")}` : `${text.t("semev_proposals_kind_scenario")}${item.scenario ? ` (${text.data(item.scenario.unsupported)})` : ""}`;
      const labels = item.labels.map((l) => text.t(labelKey(l))).join(", ");
      lines.push(`- ${text.data(item.title)} (${item.ref}): ${where}; ${what}${item.occurrence ? `; ${text.t("semev_proposals_about", { occurrence: item.occurrence })}` : ""}; ${text.t("semev_proposals_labels", { labels })}`);
    }
    return lines;
  },
  rows(data) {
    const out: Record<OccurrenceRef, ProposalsRow> = {};
    for (const item of data.items) {
      if (!item.occurrence || groupOf(data, item.ref) === null) continue;
      (out[item.occurrence] ??= { proposals: [] }).proposals.push({ ref: item.ref, title: item.title, kind: item.kind, labels: item.labels });
    }
    return out;
  },
};
