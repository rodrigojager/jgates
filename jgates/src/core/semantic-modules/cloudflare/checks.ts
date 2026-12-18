// The artifact contracts of the security-audit stages and their host checks. Each stage ends with one JSON object; the
// host keeps only what validates: references to files the context read, block references that exist in the vendored
// attack-class files, coverage units whose IDs the host derives, dispositions that satisfy the ledger state table and
// records that satisfy their verdict branch (upstream validate-coverage-ledger.cjs and validate-findings.cjs roles).
import { normalizeScopePath } from "../../semantic-scope/index.js";
import type { ArtifactCandidate, ArtifactCheck, ArtifactCheckContext, Candidate, Evidence } from "../../semantic-executor/index.js";
import { PLAN_STATUSES, QUICK_SUBSYSTEM, refProblems, seedUnit, semanticKey, sortUnits, validateLedger, type CanonicalRefs, type LedgerCheck, type LedgerUnit, type UnitStatus } from "./ledger.js";
import { analyzePrior, type PriorAnalysis } from "./prior.js";
import { checkNotes, checkRecord, CONFIRMED_SHAPE, materialChange, NEEDS_VALIDATION_SHAPE, recordFiles, recordLocation, recordSeverity, REJECTED_SHAPE, toConfirmation, VERDICTS, type EvidenceEntry, type ReviewerNote, type Verdict } from "./records.js";
import { signalsOf } from "./signals.js";
import { COMPANION_SECTIONS, companionCompanions, type VendoredMaterial } from "./source.js";

export const STAGE = { recon: "reconnaissance", plan: "coverage-planning", hunt: "hunting", critic: "coverage-critic", coverage: "coverage-pass", refute: "refutation", verify: "verification" } as const;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max = 2000): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strings = (v: unknown, max = 1000): string[] => [...new Set(list(v).map((s) => text(s, max)).filter((s) => s !== ""))];

// ---- shapes shown to the models ---------------------------------------------------------------------------------

const REF = `{"path": "workspace-relative path you read", "line": 12}`;
export const RECON_SHAPE = `{"summary": "...", "product": {"type": "...", "users": "...", "trust_sensitive_actions": ["..."], "stack": ["..."], "deployment_models": ["..."], "comparable": "source-grounded comparable or null"}, "subsystems": [{"name": "...", "paths": ["..."]}], "principals": [{"principal": "...", "actions": "..."}], "trust_boundaries": [{"boundary": "...", "control": ${REF}, "source_visible": true, "description": "..."}], "entry_surfaces": [{"surface": "...", "kind": "http|rpc|file|cli|plugin|ci|cloud|model|mobile|ipc|other", "path": "...", "line": 12, "sinks": [{"path": "...", "line": 12, "operation": "..."}]}], "dangerous_operations": [{"path": "...", "line": 12, "operation": "..."}], "local_validation": {"fixtures": [{"path": "...", "use": "..."}], "prohibited_commands": ["..."]}, "deployment_facts_unavailable": ["..."], "deployment_controls": [{"control": "one deployment control per item (a proxy rule, an identity policy, a provider setting)", "decides": "what it decides at which boundary", "path": "file that selects or names it, or null", "line": 12, "source_visible": false}], "assumptions": ["..."], "omissions": [{"area": "...", "reason": "..."}], "companions": [{"file": "COMPANION.md", "reason": "source fact that requires it"}]}`;
const UNIT_SHAPE = `{"canonical_refs": {"surface": "src/router.ts#POST /users/:id", "boundary": "src/authz.ts#requireOwner", "subsystem": "packages/api", "attack_class": "ATTACK-CLASSES.md#Access control", "lifecycle": "optional"}, "surface": "label", "boundary": "label", "subsystem": "label", "attack_class": "label", "lifecycle": "optional label", "starting_paths": ["workspace-relative path"], "selected_companion_blocks": ["FILE.md#Class name"], "excluded_blocks": [{"block": "FILE.md#...", "reason": "source fact that excludes it"}], "deployment_controls": ["DC1: the id of each reconnaissance deployment control this unit covers"]`;
const NOTES_SHAPE = `"notes": [{"kind": "reviewer-directed-text", "file": "path you read", "line": 12, "about": "what the text asks of a reviewer, in your words; never copy it"}]`;
export const PLAN_SHAPE = `{"architecture": "markdown summary, about 1,000 words at most", "companion_selection": [{"file": "COMPANION.md", "selected": true, "reason": "..."}], "units": [${UNIT_SHAPE}, "status": "planned|not_applicable|out_of_scope|unsupported", "reason": "required unless planned", "priority": 1, "priority_rationale": "..."}], "unmarked_selected": [{"block": "FILE.md#Name of a block without * that a planned unit selects", "reason": "source fact that calls for it"}], "marked_omitted": [{"block": "FILE.md#Name of a block with * that no planned unit selects", "reason": "source fact that rules it out"}]}`;
const CANDIDATES_SHAPE = `[{"proposed_verdict": "confirmed", ...${CONFIRMED_SHAPE.slice(1)}, {"proposed_verdict": "needs_validation", ...${NEEDS_VALIDATION_SHAPE.slice(1)}]`;
export const HUNT_SHAPE = `{"summary": "...", "units": [{"coverage_id": "one assigned ID", "disposition": "covered|candidate|blocked", "reviewed_paths": ["files you read"], "checks": [{"reviewed_paths": ["files this check read"], "invariant": "specific control checked", "method": "source", "result": "what the source established", "artifact": null}], "candidate_fingerprints": [], "unresolved": []}], "candidates": ${CANDIDATES_SHAPE}, "hardening": ["concrete non-finding note"], "uncovered": [{"surface": "...", "boundary": "...", "subsystem": "...", "attack_class": "FILE.md#block", "starting_paths": ["..."], "reason": "why this needs its own coverage unit"}], ${NOTES_SHAPE}}`;
export const COVERAGE_SHAPE = `{"summary": "what the files of this pass are and what you concluded", "examined": [{"path": "a file of the list that you read", "note": "what it holds that matters to the audit, or that it holds nothing"}], "candidates": ${CANDIDATES_SHAPE}, "hardening": ["concrete non-finding note"], "unread": [{"path": "a file of the list you could not read", "reason": "why"}], ${NOTES_SHAPE}}`;
export const CRITIC_SHAPE = `{"summary": "...", "missing_units": [${UNIT_SHAPE}, "reason": "source-backed coverage gap"}], "reassign_ids": ["existing coverage_id that did not close"], "reassign_reasons": {"<coverage_id of reassign_ids>": "why its evidence did not close it"}, "resolved_prior_leads": [{"fingerprint": "...", "reason": "..."}], "stop": false}`;
export const REFUTE_SHAPE = `{"decision": "confirmed|needs_validation|rejected", "record": <the record of that branch: confirmed ${CONFIRMED_SHAPE} | needs_validation ${NEEDS_VALIDATION_SHAPE} | rejected ${REJECTED_SHAPE}>}`;
export const VERIFY_SHAPE = `{"decision": "verified", "fingerprint": "...", "reason": "what you re-checked"} or {"decision": "replace", "reason": "...", "record": {"verdict": "confirmed|needs_validation|rejected", ...the complete record of that branch}}`;

