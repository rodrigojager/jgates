// `jgates regressions list|show|validate|incorporate`: the explicit step that turns a test a Semantic method proposed
// (a property test, a validated reproducer) into a deterministic Quality regression of the project. Listing, showing and
// validating write nothing in the project (validate runs the test in a container of the tools image against an
// isolated copy of the tree its review judged, and of `--against <revision>` too, never as a host process); only `incorporate <run>/<id> --approve` writes, after a fresh validation, as one transaction that a crash never leaves half done, and a later Quality run
// executes the regression with no model call. Without --approve nothing is executed or written. `list` and `show` print
// the proposal inventory (core/semantic-evidence/sections/proposals), the projection a review result shows.
import fs from "node:fs";
import path from "node:path";
import { EXIT_CANCELLED, withCancellation } from "../cancellation.js";
import type { CommandContext, CommandModule } from "../command.js";
import { EXIT_USAGE, reportError, writeJson } from "../output.js";
import { translator } from "../../i18n/index.js";
import { resolveHome } from "../../core/home/index.js";
import { workspaceId } from "../../core/ids/index.js";
import { VALIDATION_REVISION_UNKNOWN, findProposal, incorporateProposal, labelsOf, proposalAttempts, readManifest, regressionTool, requestValidation, sha256, type EvidenceLabels, type ListedProposal, type ValidationRecord } from "../../core/regressions/index.js";
import { evidenceContext } from "../../core/semantic-evidence/build.js";
import { PROPOSAL_GROUPS, becauseKey, brokenFiles, groupOf, labelKey, proposalInventory, unlinkedKey, type ProposalInventory } from "../../core/semantic-evidence/sections/proposals.js";
import type { EvidenceContext } from "../../core/semantic-evidence/types.js";
import { listSemanticRuns, readSemanticRun, type SemanticRunView } from "../../core/semantic/store.js";
import { escapeControls, TRANSFER_LIMIT_BYTES, TRANSFER_MAX_REFS, proposalTransfer } from "../../core/regressions/transfer.js";
import { exportNativePatch, previewAdoption, type AdoptionPreview, type Refused } from "../../core/regressions/adopt.js";
import type { AdoptionRecovery } from "../../core/regressions/incorporate.js";
import { PATCH_PROPOSAL_NOT_FOUND, checkPatch } from "../../core/regressions/patch-check.js";
import { caseStateKey, originalKey, reasonKey } from "../../core/semantic-evidence/sections/patch.js";

const t = translator("regressions");
const te = translator("evidence-proposals");
const tt = translator("regressions-transfer");
const tv = translator("semantic-validation");
const ta = translator("regressions-adoption");
const tp = translator("evidence-patch");
const SUBCOMMANDS = ["list", "show", "validate", "incorporate", "copy", "export-patch", "check-patch"] as const;
const REF = /^sem_[0-9]{8}T[0-9]{6}Z_[0-9a-f]{8}\/P[0-9]{1,3}$/;

const str = (ctx: CommandContext, name: string): string | undefined => (typeof ctx.options[name] === "string" ? (ctx.options[name] as string) : undefined);

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * What a command that runs the test of a proposal answers, or null when its user stopped it (Ctrl+C): the container is
 * stopped, the copies of the source and the lock of the project are removed, and nothing is written in the project.
 */
async function cancellable<T>(work: (signal: AbortSignal) => Promise<T>, finished: (value: T) => boolean = () => false): Promise<T | null> {
  return withCancellation(async (signal) => {
    const value = await work(signal);
    return signal.aborted && !finished(value) ? null : value;
  });
}

const cancelled = (ctx: CommandContext): number => reportError(ctx, ctx.json, "CANCELLED", t("regressions_cancelled"), t("regressions_cancelled_fix"), EXIT_CANCELLED);

