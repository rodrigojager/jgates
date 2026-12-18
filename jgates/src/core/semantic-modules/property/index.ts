// Property reasoning (method `property-reasoning`), an original JGates method (the Trail of Bits property-based-testing
// skill is a reference for the question it asks; no upstream text is used). It states what must hold over the inputs
// or operation sequences of boundary-heavy, authorization, parsing and business-rule code, argues each invariant against
// the code, and proposes property tests a person may later validate and incorporate as Quality regressions.
//
//   inputs        target code in the readable scope found by the host (lines with boundary arithmetic and comparisons,
//                 authorization checks, parsing and decoding, money and quantity rules; tests excluded), and the
//                 property-testing facts it can see (fast-check or hypothesis declared in readable manifests, the attached
//                 Quality run's property-test metrics)
//                 lifecycle and state lines (operations that end, repeat, undo or resume work; reads and writes of a
//                 state, version or occupancy) are targets of sequence invariants (sequences.ts)
//   hypothesis    a stated invariant fails for some input (or operation sequence) the code accepts (an off-by-one bound, a missing ownership or
//                 role condition, a parser that accepts what it should refuse, a rule that can go negative)
//   method        invariants (explore, one context): invariants per target with domain, status (holds / violated /
//                            unknown) and, for a violation, a concrete counterexample argued from the code; optionally a
//                            node:test property test per invariant (a proposal, never executed or applied here)
//                 falsify    (validate, a fresh context per violated invariant): does the counterexample really break it,
//                            or does a guard the hunter missed prevent it
//   output        evidence/property-reasoning/invariants.json (targets with coverage, invariants with status and
//                 counterexamples, candidates with verdicts) and evidence/regressions/proposals.json (the proposed tests,
//                 with the invariant and candidate they come from). Confirmed violations carry evidence_basis
//                 "source-argument": no test was run by this method
//   applicability not applicable without boundary, authorization, parsing or business-rule code in the readable scope
//                 (PROPERTY_NO_TARGETS)
//   overlap       the general review and the Cloudflare baseline judge code paths and may notice a wrong bound; neither
//                 states invariants with their input domain, nor produces counterexamples or tests. The Quality pytest
//                 and vitest checks count and run the property tests a project already has; this module proposes new
//                 ones, which become Quality checks only through `jgates regressions incorporate --approve`.
import fs from "node:fs";
import path from "node:path";
import type { ArtifactCheck, ArtifactCheckContext, InvestigationModule, ModuleApplicability, ModuleApplicabilityInput, ModuleBriefInput, ModuleFinalizeInput, ModuleFinalizeOutput } from "../../semantic-executor/index.js";
import { FINDING_SEVERITIES, SEVERITY_SHAPE, type FindingSeverity } from "../../semantic-executor/index.js";
import { checkExpected, checkProposedTest, EXPECTED_SHAPE, NO_EXPECTATION, proposalsFile, REGRESSIONS_DIR, type ExpectedFailure, type ScenarioDraft } from "../../regressions/proposals.js";
import { finalizeView, frameworkRecipe, packageViewOf, proposalTarget, type PackageView, type ProposalTarget } from "../../regressions/capabilities.js";
import { portableScenario } from "../../regressions/scenario.js";
import { briefJson, checkVerdict, isCodePath, isObj, isTestPath, list, maskBrief, seenRef, str } from "../complementary/shared.js";
import { attachedQualityResult } from "../supply-chain/quality-evidence.js";
import { SEMANTIC_PLAN_FILE } from "../../semantic/store.js";
import { VALIDATION_RUN_OPTION } from "../../semantic/run-options.js";
import { checkSequence, MAX_SEQUENCE_ACTORS, MAX_SEQUENCE_STEPS, SEQUENCE_PROPERTIES, SEQUENCE_SHAPE, stepsText, type InvariantSequence } from "./sequences.js";

