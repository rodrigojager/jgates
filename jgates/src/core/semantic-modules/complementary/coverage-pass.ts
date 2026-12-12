// The coverage pass shared by the methods that are measured against every subject they must examine (their focus, or
// the whole scope when they have none). Their own stages ask the model for the files that matter to the method
// (configuration files, changed subjects, files a dimension needs), so a subject the model read and found irrelevant,
// or never opened, ended unread and the review incomplete with no way to say why. This stage gives every such subject a
// fresh context that reads it and says, in one line, what it holds for the method (or that it holds nothing for it):
// that line is the answer when a file the host counted as a subject is not what the method looks for. What the pass
// reports as a candidate waits for the method's own deciding stages. No context starts when every subject was read.
import { normalizeScopePath } from "../../semantic-scope/index.js";
import type { ArtifactCandidate, ArtifactCheck, ArtifactCheckContext, InvestigationStageSpec, ModuleFinalizeInput } from "../../semantic-executor/index.js";
import { checkCandidates, isObj, list, str } from "./shared.js";

// The same stage ID as the security audit's own coverage pass: one label and one instruction file name everywhere.
export const COVERAGE_PASS_STAGE = "coverage-pass";

export interface CoveragePassOptions {
  /** What the method looks for, as the end of "The method looks for ...". */
  looksFor: string;
  /** The JSON shape of one candidate of the method. */
  candidateShape: string;
  /** The category every candidate of the pass gets (a function when the candidate's own fields decide it). */
  category: string | ((details: Record<string, unknown>) => string);
  /** The method's record of a candidate; null drops it (with the problem it pushed). */
  details: (c: Record<string, unknown>, at: { path: string; line: number | null }, problems: string[], ctx: ArtifactCheckContext) => Record<string, unknown> | null;
}

export interface CoveragePassValue {
  summary: string;
  examined: Array<{ path: string; note: string }>;
  unread: Array<{ path: string; reason: string }>;
}

const instructions = (looksFor: string): string =>
  [
    `You run the coverage pass of this review. The method looks for ${looksFor}. The files the host lists below are subjects of the review that no earlier context declared as read, and the review is not complete until each one is read.`,
    "Read every listed file. For each one say in one line what it holds for this method, or that it holds nothing for it and why (for example: a test of the configuration loader, not configuration itself). A file that is not what the method looks for is still examined once you read it and say so: never leave a file out because it seems irrelevant.",
    "Report a candidate only when a file you read shows a concrete problem of the kind the method looks for. A candidate is a hypothesis that an independent stage judges next; never confirm one yourself.",
    "In examined, list every listed file you really read, each with its note. In unread, list every listed file you could not read, with the reason. A file you did not read must never appear in examined, and a file that examined does not name is not counted as read.",
  ].join("\n\n");

/** The coverage stage of a method (role explore, required: a pass the budget stopped leaves the review incomplete). */
export function coveragePassStage(options: CoveragePassOptions): InvestigationStageSpec {
  const shape = `{"summary": "what the listed files are and what you concluded", "examined": [{"path": "a listed file you read", "note": "what it holds for this method, or that it holds nothing for it and why"}], "candidates": [${options.candidateShape}], "unread": [{"path": "a listed file you could not read", "reason": "why"}]}`;
  return {
    id: COVERAGE_PASS_STAGE,
    label: "Coverage pass",
    role: "explore",
    required: true,
    contexts: "coverage",
    instructions: instructions(options.looksFor),
    artifact: { kind: "custom", shape, validate: (value, ctx) => checkCoveragePass(value, ctx, options) },
  };
}

/** What the pass did, for the method's own report: its state, its contexts and every file note and unread file. */
export function coveragePassRecord(input: Pick<ModuleFinalizeInput, "stages">): { state: string; contexts: number; examined: CoveragePassValue["examined"]; unread: CoveragePassValue["unread"] } {
  const stage = input.stages.find((s) => s.id === COVERAGE_PASS_STAGE);
  const values = (stage?.contexts ?? []).map((c) => c.accepted as unknown as CoveragePassValue | undefined).filter((v): v is CoveragePassValue => !!v);
  return {
    state: stage?.state ?? "not-run",
    contexts: stage?.contexts.length ?? 0,
    examined: values.flatMap((v) => v.examined),
    unread: values.flatMap((v) => v.unread),
  };
}

export function checkCoveragePass(value: Record<string, unknown>, ctx: ArtifactCheckContext, options: CoveragePassOptions): ArtifactCheck {
  const problems: string[] = [];
  const summary = str(value.summary, 1500);
  if (summary === "") return { ok: false, problems: ["summary is required"] };
  const examined = new Map<string, string>();
  for (const [i, raw] of list(value.examined).entries()) {
    const given = isObj(raw) ? raw.path : raw;
    const p = typeof given === "string" ? normalizeScopePath(given) : null;
    // A removed subject is read from the base text the module's brief delivered to this context.
    if (!p || !(ctx.seen.has(p) || ctx.baseRead.has(p))) {
      problems.push(`examined[${i}]: ${String(given).slice(0, 120)} is dropped: this context never read it`);
      continue;
    }
    if (!examined.has(p)) examined.set(p, isObj(raw) ? str(raw.note, 500) : "");
  }
  const candidates: ArtifactCandidate[] = checkCandidates(value.candidates, ctx, problems, typeof options.category === "string" ? options.category : "coverage", (c, at) => options.details(c, at, problems, ctx)).map((c) =>
    typeof options.category === "string" ? c : { ...c, category: options.category(c.details ?? {}) },
  );
  const unread = list(value.unread)
    .filter(isObj)
    .map((u) => ({ path: (typeof u.path === "string" ? normalizeScopePath(u.path) : null) ?? "", reason: str(u.reason, 500) }))
    .filter((u) => u.path !== "" && u.reason !== "");
  const out: CoveragePassValue = { summary, examined: [...examined].map(([path, note]) => ({ path, note })), unread };
  return {
    ok: true,
    problems,
    value: out as unknown as Record<string, unknown>,
    candidates,
    // A candidate's file was read by this context (checked above): it is examined too.
    examined: [...new Set([...examined.keys(), ...candidates.map((c) => c.path)])],
    gaps: unread.map((u) => ({ path: u.path, reason: `coverage pass: ${u.reason}` })),
  };
}
