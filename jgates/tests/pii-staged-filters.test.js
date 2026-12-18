import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// `pii fix --staged` and a content filter (G1 of PLAN-git.md): staging a file whose attributes name a filter would store
// other bytes with the filters off and would run the repository's program with them on. So the fix, on apply and on
// undo, leaves such a file out of the index, lists it, and ends with a failing exit code; a file without a filter is
// staged as before. The filter's program is a marker script: it never runs. Temporary repositories; no network, no model.

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");
const MAIN = path.join(repo, "jgates", "dist", "cli", "main.js");
const VENV_BIN = path.join(repo, ".venv", process.platform === "win32" ? "Scripts" : "bin");
const PYTHON = path.join(VENV_BIN, process.platform === "win32" ? "python.exe" : "python");

// A synthetic CPF with valid check digits (no real person).
const CPF = "529.982.247-25";

const dirs = [];
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (prefix) => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
};

const GIT_ENV = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_NOSYSTEM: "1" };
function git(dir, ...args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

/** The fake correction tool: replaces CPF-shaped values by [CPF] in the files it is given. */
function writeTool(dir) {
  const script = path.join(dir, "fake-fix-tool.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
import path from "node:path";
const dir = process.env.JGATES_MASK_DIR;
const mode = process.env.JGATES_MASK_MODE;
const list = fs.readFileSync(process.env.JGATES_MASK_FILES, "utf8").split("\\n").filter(Boolean);
const re = /\\d{3}\\.\\d{3}\\.\\d{3}-\\d{2}/g;
let n = 0;
const found = [];
const changed = [];
for (const f of list) {
  const p = path.join(dir, f);
  const text = fs.readFileSync(p, "utf8");
  const hits = (text.match(re) ?? []).length;
  if (hits === 0) continue;
  n += hits;
  found.push(f);
  if (mode === "fix") {
    fs.writeFileSync(p, text.replace(re, "[CPF]"));
    changed.push(f);
  }
}
process.stdout.write("fake tool\\n" + JSON.stringify({ jgatesMask: 1, status: "ok", detected: n > 0, changed: changed.length > 0, counts: n > 0 ? { "corp-cpf": n } : {}, files: found }) + "\\n");
`,
  );
  return script;
}

/**
 * A repository with one commit, then two staged files with a CPF: `secret.txt`, whose attributes name the filter
 * `marker`, and `plain.txt` without one. The `marker` driver is configured only after the files are staged; its clean
 * and smudge programs would write a marker file.
 */
function project() {
  const dir = tmp("jgates-pii-filter-");
  const home = tmp("jgates-pii-filter-home-");
  const aux = tmp("jgates-pii-filter-aux-");
  const tool = writeTool(aux);
  const marker = path.join(aux, "filter-ran");
  const markerScript = path.join(aux, "marker.mjs");
  fs.writeFileSync(markerScript, `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "ran");\nprocess.stdin.pipe(process.stdout);\n`);
  git(dir, "init", "-q");
  fs.writeFileSync(path.join(dir, "base.txt"), "nothing personal here\n");
  fs.mkdirSync(path.join(dir, ".jgates"));
  fs.writeFileSync(
    path.join(dir, ".jgates", "pii.yml"),
    ["schemaVersion: 1", "tools:", "  fake:", `    command: ${JSON.stringify(process.execPath)}`, `    args: ${JSON.stringify([tool])}`, "    timeoutSeconds: 60", "fix:", "  tools: [fake]", '  excludes: [".jgates/**"]'].join("\n") + "\n",
  );
  fs.writeFileSync(path.join(dir, ".gitattributes"), "secret.txt filter=marker\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  fs.writeFileSync(path.join(dir, "secret.txt"), `s ${CPF}\n`);
  fs.writeFileSync(path.join(dir, "plain.txt"), `p ${CPF}\n`);
  git(dir, "add", "secret.txt", "plain.txt");
  const command = `"${process.execPath.replace(/\\/g, "/")}" "${markerScript.replace(/\\/g, "/")}"`;
  git(dir, "config", "filter.marker.clean", command);
  git(dir, "config", "filter.marker.smudge", command);
  const env = { ...process.env, JGATES_HOME: home, JGATES_PYTHON: PYTHON, NO_COLOR: "1" };
  const cli = (args) => {
    const r = spawnSync(process.execPath, [MAIN, ...args, "--cwd", dir], { encoding: "utf8", env, input: "", timeout: 180_000 });
    let doc = null;
    try {
      doc = JSON.parse(r.stdout);
    } catch {
      doc = null;
    }
    return { code: r.status, out: r.stdout, err: r.stderr, doc };
  };
  // The blob of the index, read without any filter or driver.
  const indexed = (rel) => {
    const r = spawnSync("git", ["-c", "filter.marker.clean=", "-c", "filter.marker.smudge=", "cat-file", "blob", `:${rel}`], { cwd: dir, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const read = (rel) => fs.readFileSync(path.join(dir, rel), "utf8");
  return { dir, cli, indexed, read, marker };
}

test("pii fix --staged leaves a filtered file out of the index, lists it and fails, on apply and on undo", () => {
  const p = project();

  const applied = p.cli(["pii", "fix", "--staged", "--yes", "--json"]);
  assert.equal(applied.code, 1, applied.out + applied.err);
  assert.equal(applied.doc.exitCode, 1);
  assert.deepEqual([...applied.doc.applied].sort(), ["plain.txt", "secret.txt"]);
  assert.deepEqual(applied.doc.notStaged, [{ path: "secret.txt", filter: "marker" }]);
  assert.equal(applied.doc.stageError, undefined, "no git add failed");
  assert.equal(p.read("secret.txt"), "s [CPF]\n", "the working tree file is fixed");
  assert.equal(p.indexed("secret.txt"), `s ${CPF}\n`, "the index still holds the earlier bytes of the filtered file");
  assert.equal(p.read("plain.txt"), "p [CPF]\n");
  assert.equal(p.indexed("plain.txt"), "p [CPF]\n", "the file without a filter went back to the index");
  assert.equal(fs.existsSync(p.marker), false, "the filter's program never ran");

  // The staged check keeps failing until the person stages the file.
  const check = p.cli(["pii", "check", "--staged", "--json"]);
  assert.equal(check.code, 1, check.out + check.err);
  assert.deepEqual(check.doc.files.map((f) => f.path), ["secret.txt"]);

  const undo = p.cli(["pii", "fix", "--undo", "--locale", "en"]);
  assert.equal(undo.code, 1, undo.out + undo.err);
  assert.match(undo.out, /Not staged: secret\.txt \(its attributes name the content filter marker;/);
  assert.equal(p.read("secret.txt"), `s ${CPF}\n`, "undo restored the original");
  assert.equal(p.read("plain.txt"), `p ${CPF}\n`);
  assert.equal(p.indexed("plain.txt"), `p ${CPF}\n`, "undo staged the file without a filter");
  assert.equal(fs.existsSync(p.marker), false, "the filter's program never ran on undo either");
});

test("pii fix --undo --json lists the filtered file it left out of the index", () => {
  const p = project();
  const applied = p.cli(["pii", "fix", "--staged", "--yes", "--json"]);
  assert.equal(applied.code, 1, applied.out + applied.err);

  const undo = p.cli(["pii", "fix", "--undo", "--json"]);
  assert.equal(undo.code, 1, undo.out + undo.err);
  assert.equal(undo.doc.exitCode, 1);
  assert.equal(undo.doc.status, "PARTIAL");
  assert.deepEqual([...undo.doc.restored].sort(), ["plain.txt", "secret.txt"]);
  assert.deepEqual(undo.doc.notStaged, [{ path: "secret.txt", filter: "marker" }]);
  assert.equal(fs.existsSync(p.marker), false, "the filter's program never ran");
});

test("pii fix --staged --locale pt-BR names the refused file in Portuguese", () => {
  const p = project();
  const applied = p.cli(["pii", "fix", "--staged", "--yes", "--locale", "pt-BR"]);
  assert.equal(applied.code, 1, applied.out + applied.err);
  assert.match(applied.out, /Não preparado no índice: secret\.txt \(os atributos dele nomeiam o filtro de conteúdo marker;/);
  assert.equal(fs.existsSync(p.marker), false);
});
