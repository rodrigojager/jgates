// The paths the general review's hunting followed (the Trace phase), by question: the competing routes to an effect
// (who may apply it, whether one actor owns it alone, a missing, duplicate or suppressed effect, and the boundary the
// review could not cross), the completion point of an operation (the stages the code signals, the stage it promises, the
// missing transition, a premature success and the recovery), and the lifetime of an owner (its states, the resources it
// holds and where they are released, and the guard of a reused identifier or the adverse effect without one), the
// forward and backward traces of a guarantee (the steps an input takes to its effect, every producer that reaches the
// effect with its guard, how both reconcile, and the links not followed), and the second look of a Deep review (the
// entry it revisited, the premise, what it changed and the revised conclusion, or why no path was eligible), and the
// nearby variants of a candidate (the causal precondition, each sibling with the one dimension it varies, its
// disposition and evidence, whether the siblings stand after the challenge, and how the search for variants went). A
// boundary, an unresolved link, a sibling the review could not examine and a question left without a usable answer are
// shown as gaps. What these entries show is how the
// review described the code, not proof that the effects occur. Built from each run's
// evidence/general-review/behavior.json; nothing is stored.
//
// A section imports nothing at run time but types and pure helpers: the interface bundles the registry for the words of the copy.
import type { RouteFindingKind, RouteRole } from "../../semantic-modules/general-review/questions/routes.js";
import type { CompletionStage } from "../../semantic-modules/general-review/questions/completion.js";
import type { ResourceKind } from "../../semantic-modules/general-review/questions/lifetime.js";
import type { RevisitChange, RevisitConclusion } from "../../semantic-modules/general-review/questions/revisit.js";
import type { SiblingDisposition, VariantDimension, VariantSearch, VariantStanding } from "../../semantic-modules/general-review/questions/variants.js";
import type { EvidenceContext, EvidenceSection, OccurrenceRef } from "../types.js";
import { variantSearchOf, type VariantSearchState } from "../variant-search.js";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

const BEHAVIOR = "general-review/behavior.json";
export const PATH_QUESTIONS = ["routes", "completion", "lifetime", "traces", "revisit", "variants"] as const;
export type PathQuestion = (typeof PATH_QUESTIONS)[number];
/** The questions whose entries are listed per guarantee (the second look names one of their entries). */
type EntryQuestion = Exclude<PathQuestion, "revisit" | "variants">;
const DIMENSIONS_VARIED: readonly string[] = ["entry-point", "state", "version", "owner", "timing"];
const DISPOSITIONS: readonly string[] = ["affected", "guarded", "not-examined"];
const SEARCHES: readonly string[] = ["done", "suggest-variant-analysis"];
const STANDINGS: readonly string[] = ["kept", "rejected-candidate", "unsettled-candidate"];
const ROLES: readonly string[] = ["trigger", "handler", "consumer", "fallback", "canceller"];
const FINDINGS: readonly string[] = ["missing-effect", "duplicate-effect", "suppressed", "none"];
const STAGES: readonly string[] = ["created", "dispatched", "accepted", "executed", "completed", "durable"];
const RESOURCES: readonly string[] = ["subscription", "timer", "cache", "handle", "callback"];
const CHANGES: readonly string[] = ["ordering", "ownership", "caller", "failure-timing"];
const CONCLUSIONS: readonly string[] = ["still-clean", "defect", "undecided"];

export interface PathsRef {
  path: string;
  line: number | null;
}

export interface RouteView {
  key: string;
  guaranteeKey: string;
  effect: string;
  actors: Array<{ name: string; role: RouteRole } & PathsRef>;
  exclusive: boolean;
  /** What the review recorded; "none" when it followed the routes and found nothing. */
  findings: Array<{ kind: RouteFindingKind; detail: string }>;
  boundary: string | null;
}

export interface CompletionView {
  key: string;
  guaranteeKey: string;
  points: Array<{ stage: CompletionStage; signal: string } & PathsRef>;
  promised: CompletionStage;
  /** From the last stage the code signals to the one it promises; null when the code reaches the promise. */
  missing: { from: CompletionStage | null; to: CompletionStage } | null;
  premature: string | null;
  recovery: string | null;
}

export interface LifetimeView {
  key: string;
  guaranteeKey: string;
  owner: string;
  states: string[];
  resources: Array<{ kind: ResourceKind; releasedAt: string | null } & PathsRef>;
  reuse: { identity: string; guard: string | null; effect: string | null } | null;
}

