// The instructions of the Semantic methods of this build, as a project may change them (.jgates/ai-review):
// core/semantic-instructions bound to the registry of methods. The plan, the CLI (`jgates semantic prompts`) and the
// editor of the interface use these; the executor computes the same answer for the one module it runs.
import path from "node:path";
import { investigationModuleFor, SEMANTIC_MODULES } from "../semantic-modules/index.js";
import {
  checkInstructions,
  exportInstructionDefaults,
  instructionsOverview,
  instructionsReadme,
  removeInstructionOverride,
  writeInstructionOverride,
  type InstructionExport,
  type InstructionLocation,
  type InstructionMethod,
  type InstructionRemoval,
  type InstructionTarget,
  type InstructionWrite,
  type InstructionsCheck,
  type InstructionsOverview,
} from "../semantic-instructions/index.js";

/** Every method of the catalog with its module (null: it could not be built in this installation). */
export function instructionMethods(): InstructionMethod[] {
  return SEMANTIC_MODULES.map((entry) => {
    const module = investigationModuleFor([entry.method]);
    return { id: entry.method, title: module?.title ?? entry.method, module };
  });
}

/**
 * Where the instructions are read from: the folder the review's configuration is read from. That is the workspace, or
 * `configDir` when the configuration comes from a CI policy apart from it (governed use), and then the workspace's own
 * files are never read. The same rule as the semantic settings (readSemanticState).
 */
export function instructionLocation(workspacePath: string, configDir?: string | null): InstructionLocation {
  const dir = path.resolve(configDir ?? workspacePath);
  return { configDir: dir, governed: dir !== path.resolve(workspacePath) };
}

/** Checks the whole instructions folder: its problems (each one blocks a plan) and what every method is told. */
export function checkSemanticInstructions(workspacePath: string, configDir?: string | null): InstructionsCheck {
  return checkInstructions(instructionLocation(workspacePath, configDir), instructionMethods());
}

/** Every method with its parts: the method's own text, the project's file when there is one, and where it goes. */
export function semanticInstructions(workspacePath: string, configDir?: string | null): InstructionsOverview {
  return instructionsOverview(instructionLocation(workspacePath, configDir), instructionMethods());
}

/** Writes the project's file of one part, with the checks a hand-written file gets. */
export function writeSemanticInstruction(workspacePath: string, target: InstructionTarget, text: string, configDir?: string | null): InstructionWrite {
  return writeInstructionOverride(instructionLocation(workspacePath, configDir), instructionMethods(), target, text);
}

/** Removes the project's file of one part: the method's own text applies again. */
export function removeSemanticInstruction(workspacePath: string, target: InstructionTarget, configDir?: string | null): InstructionRemoval {
  return removeInstructionOverride(instructionLocation(workspacePath, configDir), instructionMethods(), target);
}

/**
 * Writes the own text of every part of the methods (all of them, or the ones named) to `dir`, in the layout of the
 * instructions folder, with a README.md in the language of the process. Nothing is overwritten without `force`.
 */
export function exportSemanticInstructions(dir: string, options: { version: string; methods?: readonly string[]; force?: boolean }): InstructionExport {
  const methods = instructionMethods().filter((m) => !options.methods || options.methods.length === 0 || options.methods.includes(m.id));
  return exportInstructionDefaults(methods, dir, { readme: instructionsReadme(methods, { version: options.version }), ...(options.force ? { force: true } : {}) });
}
