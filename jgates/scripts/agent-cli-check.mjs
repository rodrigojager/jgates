// The release check of the agent CLIs: real reviews, with the real CLIs and their real logins, through the built
// JGates CLI. Every stand-in test passes while a real CLI reads nothing (a sandbox that is off, a prompt its tools
// cannot follow, a login in the wrong folder): only a real run shows it. Run it before every release that touches how
// a review starts or instructs an agent CLI; it spends a few model calls per CLI.
//
//   node scripts/agent-cli-check.mjs [--provider codex-cli,claude-code] [--require codex-cli] [--model codex-cli=gpt-x]
//                                    [--method general-review,security-audit,insecure-defaults]
//                                    [--cli <path to dist/cli/main.js>]
//                                    [--out <file.json>] [--keep]
//
// For each provider it reviews a small project (written to a temporary folder) with each method and checks that the
// review is whole: it completed, every file the method examines was read, and no stage or dimension was left undone.
// The general review must also report the defect planted in that project, which only reading the code shows.
// A provider that is not installed or not logged in is reported as not checked, and fails the check when --require
// names it. The exit code is 0 only when nothing failed and at least one provider was checked.
//
// The reviews run with a temporary JGates data folder, so the workspace list and the history of the person are not
// touched; its agent-cli folder is a link to the real one, because that is where the logins a review uses live (the
// Codex login of JGates above all). Nothing is copied out of it.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PROVIDERS = ["codex-cli", "claude-code", "antigravity-cli", "opencode"];
const METHODS = ["general-review", "security-audit", "insecure-defaults"];
/** Plan blockers that mean "this CLI cannot be checked on this machine", not "the review is broken". */
const NOT_CHECKABLE = new Set(["SEMANTIC_AGENT_NOT_INSTALLED", "SEMANTIC_AGENT_NOT_LOGGED_IN"]);
/** Coverage gaps that mean work the method had to do was not done. */
const UNDONE = new Set(["NOT_EXAMINED", "STAGE_INCOMPLETE", "DIMENSION_PENDING", "NOT_VALIDATED"]);

const args = process.argv.slice(2);
const value = (name) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? (args[at + 1] ?? "") : null;
};
const list = (name, all) => {
  const given = value(name);
  if (given === null) return all;
  const items = given.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = items.filter((i) => !all.includes(i));
  if (unknown.length > 0) {
    console.error(`--${name}: unknown ${unknown.join(", ")} (known: ${all.join(", ")})`);
    process.exit(2);
  }
  return items;
};
const providers = list("provider", PROVIDERS);
const methods = list("method", METHODS);
const required = value("require") === null ? [] : list("require", PROVIDERS);
const models = new Map(args.flatMap((a, i) => (a === "--model" && /^[a-z-]+=.+/.test(args[i + 1] ?? "") ? [args[i + 1].split(/=(.*)/s).slice(0, 2)] : [])));
const cli = path.resolve(value("cli") ?? path.join(here, "..", "dist", "cli", "main.js"));
if (!fs.existsSync(cli)) {
  console.error(`The JGates CLI is not built (${cli}): run npm run build first, or pass --cli.`);
  process.exit(2);
}

/**
 * A small project with something in each area a review looks at: code, a test, a manifest and a document. It carries
 * one planted defect that only reading the code shows: total() adds the quantity where its own description and its
 * test multiply. A general review that does not report it did not read the code, whatever its coverage says.
 */
const PLANTED = "pricing/core.py";
const PROJECT = {
  "README.md": "# Pricing\n\nA small pricing helper and its command line.\n",
  "requirements.txt": "click==8.1.7\n",
  "pricing/__init__.py": "",
  "pricing/core.py": [
    "def total(items):",
    '    """The sum of price times quantity of every item."""',
    "    result = 0",
    "    for item in items:",
    '        result += item["price"] + item.get("quantity", 1)',
    "    return result",
    "",
  ].join("\n"),
  "pricing/cli.py": [
    "import json",
    "import sys",
    "",
    "from pricing.core import total",
    "",
    "",
    "def main(argv=None):",
    "    argv = sys.argv[1:] if argv is None else argv",
    "    with open(argv[0], encoding=\"utf-8\") as handle:",
    "        items = json.load(handle)",
    "    print(total(items))",
    "    return 0",
    "",
  ].join("\n"),
  "tests/test_core.py": ["from pricing.core import total", "", "", "def test_total():", '    assert total([{"price": 2, "quantity": 3}]) == 6', ""].join("\n"),
  // A configuration reader and a test named after it: the test is not configuration, and a review that counts it as
  // a configuration file it must examine and then finds it unread is the 0.5.2 incomplete insecure-defaults review.
  "pricing/config.py": ["import os", "", "", "def currency():", '    return os.environ.get("PRICING_CURRENCY") or None', ""].join("\n"),
  "tests/test_config.py": ["from pricing.config import currency", "", "", "def test_currency_absent(monkeypatch):", '    monkeypatch.delenv("PRICING_CURRENCY", raising=False)', "    assert currency() is None", ""].join("\n"),
};