/** The validation, its attempt (without the run it repeats) and the labels of the proposal derived from every attempt of it. */
const validationView = (v: ValidationRecord, evidence: EvidenceLabels | null = null) => {
  const { run: _run, ...attempt } = v.attempt;
  return { executedAt: v.executedAt, runtime: v.runtime, fixtureFiles: v.fixtureFiles, usable: v.usable, attempt, run: v.run, ...(evidence ? { labels: evidence.labels, because: evidence.because } : {}) };
};

/** The labels of a proposal after a validation: every attempt its run folder recorded, the new one included. */
function proposalLabels(listed: ListedProposal): EvidenceLabels {
  return labelsOf(listed.proposal, proposalAttempts(listed.runDir, listed.ref, listed.proposal.sha256));
}

/** The labels of a proposal, worded, each with its reason; then why it is not proven. */
function labelsText(ctx: CommandContext, evidence: EvidenceLabels): void {
  const words = evidence.labels.map((l) => `${te(labelKey(l))} (${te(becauseKey(evidence.because[l] ?? "known-origin"))})`);
  ctx.stdout(`${te("semev_proposals_labels", { labels: words.join(", ") })}\n`);
  const notProven = evidence.because["not-proven"];
  if (notProven) ctx.stdout(`${te("semev_proposals_not_proven", { reason: te(becauseKey(notProven)) })}\n`);
}

function validationText(ctx: CommandContext, v: ValidationRecord, evidence: EvidenceLabels | null = null): void {
  const r = v.run;
  const c = r.container;
  const where = c?.mode === "container" ? t("regressions_text_where_container", { image: c.image.replace(/^sha256:/, "").slice(0, 12), user: c.user }) : c?.mode === "in-image" ? t("regressions_text_where_in_image") : "";
  ctx.stdout(`${t(r.executed ? "regressions_text_validation" : "regressions_text_not_executed", { outcome: r.outcome, pass: r.tests?.pass ?? 0, total: r.tests?.total ?? 0, reason: r.reason ?? "-", where })}\n`);
  if (v.runtime.code) ctx.stdout(`${t("regressions_text_runtime_missing", { code: v.runtime.code })}\n`);
  if (r.dependenciesMissing) ctx.stdout(`${t("regressions_text_dependencies_not_prepared")}\n`);
  ctx.stdout(`${t("regressions_text_attempt", { attempt: v.attempt.attemptId })}\n`);
  if (evidence) labelsText(ctx, evidence);
  if (r.output) ctx.stdout(`${r.output.split("\n").slice(0, 40).map((l) => `  | ${l}`).join("\n")}\n`);
}

type Base = Record<string, unknown>;
type Manifest = ReturnType<typeof readManifest>;

/** The evidence context over every Semantic run of the workspace, newest first: what `list` and `show` project. */
function workspaceContext(home: string, wsId: string, only?: string): EvidenceContext | null {
  const runs = listSemanticRuns(home, wsId)
    .filter((r) => only === undefined || r.runId === only)
    .map((r) => readSemanticRun(home, wsId, r.runId))
    .filter((v): v is SemanticRunView => v !== null);
  // The report identity is not read by the inventory: the projection is the workspace's, run by run.
  return runs.length > 0 ? evidenceContext(home, wsId, { kind: only === undefined ? "selection" : "run", id: only ?? "workspace" }, runs) : null;
}

const oneLine = (text: string): string => text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim();

/** The group or the unlinked reason of an item, worded. */
function placeOf(inventory: ProposalInventory, ref: string): string {
  const group = groupOf(inventory, ref);
  if (group) return te(`semev_proposals_group_${group}`);
  return te(unlinkedKey(inventory.unlinked.find((u) => u.ref === ref)?.reason ?? "no-finding"));
}

