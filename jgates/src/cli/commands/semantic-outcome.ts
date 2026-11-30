import { EXIT_CODES } from "../../core/contract/index.js";
import type { RunResult } from "../../core/run/types.js";

export function finalOutcome(results: readonly RunResult[], notStarted: readonly string[], stopped: string | null): { exitCode: number } {
  if (stopped === "cancelled") return { exitCode: EXIT_CODES.cancelled };
  const worst = results.reduce((code, result) => Math.max(code, result.exitCode), 0);
  return { exitCode: worst === 0 && notStarted.length > 0 ? EXIT_CODES.incomplete : worst };
}
