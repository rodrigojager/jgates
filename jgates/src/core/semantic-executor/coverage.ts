import type { ExaminationEvidence } from "./types.js";

/** The strongest evidence for each path, including subjects the host could not make available. */
export function examinationEvidence(input: {
  subjects: string[];
  removed: ReadonlySet<string>;
  available: ReadonlySet<string>;
  declared: ReadonlySet<string>;
  observed: ReadonlySet<string>;
}): Map<string, ExaminationEvidence | null> {
  const evidence = new Map<string, ExaminationEvidence | null>();
  for (const file of input.subjects) {
    if (input.removed.has(file)) evidence.set(file, input.declared.has(file) && input.observed.has(file) ? "observed" : null);
    else if (input.observed.has(file)) evidence.set(file, "observed");
    else if (!input.available.has(file)) evidence.set(file, null);
    else evidence.set(file, input.declared.has(file) ? "declared" : "available");
  }
  return evidence;
}
