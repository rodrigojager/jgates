// Incorporation of a regression proposal into the project, the only way a model-proposed test becomes a Quality check.
// It needs the explicit approval (`jgates regressions incorporate <run>/<id> --approve`) and a fresh validation: the test
// runs in a container of the tools image (runner.ts) against an isolated copy of the current working tree, built in the
// data folder, and must reach the verdict its preview showed (pass or fail; a test that cannot load is refused). Then,
// and only then, it applies the change set of the preview (core/regressions/adopt.ts) as one transaction (below):
//
//   .jgates/regressions/<file>                 the test, byte for byte as validated (its sha256 is recorded)
//   .jgates/regressions/manifest.json          every incorporated regression with its provenance and validation
//   .jgates/regressions/run.mjs                the runner Quality executes (no model, no network; checks the sha256)
//   .jgates/regressions/evidence.schema.json   the evidence contract of the check (generic-command json-file)
//   .jgates/templates/jgates-regressions.yml   one generic-command check per regression (capability unit)
//   jgates.yml                                 the template entry (activation always), added once
//
// Nothing is ever written to JGates' shipped packs or built-in templates: an incorporated regression belongs to the
// project that approved it. A later Quality run executes it like any other deterministic check, with no provider call.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { modeOf } from "../policy/mode.js";
import { resolveHome } from "../home/index.js";
import { contentHash, workspaceId } from "../ids/index.js";
import { safeRead, safeStat } from "../semantic-scope/safe-read.js";
import { planAdoption, type AdoptionRefusal, type ChangeSet } from "./adopt.js";
import { removeFixture, workspaceFiles, writeFixture } from "./fixture.js";
import { REGRESSIONS_DIR, findProposal, sha256, type ListedProposal, type TestProposal } from "./proposals.js";
import { appendAttempt, placementOf, treeManifest, type AttemptOrigin, type DefectClaim, type NewAttempt, type TestAttempt, type TreeRole } from "./observations.js";
import { dependencyMountPoints, notRunTest, recipeFor, runTestFile, testEnvironment, type TestRun } from "./runner.js";
import type { ContainerCeiling } from "../runner/budgets.js";
import type { ValidationTree } from "./validation-run.js";

export const MANIFEST_FILE = `${REGRESSIONS_DIR}/manifest.json`;
export const RUNNER_FILE = `${REGRESSIONS_DIR}/run.mjs`;
export const EVIDENCE_SCHEMA_FILE = `${REGRESSIONS_DIR}/evidence.schema.json`;
export const TEMPLATE_ID = "jgates-regressions";
export const TEMPLATE_FILE = `.jgates/templates/${TEMPLATE_ID}.yml`;
export const ROOT_CONFIG = "jgates.yml";
export const REGRESSION_CAPABILITY = "unit";

/** Where the validation ran: a container of the tools image, natively inside the image, or nowhere (with the reason code). */
export interface ValidationRuntime {
  ok: boolean;
  mode: "container" | "in-image" | null;
  /** The tools image id (container mode). */
  image: string | null;
  /** The reason code when it could not run (ENGINE_NOT_INSTALLED, ENGINE_STOPPED, IMAGE_MISSING...). */
  code: string | null;
  reason: string | null;
  /** Whether the workspace's dependency volume was mounted (false: not prepared). */
  dependencies: boolean;
}

export interface ValidationRecord {
  executedAt: string;
  runtime: ValidationRuntime;
  /** Files of the working tree copied into the isolated fixture. */
  fixtureFiles: number;
  run: TestRun;
  /** The test reached a verdict (passed or failed) in its container. */
  usable: boolean;
  /** The attempt this validation appended to the observations of the proposal's run (observations.ts): its labels derive from it. */
  attempt: TestAttempt;
}

/** What asks for a validation, recorded with its attempt: a claim about the tree is the asker's, never guessed. */
export interface ValidationAsk {
  origin?: AttemptOrigin;
  claim?: DefectClaim | null;
  role?: TreeRole;
  commit?: string | null;
  occurrence?: string | null;
  /** The run folder whose observations receive the attempt (default: the proposal's own run). */
  runDir?: string;
}

/** The reason code of an attempt a cancellation stopped before its test could run. */
export const VALIDATION_CANCELLED = "VALIDATION_CANCELLED";

/** The phases of one validation: the tree and its copy, the test, the removal of the copy. */
export type ValidationPhase = "prepare" | "test" | "teardown";

/** What a validation can be given instead of its defaults: where tests run, how one runs, and a call at each phase. */
export interface ValidationSeams {
  environment?: typeof testEnvironment;
  runTest?: typeof runTestFile;
  onPhase?: (phase: ValidationPhase, ref: string) => void;
}