/** `list`: the inventory of every review of the workspace, by group, with its adoption state. */
function listInventory(ctx: CommandContext, home: string, wsId: string, base: Base, manifest: Manifest, incorporatedTool: (ref: string) => string | null): number {
  const evidence = workspaceContext(home, wsId);
  const inventory = evidence ? proposalInventory(evidence) : proposalInventory({ runs: [], proposalsOf: () => ({ state: "absent", proposals: [] }), occurrenceOf: () => null, scrub: (s) => s });
  const proposalOf = (ref: string) => {
    const [runId, id] = ref.split("/");
    return evidence?.proposalsOf(runId ?? "").proposals.find((p) => p.id === id) ?? null;
  };
  const sourceOnly = (ref: string): boolean => (proposalOf(ref)?.execution?.evidence as { kind?: unknown } | undefined)?.kind === "source-only";
  const adoption = Object.fromEntries(inventory.items.map((i) => [i.ref, incorporatedTool(i.ref)]));
  if (ctx.json) {
    writeJson(ctx, { ...base, inventory, adoption, incorporated: manifest.regressions.map((r) => ({ tool: r.tool, file: r.file, title: r.title, origin: r.origin, incorporatedAt: r.incorporatedAt })) });
    return 0;
  }
  const line = (ref: string): string => {
    const item = inventory.items.find((i) => i.ref === ref)!;
    const tool = adoption[ref];
    const evidenceLabel = sourceOnly(ref) ? ` [${t("regressions_text_source_only")}]` : "";
    const labels = item.labels.map((l) => te(labelKey(l))).join(", ");
    return `  ${item.ref}  ${item.method}  ${item.file ?? te("semev_proposals_kind_scenario")}  [${tool ? t("regressions_text_state_incorporated", { tool }) : t("regressions_text_state_proposed")}]${evidenceLabel}  [${labels}]  ${oneLine(item.title)}\n`;
  };
  if (inventory.total === 0) ctx.stdout(`${te("semev_proposals_cli_none")}\n`);
  else {
    ctx.stdout(`${te("semev_proposals_summary", { total: inventory.total, executed: inventory.executed, confirmed: inventory.groups.confirmed.length, needsValidation: inventory.groups.needsValidation.length, unresolved: inventory.groups.unresolved.length, dismissed: inventory.groups.dismissed.length, preventive: inventory.groups.preventive.length, unlinked: inventory.unlinked.length })}\n`);
    for (const group of PROPOSAL_GROUPS) {
      if (inventory.groups[group].length === 0) continue;
      ctx.stdout(`${te(`semev_proposals_group_${group}`)}\n`);
      for (const ref of inventory.groups[group]) ctx.stdout(line(ref));
    }
    if (inventory.unlinked.length > 0) {
      ctx.stdout(`${te("semev_proposals_cli_unlinked")}\n`);
      for (const u of inventory.unlinked) ctx.stdout(`${line(u.ref).replace(/\n$/, "")}  (${te(unlinkedKey(u.reason))})\n`);
    }
  }
  for (const f of brokenFiles(inventory)) ctx.stdout(`${te(`semev_proposals_file_${f.state}`, { run: f.runId })}\n`);
  if (manifest.regressions.length > 0) ctx.stdout(`${t("regressions_text_incorporated_count", { count: manifest.regressions.length })}\n`);
  return 0;
}

