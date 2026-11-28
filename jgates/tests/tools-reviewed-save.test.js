import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// Tools area, "save only what was reviewed" (G-020, R-01). The own-tool routes: the preview answers the revision of
// every file its diff was built from, the save sends them back and is refused when one of them moved (a file that did
// not exist yet is part of the map), and a tool saved under another name before leaves in the same reviewed write.
// The draft routes: a save that carries the hash of the diff it showed is refused when the draft was typed again or
// the file moved since.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const FIXTURES = path.join(here, "fixtures", "file-size");
const load = (...parts) => import(pathToFileURL(path.join(dist, ...parts)).href);
const { planInit, writeInit } = await load("core", "init", "index.js");
const { hashBytes } = await load("core", "codecs", "yaml", "index.js");
const { routes: toolRoutes } = await load("server", "routes", "tools.js");
const { routes: draftRoutes } = await load("server", "routes", "drafts.js");

const made = [];
const tmp = (prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

const TOOLS_REL = ".jgates/tools.yml";
const DOCKER_REL = ".jgates/image/Dockerfile";
const TOOLS_START = "schemaVersion: 1\ntools:\n  file-size:\n    adapter: file-size\n    capabilities: [file-size]\n    maxLines: 20\n";
const PYPROJECT = '[project]\nname = "demo"\nversion = "0.1.0"\n\n[tool.ruff.lint]\nselect = ["E", "F"]\n';

/** A configured workspace with one catalogue instance, and the server context the route handlers take. */
function workspace(tools = TOOLS_START) {
  const dir = tmp("jgates-trs-");
  fs.cpSync(path.join(FIXTURES, "bad"), dir, { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: dir }).status, 0);
  writeInit(dir, planInit(dir, "minimal"));
  fs.writeFileSync(path.join(dir, ".jgates", "tools.yml"), tools);
  const home = tmp("jgates-trs-home-");
  const server = { projectDir: dir, policyMode: false, workspace: { id: "w", path: dir, name: "w" }, home, log() {} };
  return { dir, home, server, toolsFile: path.join(dir, ".jgates", "tools.yml"), dockerfile: path.join(dir, ".jgates", "image", "Dockerfile") };
}

const toolRoute = (method, p) => toolRoutes.find((r) => r.method === method && r.path === p);
const draftRoute = (method, p) => draftRoutes.find((r) => r.method === method && r.path === p);
const preview = (server, body) => toolRoute("POST", "/api/tools/custom/preview").handler({ params: {}, query: {}, body, server }).json;
const save = (server, body) => toolRoute("POST", "/api/tools/custom/save").handler({ params: {}, query: {}, body, server }).json;
const revisionOf = (file) => (fs.existsSync(file) ? hashBytes(fs.readFileSync(file)) : null);
const conflict = (error) => error.status === 409 && error.code === "REVISION_CONFLICT";

const OWN = { id: "acme-lint", command: "acme-lint", args: ["{workspace}"], report: { format: "exit-code" }, capabilities: ["lint"], network: false };
const INSTALLED = { ...OWN, install: ["pip:acme-lint==1.0"] };

test("the preview answers the revision of every file its diff was built from, a missing file included", () => {
  const ws = workspace();
  const plain = preview(ws.server, OWN);
  assert.deepEqual(plain.revisions, { [TOOLS_REL]: revisionOf(ws.toolsFile) }, "without an install the Dockerfile is not read, so it is not reviewed");

  const installed = preview(ws.server, INSTALLED);
  assert.deepEqual(installed.revisions, { [TOOLS_REL]: revisionOf(ws.toolsFile), [DOCKER_REL]: null });
  assert.deepEqual(installed.plan.changes.map((c) => c.file).sort(), [DOCKER_REL, TOOLS_REL].sort());
  assert.equal(fs.readFileSync(ws.toolsFile, "utf8"), TOOLS_START, "a preview writes nothing");
  assert.equal(fs.existsSync(ws.dockerfile), false);
});

test("the save of a reviewed request writes exactly the files the preview showed", () => {
  const ws = workspace();
  const shown = preview(ws.server, INSTALLED);
  const answer = save(ws.server, { ...INSTALLED, revisions: shown.revisions });
  assert.equal(answer.created.id, "acme-lint");
  assert.deepEqual([...answer.created.written].sort(), [DOCKER_REL, TOOLS_REL].sort());
  for (const change of shown.plan.changes) {
    assert.equal(fs.readFileSync(path.join(ws.dir, ...change.file.split("/")), "utf8"), change.after, `${change.file} is what the review showed`);
  }
});