export interface ValidateProposalOptions extends ValidationSeams {
  workDir: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => Date;
  signal?: AbortSignal;
  ask?: ValidationAsk;
  /** The tree the test runs on (validation-run.ts); otherwise the current working tree. One that could not be built is a skip. */
  tree?: ValidationTree;
  /** When the test must have ended (epoch ms): its time limit never goes past it. */
  deadlineAt?: number;
  /** Why the validation must stop before its next phase (a cancellation, the deadline), or null to go on. */
  stopped?: () => { code: string; reason: string } | null;
  /** The memory and process ceiling the execution budgets set. */
  ceiling?: ContainerCeiling;
}

export interface IncorporatedRegression {
  /** The Quality check (tool instance) that runs it. */
  tool: string;
  file: string;
  runner: TestProposal["runner"];
  sha256: string;
  title: string;
  rationale: string;
  origin: TestProposal["origin"] & { proposal: string };
  /** What the proposing method observed itself (null: it never executed the test). */
  proposalExecution: Record<string, unknown> | null;
  validation: Omit<ValidationRecord, "run" | "attempt"> & { attemptId: string; outcome: TestRun["outcome"]; tests: TestRun["tests"]; exitCode: number | null; container: TestRun["container"] };
  incorporatedAt: string;
  approval: { explicit: true; command: string };
}

export interface RegressionManifest {
  schemaVersion: 1;
  kind: "jgates-regressions";
  regressions: IncorporatedRegression[];
}

const abs = (workspacePath: string, rel: string): string => path.join(workspacePath, ...rel.split("/"));

export function readManifest(workspacePath: string): RegressionManifest {
  try {
    const doc = JSON.parse(fs.readFileSync(abs(workspacePath, MANIFEST_FILE), "utf8")) as Partial<RegressionManifest>;
    if (Array.isArray(doc.regressions)) return { schemaVersion: 1, kind: "jgates-regressions", regressions: doc.regressions };
  } catch {
    // No manifest yet.
  }
  return { schemaVersion: 1, kind: "jgates-regressions", regressions: [] };
}

/** The Quality check name of a proposal (stable: the same proposal always maps to the same check). */
export const regressionTool = (ref: string): string => `regression-${contentHash({ ref }).replace(/^sha256:/, "").slice(0, 10)}`;

/**
 * Runs a proposal's test in a container of the tools image against an isolated copy of a tree (the one `tree` gives,
 * otherwise the current working tree), built under `workDir` (the project is never mounted and nothing is written in
 * it). Every validation appends one attempt to the observations of the proposal's run (or of `ask.runDir`) and returns
 * it: a validation that could not run (no tree, no engine, a cancellation, no time left) is recorded as skipped, with
 * its reason. Without an ask the attempt is a person's request with no claim. The copy is removed on every exit.
 */
