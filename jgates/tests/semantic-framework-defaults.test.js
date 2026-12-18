import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { answer, read, recorder } from "../../tests/v2/fixtures/complementary-a/analyst.mjs";
import { load, readJson, setupWorkspace } from "../../tests/v2/fixtures/semantic-executor/helpers.mjs";

// CF6 (acceptance K6): the framework-defaults checklist of the Cloudflare pack. The host selects the sections of
// FRAMEWORK-DEFAULTS.md by their Files: and Imports: lines against the scope; the hunting context of the security audit
// receives the sections of its units' configuration, and the sweep of insecure defaults receives them as method
// material. A Django project with a debug setting receives the Django section and no Rails section; the insecure-defaults
// review records the file's hash; a project with no listed framework receives no section and its record says so. No
// test spends model tokens: the hunting brief is built directly, and the insecure-defaults run is scripted.

const semantic = await load("core/semantic/index.js");
const modules = await load("core/semantic-modules/index.js");
const cf = await load("core/semantic-modules/cloudflare/index.js");
const source = await load("core/semantic-modules/cloudflare/source.js");
const frameworks = await load("core/semantic-modules/cloudflare/frameworks.js");
const { STAGE } = await load("core/semantic-modules/cloudflare/checks.js");
const { setLocale } = await load("i18n/index.js");
setLocale("en");

const material = source.loadVendored();
const FILE = path.join(source.vendorDir(), "framework-defaults", "FRAMEWORK-DEFAULTS.md");
const fileText = fs.readFileSync(FILE, "utf8").replace(/\r\n/g, "\n");
const fileSha = crypto.createHash("sha256").update(fileText).digest("hex");
const NO_SECTION = /no listed framework or server has its configuration in scope/;

const DJANGO = {
  "mysite/settings.py": [
    "import os",
    "",
    'SECRET_KEY = os.environ.get("DJANGO_SECRET_KEY", "dev-only")',
    "DEBUG = True",
    'ALLOWED_HOSTS = ["*"]',
    "INSTALLED_APPS = [",
    '    "django.contrib.admin",',
    '    "django.contrib.auth",',
    "]",
    "",
  ].join("\n"),
  "mysite/views.py": ["from django.http import JsonResponse", "", "def health(request):", '    return JsonResponse({"ok": True})', ""].join("\n"),
  "lib/util.py": ["def add(a, b):", "    return a + b", ""].join("\n"),
};

// Python that reads its settings from the environment: insecure defaults applies, and no section of the checklist does.
const PLAIN = {
  "app/config.py": ["import os", "", 'PORT = int(os.environ.get("PORT", "8000"))', 'DEBUG = os.environ.get("APP_DEBUG") == "1"', ""].join("\n"),
};

const scopeOf = (files) => ({ toExamine: Object.keys(files) });
const readerOf = (files) => (p) => files[p] ?? null;
const section = (title) => `## ${title}\n`;

