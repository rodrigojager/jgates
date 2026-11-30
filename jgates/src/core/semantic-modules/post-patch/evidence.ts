import type { TestRecipe } from "../../regressions/runner.js";
import { translator } from "../../../i18n/index.js";
import { jsImports, pythonImports } from "../reproduction/reproducer.js";

const t = translator("regressions");

/** This source inspection qualifies the execution evidence. It does not assign a test verdict. */
export function evidenceOf(recipe: TestRecipe, content: string, targetPath: string, projectPaths: readonly string[] = [targetPath]): { kind: "behavioral" | "source-only"; reason: string } {
  const python = recipe.id === "pytest";
  const readsText = python ? /\b(?:open|read_text|read_bytes)\s*\(/.test(content) : /\b(?:readFileSync|readFile)\s*\(/.test(content);
  if (readsText && !(python ? importsPythonProject(content, projectPaths) : importsNodeProject(content, projectPaths))) {
    return { kind: "source-only", reason: t("regressions_post_patch_source_only_reason") };
  }
  return { kind: "behavioral", reason: t("regressions_post_patch_behavioral_reason") };
}

function importsPythonProject(content: string, projectPaths: readonly string[]): boolean {
  const modules = new Set<string>();
  for (const file of projectPaths) {
    if (!file.endsWith(".py")) continue;
    const modulePath = file.replace(/(?:\/__init__)?\.py$/, "");
    modules.add(modulePath.replaceAll("/", "."));
    modules.add(modulePath.replace(/^src\//, "").replaceAll("/", "."));
  }
  return pythonImports(content).modules.some((name) => name.startsWith(".") || modules.has(name)
    || [...modules].some((module) => module.startsWith(name + ".")));
}

function importsNodeProject(content: string, projectPaths: readonly string[]): boolean {
  const modules = new Set(projectPaths.flatMap((file) => [file, file.replace(/\.[^./]+$/, "")]));
  return jsImports(content).specifiers.some((name) => /^\.\.?\//.test(name)
    || modules.has(name.replace(/^\/(?:workspace\/)?/, "")));
}