export async function validateProposal(workspacePath: string, listed: ListedProposal, options: ValidateProposalOptions): Promise<ValidationRecord> {
  const env = options.env ?? process.env;
  const executedAt = (options.now ?? (() => new Date()))().toISOString();
  const rel = `${REGRESSIONS_DIR}/${listed.proposal.file}`;
  const ask = options.ask ?? {};
  const record = (runtime: ValidationRuntime, fixtureFiles: number, run: TestRun, manifest: string, skipped: TestAttempt["skipped"]): ValidationRecord => {
    const fields: NewAttempt = {
      at: executedAt,
      proposal: listed.ref,
      occurrence: ask.occurrence ?? listed.proposal.origin.occurrence,
      digest: listed.proposal.sha256,
      adaptedFrom: null,
      tree: { role: ask.role ?? "target", commit: ask.commit ?? null, manifest },
      claim: ask.claim ?? null,
      recipe: recipe?.id ?? (listed.proposal.runner === "pytest" ? "pytest" : "node:test"),
      ...placementOf(run),
      run,
      origin: ask.origin ?? "request",
      skipped,
    };
    const attemptId = appendAttempt(ask.runDir ?? listed.runDir, fields);
    const usable = run.executed && (run.outcome === "passed" || run.outcome === "failed");
    return { executedAt, runtime, fixtureFiles, run, usable, attempt: { ...fields, schemaVersion: 1, attemptId } };
  };
  const notRun = (runtime: ValidationRuntime, reason: string, code: string): ValidationRecord => record(runtime, 0, notRunTest(rel, reason, runtime.code), "", { code, reason });
  const recipe = recipeFor(rel, listed.proposal.runner);
  const nowhere = (code: string | null, reason: string): ValidationRuntime => ({ ok: false, mode: null, image: null, code, reason, dependencies: false });
  if (!recipe) return notRun(nowhere(null, `no test runner runs ${rel}`), `no test runner runs ${rel} (runner ${String(listed.proposal.runner)})`, "TEST_RUNNER_NOT_SUPPORTED");
  if (options.tree && !options.tree.ok) return notRun(nowhere(null, options.tree.reason), options.tree.reason, options.tree.code);
  const stop = (): { code: string; reason: string } | null =>
    options.stopped?.() ?? (options.signal?.aborted ? { code: VALIDATION_CANCELLED, reason: "the validation was cancelled before its test could run" } : null);
  const prepared = await (options.environment ?? testEnvironment)({ env, home: options.home ?? resolveHome({ env }), workspace: workspaceId(workspacePath), run: listed.runId });
  if (!prepared.ok) return notRun(nowhere(prepared.code, prepared.reason), prepared.reason, prepared.code);
  const { environment } = prepared;
  const mountPoints = dependencyMountPoints(environment, recipe);
  const runtime: ValidationRuntime = { ok: true, mode: environment.runtime.mode, image: environment.runtime.mode === "container" ? environment.runtime.image : null, code: null, reason: null, dependencies: mountPoints.length > 0 };
  const before = stop();
  if (before) return notRun(runtime, before.reason, before.code);
  const tree = options.tree?.ok ? { files: options.tree.files } : workspaceFiles(workspacePath, env);
  if ("problem" in tree) return notRun(runtime, tree.problem, "WORKSPACE_COPY_UNAVAILABLE");
  const files = [...tree.files.filter((f) => f.path !== rel), { path: rel, content: listed.proposal.content }];
  const dir = path.join(options.workDir, `validate-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`);
  try {
    const fixture = writeFixture(dir, files, { mountPoints });
    // The copy took time: a cancellation or the deadline met meanwhile stops here, before anything runs.
    const copied = stop();
    if (copied) return notRun(runtime, copied.reason, copied.code);
    options.onPhase?.("test", listed.ref);
    const run = await (options.runTest ?? runTestFile)(environment, fixture, rel, {
      recipe,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.deadlineAt !== undefined ? { deadlineAt: options.deadlineAt } : {}),
      ...(options.ceiling ? { ceiling: options.ceiling } : {}),
    });
    return record(runtime, fixture.files, run, treeManifest(files), null);
  } finally {
    // The teardown is not cancellable: whatever happened, the copy is removed.
    try {
      options.onPhase?.("teardown", listed.ref);
    } finally {
      removeFixture(dir);
    }
  }
}

