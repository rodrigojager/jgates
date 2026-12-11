// The one place that computes the instructions in effect for a method: the module with the project's replacements
// and additions applied, the list of the parts that were customized (file and hash, never the text) and the problems
// of the files. The executor runs the module this returns; the plan, the CLI and the editor read the same answer.
//
// A problem never applies half of a customization: the module returned is then the method's own, and the caller must
// refuse to run, so a review never goes on with instructions the person believes are customized and are not.
import fs from "node:fs";
import type { InvestigationModule, InvestigationStageSpec } from "../semantic-executor/types.js";
import {
  APPEND_SUFFIX,
  CRITERIA_FILE,
  EXTRA_FILE,
  INSTRUCTIONS_FOLDER,
  OBJECTIVE_FILE,
  README_FILE,
  STAGE_SUFFIX,
  absoluteOf,
  entriesOf,
  instructionFile,
  isProblem,
  isReadme,
  readInstructionFile,
  stageAppendPart,
  stagePart,
  staysInside,
  type CustomizedPart,
  type FolderEntry,
  type InstructionMode,
  type InstructionPartName,
  type InstructionProblem,
  type InstructionText,
} from "./files.js";

/** project: the workspace's own files. policy: the files of a CI policy folder (governed use). */
export type InstructionSource = "project" | "policy";

export interface InstructionLocation {
  /** The folder the review's configuration is read from: the workspace, or the CI policy in governed use. */
  configDir: string;
  /** The folder is a CI policy apart from the project: the project's own instruction files are never read. */
  governed?: boolean;
}

/** One editable part of a method: its name, the file that customizes it and the text it has without one. */
export interface InstructionPartSpec {
  part: InstructionPartName;
  mode: InstructionMode;
  /** The file name inside the method's folder. */
  fileName: string;
  /** The stage of a stage part. */
  stage?: { id: string; label: string };
  /** The method's own text a replacement takes the place of (null: an addition has no text of the method). */
  defaultText: string | null;
}

/** The editable parts of a method, in the order they are shown. */
export function instructionPartsOf(module: InvestigationModule): InstructionPartSpec[] {
  const parts: InstructionPartSpec[] = [{ part: "objective", mode: "replace", fileName: OBJECTIVE_FILE, defaultText: module.objective }];
  if (module.criteria !== undefined) parts.push({ part: "criteria", mode: "replace", fileName: CRITERIA_FILE, defaultText: module.criteria });
  for (const stage of module.stages) {
    const of = { id: stage.id, label: stage.label };
    parts.push({ part: stagePart(stage.id), mode: "replace", fileName: `${stage.id}${STAGE_SUFFIX}`, stage: of, defaultText: stage.instructions });
    parts.push({ part: stageAppendPart(stage.id), mode: "append", fileName: `${stage.id}${APPEND_SUFFIX}`, stage: of, defaultText: null });
  }
  parts.push({ part: "extra", mode: "append", fileName: EXTRA_FILE, defaultText: null });
  return parts;
}

/** The file names a method's folder may hold, for the message that names them. */
export const validFileNames = (module: InvestigationModule): string[] => [...instructionPartsOf(module).map((p) => p.fileName), README_FILE];

/** What lies directly in the instructions folder. */
export interface InstructionTree {
  exists: boolean;
  /** false: the folder itself cannot be used (it leads outside the configuration folder, or is not a folder). */
  usable: boolean;
  /** Problems of the folder itself and of the files directly in it. */
  problems: InstructionProblem[];
  /** extra.md directly in the folder: added to every stage of every method. */
  globalExtra: InstructionText | null;
  /** The folders directly in it: one per method the project customizes, known or not. */
  folders: string[];
}

const detailOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 200);

export function readInstructionTree(configDir: string): InstructionTree {
  const tree: InstructionTree = { exists: false, usable: true, problems: [], globalExtra: null, folders: [] };
  const root = absoluteOf(configDir, INSTRUCTIONS_FOLDER);
  const unusable = (problem: Pick<InstructionProblem, "code" | "params">): InstructionTree => ({ ...tree, exists: true, usable: false, problems: [{ ...problem, file: INSTRUCTIONS_FOLDER, method: null }] });
  try {
    fs.lstatSync(root);
  } catch (error) {
    // No folder: nothing is customized. Any other failure is a folder the person has and JGates cannot read.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? tree : unusable({ code: "SEMANTIC_INSTRUCTIONS_UNREADABLE", params: { detail: detailOf(error) } });
  }
  let entries: FolderEntry[];
  try {
    if (!staysInside(configDir, root)) return unusable({ code: "SEMANTIC_INSTRUCTIONS_OUTSIDE", params: {} });
    if (!fs.statSync(root).isDirectory()) return unusable({ code: "SEMANTIC_INSTRUCTIONS_UNREADABLE", params: { detail: "it is not a folder" } });
    entries = entriesOf(root);
  } catch (error) {
    return unusable({ code: "SEMANTIC_INSTRUCTIONS_UNREADABLE", params: { detail: detailOf(error) } });
  }
  tree.exists = true;
  for (const entry of entries) {
    if (entry.directory) tree.folders.push(entry.name);
    else if (isReadme(entry.name)) continue;
    else if (entry.name === EXTRA_FILE) {
      const read = readInstructionFile(configDir, instructionFile(EXTRA_FILE), null);
      if (isProblem(read)) tree.problems.push(read);
      else tree.globalExtra = read;
    } else tree.problems.push({ code: "SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE", file: instructionFile(entry.name), method: null, params: {} });
  }
  return tree;
}

/** The files of one method's folder: the usable texts by part, and the problems of the rest. */
export interface MethodFolder {
  texts: Map<InstructionPartName, InstructionText>;
  problems: InstructionProblem[];
}