export interface TraceView {
  key: string;
  guaranteeKey: string;
  forward: Array<{ step: string } & PathsRef>;
  effect: PathsRef;
  /** Every in-scope producer that reaches the effect; guard is null when nothing guards it. */
  producers: Array<{ guarded: boolean; guard: string | null } & PathsRef>;
  reconciled: string;
  /** Links the review did not follow: past the scope boundary, or citing code it did not read. */
  unresolved: Array<{ link: string; reason: string }>;
}

/** The second look of a Deep review: the entry it revisited, or why no path was eligible. */
export type RevisitView =
  | { kind: "revisited"; of: string; question: EntryQuestion | null; premise: string; changed: RevisitChange; evidence: PathsRef[]; conclusion: RevisitConclusion; reason: string }
  | { kind: "none"; reason: string };

/** A sibling path the hunt examined beside a candidate, varying one dimension. */
export interface VariantSiblingView extends PathsRef {
  varied: VariantDimension;
  sharedPremise: string;
  difference: string;
  /** not-examined: a suggestion to verify, never a finding; it has no evidence. */
  disposition: SiblingDisposition;
  evidence: PathsRef[];
  reason: string;
  /** The finding an affected sibling became (null when it has none). */
  ref: OccurrenceRef | null;
}

/** The nearby variants of one candidate, and how the search for its variants went. */
export interface VariantsView {
  of: number;
  /** The candidate the entry starts from (null when finalize found none). */
  ref: OccurrenceRef | null;
  title: string;
  at: PathsRef | null;
  precondition: string;
  rootCauseKey: string | null;
  /** kept: its candidate was confirmed; otherwise its siblings belong to a rejected or an unsettled candidate. */
  standing: VariantStanding | null;
  siblings: VariantSiblingView[];
  search: VariantSearch;
  suggestion: string | null;
  searchState: VariantSearchState | null;
}

/** A path question asked without a usable answer, or a part of an answer its check left out. */
export interface PathsGap {
  question: PathQuestion;
  state: "omitted" | "dropped" | "left-out";
  problem: string | null;
}

export interface PathsRunView {
  runId: string;
  routes: RouteView[];
  completion: CompletionView[];
  lifetime: LifetimeView[];
  traces: TraceView[];
  /** Whether the run asked for a second look (Deep rigor only). */
  revisitAsked: boolean;
  /** The second look the run recorded; null when it was not asked or not answered (the gap says which). */
  revisit: RevisitView | null;
  /** The nearby variants the hunt examined, per candidate. */
  variants: VariantsView[];
  gaps: PathsGap[];
  /** The candidates of the run that name a guarantee. */
  candidates: Array<{ ref: OccurrenceRef; guaranteeKey: string }>;
}

export interface PathsData {
  runs: PathsRunView[];
  counts: {
    examined: number;
    routes: number;
    completion: number;
    lifetime: number;
    /** Route findings other than "none". */
    findings: number;
    /** Completion entries with a missing transition or a premature success. */
    incomplete: number;
    /** Resources nothing releases. */
    unreleased: number;
    /** Reused identifiers with no guard. */
    unguarded: number;
    traces: number;
    /** Trace producers that reach the effect with no guard. */
    unguardedProducers: number;
    /** Trace links the review did not follow. */
    unresolved: number;
    /** Runs that recorded a second look of an entry, and runs that asked for one. */
    revisited: number;
    revisitAsked: number;
    /** Candidates with nearby variants, and their siblings by disposition. */
    variantEntries: number;
    affected: number;
    guardedSiblings: number;
    notExamined: number;
    /** Entries that suggest the variant-analysis method. */
    suggestions: number;
    boundaries: number;
    gaps: number;
  };
}

/** What a finding card shows: the path entries recorded for the guarantee its candidate names, and its variants. */
export interface PathsRow {
  /** null: the candidate names no guarantee (it has a row for its variants only). */
  guaranteeKey: string | null;
  entries: Array<{ question: PathQuestion; key: string }>;
  /** The finding is the candidate of a variants entry, or an affected sibling of one (absent otherwise). */
  variant?: { role: "candidate" | "sibling"; of: number; rootCauseKey: string | null; standing: VariantStanding | null; searchState: VariantSearchState | null; siblings: number };
}

function refOf(v: Rec): PathsRef | null {
  if (typeof v.path !== "string" || v.path === "") return null;
  return { path: v.path, line: typeof v.line === "number" ? v.line : null };
}