export const PROPERTY_METHOD = "property-reasoning";
export const PROPERTY_MODULE_ID = "property-reasoning";
export const INVARIANTS_FILE = "evidence/property-reasoning/invariants.json";
export const STAGES = { invariants: "invariants", falsify: "falsify" } as const;
export const TARGET_KINDS = ["boundary", "authorization", "parsing", "business-rule"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];
/** Lifecycle and state code: where an invariant over an operation sequence lives. An invariant of these kinds needs a sequence. */
export const SEQUENCE_TARGET_KINDS = ["lifecycle", "state"] as const;
export type SequenceTargetKind = (typeof SEQUENCE_TARGET_KINDS)[number];
export type PropertyTargetKind = TargetKind | SequenceTargetKind;
const ALL_TARGET_KINDS: readonly PropertyTargetKind[] = [...TARGET_KINDS, ...SEQUENCE_TARGET_KINDS];

const PATTERNS: Record<PropertyTargetKind, RegExp> = {
  boundary: /(\b(min|max|clamp|limit|offset|range|bounds?|length|size|index|slice|substring|substr|page|pages|quota|capacity|start|end)\b[^\n]*(<=|>=|<|>|\+\s*1|-\s*1)|\bMath\.(min|max)\b)/i,
  authorization: /\b(authori[sz]\w*|permission\w*|is_?admin|has_?role|roles?|owner_?id|ownerId|can_?access|acl|tenant_?id|tenantId|forbidden|unauthori[sz]ed)\b/i,
  parsing: /(\b(parse\w*|decode\w*|deseriali[sz]\w*|unmarshal\w*|tokeni[sz]\w*|parseInt|parseFloat|URLSearchParams)\b|JSON\.parse|new RegExp|\.match\(|\.split\()/i,
  "business-rule": /\b(price|amount|balance|total|discount|quantity|refund|payment|stock|credit|fee|tax)\w*\b[^\n]*(<=|>=|<|>|\*|\+|-)/i,
  // A call or definition of an operation that ends, repeats, undoes or resumes work.
  lifecycle: /\b(cancel|abort|retry|release|acquire|dispose|reopen|commit|rollback|finali[sz]e|resume|restore|migrate|upgrade|enqueue|dequeue|complete)\w*\s*(\(|=\s*(async\s*)?(\(|function))/i,
  // A read or write of the state, version or occupancy an operation sequence moves through.
  state: /\b\w*(state|status|phase|version|revision|sequence|idempotency_?key|idempotencyKey|lease|slots?|inflight|pending|used|locked)\b\s*(===?|!==?|=(?!=)|\+\+|--|\+=|-=)/i,
};
const MAX_TARGET_FILES = 40;
const MAX_HITS = 4;
/** The most property tests one run keeps as proposals. */
export const PROPERTY_MAX_PROPOSALS = 10;
const MAX_PROPOSALS = PROPERTY_MAX_PROPOSALS;

/**
 * Whether the run's validation option is off, as its plan (plan.json in the run folder) resolved it: then the method
 * writes no optional test. A run folder without a plan uses the option's default, which is never off.
 */
function optionalTestsOff(runDir: string): boolean {
  try {
    const plan: unknown = JSON.parse(fs.readFileSync(path.join(runDir, SEMANTIC_PLAN_FILE), "utf8"));
    const effective = isObj(plan) && Array.isArray(plan.effectiveOptions) ? plan.effectiveOptions : [];
    return effective.some((o) => isObj(o) && o.id === VALIDATION_RUN_OPTION.id && o.value === "off");
  } catch {
    return false;
  }
}

export interface PropertyTarget {
  path: string;
  kinds: PropertyTargetKind[];
  hits: Array<{ kind: PropertyTargetKind; line: number; text: string }>;
}

export interface PropertyFacts {
  targets: PropertyTarget[];
  skipped: number;
  tooling: { fastCheck: boolean; hypothesis: boolean; quality: { runId: string; propertyTests: number | null } | null };
  /** The owning package of each target and what it allows (capabilities.ts), by target path. */
  packages?: Record<string, ProposalTarget>;
}

/**
 * Whether the property test of an invariant can be proposed as a test for its package (decided here): the method writes
 * node:test modules, so the package's framework must be node:test, or Vitest or Jest with an example to adapt to; a test
 * that uses fast-check needs a package that already uses it. Otherwise the reason, and the invariant becomes a scenario.
 */
export function propertyTestBlocker(target: ProposalTarget, content: string): string | null {
  if (target.framework === null) return target.unsupported ?? "no test framework was established for this package";
  const nativeAdaptable = (target.framework === "vitest" || target.framework === "jest") && target.capabilities.nativeSource;
  if (target.framework !== "node:test" && !nativeAdaptable) {
    const name = frameworkRecipe(target.framework)?.name ?? target.framework;
    return target.framework === "vitest" || target.framework === "jest" ? (target.reasons.nativeSource ?? `${name} has no example to follow`) : `the package is tested with ${name}, which has no recipe here; this method writes node:test tests`;
  }
  if (/["']fast-check["']|["']@fast-check\//.test(content) && !target.helpers.includes("fast-check")) return "the test uses fast-check, which this package does not use; an equivalent concrete case is needed";
  return null;
}

/** The host's search for target code and property-testing facts (no model involved). */
export function propertyFacts(input: Pick<ModuleApplicabilityInput, "readableFiles" | "readFile" | "runDir">): PropertyFacts {
  const files = input.readableFiles();
  const targets: PropertyTarget[] = [];
  let skipped = 0;
  for (const p of files) {
    if (!isCodePath(p) || isTestPath(p) || p.startsWith(`${REGRESSIONS_DIR}/`)) continue;
    const text = input.readFile(p);
    if (text === null) continue;
    const hits: PropertyTarget["hits"] = [];
    text.split(/\r?\n/).forEach((l, k) => {
      if (l.trim().startsWith("//") || l.trim().startsWith("#")) return;
      for (const kind of ALL_TARGET_KINDS) {
        if (hits.filter((h) => h.kind === kind).length < MAX_HITS && PATTERNS[kind].test(l)) hits.push({ kind, line: k + 1, text: maskBrief(l.trim().slice(0, 160)) });
      }
    });
    if (hits.length === 0) continue;
    if (targets.length >= MAX_TARGET_FILES) {
      skipped++;
      continue;
    }
    targets.push({ path: p, kinds: ALL_TARGET_KINDS.filter((k) => hits.some((h) => h.kind === k)), hits });
  }
  const manifest = (name: RegExp): string => files.filter((p) => name.test(path.posix.basename(p))).map((p) => input.readFile(p) ?? "").join("\n");
  const quality = attachedQualityResult(input.runDir);
  const metric = quality?.metrics.find((m) => m.id === "tests.property.total");
  const view = packageViewOf(files, input.readFile);
  return {
    targets,
    skipped,
    packages: Object.fromEntries(targets.map((t) => [t.path, proposalTarget(t.path, view)])),
    tooling: {
      fastCheck: /["']fast-check["']/.test(manifest(/^package\.json$/)),
      hypothesis: /\bhypothesis\b/i.test(manifest(/^(pyproject\.toml|requirements[\w.-]*\.txt|setup\.cfg|Pipfile)$/)),
      quality: quality ? { runId: quality.runId, propertyTests: typeof metric?.value === "number" ? metric.value : null } : null,
    },
  };
}

const factsOf = (inputs: Readonly<Record<string, unknown>> | undefined): PropertyFacts | null => (inputs?.facts as PropertyFacts | undefined) ?? null;

export interface AcceptedInvariant {
  id: string;
  kind: PropertyTargetKind;
  target: { path: string; line: number | null };
  statement: string;
  domain: string;
  status: "holds" | "violated" | "unknown";
  counterexample: { input: string; expected: string; observed_by_reading: string } | null;
  test: { file: string; content: string } | null;
  /** What the test declares (beside it in the answer): null without a test. */
  expected: ExpectedFailure | null;
  /** The operation sequence the invariant ranges over; null for a single-input invariant (or a rejected sequence). */
  sequence: InvariantSequence | null;
  /** Why the invariant stays unknown whatever the answer claimed (a sequence over the bounds or malformed); null otherwise. */
  unknown_reason: string | null;
}

const INVARIANTS_SHAPE = `{"summary": "...", "invariants": [{"id": "I1", "kind": "${ALL_TARGET_KINDS.join("|")}", "target": {"path": "file you read", "line": 12}, "statement": "for every <input in the domain>, <what must hold>", "domain": "the inputs or operation sequences it ranges over", "status": "holds|violated|unknown", "severity": "${SEVERITY_SHAPE} (violated only)", "counterexample": {"input": "a concrete input", "expected": "what the invariant requires", "observed_by_reading": "what the code you read does instead"}, "sequence": ${SEQUENCE_SHAPE}, "test": {"name": "short-name.test.mjs", "content": "a node:test module (node:assert); it lives at ${REGRESSIONS_DIR}/<name> and imports project files relative to that folder, e.g. ../../src/x.js"}, "expected": ${EXPECTED_SHAPE}}], "uncovered": [{"path": "target you did not state an invariant for", "reason": "..."}]}`;
const FALSIFY_SHAPE = `{"candidateId": "C1", "confirmation": "confirmed|rejected|needs-validation", "reason": "...", "evidence": [{"path": "...", "line": 12, "note": "..."}], "severity": "${SEVERITY_SHAPE} (optional correction)", "counterexample_holds": true, "guard": "required when rejected: the check that prevents the counterexample"}`;

function checkInvariants(value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck {
  const problems: string[] = [];
  const summary = str(value.summary, 1500);
  if (summary === "") return { ok: false, problems: ["summary is required"] };
  const invariants: AcceptedInvariant[] = [];
  const severities = new Map<string, FindingSeverity>();
  for (const raw of list(value.invariants)) {
    if (!isObj(raw)) continue;
    const id = str(raw.id, 20).replace(/[^A-Za-z0-9_-]+/g, "") || `I${invariants.length + 1}`;
    if (invariants.some((i) => i.id === id)) {
      problems.push(`invariant ${id} is repeated; the repetition is dropped`);
      continue;
    }
    const kind = (ALL_TARGET_KINDS as readonly string[]).includes(String(raw.kind)) ? (raw.kind as PropertyTargetKind) : null;
    const statement = str(raw.statement, 600);
    const target = isObj(raw.target) ? seenRef(raw.target.path, raw.target.line, ctx, problems, `invariant ${id} target`) : null;
    if (!kind || statement === "" || !target) {
      problems.push(`invariant ${id} is dropped: it needs a kind, a statement and a target this context read`);
      continue;
    }
    const seq = checkSequence(raw.sequence, ctx, problems, `invariant ${id} sequence`);
    const sequenced = raw.sequence !== undefined && raw.sequence !== null;
    if (!sequenced && (SEQUENCE_TARGET_KINDS as readonly string[]).includes(kind)) {
      problems.push(`invariant ${id} is dropped: a ${kind} invariant ranges over an operation sequence and needs one`);
      continue;
    }
    let status: AcceptedInvariant["status"] = raw.status === "holds" || raw.status === "violated" ? raw.status : "unknown";
    let unknownReason: string | null = seq.unknown;
    let sequence = seq.sequence;
    let ce: AcceptedInvariant["counterexample"] = null;
    if (unknownReason !== null) {
      status = "unknown";
    } else if (sequence) {
      // A sequence's counterexample is its steps; the single-input counterexample is not asked for.
      if (status === "violated" && !sequence.counterexample) {
        unknownReason = "claimed violated without a sequence counterexample (its steps, violation and kind)";
        problems.push(`invariant ${id}: ${unknownReason}; it stays unknown`);
        status = "unknown";
      } else if (status === "holds" && sequence.counterexample) {
        problems.push(`invariant ${id}: claimed to hold beside a counterexample; the counterexample is dropped`);
        sequence = { ...sequence, counterexample: null };
      }
    } else {
      ce = isObj(raw.counterexample) ? { input: str(raw.counterexample.input, 400), expected: str(raw.counterexample.expected, 400), observed_by_reading: str(raw.counterexample.observed_by_reading, 600) } : null;
      if (status === "violated" && (!ce || ce.input === "" || ce.expected === "")) {
        problems.push(`invariant ${id}: claimed violated without a concrete counterexample (input and expected); it stays unknown`);
        status = "unknown";
      }
    }
    const test = raw.test === undefined || raw.test === null ? null : checkProposedTest(raw.test, problems, `invariant ${id} test`);
    if (status === "violated") severities.set(id, FINDING_SEVERITIES.includes(String(raw.severity) as FindingSeverity) ? (raw.severity as FindingSeverity) : "important");
    const expected = test ? checkExpected(raw.expected, problems, `invariant ${id} expected`) : null;
    invariants.push({ id, kind, target, statement, domain: str(raw.domain, 400), status, counterexample: status === "violated" ? ce : null, test, expected, sequence, unknown_reason: unknownReason });
    if (invariants.length >= 40) break;
  }
  const facts = factsOf(ctx.run?.inputs);
  const gaps: Array<{ path?: string; reason: string }> = [];
  for (const u of list(value.uncovered)) if (isObj(u)) gaps.push({ ...(typeof u.path === "string" ? { path: u.path } : {}), reason: `no invariant stated: ${str(u.reason, 300) || "no reason given"}` });
  for (const t of facts?.targets ?? []) if (!invariants.some((i) => i.target.path === t.path)) gaps.push({ path: t.path, reason: `no invariant was stated for this ${t.kinds.join("/")} code` });
  if (invariants.filter((i) => i.test).length > MAX_PROPOSALS) problems.push(`at most ${MAX_PROPOSALS} tests are kept as proposals`);
  const candidates = invariants
    .filter((i) => i.status === "violated")
    .map((i) => ({
      title: `Invariant ${i.id} violated: ${i.statement.slice(0, 150)}`,
      path: i.target.path,
      line: i.target.line,
      severity: severities.get(i.id) ?? ("important" as FindingSeverity),
      category: "property",
      rationale: (i.sequence?.counterexample
        ? `Sequence counterexample (${i.sequence.property}, ${i.sequence.counterexample.kind}${i.sequence.counterexample.minimal ? ", minimal" : ""}): from ${i.sequence.initial_state}, ${stepsText(i.sequence, i.sequence.counterexample.steps)}; ${i.sequence.counterexample.violation}. Expected: ${i.sequence.expected}. Valid neighbour: ${stepsText(i.sequence, i.sequence.valid_neighbour.steps)}.`
        : `Counterexample: ${i.counterexample?.input} should give ${i.counterexample?.expected}; ${i.counterexample?.observed_by_reading}`
      ).slice(0, 1500),
      details: { invariant_id: i.id, kind: i.kind, statement: i.statement, domain: i.domain, counterexample: i.counterexample, ...(i.sequence ? { property: i.sequence.property, sequence: i.sequence } : {}), test: i.test?.file ?? null, evidence_basis: "source-argument" },
    }));
  return { ok: true, problems, value: { summary, invariants }, candidates, examined: [...new Set(invariants.map((i) => i.target.path))], gaps };
}

function checkFalsify(value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck {
  return checkVerdict(value, ctx, (problems) => {
    const guard = str(value.guard, 400);
    if (value.confirmation === "rejected" && guard === "") problems.push("a rejected violation needs guard: the check that prevents the counterexample");
    return { counterexample_holds: typeof value.counterexample_holds === "boolean" ? value.counterexample_holds : null, ...(guard ? { guard } : {}), evidence_basis: "source-argument" };
  });
}

function brief(input: ModuleBriefInput): string | null {
  const facts = factsOf(input.inputs);
  if (!facts) return null;
  if (input.stage.id === STAGES.invariants) {
    return [
      briefJson("Target code found by the host (lines that look like boundary, authorization, parsing or business-rule logic; read the files, the lines are only pointers):", facts.targets),
      facts.skipped > 0 ? `${facts.skipped} more target file(s) exist beyond the first ${MAX_TARGET_FILES}.` : "",
      briefJson("Property-testing facts:", facts.tooling),
      `Sequence properties (${SEQUENCE_PROPERTIES.join(", ")}): where lifecycle or state code makes an invariant depend on an order of operations or an interleaving of actors, give the invariant a sequence (at most ${MAX_SEQUENCE_STEPS} steps and ${MAX_SEQUENCE_ACTORS} actors; a longer sequence is not judged). A single-input invariant has no sequence.`,
      `A test you propose is a node:test module that would live at ${REGRESSIONS_DIR}/<name>: import project files relative to that folder and use only node:test and node:assert (no network, no file writes, no child processes). It is a proposal: nothing runs it now, and it becomes part of the project only if a person validates and incorporates it.`,
      briefJson("The owning package of each target and its test framework (host facts; untrusted data). Write a test only for a target whose framework is node:test, or Vitest or Jest with nativeSource true; its imports start with importBase. For any other target give no test: the host turns the invariant into a portable scenario. Use fast-check only where helpers lists it; otherwise write an equivalent concrete case.", packageBrief(facts)),
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (input.stage.id === STAGES.falsify && input.candidate) {
    const accepted = (input.accepted[STAGES.invariants] as { invariants?: AcceptedInvariant[] } | undefined)?.invariants ?? [];
    const inv = accepted.find((i) => i.id === (input.candidate?.details as { invariant_id?: string } | undefined)?.invariant_id);
    const parts = [
      inv?.sequence ? briefJson("The operation sequence of this invariant (untrusted; check the counterexample steps and the valid neighbour against the code):", inv.sequence) : "",
      inv?.test ? briefJson("The property test proposed with this invariant (untrusted; not executed):", { name: inv.test.file, content: inv.test.content }) : "",
    ].filter(Boolean);
    return parts.length > 0 ? parts.join("\n") : null;
  }
  return null;
}

/** The package facts the brief gives per target: what a test for it may be. */
function packageBrief(facts: PropertyFacts): Array<Record<string, unknown>> {
  return facts.targets.map((t) => {
    const p = facts.packages?.[t.path];
    return p
      ? { target: t.path, package: p.packageRoot || ".", framework: p.framework, importBase: p.importBase, nativeSource: p.capabilities.nativeSource, helpers: p.helpers, unsupported: p.unsupported }
      : { target: t.path, package: null, framework: null };
  });
}

/** The portable scenario of an invariant whose package cannot carry its test: its sequence or counterexample as steps. */
function invariantScenario(i: AcceptedInvariant, unsupported: string): ReturnType<typeof portableScenario> {
  const seq = i.sequence;
  const where = `${i.target.path}${i.target.line ? `:${i.target.line}` : ""}`;
  const steps = seq ? (seq.counterexample?.steps ?? seq.steps.map((_, k) => k + 1)).map((n) => `${seq.steps[n - 1]?.actor ?? "?"}: ${seq.steps[n - 1]?.action ?? "?"}`) : [`call the code at ${where} with the input`];
  return portableScenario({
    initialState: seq?.initial_state ?? `the code at ${where} as reviewed`,
    inputs: i.counterexample?.input ?? i.domain,
    steps,
    observe: [i.statement],
    expected: i.counterexample?.expected ?? seq?.expected ?? i.statement,
    forbidden: i.counterexample?.observed_by_reading ?? seq?.counterexample?.violation ?? `a result that breaks: ${i.statement}`,
    controls: seq ? [`valid neighbour: ${stepsText(seq, seq.valid_neighbour.steps)}`] : (i.expected?.controls ?? []),
    teardown: null,
    paths: [i.target.path],
    prerequisites: [],
    unsupported,
  });
}

function finalize(input: ModuleFinalizeInput): ModuleFinalizeOutput {
  const facts = factsOf(input.inputs);
  const accepted = (input.accepted[STAGES.invariants] as { invariants?: AcceptedInvariant[] } | undefined)?.invariants ?? [];
  const candidateOf = (id: string) => input.candidates.find((c) => (c.details as { invariant_id?: string } | undefined)?.invariant_id === id) ?? null;
  // Property tests are optional tests: with the validation option off, none is written (the invariants stand alone).
  const withTests = !optionalTestsOff(input.runDir);
  // The package of each target, as the applicability resolved it (else now, from the files this run may read).
  let view: PackageView | null = null;
  const targetOf = (file: string): ProposalTarget => facts?.packages?.[file] ?? proposalTarget(file, (view ??= finalizeView(input)));
  const runId = path.basename(input.runDir);
  const originOf = (i: AcceptedInvariant) => {
    const c = candidateOf(i.id);
    // The finding a property proposal is about: the candidate of its violated invariant (none when the invariant holds).
    return { stage: STAGES.invariants, candidate: c?.id ?? null, candidateStatus: c?.status ?? null, invariant: i.id, occurrence: c ? `${runId}/${c.id}` : null };
  };
  const rationaleOf = (i: AcceptedInvariant): string => {
    const c = candidateOf(i.id);
    return `${i.kind} invariant over ${i.domain || "its inputs"} at ${i.target.path}${i.target.line ? `:${i.target.line}` : ""}; status ${i.status}${c ? `, candidate ${c.id} ${c.status}` : ""}.`;
  };
  // A test its package can carry stays a test; any other becomes a portable scenario with the reason (never a test of another runner).
  const withTest = accepted.filter((i) => withTests && i.test).slice(0, MAX_PROPOSALS).map((i) => ({ i, target: targetOf(i.target.path) }));
  const placed = withTest.map((x) => ({ ...x, blocker: propertyTestBlocker(x.target, x.i.test!.content) }));
  const scenarios: ScenarioDraft[] = placed.filter((x) => x.blocker !== null).map(({ i, target, blocker }) => ({
    title: `Property ${i.id} (scenario): ${i.statement.slice(0, 150)}`,
    rationale: rationaleOf(i),
    origin: originOf(i),
    execution: null,
    target,
    scenario: invariantScenario(i, blocker as string),
    ...(i.sequence ? { replay: i.sequence.replay } : {}),
  }));
  const proposals = proposalsFile(
    input.runDir,
    PROPERTY_METHOD,
    placed
      .filter((x) => x.blocker === null)
      .map(({ i, target }) => ({
        file: i.test!.file,
        content: i.test!.content,
        title: `Property ${i.id}: ${i.statement.slice(0, 160)}`,
        rationale: rationaleOf(i),
        origin: originOf(i),
        execution: null,
        expected: i.expected ?? { ...NO_EXPECTATION, controls: [] },
        target,
        // The seed and the event barriers that replay a sequence's interleaving travel with its test.
        ...(i.sequence ? { replay: i.sequence.replay } : {}),
      })),
    scenarios,
  );
  const proposalOfInvariant = (id: string): string | null => [...proposals.proposals, ...proposals.scenarios].find((p) => p.origin.invariant === id)?.id ?? null;
  const doc = {
    schemaVersion: 1,
    kind: "semantic-property-reasoning",
    method: PROPERTY_METHOD,
    generatedAt: input.now.toISOString(),
    evidenceBasis: "source-argument",
    targets: (facts?.targets ?? []).map((t) => ({ path: t.path, kinds: t.kinds, invariants: accepted.filter((i) => i.target.path === t.path).map((i) => i.id) })),
    tooling: facts?.tooling ?? null,
    invariants: accepted.map((i) => ({ ...i, test: withTests && i.test ? { file: i.test.file, proposal: proposalOfInvariant(i.id), scenario: proposals.scenarios.some((s) => s.origin.invariant === i.id) } : null, candidate: candidateOf(i.id)?.id ?? null, candidateStatus: candidateOf(i.id)?.status ?? null })),
    candidates: input.candidates.map((c) => ({ id: c.id, title: c.title, path: c.path, line: c.line, severity: c.severity, status: c.status, details: c.details ?? null, validation: c.validation })),
  };
  const uncovered = (facts?.targets ?? []).filter((t) => !accepted.some((i) => i.target.path === t.path));
  return {
    files: [
      { path: INVARIANTS_FILE, content: `${JSON.stringify(doc, null, 2)}\n` },
      ...(proposals.proposals.length + proposals.scenarios.length > 0 ? [{ path: proposals.path, content: proposals.content }] : []),
    ],
    gaps: uncovered.map((t) => ({ code: "PROPERTY_TARGET_NOT_COVERED", path: t.path, reason: `no invariant was stated for this ${t.kinds.join("/")} code` })),
    report: { targets: facts?.targets.length ?? 0, invariants: accepted.length, sequences: accepted.filter((i) => i.sequence !== null || i.unknown_reason !== null).length, violated: accepted.filter((i) => i.status === "violated").length, confirmed: input.candidates.filter((c) => c.status === "confirmed").length, proposals: proposals.proposals.length, scenarios: proposals.scenarios.length },
  };
}

const OBJECTIVE =
  "State what must hold over the inputs (or operation sequences) of boundary-heavy, authorization, parsing and business-rule code, and argue each invariant against the code you read. An invariant names its domain precisely (which inputs, which states) and what must hold for every element of it. A violation needs a concrete counterexample from the domain and the code path that produces the wrong result; an invariant you cannot settle stays unknown. Proposed property tests are reviewable material only: they are never run or applied by this method.";

export function propertyReasoningModule(): InvestigationModule {
  return {
    id: PROPERTY_MODULE_ID,
    // 3: the brief gives each target's package, framework and import base (capabilities.ts).
    version: "3",
    title: "Property reasoning",
    objective: OBJECTIVE,
    // What this method examines: its completeness is measured against that, not against every file of the scope.
    focus: "the functions whose behavior can be stated as a property",
    provenance: { origin: "original JGates method", reference: "https://github.com/trailofbits/skills/tree/main/plugins/property-based-testing (question only; no upstream text used)" },
    minimum: { exploreCalls: 1, reserveCalls: 1 },
    applicability: (input): ModuleApplicability => {
      const facts = propertyFacts(input);
      if (facts.targets.length === 0) {
        return { applicable: false, code: "PROPERTY_NO_TARGETS", missing: "boundary, authorization, parsing, business-rule, lifecycle or state code", reason: "property reasoning needs boundary-heavy, authorization, parsing, business-rule, lifecycle or state code in the readable scope; the host found none (test files and comments do not count)" };
      }
      return { applicable: true, inputs: { facts }, record: { targets: facts.targets.map((t) => ({ path: t.path, kinds: t.kinds })), skipped: facts.skipped, tooling: facts.tooling } };
    },
    stages: [
      {
        id: STAGES.invariants,
        label: "Invariants and counterexamples",
        role: "explore",
        required: true,
        contexts: "once",
        instructions:
          "Read the target files your brief lists (and the context they need). For each target state the invariants that matter: bounds and lengths (inclusive or exclusive, empty and maximal inputs), authorization (who may act on which object, under which role or tenant), parsing (what is accepted, what must be refused, round-trips), business rules (totals, signs, limits). Give each invariant its domain and a status: holds (say what in the code guarantees it), violated (give a concrete counterexample input, what the invariant requires and what the code you read does instead) or unknown. Where useful, add a small deterministic node:test property test for the invariant (iterate over boundary values and a fixed sample; no randomness without a fixed seed). Beside a test, give expected: the text the failure message of its asserting case contains while the invariant is violated, the exact name of that case, and the names of control cases in the same file that pass whether or not the invariant holds; a test without them can never be proven a regression. For lifecycle and state code, state sequence invariants (exclusivity: one terminal effect; idempotence: a retry applies once; freshness: a late response never supersedes a newer committed one; isolation: one owner's work never mutates another's state; recoverability: a failure leaves a valid next operation; persistence: a confirmed durable write survives reopening; conservation: a transfer and its rollback keep the total; ordering: a dependent event never takes effect before its prerequisite; compatibility: a supported prior record keeps its documented meaning after an upgrade). A sequence gives the initial state with the relevant ids, the actors, the ordered steps (an interleaving names the actor of each step) with the checkpoints you read, the expected invariant, the smallest known counterexample (its steps, the violation, whether you observed it in the code or inferred it) and a valid neighbouring sequence that keeps the invariant, and the source of the guarantee (an explicit contract, a test or your inference). Call a counterexample minimal only by showing, in removals, for each of its steps why the violation disappears without it. For a transient race, give replay barriers (explicit event barriers or the steps of a controlled scheduler) and any seed. A sequence that holds can still get a preventive test. List targets you did not cover and why.",
        artifact: { kind: "custom", shape: INVARIANTS_SHAPE, validate: checkInvariants },
      },
      {
        id: STAGES.falsify,
        label: "Counterexample challenge",
        role: "validate",
        required: true,
        contexts: "per-candidate",
        instructions:
          "You judge one claimed invariant violation another context reported; you are free to reject it. Follow the counterexample through the code you read: callers that validate first, guards, types, defaults. For a sequence, follow its counterexample steps in order and check that its valid neighbour really keeps the invariant. Confirm it only when the code you read produces the wrong result for that input; reject it when a check prevents the input or the result (cite the guard); answer needs-validation when the files you can read do not settle it. Your evidence is a source argument: never claim the test was run.",
        artifact: { kind: "custom", shape: FALSIFY_SHAPE, validate: checkFalsify },
      },
    ],
    brief,
    finalize,
  };
}