test("a tools.yml that changed after the preview refuses the save and nothing is written", () => {
  const ws = workspace();
  const shown = preview(ws.server, INSTALLED);
  const moved = `${TOOLS_START}  other:\n    adapter: file-size\n    capabilities: [file-size]\n    maxLines: 30\n`;
  fs.writeFileSync(ws.toolsFile, moved);
  assert.throws(() => save(ws.server, { ...INSTALLED, revisions: shown.revisions }), conflict);
  assert.equal(fs.readFileSync(ws.toolsFile, "utf8"), moved, "the change made outside is kept");
  assert.equal(fs.existsSync(ws.dockerfile), false, "the other file of the review is not written either");

  // Reviewing again binds the save to the file as it is now.
  const again = preview(ws.server, INSTALLED);
  save(ws.server, { ...INSTALLED, revisions: again.revisions });
  const text = fs.readFileSync(ws.toolsFile, "utf8");
  assert.match(text, /^ {2}other:$/m);
  assert.match(text, /^ {2}acme-lint:$/m);
});

test("a Dockerfile that appeared or changed after the preview refuses the save", () => {
  const ws = workspace();
  const shown = preview(ws.server, INSTALLED);
  // Reviewed as "new file": someone created it meanwhile.
  fs.mkdirSync(path.dirname(ws.dockerfile), { recursive: true });
  const theirs = "ARG JGATES_TOOLS\nFROM ${JGATES_TOOLS}\nRUN echo theirs\n";
  fs.writeFileSync(ws.dockerfile, theirs);
  assert.throws(() => save(ws.server, { ...INSTALLED, revisions: shown.revisions }), conflict);
  assert.equal(fs.readFileSync(ws.dockerfile, "utf8"), theirs);
  assert.equal(fs.readFileSync(ws.toolsFile, "utf8"), TOOLS_START, "tools.yml did not change, and is not written when the Dockerfile moved");

  // Reviewed over an existing Dockerfile: a later edit of it is a conflict too.
  const second = preview(ws.server, INSTALLED);
  assert.equal(second.revisions[DOCKER_REL], revisionOf(ws.dockerfile));
  fs.appendFileSync(ws.dockerfile, "RUN echo more\n");
  assert.throws(() => save(ws.server, { ...INSTALLED, revisions: second.revisions }), conflict);
  assert.equal(fs.readFileSync(ws.toolsFile, "utf8"), TOOLS_START);
});

test("a save without the revisions of a review, or with only part of them, is refused", () => {
  const ws = workspace();
  const body = toolRoute("POST", "/api/tools/custom/save").body;
  assert.ok(body.required.includes("revisions"), "the body schema requires the revisions");
  assert.equal(toolRoute("POST", "/api/tools/custom/preview").body.required.includes("revisions"), false, "the preview takes the same request without them");

  // The handler itself refuses too (the routes are also called in process, past the schema).
  assert.throws(() => save(ws.server, INSTALLED), conflict);
  const shown = preview(ws.server, INSTALLED);
  assert.throws(() => save(ws.server, { ...INSTALLED, revisions: { [TOOLS_REL]: shown.revisions[TOOLS_REL] } }), conflict, "the Dockerfile of the review is missing from the map");
  // A file the review did not cover cannot be vouched for either.
  assert.throws(() => save(ws.server, { ...OWN, revisions: { ...shown.revisions } }), conflict, "the request without install does not read the Dockerfile");
  assert.equal(fs.readFileSync(ws.toolsFile, "utf8"), TOOLS_START);
  assert.equal(fs.existsSync(ws.dockerfile), false);
});

test("a saved tool is reviewed in place: the replacement is refused when the saved entry changed meanwhile", () => {
  const ws = workspace();
  save(ws.server, { ...OWN, revisions: preview(ws.server, OWN).revisions });
  const first = fs.readFileSync(ws.toolsFile, "utf8");

  const changed = { ...OWN, command: "acme-lint-2", replace: true };
  const shown = preview(ws.server, changed);
  assert.equal(fs.readFileSync(ws.toolsFile, "utf8"), first, "the saved tool stays as it is while it is reviewed");
  fs.writeFileSync(ws.toolsFile, first.replace("command: acme-lint", "command: acme-lint-by-hand"));
  assert.throws(() => save(ws.server, { ...changed, revisions: shown.revisions }), conflict);
  assert.match(fs.readFileSync(ws.toolsFile, "utf8"), /command: acme-lint-by-hand/);
});