const nullable = (v: unknown, s: (x: string) => string): string | null => (text(v) === "" ? null : s(text(v)));

/** The stages between the last one the code signals and the one it promises (null when the code reaches the promise). */
export function missingTransition(points: ReadonlyArray<{ stage: string }>, promised: string): CompletionView["missing"] {
  const target = STAGES.indexOf(promised);
  if (target < 0) return null;
  const reached = points.reduce((n, p) => Math.max(n, STAGES.indexOf(p.stage)), -1);
  return reached >= target ? null : { from: reached < 0 ? null : (STAGES[reached] as CompletionStage), to: STAGES[target] as CompletionStage };
}

/** The accepted answer of one question (null when it was not asked or has none; an unusable answer is a gap). */
function answerOf(hunt: unknown, question: PathQuestion, gaps: PathsGap[], scrub: (s: string) => string): Rec | null {
  const r = isRec(hunt) ? hunt[question] : undefined;
  if (!isRec(r)) return null;
  if (r.state === "omitted" || r.state === "dropped") {
    gaps.push({ question, state: r.state, problem: r.state === "dropped" ? scrub(text(r.problem)) : null });
    return null;
  }
  if (r.state !== "answered" || !isRec(r.value)) return null;
  for (const p of list(r.problems)) if (text(p) !== "") gaps.push({ question, state: "left-out", problem: scrub(text(p)) });
  return r.value;
}

function entriesOf(hunt: unknown, question: EntryQuestion, gaps: PathsGap[], scrub: (s: string) => string): Rec[] {
  const value = answerOf(hunt, question, gaps, scrub);
  return value ? list(value.entries).filter(isRec).filter((e) => text(e.key) !== "") : [];
}

function revisitOf(hunt: unknown, gaps: PathsGap[], s: (x: string) => string, owner: (key: string) => EntryQuestion | null): RevisitView | null {
  const v = answerOf(hunt, "revisit", gaps, s);
  if (!v || text(v.reason) === "") return null;
  if (v.none === "no-eligible-path") return { kind: "none", reason: s(text(v.reason)) };
  if (text(v.of) === "" || !CHANGES.includes(text(v.changed)) || !CONCLUSIONS.includes(text(v.conclusion))) return null;
  const evidence = list(v.evidence).filter(isRec).flatMap((e) => refOf(e) ?? []);
  return { kind: "revisited", of: text(v.of), question: owner(text(v.of)), premise: s(text(v.premise)), changed: text(v.changed) as RevisitChange, evidence, conclusion: text(v.conclusion) as RevisitConclusion, reason: s(text(v.reason)) };
}

/** The variants entries of a run, each linked to its finding and to how the search for its variants went. */
function variantsOf(ctx: EvidenceContext, runId: string, hunt: unknown, gaps: PathsGap[]): VariantsView[] {
  const s = ctx.scrub;
  const value = answerOf(hunt, "variants", gaps, s);
  if (!value) return [];
  const refOfId = (id: unknown): OccurrenceRef | null => (typeof id === "string" && id !== "" ? `${runId}/${id}` : null);
  const out: VariantsView[] = [];
  for (const e of list(value.entries).filter(isRec)) {
    if (typeof e.of !== "number" || !SEARCHES.includes(text(e.search))) continue;
    const ref = refOfId(e.candidateId);
    const occurrence = ref ? ctx.occurrences.find((o) => o.ref === ref) ?? null : null;
    const c = isRec(e.candidate) ? e.candidate : {};
    const siblings = list(e.siblings).filter(isRec).flatMap((sb): VariantSiblingView[] => {
      const at = refOf(sb);
      if (!at || !DIMENSIONS_VARIED.includes(text(sb.varied)) || !DISPOSITIONS.includes(text(sb.disposition))) return [];
      const disposition = text(sb.disposition) as SiblingDisposition;
      // A sibling the review could not examine carries no evidence: nothing is credited for it.
      const evidence = disposition === "not-examined" ? [] : list(sb.evidence).filter(isRec).flatMap((x) => refOf(x) ?? []);
      return [{ ...at, varied: text(sb.varied) as VariantDimension, sharedPremise: s(text(sb.shared_premise)), difference: s(text(sb.difference)), disposition, evidence, reason: s(text(sb.reason)), ref: disposition === "affected" ? refOfId(sb.candidateId) : null }];
    });
    out.push({
      of: e.of,
      ref,
      title: s(occurrence?.title ?? text(c.title)),
      at: refOf(c),
      precondition: s(text(e.precondition)),
      rootCauseKey: text(e.root_cause_key) || null,
      standing: STANDINGS.includes(text(e.standing)) ? (text(e.standing) as VariantStanding) : null,
      siblings,
      search: text(e.search) as VariantSearch,
      suggestion: nullable(e.suggestion, s),
      searchState: occurrence ? variantSearchOf(occurrence, ctx) : null,
    });
  }
  return out;
}

