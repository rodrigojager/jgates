// `jgates semantic plan|run|status|cancel|history`: independent Semantic runs, apart from Quality. A Semantic run has
// its own sem_ ID, folder and history; it needs no Quality run (a Quality report is attached only with --quality, as
// evidence with its freshness). `jgates run` stays the Quality run and never calls a provider. stdout carries one JSON
// document with --json; progress goes to stderr; events to events.jsonl.
// `jgates semantic prompts` lists what each method is told and which parts the project changed (.jgates/ai-review),
// and with --export writes the methods' own texts as the files a project copies and edits.
import fs from "node:fs";
import path from "node:path";
import type { CommandContext, CommandModule, OptionSpec } from "../command.js";
import { EXIT_USAGE, reportError, writeJson } from "../output.js";
import { finalOutcome } from "./semantic-outcome.js";
import { getLocale, listAreas, loadCatalog, translator } from "../../i18n/index.js";
import { resolveHome } from "../../core/home/index.js";
import { workspaceId } from "../../core/ids/index.js";
import { newGateRunId } from "../../core/gates/ids.js";
import type { RunEvent } from "../../core/events/index.js";
import {
  selectionView,
  selectionFinalReport,
  runFinalReport,
  findSelection,
  METHOD_ID_PATTERN,
  SemanticRunError,
  buildSemanticPlan,
  executeSemanticRun,
  isSemanticRunId,
  listSemanticRuns,
  readSemanticRun,
  requestSemanticCancel,
  semanticMethodCatalog,
  FINDING_ID_PATTERN,
  reproductionOf,
  resumeAvailability,
  withReproduction,
  openSelection,
  writeSelection,
  queuePlanOf,
  cellScope,
  exportSemanticInstructions,
  instructionMethods,
  semanticInstructions,
  type ReproductionSelection,
  type SemanticSelection,
  type SemanticRunRequest,
  type RunReproduction,
  type SemanticPlan,
  type SemanticPlanRequest,
} from "../../core/semantic/index.js";
import { REPRODUCTION_METHOD } from "../../core/semantic-modules/reproduction/index.js";
import { effectiveOptionLines, runOptionFlagName, runOptionFlags, runOptionOverridesOf, RUN_OPTIONS } from "../../core/semantic/run-options.js";
import { createReportText, escapeData } from "../../core/semantic/report-text.js";
import { loadReviewComparison, parseReviewName } from "../../core/semantic-evidence/compare.js";
import { comparisonWords } from "../../core/semantic-evidence/sections/comparison.js";
import { EXPECTATIONS_SECTION } from "../../core/semantic-evidence/sections/expectations.js";
import { reviewEvidence } from "../../core/semantic-evidence/build.js";
import { EVIDENCE_SECTIONS } from "../../core/semantic-evidence/registry.js";
import type { EvidenceDetail } from "../../core/semantic-evidence/types.js";
import type { RunResult } from "../../core/run/types.js";
import { CONTEXT_POLICIES, SEMANTIC_PURPOSES, SEMANTIC_RIGORS, type ScopeRequest, type SemanticPurpose, type SemanticRigor } from "../../core/semantic-scope/index.js";
import { INSTRUCTIONS_FOLDER, instructionProblemMessage, type InstructionMethodView, type InstructionPartView, type InstructionsOverview } from "../../core/semantic-instructions/index.js";

const t = translator("semantic");
const ts = translator("semantic-scope");
const ti = translator("semantic-instructions");
const to = translator("run-options");
const SUBCOMMANDS = ["plan", "run", "status", "cancel", "history", "methods", "report", "prompts", "compare"] as const;
const tc = translator("evidence-comparison");
const REPORT_FORMATS = ["text", "markdown", "json"] as const;

const REPORT_DETAILS: readonly EvidenceDetail[] = ["concise", "detailed"];
const te = translator("evidence-phases");
const tx = translator("evidence-expectations");

/**
 * The words of a final report in the language of this call: the same module and catalogs the interface uses (the
 * report, the run options and every evidence area, src/i18n/{semantic-report,run-options,evidence-*}), and the same
 * evidence sections.
 */
function reportWords() {
  const locale = getLocale();
  const areas = ["semantic-report", ...listAreas(locale).filter((a) => a === "run-options" || a.startsWith("evidence-"))];
  const owners = areas.map((area) => ({ catalog: loadCatalog(area, locale), tr: translator(area) }));
  const ownerOf = (key: string) => owners.find((o) => key in o.catalog) ?? null;
  return createReportText({
    t: (key, params) => (ownerOf(key) ?? owners[0]!).tr(key, params),
    tOr: (key, fallback) => {
      const owner = ownerOf(key);
      return owner ? owner.tr(key) : fallback;
    },
    sections: EVIDENCE_SECTIONS,
  });
}
const METHOD_ID = new RegExp(METHOD_ID_PATTERN);

/** The methods named with --method (comma-separated, the option may repeat), or the first malformed value. */
export function methodFlags(ctx: CommandContext): { ok: true; value: string[] } | { ok: false; value: string } {
  const raw = ctx.lists.method ?? (typeof ctx.options.method === "string" ? [ctx.options.method as string] : []);
  const out: string[] = [];
  for (const part of raw.flatMap((r) => r.split(","))) {
    const id = part.trim();
    if (id === "") continue;
    if (!METHOD_ID.test(id)) return { ok: false, value: id };
    if (!out.includes(id)) out.push(id);
  }
  return { ok: true, value: out };
}
const SCOPE_MODES = ["full", "selected", "incremental"] as const;

const str = (ctx: CommandContext, name: string): string | undefined => (typeof ctx.options[name] === "string" ? (ctx.options[name] as string) : undefined);
const list = (ctx: CommandContext, name: string): string[] => ctx.lists[name] ?? (typeof ctx.options[name] === "string" ? [ctx.options[name] as string] : []);

type ScopeFlags = Pick<SemanticPlanRequest, "purpose" | "rigor" | "budget" | "scope" | "options">;

