import { readRevision } from "../../core/codecs/yaml/index.js";
import { refuseMsg } from "../http.js";

/** Check all revisions from the preview before a route starts writing any of its files. */
export function assertReviewedRevisions(expected: Record<string, string | null>, files: Record<string, string>): void {
  assertRevisionMap(expected, Object.fromEntries(Object.entries(files).map(([file, absolute]) => [file, readRevision(absolute).hash])));
}

/** Check the same contract for a route whose file reader has a native revision format. */
export function assertRevisionMap(expected: Record<string, string | null>, current: Record<string, string | null>): void {
  for (const [file, currentRevision] of Object.entries(current)) {
    if (!Object.hasOwn(expected, file) || expected[file] !== currentRevision) {
      throw refuseMsg(409, "REVISION_CONFLICT", "route_revision_conflict", { file }, { currentRevision });
    }
  }
  for (const file of Object.keys(expected)) {
    if (!Object.hasOwn(current, file)) throw refuseMsg(409, "REVISION_CONFLICT", "route_revision_conflict", { file });
  }
}
