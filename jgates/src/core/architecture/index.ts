// Architecture as an explicit contract: reads .jgates/architecture.yml and evaluates a normalized
// dependency graph with the graph policies of the quality sidecar, through the JSON bridge (operation "architecture").
//
// Rule: an empty or partial graph never proves the absence of violations. Unresolved dependencies are a gap in
// coverage, and a required architecture check over a graph that is not complete ends `incomplete`, never `passed`.
import path from "node:path";
import { getLocale, translator } from "../../i18n/index.js";
import { loadProjectConfig } from "../config/load/index.js";
import { sidecarRuntime } from "../bridge/index.js";
import { runSpec } from "../runner/index.js";
import type {
  ArchitectureContract,
  ArchitectureEvaluation,
  ArchitectureFinding,
  ArchitecturePolicies,
  ArchitectureState,
  CoverageReason,
  GraphCoverage,
  NormalizedGraph,
} from "./types.js";

export * from "./types.js";
export * from "./artifact.js";
export * from "./ownership.js";
export * from "./rule-plan.js";
export { architectureReferenceProblems } from "./references.js";

export const ARCHITECTURE_FILE = ".jgates/architecture.yml";
const t = translator("architecture");

/** An empty graph, the starting point of an extractor. */
export function emptyGraph(extractor?: string): NormalizedGraph {
  return { nodes: [], edges: [], unresolved: [], coverage: extractor ? { extractor } : {} };
}

export interface ArchitectureDeclaration {
  /** Project-relative file that declares the rules (the findings point at it). */
  file: string;
  contract: ArchitectureContract;
}

export interface ReadArchitectureResult {
  /** null when the project has no architecture.yml. */
  declaration: ArchitectureDeclaration | null;
  /** Diagnostics of the file (syntax, schema, references); empty when valid. */
  problems: Array<{ code: string; path: string; message: string; line?: number }>;
}

/** Reads and validates .jgates/architecture.yml (syntax, schema and layer references). Never throws. */
export function readArchitecture(projectDir: string): ReadArchitectureResult {
  const loaded = loadProjectConfig(projectDir);
  const doc = loaded.byKind.architecture;
  if (!doc) return { declaration: null, problems: [] };
  const problems = loaded.diagnostics
    .filter((d) => d.file === doc.file)
    .map((d) => ({ code: d.code, path: d.path, message: d.message, ...(d.line ? { line: d.line } : {}) }));
  if (problems.length > 0) return { declaration: null, problems };
  const value = doc.value as { architecture?: ArchitectureContract };
  return { declaration: { file: doc.file, contract: value.architecture ?? {} }, problems };
}

interface BridgeArchitectureResponse {
  ok: boolean;
  verified?: boolean;
  coverage?: GraphCoverage;
  rules?: ArchitectureEvaluation["rules"];
  findings?: ArchitectureFinding[];
  error?: { code: string; message: string };
}

interface PolicyOptions {
  nativePolicies?: string[];
  graphOnly?: boolean;
}

function policiesOf(rules: ArchitectureEvaluation["rules"], options: PolicyOptions): ArchitecturePolicies {
  const native = new Set(options.nativePolicies);
  const declared = new Set(rules.filter((rule) => rule.evaluated === true).map((rule) => rule.id));
  return { evaluated: new Set([...native, ...declared]).size, native: native.size, declared: declared.size, graphOnly: options.graphOnly === true };
}

