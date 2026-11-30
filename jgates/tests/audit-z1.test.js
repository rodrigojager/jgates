import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "../dist");
const load = (file) => import(pathToFileURL(path.join(dist, file)).href);
const { planCustomTool, writeCustomTool } = await load("core/extension/custom-tool.js");
const { hashBytes } = await load("core/codecs/yaml/index.js");
const { assertReviewedRevisions } = await load("server/routes/reviewed-save.js");
const { routes } = await load("server/routes/tools.js");
const { buildSemanticPlan, executeSemanticRun } = await load("core/semantic/index.js");
const { securityAudit } = await load("core/semantic-modules/index.js");
const { getLocale, setLocale, translator } = await load("i18n/index.js");
const matrixApi = await load("core/matrix/index.js");

const TOOLS = ".jgates/tools.yml";
const DOCKERFILE = ".jgates/image/Dockerfile";
const INITIAL_TOOLS = "schemaVersion: 1\ntools: {}\n";
const INITIAL_DOCKERFILE = "ARG JGATES_TOOLS\nFROM ${JGATES_TOOLS}\n";
const TOOL = {
  id: "acme-lint", command: "acme-lint", args: ["{workspace}"],
  report: { format: "exit-code" }, capabilities: ["lint"], network: false, install: ["pip:acme-lint==1.0"],
};

function toolWorkspace(t, { dockerfile = true } = {}) {
  const root = fs.mkdtempSync(path.resolve(here, "../../../_work/00-tmp/jgates-z1-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "project");
  const home = path.join(root, "home");
  const files = { [TOOLS]: path.join(dir, TOOLS), [DOCKERFILE]: path.join(dir, DOCKERFILE) };
  fs.mkdirSync(home);
  fs.mkdirSync(path.dirname(files[TOOLS]), { recursive: true });
  fs.writeFileSync(files[TOOLS], INITIAL_TOOLS);
  if (dockerfile) {
    fs.mkdirSync(path.dirname(files[DOCKERFILE]), { recursive: true });
    fs.writeFileSync(files[DOCKERFILE], INITIAL_DOCKERFILE);
  }
  const server = { projectDir: dir, policyMode: false, workspace: { id: "w", path: dir, name: "w" }, home, log() {} };
  return { dir, files, server };
}

function customRoute(action, server, body) {
  const route = routes.find((r) => r.method === "POST" && r.path === "/api/tools/custom/" + action);
  return route.handler({ params: {}, query: {}, body, server }).json;
}

function assertWritten(files, plan) {
  for (const change of plan.changes) {
    assert.equal(fs.readFileSync(files[change.file], "utf8"), change.after, change.file);
  }
}

test("Z1-1: a verifier refusal preserves both files byte for byte and removes the staged file", (t) => {
  const { dir, files } = toolWorkspace(t);
  const plan = planCustomTool(dir, TOOL);
  const before = Object.values(files).map((file) => fs.readFileSync(file));
  const parents = Object.values(files).map((file) => path.dirname(file));
  const entries = parents.map((parent) => fs.readdirSync(parent).sort());
  const refusal = new Error("the reviewed revision moved");

  assert.throws(() => writeCustomTool(dir, plan, {
    verify(change) {
      assert.equal(change.file, DOCKERFILE);
      const parent = path.dirname(files[change.file]);
      const staged = fs.readdirSync(parent).filter((name) => !entries[1].includes(name));
      assert.equal(staged.length, 1, "verification runs with the replacement staged");
      assert.equal(fs.readFileSync(path.join(parent, staged[0]), "utf8"), change.after);
      throw refusal;
    },
  }), (error) => error === refusal);
  assert.deepEqual(Object.values(files).map((file) => fs.readFileSync(file)), before);
  assert.deepEqual(parents.map((parent) => fs.readdirSync(parent).sort()), entries);
});

test("Z1-1: a concurrent tools.yml edit made during verification survives refusal", (t) => {
  const { dir, files } = toolWorkspace(t);
  const plan = planCustomTool(dir, { ...TOOL, install: [] });
  const concurrent = INITIAL_TOOLS + "# edited elsewhere\n";
  const refusal = new Error("concurrent edit");
  assert.throws(() => writeCustomTool(dir, plan, {
    verify() {
      fs.writeFileSync(files[TOOLS], concurrent);
      throw refusal;
    },
  }), (error) => error === refusal);
  assert.equal(fs.readFileSync(files[TOOLS], "utf8"), concurrent);
});

test("Z1-1: each verifier receives its FileChange once before replacement, Dockerfile first", (t) => {
  const { dir, files } = toolWorkspace(t);
  const plan = planCustomTool(dir, TOOL);
  const seen = [];
  const written = writeCustomTool(dir, plan, {
    verify(change) {
      assert.strictEqual(change, plan.changes.find((candidate) => candidate.file === change.file));
      assert.equal(fs.readFileSync(files[change.file], "utf8"), change.before);
      if (change.file === TOOLS) {
        assert.equal(fs.readFileSync(files[DOCKERFILE], "utf8"), seen[0].after);
      }
      seen.push(change);
    },
  });
  assert.deepEqual(seen.map((change) => change.file), [DOCKERFILE, TOOLS]);
  assert.deepEqual(written, [DOCKERFILE, TOOLS]);
  assertWritten(files, plan);
});

test("Z1-1: a caller without a verifier still creates the missing image directory and writes both files", (t) => {
  const { dir, files } = toolWorkspace(t, { dockerfile: false });
  const plan = planCustomTool(dir, TOOL);
  fs.chmodSync(files[TOOLS], 0o640);
  const mode = fs.statSync(files[TOOLS]).mode & 0o777;
  assert.deepEqual(writeCustomTool(dir, plan), [DOCKERFILE, TOOLS]);
  assertWritten(files, plan);
  assert.equal(fs.statSync(files[TOOLS]).mode & 0o777, mode);
});

test("Z1-1: the reviewed-save verifier returns 409 REVISION_CONFLICT on a revision changed inside the write", (t) => {
  const { dir, files, server } = toolWorkspace(t);
  const { plan, revisions } = customRoute("preview", server, TOOL);
  const concurrent = INITIAL_TOOLS + "# saved by another writer\n";
  assert.equal(revisions[TOOLS], hashBytes(fs.readFileSync(files[TOOLS])));
  assert.throws(() => writeCustomTool(dir, plan, {
    verify({ file }) {
      if (file === TOOLS) fs.writeFileSync(files[file], concurrent);
      assertReviewedRevisions({ [file]: revisions[file] ?? null }, { [file]: files[file] });
    },
  }), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, "REVISION_CONFLICT");
    assert.equal(error.message, translator("server")("route_revision_conflict", { file: TOOLS }));
    assert.equal(error.details.currentRevision, hashBytes(Buffer.from(concurrent)));
    return true;
  });
  assert.equal(fs.readFileSync(files[TOOLS], "utf8"), concurrent);
  assert.equal(fs.readFileSync(files[DOCKERFILE], "utf8"), plan.changes.find((change) => change.file === DOCKERFILE).after);
});

