// Vitest adapter: plans one `vitest run` per tool instance (JSON reporter, and the v8 coverage provider when coverage
// is selected and the provider pinned to Vitest's version is installed), with every output in the run folder, and reads
// the tests and the line coverage back. It never installs anything: a missing provider blocks the coverage stage with
// the instruction. The tests execute the project's code, so the cache never reuses this step.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { translator } from "../../i18n/index.js";
import type { ExternalAdapter, ExternalPlan, ExternalPlanInput } from "../../core/plan/adapters.js";
import type { Plan, PlanItem } from "../../core/plan/types.js";
import { satisfiesRange } from "../../core/prepare/semver.js";
import { resolveToolBindings } from "../../core/tools/index.js";
import { runSpec, substituteTokens } from "../../core/runner/index.js";
import { stepViewOfPaths } from "../../core/runner/container.js";
import { ratioMetric } from "../../core/results/index.js";
import type { AdapterContext, AdapterOutput, ResultFinding, ResultStage } from "../../core/run/types.js";
import { vitestManifest } from "./manifest.js";
import { parseLineCoverage, parseVitestReport, thresholdMessage, type VitestReport } from "./normalize.js";
import { COVERAGE_PROVIDER, findCoverageProvider, findVitest } from "./probe.js";
import { scanProperties } from "./properties.js";
import { describeSelection, detectIntegration, resolveIntegrationSelection } from "../../core/selection/tests.js";
import { judgeCoverage, planExecution, recordExecution, runModeOf, type ExecutionContract } from "../test-common/index.js";

export { propertyTitles, scanProperties } from "./properties.js";
export { vitestManifest } from "./manifest.js";
export { parseLineCoverage, parseVitestReport } from "./normalize.js";
export { findCoverageProvider, findVitest } from "./probe.js";

/** Vitest resolves vitest.config.* first, then vite.config.* (which may hold a `test` block). */
export const VITEST_CONFIG_FILES = [
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.cts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.cjs",
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.cts",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.cjs",
] as const;

/** The configuration file Vitest would pick in `dir` (relative name), by existence only: nothing is read or executed. */
export function findVitestConfig(dir: string): string | null {
  for (const name of VITEST_CONFIG_FILES) {
    try {
      if (fs.statSync(path.join(dir, name)).isFile()) return name;
    } catch {
      // not there
    }
  }
  return null;
}

/** The `config` binding of a tools.yml instance for the config found in `dir`, at the "editable file" level. */
export function vitestBinding(dir: string): { adapter: string; config: string } | null {
  const file = findVitestConfig(dir);
  return file ? { adapter: vitestManifest.id, config: file } : null;
}

const ADAPTER_ID = vitestManifest.id;
const RUN_DIR = "{runDir}";
const WORKSPACE = "{workspace}";
const UNIT = "unit";
const COVERAGE = "coverage";

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function sha256File(abs: string): string | null {
  try {
    return "sha256:" + crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
  } catch {
    return null;
  }
}

/** Capabilities the instance asks for: the selection of the plan when it has one, else what tools.yml/the template list. */
function wantedCapabilities(input: ExternalPlanInput): Set<string> {
  const selection = (input as { selection?: { items?: Array<{ kind: string; id: string; capabilities?: Array<{ capability?: string; enabled: boolean }> }> } }).selection;
  const item = selection?.items?.find((i) => i.kind === "tool" && i.id === input.tool);
  if (item?.capabilities) return new Set(item.capabilities.filter((c) => c.enabled).map((c) => c.capability ?? ""));
  const body = isRec(input.config?.tools) ? (input.config?.tools as Record<string, unknown>)[input.tool] : undefined;
  const list = isRec(body) && Array.isArray(body.capabilities) ? body.capabilities.filter((c): c is string => typeof c === "string") : [input.capability];
  return new Set(list);
}

