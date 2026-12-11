// The files of a project's own review instructions: where they live, how one is named, read and checked.
//
// Layout, under the folder the review's configuration is read from (the workspace, or the CI policy in governed use):
//   .jgates/ai-review/extra.md                       added to every stage of every method
//   .jgates/ai-review/<method>/objective.md          replaces the method's objective
//   .jgates/ai-review/<method>/criteria.md           replaces the method's criteria (a method that has a criteria block)
//   .jgates/ai-review/<method>/<stage>.md            replaces that stage's instructions
//   .jgates/ai-review/<method>/<stage>.append.md     added after that stage's instructions
//   .jgates/ai-review/<method>/extra.md              added to every stage of that method
// A README.md is ignored wherever it is. Anything else is a problem the person must see, never a silent no-op.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { translator, type Translator } from "../../i18n/index.js";

/** Relative to the configuration folder, with "/". */
export const INSTRUCTIONS_FOLDER = ".jgates/ai-review";
/** The largest instruction file (64 KiB): far above any instruction text, far below what would crowd a context. */
export const MAX_INSTRUCTION_BYTES = 64 * 1024;
export const README_FILE = "README.md";
export const EXTRA_FILE = "extra.md";
export const OBJECTIVE_FILE = "objective.md";
export const CRITERIA_FILE = "criteria.md";
export const STAGE_SUFFIX = ".md";
export const APPEND_SUFFIX = ".append.md";

/** A part of a method's instructions: objective, criteria, stage:<id>, stage-append:<id>, extra, or global-extra. */
export type InstructionPartName = string;
export const stagePart = (stageId: string): InstructionPartName => `stage:${stageId}`;
export const stageAppendPart = (stageId: string): InstructionPartName => `stage-append:${stageId}`;

export type InstructionMode = "replace" | "append";

/** One part a project customized: which file did it and the hash of its text (never the text). */
export interface CustomizedPart {
  method: string;
  part: InstructionPartName;
  /** Relative to the configuration folder, with "/". */
  file: string;
  mode: InstructionMode;
  /** sha256 of the text as it is used: UTF-8, LF line endings, without the blank space around it. */
  sha256: string;
}

export type InstructionProblemCode =
  | "SEMANTIC_INSTRUCTIONS_UNKNOWN_METHOD"
  | "SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE"
  | "SEMANTIC_INSTRUCTIONS_EMPTY"
  | "SEMANTIC_INSTRUCTIONS_NOT_TEXT"
  | "SEMANTIC_INSTRUCTIONS_TOO_LARGE"
  | "SEMANTIC_INSTRUCTIONS_OUTSIDE"
  | "SEMANTIC_INSTRUCTIONS_UNREADABLE"
  | "SEMANTIC_INSTRUCTIONS_CRITERIA";

export interface InstructionProblem {
  code: InstructionProblemCode;
  /** The file or folder, relative to the configuration folder, with "/". */
  file: string;
  /** The method the entry belongs to (null: directly under the instructions folder). */
  method: string | null;
  /** What the message says besides the file: the valid names, the size and the limit, the detail. */
  params: Record<string, string | number>;
}

const MESSAGE_KEYS: Readonly<Record<InstructionProblemCode, string>> = {
  SEMANTIC_INSTRUCTIONS_UNKNOWN_METHOD: "instructions_problem_unknown_method",
  SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE: "instructions_problem_unknown_file",
  SEMANTIC_INSTRUCTIONS_EMPTY: "instructions_problem_empty",
  SEMANTIC_INSTRUCTIONS_NOT_TEXT: "instructions_problem_not_text",
  SEMANTIC_INSTRUCTIONS_TOO_LARGE: "instructions_problem_too_large",
  SEMANTIC_INSTRUCTIONS_OUTSIDE: "instructions_problem_outside",
  SEMANTIC_INSTRUCTIONS_UNREADABLE: "instructions_problem_unreadable",
  SEMANTIC_INSTRUCTIONS_CRITERIA: "instructions_problem_criteria",
};

/** The sentence of a problem for a person, in the language of `t` (the process language by default). */
export function instructionProblemMessage(problem: InstructionProblem, t: Translator = translator("semantic-instructions")): string {
  // A stray file directly in the folder has no method whose file names could be listed.
  const key = problem.code === "SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE" && problem.method === null ? "instructions_problem_unknown_root_file" : MESSAGE_KEYS[problem.code];
  return t(key, { file: problem.file, folder: INSTRUCTIONS_FOLDER, ...problem.params });
}

