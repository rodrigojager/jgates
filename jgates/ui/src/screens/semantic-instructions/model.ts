// What the instruction routes answer (server/routes/semantic-instructions.ts) and how the screen groups it: a method's
// parts become the entries a person opens (objective, criteria, one per stage, the method's extra instructions), and a
// stage's two files (the replacement and the addition) are one entry with a choice between them.
import { t, tOr } from "../../i18n";
import { methodName, stageLabel } from "../semantic-results/handover";

/** A problem of an instruction file: the sentence in the person's language and the part it belongs to (null: none). */
export interface ProblemView {
  code: string;
  file: string;
  method: string | null;
  part: string | null;
  message: string;
}

export type InstructionMode = "replace" | "append";

/** One part without its texts, as the list carries it. */
export interface PartSummary {
  /** null: the part shared by every method (global-extra). */
  method: string | null;
  part: string;
  mode: InstructionMode;
  stage: { id: string; label: string } | null;
  /** The project's file of the part, relative to the project. */
  file: string;
  state: "default" | "customized";
  /** The hash of the project's text (null: none, or its file has a problem). */
  sha256: string | null;
  sameAsDefault: boolean;
  problems: ProblemView[];
}

/** One part with its texts: the method's own (null for an addition) and the project's. */
export interface PartTexts extends PartSummary {
  defaultText: string | null;
  currentText: string | null;
}

export interface MethodView {
  id: string;
  title: string;
  available: boolean;
  /** What a review of the method records: a part of its own, or the extra instructions of every method. */
  customized: boolean;
  criteriaStages: string[];
  parts: PartSummary[];
}

/** GET /api/semantic/instructions. */
export interface InstructionsList {
  folder: string;
  source: "project" | "policy";
  limitBytes: number;
  editable: boolean;
  locked: { reason: "governed"; policy: string } | null;
  problems: ProblemView[];
  global: PartSummary;
  methods: MethodView[];
}

/** The answer of a write: the part as it is now and the whole list again. */
export interface WriteAnswer {
  part: PartTexts | null;
  instructions: InstructionsList;
}

/** The entry of the methods list that stands for the instructions every method gets. */
export const ALL_METHODS = "*";

export const partKey = (part: { method: string | null; part: string }): string => `${part.method ?? ALL_METHODS}/${part.part}`;

/** What a person opens: a part that replaces the method's text, a part that adds to it, or both (a stage). */
export interface Entry {
  id: string;
  kind: "objective" | "criteria" | "stage" | "extra" | "global";
  stage: { id: string; label: string; position: number; total: number } | null;
  replace: PartSummary | null;
  append: PartSummary | null;
}

export const entryParts = (entry: Entry): PartSummary[] => [entry.replace, entry.append].filter((p): p is PartSummary => p !== null);
export const entryCustomized = (entry: Entry): boolean => entryParts(entry).some((p) => p.state === "customized");
export const entryProblems = (entry: Entry): ProblemView[] => entryParts(entry).flatMap((p) => p.problems);

/** The entries of a method, in the order a review uses them. */
export function entriesOf(method: MethodView): Entry[] {
  const entries: Entry[] = [];
  const stages = method.parts.filter((p) => p.mode === "replace" && p.stage !== null);
  for (const part of method.parts) {
    if (part.part === "objective") entries.push({ id: partKey(part), kind: "objective", stage: null, replace: part, append: null });
    else if (part.part === "criteria") entries.push({ id: partKey(part), kind: "criteria", stage: null, replace: part, append: null });
    else if (part.part === "extra") entries.push({ id: partKey(part), kind: "extra", stage: null, replace: null, append: part });
    else if (part.stage && part.mode === "replace") {
      const stage = part.stage;
      const append = method.parts.find((p) => p.mode === "append" && p.stage?.id === stage.id) ?? null;
      entries.push({ id: partKey(part), kind: "stage", stage: { ...stage, position: stages.indexOf(part) + 1, total: stages.length }, replace: part, append });
    }
  }
  return entries;
}

export const globalEntry = (global: PartSummary): Entry => ({ id: partKey(global), kind: "global", stage: null, replace: null, append: global });

/** The entry that holds a part (by the part's name), if the method has it. */
export const entryOfPart = (entries: Entry[], part: string): Entry | undefined => entries.find((e) => entryParts(e).some((p) => p.part === part));

/** The name of a method as the rest of the interface shows it. */
export const methodLabel = (id: string): string => methodName(id);

/**
 * The name of a stage: the word the run screen uses for this method's stage when it has one, else this screen's own
 * translation of the method's label, else the label the method itself gives.
 */
export function stageName(method: string | null, stage: { id: string; label: string }): string {
  const shared = stageLabel(method ? `${method}/${stage.id}` : stage.id);
  if (shared !== stage.id) return shared;
  return tOr(`semins_stage_${method ?? ""}_${stage.id}`, stage.label);
}

export function entryTitle(method: string | null, entry: Entry): string {
  if (entry.kind === "stage" && entry.stage) return t("semins_entry_stage", { position: entry.stage.position, name: stageName(method, entry.stage) });
  return t(`semins_entry_${entry.kind}`);
}

/** The size of a text as the limit counts it: bytes of UTF-8. */
export const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** A text as the server stores it (LF line endings, no blank space around it), to tell a change from a difference of form. */
export const normalized = (text: string): string => text.replace(/\r\n?/g, "\n").trim();

/** What a person typed and did not save. */
export interface Draft {
  /** The text as typed. */
  text: string;
  /** The hash of the project's text the typing started from (null: there was none): what a save must still find on disk. */
  base: string | null;
  /** Whether saving it would change the file (blank space around a text is not a change). */
  dirty: boolean;
}
