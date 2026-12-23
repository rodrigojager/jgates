// The adoption preview (R5): where a regression proposal goes, chosen deliberately, and exactly what that would change.
//
//   evidence (the default)   nothing: the proposal stays in the review store, where it can be inspected and validated.
//   native                   a unified diff that creates the test among the project's own tests, and the scenario for
//                            the fixing agent (exportNativePatch). JGates never writes a native test file itself.
//   quality                  the files a Quality adoption consists of (incorporate.ts), as a change set with the hash of
//                            every target before and after, the diff, the latest validation and the warnings to accept.
//
// A preview never writes: not in the project, not in the review store (only an adoption a crash interrupted is undone
// first, incorporate.ts recoverAdoption, which puts the project back as it was). Its token is the hash of the proposal digest, the
// whole change set, the attempt shown and the codes of the warnings shown, so whoever applies a change set can tell it
// is still the one a person saw. A manifest that exists and cannot be parsed fails the preview with MANIFEST_DAMAGED
// and is never read as empty. A proposal that is not at least executable cannot be previewed for Quality, and one that
// still fails on the reviewed target carries the warning the person must accept.
//
// Every content a change set names is computed from the proposal, the attempt shown and the project as it is, and from
// nothing else (no clock), so the same inputs always give the same change set and the same token.
import fs from "node:fs";
import path from "node:path";
import { parseDocument } from "yaml";
import { emptyCounts, maskText, strictMaskRules } from "../../adapters/semantic-gate/mask.js";
import { translator } from "../../i18n/index.js";
import { listRunHeads } from "../artifacts/index.js";
import { IMPLICIT_TEMPLATES } from "../config/resolve/index.js";
import { unifiedDiff } from "../documents/diff.js";
import { qualityBlocker } from "../semantic-evidence/sections/proposals.js";
import { safeRead, safeStat } from "../semantic-scope/safe-read.js";
import { DATA_BEGIN, DATA_END } from "../semantic/report-text.js";
import { findSemanticRun } from "../semantic/store.js";
import { EVIDENCE_SCHEMA_FILE, MANIFEST_FILE, REGRESSION_CAPABILITY, ROOT_CONFIG, RUNNER_FILE, TEMPLATE_FILE, TEMPLATE_ID, evidenceSchema, manifestState, recoverAdoption, regressionTool, runnerScript, templateText, type AdoptionRecovery, type IncorporatedRegression, type RegressionManifest } from "./incorporate.js";
import { labelsOf, proposalAttempts, type EvidenceLabels, type TestAttempt } from "./observations.js";
import { PROPOSAL_ID_PATTERN, REGRESSIONS_DIR, findProposal, readRunProposals, sha256, type RegressionProposal, type TestProposal } from "./proposals.js";
import { escapeControls, escapeMarkers } from "./transfer.js";
import { adaptForNative, fromPackageRoot, rebaseImports, type ProposalTarget } from "./capabilities.js";
import { scenarioEntries } from "./scenario.js";

const t = translator("regressions-adoption");
/** The words of a scenario's fields, shared with the copy for an agent. */
const ts = translator("regressions-transfer");

/** Where a proposal goes. Evidence only is the default and writes nothing. */
export type AdoptionDestination = "evidence" | "native" | "quality";
export const ADOPTION_DESTINATIONS: readonly AdoptionDestination[] = ["evidence", "native", "quality"];

/** One file a change set creates or changes: workspace-relative, with the SHA-256 of its bytes before (null: it must not exist) and after. */
export interface ChangeSetEntry {
  path: string;
  action: "create" | "change";
  before: string | null;
  after: string;
}

export interface ChangeSet {
  /** The workspace id the change set is for. */
  workspace: string;
  destination: "native" | "quality";
  /** In the order they are to be applied: for Quality the template and jgates.yml last, so the check is active only once everything it reads exists. */
  changes: ChangeSetEntry[];
}

export type AdoptionWarningCode = "TARGET_FAILS" | "INCONCLUSIVE" | "NOT_PROVEN" | "NOT_EXECUTABLE" | "NATIVE_ADAPTED" | "NATIVE_NOT_EXECUTED" | "ASSERTION_CHANGED" | "SCENARIO_ONLY";

