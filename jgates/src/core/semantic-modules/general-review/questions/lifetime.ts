// Question `lifetime`: who owns what a guarantee depends on while it lives, and what is left when that owner goes away.
// Hunting names, per owner, the states it can reach (creation, activation, replacement, suspension, cancellation,
// recovery, disposal, restart), the subscriptions, timers, caches, handles and pending callbacks it holds with the file
// and line where each is taken and where it is released (or null when nothing releases it), and, when an identifier can
// be reused by a new owner, the guard that keeps the old owner's late completion away from the new one, or the adverse
// effect when no guard exists. Every path and line an entry cites was read by the hunting context, or the entry is
// dropped with the problem. An entry describes how the review read the code; it does not prove that a resource leaks.
import type { ArtifactCheckContext } from "../../../semantic-executor/index.js";
import { isObj, list, str } from "../../complementary/shared.js";
import { checkPathEntries, optionalText, PATH_ENTRY_LIMIT, readRef, type PathRef } from "./routes.js";
import type { QuestionContext, ReviewQuestion } from "./types.js";

export const LIFETIME_QUESTION_ID = "lifetime";
export const RESOURCE_KINDS = ["subscription", "timer", "cache", "handle", "callback"] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

export interface LifetimeEntry {
  key: string;
  guarantee_key: string;
  owner: string;
  states: string[];
  resources: Array<{ kind: ResourceKind; released_at: string | null } & PathRef>;
  /** An identifier a new owner can take over while the old owner's work is pending; null when none can. */
  reuse: { identity: string; guard: string | null; effect: string | null } | null;
}

const MAX_STATES = 10;
const MAX_RESOURCES = 10;

function checkLifetime(item: Record<string, unknown>, head: { key: string; guarantee_key: string }, where: string, ctx: ArtifactCheckContext, problems: string[]): LifetimeEntry | null {
  const owner = str(item.owner, 200);
  if (owner === "") {
    problems.push(`${where} is dropped: it needs the owner`);
    return null;
  }
  const states = [...new Set(list(item.states).map((s) => str(s, 80)).filter((s) => s !== ""))];
  if (states.length === 0 || states.length > MAX_STATES) {
    problems.push(`${where} is dropped: it needs between 1 and ${MAX_STATES} states`);
    return null;
  }
  const resources: LifetimeEntry["resources"] = [];
  for (const r of list(item.resources)) {
    const kind = isObj(r) ? (String(r.kind ?? "") as ResourceKind) : ("" as ResourceKind);
    if (!RESOURCE_KINDS.includes(kind)) {
      problems.push(`${where} is dropped: every resource needs a kind (${RESOURCE_KINDS.join(", ")})`);
      return null;
    }
    const ref = readRef(r, ctx, problems, `${where} ${kind}`);
    if (ref === false) {
      problems.push(`${where} is dropped: a resource cites code this context did not read`);
      return null;
    }
    resources.push({ kind, ...ref, released_at: optionalText((r as Record<string, unknown>).released_at, 300) });
  }
  if (resources.length > MAX_RESOURCES) {
    problems.push(`${where} is dropped: at most ${MAX_RESOURCES} resources`);
    return null;
  }
  let reuse: LifetimeEntry["reuse"] = null;
  if (item.reuse !== undefined && item.reuse !== null) {
    const identity = isObj(item.reuse) ? str(item.reuse.identity, 200) : "";
    const guard = isObj(item.reuse) ? optionalText(item.reuse.guard, 400) : null;
    const effect = isObj(item.reuse) ? optionalText(item.reuse.effect, 400) : null;
    // A reused identifier is shown with what protects the new owner, or with what goes wrong without it.
    if (identity === "" || (guard === null && effect === null)) {
      problems.push(`${where} is dropped: a reuse needs the identity and its guard or, when nothing guards it, the adverse effect`);
      return null;
    }
    reuse = { identity, guard, effect };
  }
  if (resources.length === 0 && reuse === null) {
    problems.push(`${where} is dropped: it needs a resource the owner holds or an identifier it can lose to another owner`);
    return null;
  }
  return { ...head, owner, states, resources, reuse };
}

const SHAPE = `{"entries": [{"key": "short-kebab-case-key", "guarantee_key": "<a key of the plan>", "owner": "who owns the state", "states": ["created", "active", "disposed"], "resources": [{"kind": "${RESOURCE_KINDS.join("|")}", "path": "where it is taken", "line": 12, "released_at": "optional: where it is released, as path:line"}], "reuse": {"identity": "the identifier a new owner can take", "guard": "optional: what keeps the old owner's late work away", "effect": "optional: what goes wrong when nothing does"}}]}`;

export const LIFETIME_QUESTION: ReviewQuestion = {
  id: LIFETIME_QUESTION_ID,
  hunt: {
    shape: SHAPE,
    instructions: (q: QuestionContext) =>
      [
        `For the guarantees of the plan that depend on state an owner holds over time (at most ${PATH_ENTRY_LIMIT[q.rigor]} entries), name the owner and the states it can reach (creation, activation, replacement, suspension, cancellation, recovery, disposal, restart), and the subscriptions, timers, caches, handles and pending callbacks it holds, each with the file and line where it is taken and where it is released (leave released_at out when nothing releases it).`,
        "Put state loss, a change by another owner and a state that cannot be recovered first. Include the race between cleanup and completion: when an owner is disposed and a new owner takes the same identifier while the old owner's completion is pending, name the guard that protects the new owner, or the adverse effect when there is none. Consider repeated cleanup and recovery beside an independent owner.",
        "Do not assume one event loop or one language: say what the code you read does.",
      ].join(" "),
    check: (raw, ctx, problems) => checkPathEntries<LifetimeEntry>(raw, ctx, problems, "lifetime", (item, head, where) => checkLifetime(item, head, where, ctx, problems)),
  },
};
