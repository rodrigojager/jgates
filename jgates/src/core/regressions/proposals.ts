// Regression proposals: tests a Semantic method proposes (a property test of an invariant, the reproducer of a patch or
// of a needs-validation finding; node:test files, and pytest files for a reproducer of a Python finding)
// as reviewable material of its run, in evidence/regressions/proposals.json. A proposal is never part of the project:
// nothing here writes outside the run folder, no Quality plan reads it, and it becomes a Quality regression only through
// the explicit incorporation command (incorporate.ts) after a fresh validation. Its content is model output: untrusted
// until a person approves it, and executed only in a container of the tools image (runner.ts), never on the host.
//
// A proposal is a test (runner, file, content and its digest) or a scenario (a behaviour to check, with no runner and no
// file: scenario.ts). Each records the package it is about and what that package allows (capabilities.ts): its root,
// import base, framework, recipe and the four capabilities. It is immutable once its review ends: the investigation record lists the SHA-256 of every evidence file the
// module wrote, so a proposals file that no longer matches is reported as changed as a whole.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { OccurrenceRef } from "../semantic-evidence/types.js";
import { workspaceLineage } from "../home/index.js";
import { semanticRunsDir } from "../semantic/store.js";
import type { NativeExample, ProposalTarget } from "./capabilities.js";
import { scenarioOf, type PortableScenario } from "./scenario.js";

export const PROPOSALS_FILE = "evidence/regressions/proposals.json";
/** Where a proposed test lives (workspace-relative folder): in a fixture, and in the project once incorporated. */
export const REGRESSIONS_DIR = ".jgates/regressions";
export const PROPOSAL_RUNNER = "node-test";
/** The runners a proposal may name: node:test (the default) and pytest (a reproducer of a Python finding). */
export const PROPOSAL_RUNNERS = ["node-test", "pytest"] as const;
export type ProposalRunner = (typeof PROPOSAL_RUNNERS)[number];
/** A proposed test file name: lowercase, ending in .test.mjs (an ES module run by node:test). */
export const PROPOSAL_FILE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,80}\.test\.mjs$/;
/** A proposed pytest file name: test_<name>.py, lowercase. */
export const PYTEST_PROPOSAL_PATTERN = /^test_[a-z0-9_]{1,80}\.py$/;
/** The local id of a proposal within its run. */
export const PROPOSAL_ID_PATTERN = /^P[0-9]{1,3}$/;
const MAX_CONTENT = 20_000;
const INVESTIGATION_FILE = "evidence/investigation.json";
const RESULT_FILE = "result.json";

/** The runner of a proposed file name, or null when no proposal runner takes it. */
export function proposalRunnerOf(file: string): ProposalRunner | null {
  if (PROPOSAL_FILE_PATTERN.test(file)) return "node-test";
  if (PYTEST_PROPOSAL_PATTERN.test(file)) return "pytest";
  return null;
}

/** Where a proposal comes from: its run, method and stage, and what it is about. */
export interface ProposalOrigin {
  runId: string;
  method: string;
  stage: string;
  candidate: string | null;
  candidateStatus: string | null;
  invariant: string | null;
  /**
   * The finding the proposal is about, as "<runId>/<candidateId>": the candidate of a property's violated invariant, the
   * finding of the earlier review a reproduction reproduced; null when the method recorded none.
   */
  occurrence: OccurrenceRef | null;
}

interface ProposalCommon {
  /** P1, P2... within the run. */
  id: string;
  title: string;
  rationale: string;
  origin: ProposalOrigin;
  /** What the method itself observed by executing it (post-patch: before and after the patch); null: never executed by the method. */
  execution: Record<string, unknown> | null;
  status: "proposed";
  /** How to replay the operation sequence a test exercises (property reasoning): its seed and event barriers. */
  replay?: { seed: string | null; barriers: string[] };
  /**
   * The package the proposal is about and what it allows (capabilities.ts), as the review resolved it: its root, its
   * import base, the framework and recipe, and the four capabilities with the reason of each that is false.
   */
  target?: ProposalTarget;
}

