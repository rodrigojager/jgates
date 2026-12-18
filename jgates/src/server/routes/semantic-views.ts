// Read-only views of the Semantic/AI area of the UI: the options of a run (saved settings, methods per purpose, rigor
// reserves, prerequisites), the AI mascots of one Semantic run, the results summary of one run (examined now / reused /
// unresolved / out of scope, scope completion apart from repository coverage, confirmation apart from severity, usage,
// the reproduction state of each finding read from the reproduction runs that started from it)
// and the mascots of a sequence, where each gate keeps its own family: the Quality snapshot comes only from the Quality
// projection (core/mascots) of the Quality run, the Semantic one only from core/semantic-mascots. Nothing here starts,
// changes or cancels a run (that is semantic-runs.ts), and every file is found by run ID, never by a path from the request.
import fs from "node:fs";
import path from "node:path";
import { AGENT_WOULD_FOLLOW, INVESTIGATION_RECORD, RESERVE_FRACTION, DEFAULT_CALLS } from "../../core/semantic-executor/index.js";
import { projectSemanticMascots, type SemanticMascotSnapshot, type SemanticStageInput } from "../../core/semantic-mascots/index.js";
import { EXECUTION_FILE, INELIGIBLE_SEED_METHODS, REPRODUCTION_METHOD, runnerForSource } from "../../core/semantic-modules/reproduction/index.js";
import { DEPENDENCY_DEPLOYMENT_METHOD, DEPENDENCY_DEPLOYMENT_REPORT } from "../../core/semantic-modules/dependency-deployment/index.js";
import { headlineOf } from "../../core/semantic/final-report.js";
import { RUN_OPTIONS } from "../../core/semantic/run-options.js";
import { FINDING_ID_PATTERN, SEMANTIC_RUN_ID_PATTERN, buildSemanticPlan, explanationOf, findSelection, resolvedFindings, readSemanticRun, reproductionOf, resolveQualityRun, resumeAvailability, semanticMethodCatalog, type RunReproduction, type SemanticRunView } from "../../core/semantic/index.js";
import { SCOPE_LEDGER_FILE, SCOPE_RECORD_FILE, SEMANTIC_PURPOSES, SEMANTIC_RIGORS, type SemanticPurpose } from "../../core/semantic-scope/index.js";
import { SEQUENCE_ID_PATTERN, readSequence } from "../../core/sequence/index.js";
import type { RunResult } from "../../core/run/types.js";
import { translator } from "../../i18n/index.js";
import { HttpError, refuse } from "../http.js";
import { runMascots } from "../mascots.js";
import type { RouteDefinition, ServerContext } from "../types.js";

const tSequence = translator("sequence");
const tSemantic = translator("semantic");

type Rec = Record<string, unknown>;

const runParams = { type: "object", properties: { id: { type: "string", pattern: SEMANTIC_RUN_ID_PATTERN } }, required: ["id"], additionalProperties: false };
const reproductionParams = { type: "object", properties: { id: { type: "string", pattern: SEMANTIC_RUN_ID_PATTERN }, candidate: { type: "string", pattern: FINDING_ID_PATTERN } }, required: ["id", "candidate"], additionalProperties: false };
const sequenceParams = { type: "object", properties: { id: { type: "string", pattern: SEQUENCE_ID_PATTERN } }, required: ["id"], additionalProperties: false };

const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** A JSON file inside a run folder (null when it is missing, unreadable or not an object; symlinks are not followed). */
function readRunJson(dir: string, rel: string): Rec | null {
  const file = path.join(dir, ...rel.split("/"));
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return isRec(value) ? value : null;
  } catch {
    return null;
  }
}

function semanticRunOr404(server: ServerContext, id: string): SemanticRunView {
  const view = readSemanticRun(server.home, server.workspace.id, id);
  if (!view) throw refuse(404, "RUN_NOT_FOUND", { runId: id });
  return view;
}

/** The investigation record of a run: the final one in the outcome, else the checkpoint the executor writes while it goes. */
function investigationOf(view: SemanticRunView): Rec | null {
  const fromOutcome = view.result?.semanticRun?.outcome?.investigation;
  if (isRec(fromOutcome)) return fromOutcome;
  return readRunJson(view.dir, INVESTIGATION_RECORD);
}

