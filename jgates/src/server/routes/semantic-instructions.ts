// AI review > Instructions: what each review method is told and what the project changed in it (.jgates/ai-review).
// The list of the methods with their parts and the state of each one, one part with its texts (the method's own and
// the project's), and the two writes: save the project's text of a part, and remove it so the method's own text
// applies again. Everything goes through core/semantic (semanticInstructions, writeSemanticInstruction,
// removeSemanticInstruction), so a text saved here gets the checks of a file written by hand.
//
// A request names a method and a part, never a file: both are looked up in the registry of this build, and the path
// of a file comes only from that lookup. A write carries the hash of the project's text the editor was read from
// (null: it had none); when the file changed meanwhile the answer is REVISION_CONFLICT, as in the other editors.
// The writes are under /api/config/ and classified as project configuration (server/policy-mode.ts), so the governed
// mode refuses them. While the interface edits a CI policy (jgates ui --policy) they change the policy's own
// instructions, the ones a governed CI run reads.
import {
  MAX_INSTRUCTION_BYTES,
  instructionProblemMessage,
  type InstructionPartView,
  type InstructionProblem,
  type InstructionProblemCode,
  type InstructionTarget,
  type InstructionsOverview,
} from "../../core/semantic-instructions/index.js";
import { METHOD_ID_PATTERN, removeSemanticInstruction, semanticInstructions, writeSemanticInstruction } from "../../core/semantic/index.js";
import { translator } from "../../i18n/index.js";
import { HttpError } from "../http.js";
import { modeOf } from "../policy-mode.js";
import type { RouteDefinition } from "../types.js";
import { assertWritable, conflict } from "./templates.js";

const ti = translator("semantic-instructions");

/** The shape of a part name (objective, criteria, extra, global-extra, stage:<id>, stage-append:<id>); the registry decides whether it exists. */
const PART_PATTERN = "^[a-z][a-z-]{0,31}(:[A-Za-z0-9][A-Za-z0-9._-]{0,99})?$";
const HASH_PATTERN = "^[0-9a-f]{64}$";
/**
 * A text somewhat above the limit still reaches the check that names the limit (SEMANTIC_INSTRUCTIONS_TOO_LARGE);
 * anything larger is cut at the door. The body limit leaves room for the escapes JSON adds to a text of the largest size.
 */
const TEXT_MAX_CHARS = 2 * MAX_INSTRUCTION_BYTES;
const BODY_MAX_BYTES = 4 * MAX_INSTRUCTION_BYTES;

/** A problem of an instruction file as a screen shows it: the sentence in the person's language, and the part it belongs to. */
interface ProblemView {
  code: InstructionProblemCode;
  file: string;
  method: string | null;
  /** The part whose file has the problem (null: a file or folder that is no part, or the instructions folder itself). */
  part: string | null;
  message: string;
}

const partsOf = (overview: InstructionsOverview): InstructionPartView[] => [...overview.methods.flatMap((m) => m.parts), overview.global];

function problemView(problem: InstructionProblem, parts: readonly InstructionPartView[]): ProblemView {
  const part = parts.find((p) => p.method === problem.method && p.file === problem.file);
  return { code: problem.code, file: problem.file, method: problem.method, part: part?.part ?? null, message: instructionProblemMessage(problem) };
}

const problemViews = (overview: InstructionsOverview): ProblemView[] => overview.problems.map((p) => problemView(p, partsOf(overview)));

/** One part without its texts: what the list needs. */
function partSummary(part: InstructionPartView, problems: readonly ProblemView[]): Record<string, unknown> {
  return {
    method: part.method,
    part: part.part,
    mode: part.mode,
    stage: part.stage,
    file: part.file,
    state: part.state,
    sha256: part.sha256,
    sameAsDefault: part.sameAsDefault,
    problems: problems.filter((p) => p.method === part.method && p.part === part.part),
  };
}

/** Whether the screen may write, and why not: the governed mode fixes the configuration of the project. */
function writability(): { editable: boolean; locked: { reason: "governed"; policy: string } | null } {
  const { mode, governed } = modeOf();
  return mode === "governed" ? { editable: false, locked: { reason: "governed", policy: governed?.policy ?? "" } } : { editable: true, locked: null };
}

function listView(overview: InstructionsOverview): Record<string, unknown> {
  const problems = problemViews(overview);
  return {
    folder: overview.folder,
    source: overview.source,
    limitBytes: overview.limitBytes,
    ...writability(),
    problems,
    global: partSummary(overview.global, problems),
    methods: overview.methods.map((m) => ({
      id: m.id,
      title: m.title,
      available: m.available,
      // What a review of the method records: a part of its own, or the extra instructions of every method.
      customized: m.customized,
      criteriaStages: m.criteriaStages,
      parts: m.parts.map((p) => partSummary(p, problems)),
    })),
  };
}

/** One part with its texts: the method's own (null for an addition) and the project's (null: none, or its file has a problem). */
function partView(overview: InstructionsOverview, part: InstructionPartView): Record<string, unknown> {
  return { ...partSummary(part, problemViews(overview)), defaultText: part.defaultText, currentText: part.currentText };
}

function findPart(overview: InstructionsOverview, target: InstructionTarget): InstructionPartView | null {
  if (target.method === null) return target.part === overview.global.part ? overview.global : null;
  return overview.methods.find((m) => m.id === target.method)?.parts.find((p) => p.part === target.part) ?? null;
}