/** The scope, purpose, rigor and budget flags as a plan request, or the usage problem they have. */
export function scopeFlags(ctx: CommandContext): { ok: true; value: ScopeFlags } | { ok: false; code: string; key: string; params: Record<string, string> } {
  const bad = (code: string, key: string, params: Record<string, string>) => ({ ok: false as const, code, key, params });
  const mode = str(ctx, "scope");
  if (mode !== undefined && !(SCOPE_MODES as readonly string[]).includes(mode)) return bad("BAD_SCOPE", "scope_cli_bad_scope", { value: mode });
  const purpose = str(ctx, "purpose");
  if (purpose !== undefined && !(SEMANTIC_PURPOSES as readonly string[]).includes(purpose)) return bad("BAD_PURPOSE", "scope_cli_bad_purpose", { value: purpose });
  const rigor = str(ctx, "rigor");
  if (rigor !== undefined && !(SEMANTIC_RIGORS as readonly string[]).includes(rigor)) return bad("BAD_RIGOR", "scope_cli_bad_rigor", { value: rigor });
  const policy = str(ctx, "context-policy");
  if (policy !== undefined && !(CONTEXT_POLICIES as readonly string[]).includes(policy)) return bad("BAD_CONTEXT_POLICY", "scope_cli_bad_context_policy", { value: policy });
  const numbers: Record<string, number | undefined> = {};
  for (const name of ["context-max-files", "context-max-depth", "context-max-bytes", "budget-calls", "budget-tokens"]) {
    const raw = str(ctx, name);
    if (raw === undefined) continue;
    const n = Number(raw);
    if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(n)) return bad("BAD_NUMBER", "scope_cli_bad_number", { name, value: raw });
    numbers[name] = n;
  }
  const dirtyValues = list(ctx, "dirty");
  let dirty: ScopeRequest["dirty"] | undefined;
  if (dirtyValues.length === 1 && (dirtyValues[0] === "none" || dirtyValues[0] === "all")) dirty = dirtyValues[0];
  else if (dirtyValues.length > 0) {
    if (dirtyValues.includes("none") || dirtyValues.includes("all")) return bad("BAD_DIRTY", "scope_cli_bad_dirty", {});
    dirty = dirtyValues;
  }
  const subjects = [...list(ctx, "path").map((value) => ({ kind: "path" as const, value })), ...list(ctx, "subsystem").map((value) => ({ kind: "subsystem" as const, value }))];
  const context: NonNullable<ScopeRequest["context"]> = {
    ...(policy !== undefined ? { policy: policy as (typeof CONTEXT_POLICIES)[number] } : {}),
    ...(numbers["context-max-files"] !== undefined ? { maxFiles: numbers["context-max-files"] } : {}),
    ...(numbers["context-max-depth"] !== undefined ? { maxDepth: numbers["context-max-depth"] } : {}),
    ...(numbers["context-max-bytes"] !== undefined ? { maxBytes: numbers["context-max-bytes"] } : {}),
    ...(list(ctx, "allow-context").length > 0 ? { allow: list(ctx, "allow-context") } : {}),
  };
  const scope: ScopeRequest = {
    mode: (mode as ScopeRequest["mode"]) ?? (subjects.length > 0 ? "selected" : str(ctx, "base") !== undefined ? "incremental" : "full"),
    ...(subjects.length > 0 ? { subjects } : {}),
    ...(list(ctx, "exclude").length > 0 ? { exclusions: list(ctx, "exclude") } : {}),
    ...(str(ctx, "base") !== undefined ? { base: str(ctx, "base") as string } : {}),
    ...(str(ctx, "target") !== undefined ? { target: str(ctx, "target") as string } : {}),
    ...(list(ctx, "series").length > 0 ? { series: list(ctx, "series") } : {}),
    ...(dirty !== undefined ? { dirty } : {}),
    ...(str(ctx, "baseline") !== undefined ? { baseline: str(ctx, "baseline") as string } : {}),
    ...(Object.keys(context).length > 0 ? { context } : {}),
  };
  const budget = {
    ...(numbers["budget-calls"] !== undefined ? { maxCalls: numbers["budget-calls"] } : {}),
    ...(numbers["budget-tokens"] !== undefined ? { maxTokens: numbers["budget-tokens"] } : {}),
  };
  // The run options given as flags (overrides only); a value the option does not have is refused by the plan.
  const options = runOptionOverridesOf((name) => str(ctx, name));
  return {
    ok: true,
    value: {
      scope,
      ...(purpose !== undefined ? { purpose: purpose as SemanticPurpose } : {}),
      ...(rigor !== undefined ? { rigor: rigor as SemanticRigor } : {}),
      ...(Object.keys(budget).length > 0 ? { budget } : {}),
      ...(Object.keys(options).length > 0 ? { options } : {}),
    },
  };
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Ctrl+C (and SIGTERM/SIGHUP outside Windows) cancels the run: owned processes stop, the partial evidence stays. */
async function withCancellation<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGBREAK"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  const onSignal = (name: NodeJS.Signals): void => {
    if (controller.signal.aborted) process.exit(130);
    controller.abort(name);
  };
  for (const name of signals) process.on(name, onSignal);
  try {
    return await work(controller.signal);
  } finally {
    for (const name of signals) process.off(name, onSignal);
  }
}

/** What a confirm-by-reproduction run will do, before it starts: findings to try, the call budget, the container. */
function reproductionPlanText(ctx: CommandContext, plan: SemanticPlan): void {
  const r = plan.reproduction;
  if (!r) return;
  ctx.stdout(`${t("semantic_text_reproduction_plan", { runId: r.seedRun ?? r.from ?? "-", cost: t("semantic_reproduction_cost", { count: r.findingsToTry, calls: r.budget.maxCalls }) })}\n`);
  for (const s of r.skipped) ctx.stdout(`${t("semantic_text_reproduction_skipped", { candidateId: s.candidateId, code: s.code })}\n`);
  ctx.stdout(`  ${t("semantic_reproduction_never_rejects")}\n`);
}

/** What an asvs-review run will review, before it starts: how many requirements, in which chapters, the call budget. */
function asvsReviewPlanText(ctx: CommandContext, plan: SemanticPlan): void {
  const a = plan.asvsReview;
  if (!a || a.count === 0) return;
  ctx.stdout(`${t("semantic_text_asvs_review_plan", { count: a.count, version: a.asvsVersion ?? "-", level: a.level ?? "-", qualityRun: a.qualityRun ?? "-", units: a.units.length, calls: a.budget.maxCalls })}\n`);
  for (const u of a.units) ctx.stdout(`${t("semantic_text_asvs_review_unit", { unit: u.id, requirements: u.requirements.join(", ") })}\n`);
  ctx.stdout(`${t("semantic_asvs_review_apart")}\n`);
}

/** A Contributor review's repository summary, before it starts: the same words the result's Atlas section uses. */
function repositorySummaryPlanText(ctx: CommandContext, plan: SemanticPlan): void {
  const summary = plan.contributor?.summary;
  if (!summary || !EXPECTATIONS_SECTION.words) return;
  const text = { t: (key: string, params?: Record<string, string | number>) => tx(key, params), tOr: (key: string, fallback: string) => (tx(key) === key ? fallback : tx(key)), data: escapeData };
  ctx.stdout(`  ${tx("semev_expectations_title")}\n`);
  for (const line of EXPECTATIONS_SECTION.words({ summary, citedBy: {} }, text, "detailed")) ctx.stdout(`    ${line}\n`);
}

