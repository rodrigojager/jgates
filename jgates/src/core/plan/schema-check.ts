import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

/** jgates/schemas/plan, found from dist/core/plan. */
export function planSchemaFile(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "schemas", "plan", "plan.schema.json");
}

type Validator = ((doc: unknown) => boolean) & { errors?: Array<{ instancePath?: string; message?: string }> | null };
let validator: Validator | null = null;

function planValidator(): Validator {
  if (validator) return validator;
  const require = createRequire(import.meta.url);
  const mod = require("ajv/dist/2020") as { default: new (opts: object) => { compile(schema: unknown): Validator } };
  const ajv = new mod.default({ strict: true, allErrors: true, allowUnionTypes: true });
  validator = ajv.compile(JSON.parse(fs.readFileSync(planSchemaFile(), "utf8")));
  return validator;
}

/** Validates a plan document against schemas/plan/plan.schema.json; returns the problems (empty when valid). */
export function validatePlanDocument(doc: unknown): string[] {
  const validate = planValidator();
  if (validate(doc)) return [];
  return [...new Set((validate.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`))];
}