test("Z1-1: the save route writes both reviewed changes in order", (t) => {
  const { files, server } = toolWorkspace(t, { dockerfile: false });
  const shown = customRoute("preview", server, TOOL);
  assert.deepEqual(shown.revisions, { [TOOLS]: hashBytes(Buffer.from(INITIAL_TOOLS)), [DOCKERFILE]: null });
  const saved = customRoute("save", server, { ...TOOL, revisions: shown.revisions });
  assert.equal(saved.created.id, TOOL.id);
  assert.deepEqual(saved.created.written, [DOCKERFILE, TOOLS]);
  assertWritten(files, shown.plan);
});

const cloudflare = path.resolve(here, "../../tests/v2/fixtures/cloudflare");
const { FIXTURES, setupWorkspace, readJson, runAudit, fakeAuditor } = await import(pathToFileURL(path.join(cloudflare, "auditor.mjs")).href);
const AROUND = {
  "requirements.txt": "flask==3.0.3\n",
  "pyproject.toml": '[project]\nname = "sample"\nversion = "0.1.0"\n',
  "pkg/version.py": '"""The version of the package."""\n\n__version__ = "0.1.0"\n',
  "pkg/__init__.py": '"""Package marker: nothing runs here."""\n',
  "README.md": "# Sample\n\nHow to run it.\n",
  ".gitignore": "*.log\n",
  "cspell.json": '{ "version": "0.2", "words": ["jgates"] }\n',
};
const UNREAD = ["jgates.yml", "pkg/version.py", "pyproject.toml", "requirements.txt", "src/driver.js"];
const NOT_EXAMINED = "NOT_EXAMINED";
const unreadGaps = (investigation) => investigation.coverage.gaps.filter((gap) => gap.code === NOT_EXAMINED);

