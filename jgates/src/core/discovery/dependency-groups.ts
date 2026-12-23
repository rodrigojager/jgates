// The dependency groups a component can leave out of its install (components[].dependencies.groups in workspace.yml):
// which names each manager gives them, where they are declared, and what a choice keeps. The main dependencies are always
// installed, so they are never a group to choose. Files only; no package manager runs here.
import { parse as parseToml } from "smol-toml";
import type { DependencyManager } from "./dependencies.js";
import { compareStrings } from "./walk.js";

/** The name of the main dependencies in a list of groups; naming it changes nothing. */
export const MAIN_GROUP = "main";
export const NODE_DEV = "devDependencies";
export const NODE_OPTIONAL = "optionalDependencies";

export interface DependencyGroup {
  /** The name the user writes in dependencies.groups. */
  name: string;
  /** extra and group: pyproject.toml; category: a Pipfile table; file: a requirements file; section: package.json. */
  kind: "extra" | "group" | "category" | "file" | "section";
  /** What the manager is given: the group, the Pipfile table, the file or the package.json section. */
  id: string;
  /** False when the install leaves it out unless it is chosen (Pipfile tables other than dev-packages). */
  byDefault: boolean;
}

/** The folder the groups are read from: the names of its files and their text. */
export interface GroupSource {
  files: readonly string[];
  read: (name: string) => string | undefined;
}

export interface GroupChoice {
  chosen: DependencyGroup[];
  /** The groups the project declares and the choice leaves out. */
  left: DependencyGroup[];
  /** Names of the choice that the project does not declare. */
  unknown: string[];
}

type Table = Record<string, unknown>;
const tableOf = (value: unknown): Table => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Table) : {});

function tomlTable(text: string | undefined): Table {
  if (text === undefined) return {};
  try {
    return tableOf(parseToml(text));
  } catch {
    // A file that is not valid TOML declares nothing that can be chosen; the manager itself reports the error.
    return {};
  }
}

/** Python managers compare group names without case and with -, _ and . as the same character. */
const normalized = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, "-");

const REQUIREMENTS_FILE = /^requirements.*\.txt$/;
export const isRequirementsFile = (name: string): boolean => REQUIREMENTS_FILE.test(name);
/** "dev" for requirements-dev.txt; the main group for requirements.txt. */
const requirementsGroup = (file: string): string => file.replace(/^requirements[-_.]*/, "").replace(/\.?txt$/, "") || MAIN_GROUP;

const PIPFILE_OTHER_TABLES = new Set(["source", "requires", "scripts", "pipenv", "pipfile", "packages"]);

function pyprojectGroups(manager: DependencyManager | null, source: GroupSource): DependencyGroup[] {
  const doc = tomlTable(source.read("pyproject.toml"));
  const tool = tableOf(doc.tool);
  const poetry = tableOf(tool.poetry);
  // uv installs nothing from a pyproject.toml that only holds settings: it has no groups to choose.
  if (manager === "uv" && doc.project === undefined && !source.files.includes("uv.lock")) return [];
  const extras = Object.keys(tableOf(tableOf(doc.project)["optional-dependencies"]));
  const groups = Object.keys(tableOf(doc["dependency-groups"]));
  if (manager === "poetry" || manager === null) {
    extras.push(...Object.keys(tableOf(poetry.extras)));
    groups.push(...Object.keys(tableOf(poetry.group)));
    if (poetry["dev-dependencies"] !== undefined) groups.push("dev");
  }
  if (manager === "pdm") groups.push(...Object.keys(tableOf(tableOf(tool.pdm)["dev-dependencies"])));
  if (manager === "uv" && tableOf(tool.uv)["dev-dependencies"] !== undefined) groups.push("dev");
  return [
    ...[...new Set(extras)].map((name): DependencyGroup => ({ name, kind: "extra", id: name, byDefault: true })),
    ...[...new Set(groups)].map((name): DependencyGroup => ({ name, kind: "group", id: name, byDefault: true })),
  ];
}

/**
 * The groups of an install root, besides the main dependencies; null when the manager cannot install a choice of them.
 * The current Yarn is one of those: `yarn workspaces focus` accepts an outdated lockfile and always installs the
 * optional dependencies.
 */
