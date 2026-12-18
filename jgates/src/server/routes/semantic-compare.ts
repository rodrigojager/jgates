// The comparison of two AI reviews of this workspace (core/semantic-evidence/compare.ts): GET
// /api/semantic/compare?earlier=<kind>:<id>&later=<kind>:<id>, where a side is "run:<sem_ ID>", "selection:<sem_ ID>"
// or a bare sem_ ID (its queue when it belongs to one). Read-only: neither stored review is changed. This is not the
// Quality comparison of /api/history/compare.
import { loadReviewComparison, parseReviewName } from "../../core/semantic-evidence/compare.js";
import { translator } from "../../i18n/index.js";
import { HttpError } from "../http.js";
import type { RouteDefinition } from "../types.js";

const t = translator("evidence-comparison");

/** "run:" or "selection:" and a sem_ ID, or the bare ID. */
const REVIEW_NAME_PATTERN = "^(?:(?:run|selection):)?sem_[0-9]{8}T[0-9]{6}Z_[0-9a-f]{8}$";

export const routes: RouteDefinition[] = [
  {
    method: "GET",
    path: "/api/semantic/compare",
    query: {
      type: "object",
      properties: { earlier: { type: "string", pattern: REVIEW_NAME_PATTERN }, later: { type: "string", pattern: REVIEW_NAME_PATTERN } },
      required: ["earlier", "later"],
      additionalProperties: false,
    },
    handler({ query, server }) {
      const home = server.home;
      const wsId = server.workspace.id;
      const earlier = parseReviewName(home, wsId, query.earlier as string);
      const later = parseReviewName(home, wsId, query.later as string);
      if (!earlier) throw new HttpError(400, "BAD_REVIEW", t("semev_comparison_bad_review", { value: String(query.earlier).slice(0, 90) }), t("semev_comparison_bad_review_fix"), {});
      if (!later) throw new HttpError(400, "BAD_REVIEW", t("semev_comparison_bad_review", { value: String(query.later).slice(0, 90) }), t("semev_comparison_bad_review_fix"), {});
      const loaded = loadReviewComparison({ home, workspaceId: wsId, workspacePath: server.workspace.path, earlier, later });
      if (!loaded.ok) {
        const key = loaded.code === "EARLIER_NOT_FOUND" ? "semev_comparison_earlier_missing" : "semev_comparison_later_missing";
        throw new HttpError(404, loaded.code, t(key, { id: loaded.id }), t("semev_comparison_missing_fix"), {});
      }
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", comparison: loaded.comparison } };
    },
  },
];