export interface AdoptionWarning {
  code: AdoptionWarningCode;
  message: string;
}

export interface AdoptionPreview {
  changeSet: ChangeSet;
  /** The unified diff of the change set, with sensitive values masked (what a person reads, not what is applied). */
  diff: string;
  /** The latest validation of the proposal's test: the attempt a Quality adoption records; null when none ran it. */
  attempt: TestAttempt | null;
  warnings: AdoptionWarning[];
  /** The hash of the proposal digest, the whole change set, the attempt id and the codes of the warnings shown. */
  token: string;
}

/** Why a proposal cannot be previewed for a destination. */
export type AdoptionRefusal =
  | "BAD_PROPOSAL"
  | "PROPOSAL_NOT_FOUND"
  | "PROPOSAL_TAMPERED"
  | "SCENARIO_NOT_QUALITY"
  | "NOT_EXECUTABLE"
  | "ALREADY_INCORPORATED"
  | "FILE_EXISTS"
  | "TARGET_NOT_A_FILE"
  | "NO_PROJECT_CONFIG"
  | "CONFIG_UNREADABLE"
  | "MANIFEST_DAMAGED"
  // The package the proposal is about allows no native test (no example of its framework, a conflict, a rule against
  // new tests) or no Quality regression (its framework has no recipe): capabilities.ts, with the reason as the detail.
  | "NATIVE_UNAVAILABLE"
  | "QUALITY_UNAVAILABLE";

export type Refused = { ok: false; code: AdoptionRefusal; detail: string };

export interface AdoptionInput {
  home: string;
  workspaceId: string;
  workspacePath: string;
  /** "<runId>/<proposalId>". */
  ref: string;
  destination: "native" | "quality";
}

/** A planned adoption: the preview, and the content every change of its set would write (by path), for whoever applies it. */
export interface PlannedAdoption {
  preview: AdoptionPreview;
  contents: Record<string, string>;
}

/** What the native destination gives the fixing agent: a patch that creates the test, and the scenario it must hold. */
export interface NativeExport {
  /** A unified diff (`git apply` reads it) that creates the native test; "" for a scenario, which has no test. */
  patch: string;
  /** The files the patch creates. */
  files: string[];
  /** The scenario for the fixing agent: what the test asserts and how to run it, the proposal's words as quoted data. */
  scenario: string;
  /** The project's own command that runs the test, without JGates; null for a scenario. */
  command: string | null;
}

// ---- reading ----------------------------------------------------------------------------------------------------------

const REF = /^(sem_[0-9]{8}T[0-9]{6}Z_[0-9a-f]{8})\/(P[0-9]{1,3})$/;
/** The largest target a change set reads (bytes). */
const MAX_TARGET_BYTES = 16 * 1024 * 1024;

const refuse = (code: AdoptionRefusal, detail: string): Refused => ({ ok: false, code, detail });

interface Found {
  ref: string;
  runDir: string;
  proposal: RegressionProposal;
  /** The SHA-256 of a test's content; for a scenario the SHA-256 of the proposal as stored. */
  digest: string;
  labels: EvidenceLabels;
  attempts: TestAttempt[];
}

/** The proposal a reference names, any kind, from its run's proposals file as the review recorded it. */
function proposalOf(input: AdoptionInput): Found | Refused {
  const m = REF.exec(input.ref);
  if (!m || !PROPOSAL_ID_PATTERN.test(m[2] ?? "")) return refuse("BAD_PROPOSAL", input.ref);
  const runDir = findSemanticRun(input.home, input.workspaceId, m[1] ?? "")?.dir;
  if (!runDir) return refuse("PROPOSAL_NOT_FOUND", input.ref);
  const read = readRunProposals(runDir);
  const proposal = read.proposals.find((p) => p.id === m[2]);
  if (!proposal) return refuse("PROPOSAL_NOT_FOUND", input.ref);
  if (read.state !== "ok" || (proposal.kind === "test" && sha256(proposal.content) !== proposal.sha256)) return refuse("PROPOSAL_TAMPERED", input.ref);
  const digest = proposal.kind === "test" ? proposal.sha256 : sha256(JSON.stringify(proposal));
  const attempts = proposal.kind === "test" ? proposalAttempts(runDir, input.ref, proposal.sha256) : [];
  return { ref: input.ref, runDir, proposal, digest, labels: labelsOf(proposal, attempts), attempts };
}

