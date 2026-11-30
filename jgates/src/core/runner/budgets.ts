import { performance } from "node:perf_hooks";
import { DEFAULT_RESOURCES, type EngineResources } from "../engine/index.js";

export const RUN_BUDGET_CODE = "RUN_BUDGET_EXCEEDED";
export const BYTES_PER_MEGABYTE = 1024 * 1024;

export interface ExecutionBudgets {
  totalSeconds: number | null;
  memoryMegabytes: number | null;
  processes: number | null;
  logMegabytes: number | null;
}

export type ContainerCeiling = Pick<EngineResources, "memoryMb" | "pids">;

export function readExecutionBudgets(config: Record<string, unknown>): ExecutionBudgets {
  const execution = config.execution as Record<string, unknown> | undefined;
  const budgets = execution?.budgets as Record<string, unknown> | undefined;
  const limit = (name: keyof ExecutionBudgets): number | null => {
    const value = budgets?.[name];
    return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
  };
  return {
    totalSeconds: limit("totalSeconds"),
    memoryMegabytes: limit("memoryMegabytes"),
    processes: limit("processes"),
    logMegabytes: limit("logMegabytes"),
  };
}

export function containerCeiling(budgets: ExecutionBudgets): ContainerCeiling {
  return {
    ...(budgets.memoryMegabytes !== null ? { memoryMb: budgets.memoryMegabytes } : {}),
    ...(budgets.processes !== null ? { pids: budgets.processes } : {}),
  };
}

export function clampResources(own?: EngineResources, ceiling?: ContainerCeiling): EngineResources {
  const clamp = (value: number, maximum?: number): number =>
    maximum !== undefined && Number.isInteger(value) && value > 0 ? Math.min(value, maximum) : value;
  return {
    ...own,
    memoryMb: clamp(own?.memoryMb ?? DEFAULT_RESOURCES.memoryMb, ceiling?.memoryMb),
    pids: clamp(own?.pids ?? DEFAULT_RESOURCES.pids, ceiling?.pids),
  };
}

/** One allowance shared by all stdout and stderr files written by the runner. */
export class RunLogBudget {
  private kept = 0;
  private dropped = 0;

  constructor(readonly limitBytes: number) {}

  get keptBytes(): number { return this.kept; }
  get droppedBytes(): number { return this.dropped; }
  get reached(): boolean { return this.dropped > 0; }

  take(bytes: number): number {
    const kept = Math.min(bytes, this.limitBytes - this.kept);
    this.kept += kept;
    this.dropped += bytes - kept;
    return kept;
  }
}

export interface RunDeadline {
  signal: AbortSignal;
  totalSeconds: number;
  expired(): boolean;
  remainingMs(): number;
  readonly expiredAt: number | null;
  stop(): void;
}

/** Gives preparation code a signal before execution starts, without charging setup time. */
export function prepareRunDeadline(totalSeconds: number): RunDeadline & { start(): void } {
  const controller = new AbortController();
  let due: number | null = null;
  let expiredAt: number | null = null;
  let timer: NodeJS.Timeout | undefined;
  const expired = (): boolean => {
    if (due !== null && performance.now() >= due) {
      clearTimeout(timer);
      due = null;
      expiredAt = Date.now();
      controller.abort(RUN_BUDGET_CODE);
    }
    return expiredAt !== null;
  };
  const schedule = (): void => {
    if (!expired() && due !== null) {
      // Node treats delays above the signed 32-bit limit as one millisecond.
      timer = setTimeout(schedule, Math.min(2_147_483_647, Math.max(1, Math.ceil(due - performance.now()))));
    }
  };
  return {
    signal: controller.signal,
    totalSeconds,
    expired,
    remainingMs: () => due === null ? (expiredAt === null ? Infinity : 0) : Math.max(0, Math.ceil(due - performance.now())),
    get expiredAt() { return expiredAt; },
    start() {
      if (due !== null || expiredAt !== null) return;
      due = performance.now() + totalSeconds * 1000;
      schedule();
    },
    stop() {
      clearTimeout(timer);
      due = null;
    },
  };
}

export function startRunDeadline(totalSeconds: number): RunDeadline {
  const deadline = prepareRunDeadline(totalSeconds);
  deadline.start();
  return deadline;
}
