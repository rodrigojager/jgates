// Question `variants`: nearby variants of a candidate, examined in the same hunting context. For a candidate the hunt
// reports, named by its position in the artifact's candidate list (`of`, the first is 1), the hunt states the causal
// precondition without naming the file, then takes the next most plausible sibling paths already in scope and varies
// one dimension at a time (entry point, state, version, owner or timing). Each sibling keeps the shared premise, the
// difference, the evidence for or against and its disposition: affected, guarded (a local contract of its own protects
// it) or not-examined (with the reason). Similar names alone support nothing: an affected or guarded disposition needs
// evidence this context read, or the sibling is kept as not-examined. A not-examined sibling is a suggestion to verify,
// never a finding, and no path is credited as examined for it. When the evidence points to repetition across
// components, the hunt suggests the variant-analysis method; that method runs only when it was selected, under its own
// budget.
//
// The host then links the answer to the candidates (linkVariants, called by the hunting check): every entry names a
// candidate the artifact kept, the candidate gets a root-cause key, and an affected sibling is reported as its own
// candidate with the same key (so the root-cause correlation groups them and the challenge judges each). After the
// challenge, settleVariants (called by finalize) keeps the siblings of a confirmed candidate and marks the others as
// belonging to a rejected or an unsettled one.
import crypto from "node:crypto";
import type { ArtifactCandidate, ArtifactCheckContext, Candidate, CandidateStatus } from "../../../semantic-executor/index.js";
import { normalizeScopePath } from "../../../semantic-scope/index.js";
import { isObj, list, str } from "../../complementary/shared.js";
import { readRef, type PathRef } from "./routes.js";
import type { BehaviorRecord, QuestionContext, QuestionRecord, ReviewQuestion } from "./types.js";

export const VARIANTS_QUESTION_ID = "variants";
export const VARIANT_DIMENSIONS = ["entry-point", "state", "version", "owner", "timing"] as const;
export type VariantDimension = (typeof VARIANT_DIMENSIONS)[number];
export const SIBLING_DISPOSITIONS = ["affected", "guarded", "not-examined"] as const;
export type SiblingDisposition = (typeof SIBLING_DISPOSITIONS)[number];
export const VARIANT_SEARCHES = ["done", "suggest-variant-analysis"] as const;
export type VariantSearch = (typeof VARIANT_SEARCHES)[number];
/** How the challenge left the candidate an entry starts from: its siblings stand only when it was confirmed. */
export const VARIANT_STANDINGS = ["kept", "rejected-candidate", "unsettled-candidate"] as const;
export type VariantStanding = (typeof VARIANT_STANDINGS)[number];

export interface VariantSibling extends PathRef {
  varied: VariantDimension;
  shared_premise: string;
  difference: string;
  disposition: SiblingDisposition;
  /** Locations this context read; always empty for a not-examined sibling. */
  evidence: PathRef[];
  reason: string;
  /** Set by finalize for an affected sibling reported as its own candidate. */
  candidateId?: string | null;
  status?: CandidateStatus | null;
}

export interface VariantEntry {
  /** The position of the candidate in the hunting artifact's candidate list (the first is 1). */
  of: number;
  precondition: string;
  siblings: VariantSibling[];
  search: VariantSearch;
  suggestion: string | null;
  /** Set by the host: the candidate `of` names and the root-cause key it shares with its affected siblings. */
  candidate?: { title: string; path: string; line: number | null };
  root_cause_key?: string;
  /** Set by finalize. */
  candidateId?: string | null;
  standing?: VariantStanding;
}

/** How many entries the hunt keeps, and how many siblings per entry: a brief sweep, never a second review. */
export const VARIANT_LIMIT = { quick: { entries: 2, siblings: 2 }, standard: { entries: 4, siblings: 3 }, deep: { entries: 6, siblings: 4 } } as const;
const MAX_EVIDENCE = 6;

function checkSibling(raw: unknown, ctx: ArtifactCheckContext, problems: string[], where: string): VariantSibling | null {
  if (!isObj(raw)) {
    problems.push(`${where}: a sibling must be an object`);
    return null;
  }
  const p = typeof raw.path === "string" ? normalizeScopePath(raw.path) : null;
  if (!p || !ctx.readable(p)) {
    problems.push(`${where}: sibling ${JSON.stringify(String(raw.path ?? "").slice(0, 100))} is dropped: it is not a path in scope`);
    return null;
  }
  const line = typeof raw.line === "number" && Number.isInteger(raw.line) && raw.line >= 1 ? raw.line : null;
  const varied = String(raw.varied ?? "") as VariantDimension;
  const premise = str(raw.shared_premise, 400);
  const difference = str(raw.difference, 400);
  let disposition = String(raw.disposition ?? "") as SiblingDisposition;
  let reason = str(raw.reason, 600);
  if (!VARIANT_DIMENSIONS.includes(varied) || premise === "" || difference === "" || !SIBLING_DISPOSITIONS.includes(disposition)) {
    problems.push(`${where}: sibling ${p} is dropped: it needs the one dimension it varies (${VARIANT_DIMENSIONS.join(", ")}), the shared premise, the difference and a disposition (${SIBLING_DISPOSITIONS.join(", ")})`);
    return null;
  }
  const evidence: PathRef[] = [];
  if (disposition !== "not-examined") {
    for (const e of list(raw.evidence)) {
      const ref = readRef(e, ctx, problems, `${where} sibling ${p} evidence`);
      if (ref === false) continue;
      if (evidence.length >= MAX_EVIDENCE) break;
      evidence.push(ref);
    }
    // Similar names alone support nothing: a disposition either way rests on code this context read.
    if (evidence.length === 0) {
      problems.push(`${where}: sibling ${p} was claimed ${disposition} without evidence this context read; it is kept as not-examined`);
      reason = `claimed ${disposition} without evidence the review read${reason ? `: ${reason}` : ""}`.slice(0, 600);
      disposition = "not-examined";
    }
  }
  if (reason === "") {
    problems.push(`${where}: sibling ${p} is dropped: it needs its reason`);
    return null;
  }
  return { path: p, line, varied, shared_premise: premise, difference, disposition, evidence, reason };
}