/** A target of the workspace as it is now: its bytes, absent, or not a plain file inside the workspace (refused). */
function targetOf(workspacePath: string, rel: string): { exists: true; content: Buffer } | { exists: false } | Refused {
  const read = safeRead(workspacePath, rel, MAX_TARGET_BYTES);
  if (read.ok) return { exists: true, content: read.content };
  if (read.code === "MISSING") return { exists: false };
  return refuse("TARGET_NOT_A_FILE", rel);
}

/** The attempt a preview shows: the latest that ran the test of this content, on the reviewed target when one did. */
function latestAttempt(found: Found): TestAttempt | null {
  if (found.proposal.kind !== "test") return null;
  const own = found.attempts.filter((a) => a.digest === found.digest && a.adaptedFrom === null);
  const ran = own.filter((a) => a.run.executed && (a.run.outcome === "passed" || a.run.outcome === "failed"));
  const pick = (list: TestAttempt[]): TestAttempt | null => list[list.length - 1] ?? null;
  return pick(ran.filter((a) => a.tree.role === "target")) ?? pick(ran) ?? pick(own);
}

/** The warnings every destination of a test carries: it still fails on the target, its evidence is unstable, it proves nothing yet. */
function evidenceWarnings(found: Found, attempt: TestAttempt | null): AdoptionWarningCode[] {
  const codes: AdoptionWarningCode[] = [];
  if (attempt && attempt.tree.role === "target" && attempt.run.executed && attempt.run.outcome === "failed") codes.push("TARGET_FAILS");
  if (found.labels.labels.includes("inconclusive")) codes.push("INCONCLUSIVE");
  if (!found.labels.labels.includes("regression-proven")) codes.push("NOT_PROVEN");
  return codes;
}

const adoptionWarnings = (codes: readonly AdoptionWarningCode[], params: Record<string, string>): AdoptionWarning[] =>
  codes.map((code) => ({ code, message: t(`adoption_warning_${code.toLowerCase()}`, params) }));

/** The token of a preview: the hash of the proposal digest, the change set, the attempt id and the warning codes. */
export function adoptionToken(digest: string, changeSet: ChangeSet, attemptId: string | null, warnings: readonly { code: string }[]): string {
  return sha256(JSON.stringify({ digest, changeSet, attempt: attemptId, warnings: warnings.map((w) => w.code) }));
}

/** The diff of one change, in the form `git apply` reads. */
function fileDiff(rel: string, before: string | null, after: string): string {
  const head = `diff --git a/${rel} b/${rel}\n${before === null ? "new file mode 100644\n" : ""}`;
  return head + unifiedDiff(before ?? "", after, { oldLabel: before === null ? "/dev/null" : `a/${rel}`, newLabel: `b/${rel}` });
}

const masked = (text: string): string => {
  const rules = strictMaskRules();
  return maskText(text, emptyCounts(rules), rules);
};

/** The change set of the contents given (in order): a target whose content is already the new one is no change. */
function changeSetOf(workspace: string, destination: ChangeSet["destination"], planned: ReadonlyArray<{ path: string; content: string; existing: { exists: true; content: Buffer } | { exists: false } }>): { changeSet: ChangeSet; diff: string; contents: Record<string, string> } {
  const changes: ChangeSetEntry[] = [];
  const contents: Record<string, string> = {};
  const diffs: string[] = [];
  for (const p of planned) {
    const after = sha256(p.content);
    const before = p.existing.exists ? sha256(p.existing.content) : null;
    if (before === after) continue;
    changes.push({ path: p.path, action: before === null ? "create" : "change", before, after });
    contents[p.path] = p.content;
    diffs.push(fileDiff(p.path, p.existing.exists ? p.existing.content.toString("utf8") : null, p.content));
  }
  return { changeSet: { workspace, destination, changes }, diff: diffs.join(""), contents };
}