function runView(ctx: EvidenceContext, runId: string, doc: Rec): PathsRunView {
  const s = ctx.scrub;
  const gaps: PathsGap[] = [];
  const routes: RouteView[] = [];
  for (const e of entriesOf(doc.hunt, "routes", gaps, s)) {
    const actors = list(e.actors).filter(isRec).flatMap((a) => {
      const ref = refOf(a);
      return ref && ROLES.includes(text(a.role)) ? [{ name: s(text(a.name)), role: text(a.role) as RouteRole, ...ref }] : [];
    });
    const findings = list(e.findings).filter(isRec).filter((f) => FINDINGS.includes(text(f.kind))).map((f) => ({ kind: text(f.kind) as RouteFindingKind, detail: s(text(f.detail)) }));
    routes.push({ key: text(e.key), guaranteeKey: text(e.guarantee_key), effect: s(text(e.effect)), actors, exclusive: e.exclusive === true, findings, boundary: nullable(e.boundary, s) });
  }
  const completion: CompletionView[] = [];
  for (const e of entriesOf(doc.hunt, "completion", gaps, s)) {
    if (!STAGES.includes(text(e.promised))) continue;
    const points = list(e.points).filter(isRec).flatMap((p) => {
      const ref = refOf(p);
      return ref && STAGES.includes(text(p.stage)) ? [{ stage: text(p.stage) as CompletionStage, signal: s(text(p.signal)), ...ref }] : [];
    });
    const promised = text(e.promised) as CompletionStage;
    completion.push({ key: text(e.key), guaranteeKey: text(e.guarantee_key), points, promised, missing: missingTransition(points, promised), premature: nullable(e.premature, s), recovery: nullable(e.recovery, s) });
  }
  const lifetime: LifetimeView[] = [];
  for (const e of entriesOf(doc.hunt, "lifetime", gaps, s)) {
    const resources = list(e.resources).filter(isRec).flatMap((r) => {
      const ref = refOf(r);
      return ref && RESOURCES.includes(text(r.kind)) ? [{ kind: text(r.kind) as ResourceKind, ...ref, releasedAt: nullable(r.released_at, s) }] : [];
    });
    const reuse = isRec(e.reuse) && text(e.reuse.identity) !== "" ? { identity: s(text(e.reuse.identity)), guard: nullable(e.reuse.guard, s), effect: nullable(e.reuse.effect, s) } : null;
    lifetime.push({ key: text(e.key), guaranteeKey: text(e.guarantee_key), owner: s(text(e.owner)), states: list(e.states).map((x) => s(text(x))).filter((x) => x !== ""), resources, reuse });
  }
  const traces: TraceView[] = [];
  for (const e of entriesOf(doc.hunt, "traces", gaps, s)) {
    const back = isRec(e.backward) ? e.backward : {};
    const effect = isRec(back.effect) ? refOf(back.effect) : null;
    if (!effect) continue;
    const forward = list(e.forward).filter(isRec).flatMap((st) => {
      const ref = refOf(st);
      return ref ? [{ step: s(text(st.step)), ...ref }] : [];
    });
    const producers = list(back.producers).filter(isRec).flatMap((p) => {
      const ref = refOf(p);
      return ref ? [{ guarded: p.guarded === true, guard: p.guarded === true ? nullable(p.guard, s) : null, ...ref }] : [];
    });
    const unresolved = list(e.unresolved).filter(isRec).map((u) => ({ link: s(text(u.link)), reason: s(text(u.reason)) }));
    traces.push({ key: text(e.key), guaranteeKey: text(e.guarantee_key), forward, effect, producers, reconciled: s(text(e.reconciled)), unresolved });
  }
  const owner = (key: string): EntryQuestion | null => {
    if (routes.some((x) => x.key === key)) return "routes";
    if (completion.some((x) => x.key === key)) return "completion";
    if (lifetime.some((x) => x.key === key)) return "lifetime";
    if (traces.some((x) => x.key === key)) return "traces";
    return null;
  };
  const revisitAsked = isRec(doc.hunt) && isRec(doc.hunt.revisit);
  const revisit = revisitOf(doc.hunt, gaps, s, owner);
  const variants = variantsOf(ctx, runId, doc.hunt, gaps);
  const candidates = ctx.occurrences.filter((o) => o.runId === runId && typeof o.details.guarantee_key === "string").map((o) => ({ ref: o.ref, guaranteeKey: text(o.details.guarantee_key) }));
  return { runId, routes, completion, lifetime, traces, revisitAsked, revisit, variants, gaps, candidates };
}