/** A proposed test: a file a runner executes. */
export interface TestProposal extends ProposalCommon {
  kind: "test";
  runner: ProposalRunner;
  /** File name under .jgates/regressions/ (imports of project files are relative to that folder). */
  file: string;
  content: string;
  sha256: string;
  /** What the method that wrote the test declared it shows; the evidence labels (observations.ts) are measured against it. */
  expected: ExpectedFailure;
}

/**
 * What a test declares, beside its content: the text the failure message of its assertion contains while the defect
 * exists, the name of the case that asserts it, and the cases that must pass on both versions (controls). A test
 * without a failure text or without a control can never be proven a regression.
 */
export interface ExpectedFailure {
  failure: string | null;
  assertion: string | null;
  controls: string[];
  /** Named cases of the same file that exercise an interruption, a retry, a delayed completion or a competing caller (a patch check runs them after the repair). */
  stress?: Array<{ kind: "interruption" | "retry" | "delayed-completion" | "competing-caller"; name: string }>;
}

export const NO_EXPECTATION: ExpectedFailure = { failure: null, assertion: null, controls: [] };
const MAX_CONTROLS = 10;

/** The expectation a model gave beside a test, bounded; what is missing is null (or no control), with a note pushed. */
export function checkExpected(raw: unknown, problems: string[], where: string): ExpectedFailure {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    problems.push(`${where}: no expected (failure, assertion, controls) was given; the test can never be proven a regression`);
    return { ...NO_EXPECTATION, controls: [] };
  }
  const r = raw as Record<string, unknown>;
  const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, max) : null);
  const failure = text(r.failure, 400);
  const assertion = text(r.assertion, 300);
  const controls = [...new Set((Array.isArray(r.controls) ? r.controls : []).map((c) => text(c, 300)).filter((c): c is string => c !== null && c !== assertion))].slice(0, MAX_CONTROLS);
  if (failure === null || assertion === null || controls.length === 0) {
    problems.push(`${where}: expected needs failure, assertion and at least one control case; without them the test can never be proven a regression`);
  }
  return { failure, assertion, controls };
}

/** The `expected` field the three test-writing methods ask for beside a test (part of their answer shapes). */
export const EXPECTED_SHAPE = `{"failure": "text the failure message of the asserting case contains while the defect exists", "assertion": "the exact name of the test case that asserts it", "controls": ["exact names of cases in the same file that must pass with and without the defect"]}`;

/** A proposed scenario: a behaviour to check, with no runner and no file. */
export interface ScenarioProposal extends ProposalCommon {
  kind: "scenario";
  /** The behaviour, structured for the fixing agent (scenario.ts). */
  scenario?: PortableScenario;
}

/** What a method gives for a scenario proposal (the file assigns the id, the run and the method). */
export type ScenarioDraft = Omit<ScenarioProposal, "id" | "kind" | "status" | "origin" | "scenario"> & { scenario: PortableScenario; origin: Omit<ProposalOrigin, "runId" | "method"> };

export type RegressionProposal = TestProposal | ScenarioProposal;

/** The SHA-256 of a text or of bytes, in hex: the one hash helper of the regressions modules. */
export const sha256 = (data: string | Buffer): string => crypto.createHash("sha256").update(data).digest("hex");

/** A proposed test of an artifact (file name and content), or null with the problem pushed. */
export function checkProposedTest(raw: unknown, problems: string[], where: string): { file: string; content: string } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const file = String(r.name ?? r.file ?? "").trim();
  const content = typeof r.content === "string" ? r.content.replace(/\r\n/g, "\n") : "";
  if (!PROPOSAL_FILE_PATTERN.test(file)) {
    problems.push(`${where}: the test name ${JSON.stringify(file.slice(0, 80))} must be lowercase and end in .test.mjs; the test is dropped`);
    return null;
  }
  if (content.trim().length < 20 || content.length > MAX_CONTENT || !/node:test/.test(content)) {
    problems.push(`${where}: the test must be a node:test module of at most ${MAX_CONTENT} characters; it is dropped`);
    return null;
  }
  return { file, content };
}