// ---- quality ----------------------------------------------------------------------------------------------------------

/**
 * jgates.yml with the template entry added once (comments and layout kept); text null when it is already there. A
 * jgates.yml without a template list has the implicit built-in templates; a declared list replaces them, so the list
 * written then names them first and the adoption turns no other check off.
 */
export function rootConfigWithTemplate(text: string): { text: string | null } | { problem: "CONFIG_UNREADABLE" } {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) return { problem: "CONFIG_UNREADABLE" };
  const value = doc.toJS() as Record<string, unknown> | null;
  if (value !== null && (typeof value !== "object" || Array.isArray(value))) return { problem: "CONFIG_UNREADABLE" };
  const templates = value ? value.templates : undefined;
  if (templates !== undefined && templates !== null && !Array.isArray(templates)) return { problem: "CONFIG_UNREADABLE" };
  if (Array.isArray(templates) && templates.some((e) => e && typeof e === "object" && (e as { id?: unknown }).id === TEMPLATE_ID)) return { text: null };
  const entry = { id: TEMPLATE_ID, source: TEMPLATE_FILE, activation: "always" };
  if (Array.isArray(templates)) doc.addIn(["templates"], doc.createNode(entry));
  else doc.setIn(["templates"], doc.createNode([...IMPLICIT_TEMPLATES.map((t) => ({ id: t.id, source: t.source, activation: t.activation })), entry]));
  return { text: doc.toString() };
}

/** The manifest as it is: none, its regressions, or damaged (a file that exists and is not a manifest is never read as empty). */
function manifestOf(workspacePath: string): { manifest: RegressionManifest; existing: { exists: true; content: Buffer } | { exists: false } } | Refused {
  const existing = targetOf(workspacePath, MANIFEST_FILE);
  if ("ok" in existing) return existing;
  if (!existing.exists) return { manifest: { schemaVersion: 1, kind: "jgates-regressions", regressions: [] }, existing };
  const read = manifestState(workspacePath);
  if (read.state === "damaged") return refuse("MANIFEST_DAMAGED", MANIFEST_FILE);
  return { manifest: read.manifest, existing };
}

/** The manifest entry of a test adopted on the attempt shown (its time is the attempt's: a preview reads no clock). */
function regressionEntry(ref: string, proposal: TestProposal, attempt: TestAttempt): IncorporatedRegression {
  const run = attempt.run;
  return {
    tool: regressionTool(ref),
    file: proposal.file,
    runner: proposal.runner,
    sha256: proposal.sha256,
    title: proposal.title,
    rationale: proposal.rationale,
    origin: { ...proposal.origin, proposal: proposal.id },
    proposalExecution: proposal.execution,
    validation: {
      executedAt: attempt.at,
      runtime: { ok: true, mode: attempt.placement, image: attempt.image, code: null, reason: null, dependencies: attempt.dependencies !== "none" },
      // An attempt records the manifest of its copy, not how many files it held.
      fixtureFiles: 0,
      usable: true,
      attemptId: attempt.attemptId,
      outcome: run.outcome,
      tests: run.tests,
      exitCode: run.exitCode,
      container: run.container,
    },
    incorporatedAt: attempt.at,
    approval: { explicit: true, command: `jgates regressions incorporate ${ref} --approve` },
  };
}