/** How a finding's reproduction state reads (none, attempted with the reason, confirmed by execution). */
function reproductionStateText(f: RunReproduction["findings"][number]): string {
  if (f.state === "confirmed") return t("semantic_reproduction_state_confirmed", { runId: f.reproductionRunId ?? "-" });
  if (f.state === "none") return t("semantic_reproduction_state_none");
  // A known attempt reason reads in the user's language; a reason code of the run (a skipped finding) keeps its detail.
  const key = `semantic_reproduction_reason_${f.reason ?? "NOT_RUN"}`;
  const translated = t(key);
  const reason = translated !== key ? translated : `${f.reason ?? "-"}${f.detail ? `: ${f.detail}` : ""}`;
  return t("semantic_reproduction_state_attempted", { runId: f.reproductionRunId ?? "-", reason });
}

function reproductionLines(ctx: CommandContext, runId: string, r: RunReproduction): void {
  if (r.reproduces) ctx.stdout(`${t("semantic_text_reproduction_of", { runId: r.reproduces })}\n`);
  if (r.findings.length === 0) return;
  ctx.stdout(`${t("semantic_text_reproduction_header", { runId })}\n`);
  for (const f of r.findings) ctx.stdout(`${t("semantic_text_reproduction_line", { candidateId: f.candidateId, state: reproductionStateText(f), title: f.title })}\n`);
}

const FINDING_ID = new RegExp(FINDING_ID_PATTERN);

/** How a part reads in the listing: what it is, and for a stage part which stage. */
function partLabel(method: InstructionMethodView | null, part: InstructionPartView): string {
  if (part.part === "global-extra") return ti("instructions_part_global_extra");
  if (part.part === "objective") return ti("instructions_part_objective");
  if (part.part === "criteria") return ti("instructions_part_criteria", { stages: method?.criteriaStages.join(", ") ?? "-" });
  if (part.part === "extra") return ti("instructions_part_extra");
  return ti(part.mode === "append" ? "instructions_part_stage_append" : "instructions_part_stage", { stage: part.stage?.id ?? "-" });
}

/** `jgates semantic prompts`: every method with its parts, each one default or customized, and the file that decides it. */
function promptsText(ctx: CommandContext, overview: InstructionsOverview, methods: readonly InstructionMethodView[]): void {
  const states = { default: ti("instructions_text_state_default"), customized: ti("instructions_text_state_customized") };
  const stateWidth = Math.max(states.default.length, states.customized.length);
  const rows: Array<{ method: InstructionMethodView | null; part: InstructionPartView; label: string }> = [
    { method: null, part: overview.global, label: partLabel(null, overview.global) },
    ...methods.flatMap((method) => method.parts.map((part) => ({ method, part, label: partLabel(method, part) }))),
  ];
  const labelWidth = Math.max(...rows.map((row) => row.label.length));
  const line = (row: (typeof rows)[number]): string =>
    ti("instructions_text_part_line", {
      state: states[row.part.state].padEnd(stateWidth),
      part: row.label.padEnd(labelWidth),
      file: row.part.sameAsDefault ? ti("instructions_text_same_as_default", { file: row.part.file }) : row.part.file,
    });
  ctx.stdout(`${ti(`instructions_text_header_${overview.source}`, { dir: overview.dir })}\n`);
  ctx.stdout(`${line(rows[0] as (typeof rows)[number])}\n`);
  for (const method of methods) {
    const state = !method.available ? "instructions_text_method_unavailable" : method.customized ? "instructions_text_method_customized" : "instructions_text_method_default";
    ctx.stdout(`${ti("instructions_text_method_line", { id: method.id, title: method.title, state: ti(state) })}\n`);
    for (const row of rows.filter((r) => r.method === method)) ctx.stdout(`${line(row)}\n`);
  }
  if (overview.problems.length === 0 && overview.global.state === "default" && !overview.methods.some((m) => m.customized)) ctx.stdout(`${ti("instructions_text_none")}\n`);
  if (overview.problems.length > 0) {
    ctx.stderr(`${ti("instructions_text_problems")}\n`);
    for (const p of overview.problems) ctx.stderr(`  -- ${p.code}: ${instructionProblemMessage(p, ti)}\n`);
    ctx.stderr(`${ti("instructions_text_problems_fix")}\n`);
  }
}

/** The same listing as a document: every state, file and hash, and no text of any part. */
function promptsJson(overview: InstructionsOverview, methods: readonly InstructionMethodView[]): Record<string, unknown> {
  const part = (p: InstructionPartView): Record<string, unknown> => ({ part: p.part, mode: p.mode, ...(p.stage ? { stage: p.stage.id } : {}), file: p.file, state: p.state, sha256: p.sha256, sameAsDefault: p.sameAsDefault });
  return {
    folder: overview.folder,
    dir: overview.dir,
    source: overview.source,
    limitBytes: overview.limitBytes,
    global: part(overview.global),
    methods: methods.map((m) => ({ id: m.id, title: m.title, available: m.available, customized: m.customized, criteriaStages: m.criteriaStages, parts: m.parts.map(part) })),
    problems: overview.problems.map((p) => ({ code: p.code, file: p.file, method: p.method, message: instructionProblemMessage(p, ti) })),
  };
}

/** A dependent series, before it starts: every reference with its commit, each slice, and the reviews and calls it may spend. */
function seriesPlanText(ctx: CommandContext, plan: SemanticPlan): void {
  const queue = queuePlanOf(plan);
  const series = plan.scope.resolution.series;
  if (!series || !queue.share) return;
  ctx.stdout(`  ${ts("scope_text_series", { base: escapeData(series.baseRef), commit: series.base.slice(0, 12) })}\n`);
  for (const c of series.commits) ctx.stdout(`    ${escapeData(c.ref)}  ${c.commit.slice(0, 12)}\n`);
  for (const s of series.slices) ctx.stdout(`    ${ts(s.kind === "whole" ? "scope_text_series_whole" : "scope_text_series_step", { label: escapeData(s.label) })}\n`);
  ctx.stdout(`  ${ts("scope_text_series_cost", { reviews: queue.cells.length, slices: queue.slices, each: queue.share.maxCalls, total: queue.share.maxCalls * queue.cells.length })}\n`);
}