/** A problem whose cause is the request (404), the state of the folder on disk (409) or the text itself (422). */
const REFUSAL_STATUS: Partial<Record<InstructionProblemCode, number>> = {
  SEMANTIC_INSTRUCTIONS_UNKNOWN_METHOD: 404,
  SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE: 404,
  SEMANTIC_INSTRUCTIONS_OUTSIDE: 409,
  SEMANTIC_INSTRUCTIONS_UNREADABLE: 409,
};

/** The refusal of a write: the code of the first problem, the sentences of all of them, and each one apart for the screen. */
function refusal(problems: readonly InstructionProblem[]): HttpError {
  const views = problems.map((p) => problemView(p, []));
  const code = views[0]?.code ?? "SEMANTIC_INSTRUCTIONS_UNREADABLE";
  return new HttpError(REFUSAL_STATUS[code] ?? 422, code, views.map((v) => v.message).join(" "), null, { problems: views });
}

/**
 * The text the editor was read from must still be the one on disk. A part the registry does not know is left to the
 * write itself, which refuses it by name.
 */
function assertUnchanged(overview: InstructionsOverview, target: InstructionTarget, expected: string | null): void {
  const part = findPart(overview, target);
  if (part && part.sha256 !== expected) throw conflict(part.sha256, part.file);
}

const targetProperties = {
  method: { type: "string", pattern: METHOD_ID_PATTERN },
  part: { type: "string", pattern: PART_PATTERN },
};

export const routes: RouteDefinition[] = [
  {
    // Every method with its parts and the state of each (no text), the problems of the folder, and whether it may be changed here.
    method: "GET",
    path: "/api/semantic/instructions",
    handler({ server }) {
      return { status: 200, json: { schemaVersion: 1, status: "OK", ...listView(semanticInstructions(server.projectDir)) } };
    },
  },
  {
    // One part with its texts. Without `method` the part is the one shared by every method (global-extra).
    method: "GET",
    path: "/api/semantic/instructions/part",
    query: { type: "object", properties: targetProperties, required: ["part"], additionalProperties: false },
    handler({ query, server }) {
      const target: InstructionTarget = { method: query.method ?? null, part: query.part as string };
      const overview = semanticInstructions(server.projectDir);
      const part = findPart(overview, target);
      if (!part) {
        const name = target.method === null ? target.part : `${target.method} / ${target.part}`;
        throw new HttpError(404, "INSTRUCTION_PART_NOT_FOUND", ti("instructions_api_part_unknown", { target: name }), ti("instructions_api_part_unknown_fix"), { method: target.method, part: target.part });
      }
      return { status: 200, json: { schemaVersion: 1, status: "OK", limitBytes: overview.limitBytes, ...writability(), part: partView(overview, part) } };
    },
  },
  {
    // Saves the project's text of one part (creates or replaces its file). `method` null with part "global-extra" is
    // the text added to every method. A refused text writes nothing and comes back with its problems.
    method: "PUT",
    path: "/api/config/semantic/instructions",
    body: {
      type: "object",
      properties: {
        method: { anyOf: [targetProperties.method, { type: "null" }] },
        part: targetProperties.part,
        text: { type: "string", maxLength: TEXT_MAX_CHARS },
        expected: { anyOf: [{ type: "string", pattern: HASH_PATTERN }, { type: "null" }] },
      },
      required: ["method", "part", "text", "expected"],
      additionalProperties: false,
    },
    maxBody: BODY_MAX_BYTES,
    handler({ body, server }) {
      assertWritable();
      const request = body as { method: string | null; part: string; text: string; expected: string | null };
      const target: InstructionTarget = { method: request.method, part: request.part };
      assertUnchanged(semanticInstructions(server.projectDir), target, request.expected);
      const written = writeSemanticInstruction(server.projectDir, target, request.text);
      if (!written.ok) throw refusal(written.problems);
      server.log(`semantic instruction saved: ${written.file}`);
      const overview = semanticInstructions(server.projectDir);
      const part = findPart(overview, target);
      return { status: 200, json: { schemaVersion: 1, status: "OK", save: { file: written.file, sha256: written.sha256 }, part: part ? partView(overview, part) : null, instructions: listView(overview) } };
    },
  },
  {
    // Removes the project's file of one part: the method's own text applies again. `expected` is the hash the screen
    // read (absent: the file had no usable text, which is how a file with a problem is removed).
    method: "DELETE",
    path: "/api/config/semantic/instructions",
    query: { type: "object", properties: { ...targetProperties, expected: { type: "string", pattern: HASH_PATTERN } }, required: ["part"], additionalProperties: false },
    handler({ query, server }) {
      assertWritable();
      const target: InstructionTarget = { method: query.method ?? null, part: query.part as string };
      assertUnchanged(semanticInstructions(server.projectDir), target, query.expected ?? null);
      const removed = removeSemanticInstruction(server.projectDir, target);
      if (!removed.ok) throw refusal(removed.problems);
      server.log(`semantic instruction ${removed.removed ? "removed" : "already absent"}: ${removed.file}`);
      const overview = semanticInstructions(server.projectDir);
      const part = findPart(overview, target);
      return { status: 200, json: { schemaVersion: 1, status: "OK", removal: { file: removed.file, removed: removed.removed }, part: part ? partView(overview, part) : null, instructions: listView(overview) } };
    },
  },
];
