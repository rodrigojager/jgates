// What a person sees and changes, for the plan, the CLI and the editor of the interface: every method with its
// editable parts and the state of each, the check of the whole instructions folder, and the three actions on it
// (write a file, remove one, export the methods' own texts). The same validations apply to a file a person wrote by
// hand and to a text saved through these functions.
//
// The methods are given by the caller (core/semantic binds them to the registry), so this folder depends on no module.
import fs from "node:fs";
import path from "node:path";
import { renameWithRetry } from "../fs-retry/index.js";
import type { InvestigationModule } from "../semantic-executor/types.js";
import {
  EXTRA_FILE,
  INSTRUCTIONS_FOLDER,
  MAX_INSTRUCTION_BYTES,
  README_FILE,
  absoluteOf,
  instructionFile,
  normalizeInstructionText,
  sha256Of,
  staysInside,
  textProblem,
  type CustomizedPart,
  type InstructionMode,
  type InstructionPartName,
  type InstructionProblem,
} from "./files.js";
import {
  criteriaProblems,
  instructionPartsOf,
  methodFolderIn,
  readInstructionTree,
  resolveInTree,
  validFileNames,
  type InstructionLocation,
  type InstructionPartSpec,
  type InstructionSource,
  type InstructionTree,
  type MethodFolder,
  type ResolvedInstructions,
} from "./resolve.js";

/** A method as the registry knows it. Its folder under the instructions folder is named by `id`. */
export interface InstructionMethod {
  id: string;
  title: string;
  /** null: the method's module could not be built in this installation, so its files cannot be checked. */
  module: InvestigationModule | null;
}

interface Survey {
  tree: InstructionTree;
  source: InstructionSource;
  problems: InstructionProblem[];
  rows: Array<{ method: InstructionMethod; folder: MethodFolder | null; resolved: ResolvedInstructions | null }>;
}

function survey(location: InstructionLocation, methods: readonly InstructionMethod[]): Survey {
  const tree = readInstructionTree(location.configDir);
  const known = methods.map((m) => m.id);
  const problems = [...tree.problems];
  for (const name of tree.folders) {
    if (!known.includes(name)) problems.push({ code: "SEMANTIC_INSTRUCTIONS_UNKNOWN_METHOD", file: instructionFile(name), method: null, params: { known: known.join(", ") } });
  }
  const rows = methods.map((method) => {
    if (!method.module) return { method, folder: null, resolved: null };
    const folder = methodFolderIn(tree, location.configDir, method.module, method.id);
    problems.push(...folder.problems);
    return { method, folder, resolved: resolveInTree(tree, location, method.module, method.id, folder) };
  });
  return { tree, source: location.governed ? "policy" : "project", problems, rows };
}

export interface InstructionsCheck {
  source: InstructionSource;
  /**
   * Every problem under the instructions folder: the folder itself, the files directly in it, a folder that is no
   * method's, and each method's files. One problem is enough to refuse a review.
   */
  problems: InstructionProblem[];
  /** What each method that has a module is told, by method ID. */
  methods: Map<string, ResolvedInstructions>;
}

/** Checks the whole instructions folder against the methods of this build. */
export function checkInstructions(location: InstructionLocation, methods: readonly InstructionMethod[]): InstructionsCheck {
  const s = survey(location, methods);
  const byMethod = new Map<string, ResolvedInstructions>();
  for (const row of s.rows) if (row.resolved) byMethod.set(row.method.id, row.resolved);
  return { source: s.source, problems: s.problems, methods: byMethod };
}

/** One editable part with its state in a project. */
export interface InstructionPartView {
  /** null: extra.md directly in the instructions folder, which every method gets. */
  method: string | null;
  part: InstructionPartName;
  mode: InstructionMode;
  stage: { id: string; label: string } | null;
  /** Where the project's file is, or would be: relative to the configuration folder, with "/". */
  file: string;
  state: "default" | "customized";
  /** The method's own text (null: an addition has none). */
  defaultText: string | null;
  /** The text of the project's file (null: there is none, or it has a problem). */
  currentText: string | null;
  /** sha256 of the project's text as it is used. */
  sha256: string | null;
  /** A replacement that holds exactly the method's own text. */
  sameAsDefault: boolean;
}

export interface InstructionMethodView {
  id: string;
  title: string;
  /** false: the method's module could not be built, so its parts are unknown. */
  available: boolean;
  customized: boolean;
  /** The stages that are given the criteria block (empty: the method has none). */
  criteriaStages: string[];
  parts: InstructionPartView[];
  /** The customized parts as a run of the method records them (the project's extra.md included). */
  record: CustomizedPart[];
}