/** The configuration file of the instance: the tools.yml binding, else the one Vitest resolves itself. */
function chooseConfig(input: ExternalPlanInput): { file: string | null; source: "binding" | "native" | "none"; shadowed: string | null } {
  try {
    const bound = resolveToolBindings(input.dir, { skipInventory: true, manifests: [vitestManifest] }).instances.find((i) => i.id === input.tool);
    const binding = bound?.bindings.find((b) => b.id === "config" && !b.refused && b.kind === "file" && b.relPath !== null && b.exists);
    if (binding?.relPath) return { file: binding.relPath, source: "binding", shadowed: null };
  } catch {
    // an unreadable tools.yml is reported by config validate; the native resolution still applies
  }
  const base = input.componentRoot && input.componentRoot !== "." ? path.join(input.dir, input.componentRoot) : input.dir;
  const found = findVitestConfig(base);
  if (!found) return { file: null, source: "none", shadowed: null };
  const rel = (name: string): string => (input.componentRoot && input.componentRoot !== "." ? `${input.componentRoot}/${name}` : name);
  // vitest.config.* wins over vite.config.* in the same directory: the second one is then not read by Vitest.
  const shadowed = found.startsWith("vitest.config.") ? VITEST_CONFIG_FILES.find((n) => n.startsWith("vite.config.") && isFile(path.join(base, n))) : undefined;
  return { file: rel(found), source: "native", shadowed: shadowed ? rel(shadowed) : null };
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

const outDirToken = (tool: string): string => `${RUN_DIR}/outputs/${ADAPTER_ID}/${tool}`;

function planVitest(input: ExternalPlanInput): ExternalPlan {
  const t = translator("vitest");
  const probe = findVitest(input.dir, input.componentRoot, input.env);
  const config = chooseConfig(input);
  const wanted = wantedCapabilities(input);
  const { mode, integrationElsewhere } = runModeOf(wanted);
  const instance = isRec(input.config?.tools) ? input.config.tools[input.tool] : undefined;
  const component = isRec(instance) && typeof instance.component === "string" ? instance.component : null;
  const execution = planExecution(input.config, mode, component);
  const wantsCoverage = mode !== "integration" && wanted.has(COVERAGE);
  const provider = findCoverageProvider(input.dir, input.componentRoot, probe);
  const coverageReady = probe.version !== null && provider.installed && !provider.mismatch;
  const out = outDirToken(input.tool);
  // The integration selection: the unit run leaves it out, an instance with only `integration` runs it alone.
  const scanDir = input.componentRoot && input.componentRoot !== "." ? path.join(input.dir, input.componentRoot) : input.dir;
  const selection = resolveIntegrationSelection({ stack: "node", config: input.config, tool: input.tool, adapter: ADAPTER_ID, scanDir });
  const detection = detectIntegration(scanDir, selection);
  const described = describeSelection(selection);
  const project = selection.kind === "project" ? (selection.value as string) : null;
  const selectionArgs =
    mode === "integration"
      ? project
        ? [`--project=${project}`]
        : detection.files
      : !detection.present
        ? []
        : project
          ? [`--project=!${project}`]
          : [`--exclude=${selection.value as string}`];
  const args = [
    ...probe.prefix,
    "run",
    ...(config.source === "binding" && config.file ? ["--config", `${WORKSPACE}/${config.file}`] : []),
    "--reporter=json",
    `--outputFile=${out}/vitest.json`,
    // Nothing of Vitest's own caches goes to the project: results and transformed modules stay off.
    "--no-cache",
    "--no-fsModuleCache",
    ...(wantsCoverage && coverageReady
      ? ["--coverage.enabled", "--coverage.provider=v8", "--coverage.reporter=json-summary", "--coverage.reportOnFailure", `--coverage.reportsDirectory=${out}/coverage`]
      : []),
    // The file filters of the integration run come last, after every option.
    ...selectionArgs,
  ];
  let availability: ExternalPlan["availability"];
  if (probe.problem === "not_found") availability = { status: "unavailable", reason: t("vitest_missing", { detail: probe.detail }) };
  else if (probe.problem === "no_version") availability = { status: "unavailable", reason: t("vitest_no_version", { path: probe.detail }) };
  else if (probe.version !== null && satisfiesRange(probe.version, vitestManifest.toolVersionRange) !== true) {
    availability = { status: "unavailable", reason: translator("prepare")("prepare_incompatible", { tool: vitestManifest.toolName, version: probe.version, range: vitestManifest.toolVersionRange, what: ADAPTER_ID }), code: "VERSION_OUT_OF_RANGE" };
  } else availability = { status: "available", reason: null };

  const conditions: string[] = [t("vitest_condition_executes")];
  if (mode === "integration" || detection.present) conditions.push(translator("test-stacks")(mode === "integration" ? (detection.present ? "test_condition_integration" : "test_no_integration") : "test_condition_unit_excludes", { selection: described }));
  if (config.file) conditions.push(t(config.source === "binding" ? "vitest_condition_config_binding" : "vitest_condition_config_native", { file: config.file }));
  else conditions.push(t("vitest_condition_config_none"));
  if (config.shadowed) conditions.push(t("vitest_condition_shadowed", { config: config.file ?? "-", shadowed: config.shadowed }));
  if (wantsCoverage && !coverageReady && probe.version !== null) {
    conditions.push(provider.installed ? t("vitest_condition_provider_mismatch", { provider: COVERAGE_PROVIDER, found: provider.version ?? "?", version: probe.version }) : t("vitest_condition_provider_missing", { provider: COVERAGE_PROVIDER }));
  }
  conditions.push(...execution.conditions);
  return {
    label: t("vitest_label"),
    command: {
      executable: probe.executable ?? "vitest",
      args,
      cwd: input.componentRoot && input.componentRoot !== "." ? `${WORKSPACE}/${input.componentRoot}` : WORKSPACE,
      env: { CI: "1" },
      stdin: null,
    },
    runtime: { name: "native", interpreter: probe.executable, available: probe.executable !== null && probe.version !== null },
    toolVersion: probe.version,
    configFiles: config.file ? [{ file: config.file, sha256: sha256File(path.join(input.dir, config.file)) }] : [],
    availability,
    blocksPlan: false,
    network: false,
    limitations: [],
    conditions,
    output: { format: "json", schema: null },
    // The tests, the configuration and the setup files are the project's code: the cache never reuses this step.
    effects: { executesProjectCode: true },
    contract: { ...execution.contract, mode, component, selection: described, integrationElsewhere, nothingToRun: mode === "integration" && !detection.present, coverage: { requested: wantsCoverage, collected: wantsCoverage && coverageReady, provider: COVERAGE_PROVIDER, providerVersion: provider.version } },
  };
}

const relToRun = (runDir: string, p: string): string => path.relative(runDir, p).split(path.sep).join("/");
const tail = (text: string): string => text.trim().split(/\r?\n/).slice(-3).join(" ");

async function runVitest(context: AdapterContext, plan: Plan, tool: string): Promise<AdapterOutput> {
  const t = translator("vitest");
  const invocation = plan.invocations.find((i) => i.adapter === ADAPTER_ID && i.id === tool);
  const items = plan.groups.willRun.filter((i) => i.adapter === ADAPTER_ID && i.tool === tool);
  if (!invocation || items.length === 0) throw new Error(t("vitest_no_invocation", { tool }));

  const tokens = { runDir: context.runDir, workspace: context.workspacePath };
  const command = invocation.command;
  const cwd = substituteTokens(command.cwd, tokens);
  const args = command.args.map((a) => substituteTokens(a, tokens));
  const env: Record<string, string> = { PATH: context.env.PATH ?? "" };
  for (const [name, value] of Object.entries(command.env)) env[name] = substituteTokens(value, tokens);
  const timeoutSeconds = Math.min(...items.map((i) => i.limits.timeoutSeconds));
  const version = items[0]?.versions.toolVersion ?? null;
  const collected = args.some((a) => a.startsWith("--coverage.enabled"));

  const outDir = path.join(context.outputsDir, ADAPTER_ID, tool);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const reportFile = path.join(outDir, "vitest.json");
  const summaryFile = path.join(outDir, "coverage", "coverage-summary.json");
  const stdoutLog = path.join(context.logsDir, `${tool}.stdout.log`);
  const stderrLog = path.join(context.logsDir, `${tool}.stderr.log`);

  const capOf = (i: PlanItem): string => i.capabilities[0] ?? "";
  const contract = (invocation.contract ?? {}) as ExecutionContract & { mode?: string; component?: string | null; selection?: string; nothingToRun?: boolean };
  const integrationRun = contract.mode === "integration";
  // The tests stage: unit, or integration for an instance that runs only the integration selection.
  const unitItem = items.find((i) => capOf(i) === (integrationRun ? "integration" : UNIT));
  const misplacedIntegration = integrationRun ? undefined : items.find((i) => capOf(i) === "integration");
  const propertiesItem = items.find((i) => capOf(i) === "properties");
  const coverageItem = items.find((i) => capOf(i) === COVERAGE);
  const testItem = unitItem ?? propertiesItem ?? coverageItem ?? items[0];
  const stageFor = (item: PlanItem, state: ResultStage["state"], reason?: string, extra: Partial<ResultStage> = {}): ResultStage => ({
    id: item.id,
    label: item.label,
    kind: "step",
    adapter: ADAPTER_ID,
    state,
    ...(reason ? { reason } : {}),
    ...extra,
  });
  const base = {
    requirements: items.map((i) => ({ id: i.id, required: i.requirement === "required", reason: i.reason.message })),
    disabled: [],
    logs: [] as string[],
    outputs: [relToRun(context.runDir, outDir)],
  };
  const all = (state: ResultStage["state"], reason: string, extra: Partial<ResultStage> = {}): AdapterOutput => ({ ...base, stages: items.map((i) => stageFor(i, state, reason, extra)), findings: [] });

  const unavailable = items.find((i) => i.availability.status !== "available");
  if (unavailable) return all("blocked", unavailable.availability.reason ?? t("vitest_blocked", { detail: command.executable }));
  // No integration test in the component: the integration step does not apply and starts nothing.
  if (contract.nothingToRun) return { ...base, stages: items.map((i) => stageFor(i, "not_applicable", translator("test-stacks")("test_no_integration", { selection: contract.selection ?? "-" }))), findings: [] };

  const result = await runSpec(
    { executable: command.executable, args, cwd, env, stdin: null, timeoutMs: timeoutSeconds * 1000, stdoutFile: stdoutLog, stderrFile: stderrLog },
    { parentEnv: context.env },
  );
  base.logs = [relToRun(context.runDir, stdoutLog), relToRun(context.runDir, stderrLog)];

  const { exitCode, signal } = result;
  const nativeStatus = exitCode === null && signal ? `signal ${signal}` : `exit ${exitCode ?? "-"}`;
  const withReason = (reasonCode: string): Partial<ResultStage> => ({
    interpreted: false,
    nativeStatus,
    execution: { step: invocation.id, reasonCode },
  });
  const stderrTail = tail(result.stderr);
  const unexplainedExit = (detail: string): AdapterOutput =>
    all("error", t("vitest_exit_unexplained", { status: nativeStatus, detail: detail || "-" }), withReason("vitest_exit_unexplained"));
  if (result.cancelled) return all("cancelled", t("vitest_cancelled"), withReason("vitest_cancelled"));
  if (result.spawnError) return { ...all("blocked", t("vitest_blocked", { detail: `${result.spawnError.code}: ${result.spawnError.message}` })), logs: base.logs };
  if (result.timedOut) return { ...all("timeout", t("vitest_timeout", { seconds: timeoutSeconds })), logs: base.logs };

  let report: VitestReport | null = null;
  let reportProblem = "";
  try {
    report = parseVitestReport(fs.readFileSync(reportFile, "utf8"), stepViewOfPaths(context.env, { workspace: context.workspacePath, runDir: context.runDir }, context.workspacePath));
    if (!report.ok) {
      reportProblem = report.problem ?? "";
      report = null;
    }
  } catch (error) {
    reportProblem = (error as Error).message;
  }
  if (result.truncated && report) {
    reportProblem = "output truncated";
    report = null;
  }
  if (!report) {
    // No report: nothing proves what the tests did, whatever the exit code says.
    if (exitCode !== 0) return unexplainedExit([stderrTail, reportProblem].filter(Boolean).join("\n"));
    return all("error", t("vitest_invalid_output", { detail: reportProblem }), { interpreted: false, nativeStatus });
  }

  const counts = report.counts;
  const prefix = integrationRun ? "tests.integration" : "tests";
  const metrics: NonNullable<AdapterOutput["metrics"]> = [
    { id: `${prefix}.executed`, label: t("vitest_metric_executed"), unit: "count", value: counts.passed + counts.failed, scope: "workspace", origin: ADAPTER_ID },
    { id: `${prefix}.passed`, label: t("vitest_metric_passed"), unit: "count", value: counts.passed, scope: "workspace", origin: ADAPTER_ID },
    { id: `${prefix}.failed`, label: t("vitest_metric_failed"), unit: "count", value: counts.failed, scope: "workspace", origin: ADAPTER_ID },
    { id: `${prefix}.skipped`, label: t("vitest_metric_skipped"), unit: "count", value: counts.skipped, scope: "workspace", origin: ADAPTER_ID },
  ];
  const testsPassed = report.success && report.failures.length === 0 && counts.failed === 0;
  const testFailure = exitCode === 1 && report.failures.length > 0;
  const threshold = exitCode !== null && exitCode !== 0 && testsPassed && collected && coverageItem
    ? thresholdMessage(result.stderr)
    : null;
  if (exitCode === 0 && !testsPassed) {
    return { ...all("error", t("vitest_exit_mismatch", { detail: stderrTail || "-" }), withReason("vitest_exit_mismatch")), metrics };
  }
  if (exitCode !== 0 && !testFailure && threshold === null) {
    return { ...unexplainedExit(stderrTail), metrics };
  }

  const stages: ResultStage[] = [];
  const findings: ResultFinding[] = [];
  const failedStage = testItem as PlanItem;
  const baseFinding = { tool: ADAPTER_ID, ...(version ? { toolVersion: version } : {}), category: "tests", severity: "error", normalizedSeverity: "high" as const, origin: ADAPTER_ID, blocking: true, blockingReason: "blocking-tool" as const, waived: false };
  // Property tests (fast-check) are told apart by reading the test files that ran; the report does not say.
  // The files are read on this side: the paths Vitest printed (container paths in a step) are mapped back to the workspace.
  const hostOf = (r: { abs: string; file: string | null }): string => (r.file !== null ? path.join(context.workspacePath, ...r.file.split("/")) : r.abs);
  const scan = scanProperties(report.tests.map(hostOf).filter((a) => a !== ""));
  const propertyTests = report.tests.filter((r) => r.status !== "skipped" && r.status !== "pending" && r.status !== "todo" && (scan.byFile.get(hostOf(r))?.has(r.title) ?? false));
  const propertyFailed = propertyTests.filter((r) => r.status === "failed");
  const propertyFailures = new Set(propertyFailed);
  for (const f of report.failures) {
    const assertion = report.tests[f.test];
    const property = assertion !== undefined && propertyFailures.has(assertion);
    findings.push({
      ...baseFinding,
      stageId: (property && propertiesItem ? propertiesItem : failedStage).id,
      ruleId: f.suite ? "vitest.suite-failed" : property ? "vitest.property-failed" : "vitest.test-failed",
      message: t(f.suite ? "vitest_finding_suite" : property ? "vitest_finding_property" : "vitest_finding_test", { name: f.name, message: f.message || "-" }),
      ...(f.file ? { location: { path: f.file, ...(f.line !== null ? { line: f.line } : {}), ...(f.column !== null ? { column: Math.max(1, f.column) } : {}) } } : {}),
    });
  }
  // No property metric for a project that does not use fast-check; one that does gets it even at zero.
  if (!integrationRun && (scan.usesFastCheck || propertyTests.length > 0)) {
    metrics.push(
      { id: "tests.property.total", label: t("vitest_metric_property_total"), unit: "count", value: propertyTests.length, scope: "workspace", origin: ADAPTER_ID },
      { id: "tests.property.failed", label: t("vitest_metric_property_failed"), unit: "count", value: propertyFailed.length, scope: "workspace", origin: ADAPTER_ID },
    );
  }

  const tt = translator("test-stacks");
  const owned = (item: PlanItem): number => findings.filter((f) => f.stageId === item.id).length;
  if (misplacedIntegration) stages.push(stageFor(misplacedIntegration, "blocked", tt("test_integration_own_instance", { tool })));
  if (unitItem) {
    const failed = owned(unitItem);
    const reason = t("vitest_reason_tests", { version: version ?? "?", executed: counts.passed + counts.failed, failed: report.failures.length, skipped: counts.skipped });
    const stage = stageFor(unitItem, "completed", integrationRun ? `${reason} (${contract.selection ?? "-"})` : reason, { blockingViolations: failed, findings: failed, nativeStatus });
    stages.push(recordExecution(stage, findings, {
      counts: { executed: counts.passed + counts.failed, skipped: counts.skipped },
      limits: contract.executionLimits, sawFailure: !testsPassed,
      adapter: ADAPTER_ID, tool, version, component: contract.component ?? null,
    }));
  }
  if (propertiesItem) {
    if (propertyTests.length === 0) stages.push(stageFor(propertiesItem, "not_applicable", tt("test_reason_no_properties", { framework: "fast-check" })));
    else {
      const n = owned(propertiesItem);
      stages.push(stageFor(propertiesItem, "completed", tt("test_reason_properties", { framework: "fast-check", total: propertyTests.length, failed: propertyFailed.length }), { blockingViolations: n, findings: n, nativeStatus }));
    }
  }
  if (coverageItem) {
    if (!collected) {
      stages.push(stageFor(coverageItem, "blocked", coverageInstruction(context, version, t)));
    } else {
      let summary: ReturnType<typeof parseLineCoverage>;
      try {
        summary = parseLineCoverage(fs.readFileSync(summaryFile, "utf8"));
      } catch (error) {
        summary = { ok: false, problem: (error as Error).message };
      }
      const judgement = judgeCoverage(summary.ok
        ? { ok: true, ...summary.lines, basis: "lines", format: "Istanbul json-summary" }
        : summary, null);
      const metric = { id: "coverage.lines", label: t("vitest_metric_coverage_lines"), scope: "workspace", origin: ADAPTER_ID };
      const blocking = threshold !== null ? 1 : 0;
      if (threshold !== null) {
        findings.push({
          ...baseFinding,
          stageId: coverageItem.id,
          ruleId: "vitest.coverage-threshold",
          category: "coverage",
          message: t("vitest_finding_threshold", { message: threshold }),
        });
      }
      if (judgement.kind === "measured") {
        const { covered, total, percent } = judgement;
        metrics.push(ratioMetric({ ...metric, numerator: covered, denominator: total }));
        stages.push(stageFor(coverageItem, "completed", t("vitest_reason_coverage", { covered, total, percent }), { blockingViolations: blocking, findings: blocking, nativeStatus }));
      } else {
        const reason = judgement.kind === "unmeasured" ? t("vitest_coverage_empty") : t("vitest_coverage_missing", { detail: judgement.problem });
        metrics.push({ ...metric, unit: "percent", measured: false, reason });
        stages.push(stageFor(coverageItem, "completed", reason, { interpreted: false, blockingViolations: blocking, findings: blocking, nativeStatus }));
      }
    }
  }
  // Findings of a stage that is not in the plan (only coverage selected) have the coverage stage as owner.
  return { ...base, stages, findings: findings.filter((f) => stages.some((s) => s.id === f.stageId)), metrics };
}

function coverageInstruction(context: AdapterContext, version: string | null, t: ReturnType<typeof translator>): string {
  const probe = findVitest(context.workspacePath, null, context.env);
  const provider = findCoverageProvider(context.workspacePath, null, probe);
  const pinned = version ?? probe.version ?? "<versão do vitest>";
  if (provider.installed && provider.mismatch) return t("vitest_coverage_provider_mismatch", { provider: COVERAGE_PROVIDER, found: provider.version ?? "?", version: pinned });
  return t("vitest_coverage_provider_missing", { provider: COVERAGE_PROVIDER, version: pinned });
}

export const vitestAdapter: ExternalAdapter = {
  manifest: vitestManifest,
  plan: planVitest,
  run: runVitest,
};
