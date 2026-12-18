// The material each security-audit context receives besides the scope (the host-validated outputs of earlier stages),
// in the order upstream's prompts give it: the hunter receives the architecture summary verbatim, its assigned units
// with their assignment block map, the exact selected blocks copied verbatim, the excluded blocks with reasons and the
// carried exclusions; the critic the ledger after the wave; a validator only its candidate, the linked unit checks,
// the architecture facts and the relevant companion validation blocks, never another validator's conclusion.
import type { ModuleBriefInput } from "../../semantic-executor/index.js";
import { recordOf, planOf, STAGE, takenBlocks, type HuntValue, type PlanValue } from "./checks.js";
import type { LedgerUnit } from "./ledger.js";
import { frameworkBrief, frameworkScan } from "./frameworks.js";
import { analyzePrior } from "./prior.js";
import { signalsOf, type SignalMatch } from "./signals.js";
import { companionCompanions, type VendoredMaterial } from "./source.js";
import { buildLedger } from "./state.js";

const PROFILE: Record<string, string> = {
  quick: "quick: ledger units coarsened to surface x boundary x attack class (the host fixes the subsystem to the all-in-scope identity); one hunting wave and one final coverage critic.",
  standard: "standard: the workflow as written; one hunting wave per run, then the coverage critic (its accepted gaps are deferred to the next run).",
  deep: "deep: split units per subsystem and lifecycle mode; candidate refutation and final record verification stay separate fresh contexts.",
};

const json = (v: unknown): string => JSON.stringify(v, null, 1);

const pathsOf = (paths: readonly string[] | undefined): string => (paths && paths.length > 0 ? ` [${paths.join(", ")}]` : "");

/**
 * The block references the planner and the critic may use. With a signal match, a `*` marks a companion file or a block
 * whose routing terms matched the scope, followed by the matching paths: a hint, not a selection.
 */
export function blockCatalog(material: VendoredMaterial, signals: SignalMatch | null = null): string {
  const blockPaths = new Map((signals?.blocks ?? []).map((b) => [b.ref, b.paths]));
  const filePaths = new Map((signals?.files ?? []).map((f) => [f.file, f.paths]));
  const mark = (ref: string, label: string): string => (blockPaths.has(ref) ? `*${label}${pathsOf(blockPaths.get(ref))}` : label);
  const ordinary = [...material.blocks.values()].filter((b) => b.kind === "ordinary").map((b) => mark(b.ref, b.ref));
  const lines = ["Block references you may use (exact; a leading * is not part of a reference):"];
  if (signals) {
    lines.push(
      "A * marks a companion file or a block whose routing signals match the resolved scope, with the paths that matched (a host hint, at most 20 paths each). You may select an unmarked block or leave a marked one out: give each such block its source-backed reason in unmarked_selected or marked_omitted.",
    );
    if (signals.skipped.length > 0) lines.push(`${signals.skipped.length} routing term(s) could not be proved safe to run and were not used: a block they route to may be relevant without a *.`);
    if (signals.bound) lines.push(`The signal scan stopped at a bound (${signals.bound}): an unmarked block may still be relevant.`);
  }
  lines.push(`  ordinary: ${ordinary.join(" | ")}`);
  for (const c of material.companions) {
    const refs = [...material.blocks.values()].filter((b) => b.file === c.file).map((b) => mark(b.ref, `${b.kind === "section" ? "[section] " : ""}${b.name}`));
    const head = filePaths.has(c.file) ? `*${c.file}#${pathsOf(filePaths.get(c.file))}` : `${c.file}#`;
    lines.push(`  ${head}: ${refs.join(" | ")}`);
  }
  return lines.join("\n");
}

/** The marked blocks no unit of the ledger takes, with the plan's reason when it gave one. */
function markedNotTaken(signals: SignalMatch | null, ledger: readonly LedgerUnit[], plan: PlanValue): string {
  if (!signals) return "Marked blocks no unit took: no signal match was computed for this run.";
  const taken = takenBlocks(ledger);
  const reasons = new Map((plan.marked_omitted ?? []).map((m) => [m.block, m.reason]));
  const left = signals.blocks.filter((b) => !taken.has(b.ref)).map((b) => ({ block: b.ref, matched_paths: b.paths, plan_reason: reasons.get(b.ref) ?? null }));
  return `Marked blocks no unit took (routing signals matched the scope; check that each omission holds):\n${json(left)}`;
}

/** The rule of the deployment controls for the planner, with the ids it must use. */
function deploymentControlLine(recon: unknown): string {
  const controls = ((recon as { deployment_controls?: Array<{ id: string; control: string }> } | undefined)?.deployment_controls ?? []).map((c) => `${c.id} (${c.control})`);
  if (controls.length === 0) return "Deployment controls: the reconnaissance returned none.";
  return `Deployment controls: each one is its own coverage unit, never prose only. Name its id in the deployment_controls of the unit that covers it (planned, or not_applicable, out_of_scope or unsupported with the reason); a plan that leaves one without a unit is refused. ${controls.join("; ")}`;
}

