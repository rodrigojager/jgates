// The artifacts a context must end with, and their validation. A stage's claims (what it examined, its candidates, a
// verdict) are accepted only from an artifact that parses and validates here; claims about files the context never
// saw, unknown candidates or evidence that points nowhere are dropped or make the artifact invalid. What a model says
// about its own progress outside the artifact is never taken.
import { normalizeScopePath } from "../semantic-scope/index.js";
import { candidateInput, type CandidateInput } from "./host-tools.js";
import { CONFIRMATIONS, SEVERITY_SHAPE, type ArtifactCheck, type ArtifactCheckContext, type ArtifactContract, type Confirmation, type Evidence } from "./types.js";

export const EXPLORATION_SHAPE = `{"summary": "what you examined and concluded", "examined": ["workspace-relative paths you actually read"], "gaps": [{"path": "optional path", "reason": "what you could not examine and why"}], "candidates": [{"title": "...", "path": "...", "line": 12, "severity": "${SEVERITY_SHAPE}", "category": "...", "rationale": "..."}]}`;
export const VERDICT_SHAPE = `{"candidateId": "C1", "confirmation": "confirmed|rejected|needs-validation", "reason": "why", "evidence": [{"path": "workspace-relative path you read", "line": 12, "note": "what it shows"}]}`;

export function artifactShape(contract: ArtifactContract): string {
  return contract.kind === "exploration" ? EXPLORATION_SHAPE : contract.kind === "verdict" ? VERDICT_SHAPE : contract.shape;
}

/**
 * The longest run of stray closing characters dropped after a complete object. Real answers closed one string or one
 * bracket pair too many (`"}` and `]}` after the object); eight characters cover that with room to spare and are far
 * too few to hold a second answer.
 */
export const MAX_STRAY_TAIL = 8;
/** What a stray tail may hold: closing punctuation and whitespace only. */
const STRAY_TAIL = /^["'\]})`\s]+$/;

/** Where the first top-level object of `body` ends (the index after its closing brace), or null when it never closes. */
function firstObjectEnd(body: string): number | null {
  if (body[0] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (inString) {
      // A brace or a bracket inside a string is text; an escaped quote does not end the string.
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return null;
}

/**
 * The closing brackets an answer needed at its end, when every value is complete and only the last run of closing
 * brackets is miscounted: real answers with deeply nested plans (the general review's guarantees and failure classes)
 * ended `]}}` where `]}]}}` was needed, or `}}}}` where `]}}}` was, and the repair request repeated the slip. The run of
 * `]` and `}` the model sent at the end (non-empty, at most MAX_STRAY_TAIL, one or two brackets short of the needed
 * count) is replaced by the closers the open containers need. A string left open, a closing bracket that does not match
 * before that run, or an answer that sent no closing bracket at all (it may be cut short) is not rewritten.
 */
function rebalancedTail(body: string): { text: string; sent: string; used: string } | null {
  if (body[0] !== "{") return null;
  let tailStart = body.length;
  while (tailStart > 0 && /[\]}\s]/.test(body[tailStart - 1] ?? "")) tailStart--;
  const sent = body.slice(tailStart).replace(/\s+/g, "");
  if (sent === "" || sent.length > MAX_STRAY_TAIL) return null;
  const expected: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < tailStart; i++) {
    const c = body[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{") expected.push("}");
    else if (c === "[") expected.push("]");
    else if (c === "}" || c === "]") {
      if (expected.pop() !== c) return null;
      if (expected.length === 0) return null;
    }
  }
  if (inString || expected.length === 0 || expected.length > MAX_STRAY_TAIL) return null;
  // Too many closers after a complete object is the stray tail; this slip is one or two closers short.
  if (sent.length >= expected.length || expected.length - sent.length > 2) return null;
  const used = expected.reverse().join("");
  if (used === sent) return null;
  return { text: body.slice(0, tailStart) + used, sent, used };
}

/** How deep `duplicateKey` looks into nested objects and arrays (upstream: the same bound on answer nesting). */
export const DUPLICATE_KEY_DEPTH = 64;

/**
 * The first key an object of `text` repeats, compared after decoding its escapes (`"a"` and `"a"` are the same
 * key), in any object up to DUPLICATE_KEY_DEPTH levels deep; null when no object repeats a key. `text` is JSON the
 * parser already accepted: JSON.parse keeps the last value of a repeated key, so a repeated key would otherwise pass
 * silently with half of the answer dropped.
 */
export function duplicateKey(text: string): string | null {
  // One frame per open container: the keys of an object, null for an array or a container past the depth bound.
  const frames: Array<Set<string> | null> = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{") frames.push(frames.length < DUPLICATE_KEY_DEPTH ? new Set<string>() : null);
    else if (c === "[") frames.push(null);
    else if (c === "}" || c === "]") frames.pop();
    else if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      const keys = frames[frames.length - 1];
      if (!keys) continue;
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next] ?? "")) next++;
      if (text[next] !== ":") continue;
      const key = JSON.parse(text.slice(start, i + 1)) as string;
      if (keys.has(key)) return key;
      keys.add(key);
    }
  }
  return null;
}

