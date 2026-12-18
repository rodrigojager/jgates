// Proposal transfer (R2): the text a person pastes into a coding agent about the regression proposals they selected.
// Nothing is sent anywhere and nothing is written: the text is built from the runs' proposals files, the proposal
// inventory (labels, group, finding) and the words of the person's language.
//
// Compact carries, per proposal, its reference, objective, target behaviour, its package (root, framework, import base
// and the four capabilities with their reasons), a scenario's structured fields, evidence labels, why it is relevant (its
// finding and group), the lookup and validation commands, and the sentence that says those commands need the workspace
// the review ran in. Full adds the test body and the packages and fixture files the test imports, for an agent with no
// local evidence. Every field from the repository or a model is untrusted quoted data: it sits between DATA_BEGIN and
// DATA_END, a one-line field is kept on one line, control characters are escaped, and either marker inside a field is
// escaped so nothing ends the data block early. Every field is masked (secrets and personal data) and absolute paths
// of the workspace and of the data folder become relative. A body that masking or escaping changed is listed in
// `redacted`: it is no longer the test that was validated.
//
// A copy is at most TRANSFER_LIMIT_BYTES of UTF-8, markers included. Past it whole proposals are omitted and listed
// with their reason; a body is never cut. A reference that cannot be copied is omitted with its reason too.
import { builtinModules } from "node:module";
import path from "node:path";
import { maskText, strictMaskRules } from "../../adapters/semantic-gate/mask.js";
import { scrub } from "../agent-context/index.js";
import { DATA_BEGIN, DATA_END } from "../semantic/report-text.js";
import { translator } from "../../i18n/index.js";
import { becauseKey, groupOf, labelKey, proposalInventory, unlinkedKey, type InventoryContext, type ProposalInventory, type ProposalItem } from "../semantic-evidence/sections/proposals.js";
import { PROPOSAL_ID_PATTERN, REGRESSIONS_DIR, sha256, type RegressionProposal } from "./proposals.js";
import { CAPABILITY_KEYS, frameworkRecipe } from "./capabilities.js";
import { scenarioEntries, type PortableScenario } from "./scenario.js";

/** The scenario fields that are lists: written one item per line even when they hold one. */
const LIST_FIELDS: ReadonlySet<keyof PortableScenario> = new Set(["steps", "observe", "controls", "paths", "prerequisites"]);

const t = translator("regressions-transfer");
/** The words the inventory shares with the terminal (labels, reasons, groups). */
const te = translator("evidence-proposals");

export type TransferMode = "compact" | "full";
export const TRANSFER_MODES: readonly TransferMode[] = ["compact", "full"];
/** The largest copy, in bytes of UTF-8, markers included. */
export const TRANSFER_LIMIT_BYTES = 60_000;
/** The most references one copy takes. */
export const TRANSFER_MAX_REFS = 50;
/** A proposal reference: "<run ID>/<proposal ID>". */
export const TRANSFER_REF_PATTERN = /^sem_[0-9]{8}T[0-9]{6}Z_[0-9a-f]{8}\/P[0-9]{1,3}$/;

/**
 * Why a reference is not in the copy: not a reference, not listed by its review, its proposals file is not the one the
 * review recorded (changed, invalid, unreadable), its content no longer matches its digest, or the copy would pass
 * the size limit with it.
 */
export type TransferOmission = "bad-reference" | "not-found" | "file-changed" | "file-invalid" | "file-unreadable" | "content-changed" | "over-limit";

export interface ProposalTransfer {
  text: string;
  bytes: number;
  omitted: Array<{ ref: string; reason: TransferOmission }>;
  redacted: string[];
}

/** What a transfer reads: the inventory's context, plus the paths that must never appear in the text. */
export type TransferContext = InventoryContext & Partial<{ home: string }>;

export interface TransferOptions {
  /** The workspace the review ran in: an absolute path to it in any field becomes relative. */
  workspacePath?: string;
}

// ---- escaping and masking -------------------------------------------------------------------------------------------

const MARKER = /<<<\s*JGATES-DATA|JGATES-DATA\s*>>>/gi;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** Either data marker in the text escaped, so the text cannot end or open a data block. */
export const escapeMarkers = (text: string): string => text.replace(MARKER, (m) => m.replace(/JGATES-DATA/i, (word) => word.replace("-", "\\-")));