function checkVariants(raw: unknown, ctx: ArtifactCheckContext, problems: string[]): Record<string, unknown> | null {
  if (!isObj(raw) || !Array.isArray(raw.entries)) {
    problems.push("entries must be a list");
    return null;
  }
  const limit = VARIANT_LIMIT[ctx.run?.rigor ?? "standard"];
  const out: VariantEntry[] = [];
  for (const item of raw.entries) {
    if (!isObj(item)) {
      problems.push("a variants entry is not an object");
      continue;
    }
    const of = typeof item.of === "number" && Number.isInteger(item.of) && item.of >= 1 ? item.of : null;
    const where = `variants of candidate ${of ?? "?"}`;
    if (of === null || out.some((e) => e.of === of)) {
      problems.push(`a variants entry is dropped: of must be the position of a candidate of this artifact (the first is 1), used once`);
      continue;
    }
    const precondition = str(item.precondition, 600);
    const search = String(item.search ?? "") as VariantSearch;
    const suggestion = str(item.suggestion, 600);
    if (precondition === "" || !VARIANT_SEARCHES.includes(search)) {
      problems.push(`${where} is dropped: it needs the causal precondition and the search (${VARIANT_SEARCHES.join(", ")})`);
      continue;
    }
    if (search === "suggest-variant-analysis" && suggestion === "") {
      problems.push(`${where} is dropped: a suggestion of the variant-analysis method needs the evidence of repetition it rests on`);
      continue;
    }
    if (out.length >= limit.entries) {
      problems.push(`variants: at most ${limit.entries} entries at this rigor`);
      break;
    }
    const siblings: VariantSibling[] = [];
    for (const s of list(item.siblings)) {
      const sibling = checkSibling(s, ctx, problems, where);
      if (!sibling) continue;
      if (siblings.some((x) => x.path === sibling.path && x.line === sibling.line)) continue;
      if (siblings.length >= limit.siblings) {
        problems.push(`${where}: at most ${limit.siblings} siblings at this rigor`);
        break;
      }
      siblings.push(sibling);
    }
    out.push({ of, precondition, siblings, search, suggestion: search === "suggest-variant-analysis" ? suggestion : null });
  }
  return { entries: out };
}

const SHAPE = `{"entries": [{"of": 1, "precondition": "the causal precondition, stated without naming the file", "siblings": [{"path": "a sibling path in scope", "line": 12, "varied": "${VARIANT_DIMENSIONS.join("|")}", "shared_premise": "what it shares with the candidate", "difference": "the one thing that differs", "disposition": "${SIBLING_DISPOSITIONS.join("|")}", "evidence": [{"path": "a file you read", "line": 12}], "reason": "why, or what stopped you"}], "search": "${VARIANT_SEARCHES.join("|")}", "suggestion": "when suggesting variant analysis: the repetition across components it rests on, else null"}]}`;

export const VARIANTS_QUESTION: ReviewQuestion = {
  id: VARIANTS_QUESTION_ID,
  hunt: {
    shape: SHAPE,
    instructions: (q: QuestionContext) => {
      const limit = VARIANT_LIMIT[q.rigor];
      return [
        `Nearby variants, inside this context: for at most ${limit.entries} of your most severe candidates, name the candidate by its position in your candidates list in of (the first is 1).`,
        "First state the causal precondition in your own words without naming the file, then look for the next most plausible sibling paths already in scope that share it.",
        `Vary one dimension at a time (${VARIANT_DIMENSIONS.join(", ")}) and record, for at most ${limit.siblings} siblings, the shared premise, the difference, the evidence for or against and the disposition.`,
        "affected and guarded both need evidence you read; similar names alone support nothing, and a sibling whose own local contract guards it is guarded. A sibling you could not examine is not-examined with the reason; it is a suggestion to verify, not a finding.",
        "Report every affected sibling as its own candidate too. When the evidence points to the same defect repeated across components, answer search suggest-variant-analysis with that evidence; otherwise done. Do not start that method yourself.",
      ].join(" ");
    },
    check: checkVariants,
  },
};