function build(ctx: EvidenceContext): PathsData | null {
  const runs: PathsRunView[] = [];
  for (const run of ctx.runs) {
    const doc = ctx.readEvidence(run.runId, BEHAVIOR);
    if (!isRec(doc) || doc.kind !== "semantic-general-review-behavior" || !isRec(doc.hunt)) continue;
    const hunt = doc.hunt;
    // A review that was never asked these questions (another version, another module) has nothing for this section.
    if (!PATH_QUESTIONS.some((q) => isRec(hunt[q]))) continue;
    runs.push(runView(ctx, run.runId, doc));
  }
  if (runs.length === 0) return null;
  const routes = runs.flatMap((r) => r.routes);
  const completion = runs.flatMap((r) => r.completion);
  const lifetime = runs.flatMap((r) => r.lifetime);
  const traces = runs.flatMap((r) => r.traces);
  const boundaries = routes.filter((r) => r.boundary !== null).length;
  const unresolved = traces.reduce((n, tr) => n + tr.unresolved.length, 0);
  const variants = runs.flatMap((r) => r.variants);
  const siblings = variants.flatMap((v) => v.siblings);
  const notExamined = siblings.filter((x) => x.disposition === "not-examined").length;
  return {
    runs,
    counts: {
      examined: routes.length + completion.length + lifetime.length + traces.length,
      routes: routes.length,
      completion: completion.length,
      lifetime: lifetime.length,
      findings: routes.reduce((n, r) => n + r.findings.filter((f) => f.kind !== "none").length, 0),
      incomplete: completion.filter((c) => c.missing !== null || c.premature !== null).length,
      unreleased: lifetime.reduce((n, l) => n + l.resources.filter((r) => r.releasedAt === null).length, 0),
      unguarded: lifetime.filter((l) => l.reuse !== null && l.reuse.guard === null).length,
      traces: traces.length,
      unguardedProducers: traces.reduce((n, tr) => n + tr.producers.filter((p) => !p.guarded).length, 0),
      unresolved,
      revisited: runs.filter((r) => r.revisit?.kind === "revisited").length,
      revisitAsked: runs.filter((r) => r.revisitAsked).length,
      variantEntries: variants.length,
      affected: siblings.filter((x) => x.disposition === "affected").length,
      guardedSiblings: siblings.filter((x) => x.disposition === "guarded").length,
      notExamined,
      suggestions: variants.filter((v) => v.search === "suggest-variant-analysis").length,
      boundaries,
      // A sibling the review could not examine is an unresolved verification suggestion: it counts as a gap.
      gaps: boundaries + unresolved + notExamined + runs.reduce((n, r) => n + r.gaps.length, 0),
    },
  };
}

const at = (ref: PathsRef): string => (ref.line === null ? ref.path : `${ref.path}:${ref.line}`);
const word = (id: string): string => id.replace(/-/g, "_");