test("the vendored checklist is upstream's file, parsed into sections, and the material hash covers it", () => {
  assert.equal(fileText.split("\n")[0], "# Framework and server security defaults");
  const ids = material.frameworks.map((f) => f.id);
  for (const id of ["django", "flask", "rails", "spring-boot", "express", "nginx"]) assert.ok(ids.includes(id), id);
  const django = material.frameworks.find((f) => f.id === "django");
  assert.equal(django.title, "Django");
  assert.deepEqual(django.files, ["settings.py", "settings/*.py"]);
  assert.deepEqual(django.imports, ["INSTALLED_APPS", "django"]);
  assert.ok(django.text.startsWith(section("Django")));
  assert.match(django.text, /DEBUG = True/);
  assert.ok(!django.text.includes("## Flask"), "a section ends where the next begins");
  assert.deepEqual(material.frameworks.find((f) => f.id === "superset").imports, [], "a section without Imports: matches by path alone");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-cf-frameworks-"));
  try {
    fs.cpSync(source.vendorDir(), tmp, { recursive: true });
    const copy = path.join(tmp, "framework-defaults", "FRAMEWORK-DEFAULTS.md");
    assert.equal(source.loadFrameworkDefaults(tmp).sha256, fileSha);
    fs.writeFileSync(copy, `${fileText}\n<!-- changed -->\n`);
    const changed = source.loadVendored(tmp);
    assert.notEqual(changed.sha256, material.sha256, "a change of the checklist changes the material hash");
    fs.writeFileSync(copy, fileText.replace("Files: settings.py, settings/*.py\n", ""));
    assert.throws(() => source.loadFrameworkDefaults(tmp), /Django has no Files: line/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    source.loadVendored();
  }
});

test("Files: patterns keep upstream's meaning, and an Imports: line needs one of its texts", () => {
  const m = frameworks.matchesFilePattern;
  assert.equal(m("settings.py", "settings.py"), true);
  assert.equal(m("settings.py", "a/b/settings.py"), true, "a pattern without / matches the file name");
  assert.equal(m("settings.py", "a/my_settings.py"), false);
  assert.equal(m("settings/*.py", "proj/settings/base.py"), true, "a pattern with / matches the end of the path");
  assert.equal(m("settings/*.py", "proj/settings/sub/base.py"), false, "* does not cross /");
  assert.equal(m("config/environments/*.rb", "config/environments/production.rb"), true);
  assert.equal(m("*.tf", "infra/main.tf"), true);
  assert.equal(m("*.tf", "infra/main.tfvars"), false);
  assert.equal(m("Caddyfile", "caddyfile"), false, "matching is case-sensitive, as upstream's");

  // A settings.py that names neither INSTALLED_APPS nor django is not a Django configuration.
  const other = { "tool/settings.py": "VERBOSE = True\n" };
  assert.deepEqual(frameworks.matchFrameworks(material, scopeOf(other), readerOf(other)), []);
  // Rails needs its own files and one of its texts.
  const rails = { "config/application.rb": "module Shop\n  class Application < Rails::Application\n  end\nend\n" };
  assert.deepEqual(frameworks.matchFrameworks(material, scopeOf(rails), readerOf(rails)).map((x) => x.id), ["rails"]);
});

test("a Django project matches the Django section and no Rails section; the text is never read for a path no pattern names", () => {
  const reads = [];
  const scan = frameworks.frameworkScan(material, scopeOf(DJANGO), (p) => (reads.push(p), DJANGO[p] ?? null));
  assert.deepEqual(scan.matches, [{ id: "django", paths: ["mysite/settings.py"] }]);
  assert.equal(scan.bound, null);
  assert.ok(!scan.matches.some((x) => x.id === "rails"));
  // *.py of the Flask section reads every Python file once; nothing else is read.
  assert.deepEqual([...reads].sort(), Object.keys(DJANGO).sort());

  const { text, included, omitted } = frameworks.frameworkSections(material, scan.matches);
  assert.deepEqual([included, omitted], [["django"], []]);
  assert.ok(text.includes(material.frameworks.find((f) => f.id === "django").text), "the section is given verbatim");
  assert.ok(text.includes("configuration in scope: mysite/settings.py"));
});

test("the sections of one context stay within 60 KiB; what does not fit is named, never cut", () => {
  const big = { frameworks: [
    { id: "a", title: "A", files: ["a.conf"], imports: [], text: `## A\n${"x".repeat(40 * 1024)}` },
    { id: "b", title: "B", files: ["b.conf"], imports: [], text: `## B\n${"y".repeat(40 * 1024)}` },
  ] };
  const out = frameworks.frameworkSections(big, [{ id: "a", paths: ["a.conf"] }, { id: "b", paths: ["b.conf"] }]);
  assert.equal(frameworks.FRAMEWORK_SECTION_BYTES, 60 * 1024);
  assert.deepEqual([out.included, out.omitted], [["a"], ["b"]]);
  assert.ok(Buffer.byteLength(out.text) <= frameworks.FRAMEWORK_SECTION_BYTES);
  assert.match(frameworks.frameworkBrief(big, { matches: [{ id: "a", paths: ["a.conf"] }, { id: "b", paths: ["b.conf"] }], bound: null }), /left out because the 61440-byte bound was reached[^\n]*: b\./);
});

// ---- the hunting brief of the security audit -------------------------------------------------------------------

const unit = (id, startingPaths) => ({
  coverage_id: id, canonical_refs: {}, subsystem: "app", boundary: "b", surface: "s", attack_class: "ATTACK-CLASSES.md#Injection",
  starting_paths: startingPaths, ordinary_attack_class_block: "ATTACK-CLASSES.md#Injection", selected_companion_blocks: [], excluded_blocks: [],
  prior_status: "new", status: "planned", carried: false, priority: 1,
});

function huntingBrief(files, units) {
  const module = cf.securityAuditModule(material);
  const hunt = module.stages.find((s) => s.id === STAGE.hunt);
  const plan = { architecture: "A Django site.", units, exclusions: [], companion_selection: [], profile: "standard", prior: { message: "none" }, ledgerProblems: [], unmarked_selected: [], marked_omitted: [], deployment_controls: [] };
  return module.brief({
    stage: hunt, candidate: null, accepted: { [STAGE.plan]: plan }, candidates: [], rigor: "standard", runDir: os.tmpdir(),
    scope: { ...scopeOf(files), resolution: { mode: "full", inheritedCoverage: { state: "none", code: "NONE", message: "none" } } },
    readable: () => true, readFile: readerOf(files), deliverBase: () => {}, inputs: {},
  });
}

test("hunting: the units whose starting paths hold the Django settings receive the Django section, and no Rails section", () => {
  const brief = huntingBrief(DJANGO, [unit("cov:site", ["mysite"]), unit("cov:lib", ["lib/util.py"])]);
  assert.ok(brief.includes(material.frameworks.find((f) => f.id === "django").text));
  assert.ok(!brief.includes(section("Rails")), "no Rails section");
  assert.ok(!brief.includes(section("Flask")), "no Flask section: no file holds its imports");
  assert.match(brief, /Units whose starting paths hold that configuration: django: cov:site$/m);
});

test("hunting: no section when no unit's starting paths hold a listed configuration, and the brief says so", () => {
  const elsewhere = huntingBrief(DJANGO, [unit("cov:lib", ["lib"])]);
  assert.match(elsewhere, NO_SECTION);
  assert.ok(!elsewhere.includes(section("Django")));
  const plain = huntingBrief(PLAIN, [unit("cov:all", ["."])]);
  assert.match(plain, NO_SECTION);
  assert.ok(material.frameworks.every((f) => !plain.includes(f.text)), "no section of the checklist is pasted");
});

// ---- the sweep of insecure defaults --------------------------------------------------------------------------------

const METHOD = "insecure-defaults";

function defaultsReviewer(paths) {
  const module = modules.insecureDefaults.insecureDefaultsModule();
  return recorder((stage, request, turn) => {
    if (stage === "recon") {
      if (turn === 0) return read(paths);
      return answer({ summary: "Read the settings and the entry points.", stack: ["python"], config_files: paths.filter((p) => p.includes("settings")), files_read: paths });
    }
    if (stage === "coverage-pass") return answer({ summary: "Nothing left to read.", examined: [], candidates: [], unread: [] });
    assert.equal(stage, "sweep");
    return answer({
      summary: "Swept every category.",
      categories: module.provenance.categories.map((id) => ({ id, state: "searched", derived_patterns: ["DEBUG"], files_scanned: paths.length })),
      candidates: [],
    });
  });
}

async function runDefaults(t, files) {
  const ws = setupWorkspace("cf6-defaults", files);
  t.after(ws.cleanup);
  const paths = Object.keys(files).sort();
  const plan = semantic.buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, methods: [METHOD], scope: { mode: "selected", subjects: paths.map((value) => ({ kind: "path", value })) } });
  assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  assert.equal(plan.methods[0].applicability.state, "applicable");
  const reviewer = defaultsReviewer(paths);
  const result = await semantic.executeSemanticRun({ workspacePath: ws.dir, home: ws.home, env: ws.env, version: "0.0.0-test", plan, investigation: { deps: { script: reviewer.script } } });
  const sweep = reviewer.requests.find((r) => r.contextLabel.split(":")[0] === "sweep");
  assert.ok(sweep, "the sweep context ran");
  return {
    brief: sweep.messages[0].text,
    record: readJson(path.join(result.runDir, "evidence", "investigation.json")),
    defaults: readJson(path.join(result.runDir, "evidence", "insecure-defaults", "defaults.json")),
  };
}