/** The root-cause key the host gives a candidate and its affected siblings. */
function rootCauseKey(c: ArtifactCandidate): string {
  return `rc-${crypto.createHash("sha256").update(JSON.stringify([c.category, c.path, c.title.toLowerCase()])).digest("hex").slice(0, 16)}`;
}

/** The text of a path as the precondition might name it: the full path and the file name. */
const namesFile = (text: string, p: string): boolean => {
  const lower = text.toLowerCase();
  const name = p.split("/").pop() ?? p;
  return lower.includes(p.toLowerCase()) || (name.includes(".") && lower.includes(name.toLowerCase()));
};

/**
 * Links an answered variants record to the hunt's candidates, in place: an entry whose `of` names no candidate the
 * artifact kept, or whose precondition names the candidate's file, is dropped with the problem; every other entry
 * records its candidate and a root-cause key; an affected sibling is the candidate already reported at its location
 * (given the key) or a new candidate with the same key. Returns the candidates with the new ones appended.
 */
export function linkVariants(rawCandidates: unknown, kept: readonly ArtifactCandidate[], behavior: BehaviorRecord, problems: string[]): ArtifactCandidate[] {
  const record = behavior[VARIANTS_QUESTION_ID];
  if (!record || record.state !== "answered") return [...kept];
  const raw = list(rawCandidates);
  const out = [...kept];
  const entries: VariantEntry[] = [];
  const own: string[] = [];
  for (const entry of list(record.value.entries) as VariantEntry[]) {
    const r = raw[entry.of - 1];
    const title = isObj(r) ? str(r.title, 200) : "";
    const p = isObj(r) && typeof r.path === "string" ? normalizeScopePath(r.path) : null;
    const first = kept.find((c) => c.title === title && c.path === p);
    if (!first) {
      own.push(`variants of candidate ${entry.of} are dropped: there is no candidate kept at that position`);
      continue;
    }
    if (namesFile(entry.precondition, first.path)) {
      own.push(`variants of candidate ${entry.of} are dropped: the precondition names the file; state the cause before looking for siblings`);
      continue;
    }
    const key = typeof first.details?.root_cause_key === "string" ? first.details.root_cause_key : rootCauseKey(first);
    first.details = { ...(first.details ?? {}), root_cause_key: key };
    const siblings: VariantSibling[] = [];
    for (const s of entry.siblings) {
      if (s.path === first.path && s.line === first.line) {
        own.push(`variants of candidate ${entry.of}: the sibling at ${s.path} is the candidate itself; it is dropped`);
        continue;
      }
      siblings.push(s);
      if (s.disposition !== "affected") continue;
      const there = out.find((c) => c.path === s.path && c.line === s.line);
      if (there) {
        there.details = { ...(there.details ?? {}), root_cause_key: key };
        continue;
      }
      out.push({
        title: first.title,
        path: s.path,
        line: s.line,
        severity: first.severity,
        category: first.category,
        rationale: `${s.difference} ${s.reason}`.slice(0, 1500),
        details: { ...(first.details ?? {}), hypothesis: entry.precondition.slice(0, 300), root_cause_key: key, variant_of: entry.of },
      });
    }
    entries.push({ ...entry, siblings, candidate: { title: first.title, path: first.path, line: first.line }, root_cause_key: key });
  }
  const problemsOf = [...(record.problems ?? []), ...own];
  behavior[VARIANTS_QUESTION_ID] = { state: "answered", value: { entries }, ...(problemsOf.length > 0 ? { problems: problemsOf } : {}) };
  problems.push(...own.map((p) => `behavior.${VARIANTS_QUESTION_ID}: ${p}`));
  return out;
}

const standingOf = (status: CandidateStatus | null): VariantStanding => (status === "confirmed" ? "kept" : status === "rejected" ? "rejected-candidate" : "unsettled-candidate");

/**
 * The variants record after the challenge: each entry with the candidate it starts from and its standing (its siblings
 * stand only when that candidate was confirmed), and each affected sibling with its own candidate and status. A new
 * hunt record; the accepted artifact is not changed.
 */
export function settleVariants(hunt: BehaviorRecord | null, candidates: readonly Candidate[]): BehaviorRecord | null {
  const record: QuestionRecord | undefined = hunt?.[VARIANTS_QUESTION_ID];
  if (!hunt || !record || record.state !== "answered") return hunt;
  const entries = (list(record.value.entries) as VariantEntry[]).map((e) => {
    const first = e.candidate ? candidates.find((c) => c.path === e.candidate!.path && c.line === e.candidate!.line && c.title === e.candidate!.title) : undefined;
    const siblings = e.siblings.map((s) => {
      if (s.disposition !== "affected") return s;
      const own = candidates.find((c) => c.path === s.path && c.line === s.line && (c.details as { root_cause_key?: unknown } | undefined)?.root_cause_key === e.root_cause_key);
      return { ...s, candidateId: own?.id ?? null, status: own?.status ?? null };
    });
    return { ...e, siblings, candidateId: first?.id ?? null, standing: standingOf(first?.status ?? null) };
  });
  return { ...hunt, [VARIANTS_QUESTION_ID]: { ...record, value: { ...record.value, entries } } };
}