export interface InstructionsOverview {
  /** Relative to the configuration folder. */
  folder: string;
  /** The absolute folder. */
  dir: string;
  source: InstructionSource;
  limitBytes: number;
  /** extra.md directly in the folder. */
  global: InstructionPartView;
  methods: InstructionMethodView[];
  problems: InstructionProblem[];
}

function partView(method: string, spec: InstructionPartSpec, folder: MethodFolder | null): InstructionPartView {
  const text = folder?.texts.get(spec.part) ?? null;
  return {
    method,
    part: spec.part,
    mode: spec.mode,
    stage: spec.stage ?? null,
    file: instructionFile(method, spec.fileName),
    state: text ? "customized" : "default",
    defaultText: spec.defaultText,
    currentText: text?.text ?? null,
    sha256: text?.sha256 ?? null,
    sameAsDefault: text !== null && spec.defaultText !== null && text.text === spec.defaultText,
  };
}

/** Every method with its parts: the method's own text, the project's file when there is one, and where it goes. */
export function instructionsOverview(location: InstructionLocation, methods: readonly InstructionMethod[]): InstructionsOverview {
  const s = survey(location, methods);
  const extra = s.tree.globalExtra;
  return {
    folder: INSTRUCTIONS_FOLDER,
    dir: absoluteOf(location.configDir, INSTRUCTIONS_FOLDER),
    source: s.source,
    limitBytes: MAX_INSTRUCTION_BYTES,
    global: { method: null, part: "global-extra", mode: "append", stage: null, file: instructionFile(EXTRA_FILE), state: extra ? "customized" : "default", defaultText: null, currentText: extra?.text ?? null, sha256: extra?.sha256 ?? null, sameAsDefault: false },
    methods: s.rows.map(({ method, folder, resolved }) => ({
      id: method.id,
      title: method.title,
      available: method.module !== null,
      customized: resolved?.customized ?? false,
      criteriaStages: method.module?.criteria !== undefined ? method.module.stages.filter((st) => st.receivesCriteria).map((st) => st.id) : [],
      parts: method.module ? instructionPartsOf(method.module).map((spec) => partView(method.id, spec, folder)) : [],
      record: resolved?.parts ?? [],
    })),
    problems: s.problems,
  };
}

/** Which part to write or remove. method null with part "global-extra": extra.md directly in the instructions folder. */
export interface InstructionTarget {
  method: string | null;
  part: InstructionPartName;
}

type Located = { ok: true; file: string; spec: InstructionPartSpec | null; module: InvestigationModule | null; method: string | null } | { ok: false; problems: InstructionProblem[] };

function locate(methods: readonly InstructionMethod[], target: InstructionTarget): Located {
  if (target.method === null) {
    if (target.part === "global-extra") return { ok: true, file: instructionFile(EXTRA_FILE), spec: null, module: null, method: null };
    return { ok: false, problems: [{ code: "SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE", file: instructionFile(String(target.part)), method: null, params: {} }] };
  }
  const method = methods.find((m) => m.id === target.method);
  if (!method?.module) {
    return { ok: false, problems: [{ code: "SEMANTIC_INSTRUCTIONS_UNKNOWN_METHOD", file: instructionFile(target.method), method: null, params: { known: methods.filter((m) => m.module).map((m) => m.id).join(", ") } }] };
  }
  const spec = instructionPartsOf(method.module).find((s) => s.part === target.part);
  if (!spec) {
    return { ok: false, problems: [{ code: "SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE", file: instructionFile(method.id, String(target.part)), method: method.id, params: { method: method.id, valid: validFileNames(method.module).join(", ") } }] };
  }
  return { ok: true, file: instructionFile(method.id, spec.fileName), spec, module: method.module, method: method.id };
}

/** Whether a path that may not exist yet would be inside the configuration folder: its nearest existing folder decides. */
function wouldStayInside(configDir: string, absolute: string): boolean {
  let existing = absolute;
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) return false;
    existing = parent;
  }
  // Nothing of the path exists below the configuration folder yet: the folder itself is the nearest one.
  return fs.realpathSync(existing) === fs.realpathSync(path.resolve(configDir)) || staysInside(configDir, existing);
}

export type InstructionWrite = { ok: true; file: string; sha256: string } | { ok: false; problems: InstructionProblem[] };

/**
 * Writes the project's file of one part, with the checks a hand-written file gets: a known method and part, text that
 * is not empty and not above the limit, criteria the method can work with, and a path that stays in the configuration
 * folder. The text is stored as it is used (LF line endings, one final line break).
 */
