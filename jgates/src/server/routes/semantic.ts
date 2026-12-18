// Configuração > Ferramentas > card do semantic gate: the state of the optional integration and the form of its
// essential fields. It is off unless jgates.yml declares extensions.semantic-gate with a provider.
// `effective` gives the provider fields in effect (baseUrl, model, apiKeyEnv) with the origin of each one: the
// project, the user's preferences (jgates providers) or the provider's default.
//
// The form follows the forms engine (core/forms): the native file is the source, each field is set, inherited (the key
// is absent) or unrecognized (a value the form does not accept: shown read-only, never removed nor replaced), and a
// save sends field intents (set or inherit) with the revision the form was read from. The intents become a minimal
// patch of jgates.yml (comments and the other keys stay byte for byte); a revision that moved is REVISION_CONFLICT,
// as in the other screens. The advanced fields (masking, include, excludes, command...) stay in the file.
import path from "node:path";
import Ajv2020Module from "ajv/dist/2020.js";
import { parseDocument } from "yaml";
import { MODEL_OPTION, REASONING_PROVIDERS, readSemanticState } from "../../adapters/semantic-gate/index.js";
import { savedRunOptions, type RunOptionSpec } from "../../core/semantic/run-options.js";
import { readRevision, type YamlEdit } from "../../core/codecs/yaml/index.js";
import { ROOT_FILE } from "../../core/config/load/index.js";
import { baseUrlProblem, knownProvider, listProviders, PROVIDERS, publicResolution, resolveProviderSettings } from "../../core/providers/index.js";
import { translator } from "../../i18n/index.js";
import { HttpError } from "../http.js";
import { modeOf } from "../policy-mode.js";
import type { RouteDefinition, ServerContext } from "../types.js";
import { assertWritable, patchConfigFile } from "./templates.js";
import { contributorSettings } from "../../core/semantic-contributor/settings.js";

const t = translator("server");
const tOptions = translator("run-options");

type Rec = Record<string, unknown>;
type AjvValidator = ((data: unknown) => boolean) & { errors?: Array<{ instancePath: string; message?: string }> | null };
type AjvCtor = new (opts: object) => { compile(schema: object): AjvValidator };
const Ajv = ((Ajv2020Module as unknown as { default?: AjvCtor }).default ?? (Ajv2020Module as unknown as AjvCtor)) as AjvCtor;
const ajv = new Ajv({ allErrors: true, strict: true });

export const SECTION = ["extensions", "semantic-gate"] as const;
const NO_CONTROL = "^[^\\u0000-\\u001f\\u007f]+$";

/** The fields of the card: the data schema (what the semantic gate accepts) and the widget the card uses. */
interface FieldSpec {
  id: string;
  widget: "boolean" | "provider" | "text" | "select" | "number";
  schema: Rec;
  /** Where the field sits in the block (its ID when absent). */
  path?: string[];
  /** The values of a saved run option: checked here, against the option the card offers. */
  values?: readonly string[];
}

/** A saved run option as a field of the card: its project default, extensions.semantic-gate.defaults.<id>. */
const runOptionField = (o: RunOptionSpec): FieldSpec => ({ id: `defaults.${o.id}`, widget: "select", schema: { type: "string", enum: [...o.values] }, path: ["defaults", o.id], values: o.values });

/** The fields of the card: the essential ones and one per saved run option. */
function cardFields(): FieldSpec[] {
  return [...FIELDS, ...savedRunOptions().map(runOptionField)];
}

const pathOf = (spec: FieldSpec): string[] => spec.path ?? [spec.id];

/** The value of a field in the block, and whether it is there. */
function valueAt(block: Rec, spec: FieldSpec): { present: boolean; value: unknown } {
  let at: unknown = block;
  for (const key of pathOf(spec)) {
    if (!isRec(at) || !Object.prototype.hasOwnProperty.call(at, key)) return { present: false, value: undefined };
    at = at[key];
  }
  return at === null ? { present: false, value: undefined } : { present: true, value: at };
}

