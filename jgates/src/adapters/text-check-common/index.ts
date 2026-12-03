// Shared plan and run sides of the native text checks (agent-config, env-files; ADR-0032, ADR-0033), on the model of
// file-size: the plan shows an in-process command (the enabled rules, the exclusions and the instance's list option)
// with the limits as conditions, and the run reads that command back (never the configuration), calls the text-check
// core and turns its hits into findings. A file the core could not assess leaves the stage not interpreted, with the
// file and the reason. Each adapter gives a spec: its manifest, its rules, its classifier and its option.
import fs from "node:fs";
import path from "node:path";
import { ruleLabel, type AdapterManifest } from "../../core/catalog/index.js";
import type { ExternalAdapter, ExternalPlan, ExternalPlanInput } from "../../core/plan/adapters.js";
import type { Plan, PlanItem } from "../../core/plan/types.js";
import type { AdapterContext, AdapterOutput, ResultStage } from "../../core/run/types.js";
import type { SelectionResult } from "../../core/selection/index.js";
import { runTextCheck, TEXT_CHECK_LIMITS, toFindings, type Classifier, type TextCheckResult, type TextRule, type Unassessed } from "../../core/text-checks/index.js";
import { translator } from "../../i18n/index.js";

const WORKSPACE = "{workspace}";
/** The most entries an instance's list option may hold, and the longest entry. */
export const LIST_OPTION_LIMITS = Object.freeze({ entries: 50, chars: 200 });
/** Unassessed files named in a stage's reason; the full list is in the output file. */
const UNASSESSED_SHOWN = 5;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** What the plan builder hands over beyond the common input: the resolved configuration and its selection. */
export type TextCheckPlanInput = ExternalPlanInput & { selection?: SelectionResult };

export interface ListSetting {
  values: string[];
  problems: string[];
}

/**
 * A list option of an instance (`tools.<id>.<option>`, or inside its `config` object as file-size reads `maxLines`):
 * at most 50 non-empty texts of at most 200 characters. A malformed value is a problem that blocks the plan.
 */
export function readListSetting(input: Pick<ExternalPlanInput, "config" | "tool">, option: string): ListSetting {
  const tools = isRec(input.config) && isRec(input.config.tools) ? input.config.tools : {};
  const raw = isRec(tools[input.tool]) ? (tools[input.tool] as Rec) : {};
  const value = raw[option] !== undefined ? raw[option] : isRec(raw.config) ? raw.config[option] : undefined;
  if (value === undefined) return { values: [], problems: [] };
  const valid =
    Array.isArray(value) &&
    value.length <= LIST_OPTION_LIMITS.entries &&
    value.every((v) => typeof v === "string" && v.trim() !== "" && v.length <= LIST_OPTION_LIMITS.chars);
  if (valid) return { values: (value as string[]).map((v) => v.trim()), problems: [] };
  const shown = JSON.stringify(value) ?? String(value);
  const t = translator("text-checks");
  return {
    values: [],
    problems: [t("text_checks_setting_list", { tool: input.tool, option, entries: LIST_OPTION_LIMITS.entries, chars: LIST_OPTION_LIMITS.chars, value: shown.length > 120 ? `${shown.slice(0, 117)}...` : shown })],
  };
}

export interface TextCheckSpec {
  manifest: AdapterManifest;
  /** The category of the findings: the adapter's capability. */
  category: string;
  /** The selectable rules (rule:<instance>/<id>). */
  rules: readonly TextRule[];
  /** Rules the run always adds, never selectable and never reporting (agent-config parses its structured files with one). */
  internalRules?: readonly TextRule[];
  /** The instance's list option and the flag that carries each entry in the command. */
  option: { key: string; flag: string };
  /** The key prefix of the adapter's own texts (namespace = the adapter id): "agent_config", "env_files". */
  textPrefix: string;
  settings(input: Pick<ExternalPlanInput, "config" | "tool">): ListSetting;
  classifier(optionValues: readonly string[]): Classifier;
}