/**
 * The stage records the AI mascots are projected from, all from the run's own files: the run's steps (the context step
 * and the review step) and, when the review is an investigation, its module stages instead of the single review step.
 */
export function semanticStagesOf(view: SemanticRunView): SemanticStageInput[] {
  const steps = list(view.result?.stages).filter(isRec);
  const investigation = investigationOf(view);
  const moduleId = isRec(investigation?.module) && typeof investigation.module.id === "string" ? investigation.module.id : null;
  const moduleStages = list(investigation?.stages)
    .filter(isRec)
    .filter((s) => typeof s.id === "string" && typeof s.state === "string")
    .map((s): SemanticStageInput => ({
      id: moduleId && !String(s.id).includes("/") ? `${moduleId}/${String(s.id)}` : String(s.id),
      state: String(s.state),
      ...(typeof s.required === "boolean" ? { required: s.required } : {}),
    }));
  const out: SemanticStageInput[] = [];
  for (const step of steps) {
    const id = typeof step.id === "string" ? step.id : null;
    if (!id) continue;
    // The review step is the investigation itself: its module stages say who did what.
    if (id === "semantic-review" && moduleStages.length > 0) {
      out.push(...moduleStages);
      continue;
    }
    out.push({ id, state: typeof step.state === "string" ? step.state : "pending", required: true });
  }
  if (steps.length === 0) out.push(...moduleStages);
  return out;
}

/** The AI mascots of one Semantic run, from its actual state (live heartbeat, cancel, stage records). */
export function semanticMascotsOf(view: SemanticRunView): SemanticMascotSnapshot {
  const result = view.result;
  const cancelled = result?.stopped?.cause === "cancelled" || (result?.partial !== true && result?.decision === "cancelled");
  const skipped = result?.semanticRun?.outcome?.code === "METHOD_NOT_APPLICABLE";
  return projectSemanticMascots({ stages: semanticStagesOf(view), runId: view.runId, running: view.lifecycle === "running", cancelled, skipped });
}

/**
 * What an asvs-review run answered, from its requirements ledger (by requirement id only; never the official text): the
 * requirements examined and those not examinable with their reason. Null when the run has no such ledger.
 */
function asvsReviewOf(view: SemanticRunView): Rec | null {
  const methods: string[] = view.result?.semanticRun?.methods ?? [];
  if (!methods.includes("asvs-review")) return null;
  const ledger = readRunJson(view.dir, "evidence/asvs-review/requirements-ledger.json");
  const answers = list(ledger?.requirements).filter(isRec);
  const examined = answers.filter((a) => a.answer === "examined").map((a) => ({ id: String(a.id ?? ""), outcome: a.outcome === "finding" ? "finding" : "no-violation-found", references: list(a.references).length }));
  const notExaminable = answers.filter((a) => a.answer === "not-examinable").map((a) => ({ id: String(a.id ?? ""), reason: typeof a.reason === "string" ? a.reason : null, detail: typeof a.detail === "string" ? a.detail : null }));
  // The Quality run and level that decided which requirements were reviewed (the module's report, else what its
  // applicability check recorded before any context): the coverage map of this review is opened against them.
  const investigation = investigationOf(view);
  const recorded = [investigation?.report, investigation?.applicability].filter(isRec);
  const qualityRun = recorded.map((r) => r.qualityRun).find((v): v is string => typeof v === "string") ?? null;
  const recordedLevel = recorded.map((r) => r.level).find((v): v is number => typeof v === "number") ?? null;
  return {
    asvsVersion: typeof ledger?.asvsVersion === "string" ? ledger.asvsVersion : null,
    level: typeof ledger?.level === "number" ? ledger.level : recordedLevel,
    qualityRun,
    hasLedger: ledger !== null,
    examined,
    notExaminable,
  };
}

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const ratio = (part: number, whole: number): number | null => (whole > 0 ? Math.min(1, part / whole) : null);