/** The path of an entry of the instructions folder, relative to the configuration folder, with "/". */
export const instructionFile = (...segments: string[]): string => [INSTRUCTIONS_FOLDER, ...segments].join("/");

/** The absolute path of a configuration-relative file. */
export const absoluteOf = (configDir: string, file: string): string => path.join(path.resolve(configDir), ...file.split("/"));

export const isReadme = (name: string): boolean => name.toLowerCase() === README_FILE.toLowerCase();

function inside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Whether an existing path is really inside the configuration folder: a link that leads out of it is not.
 */
export function staysInside(configDir: string, absolute: string): boolean {
  return inside(fs.realpathSync(path.resolve(configDir)), fs.realpathSync(absolute));
}

/** The byte order mark an editor may put at the start of a file (written by its code, so no source holds the character). */
const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);

/** The text of an instruction as it is used: LF line endings, no byte order mark, no blank space around it. */
export function normalizeInstructionText(text: string): string {
  return (text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text).replace(/\r\n?/g, "\n").trim();
}

export const sha256Of = (text: string): string => crypto.createHash("sha256").update(text, "utf8").digest("hex");

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** What makes a text unusable as an instruction, whatever file it is for (null: usable). */
export function textProblem(text: string): { code: InstructionProblemCode; params: Record<string, string | number> } | null {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_INSTRUCTION_BYTES) return { code: "SEMANTIC_INSTRUCTIONS_TOO_LARGE", params: { bytes, limit: MAX_INSTRUCTION_BYTES } };
  // A NUL or a lone surrogate never belongs to instruction text: the content is binary, or was cut inside a character.
  if (text.includes("\u0000") || LONE_SURROGATE.test(text)) return { code: "SEMANTIC_INSTRUCTIONS_NOT_TEXT", params: {} };
  if (normalizeInstructionText(text) === "") return { code: "SEMANTIC_INSTRUCTIONS_EMPTY", params: {} };
  return null;
}

export interface InstructionText {
  /** Relative to the configuration folder, with "/". */
  file: string;
  text: string;
  sha256: string;
}

const detailOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 200);

/** Reads one instruction file, or says why it cannot be used. */
export function readInstructionFile(configDir: string, file: string, method: string | null): InstructionText | InstructionProblem {
  const problem = (code: InstructionProblemCode, params: Record<string, string | number> = {}): InstructionProblem => ({ code, file, method, params });
  const absolute = absoluteOf(configDir, file);
  let raw: Buffer;
  try {
    if (!staysInside(configDir, absolute)) return problem("SEMANTIC_INSTRUCTIONS_OUTSIDE");
    const stat = fs.statSync(absolute);
    if (!stat.isFile()) return problem("SEMANTIC_INSTRUCTIONS_UNREADABLE", { detail: "it is not a file" });
    // Checked before the read, so a huge file is never loaded.
    if (stat.size > MAX_INSTRUCTION_BYTES) return problem("SEMANTIC_INSTRUCTIONS_TOO_LARGE", { bytes: stat.size, limit: MAX_INSTRUCTION_BYTES });
    raw = fs.readFileSync(absolute);
  } catch (error) {
    return problem("SEMANTIC_INSTRUCTIONS_UNREADABLE", { detail: detailOf(error) });
  }
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return problem("SEMANTIC_INSTRUCTIONS_NOT_TEXT");
  }
  const unusable = textProblem(decoded);
  if (unusable) return problem(unusable.code, unusable.params);
  const text = normalizeInstructionText(decoded);
  return { file, text, sha256: sha256Of(text) };
}

export const isProblem = (value: InstructionText | InstructionProblem): value is InstructionProblem => "code" in value;

export interface FolderEntry {
  name: string;
  directory: boolean;
}

/** The entries of a folder, sorted by name (a link counts as what it leads to; a broken one as a file). */
export function entriesOf(dir: string): FolderEntry[] {
  return fs
    .readdirSync(dir)
    .sort()
    .map((name) => {
      let directory = false;
      try {
        directory = fs.statSync(path.join(dir, name)).isDirectory();
      } catch {
        // A broken link: reading it reports the problem.
      }
      return { name, directory };
    });
}