/** `show`: one proposal as the inventory lists it, then its body; null when its review does not list it. */
function showProposal(ctx: CommandContext, home: string, wsId: string, ref: string, base: Base, incorporatedTool: (ref: string) => string | null): number | null {
  const [runId, id] = ref.split("/") as [string, string];
  const evidence = workspaceContext(home, wsId, runId);
  if (!evidence) return null;
  const read = evidence.proposalsOf(runId);
  const p = read.proposals.find((x) => x.id === id);
  if (!p) return null;
  const inventory = proposalInventory(evidence);
  const item = inventory.items.find((i) => i.ref === ref) ?? null;
  const tampered = read.state !== "ok" || (p.kind === "test" && sha256(p.content) !== p.sha256);
  const occurrence = p.origin.occurrence ? evidence.occurrenceOf(p.origin.occurrence) : null;
  if (ctx.json) {
    writeJson(ctx, { ...base, ref, proposal: p, item, group: item ? groupOf(inventory, ref) : null, unlinked: inventory.unlinked.find((u) => u.ref === ref)?.reason ?? null, file: read.state, tampered, incorporated: incorporatedTool(ref) });
    return 0;
  }
  ctx.stdout(`${ref}  ${oneLine(item?.title ?? evidence.scrub(p.title))}\n${t("regressions_text_origin", { method: p.origin.method, run: p.origin.runId, candidate: p.origin.candidate ?? "-", status: p.origin.candidateStatus ?? "-" })}\n`);
  if (item) {
    ctx.stdout(`${te("semev_proposals_cli_group", { group: placeOf(inventory, ref) })}\n`);
    labelsText(ctx, { labels: item.labels, because: item.because });
  }
  else ctx.stdout(`${te("semev_proposals_cli_file_state", { run: runId, state: te(`semev_proposals_state_${read.state}`) })}\n`);
  if (p.origin.occurrence) ctx.stdout(`${te("semev_proposals_cli_occurrence", { occurrence: p.origin.occurrence, title: occurrence ? oneLine(evidence.scrub(occurrence.title)) : "-" })}\n`);
  if (p.origin.invariant) ctx.stdout(`${te("semev_proposals_cli_invariant", { invariant: p.origin.invariant })}\n`);
  ctx.stdout(`${t(p.execution ? "regressions_text_method_executed" : "regressions_text_method_not_executed")}\n${item?.purpose ?? evidence.scrub(p.rationale)}\n`);
  if (p.kind === "test") ctx.stdout(`--- ${p.file} (sha256 ${p.sha256}${tampered ? `, ${t("regressions_text_tampered")}` : ""}) ---\n${p.content}\n`);
  return 0;
}

/**
 * `copy <ref>... [--full]`: the text to paste into a coding agent about the selected proposals (core/regressions/transfer),
 * on stdout, then its size and what was left out on stderr. Writes nothing. Exits 1 when any reference was left out.
 */
function copyProposals(ctx: CommandContext, home: string, wsId: string, workspacePath: string, base: Base): number {
  const refs = ctx.args.slice(1);
  if (refs.length === 0) return reportError(ctx, ctx.json, "MISSING_PROPOSAL", tt("regtransfer_cli_missing_refs"), tt("regtransfer_cli_missing_refs_fix"), EXIT_USAGE);
  if (refs.length > TRANSFER_MAX_REFS) return reportError(ctx, ctx.json, "TOO_MANY_PROPOSALS", tt("regtransfer_cli_too_many", { count: refs.length, max: TRANSFER_MAX_REFS }), tt("regtransfer_cli_too_many_fix"), EXIT_USAGE);
  const mode = ctx.options.full === true ? "full" : "compact";
  const evidence = workspaceContext(home, wsId) ?? evidenceContext(home, wsId, { kind: "selection", id: "workspace" }, []);
  const transfer = proposalTransfer(evidence, refs, mode, { workspacePath });
  if (ctx.json) writeJson(ctx, { ...base, transfer: { ...transfer, mode, limit: TRANSFER_LIMIT_BYTES } });
  else {
    ctx.stdout(transfer.text);
    ctx.stderr(`${tt("regtransfer_cli_size", { bytes: transfer.bytes, count: transfer.omitted.length })}\n`);
    if (transfer.redacted.length > 0) ctx.stderr(`${tt("regtransfer_cli_redacted", { refs: transfer.redacted.join(", ") })}\n`);
  }
  return transfer.omitted.length > 0 ? 1 : 0;
}

/**
 * `validate <ref> [--against <revision>]`: the proposal's test runs in a container of the tools image on the tree its
 * review judged (core/regressions/validation-run.ts), and on the revision too when one is named, exactly as the screen's
 * request does. Each run appends one attempt to the review's folder; nothing is written in the project. Exits 0 when the
 * run on the reviewed target reached a verdict.
 */