async function runUndeclaredAudit(t, lang) {
  const previous = getLocale();
  setLocale(lang);
  t.after(() => setLocale(previous));
  const ws = setupWorkspace("z1-cli-silent", { ...FIXTURES.clean, ...AROUND }, { provider: "claude-code" });
  t.after(() => ws.cleanup());
  const args = { workspacePath: ws.dir, home: ws.home, env: ws.env };
  const plan = buildSemanticPlan({ ...args, scope: null, rigor: "standard", budget: null, purpose: "security" });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  const record = path.join(ws.root, "cli-contexts.jsonl");
  const result = await executeSemanticRun({
    ...args, version: "0.0.0-test", plan, cancelPollMs: 50,
    investigation: {
      agentCli: {
        command: process.execPath,
        prefixArgs: [path.join(cloudflare, "fake-audit-cli.mjs"), "--fake-cli=claude", "--fake-pass=silent", "--fake-record=" + record],
      },
    },
  });
  const outcome = result.semanticRun.outcome;
  const pass = fs.readFileSync(record, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line)).filter((context) => context.stage === "coverage-pass");
  assert.ok(pass.length > 0, "the fake CLI answered a coverage pass");
  assert.deepEqual([...new Set(pass.flatMap((context) => context.opened))].sort(), UNREAD);
  for (const context of pass) assert.deepEqual(JSON.parse(context.answer).examined, []);
  assert.equal(outcome.investigation.backend.kind, "agent-cli");
  return { result, outcome, investigation: outcome.investigation };
}

test("Z1-3: coverage gaps say no artifact declared each file as read", async (t) => {
  const { investigation } = await runUndeclaredAudit(t, "en");
  const gaps = unreadGaps(investigation);
  assert.deepEqual(gaps.map((gap) => gap.path).sort(), UNREAD);
  for (const gap of gaps) {
    assert.equal(gap.reason, "the coverage pass asked a context to read it and no artifact declared it as read", gap.path);
  }
});

test("Z1-3: the incomplete investigation names the subjects no artifact declared as read", async (t) => {
  const { investigation } = await runUndeclaredAudit(t, "en");
  assert.equal(investigation.incomplete,
    `${UNREAD.length} subject(s) to examine were not declared as read by any artifact (${UNREAD.join(", ")})`);
});

const unreadText = {
  en: (count, files) => "The review finished, but no artifact declared " + count + (count === 1 ? " file" : " files") +
    " of the scope as read (" + files + "), so it is not complete.",
  "pt-BR": (count, files) => "A revisão terminou, mas nenhum artefato declarou " + count + (count === 1 ? " arquivo" : " arquivos") +
    " do escopo como lido (" + files + "), então ela não está completa.",
};

for (const [lang, expected] of Object.entries(unreadText)) {
  test("Z1-3: the " + lang + " outcome reports undeclared scope files", async (t) => {
    const { outcome } = await runUndeclaredAudit(t, lang);
    const files = UNREAD.join(", ");
    assert.equal(outcome.reason, expected(UNREAD.length, files));
    assert.equal(outcome.reason, translator("semantic", lang)("semantic_incomplete_unread", { count: UNREAD.length, files }));
  });

  test("Z1-3: the " + lang + " catalog describes one undeclared file", () => {
    const files = "src/driver.js";
    assert.equal(translator("semantic", lang)("semantic_incomplete_unread", { count: 1, files }), expected(1, files));
  });
}

test("Z1-3: undeclared files keep the same incomplete verdict and metadata code", async (t) => {
  const { result, outcome, investigation } = await runUndeclaredAudit(t, "en");
  assert.equal(investigation.complete, false);
  assert.equal(result.complete, false);
  assert.equal(result.decision, "incomplete");
  assert.equal(outcome.state, "completed");
  assert.equal(outcome.conclusion.status, "INCOMPLETE");
  const meta = readJson(path.join(result.runDir, "evidence", "security-audit", "run-metadata.json"));
  assert.equal(meta.run_status, "incomplete");
  assert.equal(meta.incomplete_reason, "subjects_not_read");
  assert.deepEqual([...meta.subjects_not_read].sort(), UNREAD);
});

test("Z1-3: a budget stop retains its distinct gap reason", async (t) => {
  const ws = setupWorkspace("z1-pass-budget", { ...FIXTURES.clean, ...AROUND });
  t.after(() => ws.cleanup());
  const reconReads = ["jgates.yml", "src/routes.js", "src/db.js", "src/driver.js"];
  const { result, investigation } = await runAudit(ws, {
    budget: { maxCalls: 9 },
    script: fakeAuditor({ coverageId: securityAudit.coverageId, reconReads, requests: [] }),
  });
  assert.equal(result.decision, "incomplete");
  assert.equal(investigation.budget.exhausted.stage, "coverage-pass");
  assert.equal(investigation.budget.exhausted.dimension, "calls");
  const gaps = unreadGaps(investigation);
  assert.deepEqual(gaps.map((gap) => gap.path).sort(), ["pkg/version.py", "pyproject.toml", "requirements.txt"]);
  for (const gap of gaps) {
    assert.equal(gap.reason, "the coverage pass stopped before reading it: " + investigation.budget.exhausted.message, gap.path);
  }
});