function dependencyDeploymentOf(view: SemanticRunView): Rec | null {
  if (!view.result?.semanticRun?.methods?.includes(DEPENDENCY_DEPLOYMENT_METHOD)) return null;
  const doc = readRunJson(view.dir, DEPENDENCY_DEPLOYMENT_REPORT);
  if (doc?.schemaVersion !== 1 || doc.kind !== "semantic-dependency-deployment") return null;
  const string = (value: unknown): string => typeof value === "string" ? value : "";
  const review = (value: unknown) => isRec(value) ? {
    status: string(value.status),
    reason: string(value.reason),
    evidence: list(value.evidence).filter(isRec)
      .flatMap((e) => typeof e.path === "string" && Number.isSafeInteger(e.line) ? [{ role: string(e.role), path: e.path, line: e.line }] : []),
  } : null;
  return {
    commit: isRec(doc.target) ? string(doc.target.commit) || null : null,
    assessments: list(doc.assessments).filter(isRec).flatMap((a) => {
      if (!isRec(a.advisory) || !isRec(a.service)) return [];
      return [{
        key: string(a.key),
        advisory: { id: string(a.advisory.id), package: string(a.advisory.package), version: string(a.advisory.version), goSymbol: string(a.advisory.goSymbol) || null },
        service: { name: string(a.service.name), recipe: string(a.service.recipe), buildTarget: string(a.service.buildTarget) || null },
        status: string(a.status),
        reason: string(a.reason),
        trace: review(a.trace),
        verification: review(a.verification),
        goSymbolEvidence: string(a.goSymbolEvidence) || null,
      }];
    }),
  };
}

