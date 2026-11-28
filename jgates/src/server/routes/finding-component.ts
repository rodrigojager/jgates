import path from "node:path";
import { discoverWorkspace } from "../../core/discovery/index.js";
import type { ResultFinding } from "../../core/run/types.js";

/** Prefer a stored component, then the closest inventory root for a project-relative location. */
export function findingComponent(projectDir: string): (finding: ResultFinding, recordedDir?: string) => string | null {
  let roots: Array<{ id: string; root: string }> = [];
  try {
    roots = discoverWorkspace(projectDir).inventory.classifications
      .map((component) => ({ id: component.id, root: path.posix.normalize(component.componentRoot.replace(/\\/g, "/")).replace(/\/$/, "") }))
      .sort((a, b) => b.root.length - a.root.length);
  } catch {
    // Results remain readable when discovery is unavailable.
  }
  return (finding, recordedDir = projectDir) => {
    const stored = (finding as ResultFinding & { component?: string }).component;
    if (typeof stored === "string" && stored) return stored;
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