/** The self-contained runner Quality executes for every incorporated regression (rewritten at each incorporation). */
export function runnerScript(): string {
  return `// Generated by JGates (jgates regressions incorporate); rewritten at each incorporation. It runs one incorporated
// regression test (node:test, or pytest for a reproducer of a Python finding) and writes the evidence of the Quality check: no model is called, the test may not write
// files, use the network or start processes, and a test file whose sha256 differs from the approved one fails.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const workspace = path.resolve(here, "..", "..");
const [tool, outDir] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(path.join(here, "manifest.json"), "utf8"));
const entry = (manifest.regressions ?? []).find((r) => r.tool === tool);
fs.mkdirSync(outDir, { recursive: true });
const write = (doc) => fs.writeFileSync(path.join(outDir, "evidence.json"), JSON.stringify(doc, null, 2) + "\\n");
if (!entry) {
  write({ ok: false, tool, reason: "not in manifest.json", modelCalls: 0 });
  console.error("regression " + tool + " is not in .jgates/regressions/manifest.json");
  process.exit(1);
}
const file = path.join(here, entry.file);
const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/\\r\\n/g, "\\n") : "";
const sha = crypto.createHash("sha256").update(text).digest("hex");
const pytest = entry.runner === "pytest";
const env = pytest ? { PYTHONDONTWRITEBYTECODE: "1", PYTHONUNBUFFERED: "1", NO_COLOR: "1", PYTHONPATH: ["src", "."].map((p) => path.join(workspace, p)).join(path.delimiter) } : { NODE_ENV: "test", NO_COLOR: "1" };
for (const k of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "windir", "TEMP", "TMP", "TMPDIR", "LANG"]) if (process.env[k] !== undefined) env[k] = process.env[k];
let permission = false;
let command = process.execPath;
let args = [];
if (pytest) {
  // A pytest regression: the project's own virtual environment, when it has one, provides its packages.
  for (const venv of [".venv"]) {
    const lib = path.join(workspace, venv, "lib");
    if (!fs.existsSync(lib)) continue;
    for (const py of fs.readdirSync(lib)) if (/^python/.test(py) && fs.existsSync(path.join(lib, py, "site-packages"))) env.PYTHONPATH += path.delimiter + path.join(lib, py, "site-packages");
  }
  command = "pytest";
  args = ["-p", "no:cacheprovider", "-q", "--no-header", "-rfE", "--color=no", "--tb=short", file];
} else {
  const read = [workspace];
  const nm = path.join(workspace, "node_modules");
  if (fs.existsSync(nm)) read.push(fs.realpathSync(nm));
  permission = spawnSync(process.execPath, ["--permission", "-e", "0"], { windowsHide: true }).status === 0;
  args = [...(permission ? ["--permission", ...read.map((r) => "--allow-fs-read=" + path.join(r, "*"))] : []), "--test-reporter=tap", file];
}
const r = sha === entry.sha256 ? spawnSync(command, args, { cwd: workspace, env, encoding: "utf8", timeout: 120000, killSignal: "SIGKILL", windowsHide: true }) : null;
const num = (name) => {
  const m = r ? new RegExp("^# " + name + " (\\\\d+)\\\\s*$", "m").exec(r.stdout ?? "") : null;
  return m ? Number(m[1]) : null;
};
const pyCount = (name) => {
  const line = r ? ((r.stdout ?? "").split(/\\r?\\n/).reverse().find((l) => / in \\d+(\\.\\d+)?s\\b/.test(l)) ?? "") : "";
  const m = new RegExp("(\\\\d+) " + name + "\\\\b").exec(line);
  return m ? Number(m[1]) : 0;
};
const tests = pytest
  ? (() => {
      const pass = pyCount("passed");
      const fail = pyCount("failed") + pyCount("errors?");
      return pass + fail > 0 ? { total: pass + fail, pass, fail } : null;
    })()
  : num("tests") === null
    ? null
    : { total: num("tests"), pass: num("pass") ?? 0, fail: num("fail") ?? 0 };
const ok = !!r && r.status === 0 && !!tests && tests.total > 0 && tests.fail === 0;
write({
  ok,
  tool,
  file: entry.file,
  title: entry.title,
  sha256: sha,
  expectedSha256: entry.sha256,
  sha256Matches: sha === entry.sha256,
  exitCode: r ? r.status : null,
  tests,
  sandboxed: permission,
  provenance: { ...entry.origin, incorporatedAt: entry.incorporatedAt },
  modelCalls: 0,
});
if (r) {
  process.stdout.write(r.stdout ?? "");
  process.stderr.write(r.stderr ?? "");
} else console.error("the test file changed since it was approved (sha256 " + sha + ", approved " + entry.sha256 + ")");
process.exit(ok ? 0 : 1);
`;
}

export const evidenceSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "JGates incorporated regression: evidence of one run",
  type: "object",
  required: ["ok", "tool", "sha256Matches", "tests", "modelCalls"],
  properties: {
    ok: { const: true },
    tool: { type: "string" },
    sha256Matches: { const: true },
    tests: { type: "object", required: ["total", "fail"], properties: { total: { type: "integer", minimum: 1 }, fail: { const: 0 } } },
    modelCalls: { const: 0 },
  },
};

/** The project template with one generic-command check per incorporated regression. */
export function templateText(manifest: RegressionManifest): string {
  const tools: Record<string, unknown> = {};
  for (const r of manifest.regressions) {
    tools[r.tool] = {
      adapter: "generic-command",
      enabled: true,
      capabilities: [REGRESSION_CAPABILITY],
      command: "node",
      args: [RUNNER_FILE, r.tool, "{outputDir}"],
      config: {
        effects: { readsCode: true, writesOutputs: true, mayChangeCode: false, executesProjectCode: true, usesNetwork: false },
        evidence: { kind: "json-file", file: "evidence.json", schema: EVIDENCE_SCHEMA_FILE },
        limitations: [
          `Generated regression ${r.file}: proposed by the Semantic run ${r.origin.runId} (${r.origin.method}, ${r.origin.proposal}), validated and incorporated ${r.incorporatedAt} by explicit approval; it runs without any model call.`,
        ],
      },
    };
  }
  const header = "# Generated by `jgates regressions incorporate`: one deterministic check per incorporated regression\n# (.jgates/regressions/manifest.json holds their provenance). Edit through that command.\n";
  return header + stringify({ schemaVersion: 1, id: TEMPLATE_ID, config: { tools } });
}

