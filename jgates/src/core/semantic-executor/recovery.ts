import { translator } from "../../i18n/index.js";
import { artifactShape, parseArtifactText, settleArtifact, validateArtifact } from "./artifacts.js";
import type { ContextRunResult, ContextStatus } from "./backends.js";
import type { ArtifactCheck, ArtifactCheckContext, ArtifactContract } from "./types.js";

type RepairCode = "malformed-output" | "invalid-field" | "not-an-object" | "empty-output" | "duplicate-key";
type ParsedArtifact = ReturnType<typeof parseArtifactText>;

interface RecoveryInput {
  first: ContextRunResult;
  contract: ArtifactContract;
  checkContext: ArtifactCheckContext;
  candidateId: string | null;
  signal: AbortSignal;
  repair: (brief: string) => Promise<ContextRunResult>;
}

interface RecoveryResult {
  result: ContextRunResult;
  parsed: ParsedArtifact | null;
  check: ArtifactCheck | null;
  repair: { attempted: boolean; status: ContextStatus | null; outcome: "repaired" | "failed" | "no-budget" | null };
}

const REPAIR_ANSWER_CHARS = 200_000;

export function repairBrief(input: { code: RepairCode; problems: string[]; answer: string; candidateId: string | null; shape: string }): string {
  const shape = input.candidateId === null
    ? input.shape
    : input.shape.replace(/("candidateId"\s*:\s*)"C1"/, `$1"${input.candidateId}"`);
  return [
    input.code === "malformed-output" ? "Your final answer was not valid JSON." : `Your final answer failed validation (${input.code}).`,
    ...input.problems,
    ...(input.candidateId === null ? [] : [`candidateId must be ${input.candidateId}. Keep only claims and evidence about that candidate.`]),
    "Return one valid JSON object and nothing else. Correct the reported problems and preserve the supported claims and evidence. Do not invent a verdict or evidence, and do not read or examine anything again.",
    `Required output: ${shape}`,
    "",
    "The answer you sent:",
    input.answer.slice(0, REPAIR_ANSWER_CHARS),
  ].join("\n");
}

export async function recoverArtifact(input: RecoveryInput): Promise<RecoveryResult> {
  const { first, contract, checkContext, signal } = input;
  let result = first;
  let repairCode: RepairCode | null = null;
  const repair: RecoveryResult["repair"] = { attempted: false, status: null, outcome: null };
  // The answer to a repair request may also have its last closing brackets rewritten (parseArtifactText closeTail).
  const inspect = (answer: ContextRunResult, closeTail = false) => {
    const parsed = answer.status === "answered" ? parseArtifactText(answer.text, { closeTail }) : null;
    const check = parsed && "value" in parsed ? validateArtifact(contract, parsed.value, checkContext) : null;
    return { parsed, check };
  };
  let { parsed, check } = inspect(first);
  if (parsed && !check?.ok && !first.tokens?.overrun && !signal.aborted) {
    const problem = "value" in parsed
      ? { code: "invalid-field" as const, problems: check?.problems ?? [] }
      : { code: parsed.code, problems: [parsed.problem, ...(parsed.detail ? [`What the JSON parser reported: ${parsed.detail}`] : [])] };
    repairCode = problem.code;
    const next = await input.repair(repairBrief({
      ...problem,
      answer: first.text ?? "",
      candidateId: input.candidateId,
      shape: artifactShape(contract),
    }));
    repair.status = next.status;
    repair.attempted = next.turns > 0;
    repair.outcome = next.status === "budget" ? "no-budget" : "failed";
    // Preserve the original artifact problem if the repair produced no answer. Cancellation still stops the run.
    const useRepair = next.status === "cancelled" || (next.status === "answered" && Boolean(next.text?.trim()));
    if (useRepair) ({ parsed, check } = inspect(next, true));
    result = {
      ...(useRepair ? next : first),
      turns: first.turns + next.turns,
      notes: [...first.notes, ...next.notes],
    };
  }
  // Only the chosen validated artifact reaches the host step, which can execute external checks.
  if (check && !signal.aborted) check = await settleArtifact(contract, check, checkContext, signal);
  if (repair.status === "answered" && check?.ok && !signal.aborted) repair.outcome = "repaired";
  if (repair.outcome) {
    const message = translator("semantic", "en");
    const malformed = repairCode === "malformed-output";
    const key = repair.outcome === "no-budget" ? "semantic_artifact_repair_no_budget"
      : repair.outcome === "repaired" ? (malformed ? "semantic_artifact_json_repaired" : "semantic_artifact_repair_repaired")
      : malformed && parsed && !("value" in parsed) && parsed.code === "malformed-output"
        ? "semantic_artifact_json_repair_failed" : "semantic_artifact_repair_failed";
    result.notes.push(message(key, { status: repair.status ?? "" }));
  }
  return { result, parsed, check, repair };
}