function planQuality(input: AdoptionInput, found: Found): { ok: true; plan: PlannedAdoption } | Refused {
  const { workspacePath, ref } = input;
  const proposal = found.proposal;
  if (proposal.kind !== "test") return refuse("SCENARIO_NOT_QUALITY", ref);
  if (proposal.target && !proposal.target.capabilities.qualityExecution) return refuse("QUALITY_UNAVAILABLE", proposal.target.reasons.qualityExecution ?? proposal.target.unsupported ?? ref);
  if (qualityBlocker({ kind: proposal.kind, labels: found.labels.labels }) !== null) return refuse("NOT_EXECUTABLE", ref);
  const attempt = latestAttempt(found);
  if (!attempt || !attempt.run.executed) return refuse("NOT_EXECUTABLE", ref);

  const current = manifestOf(workspacePath);
  if ("ok" in current) return current;
  const tool = regressionTool(ref);
  if (current.manifest.regressions.some((r) => r.tool === tool)) return refuse("ALREADY_INCORPORATED", tool);
  const testRel = `${REGRESSIONS_DIR}/${proposal.file}`;
  const config = targetOf(workspacePath, ROOT_CONFIG);
  if ("ok" in config) return config;
  if (!config.exists) return refuse("NO_PROJECT_CONFIG", ROOT_CONFIG);
  const rooted = rootConfigWithTemplate(config.content.toString("utf8"));
  if ("problem" in rooted) return refuse(rooted.problem, ROOT_CONFIG);
  const targets: Record<string, { exists: true; content: Buffer } | { exists: false }> = {};
  for (const rel of [testRel, RUNNER_FILE, EVIDENCE_SCHEMA_FILE, TEMPLATE_FILE]) {
    const target = targetOf(workspacePath, rel);
    if ("ok" in target) return target;
    targets[rel] = target;
  }
  if (targets[testRel]?.exists) return refuse("FILE_EXISTS", testRel);

  const next: RegressionManifest = { ...current.manifest, regressions: [...current.manifest.regressions, regressionEntry(ref, proposal, attempt)] };
  const planned = [
    { path: testRel, content: proposal.content, existing: targets[testRel] ?? { exists: false as const } },
    { path: RUNNER_FILE, content: runnerScript(), existing: targets[RUNNER_FILE] ?? { exists: false as const } },
    { path: EVIDENCE_SCHEMA_FILE, content: `${JSON.stringify(evidenceSchema, null, 2)}\n`, existing: targets[EVIDENCE_SCHEMA_FILE] ?? { exists: false as const } },
    { path: MANIFEST_FILE, content: `${JSON.stringify(next, null, 2)}\n`, existing: current.existing },
    { path: TEMPLATE_FILE, content: templateText(next), existing: targets[TEMPLATE_FILE] ?? { exists: false as const } },
    // The project configuration last: it activates the check only once everything it reads exists.
    ...(rooted.text !== null ? [{ path: ROOT_CONFIG, content: rooted.text, existing: config }] : []),
  ];
  const set = changeSetOf(input.workspaceId, "quality", planned);
  const warnings = adoptionWarnings(evidenceWarnings(found, attempt), { ref, file: testRel });
  const token = adoptionToken(found.digest, set.changeSet, attempt.attemptId, warnings);
  return { ok: true, plan: { preview: { changeSet: set.changeSet, diff: masked(set.diff), attempt, warnings, token }, contents: set.contents } };
}

// ---- native -----------------------------------------------------------------------------------------------------------

/** The test folders a project of each runner conventionally has, nearest convention first. */
const NATIVE_DIRS: Record<TestProposal["runner"], readonly string[]> = { "node-test": ["test", "tests", "__tests__"], pytest: ["tests", "test"] };

/** Where the native test goes: the first conventional test folder the project already has, else the runner's first. */
export function nativeTestPath(workspacePath: string, proposal: TestProposal): string {
  const dirs = NATIVE_DIRS[proposal.runner];
  const dir = dirs.find((d) => safeStat(workspacePath, d).kind === "directory") ?? dirs[0] ?? "test";
  return `${dir}/${proposal.file}`;
}

/** The project's own command that runs one native test, without JGates. */
export const nativeCommand = (proposal: TestProposal, rel: string): string => (proposal.runner === "pytest" ? `python -m pytest ${rel}` : `node --test ${rel}`);

/**
 * A node:test proposal moved from `.jgates/regressions/` to `rel`: every relative import that resolves inside the
 * workspace is rewritten to resolve to the same file from the new place. A pytest test imports modules, so it is kept.
 */
export function adaptNativeContent(proposal: TestProposal, rel: string): string {
  if (proposal.runner !== "node-test") return proposal.content;
  return rebaseImports(proposal.content, REGRESSIONS_DIR, path.posix.dirname(rel));
}

