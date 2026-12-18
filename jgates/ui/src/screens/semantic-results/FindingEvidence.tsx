// What the evidence of a review says about one finding: for each section that has a value for one of the finding's
// occurrences (byOccurrence), what that section's folder shows on a finding. A finding whose conclusion named no
// candidate has no occurrence, and says so.
import { t } from "../../i18n";
import { SECTION_VIEWS, sectionTitle, type ReviewEvidence } from "./EvidenceSections";

export function FindingEvidence({ refs, evidence }: { refs: ReadonlyArray<string | null | undefined>; evidence: ReviewEvidence | null | undefined }) {
  if (!evidence) return null;
  const own = refs.filter((r): r is string => typeof r === "string" && r !== "");
  if (own.length === 0) {
    return (
      <p className="small muted" data-testid="semev-unlinked">
        {t("semev_unlinked")}
      </p>
    );
  }
  const items = Object.entries(evidence.byOccurrence).flatMap(([section, rows]) => {
    const view = SECTION_VIEWS.get(section);
    if (!view?.Finding) return [];
    const Finding = view.Finding;
    return own.filter((ref) => Object.prototype.hasOwnProperty.call(rows, ref)).map((ref) => ({ key: `${section}:${ref}`, section, ref, node: <Finding value={rows[ref]} /> }));
  });
  if (items.length === 0) return null;
  return (
    <ul className="small" style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 4 }} data-testid="semev-finding">
      {items.map((item) => (
        <li key={item.key} data-section={item.section} data-ref={item.ref} title={sectionTitle(item.section)}>
          {item.node}
        </li>
      ))}
    </ul>
  );
}
