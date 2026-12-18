// The evidence of a review beyond its verdict and findings (core/semantic-evidence): one run, or the runs of a queue.
// Computed from the runs' records on every request; nothing here writes. `compare` names an earlier review to compare
// with (a run, or a queue by the ID of any of its runs).
import { reviewEvidence } from "../../core/semantic-evidence/build.js";
import type { ReportIdentity } from "../../core/semantic-evidence/types.js";
import { SEMANTIC_RUN_ID_PATTERN, findSelection } from "../../core/semantic/index.js";
import { translator } from "../../i18n/index.js";
import { HttpError } from "../http.js";
import type { RouteDefinition, ServerContext } from "../types.js";

const t = translator("semantic");

/** The refusal the other Semantic routes give for the same code, in the same words. */
const refuse = (code: "RUN_NOT_FOUND" | "SELECTION_NOT_FOUND", runId: string): HttpError => {
  const key = `semantic_api_${code.toLowerCase()}`;
  const fix = t(`${key}_fix`, { runId });
  return new HttpError(404, code, t(key, { runId }), fix === `${key}_fix` ? null : fix, {});
};

const idParams = { type: "object", properties: { id: { type: "string", pattern: SEMANTIC_RUN_ID_PATTERN } }, required: ["id"], additionalProperties: false };
const compareQuery = { type: "object", properties: { compare: { type: "string", pattern: SEMANTIC_RUN_ID_PATTERN } }, additionalProperties: false };

/** The review `compare` names: the queue of that run when it has one, else the run. */
function comparedWith(server: ServerContext, compare: unknown): ReportIdentity | null {
  if (typeof compare !== "string") return null;
  const selection = findSelection(server.home, server.workspace.id, compare);
  return selection ? { kind: "selection", id: selection.selectionId } : { kind: "run", id: compare };
}

export const routes: RouteDefinition[] = [
  {
    method: "GET",
    path: "/api/semantic/runs/:id/evidence",
    params: idParams,
    query: compareQuery,
    handler({ params, query, server }) {
      const id = params.id as string;
      const evidence = reviewEvidence(server.home, server.workspace.id, { kind: "run", id }, comparedWith(server, query.compare));
      if (!evidence) throw refuse("RUN_NOT_FOUND", id);
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", evidence } };
    },
  },
  {
    method: "GET",
    path: "/api/semantic/selections/:id/evidence",
    params: idParams,
    query: compareQuery,
    handler({ params, query, server }) {
      const id = params.id as string;
      const selection = findSelection(server.home, server.workspace.id, id);
      const evidence = selection ? reviewEvidence(server.home, server.workspace.id, { kind: "selection", id: selection.selectionId }, comparedWith(server, query.compare)) : null;
      if (!evidence) throw refuse("SELECTION_NOT_FOUND", id);
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", evidence } };
    },
  },
];