/**
 * The proposals document of a run (written by the module's finalize under evidence/): the tests first, then the
 * portable scenarios (`scenarios`), numbered in that order.
 */
export function proposalsFile(runDir: string, method: string, proposals: Array<Omit<TestProposal, "id" | "sha256" | "kind" | "runner" | "status" | "origin"> & { origin: Omit<ProposalOrigin, "runId" | "method"> }>, scenarios: readonly ScenarioDraft[] = []): { path: string; content: string; proposals: TestProposal[]; scenarios: ScenarioProposal[] } {
  const runId = path.basename(runDir);
  const used = new Set<string>();
  const out: TestProposal[] = [];
  for (const p of proposals) {
    // Two proposals never share a file name: a repeated one gets a numeric suffix.
    const runner = proposalRunnerOf(p.file) ?? PROPOSAL_RUNNER;
    let file = p.file;
    for (let n = 2; used.has(file); n++) file = runner === "pytest" ? p.file.replace(/\.py$/, `_${n}.py`) : p.file.replace(/\.test\.mjs$/, `-${n}.test.mjs`);
    used.add(file);
    out.push({ ...p, id: `P${out.length + 1}`, kind: "test", runner, file, sha256: sha256(p.content), origin: { runId, method, ...p.origin }, status: "proposed" });
  }
  const portable: ScenarioProposal[] = scenarios.map((s, i) => ({ ...s, id: `P${out.length + i + 1}`, kind: "scenario", origin: { runId, method, ...s.origin }, execution: null, status: "proposed" }));
  const doc = { schemaVersion: 1, kind: "semantic-regression-proposals", runId, method, note: "Proposals only: none is part of the project until `jgates regressions incorporate <run>/<id> --approve`. A scenario has no test: it is never executed or counted as one.", proposals: [...out, ...portable] };
  return { path: PROPOSALS_FILE, content: `${JSON.stringify(doc, null, 2)}\n`, proposals: out, scenarios: portable };
}

/**
 * What reading a run's proposals file found: ok (the file the run wrote, possibly with no proposal), absent (the run
 * wrote none), unreadable (it exists but cannot be read), invalid (not a proposals document), changed (its SHA-256 is
 * not the one the investigation record lists for it, or the record lists none).
 */
export type ProposalsFileState = "ok" | "absent" | "unreadable" | "invalid" | "changed";

export interface RunProposals {
  state: ProposalsFileState;
  /** The proposals of an ok file; those of a changed file are kept only so a command can refuse them as changed. */
  proposals: RegressionProposal[];
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isStrOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";

/** The investigation record of a run folder: the one its result carries, else its evidence file. */
function investigationOfDir(runDir: string): Rec | null {
  try {
    const result: unknown = JSON.parse(fs.readFileSync(path.join(runDir, RESULT_FILE), "utf8"));
    const fromOutcome = isRec(result) && isRec(result.semanticRun) && isRec(result.semanticRun.outcome) ? result.semanticRun.outcome.investigation : undefined;
    if (isRec(fromOutcome)) return fromOutcome;
  } catch {
    // no result yet: the evidence file below
  }
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(runDir, ...INVESTIGATION_FILE.split("/")), "utf8"));
    return isRec(value) ? value : null;
  } catch {
    return null;
  }
}

/** The SHA-256 the investigation record lists for an evidence file the module wrote, or null. */
export function listedSha256(investigation: Rec | null, relative: string): string | null {
  const artifacts = investigation && isRec(investigation.artifacts) ? investigation.artifacts : null;
  const files = artifacts && Array.isArray(artifacts.module) ? artifacts.module : [];
  const entry = files.find((f): f is Rec => isRec(f) && f.path === relative);
  return entry && isStr(entry.sha256) ? entry.sha256 : null;
}