/** Pure decision over a bridge answer; the CLI and the adapters share it. */
export function decideArchitecture(response: BridgeArchitectureResponse, required: boolean, options: PolicyOptions = {}): ArchitectureEvaluation {
  const rawCoverage: GraphCoverage = response.coverage ?? { status: "empty", extractor: null, nodes: 0, edges: 0, unresolved: 0, unresolvedSample: [], reasons: [] };
  const reasons = rawCoverage.reasons.map((reason) => {
    if (reason.code === "layer-empty" && typeof reason.layer === "string" && typeof reason.rule === "string") {
      return { ...reason, message: t("architecture_layer_empty", { layer: reason.layer, rule: reason.rule }) };
    }
    const key = reason.code === "boundary-target-unowned" ? "architecture_boundary_target_unowned"
      : reason.code === "boundary-source-ambiguous" ? "architecture_boundary_source_ambiguous" : null;
    if (!key) return reason;
    const { rule, from, to } = reason;
    if (typeof rule !== "string" || typeof from !== "string" || typeof to !== "string") return reason;
    return { ...reason, message: t(key, { rule, from, to }) };
  });
  const coverage = { ...rawCoverage, reasons };
  const findings = response.findings ?? [];
  const rules = response.rules ?? [];
  const policies = policiesOf(rules, options);
  const base = { required, coverage, rules, findings, policies };
  const verified = response.verified === true && coverage.status === "complete";
  const blocking = findings.filter((f) => f.blocking).length;
  if (blocking > 0) return { ...base, state: "failed", verified, reason: t("architecture_failed", { count: blocking }) };
  if (!verified) {
    if (coverage.status === "partial" && reasons.some(({ code }) => code !== "unresolved-dependencies")) {
      const detail = reasons.slice(0, 3).map(({ message }) => message).join("; ");
      return { ...base, state: required ? "incomplete" : "passed", verified, reason: t("architecture_incomplete_reasons", { detail }) };
    }
    const reason = coverage.status === "empty" ? t("architecture_incomplete_empty") : t("architecture_incomplete_partial", { unresolved: coverage.unresolved });
    if (required) return { ...base, state: "incomplete", verified, reason };
    return { ...base, state: "passed", verified, reason: coverage.status === "empty" ? reason : t("architecture_partial_not_required", { unresolved: coverage.unresolved }) };
  }
  if (policies.evaluated === 0) {
    if (policies.graphOnly) return { ...base, state: "passed", verified, reason: t("architecture_passed_graph_only") };
    return { ...base, state: required ? "incomplete" : "passed", verified, reason: t(required ? "architecture_incomplete_no_policy" : "architecture_no_policy_not_required") };
  }
  return { ...base, state: "passed", verified, reason: t("architecture_passed") };
}