/** The results summary of one Semantic run, built from the run's records (plan, scope, ledger, outcome). */
export function semanticReportOf(view: SemanticRunView, reproduction: RunReproduction | null = null): Rec {
  const result = view.result;
  const outcome = result?.semanticRun?.outcome ?? null;
  const plan = view.plan;
  const planScope = isRec(plan?.scope) && isRec(plan.scope.resolution) ? plan.scope.resolution : null;
  const completion = isRec(planScope?.completion) ? planScope.completion : null;
  const scopeRecord = readRunJson(view.dir, SCOPE_RECORD_FILE);
  const units = isRec(scopeRecord?.units) ? scopeRecord.units : null;
  const ledger = readRunJson(view.dir, SCOPE_LEDGER_FILE);
  const ledgerUnits = list(ledger?.units).filter(isRec);
  const unitIds = (v: unknown): string[] => list(v).filter(isRec).map((u) => String(u.id ?? "")).filter(Boolean);
  const examined = unitIds(units?.examined);
  const reused = unitIds(units?.reused);
  const omitted = list(units?.omitted).filter(isRec).map((u) => ({ id: String(u.id ?? ""), reason: String(u.reason ?? "") }));
  const excluded = isRec(planScope?.exclusions) ? list(planScope.exclusions.excluded).filter(isRec).map((e) => ({
    id: String(e.path ?? ""),
    code: isRec(e.reason) && typeof e.reason.code === "string" ? e.reason.code : undefined,
    reason: isRec(e.reason) ? String(e.reason.message ?? "") : "",
  })) : [];
  const unresolved = ledgerUnits.filter((u) => u.state === "unresolved").map((u) => ({ id: String(u.id ?? ""), reason: isRec(u.reason) ? String(u.reason.message ?? "") : "" }));
  const withFindings = ledgerUnits.filter((u) => u.state === "findings").map((u) => String(u.id ?? ""));
  const subjects = count(completion?.subjects);
  const repositoryFiles = count(completion?.repositoryFiles);
  const covered = examined.length + reused.length;
  const investigation = investigationOf(view);
  const coverage = isRec(investigation?.coverage) ? investigation.coverage : null;
  const evidence = isRec(coverage?.evidence) ? coverage.evidence : null;
  const scopeRows = new Map<string, { code?: string; reasons: Set<string> }>();
  const addScopeReason = (id: string, reason: string, code?: string): void => {
    if (!id) return;
    const row = scopeRows.get(id) ?? { reasons: new Set<string>() };
    if (code && !row.code) row.code = code;
    if (reason.trim()) row.reasons.add(reason.trim());
    scopeRows.set(id, row);
  };
  for (const row of excluded) addScopeReason(row.id, row.reason, row.code);
  for (const row of omitted) addScopeReason(row.id, row.reason);
  // Files no method could examine (the host never sends them) and files outside what a targeted method examines are
  // not work left undone: the result shows them apart, with that reason, instead of among the unresolved ones. A file
  // the backend kept from its agent (the agent CLI would follow it as instructions) is said as such, not as a
  // sensitive file: another provider can review it.
  const apart = new Set<string>();
  for (const g of list(coverage?.gaps).filter(isRec)) {
    if ((g.code === "WITHHELD" || g.code === "OUT_OF_METHOD_FOCUS") && typeof g.path === "string") {
      apart.add(g.path);
      addScopeReason(g.path, typeof g.reason === "string" ? g.reason : "", g.code === "WITHHELD" && g.refusal === AGENT_WOULD_FOLLOW ? "WITHHELD_FROM_AGENT" : g.code);
    }
  }
  // Each finding with its candidate ID and its confirmation resolved against the reproduction runs: the same
  // resolution the final report and its exports use (core/semantic resolvedFindings).
  const findings = resolvedFindings(view, reproduction).map(({ finding: f, candidateId, ref, recorded, confirmation, link }) => {
    const file = typeof f.path === "string" ? f.path : null;
    // Whether a test runner of the container recipes runs the file (host-only: a name check, no engine call).
    const runner = file ? runnerForSource(file) : null;
    return {
      reproducible: runner === null ? { runner: null, code: "TEST_RUNNER_NOT_SUPPORTED" } : "runner" in runner ? { runner: runner.runner, code: null } : { runner: null, code: runner.code },
      severity: String(f.severity ?? "unknown"),
      // Shown as confirmed once a reproduction run confirmed it by execution; the stored run keeps what it recorded.
      confirmation,
      recordedConfirmation: recorded,
      evidenceBasis: link?.evidenceBasis ?? null,
      category: String(f.category ?? "general"),
      message: String(f.message ?? ""),
      path: typeof f.path === "string" ? f.path : null,
      line: typeof f.line === "number" ? f.line : null,
      candidateId,
      // The occurrence the evidence of the review shows for this finding (null: the conclusion linked no candidate).
      ref,
      reproduction: link ? { state: link.state, reason: link.reason, detail: link.detail, reproductionRunId: link.reproductionRunId, record: link.record, proposal: link.proposal } : { state: "none", reason: null, detail: null, reproductionRunId: null, record: null, proposal: null },
    };
  });
  const byConfirmation: Record<string, number> = { confirmed: 0, "needs-validation": 0, rejected: 0 };
  for (const f of findings) byConfirmation[f.confirmation] = (byConfirmation[f.confirmation] ?? 0) + 1;
  const bySeverity: Record<string, number> = {};
  for (const f of findings) bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
  const usage = isRec(investigation?.usage) ? investigation.usage : null;
  const callUnits = isRec(usage?.units) ? usage.units : null;
  const tokens = isRec(usage?.tokens) ? usage.tokens : null;
  const budget = isRec(investigation?.budget) ? investigation.budget : null;
  const unresolvedUnits = unresolved.filter((u) => !apart.has(u.id));
  const explanation = explanationOf(isRec(outcome) ? outcome : null, investigation);
  const toExamine = completion?.toExamine;
  const headline = headlineOf({
    decision: view.decision,
    investigation,
    explanation,
    source: units && typeof toExamine === "number" ? { covered, toExamine }
      : typeof coverage?.subjects === "number" && typeof coverage.examined === "number"
        ? { covered: coverage.examined, toExamine: coverage.subjects }
        : null,
    unresolved: unresolvedUnits.length,
  });
  return {
    runId: view.runId,
    lifecycle: view.lifecycle,
    decision: view.decision,
    complete: view.complete,
    partial: view.partial,
    reviewState: view.reviewState,
    /** The outcome's code, when it has one (METHOD_NOT_APPLICABLE: the method does not apply to this run). */
    code: typeof outcome?.code === "string" ? outcome.code : null,
    /** What a targeted method examines (null for a method that reviews the whole scope). */
    focus: typeof coverage?.focus === "string" ? coverage.focus : null,
    reason: typeof outcome?.reason === "string" ? outcome.reason : null,
    explanation,
    headline,
    summary: typeof result?.summary === "string" ? result.summary : null,
    purpose: typeof plan?.purpose === "string" ? plan.purpose : null,
    rigor: typeof plan?.rigor === "string" ? plan.rigor : null,
    methods: result?.semanticRun?.methods ?? [],
    // The run options the run used, with their origin and what of the policy was not applied: as its result recorded
    // them, or as its plan resolved them while it runs.
    effectiveOptions: list(result?.semanticRun?.effectiveOptions ?? plan?.effectiveOptions).filter(isRec).map((o) => ({ id: String(o.id ?? ""), value: String(o.value ?? ""), origin: String(o.origin ?? "default"), locked: typeof o.locked === "string" ? o.locked : null, notApplied: typeof o.notApplied === "string" ? o.notApplied : null })),
    provider: view.provider,
    model: view.model,
    mode: typeof planScope?.mode === "string" ? planScope.mode : null,
    units: {
      examinedNow: examined,
      reused,
      unresolved: unresolvedUnits,
      outOfScope: [...scopeRows].map(([id, { code, reasons }]) => ({ id, ...(code ? { code } : {}), reason: [...reasons].join("; ") })),
      withFindings,
    },
    scope: {
      subjects,
      toExamine: count(completion?.toExamine),
      covered,
      repositoryFiles,
      claim: typeof completion?.claim === "string" ? completion.claim : null,
      /** Share of the declared scope that was examined now or carried by reuse: never the repository's coverage. */
      completion: ratio(covered, subjects),
      /** Share of the repository's files that this run's conclusions cover. */
      repositoryCoverage: ratio(covered, repositoryFiles),
      inheritedCoverage: isRec(planScope?.inheritedCoverage) ? planScope.inheritedCoverage.state ?? null : null,
    },
    investigation: coverage
      ? {
          basis: coverage.basis ?? null,
          subjects: count(coverage.subjects),
          examined: count(coverage.examined),
          notExamined: count(coverage.notExamined),
          evidence: evidence ? { observed: count(evidence.observed), declared: count(evidence.declared), available: count(evidence.available) } : null,
          gaps: list(coverage.gaps).filter(isRec).slice(0, 200),
        }
      : null,
    findings,
    /** The ASVS review's answers (null when the run did not run that method). */
    asvsReview: asvsReviewOf(view),
    dependencyDeployment: dependencyDeploymentOf(view),
    /**
     * The reproduction state of the run's findings (none, attempted with the reason, confirmed by execution) and the
     * reproduction runs, read from the runs that started from this one; for a reproduction run, the run it reproduces.
     */
    reproduction,
    /** Whether the run's methods read source code, so its needs-validation findings can be reproduced (not a reproduction run itself). */
    reproducible: (result?.semanticRun?.methods ?? []).length > 0 && (result?.semanticRun?.methods ?? []).every((m: string) => !INELIGIBLE_SEED_METHODS.has(m)),
    /** The earlier run this one continues: the stages that stand from it and the calls it had spent (null otherwise). */
    resumedFrom: isRec(investigation?.resumedFrom)
      ? { runId: String(investigation.resumedFrom.runId ?? ""), stages: list(investigation.resumedFrom.stages).map(String), calls: isRec(investigation.resumedFrom.usage) ? count(investigation.resumedFrom.usage.calls) : 0 }
      : null,
    confirmation: byConfirmation,
    severity: bySeverity,
    usage: {
      calls: count(outcome?.calls),
      durationMs: typeof outcome?.durationMs === "number" ? outcome.durationMs : null,
      cost: outcome?.cost ?? null,
      units: callUnits ? {
        turns: count(callUnits.turns),
        processes: count(callUnits.processes),
        processTurns: count(callUnits.processTurns),
        processesWithoutTurns: count(callUnits.processesWithoutTurns),
      } : null,
      tokens: tokens ? {
        input: count(tokens.input),
        output: count(tokens.output),
        reported: tokens.reported === true,
        ...(typeof tokens.overrun === "number" ? { overrun: count(tokens.overrun) } : {}),
      } : null,
      budget: budget ? { limits: budget.limits ?? null, reserve: budget.reserve ?? null, exhausted: budget.exhausted ?? null } : null,
    },
  };
}