// ---- the adoption transaction -----------------------------------------------------------------------------------------
//
// An adoption applies the change set its preview showed (adopt.ts) under a lock file of the workspace. Every content is
// first written to a temporary file beside its target, the set is recorded in a journal, and the files are renamed in
// the order of the change set: the test, the runner, the schema and the manifest first, the template and jgates.yml
// last, so Quality reads the check only once everything it reads exists. A failure before the last rename leaves files
// Quality does not read, and the journal names them: the adoption that failed undoes them at once, and one a crash
// interrupted is undone by recoverAdoption before the next adoption or preview. The guarantee is that an interrupted
// adoption is undone, not that several files change in one instant.

/** The record of an adoption in progress: what recovery restores. */
export const ADOPTION_JOURNAL = `${REGRESSIONS_DIR}/.adoption-journal.json`;
/** The lock that makes adoptions of one workspace one at a time. */
export const ADOPTION_LOCK = `${REGRESSIONS_DIR}/.adoption.lock`;
/** The notice code of a recovery: an interrupted adoption was undone. */
export const ADOPTION_RECOVERED = "ADOPTION_RECOVERED";

/** What a recovery did: the files it put back as they were before, and those it left because someone changed them since. */
export interface AdoptionRecovery {
  code: typeof ADOPTION_RECOVERED;
  /** The proposal of the interrupted adoption. */
  ref: string;
  restored: string[];
  kept: string[];
}

interface JournalEntry {
  path: string;
  /** The SHA-256 the target had (null: it did not exist) and its bytes in base64, to restore it. */
  before: string | null;
  beforeContent: string | null;
  after: string;
  /** The temporary file beside the target. */
  temp: string;
}

interface AdoptionJournal {
  schemaVersion: 1;
  kind: "jgates-adoption-journal";
  ref: string;
  entries: JournalEntry[];
  /** Folders the adoption created (outermost first): removed again when they are empty. */
  createdDirs: string[];
}

/** The largest target an adoption reads. */
const MAX_TARGET_BYTES = 16 * 1024 * 1024;

/** The bytes of a target as it is now: null when it does not exist; "unsafe" when it is a link or not a plain file. */
function currentBytes(workspacePath: string, rel: string): Buffer | null | "unsafe" {
  const read = safeRead(workspacePath, rel, MAX_TARGET_BYTES);
  if (read.ok) return read.content;
  return read.code === "MISSING" ? null : "unsafe";
}

/** Creates the folders of a workspace-relative folder that are missing, refusing one that is a link; the ones it created, outermost first. */
function ensureDirs(workspacePath: string, relDir: string): string[] | "unsafe" {
  const created: string[] = [];
  const parts = relDir.split("/").filter(Boolean);
  for (let i = 1; i <= parts.length; i += 1) {
    const rel = parts.slice(0, i).join("/");
    const stat = safeStat(workspacePath, rel);
    if (stat.kind === "directory") continue;
    if (stat.kind !== "missing") return "unsafe";
    fs.mkdirSync(abs(workspacePath, rel));
    created.push(rel);
  }
  return created;
}

/** Removes the folders given when they are empty, innermost first. */
function removeEmptyDirs(workspacePath: string, dirs: readonly string[]): void {
  for (const rel of [...dirs].sort((a, b) => b.length - a.length)) {
    try {
      fs.rmdirSync(abs(workspacePath, rel));
    } catch {
      // Not empty (or gone): it stays.
    }
  }
}

interface HeldLock {
  release(): void;
  /** Folders the lock created, removed on release when empty (an adoption that wrote nothing leaves no trace). */
  createdDirs: string[];
}

