// What a final report says and what leaves its screen (the text for a coding agent, the Markdown document), in the
// person's language. The words are written once, in core/semantic/report-text, for this screen and for `jgates semantic
// report`; here they are bound to the interface's catalog and to the same evidence sections.
import { EVIDENCE_SECTIONS } from "../../../../src/core/semantic-evidence/registry";
import { createReportText, type FinalReportData, type ReportFinding, type ReportReview } from "../../../../src/core/semantic/report-text";
import { t, tOr } from "../../i18n";

export { DATA_BEGIN, DATA_END, locationText, notConcluded, type EvidenceDetail, type Explanation, type ReviewState, type Verdict } from "../../../../src/core/semantic/report-text";

/** The answer of GET /api/semantic/selections/:id/final-report and /api/semantic/runs/:id/final-report (core/semantic/final-report). */
export type FinalReport = FinalReportData;
export type FinalFinding = ReportFinding;
export type FinalReview = ReportReview;

export const { methodName, stageLabel, severityName, confirmationName, stateName, notApplicableText, explain, reviewReason, verdictOf, verdictRest, reviewedBy, sectionLines, agentText, markdownText, sliceName, reviewName, seriesNotes } = createReportText({ t, tOr, sections: EVIDENCE_SECTIONS });