export function readMethodFolder(configDir: string, module: InvestigationModule, method: string = module.id): MethodFolder {
  const out: MethodFolder = { texts: new Map(), problems: [] };
  const folder = instructionFile(method);
  const dir = absoluteOf(configDir, folder);
  const problem = (code: InstructionProblem["code"], file: string, params: InstructionProblem["params"] = {}): void => {
    out.problems.push({ code, file, method, params });
  };
  let entries: FolderEntry[];
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return out;
    if (!staysInside(configDir, dir)) {
      problem("SEMANTIC_INSTRUCTIONS_OUTSIDE", folder);
      return out;
    }
    entries = entriesOf(dir);
  } catch (error) {
    problem("SEMANTIC_INSTRUCTIONS_UNREADABLE", folder, { detail: detailOf(error) });
    return out;
  }
  const specs = instructionPartsOf(module);
  const valid = validFileNames(module).join(", ");
  for (const entry of entries) {
    const file = instructionFile(method, entry.name);
    if (!entry.directory && isReadme(entry.name)) continue;
    const spec = entry.directory ? undefined : specs.find((s) => s.fileName === entry.name);
    if (!spec) {
      problem("SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE", file, { method, valid });
      continue;
    }
    const read = readInstructionFile(configDir, file, method);
    if (isProblem(read)) {
      out.problems.push(read);
      continue;
    }
    if (spec.part === "criteria") {
      const unusable = criteriaProblems(module, read.text);
      if (unusable.length > 0) {
        problem("SEMANTIC_INSTRUCTIONS_CRITERIA", file, { method, detail: unusable.join("; ") });
        continue;
      }
    }
    out.texts.set(spec.part, read);
  }
  return out;
}

/** What the module's own check says about a custom criteria text (a check that throws counts as a problem). */
export function criteriaProblems(module: InvestigationModule, text: string): string[] {
  try {
    return module.checkCriteria?.(text) ?? [];
  } catch (error) {
    return [`the criteria could not be checked: ${detailOf(error)}`];
  }
}

export interface ResolvedInstructions {
  /**
   * The module in effect. With a problem it is the method's own module, unchanged: the caller must refuse to run
   * instead of running a customization that was only partly read.
   */
  module: InvestigationModule;
  source: InstructionSource;
  /** Whether a file of the project changes what this method is told. */
  customized: boolean;
  /** The parts the files customize, in the method's order (also listed when another file has a problem). */
  parts: CustomizedPart[];
  /** Problems of this method's files and of the instructions folder itself. */
  problems: InstructionProblem[];
}

/** The module with the texts applied: replacements take the place of the method's text, additions go to every stage they name. */
function applyTexts(module: InvestigationModule, texts: ReadonlyMap<InstructionPartName, InstructionText>, globalExtra: InstructionText | null): InvestigationModule {
  if (texts.size === 0 && !globalExtra) return module;
  const textOf = (part: InstructionPartName): string | undefined => texts.get(part)?.text;
  // From the most general to the most specific: the project's, the method's, the stage's.
  const shared = [globalExtra?.text, textOf("extra")];
  const stages = module.stages.map((stage): InvestigationStageSpec => {
    const replaced = textOf(stagePart(stage.id));
    const additions = [...shared, textOf(stageAppendPart(stage.id))].filter((t): t is string => t !== undefined).join("\n\n");
    if (replaced === undefined && additions === "") return stage;
    return { ...stage, ...(replaced !== undefined ? { instructions: replaced } : {}), ...(additions !== "" ? { additions } : {}) };
  });
  const criteria = module.criteria !== undefined ? (textOf("criteria") ?? module.criteria) : undefined;
  return { ...module, objective: textOf("objective") ?? module.objective, ...(criteria !== undefined ? { criteria } : {}), stages };
}

/** The folder of a method when the instructions folder can be used at all (nothing otherwise). */
export function methodFolderIn(tree: InstructionTree, configDir: string, module: InvestigationModule, method: string = module.id): MethodFolder {
  return tree.usable && tree.exists ? readMethodFolder(configDir, module, method) : { texts: new Map(), problems: [] };
}

/**
 * The answer for one method, given what lies directly in the instructions folder. `method` names the folder: the
 * method ID, which is also the ID of its module.
 */
export function resolveInTree(
  tree: InstructionTree,
  location: InstructionLocation,
  module: InvestigationModule,
  method: string = module.id,
  folder: MethodFolder = methodFolderIn(tree, location.configDir, module, method),
): ResolvedInstructions {
  const source: InstructionSource = location.governed ? "policy" : "project";
  const problems = [...tree.problems, ...folder.problems];
  const parts: CustomizedPart[] = [];
  for (const spec of instructionPartsOf(module)) {
    const text = folder.texts.get(spec.part);
    if (text) parts.push({ method, part: spec.part, file: text.file, mode: spec.mode, sha256: text.sha256 });
  }
  if (tree.globalExtra) parts.push({ method, part: "global-extra", file: tree.globalExtra.file, mode: "append", sha256: tree.globalExtra.sha256 });
  return {
    module: problems.length > 0 ? module : applyTexts(module, folder.texts, tree.globalExtra),
    source,
    customized: parts.length > 0,
    parts,
    problems,
  };
}

/**
 * The instructions in effect for one method. `location.configDir` is the folder the review's configuration is read
 * from, so in governed use the policy's files apply and the project's are never read.
 */
export function resolveInstructions(location: InstructionLocation, module: InvestigationModule): ResolvedInstructions {
  return resolveInTree(readInstructionTree(location.configDir), location, module);
}