export function writeInstructionOverride(location: InstructionLocation, methods: readonly InstructionMethod[], target: InstructionTarget, text: string): InstructionWrite {
  const at = locate(methods, target);
  if (!at.ok) return at;
  const refuse = (code: InstructionProblem["code"], params: InstructionProblem["params"] = {}): InstructionWrite => ({ ok: false, problems: [{ code, file: at.file, method: at.method, params }] });
  const unusable = textProblem(text);
  if (unusable) return refuse(unusable.code, unusable.params);
  const normalized = normalizeInstructionText(text);
  if (at.spec?.part === "criteria" && at.module) {
    const problems = criteriaProblems(at.module, normalized);
    if (problems.length > 0) return refuse("SEMANTIC_INSTRUCTIONS_CRITERIA", { method: at.module.id, detail: problems.join("; ") });
  }
  const absolute = absoluteOf(location.configDir, at.file);
  try {
    if (!wouldStayInside(location.configDir, absolute)) return refuse("SEMANTIC_INSTRUCTIONS_OUTSIDE");
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    const tmp = `${absolute}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${normalized}\n`, "utf8");
    renameWithRetry(tmp, absolute);
  } catch (error) {
    return refuse("SEMANTIC_INSTRUCTIONS_UNREADABLE", { detail: (error instanceof Error ? error.message : String(error)).slice(0, 200) });
  }
  return { ok: true, file: at.file, sha256: sha256Of(normalized) };
}

export type InstructionRemoval = { ok: true; file: string; removed: boolean } | { ok: false; problems: InstructionProblem[] };

/** Removes the project's file of one part: the method's own text applies again. A method folder left empty goes too. */
export function removeInstructionOverride(location: InstructionLocation, methods: readonly InstructionMethod[], target: InstructionTarget): InstructionRemoval {
  const at = locate(methods, target);
  if (!at.ok) return at;
  const refuse = (code: InstructionProblem["code"], params: InstructionProblem["params"] = {}): InstructionRemoval => ({ ok: false, problems: [{ code, file: at.file, method: at.method, params }] });
  const absolute = absoluteOf(location.configDir, at.file);
  try {
    if (!fs.existsSync(absolute)) return { ok: true, file: at.file, removed: false };
    // The folder that holds it must be the project's own: a link out of the configuration folder is never followed.
    if (!wouldStayInside(location.configDir, path.dirname(absolute))) return refuse("SEMANTIC_INSTRUCTIONS_OUTSIDE");
    fs.rmSync(absolute);
    const folder = path.dirname(absolute);
    if (at.method !== null && fs.readdirSync(folder).length === 0) fs.rmdirSync(folder);
  } catch (error) {
    return refuse("SEMANTIC_INSTRUCTIONS_UNREADABLE", { detail: (error instanceof Error ? error.message : String(error)).slice(0, 200) });
  }
  return { ok: true, file: at.file, removed: true };
}

/** The files an export writes: the methods' own texts in the layout of the instructions folder, and the README. */
export function exportFiles(methods: readonly InstructionMethod[], readme: string): Array<{ file: string; content: string }> {
  const files = [{ file: README_FILE, content: readme.endsWith("\n") ? readme : `${readme}\n` }];
  for (const method of methods) {
    if (!method.module) continue;
    for (const spec of instructionPartsOf(method.module)) {
      if (spec.defaultText !== null) files.push({ file: `${method.id}/${spec.fileName}`, content: `${spec.defaultText}\n` });
    }
  }
  return files;
}

export type InstructionExport = { ok: true; dir: string; files: string[] } | { ok: false; dir: string; existing: string[] };

/**
 * Writes the own text of every part of the methods given as Markdown files in the layout of the instructions folder,
 * so a file copied there unchanged gives the same prompt, and a README.md. Without `force` nothing is written when one
 * of the files already exists.
 */
export function exportInstructionDefaults(methods: readonly InstructionMethod[], dir: string, options: { readme: string; force?: boolean }): InstructionExport {
  const root = path.resolve(dir);
  const files = exportFiles(methods, options.readme);
  const target = (file: string): string => path.join(root, ...file.split("/"));
  const existing = files.filter((f) => fs.existsSync(target(f.file))).map((f) => f.file);
  if (existing.length > 0 && !options.force) return { ok: false, dir: root, existing };
  for (const f of files) {
    fs.mkdirSync(path.dirname(target(f.file)), { recursive: true });
    fs.writeFileSync(target(f.file), f.content, "utf8");
  }
  return { ok: true, dir: root, files: files.map((f) => f.file) };
}
