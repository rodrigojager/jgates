// Why a Semantic run ended without a favorable result, in the person's language. The evidence record keeps its
// reasons in English under stable codes; the server gives the code and the facts (`explanation` of a report) and the
// words are chosen by core/semantic/report-text, bound to the interface's catalog in ./handover.
export { explain, notApplicableText, type Explanation } from "./handover";