/** Control characters (but the line feed and the tab) shown as escapes, so nothing in the text acts on a terminal or a page. */
export const escapeControls = (text: string): string => text.replace(CONTROL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** Absolute paths of the workspace and of the data folder made relative (forward and back slashes alike). */
function relativePaths(text: string, roots: readonly { root: string; as: string }[]): string {
  let out = text;
  for (const { root, as } of roots) {
    for (const form of new Set([root, root.replace(/\\/g, "/"), root.replace(/\//g, "\\")])) {
      if (form.length < 2) continue;
      const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`${escaped}(?:[\\\\/])?`, "gi"), as);
    }
  }
  return out;
}

interface Cleaner {
  /** A one-line field: masked, scrubbed, paths made relative, on one line, controls and markers escaped. */
  line(text: string, max?: number): string;
  /** A body: masked, paths made relative, controls and markers escaped; `changed` when any of that changed it. */
  body(text: string): { text: string; changed: boolean };
}

function cleaner(ctx: TransferContext, options: TransferOptions): Cleaner {
  const roots: Array<{ root: string; as: string }> = [];
  if (options.workspacePath) roots.push({ root: path.resolve(options.workspacePath), as: "./" });
  if (ctx.home) roots.push({ root: path.resolve(ctx.home), as: "<jgates-home>/" });
  const mask = (text: string): string => maskText(text, {}, strictMaskRules());
  return {
    line(text, max = 600) {
      const flat = escapeMarkers(escapeControls(scrub(mask(relativePaths(text, roots))).replace(/[\r\n\t]+/g, " "))).replace(/\s+/g, " ").trim();
      return flat.length > max ? `${flat.slice(0, max)}…` : flat;
    },
    body(text) {
      const out = escapeMarkers(escapeControls(mask(relativePaths(text, roots))));
      return { text: out, changed: out !== text };
    },
  };
}

// ---- what a test needs ----------------------------------------------------------------------------------------------

const BUILTINS = new Set(builtinModules.flatMap((m) => [m, m.replace(/^node:/, "")]));

/** The package a bare import names ("@scope/name" or "name"), or null for a relative, absolute, URL or built-in one. */
function packageOf(specifier: string): string | null {
  if (specifier === "" || specifier.startsWith(".") || specifier.startsWith("/") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier)) return null;
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? "");
  return BUILTINS.has(name) ? null : name;
}

/**
 * What a proposed test imports, read from its body: the packages (bare imports that are not built in) and the fixture
 * files (relative imports, workspace-relative, the test living under .jgates/regressions/). A relative import that
 * leaves the workspace is not listed. A pytest test lists its top-level imported modules as packages.
 */
