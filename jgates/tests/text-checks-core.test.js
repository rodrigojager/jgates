import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// The text-check core (ADR-0033, ADR-0032): the walk's skips and exclusions, bounded reads (size, line length, nesting
// depth, encoding, time budget) that name a file as not assessed instead of passing it, JSON, JSONC and TOML readers
// with the lines of their keys, Git facts on a work tree and null on a plain folder, the severity mapping of findings
// and the masking of values.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const FIXTURE = path.join(here, "fixtures", "text-checks", "project");
const core = await import(pathToFileURL(path.join(dist, "core", "text-checks", "index.js")).href);
const { contentHash } = await import(pathToFileURL(path.join(dist, "core", "ids", "index.js")).href);

const made = [];
const tmp = (prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

/** A copy of the fixture project, plus extra files (path -> string or Buffer). */
function project(extra = {}) {
  const root = tmp("jgates-tc-");
  fs.cpSync(FIXTURE, root, { recursive: true });
  for (const [rel, content] of Object.entries(extra)) {
    const abs = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

/** Classifies .json, .jsonc, .toml and .md files; skips folders named "skip-me" (the adapter's own skip). */
const classifier = {
  classify(p) {
    if (p.endsWith(".jsonc")) return "jsonc";
    if (p.endsWith(".json")) return "json";
    if (p.endsWith(".toml")) return "toml";
    if (p.endsWith(".md")) return "text";
    return null;
  },
  structured(kind) {
    return kind === "json" || kind === "jsonc" || kind === "toml" ? kind : null;
  },
  enterFolder(name) {
    return name !== "skip-me";
  },
};

/** A rule that reports every line holding MARKER, in every kind. */
const marker = {
  id: "marker",
  label: "Marker",
  severity: "high",
  appliesTo: ["json", "jsonc", "toml", "text"],
  evaluate(file) {
    const hits = [];
    file.lines.forEach((line, i) => {
      if (line.includes("MARKER")) hits.push({ line: i + 1, params: { path: file.path }, basis: "marker" });
    });
    return hits;
  },
};

const run = (root, more = {}) =>
  core.runTextCheck({ root, classifier, rules: [marker], enabled: new Set(["marker"]), options: {}, exclude: [], env: { ...process.env, JGATES_GIT: "jgates-no-such-git" }, ...more });

test("the limits are the constants of the plan", () => {
  assert.deepEqual({ ...core.TEXT_CHECK_LIMITS }, { fileBytes: 2 * 1024 * 1024, lineBytes: 64 * 1024, depth: 64, budgetMs: 10_000 });
  assert.ok(Object.isFrozen(core.TEXT_CHECK_LIMITS));
});

test("the walk is sorted, skips generated folders, exclusions and the adapter's skips, and enters dot folders", () => {
  const root = project({
    "node_modules/pkg/MARKER.md": "MARKER\n",
    "dist/out.md": "MARKER\n",
    ".git/info.md": "MARKER\n",
    ".jgates/notes.md": "MARKER\n",
    "vendor/lib.md": "MARKER\n",
    "skip-me/a.md": "MARKER\n",
    "excluded/deep/b.md": "MARKER\n",
    "keep/excluded.md": "MARKER\n",
    ".hidden/c.md": "MARKER\n",
    "readme.txt": "MARKER\n",
  });
  const result = run(root, { exclude: ["excluded", "keep/excluded.md"] });
  const seen = [...new Set(result.hits.map((h) => h.path))];
  assert.deepEqual(seen, [".hidden/c.md", "broken.json", "docs/AGENTS.md"]);
  // Every classified file of the fixture is counted, in a sorted, repeatable order.
  assert.equal(result.files, 6);
  assert.deepEqual(run(root, { exclude: ["excluded", "keep/excluded.md"] }), result);
});

test("the walk skips version control, caches and build output, file-size's skipped folders among them", async () => {
  const fileSize = await import(pathToFileURL(path.join(dist, "adapters", "file-size", "analyze.js")).href);
  for (const name of fileSize.SKIPPED_FOLDERS) assert.ok(core.CORE_SKIPPED_FOLDERS.has(name), name);
  for (const name of [".nuxt", ".svelte-kit", ".output", "coverage"]) assert.ok(core.CORE_SKIPPED_FOLDERS.has(name), name);
  const root = project({ ".next/static/chunks/MARKER.md": "MARKER\n", ".svelte-kit/out.md": "MARKER\n", "coverage/lcov.md": "MARKER\n", ".hg/x.md": "MARKER\n" });
  const seen = [...new Set(run(root).hits.map((h) => h.path))];
  assert.deepEqual(seen, ["broken.json", "docs/AGENTS.md"]);
});

test("an adapter's keepFolder reopens a skipped folder it names, never version control, .jgates or node_modules", () => {
  const root = project({
    "tree/build/a.md": "MARKER\n",
    "dist/b.md": "MARKER\n",
    "tree/node_modules/c.md": "MARKER\n",
    "tree/.git/d.md": "MARKER\n",
    "tree/.jgates/e.md": "MARKER\n",
  });
  const asked = [];
  const keeping = { ...classifier, keepFolder: (p) => { asked.push(p); return p.startsWith("tree/"); } };
  const seen = [...new Set(run(root, { classifier: keeping }).hits.map((h) => h.path))];
  assert.deepEqual(seen, ["broken.json", "docs/AGENTS.md", "tree/build/a.md"]);
  assert.deepEqual(asked.sort(), ["dist", "tree/build"], "keepFolder is only asked about skipped folders it may reopen");
  // Without the hook, the core's skips stand.
  assert.deepEqual([...new Set(run(root).hits.map((h) => h.path))], ["broken.json", "docs/AGENTS.md"]);
});

test("exclusions are matched as globs, never as a regular expression: a pathological pattern stays fast", async () => {
  const { compilePathGlobs } = await import(pathToFileURL(path.join(dist, "core", "text-checks", "glob.js")).href);
  const { matchesPathOrParent } = await import(pathToFileURL(path.join(dist, "core", "discovery", "glob.js")).href);
  // The same selection as matchesPathOrParent for ordinary patterns.
  const patterns = ["excluded", "keep/excluded.md", "*.md", "docs/*", "**/b.md", "a/**/c", "a/**", "?ocs", "./docs/", "docs/**/x", "a[1].md", "a+b(c)", "**", "*"];
  const paths = ["excluded/deep/b.md", "keep/excluded.md", "docs/AGENTS.md", "a/b/c", "a/c", "docs/x", "docs/q/r/x", "a[1].md", "a+b(c)", "ab", "", "."];
  for (const pattern of patterns) {
    const selected = compilePathGlobs([pattern]);
    for (const rel of paths) assert.equal(selected(rel), matchesPathOrParent(pattern, rel), `${pattern} on ${rel}`);
  }
  assert.equal(compilePathGlobs([])("a"), false);
  assert.equal(compilePathGlobs(["", "/"])("a"), false);

  const pathological = "*a".repeat(12) + "*c";
  const long = `${"a".repeat(60)}/${"a".repeat(60)}.md`;
  let started = performance.now();
  assert.equal(compilePathGlobs([pathological])(long), false);
  assert.ok(performance.now() - started < 500, `glob took ${performance.now() - started} ms`);
  const root = project({ [long]: "MARKER\n" });
  started = performance.now();
  const result = run(root, { exclude: [pathological] });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `the walk took ${elapsed} ms`);
  assert.ok(result.hits.some((h) => h.path === long));
});

test("symbolic links are not followed", (t) => {
  const outside = tmp("jgates-tc-outside-");
  fs.writeFileSync(path.join(outside, "secret.md"), "MARKER\n");
  const root = project();
  try {
    fs.symlinkSync(outside, path.join(root, "linked"), "junction");
    fs.symlinkSync(path.join(outside, "secret.md"), path.join(root, "link.md"), "file");
  } catch {
    t.skip("this system does not allow symbolic links here");
    return;
  }
  const result = run(root);
  assert.ok(result.hits.every((h) => !h.path.startsWith("linked") && h.path !== "link.md"), JSON.stringify(result.hits));
});

test("a file, a line or a nesting past the limits is named as not assessed, quickly", () => {
  const deepJson = "[".repeat(10_000) + "]".repeat(10_000);
  const deepToml = `a = ${"[".repeat(10_000)}${"]".repeat(10_000)}\n`;
  const deepDotted = `${Array.from({ length: 10_000 }, (_, i) => `k${i}`).join(".")} = 1\n`;
  const root = project({
    "big.md": Buffer.alloc(3 * 1024 * 1024, 0x61),
    "long.md": `ok\n${"x".repeat(100 * 1024)}\nMARKER\n`,
    "deep.json": deepJson,
    "deep.toml": deepToml,
    "dotted.toml": deepDotted,
    "header.toml": `[${Array.from({ length: 100 }, (_, i) => `t${i}`).join(".")}]\nx = 1\n`,
    "fine.toml": `[a.b]\nc = [[1, 2], [3]]\nd = { e = { f = 1 } }\n`,
  });
  const started = performance.now();
  const result = run(root);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `took ${elapsed} ms`);
  const reasons = Object.fromEntries(result.unassessed.map((u) => [u.path, u.reason]));
  assert.equal(reasons["big.md"], "too-large");
  assert.equal(reasons["long.md"], "line-too-long");
  assert.equal(reasons["deep.json"], "too-deep");
  assert.equal(reasons["deep.toml"], "too-deep");
  assert.equal(reasons["dotted.toml"], "too-deep");
  assert.equal(reasons["header.toml"], "too-deep");
  assert.equal(reasons["fine.toml"], undefined);
  // A file past the size or line limit is not read at all: no rule ran on it.
  assert.ok(!result.hits.some((h) => h.path === "long.md" || h.path === "big.md"));
  assert.match(result.unassessed.find((u) => u.path === "big.md").detail, /> 2097152 bytes/);
});

test("encodings: UTF-8 with or without a byte order mark and UTF-16 with one are read; others are not assessed", () => {
  const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("MARKER le\n", "utf16le")]);
  const utf16be = Buffer.from(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("MARKER be\n", "utf16le").swap16()]));
  const root = project({
    "bom.md": Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("MARKER bom\n")]),
    "le.md": utf16le,
    "be.md": utf16be,
    "utf32.md": Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0, 0, 0]),
    "binary.md": Buffer.from([0x4d, 0x41, 0x00, 0x52]),
    "latin1.md": Buffer.from([0x4d, 0xe9, 0x0a]),
  });
  const result = run(root);
  const hitPaths = result.hits.map((h) => h.path);
  for (const p of ["bom.md", "le.md", "be.md"]) assert.ok(hitPaths.includes(p), p);
  const reasons = Object.fromEntries(result.unassessed.map((u) => [u.path, u.reason]));
  assert.equal(reasons["utf32.md"], "encoding");
  assert.equal(reasons["binary.md"], "encoding");
  assert.equal(reasons["latin1.md"], "encoding");
});