/** One proposal as the document holds it, or null when it is not one. */
function proposalOf(raw: unknown, runId: string): RegressionProposal | null {
  if (!isRec(raw) || !isStr(raw.id) || !PROPOSAL_ID_PATTERN.test(raw.id) || !isStr(raw.title) || !isStr(raw.rationale)) return null;
  const o = raw.origin;
  if (!isRec(o) || o.runId !== runId || !isStr(o.method) || !isStr(o.stage) || !isStrOrNull(o.candidate) || !isStrOrNull(o.candidateStatus) || !isStrOrNull(o.invariant)) return null;
  const occurrence = o.occurrence === undefined ? null : o.occurrence;
  if (!isStrOrNull(occurrence) || (occurrence !== null && !/^sem_[^/]+\/[^/]+$/.test(occurrence))) return null;
  const origin: ProposalOrigin = { runId, method: o.method, stage: o.stage, candidate: o.candidate, candidateStatus: o.candidateStatus, invariant: o.invariant, occurrence };
  const execution = isRec(raw.execution) ? raw.execution : null;
  const replay = isRec(raw.replay) && isStrOrNull(raw.replay.seed) && Array.isArray(raw.replay.barriers) && raw.replay.barriers.every(isStr) ? { replay: { seed: raw.replay.seed, barriers: raw.replay.barriers } } : {};
  const target = targetOf(raw.target);
  const common = { id: raw.id, title: raw.title, rationale: raw.rationale, origin, execution, status: "proposed" as const, ...replay, ...(target ? { target } : {}) };
  if (raw.kind === "scenario") {
    const scenario = raw.scenario === undefined ? null : scenarioOf(raw.scenario);
    if (raw.scenario !== undefined && scenario === null) return null;
    return { ...common, kind: "scenario", ...(scenario ? { scenario } : {}) };
  }
  if (raw.kind !== "test" || !isStr(raw.file) || !isStr(raw.content) || !isStr(raw.sha256)) return null;
  const runner = proposalRunnerOf(raw.file);
  if (runner === null || raw.runner !== runner) return null;
  const expected = expectedOf(raw.expected);
  if (!expected) return null;
  return { ...common, kind: "test", runner, file: raw.file, content: raw.content, sha256: raw.sha256, expected };
}

/** The expectation of a stored test proposal; one that declares none can never be proven, and a malformed one is not a proposal. */
function expectedOf(raw: unknown): ExpectedFailure | null {
  if (raw === undefined) return { ...NO_EXPECTATION, controls: [] };
  if (!isRec(raw) || !isStrOrNull(raw.failure) || !isStrOrNull(raw.assertion) || !Array.isArray(raw.controls) || !raw.controls.every(isStr)) return null;
  const STRESS = ["interruption", "retry", "delayed-completion", "competing-caller"];
  const stress = Array.isArray(raw.stress) ? raw.stress.filter((s): s is NonNullable<ExpectedFailure["stress"]>[number] => isRec(s) && isStr(s.name) && STRESS.includes(s.kind as string)).map((s) => ({ kind: s.kind, name: s.name })) : [];
  return { failure: raw.failure, assertion: raw.assertion, controls: raw.controls, ...(stress.length > 0 ? { stress } : {}) };
}

/** The recorded package target of a proposal, or null when it records none or not one this version writes. */
function targetOf(raw: unknown): ProposalTarget | null {
  if (!isRec(raw) || !isStr(raw.packageRoot) || !isStrOrNull(raw.manifest) || !isStrOrNull(raw.framework) || !isStrOrNull(raw.location) || !isStrOrNull(raw.importBase) || !isStrOrNull(raw.command) || !isStrOrNull(raw.unsupported)) return null;
  const caps = raw.capabilities;
  if (!isRec(caps) || !["scenario", "nativeSource", "isolatedValidation", "qualityExecution"].every((k) => typeof caps[k] === "boolean")) return null;
  if (raw.recipe !== null && raw.recipe !== "node:test" && raw.recipe !== "pytest") return null;
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isStr) : []);
  const reasons = isRec(raw.reasons) ? Object.fromEntries(Object.entries(raw.reasons).filter(([k, v]) => k in caps && isStr(v))) : {};
  const ex = raw.example;
  const imports: NativeExample["imports"] | null = isRec(ex) && (ex.imports === "vitest" || ex.imports === "@jest/globals" || ex.imports === "globals") ? ex.imports : null;
  const example = isRec(ex) && isStr(ex.path) && isStr(ex.suffix) && imports !== null && typeof ex.esm === "boolean" ? { path: ex.path, suffix: ex.suffix, imports, esm: ex.esm } : null;
  return {
    packageRoot: raw.packageRoot,
    manifest: raw.manifest,
    framework: raw.framework,
    recipe: raw.recipe,
    capabilities: { scenario: caps.scenario as boolean, nativeSource: caps.nativeSource as boolean, isolatedValidation: caps.isolatedValidation as boolean, qualityExecution: caps.qualityExecution as boolean },
    location: raw.location,
    importBase: raw.importBase,
    command: raw.command,
    conflicts: strings(raw.conflicts),
    unsupported: raw.unsupported,
    reasons,
    helpers: strings(raw.helpers),
    example,
    basis: isStr(raw.basis) ? raw.basis : null,
  };
}