async function validateRequested(ctx: CommandContext, home: string, wsId: string, workspacePath: string, listed: ListedProposal, base: Base): Promise<number> {
  const against = str(ctx, "against") ?? null;
  const view = readSemanticRun(home, wsId, listed.runId);
  const evidence = view ? evidenceContext(home, wsId, { kind: "run", id: listed.runId }, [view]) : null;
  const result = await cancellable((signal) => requestValidation({
    signal,
    home,
    workspacePath,
    runDir: listed.runDir,
    ref: listed.ref,
    against,
    occurrenceOf: (r) => {
      const o = evidence?.occurrenceOf(r);
      return o ? { status: o.status, severity: o.severity } : null;
    },
  }));
  if (!result) return cancelled(ctx);
  if (!result.ok) {
    const key = result.code === "PROPOSAL_NOT_FOUND" ? "semval_api_not_found" : result.code === VALIDATION_REVISION_UNKNOWN ? "semval_api_revision_unknown" : "semval_api_refused";
    const params = { ref: listed.ref, revision: against ?? "-", reason: result.reason };
    return reportError(ctx, ctx.json, result.code, tv(key, params), tv(`${key}_fix`, params), EXIT_USAGE);
  }
  const target = result.records.find((r) => r.attempt.tree.role === "target") ?? null;
  const reference = result.records.find((r) => r.attempt.tree.role === "reference") ?? null;
  const labels = proposalLabels(listed);
  if (ctx.json) {
    writeJson(ctx, { ...base, ref: listed.ref, against, validation: target ? validationView(target, labels) : null, ...(reference ? { reference: validationView(reference) } : {}) });
  } else {
    if (target) {
      if (reference) ctx.stdout(`${tv("semval_cli_target")}\n`);
      validationText(ctx, target, labels);
    }
    if (reference) {
      ctx.stdout(`${tv("semval_cli_reference", { commit: reference.attempt.tree.commit ?? against ?? "-" })}\n`);
      validationText(ctx, reference);
    }
  }
  return target?.usable ? 0 : 1;
}

/**
 * `check-patch <ref> --before <revision> [--after <revision>]`: the proposal's test runs, with no model call, on the
 * revision before the repair (claimed defect-present) and on the revision after it, or the working tree as it is
 * (claimed defect-absent), each in a container against an isolated copy (core/regressions/patch-check.ts). Both
 * attempts go to the review's folder; nothing is written in the project. Exits 0 only when the repair closes.
 */
async function checkPatchRequested(ctx: CommandContext, home: string, workspacePath: string, ref: string, base: Base): Promise<number> {
  const before = str(ctx, "before");
  const after = str(ctx, "after") ?? null;
  if (!before) return reportError(ctx, ctx.json, "MISSING_BEFORE", tp("semev_patch_cli_missing_before"), tp("semev_patch_cli_missing_before_fix"), EXIT_USAGE);
  const result = await cancellable((signal) => checkPatch({ ref, before, after, home, workspacePath, signal }));
  if (!result) return cancelled(ctx);
  if (!result.ok) {
    const key = result.code === PATCH_PROPOSAL_NOT_FOUND ? "semev_patch_api_not_found" : result.code === VALIDATION_REVISION_UNKNOWN ? "semev_patch_api_revision_unknown" : "semev_patch_api_refused";
    const params = { ref, reason: result.reason };
    return reportError(ctx, ctx.json, result.code, tp(key, params), tp(`${key}_fix`, params), EXIT_USAGE);
  }
  const o = result.outcome;
  if (ctx.json) {
    writeJson(ctx, { ...base, ref, before: result.before, after: result.after, attempts: { before: validationView(result.records.before), after: validationView(result.records.after) }, outcome: o });
    return o.closes ? 0 : 1;
  }
  ctx.stdout(`${tp("semev_patch_before", { commit: result.before.commit ?? result.before.revision, attempt: result.records.before.attempt.attemptId })}\n`);
  validationText(ctx, result.records.before);
  ctx.stdout(`${tp("semev_patch_after", { commit: result.after.commit ?? tp("semev_patch_working_tree"), attempt: result.records.after.attempt.attemptId })}\n`);
  validationText(ctx, result.records.after);
  ctx.stdout(`${tp(originalKey(o.original))}${o.because ? ` (${tp(reasonKey(o.because))})` : ""}\n${tp("semev_patch_controls", { state: tp(caseStateKey(o.controls)) })}\n`);
  for (const [name, state] of Object.entries(o.controlCases)) ctx.stdout(`  ${tp("semev_patch_control_case", { name: inert(name), state: tp(caseStateKey(state)) })}\n`);
  for (const [name, state] of Object.entries(o.stress)) ctx.stdout(`  ${tp("semev_patch_stress_case", { name: inert(name), state: tp(caseStateKey(state)) })}\n`);
  ctx.stdout(`${tp(o.closes ? "semev_patch_closes" : "semev_patch_open")}\n`);
  for (const q of o.open) {
    ctx.stdout(`- ${tp(q.question, { subject: q.subject === null ? "-" : inert(q.subject) })}\n  ${tp(q.reason)} ${tp(q.impact)}\n  ${tp("semev_patch_next", { next: tp(q.next) })}\n`);
    if (q.detail) ctx.stdout(`  ${inert(q.detail)}\n`);
  }
  return o.closes ? 0 : 1;
}

