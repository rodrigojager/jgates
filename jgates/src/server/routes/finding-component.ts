import { discoverWorkspace } from "../../core/discovery/index.js";
import { createComponentResolver } from "../../core/results/component.js";

/** Stored attribution takes priority over the run inventory and current discovery. */
export function findingComponent(
  projectDir: string,
  frozen?: Parameters<typeof createComponentResolver>[0] | null,
): (finding: Parameters<ReturnType<typeof createComponentResolver>>[0], recordedDir?: string) => string | null {
  let resolve = frozen ? createComponentResolver(frozen) : undefined;
  return (finding, recordedDir = projectDir) => {
    if (typeof finding.component === "string" && finding.component) return finding.component;
    if (!resolve) {
      try {
        resolve = createComponentResolver(discoverWorkspace(projectDir).inventory.classifications
          .map(({ id, componentRoot }) => ({ id, root: componentRoot })));
      } catch {
        // Results remain readable when discovery is unavailable.
        resolve = createComponentResolver([]);
      }
    }
    return resolve(finding, recordedDir);
  };
}