test("a tool saved under another name before leaves in the same reviewed write, and only an own tool does", () => {
  const ws = workspace();
  save(ws.server, { ...OWN, revisions: preview(ws.server, OWN).revisions });
  const tested = path.join(ws.home, "workspaces", "w", "own-tools-tested.json");
  fs.mkdirSync(path.dirname(tested), { recursive: true });
  fs.writeFileSync(tested, JSON.stringify({ "acme-lint": "2026-01-01T00:00:00.000Z" }));
  const before = fs.readFileSync(ws.toolsFile, "utf8");

  const renamed = { ...OWN, id: "acme-check", supersedes: "acme-lint" };
  const shown = preview(ws.server, renamed);
  assert.equal(shown.plan.superseded, "acme-lint");
  const change = shown.plan.changes.find((c) => c.file === TOOLS_REL);
  assert.match(change.diff, /^-\s{2}acme-lint:$/m, "the diff shows the old entry leaving");
  assert.match(change.diff, /^\+\s{2}acme-check:$/m, "and the new one arriving");
  assert.equal(fs.readFileSync(ws.toolsFile, "utf8"), before, "the preview removes nothing");

  const answer = save(ws.server, { ...renamed, revisions: shown.revisions });
  assert.equal(answer.created.superseded, "acme-lint");
  const text = fs.readFileSync(ws.toolsFile, "utf8");
  assert.equal(text, change.after, "one write, the one of the review");
  assert.doesNotMatch(text, /acme-lint:/);
  assert.match(text, /^ {2}acme-check:$/m);
  assert.match(text, /^ {2}file-size:$/m, "the other tools stay");
  assert.deepEqual(JSON.parse(fs.readFileSync(tested, "utf8")), {}, "the old name leaves no tested record");

  // A name that is not an own tool is never removed this way, and the diff says so by not showing a removal.
  const other = preview(ws.server, { ...OWN, id: "acme-third", supersedes: "file-size" });
  assert.equal(other.plan.superseded, null);
  assert.doesNotMatch(other.plan.changes.find((c) => c.file === TOOLS_REL).diff, /^-\s{2}file-size:$/m);
  // Without `replace`, a name that exists stays a refusal: the dialog sends `replace` only for the entry it opened or saved.
  assert.throws(() => preview(ws.server, { ...OWN, id: "acme-check" }), (error) => error.code === "ID_EXISTS");
});

test("a draft is saved from a list only as the diff of that list showed it", () => {
  const ws = workspace("schemaVersion: 1\ntools:\n  ruff:\n    adapter: ruff\n    config: pyproject.toml\n");
  const pyproject = path.join(ws.dir, "pyproject.toml");
  fs.writeFileSync(pyproject, PYPROJECT);
  const params = { instance: "ruff", binding: "config" };
  const put = (text) => draftRoute("PUT", "/api/drafts/:instance/:binding").handler({ params, query: {}, body: { text, baseRevision: revisionOf(pyproject) }, server: ws.server });
  const view = () => draftRoute("GET", "/api/drafts/:instance/:binding").handler({ params, query: {}, server: ws.server }).json.draft;
  const saveDraft = (body) => draftRoute("POST", "/api/drafts/:instance/:binding/save").handler({ params, query: {}, body, server: ws.server }).json;
  const reviewChanged = (error) => conflict(error) && error.details.reviewChanged === true;
  const EDIT_A = PYPROJECT.replace('select = ["E", "F"]', 'select = ["E", "F", "I"]');
  const EDIT_B = PYPROJECT.replace('select = ["E", "F"]', 'select = ["E"]');

  put(EDIT_A);
  const shown = view();
  assert.match(shown.reviewHash, /^[0-9a-f]{64}$/);
  assert.match(shown.diff, /\+select = \["E", "F", "I"\]/);
  const listed = draftRoute("GET", "/api/drafts").handler({ params: {}, query: {}, server: ws.server }).json.drafts;
  assert.equal(listed[0].reviewHash, shown.reviewHash, "the list of the plan review names the same version");

  // The draft is typed again elsewhere: the diff that was shown is not the change a save would write.
  put(EDIT_B);
  assert.throws(() => saveDraft({ reviewHash: shown.reviewHash }), reviewChanged);
  assert.equal(fs.readFileSync(pyproject, "utf8"), PYPROJECT, "nothing was written");
  assert.equal(view().text, EDIT_B, "the draft is kept");

  // The file moves on disk after the diff was shown.
  const second = view();
  assert.notEqual(second.reviewHash, shown.reviewHash);
  const moved = `${PYPROJECT}\n[tool.other]\nwidth = 100\n`;
  fs.writeFileSync(pyproject, moved);
  assert.throws(() => saveDraft({ reviewHash: second.reviewHash }), reviewChanged);
  assert.equal(fs.readFileSync(pyproject, "utf8"), moved);

  // A caller that reviews nothing keeps the contract of the draft's own revision: the document conflict, with its texts.
  assert.throws(() => saveDraft({}), (error) => conflict(error) && error.details.reviewChanged === undefined && typeof error.details.conflict === "object");

  // Typed again over the file as it is now and reviewed again: the save goes through and writes that text.
  const EDIT_C = moved.replace("width = 100", "width = 120");
  put(EDIT_C);
  const third = view();
  assert.equal(saveDraft({ reviewHash: third.reviewHash }).save.status, "saved");
  assert.equal(fs.readFileSync(pyproject, "utf8"), EDIT_C);
  assert.equal(view(), null, "the saved draft is gone");
});
