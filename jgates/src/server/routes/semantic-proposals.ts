// One regression proposal of a review, with its body: what the inventory (core/semantic-evidence/sections/proposals)
// lists without it, loaded on demand when a person inspects it. The run is looked up in this workspace alone, the
// proposals file is read again and must still be the one the review recorded, and `digest` (the digest the screen
// listed) must still be the proposal's: a proposal that changed in between is refused, never shown as the old one.
// The body is model output: returned as text with its control characters escaped, and rendered inert by the screen.
import { evidenceContext } from "../../core/semantic-evidence/build.js";
import { groupOf, proposalInventory } from "../../core/semantic-evidence/sections/proposals.js";
import { SEMANTIC_RUN_ID_PATTERN, readSemanticRun, type SemanticRunView } from "../../core/semantic/store.js";
import { escapeControls, TRANSFER_LIMIT_BYTES, TRANSFER_MAX_REFS, TRANSFER_MODES, proposalTransfer, type TransferMode } from "../../core/regressions/transfer.js";
import { SUPPORTED_LOCALES, getLocale, translator, withLocale, type Locale } from "../../i18n/index.js";
import { HttpError } from "../http.js";
import type { RouteDefinition } from "../types.js";

const t = translator("evidence-proposals");
const tt = translator("regressions-transfer");

/** Text with every control character but the line feed and the tab shown as an escape, so nothing in it acts on a terminal or a page. */
export function escapedBody(text: string): string {
  return escapeControls(text);
}

const refuse = (status: number, code: string, key: string, params: Record<string, string>): HttpError => {
  const fix = t(`${key}_fix`, params);
  return new HttpError(status, code, t(key, params), fix === `${key}_fix` ? null : fix, {});
};

/** The evidence context of a transfer: the runs its references name, looked up in this workspace alone. */
function transferContext(home: string, wsId: string, refs: readonly string[]) {
  const runIds = [...new Set(refs.map((r) => r.split("/")[0] ?? "").filter((id) => /^sem_[0-9]{8}T[0-9]{6}Z_[0-9a-f]{8}$/.test(id)))];
  const runs = runIds.map((id) => readSemanticRun(home, wsId, id)).filter((v): v is SemanticRunView => v !== null);
  return evidenceContext(home, wsId, { kind: runs.length === 1 ? "run" : "selection", id: runs.length === 1 ? (runs[0]?.runId ?? "transfer") : "transfer" }, runs);
}

export const routes: RouteDefinition[] = [
  {
    // The text to paste into a coding agent about the selected proposals (core/regressions/transfer): read-only, it
    // writes nothing in the project, the profile or the review. A reference that cannot be copied is listed with its reason.
    method: "GET",
    path: "/api/semantic/proposals/transfer",
    query: {
      type: "object",
      properties: {
        refs: { type: "string", minLength: 1, maxLength: TRANSFER_MAX_REFS * 40 },
        mode: { type: "string", enum: [...TRANSFER_MODES] },
        locale: { type: "string", enum: [...SUPPORTED_LOCALES] },
      },
      required: ["refs"],
      additionalProperties: false,
    },
    handler({ query, server }) {
      const refs = (query.refs as string).split(",").map((r) => r.trim()).filter((r) => r !== "");
      if (refs.length === 0) throw new HttpError(400, "MISSING_PROPOSALS", tt("regtransfer_cli_missing_refs"), tt("regtransfer_cli_missing_refs_fix"), {});
      if (refs.length > TRANSFER_MAX_REFS) throw new HttpError(400, "TOO_MANY_PROPOSALS", tt("regtransfer_cli_too_many", { count: refs.length, max: TRANSFER_MAX_REFS }), tt("regtransfer_cli_too_many_fix"), {});
      const mode: TransferMode = query.mode === "full" ? "full" : "compact";
      const locale = (query.locale as Locale | undefined) ?? getLocale();
      const ctx = transferContext(server.home, server.workspace.id, refs);
      const transfer = withLocale(locale, () => proposalTransfer(ctx, refs, mode, { workspacePath: server.workspace.path }));
      return { status: 200, json: { schemaVersion: 1, status: "OK", gate: "semantic", transfer: { ...transfer, mode, limit: TRANSFER_LIMIT_BYTES } } };
    },
  },
  {
    method: "GET",
    path: "/api/semantic/proposals/:run/:id",
    params: { type: "object", properties: { run: { type: "string", pattern: SEMANTIC_RUN_ID_PATTERN }, id: { type: "string", pattern: "^P[0-9]{1,3}$" } }, required: ["run", "id"], additionalProperties: false },
    query: { type: "object", properties: { digest: { type: "string", pattern: "^[0-9a-f]{64}$" } }, additionalProperties: false },
    handler({ params, query, server }) {
      const runId = params.run as string;
      const ref = `${runId}/${params.id as string}`;
      const view = readSemanticRun(server.home, server.workspace.id, runId);
      if (!view) throw refuse(404, "RUN_NOT_FOUND", "semev_proposals_api_run_not_found", { run: runId });
      const ctx = evidenceContext(server.home, server.workspace.id, { kind: "run", id: runId }, [view]);
      const read = ctx.proposalsOf(runId);
      if (read.state !== "ok") throw refuse(409, `PROPOSALS_${read.state.toUpperCase()}`, `semev_proposals_file_${read.state}`, { run: runId });
      const proposal = read.proposals.find((p) => p.id === params.id);
      const inventory = proposalInventory(ctx);
      const item = inventory.items.find((i) => i.ref === ref);
      if (!proposal || !item) throw refuse(404, "PROPOSAL_NOT_FOUND", "semev_proposals_api_not_found", { ref });
      if (typeof query.digest === "string" && query.digest !== item.digest) throw refuse(409, "PROPOSAL_CHANGED", "semev_proposals_api_changed", { ref });
      const occurrence = item.occurrence ? ctx.occurrenceOf(item.occurrence) : null;
      return {
        status: 200,
        json: {
          schemaVersion: 1,
          status: "OK",
          gate: "semantic",
          proposal: {
            item,
            group: groupOf(inventory, ref),
            unlinked: inventory.unlinked.find((u) => u.ref === ref)?.reason ?? null,
            occurrence: occurrence ? { ref: occurrence.ref, status: occurrence.status, severity: occurrence.severity, title: ctx.scrub(occurrence.title), path: occurrence.path, line: occurrence.line } : null,
            executedByMethod: proposal.execution !== null,
            body: proposal.kind === "test" ? escapedBody(proposal.content) : null,
          },
        },
      };
    },
  },
];