/** A refused adoption preview or export, worded. */
const adoptionRefused = (ctx: CommandContext, refused: Refused): number => {
  const key = `adoption_refused_${refused.code.toLowerCase()}`;
  return reportError(ctx, ctx.json, refused.code, ta(key, { detail: refused.detail }), ta(`${key}_fix`, { detail: refused.detail }), EXIT_USAGE);
};

/** Text that came from a model or the repository, with control characters shown as escapes so nothing acts on the terminal. */
const inert = escapeControls;

/** The change set, the latest validation and the warnings of a preview. */
function previewText(ctx: CommandContext, preview: AdoptionPreview): void {
  if (preview.changeSet.changes.length === 0) ctx.stdout(`${ta("adoption_cli_no_change")}\n`);
  for (const c of preview.changeSet.changes) ctx.stdout(`  ${ta(`adoption_cli_change_${c.action}`)}  ${c.path}\n`);
  const a = preview.attempt;
  ctx.stdout(`${a ? ta("adoption_cli_attempt", { attempt: a.attemptId, role: a.tree.role, outcome: a.run.outcome }) : ta("adoption_cli_no_attempt")}\n`);
  for (const w of preview.warnings) ctx.stdout(`! ${w.message}\n`);
}

/**
 * `incorporate <ref> --preview`: what the Quality adoption would change (the change set, the diff, the latest validation,
 * the warnings and the token). Nothing is executed or written; `--approve` is what adopts.
 */
function previewIncorporation(ctx: CommandContext, home: string, wsId: string, workspacePath: string, ref: string, base: Base): number {
  if (ctx.options.approve === true) return reportError(ctx, ctx.json, "PREVIEW_AND_APPROVE", ta("adoption_refused_preview_and_approve"), ta("adoption_refused_preview_and_approve_fix"), EXIT_USAGE);
  const result = previewAdoption({ home, workspaceId: wsId, workspacePath, ref, destination: "quality" });
  if (!ctx.json) recoveredText(ctx, result.recovered);
  if (!result.ok) return adoptionRefused(ctx, result);
  if (ctx.json) {
    writeJson(ctx, { ...base, ref, destination: "quality", preview: result.preview, ...(result.recovered ? { recovered: result.recovered } : {}) });
    return 0;
  }
  ctx.stdout(`${ta("adoption_cli_preview_title", { ref })}\n`);
  previewText(ctx, result.preview);
  if (result.preview.diff !== "") ctx.stdout(`${inert(result.preview.diff)}`);
  ctx.stdout(`${ta("adoption_cli_token", { token: result.preview.token })}\n${ta("adoption_cli_next_quality_token", { ref, token: result.preview.token })}\n`);
  return 0;
}

