import fs from "node:fs";
import path from "node:path";
import type { ResultFinding } from "../run/types.js";

interface ComponentRoot {
  id: string;
  root: string;
}

type FindingLocation = Pick<ResultFinding, "component" | "location">;

export function createComponentResolver(components: ReadonlyArray<ComponentRoot>) {
  const roots = components
    .map(({ id, root }) => ({ id, root: path.posix.normalize(root.replace(/\\/g, "/")).replace(/\/$/, "") }))
    .sort((a, b) => b.root.length - a.root.length);

  return (finding: FindingLocation, recordedDir: string): string | null => {
    if (typeof finding.component === "string" && finding.component) return finding.component;
    const file = finding.location?.path?.replace(/\\/g, "/");
    if (!file || !roots.length) return null;
    const windows = path.win32.isAbsolute(recordedDir) && !path.posix.isAbsolute(recordedDir);
    const relative = windows && path.win32.isAbsolute(file)
      ? path.win32.relative(recordedDir, file).replace(/\\/g, "/")
      : path.posix.isAbsolute(file)
        ? path.posix.relative(recordedDir, file)
        : path.posix.normalize(file);
    if (relative === ".." || relative.startsWith("../") || path.win32.isAbsolute(relative)) return null;
    const location = windows ? relative.toLowerCase() : relative;
    for (const { id, root } of roots) {
      if (root === ".") continue;
      const prefix = windows ? root.toLowerCase() : root;
      if (location === prefix || location.startsWith(`${prefix}/`)) return id;
    }
    return roots.find(({ root }) => root === ".")?.id ?? null;
  };
}

/** The frozen inventory can be read independently of other plan fields. */
export function componentsOfPlan(runDir: string): ComponentRoot[] | null {
  try {
    const file = path.join(runDir, "plan.json");
    if (!fs.lstatSync(file).isFile()) return null;
    const plan = JSON.parse(fs.readFileSync(file, "utf8")) as { components?: unknown } | null;
    const components = plan?.components;
    if (!Array.isArray(components)) return null;
    return components.every((component) =>
      typeof component?.id === "string" && typeof component.root === "string"
    ) ? components : null;
  } catch {
    return null;
  }
}