/** The rule decisions of an instance: on unless a selection item `rule:<instance>/<id>` turned it off. */
function ruleStates(spec: TextCheckSpec, tool: string, selection: SelectionResult | undefined): Array<{ rule: TextRule; enabled: boolean; origin: string | null }> {
  return spec.rules.map((rule) => {
    const item = selection?.items.find((i) => i.kind === "rule" && i.id === `${tool}/${rule.id}`);
    const decision = item?.decision ?? null;
    return { rule, enabled: item ? item.enabled : true, origin: decision ? `${decision.selector}, ${decision.layer} ${decision.file ?? decision.source}` : null };
  });
}

function excludesOf(config: Rec | undefined): string[] {
  const workspace = isRec(config) && isRec(config.workspace) ? config.workspace : {};
  return Array.isArray(workspace.exclude) ? workspace.exclude.filter((p): p is string => typeof p === "string" && p !== "") : [];
}

function planTextCheck(spec: TextCheckSpec, input: TextCheckPlanInput): ExternalPlan {
  const own = translator(spec.manifest.id);
  const t = translator("text-checks");
  const settings = spec.settings(input);
  const blocksPlan = settings.problems.length > 0;
  const states = ruleStates(spec, input.tool, input.selection);
  const enabled = states.filter((s) => s.enabled).map((s) => s.rule.id);
  const args = [
    spec.manifest.id,
    "--rules",
    enabled.join(","),
    ...excludesOf(input.config).flatMap((pattern) => ["--exclude", pattern]),
    ...settings.values.flatMap((value) => [spec.option.flag, value]),
  ];
  const limits = TEXT_CHECK_LIMITS;
  const conditions = [
    t("text_checks_condition_limits", { fileMiB: limits.fileBytes / (1024 * 1024), lineKiB: limits.lineBytes / 1024, depth: limits.depth, seconds: limits.budgetMs / 1000 }),
    t("text_checks_condition_rules", { enabled: enabled.length, total: spec.rules.length }),
    ...states.filter((s) => !s.enabled).map((s) => t("text_checks_condition_rule_off", { rule: ruleLabel(spec.manifest.id, s.rule), id: s.rule.id, origin: s.origin ?? "-" })),
  ];
  return {
    label: own(`${spec.textPrefix}_label`),
    // The analysis runs in-process; the command is what the plan shows and what the run reads back.
    command: { executable: process.execPath, args, cwd: WORKSPACE, env: {}, stdin: null },
    runtime: { name: "native", interpreter: null, available: true },
    toolVersion: spec.manifest.adapterVersion,
    configFiles: [],
    availability: blocksPlan ? { status: "unavailable", reason: settings.problems.join(" ") } : { status: "available", reason: null },
    blocksPlan,
    network: false,
    limitations: [own(`${spec.textPrefix}_limitation`)],
    conditions,
    output: { format: "json", schema: null },
  };
}

/** The invocation read back: the enabled rules, the exclusions and the option's entries, in the order of the command. */
export function readInvocation(args: readonly string[], optionFlag: string): { rules: string[]; exclude: string[]; values: string[] } {
  const out = { rules: [] as string[], exclude: [] as string[], values: [] as string[] };
  for (let i = 0; i < args.length; i++) {
    const next = args[i + 1];
    if (next === undefined) break;
    if (args[i] === "--rules") out.rules = next.split(",").filter((id) => id !== "");
    else if (args[i] === "--exclude") out.exclude.push(next);
    else if (args[i] === optionFlag) out.values.push(next);
    else continue;
    i++;
  }
  return out;
}

const relToRun = (runDir: string, p: string): string => path.relative(runDir, p).split(path.sep).join("/");

/** "path (reason)" for the first unassessed files; an unparseable file says how to fix it. */
function unassessedDetails(unassessed: readonly Unassessed[]): string {
  const t = translator("text-checks");
  return unassessed
    .slice(0, UNASSESSED_SHOWN)
    .map((u) => `${u.path} (${t(`text_checks_unassessed_${u.reason.replace(/-/g, "_")}`, { detail: u.detail ? ` [${u.detail}]` : "" })})`)
    .join("; ");
}