test("insecure defaults: the Django sweep receives the Django section as method material, and the review records the hash", async (t) => {
  const { brief, record, defaults } = await runDefaults(t, DJANGO);
  const django = material.frameworks.find((f) => f.id === "django").text;
  const open = brief.indexOf('<corpus trust="method-material">');
  assert.ok(open >= 0, "the sections are inside the method-material markers");
  const close = brief.indexOf("</corpus>", open);
  const inside = brief.slice(open, close);
  assert.ok(inside.includes(django), "the Django section is pasted verbatim");
  assert.ok(!brief.includes(section("Rails")), "no Rails section");

  assert.equal(record.module.version, "3");
  assert.equal(record.module.provenance.frameworkDefaultsSha256, fileSha, "the review records the checklist's hash");
  assert.equal(record.module.provenance.frameworkDefaults.revision, cf.UPSTREAM.revision);
  assert.equal(defaults.frameworkDefaults.sha256, fileSha);
  assert.deepEqual(defaults.frameworkDefaults.sections, [{ id: "django", paths: ["mysite/settings.py"] }]);
  assert.equal(defaults.frameworkDefaults.note, null);
});

test("insecure defaults: a project with no listed framework receives no section and its record says so", async (t) => {
  const { brief, record, defaults } = await runDefaults(t, PLAIN);
  assert.match(brief, NO_SECTION);
  assert.ok(!brief.includes('<corpus trust="method-material">'), "no framework material is pasted");
  assert.equal(record.module.provenance.frameworkDefaultsSha256, fileSha, "the hash of the material read is recorded all the same");
  assert.deepEqual(defaults.frameworkDefaults.sections, []);
  assert.match(defaults.frameworkDefaults.note, /no listed framework/);
});
