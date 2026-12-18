// One proposal of a review validated because a person asked (core/regressions/validation-run.ts): its test runs in a
// container of the tools image on the tree the review judged, and also on `against` when the request names a revision.
// Each run appends one attempt to the observations of the review's folder; nothing is written in the project, the
// profile or the review's result, and the review's decision never changes. A proposal the validation plan refuses
// (tampered, malformed, a scenario, no recipe) is refused here with its code before anything runs.
import { evidenceContext } from "../../core/semantic-evidence/build.js";
import { REQUEST_TIME_LIMIT_MS, VALIDATION_REVISION_UNKNOWN, requestValidation, type ValidationRecord } from "../../core/regressions/index.js";
import { SEMANTIC_RUN_ID_PATTERN, readSemanticRun } from "../../core/semantic/store.js";
import { translator } from "../../i18n/index.js";
import { HttpError } from "../http.js";
import type { RouteDefinition } from "../types.js";

const t = translator("semantic-validation");

const refuse = (status: number, code: string, key: string, params: Record<string, string>): HttpError => new HttpError(status, code, t(key, params), t(`${key}_fix`, params), {});

/** One attempt as the screen reads it: the attempt without the run it repeats, and the run's facts. */
function attemptView(record: ValidationRecord) {
  const { run, ...attempt } = record.attempt;
  return { attempt, run: { executed: run.executed, outcome: run.outcome, code: run.code, timedOut: run.timedOut, durationMs: run.durationMs, tests: run.tests, reason: run.reason, container: run.container }, usable: record.usable, runtime: record.runtime };
}

export const routes: RouteDefinition[] = [
  {
    method: "POST",
    path: "/api/semantic/proposals/:run/:id/validate",
    params: { type: "object", properties: { run: { type: "string", pattern: SEMANTIC_RUN_ID_PATTERN }, id: { type: "string", pattern: "^P[0-9]{1,3}$" } }, required: ["run", "id"], additionalProperties: false },
    body: {
      type: "object",
      properties: { against: { type: "string", minLength: 1, maxLength: 200, pattern: "^[^-\\s][^\\s]*$" } },
      additionalProperties: false,
    },
    timeoutMs: REQUEST_TIME_LIMIT_MS,
    async handler({ params, body, server, signal }) {
      const runId = params.run as string;
      const ref = `${runId}/${params.id as string}`;
      const against = typeof (body as { against?: unknown } | null)?.against === "string" ? ((body as { against: string }).against) : null;
      const view = readSemanticRun(server.home, server.workspace.id, runId);
      if (!view) throw refuse(404, "RUN_NOT_FOUND", "semval_api_run_not_found", { run: runId });
      const ctx = evidenceContext(server.home, server.workspace.id, { kind: "run", id: runId }, [view]);
      const result = await requestValidation({
        home: server.home,
        workspacePath: server.workspace.path,
        runDir: view.dir,
        ref,
        against,
        occurrenceOf: (r) => {
          const o = ctx.occurrenceOf(r);
          return o ? { status: o.status, severity: o.severity } : null;
        },
        configDir: server.policyMode ? server.projectDir : null,
        ...(signal ? { signal } : {}),
      });
      if (!result.ok) {
        if (result.code === "PROPOSAL_NOT_FOUND") throw refuse(404, result.code, "semval_api_not_found", { ref });
        if (result.code === VALIDATION_REVISION_UNKNOWN) throw refuse(400, result.code, "semval_api_revision_unknown", { revision: against ?? "-" });
        throw refuse(409, result.code, "semval_api_refused", { ref, reason: result.reason });
      }
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", validation: { ref, mode: result.mode, against, attempts: result.records.map(attemptView) } } };
    },
  },
];
