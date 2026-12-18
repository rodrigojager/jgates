// What a policy says about the run options of an AI review: .jgates/policy.yml > semantic.options.<id> may `require`
// one value or `forbid` some. A policy can only make a review stricter (ADR-0028): each option orders its values by
// strictness (core/semantic/run-options.ts), a required value takes effect when it is at least as strict as the value in
// effect without it, a forbidden value when a value at least as strict stays allowed, and the rest is accepted, not
// applied, and named. A request that contradicts what takes effect is refused with SEMANTIC_POLICY_OPTION
// (resolveRunOptions), and a policy that forbids an option's default without naming the value to use cannot be applied.
//
// The same function reads it for the server and for the CLI: from the policy folder of a governed use (the folder
// JGATES_POLICY_DIR names, the one modeOf reports), and otherwise from the folder the review's configuration is read
// from (a CI policy given as configDir, or the workspace itself).
import path from "node:path";
import type { ConfigLoadResult } from "../config/load/index.js";
import { modeOf, POLICY_DIR_ENV } from "./mode.js";
import { loadPolicyConfig } from "./index.js";

export interface SemanticPolicy {
  options: Record<string, { require?: string; forbid?: string[] }>;
  /** The policy file when it exists but cannot be read or parsed: its rules are unknown, so no review starts. */
  unreadable?: string;
}

const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
/** A value as written; a value that is not a string is kept in its JSON form, so the resolver names it as invalid. */
const text = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

/** The run option rules of a loaded configuration (null when its policy says nothing about them). */
export function readSemanticPolicy(config: ConfigLoadResult): SemanticPolicy | null {
  const loaded = config.byKind.policy;
  // A policy can only make a review stricter: one that exists and cannot be read is never read as "no rules".
  if (loaded && loaded.value === undefined) return { options: {}, unreadable: loaded.file };
  const doc = loaded?.value;
  const semantic = isRec(doc) ? doc.semantic : undefined;
  const options = isRec(semantic) ? semantic.options : undefined;
  if (!isRec(options)) return null;
  const out: SemanticPolicy["options"] = {};
  for (const [id, rule] of Object.entries(options)) {
    if (!isRec(rule)) {
      // A rule that is not a mapping is kept as a requirement nobody can meet: the run is refused with the reason.
      out[id] = { require: text(rule) };
      continue;
    }
    out[id] = {
      ...(rule.require !== undefined && rule.require !== null ? { require: text(rule.require) } : {}),
      ...(rule.forbid !== undefined && rule.forbid !== null ? { forbid: (Array.isArray(rule.forbid) ? rule.forbid : [rule.forbid]).map(text) } : {}),
    };
  }
  return Object.keys(out).length > 0 ? { options: out } : null;
}

/** The folder whose policy governs the run options of a review of `workspacePath`. */
export function semanticPolicyDir(workspacePath: string, configDir: string | null | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (modeOf(env).mode === "governed") return path.resolve(String(env[POLICY_DIR_ENV]).trim());
  return path.resolve(configDir ?? workspacePath);
}

/** The run option rules that apply to a review of `workspacePath` (see semanticPolicyDir). */
export function semanticPolicyFor(workspacePath: string, configDir: string | null | undefined, env: NodeJS.ProcessEnv = process.env): SemanticPolicy | null {
  return readSemanticPolicy(loadPolicyConfig(semanticPolicyDir(workspacePath, configDir, env), workspacePath));
}