function planText(ctx: CommandContext, plan: SemanticPlan): void {
  ctx.stdout(`${t("semantic_text_plan_header", { path: plan.workspace.path })}\n`);
  ctx.stdout(`  ${t("semantic_text_methods", { methods: plan.methods.map((m) => m.id).join(", ") })}\n`);
  for (const m of plan.methods) {
    const a = m.applicability;
    const label = t(`semantic_text_applicability_${a.state}`);
    const reasons = a.unmet?.map(({ code, reason }) => `${code}: ${reason}`).join(" ")
      || (a.reason ? `${a.code ? `${a.code}: ` : ""}${a.reason}` : "");
    ctx.stdout(`    ${t("semantic_text_method_line", { id: m.id, title: m.title, applicability: reasons ? `${label} (${reasons})` : label })}\n`);
    for (const item of a.withheld ?? []) ctx.stdout(`      ${t("semantic_text_applicability_withheld", { reason: item.reason })}\n`);
    // What the project changed in the method's instructions (.jgates/ai-review): each part with the file that does it.
    const custom = m.instructions;
    if (custom?.customized) {
      ctx.stdout(`      ${ti(`instructions_text_plan_customized_${custom.source}`, { parts: custom.parts.map((p) => `${p.part} (${p.file})`).join(", ") })}\n`);
    }
  }
  ctx.stdout(`  ${t("semantic_text_provider", { provider: plan.settings.provider ?? "-", model: plan.settings.model ?? "-" })}\n`);
  for (const p of plan.prerequisites) ctx.stdout(`  ${p.ok ? "ok " : "-- "} ${p.id}: ${p.message}\n`);
  if (plan.quality.attached) ctx.stdout(`  ${t("semantic_text_quality_attached", { runId: plan.quality.attached })}\n`);
  const r = plan.scope.resolution;
  ctx.stdout(`  ${ts("scope_text_summary", { mode: r.mode, methods: plan.methods.map((m) => m.id).join(", "), rigor: plan.rigor, examine: r.completion.toExamine, reused: r.completion.reused, context: r.completion.context, excluded: r.completion.excluded })}\n`);
  ctx.stdout(`  ${ts("scope_text_inherited", { message: r.inheritedCoverage.message })}\n`);
  for (const s of r.subjects.slice(0, 40)) ctx.stdout(`    ${s.disposition === "reused" ? "reuse" : "exam "} ${s.path}  (${s.reasons.map((x) => x.message).join("; ")})\n`);
  if (r.subjects.length > 40) ctx.stdout(`    ${ts("scope_text_more", { count: r.subjects.length - 40 })}\n`);
  for (const c of r.context) ctx.stdout(`    ctx   ${c.path}  (${c.reasons.map((x) => x.message).join("; ")})\n`);
  for (const u of r.impact.unknowns.slice(0, 20)) ctx.stdout(`    ?     ${u.message}\n`);
  for (const e of r.impact.recommendedExpansion.slice(0, 20)) ctx.stdout(`    +     ${ts("scope_text_recommended", { path: e.path })}\n`);
  seriesPlanText(ctx, plan);
  for (const line of effectiveOptionLines(plan.effectiveOptions)) ctx.stdout(`  ${line}\n`);
  for (const b of plan.blockers) ctx.stdout(`  -- ${b.code}: ${b.message}\n`);
  for (const w of r.warnings) ctx.stdout(`  !  ${w.message}\n`);
  reproductionPlanText(ctx, plan);
  asvsReviewPlanText(ctx, plan);
  repositorySummaryPlanText(ctx, plan);
  ctx.stdout(`${plan.ready ? t("semantic_text_ready") : t("semantic_text_not_ready")}\n`);
}