/** The native test of a proposal: where it goes, what it holds, how the project runs it, and what the adaptation changed. */
interface NativePlan {
  rel: string;
  content: string;
  command: string;
  /** The source was adapted to a framework JGates never executes (Vitest, Jest): it carries none of the proposal's evidence. */
  unexecuted: boolean;
  changedAssertion: boolean;
}

/**
 * The native test of a proposal: by the package it recorded (capabilities.ts adaptForNative, the package's own place,
 * framework and command), or for a proposal that recorded none by the workspace's conventional test folder. Refused
 * with the reason when the package allows no native test.
 */
function nativePlanOf(workspacePath: string, proposal: TestProposal): NativePlan | Refused {
  const target: ProposalTarget | undefined = proposal.target;
  if (!target) {
    const rel = nativeTestPath(workspacePath, proposal);
    const content = adaptNativeContent(proposal, rel);
    return { rel, content, command: nativeCommand(proposal, rel), unexecuted: false, changedAssertion: false };
  }
  const adapted = adaptForNative(proposal, target);
  if ("unsupported" in adapted) return refuse("NATIVE_UNAVAILABLE", adapted.unsupported);
  const own = fromPackageRoot(adapted.file, target.packageRoot);
  const command = (target.command ?? nativeCommand(proposal, own)).replace("{file}", own);
  return {
    rel: adapted.file,
    content: adapted.content,
    command: target.packageRoot === "" ? command : `cd ${target.packageRoot} && ${command}`,
    unexecuted: target.framework !== "node:test" && target.framework !== "pytest",
    changedAssertion: adapted.changedAssertion,
  };
}

/** A field of the proposal as quoted data: masked, its markers and control characters escaped, on one line when asked. */
const quotedField = (text: string, oneLine = false): string => escapeControls(escapeMarkers(masked(oneLine ? text.replace(/[\r\n]+/g, " ").trim() : text)));

/** The scenario for the fixing agent, in the reader's language; the proposal's own words sit between the data markers. */
function scenarioText(found: Found, rel: string | null, command: string | null): string {
  const p = found.proposal;
  const lines = [`# ${t("adoption_scenario_title")}`, "", t("adoption_scenario_rule_data", { begin: DATA_BEGIN, end: DATA_END }), "", DATA_BEGIN];
  lines.push(`${t("adoption_scenario_ref")}: ${found.ref}`);
  lines.push(`${t("adoption_scenario_behaviour")}: ${quotedField(p.title, true)}`);
  lines.push(`${t("adoption_scenario_purpose")}:`, quotedField(p.rationale));
  if (p.kind === "test") {
    if (p.expected.failure !== null) lines.push(`${t("adoption_scenario_failure")}: ${quotedField(p.expected.failure, true)}`);
    if (p.expected.assertion !== null) lines.push(`${t("adoption_scenario_assertion")}: ${quotedField(p.expected.assertion, true)}`);
    if (p.expected.controls.length > 0) lines.push(`${t("adoption_scenario_controls")}: ${p.expected.controls.map((c) => quotedField(c, true)).join(", ")}`);
  }
  if (p.target) lines.push(t("adoption_scenario_package", { root: quotedField(p.target.packageRoot || ".", true), framework: quotedField(p.target.framework ?? p.target.unsupported ?? "-", true) }));
  if (p.kind === "scenario" && p.scenario) {
    lines.push(`## ${t("adoption_scenario_portable")}`);
    for (const entry of scenarioEntries(p.scenario)) {
      if (entry.values.length === 1 && !["steps", "observe", "controls", "paths", "prerequisites"].includes(entry.field)) lines.push(`${ts(`regtransfer_scenario_${entry.field}`)}: ${quotedField(entry.values[0] as string, true)}`);
      else lines.push(`${ts(`regtransfer_scenario_${entry.field}`)}:`, ...entry.values.map((v, i) => `${entry.field === "steps" ? `${i + 1}.` : "-"} ${quotedField(v, true)}`));
    }
  }
  lines.push(DATA_END, "");
  if (p.kind === "test" && rel !== null && command !== null) {
    lines.push(t("adoption_scenario_apply", { file: rel }), t("adoption_scenario_run", { command }), t("adoption_scenario_expect"));
  } else lines.push(t("adoption_scenario_write"));
  lines.push(t("adoption_scenario_exported"));
  return `${lines.join("\n")}\n`;
}