const catalog = (relative) => JSON.parse(fs.readFileSync(path.resolve(here, "..", relative), "utf8"));
const terminologyKeys = {
  semantic: [
    "semantic_summary_passed", "semantic_summary_failed", "semantic_api_semantic_run_active", "semantic_api_semantic_policy_mode_fix",
  ],
  "semantic-report": [
    "semres_na_VARIANT_NO_CONFIRMED_ROOT_CAUSE", "semres_na_REPRODUCTION_SEED_RUN_NOT_FOUND",
    "semfin_rest_advisory", "semfin_agent_title", "semrun_stage_semantic_review",
  ],
  coverage: ["coverage_check_not_reviewed"],
  run: ["run_text_semantic"],
};

for (const [area, keys] of Object.entries(terminologyKeys)) {
  for (const [lang, current, legacy] of [
    ["en", /AI review/i, /semantic review/i],
    ["pt-BR", /revisão por IA/i, /revisão semântica/i],
  ]) {
    const messages = catalog("src/i18n/" + area + "." + lang + ".json");
    for (const key of keys) {
      test("Z1-4: " + lang + " uses the agreed AI review terminology for " + key, () => {
        assert.match(messages[key], current);
        assert.doesNotMatch(messages[key], legacy);
      });
    }
  }
}

const policyLeads = {
  en: "You are editing the CI policy, which is not a project: there is nothing here to validate, review, prepare or set up. To work on a project, open the interface inside it with jgates ui; to see what the policy does on a project, use Test against a project.",
  "pt-BR": "Você está editando a política de CI, que não é um projeto: não há nada aqui para validar, revisar, preparar ou configurar. Para trabalhar em um projeto, abra a interface dentro dele com jgates ui; para ver o que a política faz em um projeto, use Testar contra um projeto.",
};

for (const [lang, expected] of Object.entries(policyLeads)) {
  test("Z1-5: the " + lang + " policy lead fits validation, review, environment and setup", () => {
    const { pol_unavailable_lead: lead } = catalog("ui/src/screens/policy/messages." + lang + ".json");
    assert.equal(lead, expected);
  });
}

const markdownCell = (values) => (values.join("; ") || "-").replace(/\|/g, "\\|");

function stackOutput(lang) {
  const matrix = matrixApi.buildMatrix();
  const lines = matrixApi.renderStackMatrixMarkdown(matrix, lang).trimEnd().split("\n").slice(2);
  assert.equal(lines.length, matrix.rows.length);
  return matrix.rows.map((row, index) => {
    const prefix = "| " + [row.adapter, row.capability, row.stack].join(" | ") + " | ";
    assert.ok(lines[index].startsWith(prefix), row.key);
    return { row, cell: lines[index].match(/ \| ((?:\\\||[^|])*) \|$/)?.[1] };
  });
}

test("Z1-6: Portuguese Markdown renders every limitation without leaking English text", () => {
  const rows = stackOutput("pt-BR");
  assert.ok(rows.some(({ row }) => row.limitations.length > 0));
  for (const { row, cell } of rows) {
    if (row.limitations.length === 0) {
      assert.equal(cell, "-", row.key);
      continue;
    }
    assert.ok(cell && cell !== "-", row.key);
    for (const limitation of row.limitations) {
      assert.ok(!cell.includes(markdownCell([limitation])), row.key + ": " + limitation);
    }
    assert.equal(cell, markdownCell(matrixApi.stackLimitations(row, "pt-BR")), row.key);
  }
});

test("Z1-6: English Markdown retains the manifest limitation cells", () => {
  for (const { row, cell } of stackOutput("en")) {
    assert.equal(cell, markdownCell(row.limitations), row.key);
  }
});

test("Z1-6: matrix verification rejects a different translation count for an existing row", () => {
  const matrix = matrixApi.buildMatrix();
  const row = matrix.rows.find((candidate) => candidate.limitations.length > 0);
  row.limitations.push("An extra limitation with no corresponding translation.");
  assert.ok(matrixApi.verifyMatrix(matrix).includes(row.key + ": no Portuguese limitation (or a different count)"));
});

test("Z1-6: every manifest limitation has an aligned Portuguese entry", async () => {
  const { STACK_LIMITATIONS_PT_BR } = await load("core/matrix/stack-limitations.pt-BR.js");
  for (const row of matrixApi.buildMatrix().rows.filter((candidate) => candidate.limitations.length > 0)) {
    const translated = STACK_LIMITATIONS_PT_BR[row.key];
    assert.equal(translated?.length, row.limitations.length, row.key);
    assert.ok(translated.every((entry) => entry.trim().length > 0), row.key);
  }
});

test("Z1-6: Portuguese CLI JSON keeps the original English limitation data", () => {
  const run = spawnSync(process.execPath, [path.join(dist, "cli/main.js"), "tools", "matrix", "--locale", "pt-BR", "--json"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.status, "OK");
  const limitations = (rows) => rows.map(({ key, limitations }) => [key, limitations]);
  assert.deepEqual(limitations(report.matrix.rows), limitations(matrixApi.buildMatrix().rows));
});
