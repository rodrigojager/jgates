// Review with AI > Providers and keys > Reviews as a contributor: the provider, model and limits a Contributor review
// uses in a repository without AI-review settings (core/semantic-contributor/settings.ts). They live in the user's
// preferences file next to the provider preferences, outside every project: nothing here touches the workspace.
// Writing follows the rules of the provider preferences (providers.ts): refused in the governed mode and while a CI
// policy is edited, and a write that names an older revision of the file is a conflict.
import { ProvidersError } from "../../core/providers/index.js";
import { ContributorSettingsError, readContributorPreference, setContributorPreference, type ContributorPatch } from "../../core/semantic-contributor/settings.js";
import { translator } from "../../i18n/index.js";
import { HttpError } from "../http.js";
import type { RouteDefinition, ServerContext } from "../types.js";
import { assertUserSettingsWritable, HASH_PATTERN, preferencesRevision, userSettingsLock } from "./providers.js";

const t = translator("run-options");
const ts = translator("server");

function view(server: ServerContext): Record<string, unknown> {
  const read = readContributorPreference();
  return { schemaVersion: 1, status: "OK", ...read, writable: userSettingsLock(server) === null, revision: preferencesRevision() };
}

const nullableString = { anyOf: [{ type: "string", maxLength: 200 }, { type: "null" }] };
const nullableLimit = { anyOf: [{ type: "integer", minimum: 1, maximum: 100000 }, { type: "null" }] };

export const routes: RouteDefinition[] = [
  {
    method: "GET",
    path: "/api/contributor/settings",
    handler({ server }) {
      return { status: 200, json: view(server) };
    },
  },
  {
    // A value sets the field, null removes it; a null provider removes the whole entry.
    method: "PUT",
    path: "/api/contributor/settings",
    maxBody: 8 * 1024,
    body: {
      type: "object",
      properties: {
        expectedRevision: { anyOf: [{ type: "string", pattern: HASH_PATTERN }, { type: "null" }] },
        provider: { anyOf: [{ type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,62}$" }, { type: "null" }] },
        model: nullableString,
        reasoningEffort: nullableString,
        timeoutSeconds: nullableLimit,
        maxCalls: nullableLimit,
      },
      additionalProperties: false,
    },
    handler({ body, server }) {
      assertUserSettingsWritable(server);
      const { expectedRevision, ...patch } = body as ContributorPatch & { expectedRevision?: string | null };
      if (expectedRevision !== undefined && expectedRevision !== preferencesRevision()) {
        throw new HttpError(409, "REVISION_CONFLICT", ts("server_providers_conflict"), ts("server_providers_conflict_fix"), { currentRevision: preferencesRevision() });
      }
      try {
        setContributorPreference(patch);
      } catch (error) {
        if (error instanceof ContributorSettingsError) {
          throw new HttpError(400, "CONTRIBUTOR_SETTINGS_INVALID", t("semopt_assessment_settings_invalid", { problems: error.problems.join("; ") }), t("semopt_assessment_settings_invalid_fix"), { problems: error.problems });
        }
        if (error instanceof ProvidersError) throw new HttpError(error.code === "PREFERENCES_WRITE_FAILED" ? 500 : 409, error.code, error.message, ts("server_providers_conflict_fix"));
        throw error;
      }
      server.log("contributor settings saved");
      return { status: 200, json: view(server) };
    },
  },
];