export interface EvaluateOptions extends PolicyOptions {
  graph: NormalizedGraph;
  declaration: ArchitectureDeclaration;
  /** A required architecture check: a graph that is not complete cannot end passed. */
  required: boolean;
  /** Working folder of the child process (never the workspace). */
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function incomplete(options: EvaluateOptions, detail: string): ArchitectureEvaluation {
  const { extractor, discovery } = options.graph.coverage;
  return {
    state: "incomplete",
    verified: false,
    required: options.required,
    coverage: { status: "empty", extractor: extractor ?? null, nodes: 0, edges: 0, unresolved: 0, unresolvedSample: [], reasons: [{ code: "bridge-failed", message: detail }], ...(discovery ? { discovery } : {}) },
    policies: policiesOf([], options),
    rules: [],
    findings: [],
    reason: t("architecture_incomplete_bridge", { detail }),
  };
}

/** A shortest closed path through the first member of a legacy bridge's cyclic component. */
function closedCycle(members: string[], outgoing: ReadonlyMap<string, string[]>): string[] {
  const first = members[0];
  if (!first) return [];
  const allowed = new Set(members);
  const previous = new Map<string, string>([[first, first]]);
  const queue = [first];
  for (const node of queue) {
    for (const next of outgoing.get(node) ?? []) {
      if (next === first) {
        const route = [node];
        for (let current = node; current !== first;) {
          current = previous.get(current)!;
          route.push(current);
        }
        return [...route.reverse(), first];
      }
      if (!allowed.has(next) || previous.has(next)) continue;
      previous.set(next, node);
      queue.push(next);
    }
  }
  return [];
}

/** Preserve known ownership gaps omitted by older v1 bridges. The extractors still assign ownership. */
function missingBoundaryReasons(options: EvaluateOptions, reasons: CoverageReason[]): CoverageReason[] {
  const rules = options.declaration.contract.rules?.filter(
    (rule) => rule.kind === "component-boundary" && rule.enabled !== false && rule.component,
  );
  if (!rules?.length) return [];
  const nodes = new Map(options.graph.nodes.map((node) => [node.id, node]));
  const keyOf = (code: string, rule: unknown, from: unknown, to: unknown) => JSON.stringify([code, rule, from, to]);
  const seen = new Set(reasons.map(({ code, rule, from, to }) => keyOf(code, rule, from, to)));
  const gaps: CoverageReason[] = [];
  for (const { id: rule, component } of rules) {
    for (const { from, to } of options.graph.edges) {
      const source = nodes.get(from);
      const target = nodes.get(to);
      if (!source || !target || !component) continue;
      const unowned = source.component === component && !target.component;
      const ambiguous = !source.component && source.ownerCandidates?.includes(component);
      if (!unowned && !ambiguous) continue;
      const code = unowned ? "boundary-target-unowned" : "boundary-source-ambiguous";
      const key = keyOf(code, rule, from, to);
      if (seen.has(key)) continue;
      seen.add(key);
      const candidates = unowned ? target.ownerCandidates : source.ownerCandidates;
      const message = t(unowned ? "architecture_boundary_target_unowned" : "architecture_boundary_source_ambiguous", { rule, from, to });
      gaps.push({ code, rule, from, to, message, ...(candidates?.length ? { candidates } : {}) });
    }
  }
  return gaps;
}

/** Evaluates the graph against the declared contract through the sidecar bridge. Never throws for sidecar problems. */
export async function evaluateArchitecture(options: EvaluateOptions): Promise<ArchitectureEvaluation> {
  const env = options.env ?? process.env;
  // The sidecar's Python of the tools image: in the step's container on the host, natively inside the image.
  const runtime = sidecarRuntime(env);
  const interpreter = runtime.interpreter;
  if (!interpreter) return incomplete(options, "Python não encontrado");
  const sidecarDir = runtime.pythonPath;
  const request = {
    schemaVersion: 1,
    operation: "architecture",
    required: options.required,
    graph: options.graph,
    architecture: { ...options.declaration.contract, file: options.declaration.file },
  };
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(sidecarDir ? { PYTHONPATH: env.PYTHONPATH ? `${sidecarDir}${path.delimiter}${env.PYTHONPATH}` : sidecarDir } : {}),
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
  };
  const result = await runSpec(
    {
      executable: interpreter,
      args: ["-m", "quality_sidecar", "bridge"],
      cwd: options.cwd,
      // The pinned bridge validates its v1 request keys strictly. Locale travels outside that request.
      env: { QUALITY_GATE_LOCALE: getLocale() },
      stdin: JSON.stringify(request),
      timeoutMs: options.timeoutMs ?? 120_000,
      ...(options.signal ? { signal: options.signal } : {}),
    },
    { parentEnv: childEnv, envAllowlist: Object.keys(childEnv) },
  );
  if (result.spawnError) return incomplete(options, result.spawnError.message);
  if (result.timedOut) return incomplete(options, "a ponte não respondeu a tempo");
  let response: BridgeArchitectureResponse;
  try {
    response = JSON.parse(result.stdout.trim()) as BridgeArchitectureResponse;
  } catch {
    return incomplete(options, "a ponte não devolveu um documento JSON");
  }
  if (!response.ok) return incomplete(options, response.error ? `${response.error.code}: ${response.error.message}` : "a ponte recusou o pedido");
  if (response.coverage) {
    const gaps = missingBoundaryReasons(options, response.coverage.reasons);
    if (gaps.length > 0) {
      response.coverage = { ...response.coverage, status: "partial", reasons: [...response.coverage.reasons, ...gaps] };
    }
  }
  const { discovery } = options.graph.coverage;
  if (discovery?.complete === false && response.coverage && !response.coverage.reasons.some(({ code }) => code === "discovery-incomplete")) {
    const { limit, visited } = discovery;
    // Older images do not report discovery gaps. The input's known gap still counts against coverage.
    response.coverage = { ...response.coverage, discovery, status: "partial", reasons: [
      { code: "discovery-incomplete", limit, visited, message: t("architecture_discovery_incomplete", { limit, visited }) },
      ...response.coverage.reasons,
    ] };
  }
  if (response.findings?.some(({ rule }) => rule === "architecture.no-cycles")) {
    const labels = new Map(options.graph.nodes.map(({ id, path: file }) => [id, file || id]));
    const customMessages = new Set(options.declaration.contract.rules?.filter(({ message }) => message).map(({ id }) => id));
    const outgoing = new Map<string, string[]>();
    for (const { from, to } of options.graph.edges) {
      const neighbors = outgoing.get(from);
      if (neighbors) neighbors.push(to);
      else outgoing.set(from, [to]);
    }
    for (const neighbors of outgoing.values()) neighbors.sort();
    for (const finding of response.findings) {
      if (finding.rule !== "architecture.no-cycles" || customMessages.has(finding.ruleId)) continue;
      const members = finding.metadata?.nodes;
      if (!Array.isArray(members) || !members.every((id) => typeof id === "string")) continue;
      const paths = members.map((id) => labels.get(id) ?? id);
      // Old bridges label sorted component members as a path. Retain their finding and stable metadata.
      if (finding.message === `Dependency cycle detected: ${paths.join(" -> ")}.`) {
        const cycle = closedCycle(members, outgoing);
        const route = cycle.map((id) => labels.get(id) ?? id).join(" -> ");
        finding.message = cycle.length === 0 ? t("architecture_cycle_members", { members: paths.join(", ") })
          : cycle.length - 1 < members.length ? t("architecture_cycle_group", { route, count: members.length })
          : t("architecture_cycle", { route });
      }
    }
  }
  return decideArchitecture(response, options.required, options);
}

export function isBlocking(state: ArchitectureState): boolean {
  return state !== "passed";
}