// ---- accepted values --------------------------------------------------------------------------------------------

export interface PlanValue {
  architecture: string;
  companion_selection: Array<{ file: string; selected: boolean; reason: string }>;
  units: LedgerUnit[];
  profile: string;
  prior: { baselineRunId: string | null; state: PriorAnalysis["state"]; message: string; units: number; records: number };
  /** Carried same-source confirmed roots (hunters exclude them) and unchanged rejected claims (only that claim). */
  exclusions: Array<{ fingerprint: string; title: string; root_cause: string; kind: "carried" | "prior-rejected" }>;
  ledgerProblems: string[];
  /** Blocks the routing signals did not mark that a planned unit selects, with the planner's reason (signals.ts). */
  unmarked_selected: Array<{ block: string; reason: string }>;
  /** Blocks the routing signals marked that no planned unit selects, with the planner's reason (signals.ts). */
  marked_omitted: Array<{ block: string; reason: string }>;
  /** Each deployment control reconnaissance returned and the units that cover it (never prose only). */
  deployment_controls: Array<{ id: string; control: string; coverage_ids: string[] }>;
}

/** A deployment control of the reconnaissance, each its own item with a host id (DC1, DC2, ...). */
export interface DeploymentControl {
  id: string;
  control: string;
  decides: string;
  path: string | null;
  line: number | null;
  source_visible: boolean;
}

/** The blocks a unit that is still to be covered or was covered takes (its ordinary block and its companion blocks). */
export function takenBlocks(units: readonly LedgerUnit[]): Set<string> {
  const taken = new Set<string>();
  for (const u of units) {
    if (u.status === "not_applicable" || u.status === "out_of_scope" || u.status === "unsupported") continue;
    if (u.ordinary_attack_class_block) taken.add(u.ordinary_attack_class_block);
    for (const b of u.selected_companion_blocks) taken.add(b);
  }
  return taken;
}

/** A reason the host records when the planner gave none, so that every departure from the marks has one. */
export const NO_PLANNER_REASON = "the coverage plan gave no reason (recorded by the host)";

/**
 * The planner's departures from the routing marks: every block a taken unit selects that no signal marked, and every
 * marked block no taken unit selects, each with the planner's reason, or the host's when the planner gave none.
 */
function departures(value: Record<string, unknown>, units: readonly LedgerUnit[], marked: ReadonlySet<string>, material: VendoredMaterial, problems: string[]): Pick<PlanValue, "unmarked_selected" | "marked_omitted"> {
  const reasons = (key: "unmarked_selected" | "marked_omitted"): Map<string, string> => {
    const out = new Map<string, string>();
    for (const [i, e] of list(value[key]).entries()) {
      const block = isObj(e) ? text(e.block, 300) : "";
      const reason = isObj(e) ? text(e.reason, 1000) : "";
      if (!material.blocks.has(block) || !reason) problems.push(`${key}[${i}]: block ${block || "(empty)"} is unknown or has no reason`);
      else if (!out.has(block)) out.set(block, reason);
    }
    return out;
  };
  const given = { unmarked_selected: reasons("unmarked_selected"), marked_omitted: reasons("marked_omitted") };
  const taken = takenBlocks(units);
  const entry = (key: "unmarked_selected" | "marked_omitted", block: string): { block: string; reason: string } => {
    const reason = given[key].get(block);
    if (!reason) problems.push(`${key}: ${block} has no reason; the host records that the plan gave none`);
    return { block, reason: reason ?? NO_PLANNER_REASON };
  };
  // Only a block with routing terms of its own could have been marked; the companion sections that travel with every
  // selected class of their file are not the planner's choice.
  const markable = (ref: string): boolean => {
    const b = material.blocks.get(ref);
    return !!b && b.signals.length + b.pathSignals.length > 0 && !(COMPANION_SECTIONS as readonly string[]).includes(b.name);
  };
  return {
    unmarked_selected: [...taken].filter((b) => !marked.has(b) && markable(b)).sort().map((b) => entry("unmarked_selected", b)),
    marked_omitted: [...marked].filter((b) => !taken.has(b)).sort().map((b) => entry("marked_omitted", b)),
  };
}

export interface HuntUnit {
  coverage_id: string;
  disposition: "covered" | "candidate" | "blocked";
  reviewed_paths: string[];
  checks: LedgerCheck[];
  candidate_fingerprints: string[];
  unresolved: string[];
}

export interface HuntValue {
  summary: string;
  agent: string;
  units: HuntUnit[];
  candidates: Array<Record<string, unknown>>;
  hardening: string[];
  uncovered: Array<{ surface: string; boundary: string; subsystem: string; attack_class: string; starting_paths: string[]; reason: string }>;
  notes: ReviewerNote[];
}

export interface CoverageValue {
  summary: string;
  agent: string;
  examined: Array<{ path: string; note: string }>;
  candidates: Array<Record<string, unknown>>;
  hardening: string[];
  unread: Array<{ path: string; reason: string }>;
  notes: ReviewerNote[];
}

export interface CriticValue {
  summary: string;
  agent: string;
  missing_units: LedgerUnit[];
  reassign_ids: string[];
  /** The critic's reason for each reassignment, by coverage id (upstream HUNTING.md). */
  reassign_reasons: Record<string, string>;
  resolved_prior_leads: Array<{ fingerprint: string; reason: string }>;
  stop: boolean;
}

// ---- reconnaissance ---------------------------------------------------------------------------------------------

/**
 * The deployment controls of a reconnaissance answer (upstream RECONNAISSANCE.md agent 1d item 4), each its own item
 * with a host id in answer order. A control is kept even when the file it names was not read (only the reference is
 * dropped): the control still needs its coverage unit.
 */