/** True when the process that wrote a lock is gone (on this machine); a lock of another machine is never taken over. */
function lockIsStale(file: string): boolean {
  try {
    const holder = JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: unknown; host?: unknown };
    if (holder.host !== os.hostname() || typeof holder.pid !== "number") return false;
    try {
      process.kill(holder.pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  } catch {
    // A lock that cannot be read was cut short by a crash while it was written; an old one is stale.
    try {
      return Date.now() - fs.statSync(file).mtimeMs > 60_000;
    } catch {
      return true;
    }
  }
}

/** Takes the adoption lock of the workspace: busy while a live process holds it, unsafe when its folder is a link. */
function acquireLock(workspacePath: string): { ok: true; lock: HeldLock } | { ok: false; code: "ADOPTION_BUSY" | "TARGET_NOT_A_FILE"; detail: string } {
  const createdDirs = ensureDirs(workspacePath, REGRESSIONS_DIR);
  if (createdDirs === "unsafe") return { ok: false, code: "TARGET_NOT_A_FILE", detail: REGRESSIONS_DIR };
  const file = abs(workspacePath, ADOPTION_LOCK);
  const body = JSON.stringify({ pid: process.pid, host: os.hostname(), at: new Date().toISOString() });
  for (let tries = 0; tries < 2; tries += 1) {
    try {
      const fd = fs.openSync(file, "wx");
      try {
        fs.writeSync(fd, body);
      } finally {
        fs.closeSync(fd);
      }
      const lock: HeldLock = {
        createdDirs,
        release() {
          fs.rmSync(file, { force: true });
          removeEmptyDirs(workspacePath, lock.createdDirs);
        },
      };
      return { ok: true, lock };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !lockIsStale(file)) break;
      fs.rmSync(file, { force: true });
    }
  }
  removeEmptyDirs(workspacePath, createdDirs);
  return { ok: false, code: "ADOPTION_BUSY", detail: ADOPTION_LOCK };
}

/** Writes a file through a temporary file beside it and a rename. */
function writeAtomic(file: string, content: Buffer | string): void {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temp, content);
  fs.renameSync(temp, file);
}

function readJournal(workspacePath: string): AdoptionJournal | null | "damaged" {
  const read = safeRead(workspacePath, ADOPTION_JOURNAL, MAX_TARGET_BYTES * 4);
  if (!read.ok) return read.code === "MISSING" ? null : "damaged";
  try {
    const doc = JSON.parse(read.content.toString("utf8")) as AdoptionJournal;
    if (doc.kind !== "jgates-adoption-journal" || !Array.isArray(doc.entries)) return "damaged";
    return doc;
  } catch {
    return "damaged";
  }
}

/** A journal path is one the transaction wrote: workspace-relative, inside it, no backslash. */
const safeRel = (rel: unknown): rel is string => typeof rel === "string" && rel !== "" && !rel.includes("\\") && !path.posix.isAbsolute(rel) && !rel.split("/").includes("..");

/**
 * Undoes the adoption the journal records, with the lock held: every file it names goes back to its content before the
 * adoption when it still holds what the adoption wrote (a file someone changed since is kept and reported), every
 * temporary file is removed, then the folders it created when they are empty, then the journal. Null without a journal.
 */
function recoverHeld(workspacePath: string, lock: HeldLock): AdoptionRecovery | null {
  const journal = readJournal(workspacePath);
  if (journal === null) return null;
  const restored: string[] = [];
  const kept: string[] = [];
  if (journal !== "damaged") {
    for (const entry of journal.entries) {
      if (!safeRel(entry.path) || !safeRel(entry.temp)) continue;
      fs.rmSync(abs(workspacePath, entry.temp), { force: true });
      const now = currentBytes(workspacePath, entry.path);
      if (now === "unsafe") {
        kept.push(entry.path);
        continue;
      }
      const nowHash = now === null ? null : sha256(now);
      if (nowHash === entry.before) continue;
      if (nowHash !== entry.after) {
        kept.push(entry.path);
        continue;
      }
      if (entry.before === null) fs.rmSync(abs(workspacePath, entry.path), { force: true });
      else writeAtomic(abs(workspacePath, entry.path), Buffer.from(entry.beforeContent ?? "", "base64"));
      restored.push(entry.path);
    }
    lock.createdDirs.push(...(journal.createdDirs ?? []).filter(safeRel));
  }
  fs.rmSync(abs(workspacePath, ADOPTION_JOURNAL), { force: true });
  return { code: ADOPTION_RECOVERED, ref: journal === "damaged" ? "-" : String(journal.ref), restored, kept };
}

/**
 * Undoes an adoption a crash interrupted: run before any adoption and before a preview. Nothing happens without a
 * journal, nor while a live process holds the lock (its adoption is still going). Reports ADOPTION_RECOVERED.
 */
export function recoverAdoption(workspacePath: string): AdoptionRecovery | null {
  if (safeStat(workspacePath, ADOPTION_JOURNAL).kind === "missing") return null;
  const held = acquireLock(workspacePath);
  if (!held.ok) return null;
  try {
    return recoverHeld(workspacePath, held.lock);
  } finally {
    held.lock.release();
  }
}

class StaleTarget extends Error {
  constructor(readonly target: string) {
    super(target);
  }
}

/** Seams of the transaction for its tests: called after each rename (a throw is a write failure, an exit is a crash). */
export interface AdoptionSeams {
  afterRename?: (rel: string, index: number) => void;
}

