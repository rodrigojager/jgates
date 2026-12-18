// What a review did not cover, said out loud (the Trace phase, CF5): units and files counted apart, each with its own
// denominator, so a review stopped by its budget shows both; the code the checkout does not hold (Git LFS pointers,
// submodules, sparse paths, links), with the methods each entry affects and the ones it left unfinished; and every
// finding whose variant search did not run. Built from each run's investigation record; nothing is stored.
//
// A section imports nothing at run time but types and pure helpers: the interface bundles the registry for the words of
// the copy.
import type { AbsentKind } from "../../semantic-scope/absent.js";
import type { EvidenceContext, EvidenceSection, OccurrenceRef, PhaseFact } from "../types.js";
import { variantSearchOf } from "../variant-search.js";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

const ABSENT_KINDS: readonly AbsentKind[] = ["lfs-pointer", "submodule", "sparse", "link"];
/** Gaps that are not work left undone: a file outside the method's focus, a minor candidate the budget left unjudged. */
const NOT_A_GAP = new Set(["OUT_OF_METHOD_FOCUS", "MINOR_NOT_VALIDATED"]);
/** The most entries of the checkout the section lists; the rest is a count. */
const MAX_ABSENT = 200;

export interface CoverageCount {
  examined: number;
  total: number;
}

export interface CoverageFiles {
  read: number;
  due: number;
}

export interface CoverageRunView {
  runId: string;
  method: string;
  /** The budget stopped work that counts. */
  stopped: boolean;
  complete: boolean;
  /** Coverage units of a method that plans them (the security audit's ledger); null for any other. */
  units: CoverageCount | null;
  files: CoverageFiles;
  gaps: number;
}

export interface CoverageAbsentView {
  path: string;
  kind: AbsentKind;
  /** Every method of the review whose scope holds it. */
  methods: string[];
  /** The methods whose focus holds it: it left each of them unfinished. */
  unfinished: string[];
}

export type VariantNotRunState = "not-selected" | "over-budget";

export interface CoverageNotRunView {
  ref: OccurrenceRef;
  title: string;
  path: string;
  line: number | null;
  state: VariantNotRunState;
}

export interface CoverageData {
  runs: CoverageRunView[];
  /** Summed over the runs; null when no run plans units. */
  units: CoverageCount | null;
  files: CoverageFiles;
  gaps: number;
  stopped: boolean;
  unfinished: boolean;
  absent: CoverageAbsentView[];
  /** Entries of the checkout past what the section lists. */
  absentMore: number;
  notRun: CoverageNotRunView[];
}

/** What a finding card shows: its variant search did not run, and why. */
export interface CoverageRow {
  variant_search: "not-run";
  state: VariantNotRunState;
}

function runView(runId: string, method: string, inv: Rec): { view: CoverageRunView; absent: Array<{ path: string; kind: AbsentKind; inFocus: boolean }> } {
  const coverage = isRec(inv.coverage) ? inv.coverage : {};
  const gaps = list(coverage.gaps).filter(isRec);
  const absent = gaps
    .filter((g) => g.code === "NOT_HELD_BY_CHECKOUT" && typeof g.path === "string" && ABSENT_KINDS.includes(g.kind as AbsentKind))
    .map((g) => ({ path: g.path as string, kind: g.kind as AbsentKind, inFocus: g.leavesIncomplete === true }));
  const budget = isRec(inv.budget) ? inv.budget : {};
  // A method that plans coverage units says so in its own summary (the security audit: report.coverage).
  const own = isRec(inv.report) && isRec(inv.report.coverage) ? inv.report.coverage : null;
  const ownUnits = own && isRec(own.units) ? own.units : null;
  const ownFiles = own && isRec(own.subjects) ? own.subjects : null;
  const units = ownUnits && num(ownUnits.examined) !== null && num(ownUnits.total) !== null ? { examined: num(ownUnits.examined) as number, total: num(ownUnits.total) as number } : null;
  const files =
    ownFiles && num(ownFiles.read) !== null && num(ownFiles.due) !== null
      ? { read: num(ownFiles.read) as number, due: num(ownFiles.due) as number }
      : { read: num(coverage.dueRead) ?? 0, due: num(coverage.due) ?? 0 };
  const counted = own && num(own.gaps) !== null ? (num(own.gaps) as number) : gaps.filter((g) => !NOT_A_GAP.has(String(g.code))).length;
  return {
    view: { runId, method, stopped: isRec(budget.exhausted), complete: inv.complete === true, units, files, gaps: counted },
    absent,
  };
}

