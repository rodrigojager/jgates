// The adoption of a regression proposal (core/regressions/adopt.ts, R5): the preview of the destination a person chose,
// the approval of a Quality adoption, and the manifest of the regressions the project adopted.
// Quality answers the change set of the files a Quality adoption consists of, its diff, the latest validation, the
// warnings to accept and the token; native answers the same preview of the native test and the export for the fixing
// agent (the patch, its files, the project's command and the scenario). Evidence only needs no request: it is the
// default and writes nothing. A preview writes nothing in the project, the profile or the review store (it only undoes
// an adoption a crash interrupted). The approval applies the previewed change set as one transaction
// (core/regressions/incorporate.ts): it is a write of the project configuration, refused in a governed use.
import { adoptedRegressions, exportNativePatch, previewAdoption } from "../../core/regressions/adopt.js";
import { incorporateProposal, type IncorporateCode } from "../../core/regressions/incorporate.js";
import { REQUEST_TIME_LIMIT_MS } from "../../core/regressions/validation-run.js";
import { SEMANTIC_RUN_ID_PATTERN } from "../../core/semantic/store.js";
import { SUPPORTED_LOCALES, getLocale, translator, withLocale, type Locale } from "../../i18n/index.js";
import { HttpError } from "../http.js";
import type { RouteDefinition } from "../types.js";

const t = translator("regressions-adoption");

/** The HTTP status of a refusal: an unknown proposal is not found, a governed use is forbidden, every other refusal is a conflict with the project as it is. */
const statusOf = (code: IncorporateCode): number => (code === "PROPOSAL_NOT_FOUND" ? 404 : code === "BAD_PROPOSAL" ? 400 : code === "GOVERNED_LOCKED" ? 403 : 409);

const refusal = (code: IncorporateCode, detail: string, extra: Record<string, unknown> = {}): HttpError => {
  const key = `adoption_refused_${code.toLowerCase()}`;
  return new HttpError(statusOf(code), code, t(key, { detail }), t(`${key}_fix`, { detail }), extra);
};

const proposalParams = { type: "object", properties: { run: { type: "string", pattern: SEMANTIC_RUN_ID_PATTERN }, id: { type: "string", pattern: "^P[0-9]{1,3}$" } }, required: ["run", "id"], additionalProperties: false };

export const routes: RouteDefinition[] = [
  {
    method: "POST",
    path: "/api/semantic/proposals/:run/:id/adoption",
    params: proposalParams,
    body: {
      type: "object",
      properties: {
        destination: { type: "string", enum: ["native", "quality"] },
        locale: { type: "string", enum: [...SUPPORTED_LOCALES] },
      },
      required: ["destination"],
      additionalProperties: false,
    },
    handler({ params, body, server }) {
      const ref = `${params.run as string}/${params.id as string}`;
      const request = body as { destination: "native" | "quality"; locale?: Locale };
      const locale = request.locale ?? getLocale();
      const target = { home: server.home, workspaceId: server.workspace.id, workspacePath: server.workspace.path, ref };
      return withLocale(locale, () => {
        const result = previewAdoption({ ...target, destination: request.destination });
        const recovered = result.recovered ?? null;
        if (!result.ok) throw refusal(result.code, result.detail, { recovered });
        const native = request.destination === "native" ? exportNativePatch(target) : null;
        if (native && !native.ok) throw refusal(native.code, native.detail, { recovered });
        const exported = native && native.ok ? { patch: native.patch, files: native.files, scenario: native.scenario, command: native.command } : null;
        return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", adoption: { ref, destination: request.destination, preview: result.preview, native: exported, recovered } } };
      });
    },
  },
  {
    method: "POST",
    path: "/api/semantic/proposals/:run/:id/adoption/approve",
    params: proposalParams,
    // The fresh validation runs the test in a container: the time of a validation request.
    timeoutMs: REQUEST_TIME_LIMIT_MS,
    body: {
      type: "object",
      properties: {
        token: { type: "string", pattern: "^[0-9a-f]{64}$" },
        locale: { type: "string", enum: [...SUPPORTED_LOCALES] },
      },
      required: ["token"],
      additionalProperties: false,
    },
    async handler({ params, body, server }) {
      const ref = `${params.run as string}/${params.id as string}`;
      const request = body as { token: string; locale?: Locale };
      const locale = request.locale ?? getLocale();
      const result = await incorporateProposal({ home: server.home, workspaceId: server.workspace.id, workspacePath: server.workspace.path, ref, approve: true, token: request.token });
      return withLocale(locale, () => {
        if (!result.ok) throw refusal(result.code, result.detail, { recovered: result.recovered, validation: result.validation ? { outcome: result.validation.run.outcome, attemptId: result.validation.attempt.attemptId } : null });
        const adoption = { ref, tool: result.regression.tool, files: result.files, diff: result.diff, validation: { outcome: result.validation.run.outcome, attemptId: result.validation.attempt.attemptId }, recovered: result.recovered };
        return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", adoption } };
      });
    },
  },
  {
    method: "GET",
    path: "/api/regressions/manifest",
    handler({ server }) {
      const adopted = adoptedRegressions(server.home, server.workspace.id, server.workspace.path);
      return { status: 200, json: { schemaVersion: 1, status: "OK", manifest: adopted } };
    },
  },
];