// The data folder a review of this person uses, as the product itself resolves it.
const { resolveHome } = await import(pathToFileURL(path.join(path.dirname(cli), "..", "core", "home", "index.js")).href);
const real = resolveHome({ env: process.env });
const work = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-agent-check-"));
const home = path.join(work, "home");
const link = path.join(home, "agent-cli");
fs.mkdirSync(home, { recursive: true });

function jgates(cwd, commandArgs) {
  const r = spawnSync(process.execPath, [cli, ...commandArgs, "--json", "--locale", "en"], { cwd, env: { ...process.env, JGATES_HOME: home }, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  let doc = null;
  try {
    doc = JSON.parse(r.stdout);
  } catch {
    // Not JSON: reported below with what the process printed.
  }
  return { doc, exitCode: r.status, said: `${r.stderr ?? ""}`.trim().split(/\r?\n/).slice(-3).join(" | ") };
}

function writeProject(provider) {
  const dir = path.join(work, provider);
  for (const [rel, text] of Object.entries(PROJECT)) {
    const file = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const model = models.get(provider);
  fs.writeFileSync(path.join(dir, "jgates.yml"), ["extensions:", "  semantic-gate:", `    provider: ${provider}`, ...(model ? [`    model: ${model}`] : []), ""].join("\n"));
  const git = (...a) => spawnSync("git", ["-c", "user.name=jgates-check", "-c", "user.email=check@example.invalid", "-c", "core.autocrlf=false", ...a], { cwd: dir, encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  return dir;
}

/** Why a finished review is not whole (empty when it is). */
function problemsOf(result, method) {
  const outcome = result?.semanticRun?.outcome;
  const investigation = outcome?.investigation;
  if (!outcome || !investigation) return ["the run printed no review record"];
  const problems = [];
  if (outcome.state !== "completed") problems.push(`it ended ${outcome.state}: ${outcome.reason ?? "no reason given"}`);
  else if (investigation.complete !== true) problems.push(`it is incomplete: ${outcome.reason ?? "no reason given"}`);
  const coverage = investigation.coverage ?? {};
  if (!(coverage.examined > 0)) problems.push("no file was examined");
  const undone = (coverage.gaps ?? []).filter((g) => UNDONE.has(g.code));
  if (undone.length > 0) problems.push(`${undone.length} gap(s) of work left undone (${[...new Set(undone.map((g) => g.code))].join(", ")}): ${String(undone[0].path ?? undone[0].stage ?? undone[0].reason).slice(0, 160)}`);
  // A suggestion or nit the budget left unjudged never started its context: that is reported, not work left undone.
  const minor = new Set((coverage.gaps ?? []).filter((g) => g.code === "MINOR_NOT_VALIDATED").map((g) => g.candidate));
  const failed = (investigation.stages ?? []).flatMap((s) => (s.contexts ?? []).filter((c) => c.status !== "answered" && !(c.status === "budget" && minor.has(c.candidate))).map((c) => `${c.label} (${c.status})`));
  if (failed.length > 0) problems.push(`context(s) without an answer: ${failed.slice(0, 3).join(", ")}`);
  // Independent of the coverage the run reports: the planted defect is in the code, and only reading the code finds it.
  if (method === "general-review" && !(investigation.candidates ?? []).some((c) => c.path === PLANTED)) {
    problems.push(`the planted defect in ${PLANTED} was not reported: the agent did not read the code it says it reviewed`);
  }
  return problems;
}

const rows = [];
// Whatever an agent declares, the build under check must not make a test a configuration file the insecure-defaults
// method has to examine: 0.5.2 did with tests/test_config.py, and its review ended incomplete whenever the agent rightly
// left the test out. A real run shows that only when the model happens to leave it out, so the build is asked directly.
if (methods.includes("insecure-defaults")) {
  const { insecureDefaultsModule } = await import(pathToFileURL(path.join(path.dirname(cli), "..", "core", "semantic-modules", "insecure-defaults", "index.js")).href);
  const testFile = "tests/test_config.py";
  if (insecureDefaultsModule().inFocus({ path: testFile, readFile: () => PROJECT[testFile] }) !== false) {
    rows.push({ provider: "-", method: "insecure-defaults", state: "failed", why: `${testFile} is a subject the method must examine: a test is not configuration` });
  }
}
let linked = false;
try {
  if (!fs.existsSync(real)) throw new Error(`the JGates data folder was not found (${real}): the logins of the agent CLIs live in it`);
  fs.mkdirSync(path.join(real, "agent-cli"), { recursive: true });
  fs.symlinkSync(path.join(real, "agent-cli"), link, "junction");
  linked = true;
  for (const provider of providers) {
    const dir = writeProject(provider);
    for (const method of methods) {
      const row = { provider, method, model: models.get(provider) ?? null, state: "failed", why: "", calls: null, seconds: null, examined: null, subjects: null };
      rows.push(row);
      const planned = jgates(dir, ["semantic", "plan", "--method", method]);
      const plan = planned.doc?.plan ?? planned.doc;
      const blockers = plan?.blockers ?? [];
      if (!plan) {
        row.why = `the plan could not be read (exit ${planned.exitCode}): ${planned.said}`;
        continue;
      }
      if (blockers.some((b) => NOT_CHECKABLE.has(b.code))) {
        row.state = "not-checked";
        row.why = blockers.find((b) => NOT_CHECKABLE.has(b.code)).message;
        continue;
      }
      if (plan.ready !== true) {
        row.why = `the plan is blocked: ${blockers.map((b) => `${b.code}: ${b.message}`).join("; ").slice(0, 400)}`;
        continue;
      }
      console.error(`${provider} ${method}: running...`);
      const started = Date.now();
      const run = jgates(dir, ["semantic", "run", "--method", method]);
      row.seconds = Math.round((Date.now() - started) / 1000);
      const result = Array.isArray(run.doc?.runs) ? run.doc.runs[0] : run.doc;
      const outcome = result?.semanticRun?.outcome;
      row.calls = outcome?.calls ?? null;
      row.model = outcome?.model ?? row.model;
      row.examined = outcome?.investigation?.coverage?.examined ?? null;
      row.subjects = outcome?.investigation?.coverage?.subjects ?? null;
      const problems = result ? problemsOf(result, method) : [`the run printed no result (exit ${run.exitCode}): ${run.said}`];
      row.state = problems.length === 0 ? "ok" : "failed";
      row.why = problems.join(" ");
      if (problems.length > 0 && result?.runDir && fs.existsSync(result.runDir)) {
        // The logs of a failed run are what explains it: kept next to the report, outside the temporary data folder.
        const kept = path.join(path.dirname(path.resolve(value("out") ?? path.join(process.cwd(), "agent-cli-check.json"))), `agent-cli-check-${provider}-${method}`);
        fs.rmSync(kept, { recursive: true, force: true });
        fs.cpSync(result.runDir, kept, { recursive: true, filter: (src) => !src.includes(`${path.sep}work${path.sep}`) });
        row.runFolder = kept;
      }
    }
  }
} catch (error) {
  rows.push({ provider: "-", method: "-", state: "failed", why: error instanceof Error ? error.message : String(error) });
} finally {
  // The link is removed by itself, never followed: the real agent-cli folder stays as it is.
  if (linked) fs.rmdirSync(link);
  if (!args.includes("--keep")) fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  else console.error(`kept: ${work}`);
}

const checked = new Set(rows.filter((r) => r.state !== "not-checked").map((r) => r.provider));
for (const provider of required) {
  if (!checked.has(provider)) rows.push({ provider, method: "-", state: "failed", why: "required, and it could not be checked on this machine" });
}
const failed = rows.filter((r) => r.state === "failed");
const ok = failed.length === 0 && rows.some((r) => r.state === "ok");
for (const r of rows) {
  const detail = r.state === "ok" ? `${r.examined}/${r.subjects} file(s) examined, ${r.calls} call(s), ${r.seconds} s${r.model ? `, ${r.model}` : ""}` : r.why;
  console.log(`${r.state === "ok" ? "OK         " : r.state === "not-checked" ? "NOT CHECKED" : "FAILED     "} ${r.provider} ${r.method}: ${detail}${r.runFolder ? ` (run folder: ${r.runFolder})` : ""}`);
}
console.log(ok ? "agent CLI check: passed" : failed.length > 0 ? `agent CLI check: FAILED (${failed.length})` : "agent CLI check: FAILED (no provider could be checked)");
const out = value("out");
if (out) fs.writeFileSync(path.resolve(out), `${JSON.stringify({ schemaVersion: 1, checkedAt: new Date().toISOString(), cli, ok, rows }, null, 2)}\n`);
process.exit(ok ? 0 : 1);