export const routes: RouteDefinition[] = [
  {
    // What the configuration and setup screens offer: the saved settings (jgates.yml), the methods each purpose plans,
    // the rigors with their validation reserve and default call budget, the prerequisites and the blockers.
    method: "GET",
    path: "/api/semantic/options",
    query: { type: "object", properties: { purpose: { enum: [...SEMANTIC_PURPOSES] } }, additionalProperties: false },
    handler({ query, server }) {
      const purpose = (query.purpose as SemanticPurpose | undefined) ?? "general-review";
      const plan = buildSemanticPlan({ workspacePath: server.workspace.path, home: server.home, purpose });
      const latest = resolveQualityRun(server.home, server.workspace.id, "latest");
      return {
        status: 200,
        json: {
          schemaVersion: 1,
          status: "OK",
          gate: "semantic",
          purpose,
          purposes: [...SEMANTIC_PURPOSES],
          rigors: SEMANTIC_RIGORS.map((id) => ({ id, reserve: RESERVE_FRACTION[id], defaultCalls: DEFAULT_CALLS[id] })),
          methods: plan.methods,
          // Every method this build knows (the setup offers them for an explicit selection), with availability. Not
          // confirm-by-reproduction: it starts from a finding of an earlier run ("Try to reproduce", with its own cost
          // confirmation), never as a method of a new review.
          catalog: semanticMethodCatalog().filter((m) => m.id !== REPRODUCTION_METHOD),
          settings: plan.settings,
          controls: plan.scope.controls,
          prerequisites: plan.prerequisites,
          ready: plan.ready,
          blockers: plan.blockers,
          latestQualityRun: latest?.runId ?? null,
          // Every run option with what a request inherits in this workspace: the value, its origin (policy, project or
          // default), why the policy fixes it, and the values a request may choose.
          runOptions: RUN_OPTIONS.map((spec) => {
            const effective = plan.effectiveOptions.find((o) => o.id === spec.id);
            return { ...spec, value: effective?.value ?? spec.defaults[plan.rigor], origin: effective?.origin ?? "default", locked: effective?.locked ?? null, allowed: effective?.allowed ?? [...spec.values] };
          }),
        },
      };
    },
  },
  {
    method: "GET",
    path: "/api/semantic/runs/:id/mascots",
    params: runParams,
    handler({ params, server }) {
      const view = semanticRunOr404(server, params.id as string);
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", runId: view.runId, lifecycle: view.lifecycle, mascots: semanticMascotsOf(view) } };
    },
  },
  {
    method: "GET",
    path: "/api/semantic/runs/:id/report",
    params: runParams,
    handler({ params, server }) {
      const view = semanticRunOr404(server, params.id as string);
      const reproduction = reproductionOf(server.home, server.workspace.id, view);
      // Whether the run can be continued by a new one, and with which stages standing: what the result offers.
      const availability = resumeAvailability(server.home, server.workspace.id, view.runId);
      // When it cannot, the reason and the next step in the person's language (the same sentences the refusal of a
      // resume request carries), so the result always says why and what to do instead.
      const resume = availability.available
        ? { available: true, completed: availability.completed, remaining: availability.remaining }
        : { available: false, code: availability.code, message: tSemantic(`semantic_api_${availability.code.toLowerCase()}`, { runId: view.runId }), fix: tSemantic(`semantic_api_${availability.code.toLowerCase()}_fix`) };
      // selection: the queue this run belongs to (null for a run on its own), so its result leads back to the queue's report.
      const selection = findSelection(server.home, server.workspace.id, view.runId)?.selectionId ?? null;
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", report: { ...semanticReportOf(view, reproduction), resume, selection }, mascots: semanticMascotsOf(view) } };
    },
  },
  {
    // The reproduction state of each finding of one run (none, attempted with the reason, confirmed by execution) with
    // the reproduction run it comes from. Read from the reproduction runs that name it: the run itself is never rewritten.
    method: "GET",
    path: "/api/semantic/runs/:id/reproduction",
    params: runParams,
    handler({ params, server }) {
      const view = semanticRunOr404(server, params.id as string);
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", runId: view.runId, reproduction: reproductionOf(server.home, server.workspace.id, view) } };
    },
  },
  {
    // The test and the masked output of the reproduction of one finding (its candidate ID in this run), read from the
    // reproduction run that tried it: the reproducer file as the model wrote it, and what its execution printed. Both
    // are shown as text only; nothing is executed or written.
    method: "GET",
    path: "/api/semantic/runs/:id/reproduction/:candidate",
    params: reproductionParams,
    handler({ params, server }) {
      const view = semanticRunOr404(server, params.id as string);
      const candidate = params.candidate as string;
      const found = reproductionOf(server.home, server.workspace.id, view).findings.find((f) => f.candidateId === candidate) ?? null;
      if (!found || !found.reproductionRunId) throw refuse(404, "RUN_NOT_FOUND", { runId: `${view.runId}/${candidate}` });
      const reproRun = readSemanticRun(server.home, server.workspace.id, found.reproductionRunId);
      const executions = list(readRunJson(reproRun?.dir ?? view.dir, EXECUTION_FILE)?.executions).filter(isRec);
      const execution = [...executions].reverse().find((e) => isRec(e.finding) && e.finding.candidateId === candidate) ?? null;
      const reproducer = isRec(execution?.reproducer) ? execution.reproducer : null;
      const sha = typeof reproducer?.sha256 === "string" ? reproducer.sha256 : null;
      let content: string | null = null;
      const investigation = reproRun ? investigationOf(reproRun) : null;
      for (const stage of list(investigation?.stages).filter(isRec)) {
        for (const ctx of list(stage.contexts).filter(isRec)) {
          const test = isRec(ctx.accepted) && isRec(ctx.accepted.test) ? ctx.accepted.test : null;
          if (test && sha && test.sha256 === sha && typeof test.content === "string") content = test.content;
        }
      }
      const run = isRec(execution?.run) ? execution.run : null;
      return {
        status: 200,
        json: {
          schemaVersion: 1,
          status: "OK",
          gate: "semantic",
          runId: view.runId,
          candidateId: candidate,
          reproductionRunId: found.reproductionRunId,
          state: found.state,
          reason: found.reason,
          test: reproducer ? { path: String(reproducer.path ?? ""), runner: String(reproducer.runner ?? ""), content } : null,
          execution: run ? { executed: run.executed === true, outcome: String(run.outcome ?? ""), tests: isRec(run.tests) ? run.tests : null, exitCode: typeof run.exitCode === "number" ? run.exitCode : null, timedOut: run.timedOut === true, output: typeof run.output === "string" ? run.output : "", reason: typeof run.reason === "string" ? run.reason : null } : null,
        },
      };
    },
  },
  {
    // The mascots of a sequence, one family per gate: Quality's six domains from its own run, the four AI mascots from
    // the Semantic run. A gate the sequence has not started yet has no snapshot (null).
    method: "GET",
    path: "/api/sequences/:id/mascots",
    params: sequenceParams,
    handler({ params, server }) {
      const id = params.id as string;
      const sequence = readSequence(server.home, server.workspace.id, id);
      if (!sequence) {
        const key = "sequence_api_sequence_not_found";
        throw new HttpError(404, "SEQUENCE_NOT_FOUND", tSequence(key, { id }), null, {});
      }
      const qualityRef = sequence.record.runs.find((r) => r.gate === "quality") ?? null;
      const semanticRef = sequence.record.runs.find((r) => r.gate === "semantic") ?? null;
      let quality: Rec | null = null;
      if (qualityRef) {
        const found = resolveQualityRun(server.home, server.workspace.id, qualityRef.runId);
        let result: RunResult | null = null;
        try {
          result = found ? (JSON.parse(fs.readFileSync(path.join(found.dir, "result.json"), "utf8")) as RunResult) : null;
        } catch {
          result = null;
        }
        quality = runMascots(server, qualityRef.runId, result, { orphan: result?.partial === true }) as unknown as Rec;
      }
      const semanticView = semanticRef ? readSemanticRun(server.home, server.workspace.id, semanticRef.runId) : null;
      return {
        status: 200,
        json: {
          schemaVersion: 1,
          status: "OK",
          sequenceId: id,
          runs: sequence.record.runs,
          quality: quality ? { runId: qualityRef?.runId ?? null, mascots: quality } : null,
          semantic: semanticView ? { runId: semanticView.runId, mascots: semanticMascotsOf(semanticView) } : null,
        },
      };
    },
  },
];