export function selectableGroups(manager: DependencyManager | null, variant: string | null, source: GroupSource): DependencyGroup[] | null {
  switch (manager) {
    case "uv":
    case "poetry":
    case "pdm":
    case null:
      return pyprojectGroups(manager, source);
    case "pipenv":
      return Object.entries(tomlTable(source.read("Pipfile")))
        .filter(([table, value]) => !PIPFILE_OTHER_TABLES.has(table) && value !== null && typeof value === "object" && !Array.isArray(value))
        .map(([table]) => ({ name: table === "dev-packages" ? "dev" : table, kind: "category", id: table, byDefault: table === "dev-packages" }));
    case "pip":
      return source.files
        .filter((file) => isRequirementsFile(file) && requirementsGroup(file) !== MAIN_GROUP)
        .map((file) => ({ name: requirementsGroup(file), kind: "file", id: file, byDefault: true }));
    case "npm":
    case "pnpm":
    case "yarn":
      if (variant === "berry") return null;
      return [NODE_DEV, NODE_OPTIONAL].map((name) => ({ name, kind: "section", id: name, byDefault: true }));
    default:
      return null;
  }
}

/** Other names a manager's users give the same thing: "dev" for devDependencies, "packages" for the main ones of a Pipfile. */
const ALIASES: Partial<Record<DependencyManager, Readonly<Record<string, string>>>> = {
  pipenv: { packages: MAIN_GROUP, "dev-packages": "dev" },
  ...Object.fromEntries(["npm", "pnpm", "yarn"].map((manager) => [manager, { dependencies: MAIN_GROUP, dev: NODE_DEV, optional: NODE_OPTIONAL }])),
};

const canonicalName = (manager: DependencyManager | null, name: string): string => normalized((manager && ALIASES[manager]?.[normalized(name)]) || name);

/** The choice in a form two components can be compared by: no order, no repetition, no main group. */
export function canonicalChoice(manager: DependencyManager | null, names: readonly string[]): string {
  const main = normalized(MAIN_GROUP);
  return [...new Set(names.map((name) => canonicalName(manager, name)))].filter((name) => name !== main).sort(compareStrings).join("\0");
}

/** What a list of names keeps and leaves out of the groups an install root declares. */
export function chooseGroups(manager: DependencyManager | null, names: readonly string[], groups: readonly DependencyGroup[]): GroupChoice {
  const wanted = new Set(names.map((name) => canonicalName(manager, name)));
  const declared = new Set(groups.map((group) => normalized(group.name)));
  return {
    chosen: groups.filter((group) => wanted.has(normalized(group.name))),
    left: groups.filter((group) => !wanted.has(normalized(group.name))),
    unknown: names.filter((name) => canonicalName(manager, name) !== normalized(MAIN_GROUP) && !declared.has(canonicalName(manager, name))),
  };
}

/**
 * The text of the Python dependencies a choice keeps (the main ones and the chosen groups), to look a package up in it.
 * `includes` says that a kept group brings others (include-group, an extra of the project itself, -r of another file),
 * which this text does not have.
 */
export function keptPythonDependencies(manager: DependencyManager | null, choice: GroupChoice, source: GroupSource): { text: string; includes: boolean } {
  if (manager === "pip") {
    const left = new Set(choice.left.map((group) => group.id));
    const text = source.files.filter((file) => isRequirementsFile(file) && !left.has(file)).map((file) => source.read(file) ?? "").join("\n");
    return { text, includes: /^\s*(?:-r|--requirement)\b/m.test(text) };
  }
  if (manager === "pipenv") {
    const doc = tomlTable(source.read("Pipfile"));
    return { text: JSON.stringify([doc.packages, ...choice.chosen.map((group) => doc[group.id])]), includes: false };
  }
  const doc = tomlTable(source.read("pyproject.toml"));
  const project = tableOf(doc.project);
  const tool = tableOf(doc.tool);
  const poetry = tableOf(tool.poetry);
  const kept: unknown[] = [project.dependencies, poetry.dependencies];
  for (const { kind, id } of choice.chosen) {
    if (kind === "extra") kept.push(tableOf(project["optional-dependencies"])[id], tableOf(poetry.extras)[id]);
    else {
      kept.push(tableOf(doc["dependency-groups"])[id], tableOf(poetry.group)[id], tableOf(tableOf(tool.pdm)["dev-dependencies"])[id]);
      if (id === "dev") kept.push(poetry["dev-dependencies"], tableOf(tool.uv)["dev-dependencies"]);
    }
  }
  const text = JSON.stringify(kept);
  const own = typeof project.name === "string" ? project.name.toLowerCase() : null;
  return { text, includes: text.includes('"include-group"') || (own !== null && text.toLowerCase().includes(`"${own}[`)) };
}
