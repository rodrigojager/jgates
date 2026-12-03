import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

// ADR-0033: every regular expression a native text check runs on project text is declared in a `PATTERNS` export of its
// module, and Lagune's analyser (`lagune read regex`, a pinned development dependency) must call each one `safe` with
// the flags it runs with. A pattern built at run time is never declared, so it can never pass this test: options are
// matched with globs or literal prefixes instead. The negative cases prove the test fails on a known-unsafe pattern and
// on a module whose `PATTERNS` is not an array.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const FIXTURES = path.join(here, "fixtures", "text-checks");
/** The folders whose modules hold the patterns of native text checks; an adapter folder joins when its slice lands. */
const PATTERN_DIRS = [path.join(dist, "core", "text-checks"), path.join(dist, "adapters", "agent-config"), path.join(dist, "adapters", "env-files")];
const LAGUNE = (() => {
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve("lagune/package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin.lagune;
  return path.join(path.dirname(pkgPath), bin);
})();
/** Keeps one Lagune command line well under the Windows limit. */
const ARGS_CHARS = 8000;

function modulesUnder(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...modulesUnder(full));
    else if (entry.isFile() && entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

/** The declared patterns of the modules, and the problems of modules whose `PATTERNS` is not a list of patterns. */
async function collect(files) {
  const patterns = [];
  const problems = [];
  for (const file of files) {
    const mod = await import(pathToFileURL(file).href);
    if (!("PATTERNS" in mod)) continue;
    const rel = path.relative(dist, file).split(path.sep).join("/");
    if (!Array.isArray(mod.PATTERNS)) {
      problems.push(`${rel}: PATTERNS is not an array`);
      continue;
    }
    for (const entry of mod.PATTERNS) {
      if (!entry || typeof entry.id !== "string" || !(entry.regex instanceof RegExp)) problems.push(`${rel}: an entry of PATTERNS is not { id, regex }`);
      else patterns.push({ module: rel, id: entry.id, source: entry.regex.source, flags: entry.regex.flags });
    }
  }
  return { patterns, problems };
}

/** Lagune's verdict on each pattern: one call per flag set (chunked), one `--pattern` per pattern. */
function verdicts(patterns) {
  const byFlags = new Map();
  for (const p of patterns) byFlags.set(p.flags, [...(byFlags.get(p.flags) ?? []), p]);
  const out = [];
  for (const [flags, group] of byFlags) {
    for (let start = 0; start < group.length; ) {
      const chunk = [];
      let size = 0;
      while (start < group.length && (chunk.length === 0 || size + group[start].source.length < ARGS_CHARS)) {
        size += group[start].source.length + 12;
        chunk.push(group[start++]);
      }
      const args = [LAGUNE, "read", "regex", ...chunk.map((p) => `--pattern=${p.source}`), ...(flags ? [`--flags=${flags}`] : [])];
      const ran = spawnSync(process.execPath, args, { encoding: "utf8", windowsHide: true });
      assert.equal(ran.error, undefined, `lagune could not run: ${ran.error?.message}`);
      const lines = ran.stdout.split(/\r?\n/).filter((l) => l.trim() !== "");
      assert.equal(lines.length, chunk.length, `lagune answered ${lines.length} verdicts for ${chunk.length} patterns: ${ran.stdout}${ran.stderr}`);
      chunk.forEach((p, i) => out.push({ ...p, verdict: lines[i].trim() }));
    }
  }
  return out;
}

/** The test's whole judgement: no problem, at least one pattern, and every verdict `safe`. */
async function judge(files) {
  const { patterns, problems } = await collect(files);
  const failures = [...problems];
  if (patterns.length === 0) failures.push("no pattern was collected");
  for (const v of patterns.length > 0 ? verdicts(patterns) : []) {
    if (v.verdict !== "safe") failures.push(`${v.module} ${v.id} /${v.source}/${v.flags}: ${v.verdict}`);
  }
  return { patterns, failures };
}

test("every declared pattern of the native text checks is safe under Lagune's analyser", async () => {
  const files = PATTERN_DIRS.flatMap(modulesUnder);
  assert.ok(files.length > 0, "the core is built (npm --prefix jgates run build)");
  const { patterns, failures } = await judge(files);
  assert.deepEqual(failures, []);
  assert.ok(patterns.some((p) => p.module === "core/text-checks/patterns.js"), "the core's own patterns are collected");
});

test("a known-unsafe pattern fails the ReDoS test", async () => {
  const { failures } = await judge([path.join(FIXTURES, "redos", "unsafe-patterns.js")]);
  assert.equal(failures.length, 1, failures.join("\n"));
  assert.match(failures[0], /unsafe-nested.*\(a\+\)\+\$.*unsafe/);
});

test("a module whose PATTERNS is not an array fails the ReDoS test", async () => {
  const { failures } = await judge([path.join(FIXTURES, "redos", "patterns-not-array.js")]);
  assert.ok(failures.includes("../tests/fixtures/text-checks/redos/patterns-not-array.js: PATTERNS is not an array"), failures.join("\n"));
  assert.ok(failures.includes("no pattern was collected"));
});