/**
 * Parses the final text of a context as one JSON object (a fenced block is accepted); anything else is a problem.
 * One slip is tolerated, because models make it at the end of a long answer and a repair request repeats it: a complete
 * object followed only by stray closing punctuation (at most MAX_STRAY_TAIL characters among `"`, `'`, `]`, `}`, `)`,
 * backticks and whitespace). The tail is dropped and reported in `droppedTail`; the object is validated like any other.
 * With `closeTail` (the answer to a repair request, which repeated the slip of the first answer), a second slip of the
 * same kind is tolerated too: every value complete and only the last run of closing brackets one or two short (see
 * rebalancedTail); the closers are rewritten and reported in `closedTail`. A first answer with that slip still gets the
 * repair request, since an answer that stops short may have been cut.
 * Text before the object, a second object or any other text after it stays malformed. An object that repeats a key is
 * refused as `duplicate-key` (see duplicateKey), for every method, before any contract sees it.
 */
export function parseArtifactText(
  text: string | null,
  options: { closeTail?: boolean } = {},
): { value: Record<string, unknown>; droppedTail?: string; closedTail?: { sent: string; used: string } } | { code: "empty-output" | "malformed-output" | "not-an-object" | "duplicate-key"; problem: string; detail?: string } {
  const raw = (text ?? "").trim();
  if (raw === "") return { code: "empty-output", problem: "the context ended without a final answer" };
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(raw);
  const body = fenced ? (fenced[1] ?? "").trim() : raw;
  let parsed: unknown;
  let droppedTail: string | null = null;
  let closedTail: { sent: string; used: string } | null = null;
  let accepted = body;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    // The parser's own words (what it met and where) are what a repair request gives back to the model.
    const malformed = { code: "malformed-output" as const, problem: "the final answer is not valid JSON", detail: error instanceof Error ? error.message.slice(0, 300) : "" };
    const end = firstObjectEnd(body);
    const tail = end === null ? null : body.slice(end);
    let read = false;
    if (end !== null && tail !== null && tail.length <= MAX_STRAY_TAIL && STRAY_TAIL.test(tail)) {
      try {
        parsed = JSON.parse(body.slice(0, end));
        droppedTail = tail;
        accepted = body.slice(0, end);
        read = true;
      } catch {
        read = false;
      }
    }
    if (!read) {
      const rebalanced = options.closeTail ? rebalancedTail(body) : null;
      if (rebalanced === null) return malformed;
      try {
        parsed = JSON.parse(rebalanced.text);
      } catch {
        return malformed;
      }
      closedTail = { sent: rebalanced.sent, used: rebalanced.used };
      accepted = rebalanced.text;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { code: "not-an-object", problem: "the final answer is not a JSON object" };
  const repeated = duplicateKey(accepted);
  if (repeated !== null) return { code: "duplicate-key", problem: `the final answer repeats the key ${JSON.stringify(repeated.slice(0, 120))} in one object; every key appears once` };
  return { value: parsed as Record<string, unknown>, ...(droppedTail !== null ? { droppedTail } : {}), ...(closedTail !== null ? { closedTail } : {}) };
}

const str = (v: unknown, max: number): string => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export interface ExplorationArtifact {
  summary: string;
  examined: string[];
  gaps: Array<{ path?: string; reason: string }>;
  candidates: CandidateInput[];
}

function checkExploration(value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck {
  const problems: string[] = [];
  const summary = str(value.summary, 2000);
  if (summary === "") return { ok: false, problems: ["summary is required"] };
  const examined: string[] = [];
  for (const raw of Array.isArray(value.examined) ? value.examined : []) {
    const p = typeof raw === "string" ? normalizeScopePath(raw) : null;
    if (p && ctx.seen.has(p)) examined.push(p);
    else problems.push(`examined ${JSON.stringify(String(raw).slice(0, 120))} is dropped: this context never read it`);
  }
  const gaps: ExplorationArtifact["gaps"] = [];
  for (const g of Array.isArray(value.gaps) ? value.gaps : []) {
    if (!g || typeof g !== "object") continue;
    const reason = str((g as Record<string, unknown>).reason, 500);
    if (reason === "") continue;
    const p = typeof (g as Record<string, unknown>).path === "string" ? normalizeScopePath(String((g as Record<string, unknown>).path)) : null;
    gaps.push({ ...(p ? { path: p } : {}), reason });
  }
  const candidates: CandidateInput[] = [];
  for (const c of Array.isArray(value.candidates) ? value.candidates : []) {
    if (!c || typeof c !== "object") {
      problems.push("a candidate is not an object");
      continue;
    }
    const parsed = candidateInput(c as Record<string, unknown>);
    if ("problems" in parsed) problems.push(`a candidate is dropped: ${parsed.problems.join("; ")}`);
    else if (!ctx.seen.has(parsed.path)) problems.push(`the candidate at ${parsed.path} is dropped: this context never read it`);
    else if (parsed.line !== null && (ctx.lines(parsed.path) ?? Infinity) < parsed.line) problems.push(`the candidate at ${parsed.path}:${parsed.line} is dropped: the file has no such line`);
    else candidates.push(parsed);
  }
  const artifact: ExplorationArtifact = { summary, examined: [...new Set(examined)], gaps, candidates };
  return { ok: true, problems, value: artifact as unknown as Record<string, unknown> };
}

export interface VerdictArtifact {
  candidateId: string;
  confirmation: Confirmation;
  reason: string;
  evidence: Evidence[];
}

function checkVerdict(value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck {
  const problems: string[] = [];
  const candidate = ctx.candidate;
  if (!candidate) return { ok: false, problems: ["a verdict needs a candidate"] };
  if (String(value.candidateId ?? "") !== candidate.id) problems.push(`candidateId must be ${candidate.id}`);
  const confirmation = String(value.confirmation ?? "") as Confirmation;
  if (!CONFIRMATIONS.includes(confirmation)) problems.push(`confirmation must be one of ${CONFIRMATIONS.join(", ")}`);
  const reason = str(value.reason, 2000);
  if (reason === "") problems.push("reason is required");
  const evidence: Evidence[] = [];
  for (const e of Array.isArray(value.evidence) ? value.evidence : []) {
    if (!e || typeof e !== "object") {
      problems.push("an evidence entry is not an object");
      continue;
    }
    const rec = e as Record<string, unknown>;
    const p = typeof rec.path === "string" ? normalizeScopePath(rec.path) : null;
    if (!p) {
      problems.push("an evidence path is not a workspace-relative path");
      continue;
    }
    if (!ctx.seen.has(p)) {
      problems.push(`evidence ${p} was never read by this context`);
      continue;
    }
    let line = rec.line === undefined || rec.line === null ? undefined : rec.line;
    const total = line === undefined ? null : ctx.lines(p);
    // An empty file has no line, and its line 1 is the file itself: models cite it to show the file is empty (a real
    // challenge did, again after the repair request). The reference keeps the file without a line.
    if (line === 1 && total === 0) line = undefined;
    if (line !== undefined) {
      if (typeof line !== "number" || !Number.isInteger(line) || line < 1 || (total !== null && line > total)) {
        problems.push(`evidence ${p}:${String(line)} points to no line of the file`);
        continue;
      }
    }
    const note = str(rec.note, 500);
    evidence.push({ path: p, ...(typeof line === "number" ? { line } : {}), ...(note ? { note } : {}) });
  }
  if ((confirmation === "confirmed" || confirmation === "rejected") && evidence.length === 0) problems.push(`a ${confirmation} verdict needs at least one evidence reference this context read`);
  if (problems.length > 0) return { ok: false, problems };
  const verdict: VerdictArtifact = { candidateId: candidate.id, confirmation, reason, evidence };
  return { ok: true, problems: [], value: verdict as unknown as Record<string, unknown> };
}

/** The host work after a valid custom artifact (contract.settle); a failure makes the artifact invalid. */
export async function settleArtifact(contract: ArtifactContract, check: ArtifactCheck, ctx: ArtifactCheckContext, signal: AbortSignal): Promise<ArtifactCheck> {
  if (contract.kind !== "custom" || !contract.settle || !check.ok) return check;
  try {
    return await contract.settle(check, ctx, signal);
  } catch (error) {
    return { ok: false, problems: [...check.problems, `the host step after the artifact failed: ${error instanceof Error ? error.message : String(error)}`] };
  }
}

/** Validates the parsed artifact of a context against its stage's contract. */
export function validateArtifact(contract: ArtifactContract, value: Record<string, unknown>, ctx: ArtifactCheckContext): ArtifactCheck {
  if (contract.kind === "exploration") return checkExploration(value, ctx);
  if (contract.kind === "verdict") return checkVerdict(value, ctx);
  try {
    return contract.validate(value, ctx);
  } catch (error) {
    return { ok: false, problems: [`the artifact check failed: ${error instanceof Error ? error.message : String(error)}`] };
  }
}
