// Question `traces`: one guarantee followed both ways through the code the hunting context read. Forward, an input is
// followed through its transformation and validation to its final effect, one step per location. Backward, the hunt
// starts at a sensitive effect (a persistent write, a privileged call, a consumer) and lists every in-scope producer that
// reaches it, each with whether it is guarded and by what. The two traces are reconciled in one sentence, alternate
// callers included: a producer that reaches the effect without the guard the forward trace relies on is the defect, and
// a producer that already has an equivalent guard is the disproof. A link the context may not follow (another
// component, a service, a file outside the scope) is recorded as unresolved, never guessed.
//
// Only what the context read is credited: a step or a producer that cites a file this context did not read, or one it
// may not read, is not kept as a location; it is moved to `unresolved` with that reason, so the reader sees the link was
// not followed. An entry describes how the review read the code; it does not prove that the effect occurs.
import type { ArtifactCheckContext } from "../../../semantic-executor/index.js";
import { isObj, list, str } from "../../complementary/shared.js";
import { checkPathEntries, PATH_ENTRY_LIMIT, readRef, type PathRef } from "./routes.js";
import type { QuestionContext, ReviewQuestion } from "./types.js";

export const TRACES_QUESTION_ID = "traces";

export interface TraceProducer extends PathRef {
  /** The producer validates or otherwise guards what it hands to the effect. */
  guarded: boolean;
  /** What guards it (null when nothing does). */
  guard: string | null;
}

export interface TraceEntry {
  key: string;
  guarantee_key: string;
  forward: Array<PathRef & { step: string }>;
  backward: { effect: PathRef; producers: TraceProducer[] };
  /** How the two traces agree, alternate callers included: the defect or the disproof. */
  reconciled: string;
  /** Links the context did not follow: past a boundary, or citing code it did not read. */
  unresolved: Array<{ link: string; reason: string }>;
}

const MAX_STEPS = 12;
const MAX_PRODUCERS = 10;
const MAX_UNRESOLVED = 10;

/** A location the context read and may read; otherwise null, with the problem pushed (never credited). */
function credited(raw: unknown, ctx: ArtifactCheckContext, problems: string[], where: string): PathRef | null {
  const ref = readRef(raw, ctx, problems, where);
  if (ref === false) return null;
  if (!ctx.readable(ref.path)) {
    problems.push(`${where}: ${ref.path} is outside what this review may read`);
    return null;
  }
  return ref;
}

const cited = (raw: unknown): string => (isObj(raw) ? str(raw.path, 200) : "");

function checkTrace(item: Record<string, unknown>, head: { key: string; guarantee_key: string }, where: string, ctx: ArtifactCheckContext, problems: string[]): TraceEntry | null {
  const reconciled = str(item.reconciled, 600);
  if (reconciled === "") {
    problems.push(`${where} is dropped: it needs the reconciliation of both traces`);
    return null;
  }
  const unresolved: TraceEntry["unresolved"] = [];
  const notFollowed = (link: string, reason: string): void => {
    if (unresolved.length < MAX_UNRESOLVED) unresolved.push({ link, reason });
  };
  for (const u of list(item.unresolved)) {
    const link = isObj(u) ? str(u.link, 300) : "";
    const reason = isObj(u) ? str(u.reason, 300) : "";
    if (link === "" || reason === "") {
      problems.push(`${where}: an unresolved link is left out: it needs the link and the reason`);
      continue;
    }
    notFollowed(link, reason);
  }

  const forward: TraceEntry["forward"] = [];
  for (const s of list(item.forward)) {
    const step = isObj(s) ? str(s.step, 300) : "";
    if (step === "") {
      problems.push(`${where}: a forward step is left out: it needs what happens there`);
      continue;
    }
    const ref = credited(s, ctx, problems, `${where} forward step`);
    if (!ref) {
      notFollowed(`${step} (${cited(s)})`, "not read in this review");
      continue;
    }
    forward.push({ ...ref, step });
  }
  if (forward.length === 0 || forward.length > MAX_STEPS) {
    problems.push(`${where} is dropped: the forward trace needs between 1 and ${MAX_STEPS} steps this context read`);
    return null;
  }

  const back = isObj(item.backward) ? item.backward : null;
  const effect = back ? credited(back.effect, ctx, problems, `${where} effect`) : null;
  if (!back || !effect) {
    problems.push(`${where} is dropped: the backward trace needs an effect this context read`);
    return null;
  }
  const producers: TraceProducer[] = [];
  for (const p of list(back.producers)) {
    if (!isObj(p) || typeof p.guarded !== "boolean") {
      problems.push(`${where}: a producer is left out: guarded must be true or false`);
      continue;
    }
    const guard = str(p.guard, 300);
    if (p.guarded && guard === "") {
      problems.push(`${where}: a guarded producer is left out: it needs the guard`);
      continue;
    }
    const ref = credited(p, ctx, problems, `${where} producer`);
    if (!ref) {
      notFollowed(`${p.guarded ? guard : "an unguarded producer"} (${cited(p)})`, "not read in this review");
      continue;
    }
    producers.push({ ...ref, guarded: p.guarded, guard: p.guarded ? guard : null });
  }
  if (producers.length === 0 || producers.length > MAX_PRODUCERS) {
    problems.push(`${where} is dropped: the backward trace needs between 1 and ${MAX_PRODUCERS} producers this context read`);
    return null;
  }
  return { ...head, forward, backward: { effect, producers }, reconciled, unresolved };
}

const SHAPE = `{"entries": [{"key": "short-kebab-case-key", "guarantee_key": "<a key of the plan>", "forward": [{"path": "a file you read", "line": 12, "step": "what happens to the input there"}], "backward": {"effect": {"path": "where the effect happens", "line": 40}, "producers": [{"path": "a caller or producer you read", "line": 7, "guarded": true, "guard": "what validates or guards it, or null"}]}, "reconciled": "how both traces agree, alternate callers included", "unresolved": [{"link": "a link you did not follow", "reason": "why"}]}]}`;

export const TRACES_QUESTION: ReviewQuestion = {
  id: TRACES_QUESTION_ID,
  hunt: {
    shape: SHAPE,
    instructions: (q: QuestionContext) =>
      [
        `For the guarantees of the plan that protect a sensitive effect (at most ${PATH_ENTRY_LIMIT[q.rigor]} entries), trace both ways through code you read.`,
        "Forward: follow an input through its transformation and validation to the final effect, one step per location.",
        "Backward: start at the effect (a persistent write, a privileged call, a consumer) and list every producer in scope that reaches it, each with whether it is guarded and by what. Include alternate callers, not only the one the forward trace followed.",
        "Reconcile both traces in one sentence: a producer that reaches the effect without the guard the forward trace relies on is the defect; when it already has an equivalent guard, say why that disproves the suspicion.",
        "Cite only locations you read. Stop at the scope boundary: a link to another component, a service or a file you may not read goes in unresolved with the reason, never guessed.",
      ].join(" "),
    check: (raw, ctx, problems) => checkPathEntries<TraceEntry>(raw, ctx, problems, "trace", (item, head, where) => checkTrace(item, head, where, ctx, problems)),
  },
};