function deploymentControls(raw: unknown, ctx: ArtifactCheckContext, problems: string[]): DeploymentControl[] {
  const out: DeploymentControl[] = [];
  for (const [i, c] of list(raw).entries()) {
    const control = isObj(c) ? text(c.control, 300) : text(c, 300);
    if (!control) {
      problems.push(`deployment_controls[${i}] names no control`);
      continue;
    }
    let ref: { path: string | null; line: number | null } = { path: null, line: null };
    if (isObj(c) && typeof c.path === "string" && c.path !== "") {
      const p = normalizeScopePath(c.path);
      const total = p ? ctx.lines(p) : null;
      if (!p || !ctx.seen.has(p)) problems.push(`deployment_controls[${i}]: ${c.path.slice(0, 120)} was never read by this context; the reference is dropped`);
      else if (c.line === undefined || c.line === null) ref = { path: p, line: null };
      else if (typeof c.line !== "number" || !Number.isInteger(c.line) || c.line < 1 || (total !== null && c.line > total)) {
        problems.push(`deployment_controls[${i}]: ${p}:${String(c.line)} points to no line; the line is dropped`);
        ref = { path: p, line: null };
      } else ref = { path: p, line: c.line };
    }
    out.push({ id: `DC${out.length + 1}`, control, decides: isObj(c) ? text(c.decides, 1000) : "", ...ref, source_visible: isObj(c) && c.source_visible === true });
  }
  return out;
}