/** An adoption a crash interrupted, undone before this command: the files put back, and those kept because they changed since. */
function recoveredText(ctx: CommandContext, recovered: AdoptionRecovery | null | undefined): void {
  if (!recovered) return;
  ctx.stderr(`${ta("adoption_recovered", { ref: recovered.ref, count: recovered.restored.length })}\n`);
  if (recovered.kept.length > 0) ctx.stderr(`${ta("adoption_recovered_kept", { files: recovered.kept.join(", ") })}\n`);
}

/**
 * `incorporate <ref> --approve [--token <token>]`: the Quality adoption, as one transaction (core/regressions/incorporate):
 * the change set planned on the project as it is (with `--token`, refused when it is no longer the one previewed), a
 * fresh validation in a container that must reach the verdict the preview showed, then the files written with
 * jgates.yml last. Without --approve nothing is looked up, executed or written; a governed use refuses the write.
 */
async function approveIncorporation(ctx: CommandContext, home: string, wsId: string, workspacePath: string, ref: string, base: Base): Promise<number> {
  const token = str(ctx, "token");
  const result = await cancellable((signal) => incorporateProposal({ workspacePath, home, workspaceId: wsId, ref, approve: ctx.options.approve === true, signal, ...(token !== undefined ? { token } : {}) }), (r) => r.ok);
  if (!result) return cancelled(ctx);
  if (!ctx.json) recoveredText(ctx, result.recovered);
  if (!result.ok) {
    const key = `adoption_refused_${result.code.toLowerCase()}`;
    const params = { ref, detail: result.detail };
    if (!ctx.json && result.validation) validationText(ctx, result.validation);
    return reportError(ctx, ctx.json, result.code, ta(key, params), ta(`${key}_fix`, params), EXIT_USAGE);
  }
  if (ctx.json) {
    writeJson(ctx, { ...base, incorporated: result.regression, files: result.files, diff: result.diff, validation: validationView(result.validation), recovered: result.recovered });
    return 0;
  }
  validationText(ctx, result.validation);
  ctx.stdout(`${t("regressions_text_incorporated", { ref, tool: result.regression.tool })}\n`);
  for (const f of result.files) ctx.stdout(`  ${f}\n`);
  if (result.diff !== "") ctx.stdout(inert(result.diff));
  ctx.stdout(`${t("regressions_text_next")}\n`);
  return 0;
}

/**
 * `export-patch <ref>`: the native destination. The patch that creates the test among the project's own tests goes to
 * stdout (`git apply` reads it); the files, the project's command and the scenario for the fixing agent go to stderr.
 * A scenario has no patch: its text goes to stdout. Nothing is written: JGates never writes a native test itself.
 */
function exportPatch(ctx: CommandContext, home: string, wsId: string, workspacePath: string, ref: string, base: Base): number {
  const target = { home, workspaceId: wsId, workspacePath, ref };
  const preview = previewAdoption({ ...target, destination: "native" });
  if (!preview.ok) return adoptionRefused(ctx, preview);
  const exported = exportNativePatch(target);
  if (!exported.ok) return adoptionRefused(ctx, exported);
  const { ok: _ok, ...native } = exported;
  if (ctx.json) {
    writeJson(ctx, { ...base, ref, destination: "native", preview: preview.preview, export: native });
    return 0;
  }
  if (native.patch === "") {
    ctx.stdout(native.scenario);
    for (const w of preview.preview.warnings) ctx.stderr(`! ${w.message}\n`);
    return 0;
  }
  ctx.stdout(native.patch);
  ctx.stderr(`${ta("adoption_cli_native_title", { ref })}\n${ta("adoption_cli_export_files", { files: native.files.join(", ") })}\n`);
  if (native.command) ctx.stderr(`${ta("adoption_cli_export_command", { command: native.command })}\n`);
  ctx.stderr(`${ta("adoption_cli_export_apply")}\n`);
  for (const w of preview.preview.warnings) ctx.stderr(`! ${w.message}\n`);
  ctx.stderr(`\n${native.scenario}`);
  return 0;
}