/** Applies a change set with its contents: refused when a target is no longer what the change set was computed on. */
function applyChangeSet(workspacePath: string, ref: string, changeSet: ChangeSet, contents: Record<string, string>, lock: HeldLock, seams: AdoptionSeams): { ok: true } | { ok: false; code: "ADOPTION_STALE" | "TARGET_NOT_A_FILE" | "ADOPTION_FAILED"; detail: string; recovered: AdoptionRecovery | null } {
  const beforeOf = new Map<string, Buffer | null>();
  for (const change of changeSet.changes) {
    const now = currentBytes(workspacePath, change.path);
    if (now === "unsafe") return { ok: false, code: "TARGET_NOT_A_FILE", detail: change.path, recovered: null };
    if ((now === null ? null : sha256(now)) !== change.before || contents[change.path] === undefined) return { ok: false, code: "ADOPTION_STALE", detail: change.path, recovered: null };
    beforeOf.set(change.path, now);
  }
  const nonce = crypto.randomBytes(4).toString("hex");
  const journal: AdoptionJournal = { schemaVersion: 1, kind: "jgates-adoption-journal", ref, entries: [], createdDirs: [] };
  try {
    for (const change of changeSet.changes) {
      const dir = path.posix.dirname(change.path);
      const created = dir === "." ? [] : ensureDirs(workspacePath, dir);
      if (created === "unsafe") {
        lock.createdDirs.push(...journal.createdDirs);
        return { ok: false, code: "TARGET_NOT_A_FILE", detail: dir, recovered: null };
      }
      journal.createdDirs.push(...created);
      const before = beforeOf.get(change.path) ?? null;
      journal.entries.push({ path: change.path, before: change.before, beforeContent: before === null ? null : before.toString("base64"), after: change.after, temp: `${dir === "." ? "" : `${dir}/`}.${path.posix.basename(change.path)}.adopt-${nonce}.tmp` });
    }
    // The journal before any temporary file: whatever exists of this adoption, the journal names it.
    writeAtomic(abs(workspacePath, ADOPTION_JOURNAL), `${JSON.stringify(journal, null, 2)}\n`);
    for (const entry of journal.entries) fs.writeFileSync(abs(workspacePath, entry.temp), contents[entry.path] ?? "", { flag: "wx" });
    journal.entries.forEach((entry, index) => {
      // A target changed since the check above (an editor saved it): stop before it is replaced.
      const now = currentBytes(workspacePath, entry.path);
      if (now === "unsafe" || (now === null ? null : sha256(now)) !== entry.before) throw new StaleTarget(entry.path);
      fs.renameSync(abs(workspacePath, entry.temp), abs(workspacePath, entry.path));
      seams.afterRename?.(entry.path, index);
    });
    fs.rmSync(abs(workspacePath, ADOPTION_JOURNAL), { force: true });
    return { ok: true };
  } catch (error) {
    const recovered = recoverHeld(workspacePath, lock);
    lock.createdDirs.push(...journal.createdDirs);
    if (error instanceof StaleTarget) return { ok: false, code: "ADOPTION_STALE", detail: error.target, recovered };
    return { ok: false, code: "ADOPTION_FAILED", detail: error instanceof Error ? error.message : String(error), recovered };
  }
}

export type IncorporateCode =
  | AdoptionRefusal
  | "APPROVAL_REQUIRED"
  | "GOVERNED_LOCKED"
  | "ADOPTION_BUSY"
  | "ADOPTION_STALE"
  | "ADOPTION_FAILED"
  | "VALIDATION_NOT_EXECUTED"
  | "VALIDATION_UNUSABLE";

export type IncorporateResult =
  | {
      ok: true;
      regression: IncorporatedRegression;
      /** The files written, in the order they were renamed. */
      files: string[];
      /** The resulting diff (masked): the change set the preview showed, now applied. */
      diff: string;
      /** The fresh validation of the current working tree that gated the write. */
      validation: ValidationRecord;
      recovered: AdoptionRecovery | null;
    }
  | { ok: false; code: IncorporateCode; detail: string; validation?: ValidationRecord; recovered: AdoptionRecovery | null };

export interface IncorporateOptions {
  workspacePath: string;
  home: string;
  workspaceId: string;
  ref: string;
  /** The explicit approval; without it nothing is looked up, executed or written. */
  approve: boolean;
  /** The token of the preview a person approved: a change set that no longer matches it is refused with ADOPTION_STALE. */
  token?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** Stops the fresh validation: nothing is then written. */
  signal?: AbortSignal;
  /** Where the fresh validation runs and how (its tests replace the container). */
  validation?: ValidationSeams;
  seams?: AdoptionSeams;
}