test("a structured file no parser accepts is not assessed, and text rules still read it", () => {
  const result = run(project());
  const broken = result.unassessed.find((u) => u.path === "broken.json");
  assert.equal(broken.reason, "unparseable");
  assert.equal(broken.detail, "line 1");
  assert.ok(result.hits.some((h) => h.path === "broken.json" && h.line === 2));
});

test("JSON, JSONC and TOML are parsed, and lineOf finds the line of a key", () => {
  const docs = {};
  const probe = {
    id: "probe",
    label: "Probe",
    severity: "low",
    appliesTo: ["json", "jsonc", "toml"],
    evaluate(file) {
      docs[file.path] = file.structured;
      return [];
    },
  };
  core.runTextCheck({ root: project(), classifier, rules: [probe], enabled: new Set(["probe"]), options: {}, exclude: [] });
  const json = docs[".agent/settings.json"];
  assert.equal(json.format, "json");
  assert.equal(json.value.permissions.defaultMode, "bypassPermissions");
  assert.equal(json.lineOf(["permissions", "defaultMode"]), 3);
  assert.equal(json.lineOf(["permissions", "allow", 1]), 6);
  assert.equal(json.lineOf(["env", "API_TOKEN"]), 10);
  assert.equal(json.lineOf(["nowhere"]), null);

  const jsonc = docs[".agent/settings.jsonc"];
  assert.equal(jsonc.format, "jsonc");
  assert.deepEqual(jsonc.value.servers.docs.args, ["docs-server@latest"]);
  assert.equal(jsonc.lineOf(["servers", "docs", "command"]), 6);

  const toml = docs[".agent/config.toml"];
  assert.equal(toml.format, "toml");
  assert.equal(toml.value.approval_policy, "never");
  assert.equal(toml.value.mcp_servers["quoted.name"].url, "http://example.invalid/mcp");
  assert.equal(toml.lineOf(["approval_policy"]), 2);
  assert.equal(toml.lineOf(["mcp_servers", "docs"]), 4);
  assert.equal(toml.lineOf(["mcp_servers", "docs", "args", 0]), 6);
  assert.equal(toml.lineOf(["mcp_servers", "quoted.name", "url"]), 9);
  // A key inside an inline table: the line of the inline table.
  assert.equal(toml.lineOf(["mcp_servers", "quoted.name", "env", "TOKEN"]), 10);
  // A JSON document that a strict reader refuses (a comment) is unparseable as "json" and read as "jsonc".
  assert.equal(broken(), "unparseable");
  function broken() {
    const root = project({ "c.json": "// comment\n{}\n" });
    return core.runTextCheck({ root, classifier, rules: [probe], enabled: new Set(["probe"]), options: {}, exclude: [] }).unassessed.find((u) => u.path === "c.json")?.reason;
  }
});

