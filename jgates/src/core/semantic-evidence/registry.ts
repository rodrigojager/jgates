// Every evidence section of a review. A slice that adds a section adds one import and one entry here; the entries run
// in their `order`, so the position of a line means nothing. At most one section of a mascot is `primary` (the one its
// phase card opens).
//
// The interface bundles this registry (the words of the copy for the agent are the same on the screen and in the
// terminal), so a section module imports nothing at run time but types and pure helpers: whatever it reads comes
// through its EvidenceContext.
import type { EvidenceSection } from "./types.js";
import { VERIFIED_SECTION } from "./sections/verified.js";
import { PROPOSALS_SECTION } from "./sections/proposals.js";
import { PLAN_SECTION } from "./sections/plan.js";
import { PATHS_SECTION } from "./sections/paths.js";
import { BASIS_SECTION } from "./sections/basis.js";
import { PROPERTIES_SECTION } from "./sections/properties.js";
import { CONTROLS_SECTION } from "./sections/controls.js";
import { BRIEF_SECTION } from "./sections/brief.js";
import { COMPARISON_SECTION } from "./sections/comparison.js";
import { GROUPS_SECTION } from "./sections/groups.js";
import { PATCH_SECTION } from "./sections/patch.js";
import { CONTRIBUTION_SECTION } from "./sections/contribution.js";
import { EXPECTATIONS_SECTION } from "./sections/expectations.js";
import { ATTRIBUTION_SECTION } from "./sections/attribution.js";
import { COVERAGE_SECTION } from "./sections/coverage.js";

export const EVIDENCE_SECTIONS: readonly EvidenceSection[] = [
  VERIFIED_SECTION,
  PROPOSALS_SECTION,
  PLAN_SECTION,
  PATHS_SECTION,
  BASIS_SECTION,
  PROPERTIES_SECTION,
  CONTROLS_SECTION,
  BRIEF_SECTION,
  COMPARISON_SECTION,
  GROUPS_SECTION,
  PATCH_SECTION,
  CONTRIBUTION_SECTION,
  EXPECTATIONS_SECTION,
  ATTRIBUTION_SECTION,
  COVERAGE_SECTION,
];

/** The sections in the order they run and are shown. */
export function orderedSections(sections: readonly EvidenceSection[] = EVIDENCE_SECTIONS): EvidenceSection[] {
  return [...sections].sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
