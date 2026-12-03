// Which project files env-files reads, and what each one is (ADR-0032), from safe-anything v1.2.0's is_env and
// is_env_template: env files (.env, .env.*, *.env, .envrc), env templates (an env file whose name ends with example,
// sample, template, dist or defaults), the root ignore file, and the code files where a public build prefix can publish
// a secret (minified bundles are built output, not source). Names are matched with string operations, never with a
// regular expression built here.
import type { Classifier, FileKind } from "../../core/text-checks/index.js";

export const ENV_FILE_KINDS = ["env", "env-template", "root-ignore", "code"] as const;
export type EnvFileKind = (typeof ENV_FILE_KINDS)[number];

/** The endings of an env template's name: `.env.example`, `.env.local-example`, `prod.env.template`, `.env.defaults`. */
const TEMPLATE_SUFFIXES: readonly string[] = ["example", "sample", "template", "dist", "defaults"];
/** Minified bundles: built output, never the source that reads a public variable. */
const MINIFIED_SUFFIXES: readonly string[] = [".min.js", ".min.mjs", ".min.cjs"];
/** Code that reads environment variables a front-end build publishes (Next.js, Vite, Expo and the like). */
const CODE_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".vue", ".svelte", ".astro"]);

/** What an env-related file is, or null when env-files does not read it. */
export function envFileKind(rel: string): EnvFileKind | null {
  if (rel === ".gitignore") return "root-ignore";
  const name = rel.slice(rel.lastIndexOf("/") + 1);
  const lower = name.toLowerCase();
  const template = TEMPLATE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
  // `prod.env.example` is a template; `config.env.ts` is code, not an env file.
  if (name.startsWith(".env.") || (template && name.includes(".env."))) return template ? "env-template" : "env";
  if (name === ".env" || name === ".envrc" || name.endsWith(".env")) return "env";
  const dot = name.lastIndexOf(".");
  if (dot > 0 && CODE_EXTENSIONS.has(lower.slice(dot)) && !MINIFIED_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return "code";
  return null;
}

export function envFilesClassifier(): Classifier {
  return {
    classify: (rel: string): FileKind | null => envFileKind(rel),
    structured: () => null,
    enterFolder: () => true,
    // Only a real env file's rule asks whether Git ignores it (env-file); templates, the ignore file and code do not.
    gitKinds: ["env"],
  };
}