test("disabled rules do not run and rules only see their kinds", () => {
  const root = project();
  const none = core.runTextCheck({ root, classifier, rules: [marker], enabled: new Set(), options: {}, exclude: [] });
  assert.deepEqual(none.rulesRun, []);
  assert.deepEqual(none.hits, []);
  assert.equal(none.checked, 0);
  const textOnly = { ...marker, id: "text-only", appliesTo: ["text"] };
  const some = core.runTextCheck({ root, classifier, rules: [marker, textOnly], enabled: new Set(["text-only"]), options: {}, exclude: [] });
  assert.deepEqual(some.rulesRun, ["text-only"]);
  assert.deepEqual([...new Set(some.hits.map((h) => h.path))], ["docs/AGENTS.md"]);
});

test("the time budget names the files it did not reach", () => {
  const root = project();
  const realNow = Date.now;
  let calls = 0;
  const slow = {
    ...marker,
    evaluate(file, ctx) {
      // The first file spends the whole budget.
      calls += 1;
      if (calls === 1) {
        const jump = realNow() + core.TEXT_CHECK_LIMITS.budgetMs + 1;
        Date.now = () => jump;
      }
      return marker.evaluate(file, ctx);
    },
  };
  try {
    const result = core.runTextCheck({ root, classifier, rules: [slow], enabled: new Set(["marker"]), options: {}, exclude: [] });
    assert.equal(result.checked, 1);
    const late = result.unassessed.filter((u) => u.reason === "time-budget");
    assert.equal(late.length, result.files - 1);
  } finally {
    Date.now = realNow;
  }
});