export function testNeeds(proposal: RegressionProposal): { packages: string[]; fixtures: string[] } {
  if (proposal.kind !== "test") return { packages: [], fixtures: [] };
  const packages = new Set<string>();
  const fixtures = new Set<string>();
  if (proposal.runner === "pytest") {
    for (const m of proposal.content.matchAll(/^\s*(?:from\s+([A-Za-z_][\w]*)[\w.]*\s+import\b|import\s+([A-Za-z_][\w]*(?:\s*,\s*[A-Za-z_][\w.]*)*))/gm)) {
      const names = m[1] ? [m[1]] : (m[2] ?? "").split(",").map((n) => n.trim().split(".")[0] ?? "");
      for (const n of names) if (n && n !== "__future__") packages.add(n);
    }
    return { packages: [...packages].sort(), fixtures: [] };
  }
  const specifiers = [
    ...proposal.content.matchAll(/\bimport\s+(?:[^"';]*?\s+from\s+)?["']([^"'\n]+)["']/g),
    ...proposal.content.matchAll(/\bexport\s+[^"';]*?\s+from\s+["']([^"'\n]+)["']/g),
    ...proposal.content.matchAll(/\b(?:import|require)\s*\(\s*["']([^"'\n]+)["']\s*\)/g),
  ].map((m) => m[1] ?? "");
  for (const s of specifiers) {
    if (s.startsWith("./") || s.startsWith("../")) {
      const resolved = path.posix.normalize(path.posix.join(REGRESSIONS_DIR, s));
      if (!resolved.startsWith("../") && resolved !== ".." && !path.posix.isAbsolute(resolved)) fixtures.add(resolved);
      continue;
    }
    const name = packageOf(s);
    if (name) packages.add(name);
  }
  return { packages: [...packages].sort(), fixtures: [...fixtures].sort() };
}

// ---- the text -------------------------------------------------------------------------------------------------------

const bytesOf = (text: string): number => Buffer.byteLength(text, "utf8");

/** The lines of one proposal, inside the data block. */
function proposalLines(item: ProposalItem, proposal: RegressionProposal, inventory: ProposalInventory, ctx: TransferContext, clean: Cleaner, mode: TransferMode, position: string): { lines: string[]; redacted: boolean } {
  const lines: string[] = [];
  const field = (key: string, value: string): void => void lines.push(`${t(`regtransfer_field_${key}`)}: ${value}`);
  lines.push(`### ${t("regtransfer_proposal_heading", { position })}`);
  field("ref", item.ref);
  field("objective", clean.line(proposal.title) || t("regtransfer_untitled"));
  field("target", clean.line(proposal.rationale, 1200) || "-");
  if (proposal.origin.invariant) field("invariant", clean.line(proposal.origin.invariant));
  if (proposal.kind === "test") {
    field("kind", t("regtransfer_kind_test", { runner: proposal.runner }));
    field("file", clean.line(`${REGRESSIONS_DIR}/${proposal.file}`));
    if (proposal.expected.assertion) field("assertion", clean.line(proposal.expected.assertion));
    if (proposal.expected.failure) field("failure", clean.line(proposal.expected.failure));
  } else field("kind", t("regtransfer_kind_scenario"));
  // The package the proposal is about and what JGates can do with it there (capabilities.ts): the correct target,
  // framework and imports travel with every copy.
  const target = proposal.target;
  if (target) {
    field("package", target.packageRoot === "" ? t("regtransfer_package_root") : clean.line(target.packageRoot, 300));
    field("framework", target.framework ? clean.line(frameworkRecipe(target.framework)?.name ?? target.framework, 100) : t("regtransfer_framework_none", { reason: clean.line(target.unsupported ?? "-", 400) }));
    if (target.importBase) field("import_base", clean.line(target.importBase, 300));
    field("capabilities", CAPABILITY_KEYS.map((k) => {
      const name = t(`regtransfer_capability_${k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`);
      return target.capabilities[k] ? t("regtransfer_capability_on", { name }) : t("regtransfer_capability_off", { name, reason: clean.line(target.reasons[k] ?? "-", 300) });
    }).join("; "));
  }
  if (proposal.kind === "scenario" && proposal.scenario) {
    lines.push(t("regtransfer_scenario_title"));
    for (const entry of scenarioEntries(proposal.scenario)) {
      const label = t(`regtransfer_scenario_${entry.field}`);
      if (entry.values.length === 1 && !LIST_FIELDS.has(entry.field)) lines.push(`${label}: ${clean.line(entry.values[0] as string, 800)}`);
      else lines.push(`${label}:`, ...entry.values.map((v, i) => `${entry.field === "steps" ? `${i + 1}.` : "-"} ${clean.line(v, 400)}`));
    }
  }
  const labels = item.labels.map((l) => `${te(labelKey(l))} (${te(becauseKey(item.because[l] ?? "known-origin"))})`);
  field("evidence", labels.join("; "));
  const notProven = item.because["not-proven"];
  if (notProven) field("not_proven", te(becauseKey(notProven)));
  // Why it is relevant: the finding it is about and the group that finding puts it in.
  const group = groupOf(inventory, item.ref);
  const unlinked = inventory.unlinked.find((u) => u.ref === item.ref)?.reason;
  field("group", group ? te(`semev_proposals_group_${group}`) : te(unlinkedKey(unlinked ?? "no-finding")));
  if (item.occurrence) {
    const occurrence = ctx.occurrenceOf(item.occurrence);
    if (occurrence) {
      const where = occurrence.line === null ? occurrence.path : `${occurrence.path}:${occurrence.line}`;
      field("finding", t("regtransfer_finding", { ref: clean.line(occurrence.ref, 200), severity: occurrence.severity, status: occurrence.status, title: clean.line(occurrence.title, 300), where: clean.line(where, 300) }));
    } else field("finding", clean.line(item.occurrence, 200));
  }
  field("lookup", `jgates regressions show ${item.ref}`);
  if (proposal.kind === "test") field("validate", `jgates regressions validate ${item.ref}`);
  let redacted = false;
  if (mode === "full") {
    if (proposal.kind === "test") {
      const needs = testNeeds(proposal);
      field("packages", needs.packages.length > 0 ? needs.packages.map((p) => clean.line(p, 200)).join(", ") : t("regtransfer_none"));
      field("fixtures", needs.fixtures.length > 0 ? needs.fixtures.map((f) => clean.line(f, 300)).join(", ") : t("regtransfer_none"));
      const body = clean.body(proposal.content);
      redacted = body.changed;
      if (redacted) lines.push(t("regtransfer_body_redacted"));
      lines.push(t("regtransfer_body_begin", { file: clean.line(proposal.file) }));
      lines.push(...body.text.replace(/\n$/, "").split("\n"));
      lines.push(t("regtransfer_body_end", { file: clean.line(proposal.file) }));
    } else lines.push(t("regtransfer_no_body"));
  }
  lines.push("");
  return { lines, redacted };
}

/** Why a reference of a run with a proposals file that is not intact is not copied. */
const fileOmission = (state: string): TransferOmission | null => (state === "changed" ? "file-changed" : state === "invalid" ? "file-invalid" : state === "unreadable" ? "file-unreadable" : null);

/**
 * The text of a copy of the proposals `refs` names, in the order given (a repeated reference counts once). `compact`
 * points at the evidence; `full` carries the bodies too. Never longer than TRANSFER_LIMIT_BYTES.
 */
export function proposalTransfer(ctx: TransferContext, refs: readonly string[], mode: TransferMode, options: TransferOptions = {}): ProposalTransfer {
  const clean = cleaner(ctx, options);
  const inventory = proposalInventory(ctx);
  const omitted: ProposalTransfer["omitted"] = [];
  const candidates: Array<{ item: ProposalItem; proposal: RegressionProposal }> = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    if (!TRANSFER_REF_PATTERN.test(ref)) {
      omitted.push({ ref: clean.line(ref, 120), reason: "bad-reference" });
      continue;
    }
    const [runId = "", id = ""] = ref.split("/");
    if (!ctx.runs.some((r) => r.runId === runId) || !PROPOSAL_ID_PATTERN.test(id)) {
      omitted.push({ ref, reason: "not-found" });
      continue;
    }
    const read = ctx.proposalsOf(runId);
    const broken = fileOmission(read.state);
    if (broken) {
      omitted.push({ ref, reason: broken });
      continue;
    }
    const proposal = read.proposals.find((p) => p.id === id);
    const item = inventory.items.find((i) => i.ref === ref);
    if (!proposal || !item) {
      omitted.push({ ref, reason: "not-found" });
      continue;
    }
    if (proposal.kind === "test" && sha256(proposal.content) !== proposal.sha256) {
      omitted.push({ ref, reason: "content-changed" });
      continue;
    }
    candidates.push({ item, proposal });
  }

  const header = [
    `# ${t(mode === "full" ? "regtransfer_title_full" : "regtransfer_title_compact")}`,
    "",
    t("regtransfer_rule_data", { begin: DATA_BEGIN, end: DATA_END }),
    t("regtransfer_rule_fix"),
    t("regtransfer_rule_workspace"),
    t(mode === "full" ? "regtransfer_rule_full" : "regtransfer_rule_compact"),
    "",
    DATA_BEGIN,
  ];
  const footer = (out: ProposalTransfer["omitted"]): string[] => {
    const lines = [DATA_END];
    if (out.length > 0) {
      lines.push("", `## ${t("regtransfer_omitted_title", { count: out.length })}`);
      for (const o of out) lines.push(`- ${escapeMarkers(o.ref)}: ${t(`regtransfer_omitted_${o.reason.replace(/-/g, "_")}`)}`);
      if (out.some((o) => o.reason === "over-limit")) lines.push(t("regtransfer_smaller_selection", { limit: TRANSFER_LIMIT_BYTES }));
    }
    return lines;
  };
  const join = (lines: string[]): string => `${lines.join("\n")}\n`;

  // Greedy, in the order asked: a proposal goes in when the text, with every proposal still to decide counted as
  // omitted, stays within the limit. The omissions section only shrinks as later proposals go in, so the final text
  // is never longer than the last text checked.
  const body: string[] = [];
  const redacted: string[] = [];
  const overLimit: ProposalTransfer["omitted"] = [];
  const blocks = candidates.map((c, i) => ({ ...c, ...proposalLines(c.item, c.proposal, inventory, ctx, clean, mode, `${i + 1}/${candidates.length}`) }));
  blocks.forEach((block, i) => {
    const rest = blocks.slice(i + 1).map((b) => ({ ref: b.item.ref, reason: "over-limit" as const }));
    const tentative = join([...header, ...body, ...block.lines, ...footer([...omitted, ...overLimit, ...rest])]);
    if (bytesOf(tentative) > TRANSFER_LIMIT_BYTES) {
      overLimit.push({ ref: block.item.ref, reason: "over-limit" });
      return;
    }
    body.push(...block.lines);
    if (block.redacted) redacted.push(block.item.ref);
  });
  const allOmitted = [...omitted, ...overLimit];
  if (body.length === 0) body.push(t("regtransfer_nothing"), "");
  const text = join([...header, ...body, ...footer(allOmitted)]);
  return { text, bytes: bytesOf(text), omitted: allOmitted, redacted };
}