function planNative(input: AdoptionInput, found: Found): { ok: true; plan: PlannedAdoption; native: NativeExport } | Refused {
  const proposal = found.proposal;
  if (proposal.kind !== "test") {
    const changeSet: ChangeSet = { workspace: input.workspaceId, destination: "native", changes: [] };
    const warnings = adoptionWarnings(["SCENARIO_ONLY"], { ref: input.ref, file: "" });
    const preview: AdoptionPreview = { changeSet, diff: "", attempt: null, warnings, token: adoptionToken(found.digest, changeSet, null, warnings) };
    return { ok: true, plan: { preview, contents: {} }, native: { patch: "", files: [], scenario: scenarioText(found, null, null), command: null } };
  }
  const native = nativePlanOf(input.workspacePath, proposal);
  if ("ok" in native) return native;
  const { rel, content, command } = native;
  const existing = targetOf(input.workspacePath, rel);
  if ("ok" in existing) return existing;
  if (existing.exists) return refuse("FILE_EXISTS", rel);
  const set = changeSetOf(input.workspaceId, "native", [{ path: rel, content, existing }]);
  const attempt = latestAttempt(found);
  const codes = evidenceWarnings(found, attempt);
  if (!found.labels.labels.includes("executable")) codes.unshift("NOT_EXECUTABLE");
  if (content !== proposal.content) codes.push("NATIVE_ADAPTED");
  if (native.unexecuted) codes.push("NATIVE_NOT_EXECUTED");
  if (native.changedAssertion) codes.push("ASSERTION_CHANGED");
  const warnings = adoptionWarnings(codes, { ref: input.ref, file: rel });
  const patch = fileDiff(rel, null, content);
  const preview: AdoptionPreview = { changeSet: set.changeSet, diff: masked(set.diff), attempt, warnings, token: adoptionToken(found.digest, set.changeSet, attempt?.attemptId ?? null, warnings) };
  return { ok: true, plan: { preview, contents: set.contents }, native: { patch, files: [rel], scenario: scenarioText(found, rel, command), command } };
}

// ---- entry points -----------------------------------------------------------------------------------------------------

/** The planned adoption of a proposal for a destination: its preview and the contents of its change set. Writes nothing. */
export function planAdoption(input: AdoptionInput): { ok: true; plan: PlannedAdoption } | Refused {
  const found = proposalOf(input);
  if ("ok" in found) return found;
  if (input.destination === "quality") return planQuality(input, found);
  const native = planNative(input, found);
  return native.ok ? { ok: true, plan: native.plan } : native;
}

/**
 * The preview of an adoption: what it would change, the latest validation, the warnings and the token. Writes nothing,
 * except that an adoption a crash interrupted is undone first (recoverAdoption), and reported as `recovered`.
 */
export function previewAdoption(input: AdoptionInput): ({ ok: true; preview: AdoptionPreview } | Refused) & { recovered?: AdoptionRecovery } {
  const recovered = recoverAdoption(input.workspacePath);
  const planned = planAdoption(input);
  const answer: { ok: true; preview: AdoptionPreview } | Refused = planned.ok ? { ok: true, preview: planned.plan.preview } : planned;
  return recovered ? { ...answer, recovered } : answer;
}

// ---- adopted regressions and their links -----------------------------------------------------------------------------

/** One regression of the project's manifest as the screens link it: to its review and proposal, and to its last Quality run. */
export interface AdoptedRegressionView {
  tool: string;
  file: string;
  title: string;
  incorporatedAt: string;
  /** "<runId>/<proposalId>" of the proposal it came from. */
  ref: string;
  runId: string;
  proposal: string;
  /** The review that proposed it is in this workspace's store, with that proposal: only then is it linked. */
  reviewAvailable: boolean;
  /** The newest Quality run of the workspace that ran the check, and what its card said; null when none did. */
  lastRun: { runId: string; startedAt: string | null; state: "passed" | "failed" | "incomplete" } | null;
}