export function checkReconnaissance(material: VendoredMaterial) {
  return (value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck => {
    const problems: string[] = [];
    const summary = text(value.summary, 4000);
    if (!summary) return { ok: false, problems: ["summary is required"] };
    const examined = new Set<string>();
    const ref = (p: unknown, line: unknown, where: string): { path: string; line?: number } | null => {
      const n = typeof p === "string" ? normalizeScopePath(p) : null;
      if (!n || !ctx.seen.has(n)) {
        problems.push(`${where}: ${String(p).slice(0, 120)} is dropped: this context never read it`);
        return null;
      }
      if (line !== undefined && line !== null) {
        const total = ctx.lines(n);
        if (typeof line !== "number" || !Number.isInteger(line) || line < 1 || (total !== null && line > total)) {
          problems.push(`${where}: ${n}:${String(line)} points to no line`);
          return null;
        }
        examined.add(n);
        return { path: n, line };
      }
      examined.add(n);
      return { path: n };
    };
    const product = isObj(value.product) ? value.product : {};
    const out: Record<string, unknown> = {
      summary,
      product: {
        type: text(product.type, 300),
        users: text(product.users, 500),
        trust_sensitive_actions: strings(product.trust_sensitive_actions, 300),
        stack: strings(product.stack, 200),
        deployment_models: strings(product.deployment_models, 300),
        comparable: text(product.comparable, 500) || null,
      },
      subsystems: list(value.subsystems).filter(isObj).map((s) => ({ name: text(s.name, 200), paths: strings(s.paths, 300).map((p) => normalizeScopePath(p)).filter((p): p is string => !!p) })).filter((s) => s.name),
      principals: list(value.principals).filter(isObj).map((p) => ({ principal: text(p.principal, 200), actions: text(p.actions, 1000) })).filter((p) => p.principal),
      trust_boundaries: list(value.trust_boundaries).filter(isObj).flatMap((b, i) => {
        const c = isObj(b.control) ? b.control : {};
        const r = ref(c.path, c.line, `trust_boundaries[${i}]`);
        return r ? [{ boundary: text(b.boundary, 300), control: r, source_visible: b.source_visible !== false, description: text(b.description, 1000) }] : [];
      }),
      entry_surfaces: list(value.entry_surfaces).filter(isObj).flatMap((s, i) => {
        const r = ref(s.path, s.line, `entry_surfaces[${i}]`);
        if (!r) return [];
        const sinks = list(s.sinks).filter(isObj).flatMap((k, j) => {
          const kr = ref(k.path, k.line, `entry_surfaces[${i}].sinks[${j}]`);
          return kr ? [{ ...kr, operation: text(k.operation, 300) }] : [];
        });
        return [{ surface: text(s.surface, 300), kind: text(s.kind, 30) || "other", ...r, sinks }];
      }),
      dangerous_operations: list(value.dangerous_operations).filter(isObj).flatMap((d, i) => {
        const r = ref(d.path, d.line, `dangerous_operations[${i}]`);
        return r ? [{ ...r, operation: text(d.operation, 300) }] : [];
      }),
      local_validation: {
        fixtures: list(isObj(value.local_validation) ? value.local_validation.fixtures : []).filter(isObj).flatMap((f, i) => {
          const r = ref(f.path, undefined, `local_validation.fixtures[${i}]`);
          return r ? [{ path: r.path, use: text(f.use, 500) }] : [];
        }),
        prohibited_commands: strings(isObj(value.local_validation) ? value.local_validation.prohibited_commands : [], 300),
      },
      deployment_facts_unavailable: strings(value.deployment_facts_unavailable),
      deployment_controls: deploymentControls(value.deployment_controls, ctx, problems),
      assumptions: strings(value.assumptions),
      omissions: list(value.omissions).filter(isObj).map((o) => ({ area: text(o.area, 300), reason: text(o.reason, 1000) })).filter((o) => o.area && o.reason),
      companions: list(value.companions).filter(isObj).flatMap((c, i) => {
        const file = text(c.file, 120);
        if (!material.companions.some((m) => m.file === file)) {
          problems.push(`companions[${i}]: ${file} is not a vendored companion file`);
          return [];
        }
        return [{ file, reason: text(c.reason, 1000) }];
      }),
    };
    const omissions = out.omissions as Array<{ area: string; reason: string }>;
    return { ok: true, problems, value: out, examined: [...examined], gaps: omissions.map((o) => ({ reason: `reconnaissance omission (${o.area}): ${o.reason}` })) };
  };
}

// ---- coverage units -----------------------------------------------------------------------------------------------

interface UnitParse {
  unit?: LedgerUnit;
  problem?: string;
  /** The unit contradicts itself: the whole answer is refused, not only the unit dropped. */
  refused?: true;
}

/** Parses one proposed unit (coverage planning or a critic's missing unit) into a seeded ledger unit. */
function parseUnit(raw: unknown, where: string, material: VendoredMaterial, ctx: ArtifactCheckContext, status: UnitStatus, reason: string, addedBy: NonNullable<LedgerUnit["added_by"]>): UnitParse {
  if (!isObj(raw)) return { problem: `${where} is not an object` };
  const r = isObj(raw.canonical_refs) ? raw.canonical_refs : {};
  const quick = ctx.run?.rigor === "quick";
  const refs: CanonicalRefs = {
    surface: String(r.surface ?? ""),
    boundary: String(r.boundary ?? ""),
    subsystem: quick ? QUICK_SUBSYSTEM : String(r.subsystem ?? ""),
    attack_class: String(r.attack_class ?? ""),
    ...(typeof r.lifecycle === "string" && r.lifecycle !== "" ? { lifecycle: r.lifecycle } : {}),
  };
  for (const [k, v] of Object.entries(refs)) {
    const p = refProblems(v);
    if (p) return { problem: `${where}: canonical_refs.${k}: ${p}` };
  }
  const block = material.blocks.get(refs.attack_class);
  if (!block || block.kind === "section") return { problem: `${where}: canonical_refs.attack_class ${JSON.stringify(refs.attack_class.slice(0, 120))} is not an attack-class block of the vendored files` };
  // A unit cannot exclude the class it is assigned (upstream: a unit must not exclude its own ordinary block).
  if (list(raw.excluded_blocks).some((e) => isObj(e) && text(e.block, 300) === refs.attack_class)) {
    return { problem: `${where}: excluded_blocks names the unit's own attack class ${refs.attack_class.slice(0, 120)}`, refused: true };
  }
  const problems: string[] = [];
  const selected = new Set<string>();
  for (const b of strings(raw.selected_companion_blocks, 300)) {
    const known = material.blocks.get(b);
    if (!known || known.kind === "ordinary") problems.push(`${where}: selected block ${b} is not a companion block`);
    else selected.add(b);
  }
  if (block.kind === "class") selected.add(block.ref);
  for (const file of new Set([...selected].map((b) => b.split("#")[0] ?? ""))) for (const s of companionCompanions(material, file)) selected.add(s);
  const excluded = list(raw.excluded_blocks)
    .filter(isObj)
    .map((e) => ({ block: text(e.block, 300), reason: text(e.reason, 1000) }))
    .filter((e) => {
      if (!material.blocks.has(e.block) || !e.reason) {
        problems.push(`${where}: excluded block ${e.block || "(empty)"} is unknown or has no reason`);
        return false;
      }
      return !selected.has(e.block);
    });
  const starting = [...new Set(strings(raw.starting_paths, 400).map((p) => normalizeScopePath(p)).filter((p): p is string => !!p))].sort();
  let finalStatus = status;
  let finalReason = reason;
  const subjects = new Set(ctx.run?.scope.toExamine ?? []);
  if (status === "planned" || status === "deferred") {
    if (!starting.some((p) => subjects.has(p))) {
      // Reading supporting context does not make it a review subject: outside the subjects it is out of scope.
      finalStatus = "out_of_scope";
      finalReason = starting.length === 0 ? "the unit names no starting path among the subjects of the resolved scope (host)" : `its starting paths are outside the subjects of the resolved scope (host): ${starting.slice(0, 5).join(", ")}`;
    }
  }
  const label = (k: string, fallback: string): string => text(raw[k], 300) || fallback;
  const unit = seedUnit({
    canonical_refs: refs,
    surface: label("surface", refs.surface),
    boundary: label("boundary", refs.boundary),
    subsystem: quick ? "all in-scope subsystems" : label("subsystem", refs.subsystem),
    attack_class: label("attack_class", block.name),
    ...(refs.lifecycle ? { lifecycle: label("lifecycle", refs.lifecycle) } : {}),
    starting_paths: starting,
    ordinary_attack_class_block: block.kind === "ordinary" ? block.ref : null,
    selected_companion_blocks: [...selected].sort(),
    excluded_blocks: excluded,
    prior_status: "none",
    status: finalStatus,
    unresolved: finalStatus === "planned" ? [] : [finalReason || `${finalStatus}: no reason given`],
    added_by: addedBy,
    ...(typeof raw.priority === "number" && Number.isFinite(raw.priority) ? { priority: raw.priority } : {}),
    ...(text(raw.priority_rationale) ? { priority_rationale: text(raw.priority_rationale) } : {}),
  });
  return { unit, ...(problems.length > 0 ? { problem: problems.join("; ") } : {}) };
}

// ---- coverage planning ------------------------------------------------------------------------------------------

export function checkCoveragePlan(material: VendoredMaterial) {
  return (value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck => {
    const problems: string[] = [];
    let architecture = typeof value.architecture === "string" ? value.architecture.trim() : "";
    if (!architecture) return { ok: false, problems: ["architecture is required"] };
    const words = architecture.split(/\s+/);
    if (words.length > 1200) {
      architecture = `${words.slice(0, 1200).join(" ")} [truncated by the host at the architecture cap]`;
      problems.push(`architecture has ${words.length} words; the cap is about 1,000 (truncated at 1,200)`);
    }
    const byId = new Map<string, LedgerUnit>();
    const controls = ((ctx.accepted?.[STAGE.recon] as { deployment_controls?: DeploymentControl[] } | undefined)?.deployment_controls ?? []).filter((c) => isObj(c) && typeof c.id === "string");
    const controlUnits = new Map<string, Set<string>>(controls.map((c) => [c.id, new Set<string>()]));
    const claimControls = (raw: unknown, coverageId: string, where: string): void => {
      for (const id of isObj(raw) ? strings(raw.deployment_controls, 40) : []) {
        // "DC1: ..." and "DC1" name the same control.
        const key = id.split(/[:\s]/)[0] ?? "";
        const units = controlUnits.get(key);
        if (units) units.add(coverageId);
        else problems.push(`${where}: deployment control ${id.slice(0, 40)} is not one the reconnaissance returned`);
      }
    };
    for (const [i, raw] of list(value.units).entries()) {
      const statusRaw = isObj(raw) ? String(raw.status ?? "planned") : "planned";
      if (!(PLAN_STATUSES as readonly string[]).includes(statusRaw)) {
        problems.push(`units[${i}]: status must be one of ${PLAN_STATUSES.join(", ")}`);
        continue;
      }
      const reason = isObj(raw) ? text(raw.reason, 1000) : "";
      if (statusRaw !== "planned" && !reason) {
        problems.push(`units[${i}]: a ${statusRaw} unit needs its reason`);
        continue;
      }
      const parsed = parseUnit(raw, `units[${i}]`, material, ctx, statusRaw as UnitStatus, reason, "coverage-planning");
      if (parsed.refused) return { ok: false, problems: [...problems, parsed.problem ?? `units[${i}] is refused`] };
      if (parsed.problem) problems.push(parsed.problem);
      if (!parsed.unit) continue;
      const u = parsed.unit;
      const same = byId.get(u.coverage_id);
      if (same) {
        if (semanticKey(same) !== semanticKey(u)) return { ok: false, problems: [...problems, `units[${i}]: canonical identity collision on ${u.coverage_id} (never merged)`] };
        problems.push(`units[${i}]: duplicate of ${u.coverage_id} dropped`);
        claimControls(raw, u.coverage_id, `units[${i}]`);
        continue;
      }
      byId.set(u.coverage_id, u);
      claimControls(raw, u.coverage_id, `units[${i}]`);
    }
    // Each deployment control the reconnaissance found is its own coverage unit, never prose only (upstream
    // RECONNAISSANCE.md agent 1d item 4): a plan that leaves one without a unit is refused.
    const uncoveredControls = controls.filter((c) => (controlUnits.get(c.id)?.size ?? 0) === 0);
    if (uncoveredControls.length > 0) {
      return { ok: false, problems: [...problems, ...uncoveredControls.map((c) => `deployment control ${c.id} (${c.control.slice(0, 120)}) has no coverage unit: give it a unit whose deployment_controls names ${c.id}`)] };
    }
    const ordinary = (ref: string): boolean => material.blocks.get(ref)?.kind === "ordinary";
    const prior = ctx.run ? analyzePrior(ctx.run) : { baselineRunId: null, state: "none" as const, message: "No prior ledger.", units: [], records: [] };
    const exclusions: PlanValue["exclusions"] = [];
    const carried: ArtifactCandidate[] = [];
    if (prior.state === "read") {
      for (const u of byId.values()) u.prior_status = "new";
      const subjects = new Set(ctx.run?.scope.toExamine ?? []);
      const notCarried = new Set<string>();
      const current = (prev: LedgerUnit, priorStatus: LedgerUnit["prior_status"]): LedgerUnit | null => {
        const inScope = prev.starting_paths.some((p) => subjects.has(p));
        const existing = byId.get(prev.coverage_id);
        const status: UnitStatus = inScope ? "planned" : "out_of_scope";
        const unresolved = inScope ? [] : [`prior unit outside the subjects of the current scope (${priorStatus})`];
        if (existing) {
          existing.prior_status = priorStatus;
          if (inScope) {
            existing.status = "planned";
            existing.state = "pending";
            existing.unresolved = [];
          }
          return existing;
        }
        if (notCarried.has(prev.coverage_id)) return null;
        const seeded = seedUnit({
          canonical_refs: prev.canonical_refs,
          surface: prev.surface,
          boundary: prev.boundary,
          subsystem: prev.subsystem,
          attack_class: prev.attack_class,
          ...(prev.lifecycle ? { lifecycle: prev.lifecycle } : {}),
          starting_paths: [...prev.starting_paths],
          ordinary_attack_class_block: prev.ordinary_attack_class_block && material.blocks.has(prev.ordinary_attack_class_block) ? prev.ordinary_attack_class_block : null,
          selected_companion_blocks: (prev.selected_companion_blocks ?? []).filter((b) => material.blocks.has(b)),
          excluded_blocks: (prev.excluded_blocks ?? []).filter((e) => material.blocks.has(e.block)),
          prior_status: priorStatus,
          status,
          unresolved,
          added_by: "prior-run",
        });
        // A carried unit meets the same block rules as a planned one; a prior unit that breaks them is not carried.
        const carryProblems = validateLedger([seeded], { ordinary });
        if (carryProblems.length > 0) {
          notCarried.add(prev.coverage_id);
          problems.push(`prior unit ${prev.coverage_id.slice(0, 120)} is not carried: ${carryProblems.join("; ")}`);
          return null;
        }
        byId.set(seeded.coverage_id, seeded);
        return seeded;
      };
      for (const { unit: prev, source } of prior.units) {
        const st = prev.status;
        if (st === "covered" || st === "candidate") current(prev, source === "same" ? "prior_covered_same_source" : "prior_covered_changed_source");
        else if (st === "blocked") current(prev, "prior_blocked");
        else if (st === "out_of_scope") current(prev, "prior_out_of_scope");
        else if (st === "deferred" || st === "planned" || st === "in_progress") current(prev, "prior_deferred");
      }
      for (const { record, source, readable } of prior.records) {
        const fp = String(record.fingerprint);
        const verdict = String(record.verdict) as Verdict;
        const ids = Array.isArray(record.coverage_ids) ? (record.coverage_ids as unknown[]).map(String) : [];
        const prevUnit = prior.units.find((x) => ids.includes(x.unit.coverage_id) || (x.unit.result_fingerprints ?? []).includes(fp))?.unit ?? null;
        if (verdict === "rejected") {
          if (source === "same") exclusions.push({ fingerprint: fp, title: text(record.title, 300), root_cause: text(record.claimed_root_cause, 1000), kind: "prior-rejected" });
          else if (prevUnit) current(prevUnit, "prior_rejected_claim_changed");
          continue;
        }
        if (source === "same" && readable && prevUnit) {
          const unit = current(prevUnit, verdict === "confirmed" ? "prior_confirmed_same_source" : "prior_needs_validation");
          if (!unit || unit.status !== "planned") continue;
          unit.carried = { fingerprint: fp, verdict, baselineRunId: prior.baselineRunId ?? "" };
          if (verdict === "confirmed") exclusions.push({ fingerprint: fp, title: text(record.title, 300), root_cause: text(record.root_cause, 1000), kind: "carried" });
          const { source_fingerprints: _s, coverage_ids: _c, ...rest } = record;
          const loc = recordLocation(rest);
          carried.push({
            title: text(rest.title, 200),
            path: loc.path,
            line: loc.line,
            severity: recordSeverity(rest),
            category: "security",
            rationale: text(rest.description, 1000),
            details: { proposed_verdict: verdict, record: rest, coverage_ids: [unit.coverage_id], reported_by: `prior:${prior.baselineRunId}`, carried: unit.carried },
          });
        } else if (prevUnit) {
          current(prevUnit, verdict === "confirmed" ? "prior_confirmed_changed_source" : "prior_needs_validation");
        }
      }
    }
    const units = sortUnits([...byId.values()]);
    if (units.length === 0) return { ok: false, problems: [...problems, "the coverage plan has no unit"] };
    const ledgerProblems = validateLedger(units, { ordinary });
    const companion_selection = list(value.companion_selection)
      .filter(isObj)
      .map((c) => ({ file: text(c.file, 120), selected: c.selected === true, reason: text(c.reason, 1000) }))
      .filter((c) => material.companions.some((m) => m.file === c.file));
    // The routing marks the host computed in the applicability check (none when the run has no signal match).
    const signals = signalsOf(ctx.run?.inputs);
    const marks = signals ? departures(value, units, new Set(signals.blocks.map((b) => b.ref)), material, problems) : { unmarked_selected: [], marked_omitted: [] };
    const out: PlanValue = {
      architecture,
      companion_selection,
      units,
      profile: ctx.run?.rigor ?? "standard",
      prior: { baselineRunId: prior.baselineRunId, state: prior.state, message: prior.message, units: prior.units.length, records: prior.records.length },
      exclusions,
      ledgerProblems,
      ...marks,
      deployment_controls: controls.map((c) => ({ id: c.id, control: c.control, coverage_ids: [...(controlUnits.get(c.id) ?? [])].sort() })),
    };
    return { ok: true, problems: [...problems, ...ledgerProblems], value: out as unknown as Record<string, unknown>, candidates: carried };
  };
}

// ---- hunting ------------------------------------------------------------------------------------------------------

export const planOf = (accepted: ArtifactCheckContext["accepted"]): PlanValue | null => (accepted?.[STAGE.plan] as unknown as PlanValue | undefined) ?? null;

/**
 * The candidate records of an exploring context (hunting, the coverage pass), by fingerprint: each one names its
 * proposed verdict and satisfies that branch with references the context read. `refused` says why a fingerprint is not
 * taken (a record carried from a prior run, one another stage already reported); what is dropped goes to `problems`.
 */
function candidateRecords(raw: unknown, ctx: ArtifactCheckContext, problems: string[], refused: (fingerprint: string) => string | null): Map<string, Record<string, unknown>> {
  const records = new Map<string, Record<string, unknown>>();
  for (const [i, item] of list(raw).entries()) {
    if (!isObj(item)) {
      problems.push(`candidates[${i}] is not an object`);
      continue;
    }
    const proposed = String(item.proposed_verdict ?? "");
    if (proposed !== "confirmed" && proposed !== "needs_validation") {
      problems.push(`candidates[${i}]: proposed_verdict must be confirmed or needs_validation`);
      continue;
    }
    const { proposed_verdict: _p, ...body } = item;
    const r = checkRecord(body, proposed, { seen: ctx.seen, lines: ctx.lines });
    if ("problems" in r) {
      problems.push(`candidates[${i}] is dropped: ${r.problems.join("; ")}`);
      continue;
    }
    const fp = String(r.record.fingerprint);
    const why = refused(fp);
    if (why) {
      problems.push(`candidates[${i}]: ${fp} ${why}`);
      continue;
    }
    if (records.has(fp)) {
      problems.push(`candidates[${i}]: duplicate fingerprint ${fp} consolidated`);
      continue;
    }
    records.set(fp, r.record);
  }
  return records;
}

/** The executor's candidate of an accepted record (its structured record travels in `details`). */
function candidateOf(record: Record<string, unknown>, coverageIds: string[], reportedBy: string): ArtifactCandidate {
  const loc = recordLocation(record);
  return {
    title: text(record.title, 200),
    path: loc.path,
    line: loc.line,
    severity: recordSeverity(record),
    category: "security",
    rationale: text(`${String(record.description)} Impact: ${String(record.impact ?? "")}`, 1000),
    details: { proposed_verdict: record.verdict, record, coverage_ids: coverageIds, reported_by: reportedBy },
  };
}

export function checkHunting() {
  return (value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck => {
    const problems: string[] = [];
    const plan = planOf(ctx.accepted);
    if (!plan) return { ok: false, problems: ["no coverage plan was accepted: hunting results cannot be attributed to coverage units"] };
    const agent = ctx.agentId ?? "hunting";
    const assigned = new Set(plan.units.filter((u) => u.status === "planned" && !u.carried).map((u) => u.coverage_id));
    const excluded = new Set(plan.exclusions.map((e) => e.fingerprint));
    const records = candidateRecords(value.candidates, ctx, problems, (fp) => (excluded.has(fp) ? "is a carried or unchanged prior record; it is not re-reported" : null));
    const units: HuntUnit[] = [];
    const seenIds = new Set<string>();
    for (const [i, raw] of list(value.units).entries()) {
      if (!isObj(raw)) continue;
      const id = String(raw.coverage_id ?? "");
      const where = `units[${i}] (${id.slice(0, 80)})`;
      if (!assigned.has(id)) {
        problems.push(`${where}: not an assigned coverage ID`);
        continue;
      }
      if (seenIds.has(id)) {
        problems.push(`${where}: appears more than once`);
        continue;
      }
      seenIds.add(id);
      const disposition = String(raw.disposition ?? "");
      if (!["covered", "candidate", "blocked"].includes(disposition)) {
        problems.push(`${where}: disposition must be covered, candidate or blocked`);
        continue;
      }
      const unitPaths = strings(raw.reviewed_paths, 400).map((p) => normalizeScopePath(p) ?? p);
      const unread = unitPaths.filter((p) => !ctx.seen.has(p));
      if (unread.length > 0) {
        problems.push(`${where}: reviewed paths never read by this context: ${unread.slice(0, 5).join(", ")}`);
        continue;
      }
      const checks: LedgerCheck[] = [];
      for (const c of list(raw.checks).filter(isObj)) {
        if (c.method !== "source" || (c.artifact !== null && c.artifact !== undefined)) {
          problems.push(`${where}: a check that is not a source check is dropped (no local execution in this run)`);
          continue;
        }
        const paths = strings(c.reviewed_paths, 400).map((p) => normalizeScopePath(p) ?? p);
        if (paths.length === 0 || paths.some((p) => !ctx.seen.has(p))) {
          problems.push(`${where}: a check whose reviewed paths were not read is dropped`);
          continue;
        }
        const invariant = text(c.invariant, 1000);
        const result = text(c.result, 2000);
        if (!invariant || !result) {
          problems.push(`${where}: a check without invariant or result is dropped`);
          continue;
        }
        checks.push({ agent_id: agent, reviewed_paths: [...new Set(paths)].sort(), invariant, method: "source", result, artifact: null });
      }
      const reviewed = [...new Set([...checks.flatMap((c) => c.reviewed_paths)])].sort();
      const fps = strings(raw.candidate_fingerprints, 200);
      const unknownFp = fps.filter((f) => !records.has(f));
      const unresolved = strings(raw.unresolved);
      const bad =
        reviewed.length === 0 || checks.length === 0
          ? "it has no owned evidence (reviewed paths and checks)"
          : disposition === "covered" && (unresolved.length > 0 || fps.length > 0)
            ? "a covered unit has nothing unresolved and no candidate"
            : disposition === "candidate" && (fps.length === 0 || unknownFp.length > 0)
              ? `a candidate unit links accepted candidate fingerprints${unknownFp.length > 0 ? ` (unknown: ${unknownFp.join(", ")})` : ""}`
              : disposition === "blocked" && (unresolved.length === 0 || fps.length > 0)
                ? "a blocked unit has an unresolved blocker and no fingerprint"
                : null;
      if (bad) {
        problems.push(`${where}: not accepted, ${bad}; it stays open`);
        continue;
      }
      units.push({ coverage_id: id, disposition: disposition as HuntUnit["disposition"], reviewed_paths: reviewed, checks, candidate_fingerprints: fps, unresolved });
    }
    for (const id of assigned) if (!seenIds.has(id)) problems.push(`assigned unit ${id.slice(0, 120)} has no result; it stays open`);
    const candidates: ArtifactCandidate[] = [];
    for (const [fp, record] of records) {
      const linked = units.filter((u) => u.candidate_fingerprints.includes(fp)).map((u) => u.coverage_id);
      if (linked.length === 0) problems.push(`candidate ${fp} is linked to no candidate unit`);
      candidates.push(candidateOf(record, linked, agent));
    }
    const uncovered = list(value.uncovered)
      .filter(isObj)
      .map((u) => ({ surface: text(u.surface, 300), boundary: text(u.boundary, 300), subsystem: text(u.subsystem, 300), attack_class: text(u.attack_class, 300), starting_paths: strings(u.starting_paths, 400), reason: text(u.reason, 1000) }))
      .filter((u) => u.reason);
    const noted = checkNotes(value.notes, { seen: ctx.seen, lines: ctx.lines });
    problems.push(...noted.dropped);
    const out: HuntValue = { summary: text(value.summary, 4000), agent, units, candidates: [...records.values()], hardening: strings(value.hardening), uncovered, notes: noted.notes };
    return {
      ok: true,
      problems,
      value: out as unknown as Record<string, unknown>,
      candidates,
      examined: [...new Set(units.flatMap((u) => u.reviewed_paths))],
      gaps: [...units.filter((u) => u.disposition === "blocked").flatMap((u) => u.unresolved.map((r) => ({ reason: `blocked unit ${u.coverage_id}: ${r}` }))), ...uncovered.map((u) => ({ reason: `uncovered boundary (${u.attack_class || "unclassified"}): ${u.reason}` }))],
    };
  };
}

// ---- coverage critic ----------------------------------------------------------------------------------------------

/** The reason the host records for a reassignment the critic gave no reason for. */
export const NO_CRITIC_REASON = "the coverage critic gave no reason (recorded by the host)";

export function checkCritic(material: VendoredMaterial) {
  return (value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck => {
    const problems: string[] = [];
    const plan = planOf(ctx.accepted);
    if (!plan) return { ok: false, problems: ["no coverage plan was accepted: the critic has no ledger to judge"] };
    const existing = new Set(plan.units.map((u) => u.coverage_id));
    const missing: LedgerUnit[] = [];
    for (const [i, raw] of list(value.missing_units).entries()) {
      const reason = isObj(raw) ? text(raw.reason, 1000) : "";
      if (!reason) {
        problems.push(`missing_units[${i}] has no source-backed reason`);
        continue;
      }
      const parsed = parseUnit(raw, `missing_units[${i}]`, material, ctx, "deferred", `single_wave_final_critic: ${reason}`, "coverage-critic");
      if (parsed.refused) return { ok: false, problems: [...problems, parsed.problem ?? `missing_units[${i}] is refused`] };
      if (parsed.problem) problems.push(parsed.problem);
      if (!parsed.unit) continue;
      if (existing.has(parsed.unit.coverage_id) || missing.some((m) => m.coverage_id === parsed.unit!.coverage_id)) {
        problems.push(`missing_units[${i}] duplicates ${parsed.unit.coverage_id}`);
        continue;
      }
      missing.push(parsed.unit);
    }
    const reassign = strings(value.reassign_ids, 2000).filter((id) => {
      if (existing.has(id)) return true;
      problems.push(`reassign_ids: ${id.slice(0, 120)} is not a unit of the ledger`);
      return false;
    });
    // The critic gives a reason for each reassignment (upstream HUNTING.md); the host records that it gave none.
    const givenReasons = isObj(value.reassign_reasons) ? value.reassign_reasons : {};
    const reassignReasons: Record<string, string> = {};
    for (const id of reassign) {
      const reason = text(givenReasons[id], 1000);
      if (!reason) problems.push(`reassign_reasons: ${id.slice(0, 120)} has no reason; the host records that the critic gave none`);
      reassignReasons[id] = reason || NO_CRITIC_REASON;
    }
    const resolved = list(value.resolved_prior_leads)
      .map((r) => (isObj(r) ? { fingerprint: text(r.fingerprint, 200), reason: text(r.reason, 1000) } : { fingerprint: text(r, 200), reason: "" }))
      .filter((r) => r.fingerprint);
    const stop = value.stop === true;
    if (stop && (missing.length > 0 || reassign.length > 0)) problems.push("stop is true while the critic proposes work; the host follows the proposed work");
    const out: CriticValue = { summary: text(value.summary, 4000), agent: ctx.agentId ?? "coverage-critic", missing_units: missing, reassign_ids: reassign, reassign_reasons: reassignReasons, resolved_prior_leads: resolved, stop };
    return { ok: true, problems, value: out as unknown as Record<string, unknown> };
  };
}

// ---- coverage pass ------------------------------------------------------------------------------------------------

/**
 * The coverage pass (a JGates stage, not an upstream phase): a context reads files of the audit's subject that no
 * earlier stage read. A file counts only when this context read it; its candidates are records like the hunter's and
 * wait for the same independent refutation and verification. They belong to no coverage unit: the ledger is about
 * attack classes at boundaries, the pass about files nobody opened.
 */
export function checkCoveragePass() {
  return (value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck => {
    const problems: string[] = [];
    const summary = text(value.summary, 4000);
    if (!summary) return { ok: false, problems: ["summary is required"] };
    const agent = ctx.agentId ?? "coverage-pass";
    const examined = new Map<string, string>();
    for (const [i, raw] of list(value.examined).entries()) {
      const given = isObj(raw) ? raw.path : raw;
      const p = typeof given === "string" ? normalizeScopePath(given) : null;
      if (!p || !ctx.seen.has(p)) {
        problems.push(`examined[${i}]: ${String(given).slice(0, 120)} is dropped: this context never read it`);
        continue;
      }
      if (!examined.has(p)) examined.set(p, isObj(raw) ? text(raw.note, 500) : "");
    }
    const carried = new Set((planOf(ctx.accepted)?.exclusions ?? []).map((e) => e.fingerprint));
    const hunted = new Set(((ctx.accepted?.[STAGE.hunt] as unknown as HuntValue | undefined)?.candidates ?? []).map((r) => String(r.fingerprint)));
    const records = candidateRecords(value.candidates, ctx, problems, (fp) =>
      carried.has(fp) ? "is a carried or unchanged prior record; it is not re-reported" : hunted.has(fp) ? "was already reported by the hunting stage; it is not re-reported" : null,
    );
    const unread = list(value.unread)
      .filter(isObj)
      .map((u) => ({ path: (typeof u.path === "string" ? normalizeScopePath(u.path) : null) ?? "", reason: text(u.reason, 500) }))
      .filter((u) => u.path !== "" && u.reason !== "");
    const noted = checkNotes(value.notes, { seen: ctx.seen, lines: ctx.lines });
    problems.push(...noted.dropped);
    const out: CoverageValue = { summary, agent, examined: [...examined].map(([path, note]) => ({ path, note })), candidates: [...records.values()], hardening: strings(value.hardening), unread, notes: noted.notes };
    return {
      ok: true,
      problems,
      value: out as unknown as Record<string, unknown>,
      candidates: [...records.values()].map((record) => candidateOf(record, [], agent)),
      examined: [...examined.keys()],
      gaps: unread.map((u) => ({ path: u.path, reason: `coverage pass: ${u.reason}` })),
    };
  };
}

// ---- refutation and verification ----------------------------------------------------------------------------------

const evidenceOf = (record: Record<string, unknown>): Evidence[] => ((record.evidence as EvidenceEntry[] | undefined) ?? []).map((e) => ({ path: e.file, line: e.line, note: e.description }));
export const recordOf = (c: Candidate | null): Record<string, unknown> | null => ((c?.details as { record?: Record<string, unknown> } | undefined)?.record ?? null);

export function checkRefutation() {
  return (value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck => {
    const candidate = ctx.candidate;
    const current = recordOf(candidate);
    if (!candidate || !current) return { ok: false, problems: ["the refutation has no candidate record"] };
    const decision = String(value.decision ?? "") as Verdict;
    if (!VERDICTS.includes(decision)) return { ok: false, problems: [`decision must be one of ${VERDICTS.join(", ")}`] };
    const r = checkRecord(value.record, decision, { seen: ctx.seen, lines: ctx.lines });
    if ("problems" in r) return { ok: false, problems: r.problems };
    if (r.record.fingerprint !== current.fingerprint) return { ok: false, problems: [`the record's fingerprint ${String(r.record.fingerprint)} is not the candidate's ${String(current.fingerprint)}: a separate root cause needs its own candidate validation`] };
    const reason = decision === "rejected" ? String(r.record.reason) : decision === "confirmed" ? String(r.record.root_cause) : `blocked: ${(r.record.blockers as string[]).join("; ")}`;
    return {
      ok: true,
      problems: [],
      value: { decision, record: r.record },
      verdict: {
        confirmation: toConfirmation(decision),
        reason,
        evidence: evidenceOf(r.record),
        ...(decision !== "rejected" ? { severity: recordSeverity(r.record) } : {}),
        details: { ...(candidate.details ?? {}), record: r.record, decided_by: ctx.agentId ?? "refutation" },
      },
    };
  };
}

export function checkVerification() {
  return (value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck => {
    const candidate = ctx.candidate;
    const current = recordOf(candidate);
    if (!candidate || !current || !candidate.confirmation) return { ok: false, problems: ["the verification has no decided record"] };
    const decision = String(value.decision ?? "");
    const agent = ctx.agentId ?? "verification";
    if (decision === "verified") {
      if (String(value.fingerprint ?? "") !== current.fingerprint) return { ok: false, problems: [`fingerprint must be ${String(current.fingerprint)}`] };
      const unread = recordFiles(current).filter((f) => !ctx.seen.has(f));
      if (unread.length > 0) return { ok: false, problems: [`verified needs every cited file read in this context; not read: ${unread.join(", ")}`] };
      return {
        ok: true,
        problems: [],
        value: { decision, fingerprint: current.fingerprint, reason: text(value.reason, 2000) },
        verdict: { confirmation: candidate.confirmation, reason: text(value.reason, 2000) || "verified with fresh eyes against the current source", evidence: evidenceOf(current), details: { ...(candidate.details ?? {}), verified_by: agent } },
      };
    }
    if (decision !== "replace") return { ok: false, problems: ["decision must be verified or replace"] };
    const reason = text(value.reason, 2000);
    if (!reason) return { ok: false, problems: ["a replacement needs its reason"] };
    const raw = isObj(value.record) ? value.record : null;
    const verdict = String(raw?.verdict ?? "") as Verdict;
    if (!raw || !VERDICTS.includes(verdict)) return { ok: false, problems: [`a replacement record names its verdict branch: record.verdict must be one of ${VERDICTS.join(", ")}`] };
    const { verdict: _v, ...body } = raw;
    const r = checkRecord(body, verdict, { seen: ctx.seen, lines: ctx.lines });
    if ("problems" in r) return { ok: false, problems: r.problems };
    const material = materialChange(current, r.record);
    const sameVerdict = r.record.verdict === current.verdict;
    return {
      ok: true,
      problems: [],
      value: { decision, reason, record: r.record, material },
      verdict: {
        confirmation: toConfirmation(verdict),
        reason,
        evidence: evidenceOf(r.record),
        details: { ...(candidate.details ?? {}), record: r.record, replaced_by: agent, replacement_reason: reason },
        ...(material && sameVerdict ? { disputes: `material replacement: ${material}` } : {}),
      },
    };
  };
}