export const PATHS_SECTION: EvidenceSection<PathsData> = {
  id: "paths",
  phase: "trace",
  order: 200,
  primary: true,
  build,
  facts: (data) => [
    { mascot: "trace", key: "semev_paths_examined", count: data.counts.examined },
    // Only a review that asked for a second look (Deep) counts it: how many runs recorded one, of how many asked.
    ...(data.counts.revisitAsked > 0 ? [{ mascot: "trace" as const, key: "semev_paths_revisited", count: data.counts.revisited, of: data.counts.revisitAsked }] : []),
    // Nearby variants: how many siblings were found affected, of how many the hunt looked at.
    ...(data.counts.variantEntries > 0 ? [{ mascot: "trace" as const, key: "semev_paths_variants_fact", count: data.counts.affected, of: data.counts.affected + data.counts.guardedSiblings + data.counts.notExamined }] : []),
  ],
  words(data, t, detail) {
    const c = data.counts;
    const lines = [t.t("semev_paths_summary", { routes: c.routes, completion: c.completion, lifetime: c.lifetime, findings: c.findings, incomplete: c.incomplete, unreleased: c.unreleased, unguarded: c.unguarded })];
    if (c.traces > 0) lines.push(t.t("semev_paths_traces_summary", { traces: c.traces, unguarded: c.unguardedProducers, unresolved: c.unresolved }));
    if (c.revisitAsked > 0) lines.push(t.t("semev_paths_revisited", { count: c.revisited, of: c.revisitAsked }));
    if (c.variantEntries > 0) lines.push(t.t("semev_paths_variants_summary", { entries: c.variantEntries, affected: c.affected, guarded: c.guardedSiblings, unexamined: c.notExamined, suggestions: c.suggestions }));
    lines.push(t.t("semev_paths_described"));
    if (c.gaps > 0) lines.push(t.t("semev_paths_gaps", { count: c.gaps }));
    if (detail === "concise") return lines;
    for (const run of data.runs) {
      for (const r of run.routes) {
        lines.push(`- ${t.t("semev_paths_route", { key: r.key, guarantee: r.guaranteeKey })} ${t.data(r.effect)} (${t.t(r.exclusive ? "semev_paths_exclusive" : "semev_paths_shared")})`);
        for (const a of r.actors) lines.push(`  - ${t.t(`semev_paths_role_${a.role}`)} ${t.data(a.name)} ${t.data(at(a))}`);
        for (const f of r.findings) lines.push(`  - ${t.t(`semev_paths_finding_${word(f.kind)}`)}${f.detail ? ` ${t.data(f.detail)}` : ""}`);
        if (r.boundary) lines.push(`  - ${t.t("semev_paths_boundary")} ${t.data(r.boundary)}`);
      }
      for (const cp of run.completion) {
        lines.push(`- ${t.t("semev_paths_completion", { key: cp.key, guarantee: cp.guaranteeKey })} ${t.t("semev_paths_promised", { stage: t.t(`semev_paths_stage_${cp.promised}`) })}`);
        for (const p of cp.points) lines.push(`  - ${t.t(`semev_paths_stage_${p.stage}`)}: ${t.data(p.signal)} ${t.data(at(p))}`);
        if (cp.missing) lines.push(`  - ${t.t("semev_paths_missing", { from: cp.missing.from ? t.t(`semev_paths_stage_${cp.missing.from}`) : t.t("semev_paths_stage_none"), to: t.t(`semev_paths_stage_${cp.missing.to}`) })}`);
        if (cp.premature) lines.push(`  - ${t.t("semev_paths_premature")} ${t.data(cp.premature)}`);
        lines.push(`  - ${cp.recovery ? `${t.t("semev_paths_recovery")} ${t.data(cp.recovery)}` : t.t("semev_paths_no_recovery")}`);
      }
      for (const l of run.lifetime) {
        lines.push(`- ${t.t("semev_paths_lifetime", { key: l.key, guarantee: l.guaranteeKey })} ${t.data(l.owner)} (${l.states.map((x) => t.data(x)).join(" > ")})`);
        for (const r of l.resources) lines.push(`  - ${t.t(`semev_paths_resource_${r.kind}`)} ${t.data(at(r))}: ${r.releasedAt ? `${t.t("semev_paths_released")} ${t.data(r.releasedAt)}` : t.t("semev_paths_never_released")}`);
        if (l.reuse) {
          lines.push(`  - ${t.t("semev_paths_reuse")} ${t.data(l.reuse.identity)}`);
          if (l.reuse.guard) lines.push(`    - ${t.t("semev_paths_guard")} ${t.data(l.reuse.guard)}`);
          if (l.reuse.effect) lines.push(`    - ${t.t("semev_paths_effect")} ${t.data(l.reuse.effect)}`);
        }
      }
      for (const tr of run.traces) {
        lines.push(`- ${t.t("semev_paths_trace", { key: tr.key, guarantee: tr.guaranteeKey })} ${t.data(tr.reconciled)}`);
        for (const st of tr.forward) lines.push(`  - ${t.t("semev_paths_forward")} ${t.data(st.step)} ${t.data(at(st))}`);
        lines.push(`  - ${t.t("semev_paths_effect_at")} ${t.data(at(tr.effect))}`);
        for (const p of tr.producers) lines.push(`  - ${t.t("semev_paths_producer")} ${t.data(at(p))}: ${p.guard ? `${t.t("semev_paths_guarded_by")} ${t.data(p.guard)}` : t.t("semev_paths_unguarded")}`);
        for (const u of tr.unresolved) lines.push(`  - ${t.t("semev_paths_unresolved")} ${t.data(u.link)}: ${t.data(u.reason)}`);
      }
      if (run.revisit?.kind === "revisited") {
        const rv = run.revisit;
        lines.push(`- ${t.t("semev_paths_revisit", { of: rv.of, changed: t.t(`semev_paths_changed_${word(rv.changed)}`), conclusion: t.t(`semev_paths_conclusion_${word(rv.conclusion)}`) })}`);
        lines.push(`  - ${t.t("semev_paths_premise")} ${t.data(rv.premise)}`);
        for (const e of rv.evidence) lines.push(`  - ${t.t("semev_paths_read_at")} ${t.data(at(e))}`);
        lines.push(`  - ${t.t("semev_paths_reason")} ${t.data(rv.reason)}`);
      } else if (run.revisit?.kind === "none") {
        lines.push(`- ${t.t("semev_paths_revisit_none")} ${t.data(run.revisit.reason)}`);
      }
      for (const v of run.variants) {
        lines.push(`- ${t.t("semev_paths_variants_of", { of: v.of, standing: v.standing ? t.t(`semev_paths_standing_${word(v.standing)}`) : t.t("semev_paths_standing_unknown") })} ${t.data(v.title)}${v.at ? ` ${t.data(at(v.at))}` : ""}`);
        lines.push(`  - ${t.t("semev_paths_precondition")} ${t.data(v.precondition)}`);
        for (const sb of v.siblings) {
          lines.push(`  - ${t.t(`semev_paths_disposition_${word(sb.disposition)}`)} ${t.data(at(sb))} (${t.t(`semev_paths_varied_${word(sb.varied)}`)}): ${t.data(sb.difference)}`);
          for (const e of sb.evidence) lines.push(`    - ${t.t("semev_paths_read_at")} ${t.data(at(e))}`);
          lines.push(`    - ${t.t("semev_paths_reason")} ${t.data(sb.reason)}`);
        }
        if (v.suggestion) lines.push(`  - ${t.t("semev_paths_suggest_variant_analysis")} ${t.data(v.suggestion)}`);
        if (v.searchState) lines.push(`  - ${t.t(`semev_paths_search_${word(v.searchState)}`)}`);
      }
      for (const gap of run.gaps) lines.push(`- ${t.t(`semev_paths_gap_${word(gap.state)}`, { question: t.t(`semev_paths_question_${gap.question}`) })}${gap.problem ? ` ${t.data(gap.problem)}` : ""}`);
    }
    return lines;
  },
  rows(data) {
    const out: Record<OccurrenceRef, PathsRow> = {};
    for (const run of data.runs) {
      const byGuarantee = new Map<string, PathsRow["entries"]>();
      const add = (question: EntryQuestion, e: { key: string; guaranteeKey: string }) => byGuarantee.set(e.guaranteeKey, [...(byGuarantee.get(e.guaranteeKey) ?? []), { question, key: e.key }]);
      for (const e of run.routes) add("routes", e);
      for (const e of run.completion) add("completion", e);
      for (const e of run.lifetime) add("lifetime", e);
      for (const e of run.traces) add("traces", e);
      // A candidate that names a guarantee with path entries gets a row, and so does one with nearby variants.
      for (const c of run.candidates) {
        const entries = byGuarantee.get(c.guaranteeKey);
        if (entries) out[c.ref] = { guaranteeKey: c.guaranteeKey, entries };
      }
      for (const v of run.variants) {
        const variant = { of: v.of, rootCauseKey: v.rootCauseKey, standing: v.standing, searchState: v.searchState, siblings: v.siblings.length };
        if (v.ref) out[v.ref] = { ...(out[v.ref] ?? { guaranteeKey: null, entries: [] }), variant: { role: "candidate", ...variant } };
        for (const sb of v.siblings) if (sb.ref && !out[sb.ref]?.variant) out[sb.ref] = { ...(out[sb.ref] ?? { guaranteeKey: null, entries: [] }), variant: { role: "sibling", ...variant } };
      }
    }
    return out;
  },
};