function companionGuide(material: VendoredMaterial): string {
  return ["Domain companion files and when to use them (select a companion only for a boundary reconnaissance found):", ...material.companions.map((c) => `- ${c.file} (${c.title}): ${c.whenToUse.replace(/\s+/g, " ")}`)].join("\n");
}

const unitBrief = (u: LedgerUnit): Record<string, unknown> => ({
  coverage_id: u.coverage_id,
  canonical_refs: u.canonical_refs,
  subsystem: u.subsystem,
  boundary: u.boundary,
  surface: u.surface,
  attack_class: u.attack_class,
  starting_paths: u.starting_paths,
  ordinary_attack_class_block: u.ordinary_attack_class_block,
  selected_companion_blocks: u.selected_companion_blocks,
  excluded_blocks: u.excluded_blocks,
  prior_status: u.prior_status,
});

/** Whether a workspace-relative path lies at or under a unit's starting path. */
function under(path: string, start: string): boolean {
  const s = start.replace(/\/+$/, "");
  return s === "" || s === "." || path === s || path.startsWith(`${s}/`);
}

/**
 * The framework-defaults sections for the hunting context (CF6): the sections whose configuration in scope lies under a
 * starting path of an assigned unit, each with the units it serves.
 */
function huntingFrameworks(material: VendoredMaterial, input: ModuleBriefInput, assigned: readonly LedgerUnit[]): string {
  const scan = frameworkScan(material, input.scope, input.readFile);
  const matches = scan.matches
    .map((m) => ({ id: m.id, paths: m.paths.filter((p) => assigned.some((u) => u.starting_paths.some((s) => under(p, s)))) }))
    .filter((m) => m.paths.length > 0);
  const units = matches.map((m) => `${m.id}: ${assigned.filter((u) => u.starting_paths.some((s) => m.paths.some((p) => under(p, s)))).map((u) => u.coverage_id).join(", ")}`);
  const brief = frameworkBrief(material, { matches, bound: scan.bound });
  return matches.length === 0 ? brief : `${brief}\nUnits whose starting paths hold that configuration: ${units.join("; ")}`;
}

