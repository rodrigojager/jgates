// Whether the choice of dependency groups of a unit (components[].dependencies.groups) keeps a declared package out of
// its install: the plan then says the check uses the image's tool, and no Playwright browser is fetched for it.
import fs from "node:fs";
import path from "node:path";
import { keptPythonDependencies } from "../discovery/dependency-groups.js";
import { filesIn, groupChoiceFor } from "./recipes.js";
import type { InstallUnit } from "./units.js";

export interface PackageTest {
  /** The names of the package in package.json. */
  node: readonly string[];
  /** Whether a text of Python requirements names the package. */
  python: (text: string) => boolean;
}

const NODE_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"] as const;

/**
 * True when the package is declared only in groups the choice leaves out. False without a choice, for a package nothing
 * declares, and when a kept group brings other groups or files, which could bring the package. `roots` are the folders
 * whose package.json can declare it (the component and the install root).
 */
export function leftOutOfInstall(unit: InstallUnit, projectDir: string, test: PackageTest, roots: readonly string[] = [unit.installRoot]): boolean {
  const readAt = (root: string) => (name: string): string | undefined => {
    try {
      return fs.readFileSync(path.join(projectDir, ...(root === "." ? [] : root.split("/")), name), "utf8");
    } catch {
      return undefined;
    }
  };
  const source = { files: filesIn(projectDir, unit.installRoot), read: readAt(unit.installRoot) };
  const choice = groupChoiceFor(unit, source);
  if (!choice || "ok" in choice) return false;
  if (unit.info.ecosystem === "python") {
    const kept = keptPythonDependencies(unit.info.manager, choice, source);
    if (kept.includes || test.python(kept.text)) return false;
    return test.python(keptPythonDependencies(unit.info.manager, { ...choice, chosen: choice.left, left: choice.chosen }, source).text);
  }
  if (unit.info.ecosystem !== "node") return false;
  const left = new Set(choice.left.map((group) => group.id));
  const declaring = new Set<string>();
  for (const root of new Set(roots)) {
    try {
      const pkg = JSON.parse(readAt(root)("package.json") ?? "{}") as Record<string, unknown>;
      for (const section of NODE_SECTIONS) {
        const packages = pkg[section];
        if (packages && typeof packages === "object" && test.node.some((name) => Object.hasOwn(packages, name))) declaring.add(section);
      }
    } catch {
      // A package.json that is not valid JSON declares nothing here; the install reports it.
    }
  }
  return declaring.size > 0 && [...declaring].every((section) => left.has(section));
}