function build(ctx: EvidenceContext): CoverageData | null {
  const runs: CoverageRunView[] = [];
  const absentByPath = new Map<string, CoverageAbsentView>();
  for (const run of ctx.runs) {
    const inv = ctx.investigationOf(run.runId);
    if (!inv || !isRec(inv.coverage)) continue;
    const method = run.methods[0] ?? (isRec(inv.module) && typeof inv.module.id === "string" ? inv.module.id : "");
    const { view, absent } = runView(run.runId, method, inv);
    runs.push(view);
    for (const e of absent) {
      const entry = absentByPath.get(e.path) ?? { path: ctx.scrub(e.path), kind: e.kind, methods: [], unfinished: [] };
      if (!entry.methods.includes(method)) entry.methods.push(method);
      if (e.inFocus && !entry.unfinished.includes(method)) entry.unfinished.push(method);
      absentByPath.set(e.path, entry);
    }
  }
  const notRun: CoverageNotRunView[] = [];
  for (const o of ctx.occurrences) {
    if (o.status === "rejected") continue;
    const state = variantSearchOf(o, ctx);
    if (state === "not-selected" || state === "over-budget") notRun.push({ ref: o.ref, title: ctx.scrub(o.title), path: ctx.scrub(o.path), line: o.line, state });
  }
  const allAbsent = [...absentByPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const withUnits = runs.filter((r) => r.units !== null);
  const units = withUnits.length > 0 ? { examined: withUnits.reduce((n, r) => n + (r.units?.examined ?? 0), 0), total: withUnits.reduce((n, r) => n + (r.units?.total ?? 0), 0) } : null;
  const unfinished = runs.some((r) => !r.complete);
  // A whole review with nothing missing has nothing to say here: its coverage is the verdict's.
  if (runs.length === 0 && notRun.length === 0) return null;
  if (!unfinished && allAbsent.length === 0 && notRun.length === 0 && units === null) return null;
  return {
    runs,
    units,
    files: { read: runs.reduce((n, r) => n + r.files.read, 0), due: runs.reduce((n, r) => n + r.files.due, 0) },
    gaps: runs.reduce((n, r) => n + r.gaps, 0),
    stopped: runs.some((r) => r.stopped),
    unfinished,
    absent: allAbsent.slice(0, MAX_ABSENT),
    absentMore: Math.max(0, allAbsent.length - MAX_ABSENT),
    notRun,
  };
}

function facts(data: CoverageData): PhaseFact[] {
  const out: PhaseFact[] = [];
  if (data.units) out.push({ mascot: "trace", key: "semev_coverage_units", count: data.units.examined, of: data.units.total });
  else out.push({ mascot: "trace", key: "semev_coverage_files", count: data.files.read, of: data.files.due });
  out.push({ mascot: "trace", key: "semev_coverage_gaps", count: data.gaps });
  return out;
}

const at = (path: string, line: number | null): string => (line === null ? path : `${path}:${line}`);

export const COVERAGE_SECTION: EvidenceSection<CoverageData> = {
  id: "coverage",
  phase: "trace",
  order: 190,
  // A review that did not finish leads with its coverage: under the verdict, and first after it in the texts.
  lead: (data) => data.unfinished,
  build,
  facts,
  words(data, t, detail) {
    const counts = data.units
      ? t.t("semev_coverage_line_units", { examined: data.units.examined, total: data.units.total, read: data.files.read, due: data.files.due })
      : t.t("semev_coverage_line_files", { read: data.files.read, due: data.files.due });
    // A review that did not finish leads with its coverage and is never presented as a result.
    const lines = [data.unfinished ? `${counts} ${t.t(data.stopped ? "semev_coverage_stopped" : "semev_coverage_unfinished")}` : counts];
    lines.push(t.t("semev_coverage_gaps_line", { count: data.gaps }));
    const absentCount = data.absent.length + data.absentMore;
    if (absentCount > 0) {
      lines.push(t.t("semev_coverage_absent_line", { count: absentCount }));
      if (detail === "detailed") {
        for (const e of data.absent) {
          const names = (ids: string[]): string => ids.map((m) => t.tOr(`semres_method_${m}`, m)).join(", ");
          const affects = e.unfinished.length > 0 ? t.t("semev_coverage_absent_unfinished", { methods: names(e.unfinished) }) : t.t("semev_coverage_absent_outside", { methods: names(e.methods) });
          lines.push(`- ${t.data(e.path)} (${t.t(`semev_coverage_kind_${e.kind.replace(/-/g, "_")}`)}): ${affects}`);
        }
        if (data.absentMore > 0) lines.push(`- ${t.t("semev_coverage_absent_more", { count: data.absentMore })}`);
      }
    }
    if (data.notRun.length > 0) {
      lines.push(t.t("semev_coverage_not_run_line", { count: data.notRun.length }));
      for (const n of data.notRun) lines.push(`- ${t.data(n.title)} (${t.data(at(n.path, n.line))}): ${t.t(`semev_coverage_not_run_${n.state.replace(/-/g, "_")}`)}`);
    }
    return lines;
  },
  rows(data) {
    const out: Record<OccurrenceRef, CoverageRow> = {};
    for (const n of data.notRun) out[n.ref] = { variant_search: "not-run", state: n.state };
    return out;
  },
};