/**
 * The proposals of one Semantic run and the state of its file. `investigation` is the run's investigation record when
 * the caller already holds it; otherwise it is read from the run folder.
 */
export function readRunProposals(runDir: string, investigation?: Rec | null): RunProposals {
  const file = path.join(runDir, ...PROPOSALS_FILE.split("/"));
  let bytes: Buffer;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return { state: "unreadable", proposals: [] };
    bytes = fs.readFileSync(file);
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable", proposals: [] };
  }
  const listed = listedSha256(investigation === undefined ? investigationOfDir(runDir) : investigation, PROPOSALS_FILE);
  const changed = listed === null || crypto.createHash("sha256").update(bytes).digest("hex") !== listed;
  let doc: unknown;
  try {
    doc = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { state: changed ? "changed" : "invalid", proposals: [] };
  }
  const runId = path.basename(runDir);
  const raw = isRec(doc) && doc.kind === "semantic-regression-proposals" && Array.isArray(doc.proposals) ? doc.proposals : null;
  const proposals = raw ? raw.map((p) => proposalOf(p, runId)) : null;
  const valid = proposals !== null && proposals.every((p): p is RegressionProposal => p !== null) && new Set(proposals.map((p) => p!.id)).size === proposals.length;
  if (changed) return { state: "changed", proposals: valid ? (proposals as RegressionProposal[]) : [] };
  if (!valid) return { state: "invalid", proposals: [] };
  return { state: "ok", proposals: proposals as RegressionProposal[] };
}

export interface ListedProposal {
  /** <run ID>/<proposal ID>, the reference the CLI takes. */
  ref: string;
  runId: string;
  runDir: string;
  proposal: TestProposal;
  /** The file or the content changed since the run recorded it: it cannot be incorporated. */
  tampered: boolean;
}

/** Every proposed test of the workspace's Semantic runs (and of the ids relinked into it), newest run first (a run whose file is not intact only as tampered). */
export function listProposals(home: string, workspaceId: string): ListedProposal[] {
  const runs = workspaceLineage(home, workspaceId).flatMap((id) => {
    const root = semanticRunsDir(home, id);
    try {
      return fs.readdirSync(root).filter((n) => n.startsWith("sem_")).map((runId) => ({ runId, runDir: path.join(root, runId) }));
    } catch {
      return [];
    }
  });
  const out: ListedProposal[] = [];
  for (const { runId, runDir } of runs.sort((a, b) => (a.runId < b.runId ? 1 : -1))) {
    const read = readRunProposals(runDir);
    for (const proposal of read.proposals) {
      if (proposal.kind !== "test") continue;
      out.push({ ref: `${runId}/${proposal.id}`, runId, runDir, proposal, tampered: read.state !== "ok" || sha256(proposal.content) !== proposal.sha256 });
    }
  }
  return out;
}

/** One proposed test by reference (<run ID>/<proposal ID>), or null. */
export function findProposal(home: string, workspaceId: string, ref: string): ListedProposal | null {
  return listProposals(home, workspaceId).find((p) => p.ref === ref) ?? null;
}