/** Whether a key of the block is entirely edited by the card (the defaults of the saved run options). */
function editedByCard(block: Rec, key: string): boolean {
  if (FIELDS.some((f) => f.id === key)) return true;
  const value = block[key];
  return key === "defaults" && isRec(value) && Object.keys(value).every((id) => savedRunOptions().some((o) => o.id === id));
}

export const FIELDS: FieldSpec[] = [
  { id: "enabled", widget: "boolean", schema: { type: "boolean" } },
  { id: "provider", widget: "provider", schema: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" } },
  { id: "model", widget: "text", schema: { type: "string", minLength: 1, maxLength: 200, pattern: NO_CONTROL } },
  { id: "timeoutSeconds", widget: "number", schema: { type: "integer", minimum: 1, maximum: 86_400 } },
  { id: "maxCalls", widget: "number", schema: { type: "integer", minimum: 1, maximum: 10_000 } },
  { id: "baseUrl", widget: "text", schema: { type: "string", minLength: 1, maxLength: 2048 } },
];

const MODEL_OPTION_KEYS = ["reasoningEffort", "variant"] as const;
const modelOptionSchema = { type: "string", pattern: MODEL_OPTION.source };
const modelOptionFields: FieldSpec[] = MODEL_OPTION_KEYS.map((id) => ({ id, widget: "select", schema: modelOptionSchema }));
const validators = new Map([...FIELDS, ...modelOptionFields].map((f) => [f.id, ajv.compile(f.schema)]));

/** Problems of a value against the field (the schema, and the base URL rule). Never includes the value itself. */
function problemsOf(spec: FieldSpec, value: unknown, block: Rec): string[] {
  if (spec.values) return typeof value === "string" && spec.values.includes(value) ? [] : [tOptions("semopt_saved_value_invalid", { values: spec.values.join(", ") })];
  const v = validators.get(spec.id) as AjvValidator;
  if (!v(value)) return (v.errors ?? []).slice(0, 5).map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`.trim());
  if (spec.id === "baseUrl") {
    const problem = baseUrlProblem(value, block.allowInsecureHttp === true);
    if (problem) return [t(`server_prov_${problem.toLowerCase()}`)];
  }
  return [];
}

const isRec = (v: unknown): v is Rec => v !== null && typeof v === "object" && !Array.isArray(v);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

interface Loaded {
  exists: boolean;
  revision: string | null;
  /** The block (an empty object when absent). */
  block: Rec;
  /** null when the form can be used; otherwise why not (the file is missing, broken, or the block is not a mapping). */
  unavailable: { code: string; message: string } | null;
}

function load(server: ServerContext): Loaded {
  const file = path.join(server.projectDir, ROOT_FILE);
  const current = readRevision(file);
  if (!current.exists) return { exists: false, revision: null, block: {}, unavailable: { code: "ROOT_MISSING", message: t("server_semantic_root_missing") } };
  const doc = parseDocument(current.text);
  if (doc.errors.length > 0) return { exists: true, revision: current.hash, block: {}, unavailable: { code: "DOCUMENT_PARSE", message: t("server_semantic_parse") } };
  const value = doc.toJS() as unknown;
  const extensions = isRec(value) ? value.extensions : undefined;
  if (extensions !== undefined && extensions !== null && !isRec(extensions)) return { exists: true, revision: current.hash, block: {}, unavailable: { code: "SECTION_NOT_TABLE", message: t("server_semantic_not_mapping", { section: "extensions" }) } };
  const block = isRec(extensions) ? extensions[SECTION[1]] : undefined;
  if (block !== undefined && block !== null && !isRec(block)) return { exists: true, revision: current.hash, block: {}, unavailable: { code: "SECTION_NOT_TABLE", message: t("server_semantic_not_mapping", { section: SECTION.join(".") }) } };
  return { exists: true, revision: current.hash, block: isRec(block) ? block : {}, unavailable: null };
}

/** The providers and connections the card offers, by kind; the value in the file stays offered even when unknown. */
function providerChoices(current: unknown): Array<{ name: string; kind: "http" | "cli" | "connection" | "other" }> {
  const choices: Array<{ name: string; kind: "http" | "cli" | "connection" | "other" }> = PROVIDERS.map((p) => ({ name: p.id, kind: p.kind }));
  try {
    for (const entry of listProviders().providers) if (entry.kind === "connection") choices.push({ name: entry.name, kind: "connection" });
  } catch {
    // A broken preferences file leaves only the known providers to choose from (the listing says why).
  }
  if (typeof current === "string" && current !== "" && !choices.some((c) => c.name === current)) choices.push({ name: current, kind: "other" });
  return choices;
}

function formView(l: Loaded): Rec {
  const governed = modeOf().mode === "governed";
  const fields = cardFields().map((spec) => {
    const { present, value } = valueAt(l.block, spec);
    const problems = present ? problemsOf(spec, value, l.block) : [];
    return {
      id: spec.id,
      path: pathOf(spec),
      documentPath: [...SECTION, ...pathOf(spec)].join("."),
      widget: spec.widget,
      schema: spec.schema,
      state: !present ? "inherited" : problems.length > 0 ? "unrecognized" : "set",
      ...(present ? { value } : {}),
      problems,
    };
  });
  return {
    file: ROOT_FILE,
    section: [...SECTION],
    exists: l.exists,
    revision: l.revision,
    available: l.unavailable === null,
    unavailable: l.unavailable,
    editable: l.unavailable === null && !governed,
    locked: governed ? { reason: "governed", policy: modeOf().governed?.policy ?? "" } : null,
    fields,
    providers: providerChoices(l.block.provider),
    advanced: Object.keys(l.block).filter((k) => !editedByCard(l.block, k)),
    docs: { pt: "docs/jgates/semantic-gate.pt-BR.md", en: "docs/jgates/semantic-gate.en.md" },
  };
}

function semanticView(server: ServerContext): Rec {
  const state = readSemanticState(server.projectDir);
  const loaded = load(server);
  const s = state.settings;
  const saved = (field: string): string | null => {
    const value = loaded.block[field];
    return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
  };
  const savedProvider = state.disabled ? saved("provider") : null;
  return {
    state: state.state,
    enabled: !state.disabled,
    provider: savedProvider ? (knownProvider(savedProvider)?.id ?? savedProvider) : state.provider,
    model: state.disabled ? saved("model") : state.model,
    reasoningEffort: state.disabled ? saved("reasoningEffort") : s?.reasoningEffort ?? null,
    variant: state.disabled ? saved("variant") : s?.variant ?? null,
    problems: state.problems,
    effective: state.effective ? publicResolution(state.effective) : null,
    limits: s ? { timeoutSeconds: s.timeoutSeconds, maxCalls: s.maxCalls } : null,
    cost: { reported: s?.costPerCall != null, perCall: s?.costPerCall ?? null },
    excludes: s?.excludes ?? [],
    configFile: ROOT_FILE,
    configKey: SECTION.join("."),
    form: formView(loaded),
    // Without project settings, a Contributor review can still start from the person's own (core/semantic-contributor).
    contributor: state.state === "off" && !state.disabled ? contributorSettings(process.env).state === "configured" : false,
  };
}

type Intent = { field: string; op: "set"; value: unknown } | { field: string; op: "inherit" };

/** The patch of the intents over the block on disk; refuses an unknown field, an unrecognized one and an invalid value. */
function editsFor(l: Loaded, intents: readonly Intent[], fields = cardFields()): { edits: YamlEdit[]; changes: string[] } {
  if (l.unavailable) throw new HttpError(422, "FORM_UNAVAILABLE", l.unavailable.message, t("server_semantic_unavailable_fix"), { reason: l.unavailable.code });
  const last = new Map<string, Intent>();
  for (const intent of intents) last.set(intent.field, intent);
  const edits: YamlEdit[] = [];
  const changes: string[] = [];
  for (const [id, intent] of last) {
    const spec = fields.find((f) => f.id === id);
    if (!spec) throw new HttpError(400, "FORM_FIELD_UNKNOWN", t("server_semantic_field_unknown", { field: id }), null, { field: id });
    const { present, value: current } = valueAt(l.block, spec);
    const target = [...SECTION, ...pathOf(spec)];
    if (present && problemsOf(spec, current, l.block).length > 0) {
      throw new HttpError(409, "FORM_FIELD_UNRECOGNIZED", t("server_semantic_field_unrecognized", { field: target.join(".") }), t("server_semantic_field_unrecognized_fix"), { field: id });
    }
    if (intent.op === "inherit") {
      if (!present) continue;
      edits.push({ op: "delete", path: target });
      changes.push(id);
      continue;
    }
    const problems = problemsOf(spec, intent.value, l.block);
    if (problems.length > 0) throw new HttpError(422, "FORM_VALUE_INVALID", t("server_semantic_value_invalid", { field: target.join("."), problems: problems.join("; ") }), null, { field: id, problems });
    if (present && same(current, intent.value)) continue;
    edits.push({ op: "set", path: target, value: intent.value });
    changes.push(id);
  }
  return { edits, changes };
}

const intentsSchema = {
  type: "array",
  maxItems: 40,
  items: {
    oneOf: [
      {
        type: "object",
        properties: { field: { type: "string", minLength: 1, maxLength: 64 }, op: { const: "set" }, value: {} },
        required: ["field", "op", "value"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { field: { type: "string", minLength: 1, maxLength: 64 }, op: { const: "inherit" } },
        required: ["field", "op"],
        additionalProperties: false,
      },
    ],
  },
};

export const routes: RouteDefinition[] = [
  {
    method: "GET",
    path: "/api/semantic",
    handler({ server }) {
      return { status: 200, json: semanticView(server) };
    },
  },
  {
    // Saves the intents of the card in jgates.yml > extensions.semantic-gate with the revision the card was read from.
    // Under /api/config/, so the governed mode refuses it like every other write of the configuration.
    method: "PUT",
    path: "/api/config/semantic",
    body: {
      type: "object",
      properties: { expectedRevision: { anyOf: [{ type: "string", pattern: "^[0-9a-f]{64}$" }, { type: "null" }] }, intents: intentsSchema },
      required: ["expectedRevision", "intents"],
      additionalProperties: false,
    },
    handler({ body, server }) {
      assertWritable();
      const request = body as { expectedRevision: string | null; intents: Intent[] };
      const l = load(server);
      if (l.revision !== request.expectedRevision) {
        throw new HttpError(409, "REVISION_CONFLICT", t("server_semantic_conflict", { file: ROOT_FILE }), t("server_semantic_conflict_fix"), { currentRevision: l.revision });
      }
      const { edits, changes } = editsFor(l, request.intents);
      if (changes.includes("provider") || changes.includes("model")) {
        for (const field of MODEL_OPTION_KEYS) {
          if (l.block[field] == null) continue;
          edits.push({ op: "delete", path: [...SECTION, field] });
          changes.push(field);
        }
      }
      if (edits.length > 0) patchConfigFile(server, ROOT_FILE, "root", edits, request.expectedRevision);
      server.log(`semantic gate settings ${edits.length > 0 ? "saved" : "unchanged"}: ${changes.join(", ") || "-"}`);
      return { status: 200, json: { schemaVersion: 1, status: "OK", save: { status: edits.length > 0 ? "saved" : "unchanged", changes }, semantic: semanticView(server) } };
    },
  },
  {
    // The provider step of the Semantic area: saves the project's provider and model in jgates.yml >
    // extensions.semantic-gate (creating the block when absent; comments and the other keys stay as they are). A known
    // provider is written by its id (an alias becomes the id), a connection of the preferences by its name; model null
    // removes the project's model (the user's default or the CLI's own applies). Only an explicit enable value changes
    // the switch. Same revision and governed-mode rules as PUT /api/config/semantic.
    method: "PUT",
    path: "/api/config/semantic/provider",
    body: {
      type: "object",
      properties: {
        expectedRevision: { anyOf: [{ type: "string", pattern: "^[0-9a-f]{64}$" }, { type: "null" }] },
        provider: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" },
        model: { anyOf: [{ type: "string", minLength: 1, maxLength: 200, pattern: NO_CONTROL }, { type: "null" }] },
        reasoningEffort: { anyOf: [modelOptionSchema, { type: "null" }] },
        variant: { anyOf: [modelOptionSchema, { type: "null" }] },
        enable: { type: "boolean" },
      },
      required: ["expectedRevision", "provider", "model"],
      additionalProperties: false,
    },
    handler({ body, server }) {
      assertWritable();
      const request = body as { expectedRevision: string | null; provider: string; model: string | null; reasoningEffort?: string | null; variant?: string | null; enable?: boolean };
      const l = load(server);
      if (l.revision !== request.expectedRevision) {
        throw new HttpError(409, "REVISION_CONFLICT", t("server_semantic_conflict", { file: ROOT_FILE }), t("server_semantic_conflict_fix"), { currentRevision: l.revision });
      }
      const provider = projectProviderName(request.provider);
      const model = request.model?.trim() ?? null;
      const providerChanged = provider !== (knownProvider(String(l.block.provider ?? ""))?.id ?? l.block.provider);
      const modelChanged = model !== (l.block.model ?? null);
      const effective = resolveProviderSettings(provider, { model });
      for (const field of MODEL_OPTION_KEYS) {
        if (request[field] == null) continue;
        const supported = field === "variant"
          ? provider === "opencode" && Boolean(effective.model.value)
          : effective.kind === "connection" || REASONING_PROVIDERS.has(provider);
        if (!supported) {
          throw new HttpError(422, "FORM_VALUE_INVALID", t("server_semantic_model_option", { field }), null, { field });
        }
      }
      const intents: Intent[] = [
        { field: "provider", op: "set", value: provider },
        model === null ? { field: "model", op: "inherit" } : { field: "model", op: "set", value: model },
      ];
      for (const field of MODEL_OPTION_KEYS) {
        const value = request[field];
        if (value === undefined && !providerChanged && !modelChanged) continue;
        intents.push(value == null ? { field, op: "inherit" } : { field, op: "set", value });
      }
      if (request.enable !== undefined) intents.push({ field: "enabled", op: "set", value: request.enable });
      const { edits, changes } = editsFor(l, intents, [...FIELDS, ...modelOptionFields]);
      if (edits.length > 0) patchConfigFile(server, ROOT_FILE, "root", edits, request.expectedRevision);
      server.log(`semantic provider ${edits.length > 0 ? "saved" : "unchanged"}: ${provider}`);
      return { status: 200, json: { schemaVersion: 1, status: "OK", save: { status: edits.length > 0 ? "saved" : "unchanged", changes }, semantic: semanticView(server) } };
    },
  },
];

/** The name a project uses for a provider: the id of a known provider (an alias becomes the id) or a connection's name. */
function projectProviderName(given: string): string {
  const known = knownProvider(given);
  if (known) return known.id;
  let connections: string[] = [];
  try {
    connections = listProviders().providers.filter((p) => p.kind === "connection").map((p) => p.name);
  } catch {
    connections = [];
  }
  if (connections.includes(given)) return given;
  throw new HttpError(422, "UNKNOWN_PROVIDER", t("server_semantic_provider_unknown", { name: given }), t("server_semantic_provider_unknown_fix"), { field: "provider" });
}
