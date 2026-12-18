// Question `routes`: which actors may apply the effect a guarantee promises, and whether they compete. Hunting lists,
// per effect, the triggers, handlers, consumers, fallback owners and cancellation paths it read, says whether one actor
// owns the effect alone (exclusive) and records what refusal, delay, a timeout, a late answer or a duplicate delivery do
// to that ownership: an effect that no route applies, one that two routes apply, or one route that suppresses another.
// An event with several legitimate consumers is recorded with exclusive false and is never a finding by itself. A
// boundary the review may not cross (another component when cross-component is not enabled, a service it cannot read)
// is recorded in `boundary` and shown as a gap, never guessed. Every path and line an entry cites was read by the
// hunting context, or the entry is dropped with the problem. An entry describes how the review read the code; it does not
// prove that the effect occurs.
//
// This file also holds the entry checks the three path questions (routes, completion, lifetime) share.
import type { ArtifactCheckContext } from "../../../semantic-executor/index.js";
import { isObj, list, seenRef, str } from "../../complementary/shared.js";
import { plannedGuarantees } from "./guarantee.js";
import type { QuestionContext, ReviewQuestion } from "./types.js";

export const ROUTES_QUESTION_ID = "routes";
export const ROUTE_ROLES = ["trigger", "handler", "consumer", "fallback", "canceller"] as const;
export type RouteRole = (typeof ROUTE_ROLES)[number];
export const ROUTE_FINDINGS = ["missing-effect", "duplicate-effect", "suppressed", "none"] as const;
export type RouteFindingKind = (typeof ROUTE_FINDINGS)[number];

export interface PathRef {
  path: string;
  line: number | null;
}

export interface RouteEntry {
  key: string;
  guarantee_key: string;
  effect: string;
  actors: Array<{ name: string; role: RouteRole } & PathRef>;
  /** One actor owns the effect alone; false for an event with several legitimate consumers. */
  exclusive: boolean;
  findings: Array<{ kind: RouteFindingKind; detail: string }>;
  /** What the review could not follow because it may not cross it; null when nothing was left behind. */
  boundary: string | null;
}

/** How many entries one path question keeps: the paths that matter, never one per line. */
export const PATH_ENTRY_LIMIT = { quick: 3, standard: 6, deep: 10 } as const;
const KEY = /^[a-z0-9][a-z0-9-]{0,59}$/;
const MAX_ACTORS = 12;
const MAX_FINDINGS = 6;

/**
 * A reference the hunting context read: an object with a path and an optional line. False (with the problem pushed)
 * when it is missing, malformed or points to something the context never read.
 */
export function readRef(raw: unknown, ctx: ArtifactCheckContext, problems: string[], where: string): PathRef | false {
  if (!isObj(raw)) {
    problems.push(`${where}: it needs a path and a line this context read`);
    return false;
  }
  return seenRef(raw.path, raw.line, ctx, problems, where) ?? false;
}

/**
 * The entries of one path question: `{"entries": [...]}`, each with a short key used once and the key of a guarantee
 * the plan stated; `entry` checks the rest of one item (null drops it, with the problem it pushed).
 */
export function checkPathEntries<T extends { key: string; guarantee_key: string }>(
  raw: unknown,
  ctx: ArtifactCheckContext,
  problems: string[],
  noun: string,
  entry: (item: Record<string, unknown>, head: { key: string; guarantee_key: string }, where: string) => T | null,
): Record<string, unknown> | null {
  if (!isObj(raw) || !Array.isArray(raw.entries)) {
    problems.push("entries must be a list");
    return null;
  }
  const guarantees = new Set(plannedGuarantees(ctx.accepted).map((g) => g.key));
  const limit = PATH_ENTRY_LIMIT[ctx.run?.rigor ?? "standard"];
  const out: T[] = [];
  for (const item of raw.entries) {
    if (!isObj(item)) {
      problems.push(`a ${noun} is not an object`);
      continue;
    }
    const key = str(item.key, 60).toLowerCase();
    const where = `${noun} ${JSON.stringify(key)}`;
    if (!KEY.test(key)) {
      problems.push(`a ${noun} is dropped: ${JSON.stringify(key)} is not a short kebab-case key`);
      continue;
    }
    if (out.some((e) => e.key === key)) {
      problems.push(`${where} is given twice; the first one counts`);
      continue;
    }
    const guaranteeKey = str(item.guarantee_key, 60).toLowerCase();
    if (!guarantees.has(guaranteeKey)) {
      problems.push(`${where} is dropped: ${JSON.stringify(guaranteeKey)} is not a guarantee of the plan`);
      continue;
    }
    if (out.length >= limit) {
      problems.push(`${where} is dropped: this rigor keeps at most ${limit}`);
      continue;
    }
    const kept = entry(item, { key, guarantee_key: guaranteeKey }, where);
    if (kept) out.push(kept);
  }
  if (out.length === 0) {
    problems.push(`no ${noun} is usable`);
    return null;
  }
  return { entries: out };
}