export const command: CommandModule = {
  name: "regressions",
  subcommands: SUBCOMMANDS,
  subcommandArgs: { show: "<ref>", validate: "<ref>", incorporate: "<ref>", copy: "<ref>...", "export-patch": "<ref>", "check-patch": "<ref>" },
  get description() { return t("regressions_description"); },
  options: [
    { name: "cwd", type: "string", get description() { return t("regressions_option_cwd"); } },
    { name: "approve", type: "boolean", get description() { return t("regressions_option_approve"); } },
    { name: "full", type: "boolean", get description() { return tt("regtransfer_option_full"); } },
    { name: "against", type: "string", get description() { return tv("semval_option_against"); } },
    { name: "preview", type: "boolean", get description() { return ta("adoption_option_preview"); } },
    { name: "token", type: "string", get description() { return ta("adoption_option_token"); } },
    { name: "before", type: "string", get description() { return tp("semev_patch_option_before"); } },
    { name: "after", type: "string", get description() { return tp("semev_patch_option_after"); } },
  ],
  async run(ctx) {
    const usage = (code: string, key: string, params: Record<string, string> = {}): number => reportError(ctx, ctx.json, code, t(key, params), t(`${key}_fix`, params), EXIT_USAGE);
    const sub = ctx.args[0];
    if (sub === undefined) return usage("MISSING_SUBCOMMAND", "regressions_missing_subcommand");
    if (!(SUBCOMMANDS as readonly string[]).includes(sub)) return usage("UNKNOWN_SUBCOMMAND", "regressions_unknown_subcommand", { name: sub });
    const workspacePath = path.resolve(str(ctx, "cwd") ?? process.cwd());
    if (!isDirectory(workspacePath)) return usage("BAD_CWD", "regressions_bad_cwd", { path: workspacePath });
    const home = resolveHome();
    const wsId = workspaceId(workspacePath);
    const base = { schemaVersion: 1 as const, status: "OK" as const, tool: "jgates", version: ctx.version, workspace: { id: wsId, path: workspacePath } };
    const manifest = readManifest(workspacePath);
    const incorporatedTool = (ref: string): string | null => {
      const tool = regressionTool(ref);
      return manifest.regressions.some((r) => r.tool === tool) ? tool : null;
    };

    if (sub === "list") {
      if (ctx.args[1] !== undefined) return usage("UNEXPECTED_ARGUMENT", "regressions_unexpected_argument", { name: ctx.args[1] });
      return listInventory(ctx, home, wsId, base, manifest, incorporatedTool);
    }

    if (sub === "copy") return copyProposals(ctx, home, wsId, workspacePath, base);

    const ref = ctx.args[1];
    if (!ref) return usage("MISSING_PROPOSAL", "regressions_missing_proposal");
    if (!REF.test(ref)) return usage("BAD_PROPOSAL", "regressions_bad_proposal", { ref });
    if (ctx.args[2] !== undefined) return usage("UNEXPECTED_ARGUMENT", "regressions_unexpected_argument", { name: ctx.args[2] });

    if (sub === "show") {
      const shown = showProposal(ctx, home, wsId, ref, base, incorporatedTool);
      return shown ?? usage("PROPOSAL_NOT_FOUND", "regressions_refused_proposal_not_found", { ref, detail: ref });
    }

    if (sub === "incorporate" && ctx.options.preview === true) return previewIncorporation(ctx, home, wsId, workspacePath, ref, base);
    if (sub === "export-patch") return exportPatch(ctx, home, wsId, workspacePath, ref, base);
    if (sub === "check-patch") return checkPatchRequested(ctx, home, workspacePath, ref, base);

    if (sub === "incorporate") return approveIncorporation(ctx, home, wsId, workspacePath, ref, base);

    const listed = findProposal(home, wsId, ref);
    if (!listed) return usage("PROPOSAL_NOT_FOUND", "regressions_refused_proposal_not_found", { ref, detail: ref });
    return validateRequested(ctx, home, wsId, workspacePath, listed, base);
  },
};
