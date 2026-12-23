import { useCallback, useState } from "react";
import type { FieldView } from "./model";

export interface FieldProblems {
  /** The first problem of what is typed and is not a value yet (null: none); the form does not save while there is one. */
  problem: string | null;
  report: (field: FieldView, problem: string | null) => void;
  /** Changes with `reset`: every field shows its value again, in place of a text that never became one. */
  resetKey: number;
  reset: () => void;
}

/** What the fields of a form hold that cannot be saved (FormRenderer `onProblem` and `resetKey`). */
export function useFieldProblems(): FieldProblems {
  const [problems, setProblems] = useState<ReadonlyMap<string, string>>(new Map());
  const [resetKey, setResetKey] = useState(0);
  const report = useCallback((field: FieldView, problem: string | null) => {
    setProblems((current) => {
      if ((current.get(field.id) ?? null) === problem) return current;
      const next = new Map(current);
      if (problem === null) next.delete(field.id);
      else next.set(field.id, problem);
      return next;
    });
  }, []);
  const reset = useCallback(() => setResetKey((n) => n + 1), []);
  return { problem: [...problems.values()][0] ?? null, report, resetKey, reset };
}