export const command: CommandModule = {
  name: "semantic",
  subcommands: SUBCOMMANDS,
  subcommandArgs: { status: "<run-id>", cancel: "<run-id>", report: "<run-id>", compare: "<earlier> <later>" },
  get description() { return t("semantic_description"); },
  // A getter: the run options are read from their registry each time the command line is parsed.
  get options(): OptionSpec[] { return [
    { name: "cwd", type: "string", get description() { return t("semantic_option_cwd"); } },
    { name: "quality", type: "string", get description() { return t("semantic_option_quality"); } },
    { name: "events-jsonl", type: "string", get description() { return t("semantic_option_events_jsonl"); } },
    { name: "run-id", type: "string", get description() { return t("semantic_option_run_id"); } },
    { name: "limit", type: "string", get description() { return t("semantic_option_limit"); } },
    { name: "no-interactive", type: "boolean", get description() { return t("semantic_option_no_interactive"); } },
    { name: "scope", type: "string", get description() { return ts("scope_option_scope"); } },
    { name: "path", type: "string", get description() { return ts("scope_option_path"); } },
    { name: "subsystem", type: "string", get description() { return ts("scope_option_subsystem"); } },
    { name: "exclude", type: "string", get description() { return ts("scope_option_exclude"); } },
    { name: "base", type: "string", get description() { return ts("scope_option_base"); } },
    { name: "target", type: "string", get description() { return ts("scope_option_target"); } },
    { name: "series", type: "string", get description() { return ts("scope_option_series"); } },
    { name: "dirty", type: "string", get description() { return ts("scope_option_dirty"); } },
    { name: "baseline", type: "string", get description() { return ts("scope_option_baseline"); } },
    { name: "context-policy", type: "string", get description() { return ts("scope_option_context_policy"); } },
    { name: "context-max-files", type: "string", get description() { return ts("scope_option_context_max_files"); } },
    { name: "context-max-depth", type: "string", get description() { return ts("scope_option_context_max_depth"); } },
    { name: "context-max-bytes", type: "string", get description() { return ts("scope_option_context_max_bytes"); } },
    { name: "allow-context", type: "string", get description() { return ts("scope_option_allow_context"); } },
    { name: "purpose", type: "string", get description() { return ts("scope_option_purpose"); } },
    { name: "rigor", type: "string", get description() { return ts("scope_option_rigor"); } },
    { name: "budget-calls", type: "string", get description() { return ts("scope_option_budget_calls"); } },
    { name: "budget-tokens", type: "string", get description() { return ts("scope_option_budget_tokens"); } },
    { name: "method", type: "string", get description() { return t("semantic_option_method"); } },
    { name: "from", type: "string", get description() { return t("semantic_option_from"); } },
    { name: "finding", type: "string", get description() { return t("semantic_option_finding"); } },
    { name: "resume", type: "string", get description() { return t("semantic_option_resume"); } },
    { name: "format", type: "string", get description() { return t("semantic_option_format"); } },
    { name: "agent-context", type: "boolean", get description() { return t("semantic_option_agent_context"); } },
    { name: "detail", type: "string", get description() { return te("semev_option_detail"); } },
    { name: "compare", type: "string", get description() { return tc("semev_comparison_option_compare"); } },
    { name: "single", type: "boolean", get description() { return t("semantic_option_single"); } },
    { name: "export", type: "string", get description() { return ti("instructions_option_export"); } },
    { name: "force", type: "boolean", get description() { return ti("instructions_option_force"); } },
    { name: "expect-plan", type: "string", get description() { return to("semopt_option_expect_plan"); } },
    // The run options, one flag each (core/semantic/run-options.ts).
    ...runOptionFlags()];
  },
  async run(ctx) {
    const usage = (code: string, key: string, params: Record<string, string> = {}): number => reportError(ctx, ctx.json, code, t(key, params), t(`${key}_fix`, params), EXIT_USAGE);
    const sub = ctx.args[0];
    if (sub === undefined) return usage("MISSING_SUBCOMMAND", "semantic_missing_subcommand");
    if (!(SUBCOMMANDS as readonly string[]).includes(sub)) return usage("UNKNOWN_SUBCOMMAND", "semantic_unknown_subcommand", { name: sub });
    const workspacePath = path.resolve(str(ctx, "cwd") ?? process.cwd());
    if (!isDirectory(workspacePath)) return usage("BAD_CWD", "semantic_bad_cwd", { path: workspacePath });
    const home = resolveHome();
    const wsId = workspaceId(workspacePath);
    const base = { schemaVersion: 1 as const, status: "OK" as const, tool: "jgates", version: ctx.version, gate: "semantic" as const, workspace: { id: wsId, path: workspacePath } };

    const scoped = scopeFlags(ctx);
    if (!scoped.ok) return reportError(ctx, ctx.json, scoped.code, ts(scoped.key, scoped.params), ts("scope_cli_fix"), EXIT_USAGE);
    const methodsFlag = methodFlags(ctx);
    if (!methodsFlag.ok) return usage("BAD_METHOD", "semantic_bad_method", { value: methodsFlag.value });
    const methods = methodsFlag.value;
    // The earlier run (and one finding) confirm-by-reproduction starts from: only with that method, never on its own.
    const from = str(ctx, "from");
    const finding = str(ctx, "finding");
    let reproduction: ReproductionSelection | null = null;
    if ((sub === "run" || sub === "plan") && (from !== undefined || finding !== undefined)) {
      if (!methods.includes(REPRODUCTION_METHOD)) return usage("REPRODUCTION_WITHOUT_METHOD", "semantic_reproduction_option_without_method");
      if (finding !== undefined && from === undefined) return usage("FINDING_WITHOUT_FROM", "semantic_reproduction_finding_without_from");
      if (from !== undefined && !isSemanticRunId(from)) return usage("BAD_FROM", "semantic_reproduction_bad_from", { value: from.slice(0, 90) });
      if (finding !== undefined && !FINDING_ID.test(finding)) return usage("BAD_FINDING", "semantic_reproduction_bad_finding", { value: finding.slice(0, 40) });
      reproduction = { from: from ?? null, findings: finding !== undefined ? [finding] : [] };
    }

    if (sub === "methods") {
      if (ctx.args[1] !== undefined) return usage("UNEXPECTED_ARGUMENT", "semantic_unexpected_argument", { name: ctx.args[1] });
      const catalog = semanticMethodCatalog();
      if (ctx.json) {
        writeJson(ctx, { ...base, methods: catalog });
        return 0;
      }
      ctx.stdout(`${t("semantic_text_methods_header")}\n`);
      for (const m of catalog) {
        const purposes = m.purposes.length > 0 ? t("semantic_text_method_purposes", { purposes: m.purposes.join(", ") }) : "";
        ctx.stdout(`  ${t("semantic_text_method_catalog_line", { id: m.id, title: m.title, state: t(m.available ? "semantic_text_method_available" : "semantic_text_method_unavailable"), purposes })}\n`);
      }
      return 0;
    }

    if (sub === "prompts") {
      if (ctx.args[1] !== undefined) return usage("UNEXPECTED_ARGUMENT", "semantic_unexpected_argument", { name: ctx.args[1] });
      const refuse = (code: string, key: string, params: Record<string, string | number> = {}): number => reportError(ctx, ctx.json, code, ti(key, params), ti(`${key}_fix`, params), EXIT_USAGE);
      const unknown = methods.find((id) => !instructionMethods().some((m) => m.id === id));
      if (unknown !== undefined) return refuse("UNKNOWN_METHOD", "instructions_unknown_method", { value: unknown });
      const exportTo = str(ctx, "export");
      if (ctx.options.force === true && exportTo === undefined) return refuse("FORCE_WITHOUT_EXPORT", "instructions_force_without_export");
      if (exportTo !== undefined) {
        // The methods' own texts, as the files a project copies to .jgates/ai-review and edits. Nothing of the project is read.
        const dir = path.resolve(exportTo);
        let written: ReturnType<typeof exportSemanticInstructions>;
        try {
          written = exportSemanticInstructions(dir, { version: ctx.version, methods, force: ctx.options.force === true });
        } catch (error) {
          return refuse("EXPORT_FAILED", "instructions_export_failed", { dir, detail: (error instanceof Error ? error.message : String(error)).slice(0, 300) });
        }
        if (!written.ok) return refuse("EXPORT_EXISTS", "instructions_export_exists", { count: written.existing.length, dir, files: `${written.existing.slice(0, 8).join(", ")}${written.existing.length > 8 ? ", ..." : ""}` });
        if (ctx.json) writeJson(ctx, { ...base, export: { dir: written.dir, files: written.files } });
        else ctx.stdout(`${ti("instructions_text_exported", { count: written.files.length, dir: written.dir, folder: INSTRUCTIONS_FOLDER })}\n`);
        return 0;
      }
      const overview = semanticInstructions(workspacePath);
      const shown = methods.length > 0 ? overview.methods.filter((m) => methods.includes(m.id)) : overview.methods;
      // A file that cannot be used blocks every AI review, so the listing fails with it (the whole folder is checked,
      // also when --method narrows what is shown).
      const invalid = overview.problems.length > 0;
      if (ctx.json) writeJson(ctx, { ...base, status: invalid ? "INVALID" : "OK", instructions: promptsJson(overview, shown) });
      else promptsText(ctx, overview, shown);
      return invalid ? EXIT_USAGE : 0;
    }

    if (sub === "plan") {
      if (ctx.args[1] !== undefined) return usage("UNEXPECTED_ARGUMENT", "semantic_unexpected_argument", { name: ctx.args[1] });
      const plan = buildSemanticPlan({ workspacePath, home, quality: str(ctx, "quality") ?? null, ...scoped.value, methods, reproduction });
      // A series: the cells it would run and the budget of each, as the preview of the screen shows them.
      const queue = queuePlanOf(plan);
      if (ctx.json) writeJson(ctx, { ...base, plan, ...(queue.series ? { queue } : {}) });
      else planText(ctx, plan);
      return 0;
    }

    if (sub === "history") {
      if (ctx.args[1] !== undefined) return usage("UNEXPECTED_ARGUMENT", "semantic_unexpected_argument", { name: ctx.args[1] });
      const rawLimit = str(ctx, "limit");
      const limit = rawLimit !== undefined ? Number(rawLimit) : 20;
      if (!Number.isInteger(limit) || limit < 1) return usage("BAD_LIMIT", "semantic_bad_limit", { value: String(rawLimit) });
      // Each run with the reproduction state of its findings, read from the reproduction runs that name it.
      const runs = withReproduction(home, wsId, listSemanticRuns(home, wsId).slice(0, limit)).map(({ time: _time, ...run }) => run);
      if (ctx.json) {
        writeJson(ctx, { ...base, runs });
        return 0;
      }
      if (runs.length === 0) ctx.stdout(`${t("semantic_history_empty")}\n`);
      for (const r of runs) {
        const { counts, reproduces } = r.reproduction;
        const tried = counts.confirmed + counts.attempted > 0 ? `  (${t("semantic_history_reproduction", { confirmed: counts.confirmed, attempted: counts.attempted })})` : "";
        ctx.stdout(`${r.runId}  ${r.startedAt ?? "-"}  ${r.decision ?? "-"}  [${t(`semantic_lifecycle_${r.lifecycle}`)}]${tried}\n`);
        if (reproduces) ctx.stdout(`${t("semantic_text_reproduction_of", { runId: reproduces })}\n`);
        for (const f of r.reproduction.findings.filter((x) => x.state !== "none")) ctx.stdout(`${t("semantic_text_reproduction_line", { candidateId: f.candidateId, state: reproductionStateText(f), title: f.title })}\n`);
      }
      return 0;
    }

    if (sub === "report") {
      // The final report of a queue (by the ID of any of its runs) or of one run: what the queue screen shows when it
      // ends. Computed from the runs each time; it sends nothing and changes nothing.
      const id = ctx.args[1];
      if (!id) return usage("MISSING_RUN", "semantic_missing_run");
      if (!isSemanticRunId(id)) return usage("BAD_RUN_ID", "semantic_bad_run_id", { runId: id });
      if (ctx.args[2] !== undefined) return usage("UNEXPECTED_ARGUMENT", "semantic_unexpected_argument", { name: ctx.args[2] });
      const asked = str(ctx, "format");
      const format = asked ?? "text";
      if (!(REPORT_FORMATS as readonly string[]).includes(format)) return usage("BAD_FORMAT", "semantic_report_bad_format", { value: format.slice(0, 40) });
      const agentContext = ctx.options["agent-context"] === true;
      if (agentContext && asked !== undefined && asked !== "json") return usage("BAD_FORMAT", "semantic_report_agent_format");
      // --single: only this run, also when it belongs to a queue.
      const selection = ctx.options.single === true ? null : findSelection(home, wsId, id);
      // A queue that another process still runs: its methods that have not started are waiting, not abandoned.
      const working = selection !== null && selection.finishedAt === undefined && selectionView(home, wsId, selection, false).current !== null;
      // --detail: how much of the review's evidence the text includes, as the screen's choice of copy.
      const detail = str(ctx, "detail") ?? "concise";
      if (!(REPORT_DETAILS as readonly string[]).includes(detail)) return reportError(ctx, ctx.json, "BAD_DETAIL", te("semev_bad_detail", { value: detail.slice(0, 40) }), te("semev_bad_detail_fix"), EXIT_USAGE);
      const report = selection ? selectionFinalReport(home, wsId, selection, working) : runFinalReport(home, wsId, id);
      if (!report) return usage("RUN_NOT_FOUND", "semantic_run_not_found", { runId: id });
      // --compare: an earlier review to compare this one with (the comparison section of the evidence and of the copy).
      const compareName = str(ctx, "compare");
      const compareWith = compareName !== undefined ? parseReviewName(home, wsId, compareName) : null;
      if (compareName !== undefined && !compareWith) return reportError(ctx, ctx.json, "BAD_REVIEW", tc("semev_comparison_bad_review", { value: compareName.slice(0, 90) }), tc("semev_comparison_bad_review_fix"), EXIT_USAGE);
      // The evidence of the same review, from the same projection the screen reads.
      const evidence = reviewEvidence(home, wsId, { kind: report.kind, id: report.id }, compareWith);
      const words = reportWords();
      const level = detail as EvidenceDetail;
      if (ctx.json || format === "json") {
        writeJson(ctx, agentContext ? { ...base, format: "agent-context", agentContext: { schemaVersion: 1, id: report.id, kind: report.kind, text: words.agentText(report, evidence, level) } } : { ...base, report, evidence });
        return 0;
      }
      if (report.live) ctx.stderr(`${t("semantic_report_live")}\n`);
      ctx.stdout(agentContext ? words.agentText(report, evidence, level) : format === "markdown" ? words.markdownText(report, evidence, level) : words.plainText(report, evidence, level));
      return 0;
    }

    if (sub === "compare") {
      // Two reviews of this workspace, the earlier one first: what became of each earlier finding and where each new one
      // comes from. Read-only; the same comparison the screen and GET /api/semantic/compare give.
      const refuse = (code: string, key: string, params: Record<string, string> = {}, fix = `${key}_fix`): number => reportError(ctx, ctx.json, code, tc(key, params), tc(fix, params), EXIT_USAGE);
      const [earlierName, laterName, extra] = ctx.args.slice(1);
      if (earlierName === undefined || laterName === undefined) return refuse("MISSING_REVIEW", "semev_comparison_missing_reviews");
      if (extra !== undefined) return usage("UNEXPECTED_ARGUMENT", "semantic_unexpected_argument", { name: extra });
      const earlier = parseReviewName(home, wsId, earlierName);
      if (!earlier) return refuse("BAD_REVIEW", "semev_comparison_bad_review", { value: earlierName.slice(0, 90) });
      const later = parseReviewName(home, wsId, laterName);
      if (!later) return refuse("BAD_REVIEW", "semev_comparison_bad_review", { value: laterName.slice(0, 90) });
      const detail = str(ctx, "detail") ?? "concise";
      if (!(REPORT_DETAILS as readonly string[]).includes(detail)) return reportError(ctx, ctx.json, "BAD_DETAIL", te("semev_bad_detail", { value: detail.slice(0, 40) }), te("semev_bad_detail_fix"), EXIT_USAGE);
      const loaded = loadReviewComparison({ home, workspaceId: wsId, workspacePath, earlier, later });
      if (!loaded.ok) {
        return refuse(loaded.code, loaded.code === "EARLIER_NOT_FOUND" ? "semev_comparison_earlier_missing" : "semev_comparison_later_missing", { id: loaded.id }, "semev_comparison_missing_fix");
      }
      if (ctx.json || str(ctx, "format") === "json") {
        writeJson(ctx, { ...base, comparison: loaded.comparison });
        return 0;
      }
      const text = { t: (key: string, params?: Record<string, string | number>) => tc(key, params), tOr: (key: string, fallback: string) => (tc(key) === key ? fallback : tc(key)), data: escapeData };
      ctx.stdout(`${comparisonWords(loaded.comparison, text, detail as EvidenceDetail).join("\n")}\n`);
      return 0;
    }

    if (sub === "status" || sub === "cancel") {
      const runId = ctx.args[1];
      if (!runId) return usage("MISSING_RUN", "semantic_missing_run");
      if (!isSemanticRunId(runId)) return usage("BAD_RUN_ID", "semantic_bad_run_id", { runId });
      if (sub === "status") {
        const view = readSemanticRun(home, wsId, runId);
        if (!view) return usage("RUN_NOT_FOUND", "semantic_run_not_found", { runId });
        // The stored run is never rewritten: the reproduction state of its findings is read beside it.
        const reproductionView = reproductionOf(home, wsId, view);
        if (ctx.json) {
          const { time: _time, ...run } = view;
          writeJson(ctx, { ...base, run: { ...run, reproduction: reproductionView } });
        } else {
          ctx.stdout(`${runId}  ${t(`semantic_lifecycle_${view.lifecycle}`)}  ${view.decision ?? "-"}\n`);
          for (const s of view.result?.stages ?? []) ctx.stdout(`  ${s.state.padEnd(10)} ${s.id}${s.reason ? `  (${s.reason})` : ""}\n`);
          if (view.result?.summary) ctx.stdout(`${view.result.summary}\n`);
          reproductionLines(ctx, runId, reproductionView);
        }
        return 0;
      }
      const outcome = requestSemanticCancel(home, wsId, runId, { reason: "cancel requested (jgates semantic cancel)" });
      if (outcome.status === "not-found") return usage("RUN_NOT_FOUND", "semantic_run_not_found", { runId });
      if (outcome.status === "not-active") return usage("RUN_NOT_ACTIVE", "semantic_run_not_active", { runId });
      if (ctx.json) writeJson(ctx, { ...base, runId, cancel: outcome.status });
      else ctx.stdout(`${t(outcome.status === "settled" ? "semantic_cancel_settled" : "semantic_cancel_requested", { runId })}\n`);
      return 0;
    }

    // run
    if (ctx.args[1] !== undefined) return usage("UNEXPECTED_ARGUMENT", "semantic_unexpected_argument", { name: ctx.args[1] });
    const eventsOption = str(ctx, "events-jsonl");
    const eventsFile = eventsOption !== undefined ? path.resolve(eventsOption) : undefined;
    if (eventsFile !== undefined && !isDirectory(path.dirname(eventsFile))) return usage("BAD_EVENTS_PATH", "semantic_bad_events_path", { path: eventsFile });
    const runId = str(ctx, "run-id");
    if (runId !== undefined && !isSemanticRunId(runId)) return usage("BAD_RUN_ID", "semantic_bad_run_id", { runId });
    // --resume: the run to continue brings its own choices (method, scope, rigor, budget, Quality evidence), so none
    // is given here; what it left decides whether it can be resumed, before a plan is built or a run folder created.
    const resume = str(ctx, "resume");
    let resumed: SemanticRunRequest | null = null;
    if (resume !== undefined) {
      if (!isSemanticRunId(resume)) return usage("BAD_RUN_ID", "semantic_bad_run_id", { runId: resume });
      const given = ["method", "quality", "scope", "path", "subsystem", "exclude", "base", "target", "series", "dirty", "baseline", "purpose", "rigor", "budget-calls", "budget-tokens", "from", "finding", "expect-plan", ...RUN_OPTIONS.map(runOptionFlagName)].find((name) => ctx.options[name] !== undefined || ctx.lists[name] !== undefined);
      if (given) return usage("RESUME_WITH_CHOICES", "semantic_api_resume_with_choices", { option: `--${given}` });
      const availability = resumeAvailability(home, wsId, resume);
      if (!availability.available) return usage(availability.code, `semantic_api_${availability.code.toLowerCase()}`, { runId: resume });
      resumed = availability.request;
      if (!ctx.json) ctx.stderr(`${t("semantic_text_resuming", { runId: resume, stages: availability.completed.join(", ") })}\n`);
    }
    const choices = resumed
      ? { quality: resumed.quality, ...(resumed.purpose ? { purpose: resumed.purpose } : {}), ...(resumed.rigor ? { rigor: resumed.rigor } : {}), ...(resumed.budget ? { budget: resumed.budget } : {}), ...(resumed.options ? { options: resumed.options } : {}), scope: resumed.scope, methods: [resumed.method], reproduction: null }
      : { quality: str(ctx, "quality") ?? null, ...scoped.value, methods, reproduction };
    /**
     * The choices of one run, kept in its folder so it can be resumed with the same ones. A cell of a series keeps its
     * own scope (the slice's two commits) and its share of the budget, so a rerun reviews the same commits.
     */
    const requestOf = (p: SemanticPlan, unit: { scope: ScopeRequest | null; budget: SemanticRunRequest["budget"] | undefined }): SemanticRunRequest => ({
      schemaVersion: 1,
      method: p.methods[0]?.id ?? "",
      quality: choices.quality,
      ...(choices.purpose ? { purpose: choices.purpose } : {}),
      ...(choices.rigor ? { rigor: choices.rigor } : {}),
      ...(unit.budget ? { budget: unit.budget } : {}),
      scope: unit.scope,
      ...(choices.options && Object.keys(choices.options).length > 0 ? { options: choices.options } : {}),
    });
    const plan = buildSemanticPlan({ workspacePath, home, ...choices });
    // --expect-plan: the plan the caller showed (the local server answers a start with it). This process resolved the
    // same choices again under the policy in force now; a different plan (the policy, the settings or the files changed
    // meanwhile) is not started, so what runs is always what was shown.
    const expected = str(ctx, "expect-plan");
    if (expected !== undefined && expected !== plan.planHash) {
      return reportError(ctx, ctx.json, "SEMANTIC_PLAN_CHANGED", to("semopt_plan_changed", { expected, current: plan.planHash }), to("semopt_plan_changed_fix"), EXIT_USAGE);
    }
    if (!plan.ready) {
      const code = plan.blockers[0]?.code ?? "SEMANTIC_NOT_READY";
      return reportError(ctx, ctx.json, code, plan.blockers.map((b) => b.message).join(" "), t("semantic_not_ready_fix"), EXIT_USAGE);
    }
    // One Semantic run per cell, in order: each has its own sem_ ID, folder, plan (narrowed to its method, and for a
    // series to its slice's two commits with its share of the budget) and result. A single cell keeps the plan as
    // built; --run-id names the first run (the local server answers with it).
    const queue = queuePlanOf(plan);
    const units = queue.cells.map((cell) => ({
      cell,
      scope: cellScope(choices.scope, cell.slice),
      budget: queue.share ? { maxCalls: queue.share.maxCalls, ...(queue.share.maxTokens !== null ? { maxTokens: queue.share.maxTokens } : {}) } : (choices.budget ?? undefined),
    }));
    const plans =
      units.length <= 1 && !queue.series
        ? [plan]
        : units.map((u) => buildSemanticPlan({ workspacePath, home, ...choices, scope: u.scope, ...(u.budget ? { budget: u.budget } : {}), methods: [u.cell.method], reproduction: u.cell.method === REPRODUCTION_METHOD ? reproduction : null }));
    const notReady = plans.find((p) => !p.ready);
    if (notReady) {
      const code = notReady.blockers[0]?.code ?? "SEMANTIC_NOT_READY";
      return reportError(ctx, ctx.json, code, notReady.blockers.map((b) => b.message).join(" "), t("semantic_not_ready_fix"), EXIT_USAGE);
    }
    // Before a reproduction starts: how many findings it tries, the model calls it may spend, and that the project's
    // tests run in a container without network (with --json the same numbers are in the document, under reproduction).
    const reproductionPlan = plans.find((p) => p.reproduction)?.reproduction ?? null;
    const asvsReviewPlan = plans.find((p) => p.asvsReview)?.asvsReview ?? null;
    if (!ctx.json) {
      for (const p of plans) reproductionPlanText(ctx, p);
      // Before an ASVS review starts: how many requirements it reviews and the model calls it may spend.
      for (const p of plans) asvsReviewPlanText(ctx, p);
    }
    const progress = ctx.json
      ? undefined
      : (event: RunEvent): void => {
          if (event.type === "stage") ctx.stderr(`  ${String(event.data.state).padEnd(10)} ${String(event.data.stageId)}${event.data.reason ? `  (${String(event.data.reason)})` : ""}\n`);
          else if (event.type === "run-started") ctx.stderr(`${t("semantic_text_started", { runId: event.runId })}\n`);
          else if (event.type === "cancel-requested") ctx.stderr(`${t("semantic_text_cancelling")}\n`);
        };
    // Every run of the selection gets its ID now, and the selection (which methods, in which order, under which run
    // IDs) is written before the first one starts: a screen shows the whole queue from the first second.
    // The local server writes the selection itself before it answers a start; this process then works on that one.
    // A series records its commits and every cell its slice, so a branch that moves later changes nothing of it.
    const selection: SemanticSelection | null = plans.length > 1 ? openSelection(home, wsId, units.map((u) => u.cell), runId, queue.series) : null;
    const runIds = selection ? selection.methods.map((m) => m.runId) : [runId ?? newGateRunId("semantic")];
    if (selection) writeSelection(home, wsId, selection);
    const results: RunResult[] = [];
    let stopped = null as string | null;
    try {
      await withCancellation(async (signal) => {
        for (const [index, p] of plans.entries()) {
          if (signal.aborted) {
            stopped = "cancelled";
            break;
          }
          const result = await executeSemanticRun({
            workspacePath,
            home,
            version: ctx.version,
            plan: p,
            signal,
            ownsProcess: true,
            ...(eventsFile !== undefined && index === 0 ? { eventsFile } : {}),
            runId: runIds[index] as string,
            ...(progress ? { onEvent: progress } : {}),
            // A run that starts from an earlier run's findings (reproduction) is not resumable: its choices are not kept.
            ...(p.reproduction ? {} : { request: requestOf(p, units[index] ?? { scope: choices.scope ?? null, budget: choices.budget ?? undefined }) }),
            ...(resume !== undefined ? { resume } : {}),
          });
          results.push(result);
          // A cancelled run stops the selection: the methods after it are not started.
          if (result.decision === "cancelled") {
            if (index < plans.length - 1) stopped = "cancelled";
            break;
          }
        }
      });
    } catch (error) {
      if (error instanceof SemanticRunError && results.length === 0) return reportError(ctx, ctx.json, error.code, error.message, t("semantic_not_ready_fix"), EXIT_USAGE);
      if (!(error instanceof SemanticRunError)) throw error;
      stopped = error.message;
    } finally {
      // The queue ended here, whatever the reason: the methods that never started are not waiting any more.
      if (selection) writeSelection(home, wsId, { ...selection, finishedAt: new Date().toISOString(), ...(stopped ? { stopped } : {}) });
    }
    const printed = (result: RunResult): void => {
      ctx.stdout(`${result.summary ?? result.decision}\n`);
      const q = result.semanticRun?.quality;
      if (q) ctx.stdout(`${t("semantic_text_quality_evidence", { runId: q.runId, freshness: q.freshness, reason: q.reason })}\n`);
      ctx.stdout(`${t("semantic_text_run_dir", { runId: result.runId, dir: result.runDir })}\n`);
    };
    if (plans.length === 1) {
      const result = results[0] as RunResult;
      if (ctx.json) writeJson(ctx, { ...result, ...(reproductionPlan ? { reproduction: reproductionPlan } : {}), ...(asvsReviewPlan ? { asvsReview: asvsReviewPlan } : {}) });
      else printed(result);
      return result.exitCode;
    }
    // Several methods: every run's result, and the worst exit code (a run that did not pass is never hidden).
    const notStarted = plans.slice(results.length).map((p) => p.methods[0]?.id ?? "-");
    const { exitCode } = finalOutcome(results, notStarted, stopped);
    if (ctx.json) writeJson(ctx, { ...base, methods: plans.map((p) => p.methods[0]?.id), ...(queue.series ? { series: queue.series, cells: selection?.cells ?? [] } : {}), runs: results, notStarted, ...(stopped ? { stopped } : {}), ...(reproductionPlan ? { reproduction: reproductionPlan } : {}), ...(asvsReviewPlan ? { asvsReview: asvsReviewPlan } : {}), exitCode });
    else {
      for (const r of results) printed(r);
      if (notStarted.length > 0) ctx.stdout(`${t("semantic_text_sequence_stopped", { reason: `${stopped ?? "-"} (${notStarted.join(", ")})` })}\n`);
    }
    return exitCode;
  },
};