export function moduleBrief(material: VendoredMaterial, input: ModuleBriefInput): string | null {
  const plan = planOf(input.accepted);
  const res = input.scope.resolution;
  const scopeLine = `Resolved scope: ${res.mode}; ${input.scope.toExamine.length} subject(s) to examine; inherited coverage ${res.inheritedCoverage.state} (${res.inheritedCoverage.code}): ${res.inheritedCoverage.message}`;
  const profile = `Run profile (rigor): ${PROFILE[input.rigor] ?? input.rigor}`;
  switch (input.stage.id) {
    case STAGE.recon:
      return [scopeLine, profile, companionGuide(material)].join("\n\n");
    case STAGE.plan: {
      const prior = analyzePrior({ runDir: input.runDir, scope: input.scope, rigor: input.rigor, readFile: input.readFile });
      const priorLines = [`Prior-run input: ${prior.message}`];
      for (const { unit, source } of prior.units) priorLines.push(`  unit ${unit.coverage_id}: prior ${unit.status}, source ${source}`);
      for (const { record, source } of prior.records) priorLines.push(`  record ${String(record.fingerprint)}: prior ${String(record.verdict)}, source ${source}`);
      return [
        scopeLine,
        profile,
        `Reconnaissance facts (host-validated; verify any fact you rely on):\n${json(input.accepted[STAGE.recon] ?? { note: "reconnaissance produced no accepted result" })}`,
        deploymentControlLine(input.accepted[STAGE.recon]),
        companionGuide(material),
        blockCatalog(material, signalsOf(input.inputs)),
        priorLines.join("\n"),
      ].join("\n\n");
    }
    case STAGE.hunt: {
      if (!plan) return "No coverage plan was accepted: there is no assigned unit. Report only what you can attribute; the run is not complete.";
      const assigned = plan.units
        .filter((u) => u.status === "planned" && !u.carried)
        .sort((a, b) => (a.priority ?? 1e9) - (b.priority ?? 1e9) || (a.coverage_id < b.coverage_id ? -1 : 1));
      const blocks = new Set<string>();
      for (const u of assigned) {
        if (u.ordinary_attack_class_block) blocks.add(u.ordinary_attack_class_block);
        for (const b of u.selected_companion_blocks) blocks.add(b);
      }
      const texts = [...blocks].sort().map((ref) => `--- ${ref} ---\n${material.blocks.get(ref)?.text ?? "(missing)"}`);
      return [
        scopeLine,
        profile,
        `architecture.md (verbatim):\n${plan.architecture}`,
        `Assigned coverage units, in priority order (every one appears exactly once in your units):\n${json(assigned.map(unitBrief))}`,
        `Selected attack-class blocks (verbatim):\n${texts.join("\n\n") || "(none)"}`,
        `Excluded blocks (do not duplicate this work):\n${json([...new Map(assigned.flatMap((u) => u.excluded_blocks).map((e) => [e.block, e])).values()])}`,
        `Carried and unchanged prior exclusions (do not re-report these roots):\n${json(plan.exclusions)}`,
        `Units owned elsewhere (do not duplicate): ${plan.units.filter((u) => u.carried).map((u) => u.coverage_id).join(", ") || "none"}`,
        huntingFrameworks(material, input, assigned),
      ].join("\n\n");
    }
    case STAGE.critic: {
      if (!plan) return "No coverage plan was accepted.";
      const ledger = buildLedger({ accepted: input.accepted, candidates: input.candidates }, "afterHunt");
      const hunt = input.accepted[STAGE.hunt] as unknown as HuntValue | undefined;
      return [
        scopeLine,
        profile,
        `architecture.md (verbatim):\n${plan.architecture}`,
        `Coverage ledger after the hunting wave:\n${json(ledger.map((u) => ({ ...unitBrief(u), status: u.status, reviewed_paths: u.reviewed_paths, checks: u.local_checks.map((c) => ({ invariant: c.invariant, result: c.result, reviewed_paths: c.reviewed_paths })), result_fingerprints: u.result_fingerprints, unresolved: u.unresolved })))}`,
        `Current candidates: ${json(input.candidates.map((c) => ({ fingerprint: recordOf(c)?.fingerprint ?? null, title: c.title, state: c.status })))}`,
        `Uncovered boundaries the hunter returned: ${json(hunt?.uncovered ?? [])}`,
        `Prior-ledger gap summary: ${plan.prior.message}; units seeded from it: ${plan.units.filter((u) => u.added_by === "prior-run").map((u) => `${u.coverage_id} (${u.prior_status})`).join(", ") || "none"}`,
        `Deployment controls of the reconnaissance and the units that cover them (each needs its own unit; check that each unit really covers its control):\n${json(plan.deployment_controls ?? [])}`,
        markedNotTaken(signalsOf(input.inputs), ledger, plan),
        blockCatalog(material, signalsOf(input.inputs)),
      ].join("\n\n");
    }
    case STAGE.coverage: {
      // The host's brief lists the files to read; the pass also knows what the product is and what is already reported.
      const hunt = input.accepted[STAGE.hunt] as unknown as HuntValue | undefined;
      return [
        scopeLine,
        profile,
        `architecture.md (verbatim):\n${plan?.architecture ?? "(no coverage plan was accepted)"}`,
        `Candidates already reported (do not re-report these roots): ${json(input.candidates.map((c) => ({ fingerprint: recordOf(c)?.fingerprint ?? null, title: c.title, state: c.status })))}`,
        `Carried and unchanged prior exclusions (do not re-report these roots):\n${json(plan?.exclusions ?? [])}`,
        `Hardening notes of the hunting wave: ${json(hunt?.hardening ?? [])}`,
      ].join("\n\n");
    }
    case STAGE.refute:
    case STAGE.verify: {
      const c = input.candidate;
      if (!c || !plan) return null;
      const ids = ((c.details as { coverage_ids?: unknown } | undefined)?.coverage_ids as string[] | undefined) ?? [];
      const ledger = buildLedger({ accepted: input.accepted, candidates: [] }, "afterCritic");
      const linked = ledger.filter((u) => ids.includes(u.coverage_id));
      const files = new Set<string>();
      for (const u of linked) for (const b of u.selected_companion_blocks) files.add(b.split("#")[0] ?? "");
      const validation = [...files].flatMap((f) => companionCompanions(material, f).filter((r) => r.endsWith("#Validation rules") || r.endsWith("#Core discipline"))).map((ref) => `--- ${ref} ---\n${material.blocks.get(ref)?.text ?? ""}`);
      const parts = [
        `Architecture facts (verbatim summary):\n${plan.architecture}`,
        `Linked coverage-unit checks:\n${json(linked.map((u) => ({ coverage_id: u.coverage_id, boundary: u.boundary, attack_class: u.attack_class, checks: u.local_checks.map((k) => ({ agent_id: k.agent_id, invariant: k.invariant, result: k.result, reviewed_paths: k.reviewed_paths })) })))}`,
        `Relevant companion validation blocks (verbatim):\n${validation.join("\n\n") || "(none selected)"}`,
      ];
      const carried = (c.details as { carried?: unknown } | undefined)?.carried;
      if (carried) parts.push(`This record is carried from a prior run (${json(carried)}); re-check it against the current source like any other candidate.`);
      return parts.join("\n\n");
    }
    default:
      return null;
  }
}