/**
 * Adopts a proposal into Quality, as one transaction: the explicit approval, then under the workspace's lock the
 * recovery of an interrupted adoption, the change set planned again on the project as it is (refused with
 * ADOPTION_STALE when the preview's token no longer matches it), a fresh validation of the test on the current working
 * tree in a container (it must reach the verdict the preview showed), and the change set applied. A governed use
 * refuses the write as it refuses any write of the project configuration.
 */
export async function incorporateProposal(options: IncorporateOptions): Promise<IncorporateResult> {
  const { workspacePath, ref } = options;
  const env = options.env ?? process.env;
  if (!options.approve) return { ok: false, code: "APPROVAL_REQUIRED", detail: ref, recovered: null };
  if (modeOf(env).mode === "governed") return { ok: false, code: "GOVERNED_LOCKED", detail: modeOf(env).governed?.policy ?? "-", recovered: null };
  const held = acquireLock(workspacePath);
  if (!held.ok) return { ok: false, code: held.code, detail: held.detail, recovered: null };
  const { lock } = held;
  try {
    const recovered = recoverHeld(workspacePath, lock);
    const planned = planAdoption({ home: options.home, workspaceId: options.workspaceId, workspacePath, ref, destination: "quality" });
    if (!planned.ok) return { ok: false, code: planned.code, detail: planned.detail, recovered };
    const { preview, contents } = planned.plan;
    if (options.token !== undefined && options.token !== preview.token) return { ok: false, code: "ADOPTION_STALE", detail: ref, recovered };
    const listed = findProposal(options.home, options.workspaceId, ref);
    if (!listed) return { ok: false, code: "PROPOSAL_NOT_FOUND", detail: ref, recovered };
    const workDir = path.join(options.home, "workspaces", options.workspaceId, "regressions", "work");
    const validation = await validateProposal(workspacePath, listed, { workDir, home: options.home, env, ...(options.now ? { now: options.now } : {}), ...(options.signal ? { signal: options.signal } : {}), ...(options.validation ?? {}) });
    if (!validation.run.executed) return { ok: false, code: "VALIDATION_NOT_EXECUTED", detail: validation.run.reason ?? "-", validation, recovered };
    if (!validation.usable) return { ok: false, code: "VALIDATION_UNUSABLE", detail: validation.run.reason ?? validation.run.outcome, validation, recovered };
    // The person accepted the warnings of the verdict the preview showed: a different verdict now needs a new preview.
    if (validation.run.outcome !== preview.attempt?.run.outcome) return { ok: false, code: "ADOPTION_STALE", detail: validation.run.outcome, validation, recovered };
    const applied = applyChangeSet(workspacePath, ref, preview.changeSet, contents, lock, options.seams ?? {});
    if (!applied.ok) return { ok: false, code: applied.code, detail: applied.detail, validation, recovered: applied.recovered ?? recovered };
    const manifest = JSON.parse(contents[MANIFEST_FILE] ?? "{}") as RegressionManifest;
    const regression = manifest.regressions.find((r) => r.tool === regressionTool(ref)) as IncorporatedRegression;
    return { ok: true, regression, files: preview.changeSet.changes.map((c) => c.path), diff: preview.diff, validation, recovered };
  } finally {
    lock.release();
  }
}

/** The manifest of the project as it is: none, its regressions, or damaged (never read as empty). */
export function manifestState(workspacePath: string): { state: "absent" | "ok"; manifest: RegressionManifest } | { state: "damaged"; manifest: null } {
  const read = safeRead(workspacePath, MANIFEST_FILE, MAX_TARGET_BYTES);
  if (!read.ok) return read.code === "MISSING" ? { state: "absent", manifest: { schemaVersion: 1, kind: "jgates-regressions", regressions: [] } } : { state: "damaged", manifest: null };
  try {
    const doc = JSON.parse(read.content.toString("utf8")) as { regressions?: unknown };
    const regressions = typeof doc === "object" && doc !== null && !Array.isArray(doc) ? doc.regressions : undefined;
    if (Array.isArray(regressions) && regressions.every((r) => typeof r === "object" && r !== null && typeof (r as { tool?: unknown }).tool === "string")) {
      return { state: "ok", manifest: { schemaVersion: 1, kind: "jgates-regressions", regressions: regressions as IncorporatedRegression[] } };
    }
  } catch {
    // Not JSON: damaged.
  }
  return { state: "damaged", manifest: null };
}