export interface AdoptedRegressions {
  /** The manifest: none, read, or damaged (a damaged manifest lists nothing and says so). */
  state: "absent" | "ok" | "damaged";
  regressions: AdoptedRegressionView[];
}

/** How many Quality runs, newest first, are read to find the last one that ran a check. */
const LAST_RUN_WINDOW = 100;

/** The stage state of a check in each of the newest Quality runs, newest first. */
function qualityRunsOf(home: string, workspaceId: string): Array<{ runId: string; startedAt: string | null; stages: Array<{ id?: unknown; state?: unknown; blockingViolations?: unknown }> }> {
  const out: Array<{ runId: string; startedAt: string | null; stages: Array<{ id?: unknown; state?: unknown; blockingViolations?: unknown }> }> = [];
  for (const head of listRunHeads(home, workspaceId, { writeIndex: false }).slice(0, LAST_RUN_WINDOW)) {
    try {
      // core/run RESULT_FILE.
      const result = JSON.parse(fs.readFileSync(path.join(head.dir, "result.json"), "utf8")) as { stages?: unknown };
      if (Array.isArray(result.stages)) out.push({ runId: head.runId, startedAt: head.startedAt, stages: result.stages as Array<{ id?: unknown }> });
    } catch {
      // A run without a readable result ran nothing that can be shown.
    }
  }
  return out;
}

/**
 * The regressions of the project's manifest with their links: the review and proposal each came from when that review
 * is in this workspace's store (a fresh clone has none, and shows no link), and the last Quality run that ran its check.
 */
export function adoptedRegressions(home: string, workspaceId: string, workspacePath: string): AdoptedRegressions {
  const read = manifestState(workspacePath);
  if (read.state === "damaged") return { state: "damaged", regressions: [] };
  if (read.manifest.regressions.length === 0) return { state: read.state, regressions: [] };
  const runs = qualityRunsOf(home, workspaceId);
  const regressions = read.manifest.regressions.map((r): AdoptedRegressionView => {
    const origin = (r.origin ?? {}) as Partial<IncorporatedRegression["origin"]>;
    const runId = typeof origin.runId === "string" ? origin.runId : "";
    const proposal = typeof origin.proposal === "string" ? origin.proposal : "";
    const ref = `${runId}/${proposal}`;
    const stageId = `${r.tool}#${REGRESSION_CAPABILITY}`;
    let lastRun: AdoptedRegressionView["lastRun"] = null;
    for (const run of runs) {
      const stage = run.stages.find((s) => s.id === stageId && (s.state === "completed" || s.state === "error" || s.state === "timeout"));
      if (!stage) continue;
      const state = stage.state !== "completed" ? "incomplete" : typeof stage.blockingViolations === "number" && stage.blockingViolations > 0 ? "failed" : "passed";
      lastRun = { runId: run.runId, startedAt: run.startedAt, state };
      break;
    }
    const reviewAvailable = REF.test(ref) && findProposal(home, workspaceId, ref) !== null;
    return { tool: r.tool, file: String(r.file ?? ""), title: masked(String(r.title ?? "")), incorporatedAt: String(r.incorporatedAt ?? ""), ref, runId, proposal, reviewAvailable, lastRun };
  });
  return { state: read.state, regressions };
}

/**
 * The native destination: a unified diff that creates the test among the project's own tests (its relative imports
 * rewritten for its new place), the files it creates, the project's command that runs it and the scenario for the
 * fixing agent. Writes nothing: JGates never writes a native test file itself. A scenario gives its text and no patch.
 */
export function exportNativePatch(input: Omit<AdoptionInput, "destination">): ({ ok: true } & NativeExport) | Refused {
  const found = proposalOf({ ...input, destination: "native" });
  if ("ok" in found) return found;
  const native = planNative({ ...input, destination: "native" }, found);
  return native.ok ? { ok: true, ...native.native } : native;
}
