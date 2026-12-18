// The check of a repair a person asked for (core/regressions/patch-check.ts): one test proposal of a review runs, with
// no model call, on the revision before the repair and on the revision after it (the working tree when none is named).
// Each run appends one attempt to the observations of the review's folder; nothing is written in the project, the
// profile or the review's result, and the review's decision never changes.
import type { ValidationRecord } from "../../core/regressions/incorporate.js";
import { REQUEST_TIME_LIMIT_MS, VALIDATION_REVISION_UNKNOWN } from "../../core/regressions/validation-run.js";
import { PATCH_PROPOSAL_NOT_FOUND, checkPatch } from "../../core/regressions/patch-check.js";
import { SEMANTIC_RUN_ID_PATTERN } from "../../core/semantic/store.js";
import { translator } from "../../i18n/index.js";
import { HttpError } from "../http.js";
import type { RouteDefinition } from "../types.js";

const t = translator("evidence-patch");

const refuse = (status: number, code: string, key: string, params: Record<string, string>): HttpError => new HttpError(status, code, t(key, params), t(`${key}_fix`, params), {});

/** One attempt as the screen reads it: the attempt without the run it repeats, and the run's facts. */
function attemptView(record: ValidationRecord) {
  const { run, ...attempt } = record.attempt;
  return { attempt, run: { executed: run.executed, outcome: run.outcome, code: run.code, timedOut: run.timedOut, durationMs: run.durationMs, tests: run.tests, cases: run.cases, reason: run.reason }, usable: record.usable, runtime: record.runtime };
}

const REVISION = { type: "string", minLength: 1, maxLength: 200, pattern: "^[^-\\s][^\\s]*$" };

export const routes: RouteDefinition[] = [
  {
    method: "POST",
    path: "/api/semantic/proposals/:run/:id/check-patch",
    params: { type: "object", properties: { run: { type: "string", pattern: SEMANTIC_RUN_ID_PATTERN }, id: { type: "string", pattern: "^P[0-9]{1,3}$" } }, required: ["run", "id"], additionalProperties: false },
    body: { type: "object", properties: { before: REVISION, after: REVISION }, required: ["before"], additionalProperties: false },
    // Two test runs, one after the other.
    timeoutMs: 2 * REQUEST_TIME_LIMIT_MS,
    async handler({ params, body, server, signal }) {
      const ref = `${params.run as string}/${params.id as string}`;
      const request = body as { before: string; after?: string };
      const after = request.after ?? null;
      const result = await checkPatch({
        ref,
        before: request.before,
        after,
        home: server.home,
        workspacePath: server.workspace.path,
        configDir: server.policyMode ? server.projectDir : null,
        ...(signal ? { signal } : {}),
      });
      if (!result.ok) {
        if (result.code === PATCH_PROPOSAL_NOT_FOUND) throw refuse(404, result.code, "semev_patch_api_not_found", { ref });
        if (result.code === VALIDATION_REVISION_UNKNOWN) throw refuse(400, result.code, "semev_patch_api_revision_unknown", { reason: result.reason });
        throw refuse(409, result.code, "semev_patch_api_refused", { ref, reason: result.reason });
      }
      return {
        status: 200,
        json: {
          schemaVersion: 1,
          status: "OK",
          gate: "semantic",
          patchCheck: { ref, before: result.before, after: result.after, attempts: { before: attemptView(result.records.before), after: attemptView(result.records.after) }, outcome: result.outcome },
        },
      };
    },
  },
];
