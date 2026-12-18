// The cause groups of a review (core/semantic-evidence/group-preferences.ts): GET computes them from the runs' records
// with the reader's stored separations; PUT replaces the separations of the report, carrying the revision it read, and
// answers with the groups as they are now. A PUT with an old revision is refused (409), so a late answer never undoes a
// newer choice. Only the data folder is written, outside the checkout; nothing of a run, a waiver or the verdict changes.
import { evidenceContext, runsOfReport } from "../../core/semantic-evidence/build.js";
import { causeGroups, readGroupPreference, revisionOf, writeGroupPreference } from "../../core/semantic-evidence/group-preferences.js";
import type { ReportIdentity } from "../../core/semantic-evidence/types.js";
import { SEMANTIC_RUN_ID_PATTERN, findSelection } from "../../core/semantic/index.js";
import { translator } from "../../i18n/index.js";
import { HttpError } from "../http.js";
import type { RouteDefinition, ServerContext } from "../types.js";

const t = translator("evidence-groups");

const params = {
  type: "object",
  properties: { kind: { type: "string", enum: ["run", "selection"] }, id: { type: "string", pattern: SEMANTIC_RUN_ID_PATTERN } },
  required: ["kind", "id"],
  additionalProperties: false,
};
const REF = { type: "string", minLength: 3, maxLength: 200, pattern: "^[^/\\s]+/[^/\\s]+$" };

/** The report the path names, with its runs; a 404 when there is none. */
function reportOf(server: ServerContext, kind: string, id: string): { report: ReportIdentity; runs: ReturnType<typeof runsOfReport> } {
  const selection = kind === "selection" ? findSelection(server.home, server.workspace.id, id) : null;
  const report: ReportIdentity = kind === "selection" ? { kind: "selection", id: selection?.selectionId ?? id } : { kind: "run", id };
  const runs = kind === "selection" && !selection ? [] : runsOfReport(server.home, server.workspace.id, report);
  if (runs.length === 0) throw new HttpError(404, "REPORT_NOT_FOUND", t("semev_groups_api_not_found", { id }), t("semev_groups_api_not_found_fix"), {});
  return { report, runs };
}

/** The groups of a report as they are now: computed, with the stored separations. */
function groupsNow(server: ServerContext, report: ReportIdentity, runs: ReturnType<typeof runsOfReport>) {
  const ctx = evidenceContext(server.home, server.workspace.id, report, runs);
  const read = readGroupPreference(server.home, server.workspace.id, report);
  return { groups: causeGroups(ctx, read), revision: revisionOf(read), known: new Set(ctx.occurrences.map((o) => o.ref)) };
}

export const routes: RouteDefinition[] = [
  {
    method: "GET",
    path: "/api/semantic/reports/:kind/:id/groups",
    params,
    handler({ params: p, server }) {
      const { report, runs } = reportOf(server, p.kind as string, p.id as string);
      const now = groupsNow(server, report, runs);
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", report, revision: now.revision, groups: now.groups } };
    },
  },
  {
    method: "PUT",
    path: "/api/semantic/reports/:kind/:id/groups",
    params,
    body: {
      type: "object",
      properties: {
        revision: { type: "integer", minimum: 0 },
        separated: {
          type: "array",
          maxItems: 500,
          items: {
            type: "object",
            properties: { ref: REF, from: { type: "array", minItems: 1, maxItems: 200, items: REF } },
            required: ["ref", "from"],
            additionalProperties: false,
          },
        },
      },
      required: ["revision", "separated"],
      additionalProperties: false,
    },
    handler({ params: p, body, server }) {
      const { report, runs } = reportOf(server, p.kind as string, p.id as string);
      const b = body as { revision: number; separated: { ref: string; from: string[] }[] };
      const before = groupsNow(server, report, runs);
      const written = writeGroupPreference(server.home, server.workspace.id, report, b, before.known);
      if (!written.ok && written.code === "GROUPS_REVISION_STALE") {
        throw new HttpError(409, written.code, t("semev_groups_api_stale"), t("semev_groups_api_stale_fix"), { revision: written.revision });
      }
      if (!written.ok) throw new HttpError(400, written.code, t("semev_groups_api_unknown", { ref: written.code === "GROUPS_MEMBER_UNKNOWN" ? written.ref : "" }), t("semev_groups_api_unknown_fix"), {});
      server.log(`semantic groups ${report.kind} ${report.id} revision ${written.preference.revision}`);
      const now = groupsNow(server, report, runs);
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", report, revision: now.revision, groups: now.groups } };
    },
  },
];