async function runTextCheckStep(spec: TextCheckSpec, context: AdapterContext, plan: Plan, tool: string): Promise<AdapterOutput> {
  const id = spec.manifest.id;
  const own = translator(id);
  const t = translator("text-checks");
  const invocation = plan.invocations.find((i) => i.adapter === id && i.id === tool);
  const items = plan.groups.willRun.filter((i) => i.adapter === id && i.tool === tool);
  if (!invocation || items.length === 0) throw new Error(t("text_checks_no_invocation", { adapter: id, tool }));
  const stageFor = (item: PlanItem, state: ResultStage["state"], reason?: string, extra: Partial<ResultStage> = {}): ResultStage => ({
    id: item.id,
    label: item.label,
    kind: "step",
    adapter: id,
    state,
    ...(reason ? { reason } : {}),
    ...extra,
  });
  const base = {
    requirements: items.map((i) => ({ id: i.id, required: i.requirement === "required", reason: i.reason.message })),
    disabled: [],
    logs: [] as string[],
    outputs: [] as string[],
  };
  const unavailable = items.find((i) => i.availability.status !== "available");
  if (unavailable) return { ...base, stages: items.map((i) => stageFor(i, "blocked", unavailable.availability.reason ?? t("text_checks_blocked", { adapter: id }))), findings: [] };

  const read = readInvocation(invocation.command.args, spec.option.flag);
  const internal = spec.internalRules ?? [];
  const enabled = new Set([...read.rules, ...internal.map((r) => r.id)]);
  let result: TextCheckResult;
  try {
    result = runTextCheck({
      root: context.workspacePath,
      classifier: spec.classifier(read.values),
      rules: [...spec.rules, ...internal],
      enabled,
      options: { [spec.option.key]: read.values },
      exclude: read.exclude,
      env: context.env,
      ...(context.signal ? { signal: context.signal } : {}),
    });
  } catch (error) {
    if (context.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    return { ...base, stages: items.map((i) => stageFor(i, "error", t("text_checks_failed", { adapter: id, detail }), { interpreted: false })), findings: [] };
  }
  const internalIds = new Set(internal.map((r) => r.id));
  result = { ...result, rulesRun: result.rulesRun.filter((r) => !internalIds.has(r)), hits: result.hits.filter((h) => !internalIds.has(h.rule)) };

  // The result without any file text: counts, rules, masked hits and the files not assessed.
  const outDir = path.join(context.outputsDir, id, tool);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(outDir, `${id}.json`), JSON.stringify(result, null, 2), { mode: 0o600 });
  base.outputs = [relToRun(context.runDir, outDir)];

  const version = items[0]?.versions.toolVersion ?? spec.manifest.adapterVersion;
  const findings = toFindings(result, {
    tool: id,
    stageId: items[0]?.id as string,
    version,
    category: spec.category,
    rules: spec.rules,
    message: (rule, hit) => {
      const key = `rule_${rule.id}_message`;
      const text = own(key, hit.params);
      return text === key ? ruleLabel(id, rule) : text;
    },
    remediation: (rule) => {
      const key = `rule_${rule.id}_fix`;
      const text = own(key);
      return text === key ? "" : text;
    },
  });
  const reasons = [t("text_checks_reason_completed", { files: result.checked, rules: result.rulesRun.length, count: findings.length })];
  if (result.unassessed.length > 0) reasons.push(t("text_checks_reason_unassessed", { count: result.unassessed.length, details: unassessedDetails(result.unassessed) }));
  const interpreted = result.unassessed.length === 0;
  return {
    ...base,
    stages: items.map((i) =>
      stageFor(i, "completed", reasons.join(". "), { blockingViolations: findings.filter((f) => f.blocking).length, findings: findings.length, nativeStatus: "completed", interpreted }),
    ),
    findings,
  };
}

/** The plan and run sides of a native text check. */
export function makeTextCheckAdapter(spec: TextCheckSpec): ExternalAdapter {
  return {
    manifest: spec.manifest,
    plan: (input) => planTextCheck(spec, input),
    run: (context, plan, tool) => runTextCheckStep(spec, context, plan, tool),
  };
}