/** A text that may be absent: null when it is empty. */
export function optionalText(raw: unknown, max: number): string | null {
  const s = str(raw, max);
  return s === "" ? null : s;
}

function checkRoute(item: Record<string, unknown>, head: { key: string; guarantee_key: string }, where: string, ctx: ArtifactCheckContext, problems: string[]): RouteEntry | null {
  const effect = str(item.effect, 300);
  if (effect === "") {
    problems.push(`${where} is dropped: it needs the effect`);
    return null;
  }
  if (typeof item.exclusive !== "boolean") {
    problems.push(`${where} is dropped: exclusive must be true or false`);
    return null;
  }
  const actors: RouteEntry["actors"] = [];
  for (const a of list(item.actors)) {
    const name = isObj(a) ? str(a.name, 200) : "";
    const role = isObj(a) ? (String(a.role ?? "") as RouteRole) : ("" as RouteRole);
    if (name === "" || !ROUTE_ROLES.includes(role)) {
      problems.push(`${where} is dropped: every actor needs a name and a role (${ROUTE_ROLES.join(", ")})`);
      return null;
    }
    const ref = readRef(a, ctx, problems, `${where} actor ${JSON.stringify(name)}`);
    if (ref === false) {
      problems.push(`${where} is dropped: an actor cites code this context did not read`);
      return null;
    }
    actors.push({ name, role, ...ref });
  }
  if (actors.length === 0) {
    problems.push(`${where} is dropped: it needs at least one actor`);
    return null;
  }
  if (actors.length > MAX_ACTORS) {
    problems.push(`${where} is dropped: at most ${MAX_ACTORS} actors`);
    return null;
  }
  const findings: RouteEntry["findings"] = [];
  for (const f of list(item.findings)) {
    const kind = isObj(f) ? (String(f.kind ?? "") as RouteFindingKind) : ("" as RouteFindingKind);
    const detail = isObj(f) ? str(f.detail, 400) : "";
    if (!ROUTE_FINDINGS.includes(kind) || (kind !== "none" && detail === "")) {
      problems.push(`${where}: a finding is left out: it needs a kind (${ROUTE_FINDINGS.join(", ")}) and a detail`);
      continue;
    }
    // Several consumers of a non-exclusive event are legitimate: their effects are not a duplicate by themselves.
    if (kind === "duplicate-effect" && !item.exclusive) {
      problems.push(`${where}: a duplicate effect is left out: the event is not exclusive, so several consumers may apply it`);
      continue;
    }
    if (findings.length >= MAX_FINDINGS) {
      problems.push(`${where}: a finding is left out: at most ${MAX_FINDINGS}`);
      continue;
    }
    findings.push({ kind, detail });
  }
  // "none" says the routes were followed and nothing was found; it means nothing beside a real finding.
  const real = findings.filter((f) => f.kind !== "none");
  if (real.length > 0 && real.length < findings.length) problems.push(`${where}: "none" is left out beside a finding`);
  return { ...head, effect, actors, exclusive: item.exclusive, findings: real.length > 0 ? real : findings.slice(0, 1), boundary: optionalText(item.boundary, 400) };
}

const SHAPE = `{"entries": [{"key": "short-kebab-case-key", "guarantee_key": "<a key of the plan>", "effect": "the effect the guarantee promises", "actors": [{"name": "the function, handler or component", "role": "${ROUTE_ROLES.join("|")}", "path": "a file you read", "line": 12}], "exclusive": true, "findings": [{"kind": "${ROUTE_FINDINGS.join("|")}", "detail": "one sentence"}], "boundary": "optional: what you may not cross and therefore did not follow"}]}`;

export const ROUTES_QUESTION: ReviewQuestion = {
  id: ROUTES_QUESTION_ID,
  hunt: {
    shape: SHAPE,
    instructions: (q: QuestionContext) =>
      [
        `For the guarantees of the plan whose effect more than one route can reach (at most ${PATH_ENTRY_LIMIT[q.rigor]} entries), list the actors you read that can trigger, handle, consume, fall back on or cancel that effect, each with its file and line.`,
        "Say whether one actor owns the effect alone (exclusive). Follow what happens when the primary handler refuses, accepts, times out or answers late: a fallback must stay usable after a refusal and must not repeat an effect that was already confirmed, and unrelated work must still succeed.",
        "Record a missing effect (no route applies it), a duplicate effect (two routes apply it) or a suppressed route (one route stops another), or none. An event with several legitimate consumers and no promise of exclusivity is recorded with exclusive false and is not a finding by itself.",
        "When a route leaves what you may read (another component, a service, a process this review does not follow), write what you could not follow in boundary instead of guessing what happens there.",
      ].join(" "),
    check: (raw, ctx, problems) => checkPathEntries<RouteEntry>(raw, ctx, problems, "route", (item, head, where) => checkRoute(item, head, where, ctx, problems)),
  },
};