test("readText reads only project files, within the limits", () => {
  const outside = tmp("jgates-tc-out-");
  fs.writeFileSync(path.join(outside, "x.md"), "outside\n");
  const root = project({ ".gitignore": ".env\n", "huge.txt": Buffer.alloc(3 * 1024 * 1024, 0x61) });
  const seen = {};
  const reader = {
    id: "reader",
    label: "Reader",
    severity: "low",
    appliesTo: ["text"],
    evaluate(file, ctx) {
      seen.ignore = ctx.readText(".gitignore");
      seen.huge = ctx.readText("huge.txt");
      seen.up = ctx.readText(`../${path.basename(outside)}/x.md`);
      seen.abs = ctx.readText(path.join(outside, "x.md"));
      seen.paths = ctx.paths.map((p) => p.path);
      return [];
    },
  };
  core.runTextCheck({ root, classifier, rules: [reader], enabled: new Set(["reader"]), options: {}, exclude: [] });
  assert.equal(seen.ignore, ".env\n");
  assert.equal(seen.huge, null);
  assert.equal(seen.up, null);
  assert.equal(seen.abs, null);
  assert.ok(seen.paths.includes(".agent/config.toml"));
});

const gitAvailable = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;

test("Git facts: tracked and ignored paths on a work tree, null on a plain folder", { skip: gitAvailable ? false : "git is not installed" }, () => {
  const root = project({ ".gitignore": ".env\nignored/\n", ".env": "X=1\n", "ignored/n.md": "MARKER\n", "new.md": "MARKER\n" });
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  git("init", "-q");
  git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "add", ".gitignore", "docs/AGENTS.md");
  git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "init");
  const facts = core.gitFactsFor(root, process.env, ["docs/AGENTS.md", "new.md"]);
  assert.equal(facts.repository, true);
  assert.equal(facts.isTracked("docs/AGENTS.md"), true);
  assert.equal(facts.isTracked("new.md"), false);
  assert.equal(facts.isIgnored(".env"), true);
  assert.equal(facts.isIgnored("ignored/n.md"), true);
  assert.equal(facts.isIgnored("new.md"), false);
  assert.equal(facts.isIgnored("docs/AGENTS.md"), false);

  const plain = core.gitFactsFor(project(), process.env);
  assert.equal(plain.repository, false);
  assert.equal(plain.isTracked("docs/AGENTS.md"), null);
  assert.equal(plain.isIgnored(".env"), null);

  // The rules of a run see the same facts.
  let seen = null;
  const asker = { id: "asker", label: "Asker", severity: "low", appliesTo: ["text"], evaluate(file, ctx) { seen = { repo: ctx.git.repository, env: ctx.git.isIgnored(".env") }; return []; } };
  core.runTextCheck({ root, classifier, rules: [asker], enabled: new Set(["asker"]), options: {}, exclude: [] });
  assert.deepEqual(seen, { repo: true, env: true });
});

test("Git facts: a batch that Git refuses (a path inside a submodule) is asked one path at a time", { skip: gitAvailable ? false : "git is not installed" }, () => {
  const root = project({ "app/.gitignore": "local.env\n", "app/local.env": "S=1\n", "app/kept.env": "S=1\n", "tools/sub/prod.env": "A=1\n" });
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  git("init", "-q");
  git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},tools/sub`);
  const batch = spawnSync("git", ["check-ignore", "--", "app/local.env", "tools/sub/prod.env"], { cwd: root, encoding: "utf8" });
  assert.equal(batch.status, 128, "Git refuses the whole batch");
  const facts = core.gitFactsFor(root, process.env, ["app/kept.env", "app/local.env", "tools/sub/prod.env"]);
  assert.equal(facts.isIgnored("app/local.env"), true);
  assert.equal(facts.isIgnored("app/kept.env"), false);
  assert.equal(facts.isIgnored("tools/sub/prod.env"), null);
});

test("toFindings maps high, medium, low and review rules as ADR-0032 says, with stable fingerprints", () => {
  const rules = [
    { id: "bypass", label: "Bypass", severity: "high", appliesTo: ["json"], evaluate: () => [] },
    { id: "unpinned", label: "Unpinned", severity: "medium", appliesTo: ["json"], evaluate: () => [] },
    { id: "gitignore", label: "Gitignore", severity: "low", appliesTo: ["json"], evaluate: () => [] },
    { id: "injection", label: "Injection", severity: "high", review: true, appliesTo: ["text"], evaluate: () => [] },
  ];
  const result = {
    files: 2,
    checked: 2,
    rulesRun: rules.map((r) => r.id),
    hits: [
      { rule: "injection", path: "b.md", line: 4, params: {}, basis: "ignore previous" },
      { rule: "bypass", path: "a.json", line: 3, column: 5, params: { key: "defaultMode" }, basis: "permissions.defaultMode", evidence: '"defaultMode": "•••"' },
      { rule: "unpinned", path: "a.json", line: 7, params: {}, basis: "servers.docs" },
      { rule: "gitignore", path: ".gitignore", line: null, params: {}, basis: "env" },
      { rule: "unknown", path: "a.json", line: 1, params: {}, basis: "x" },
    ],
    unassessed: [],
  };
  const findings = core.toFindings(result, {
    tool: "agent-config",
    stageId: "stage-1",
    version: "1.0.0",
    category: "agent-config",
    rules,
    message: (rule, hit) => `${rule.label} ${JSON.stringify(hit.params)}`,
    remediation: (rule) => `fix ${rule.id}`,
    docsUrl: "https://example.invalid/docs",
  });
  assert.deepEqual(findings.map((f) => f.ruleId), ["agent-config.gitignore", "agent-config.bypass", "agent-config.unpinned", "agent-config.injection"]);
  const by = Object.fromEntries(findings.map((f) => [f.ruleId.split(".")[1], f]));
  assert.equal(by.bypass.blocking, true);
  assert.equal(by.bypass.blockingReason, "blocking-tool");
  assert.equal(by.bypass.normalizedSeverity, "high");
  assert.equal(by.bypass.informational, undefined);
  assert.deepEqual(by.bypass.location, { path: "a.json", line: 3, column: 5 });
  assert.equal(by.bypass.evidence, '"defaultMode": "•••"');
  assert.equal(by.bypass.remediation, "fix bypass");
  assert.equal(by.bypass.message, 'Bypass {"key":"defaultMode"}');
  assert.equal(by.bypass.category, "agent-config");
  assert.equal(by.bypass.toolVersion, "1.0.0");
  assert.equal(by.bypass.docsUrl, "https://example.invalid/docs");
  assert.equal(by.bypass.fingerprintVersion, 1);
  assert.equal(by.bypass.fingerprint, contentHash({ tool: "agent-config", rule: "bypass", path: "a.json", basis: "permissions.defaultMode" }));
  assert.equal(by.unpinned.blocking, true);
  assert.equal(by.gitignore.blocking, false);
  assert.equal(by.gitignore.blockingReason, undefined);
  assert.equal(by.gitignore.informational, true);
  assert.deepEqual(by.gitignore.location, { path: ".gitignore" });
  assert.equal(by.injection.blocking, false);
  assert.equal(by.injection.review, true);
  assert.equal(by.injection.informational, undefined);
  for (const f of findings) assert.equal(f.waived, false);
});

test("maskValue replaces every occurrence of the value and nothing else", () => {
  assert.equal(core.maskValue('TOKEN="abc123" # abc123', "abc123"), 'TOKEN="•••" # •••');
  assert.equal(core.maskValue("no value here", "abc123"), "no value here");
  assert.equal(core.maskValue("a.b*c", ".b*"), "a•••c");
  assert.equal(core.maskValue("x", ""), "x");
});
