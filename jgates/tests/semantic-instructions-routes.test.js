import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The routes of the screen "AI review > Instructions" (server/routes/semantic-instructions.ts): the list of the methods
// with their parts and the state of each, one part with its texts, saving the project's text of a part (with every
// refusal of the core's validation), removing it, the revision the editor read, the governed lock and the safety of
// the names a request carries. The handlers are called directly, as the screen's requests reach them after the router;
// the schemas the router checks first are exercised through the router itself. Nothing here calls a model.

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(here, "..", "dist");
const mod = (p) => import(pathToFileURL(path.join(DIST, p)).href);

const cleanups = [];
test.after(() => {
  for (const fn of cleanups.reverse()) fn();
});
const tmp = (prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
};

delete process.env.JGATES_POLICY_DIR;
const { routes } = await mod("server/routes/semantic-instructions.js");
const { setLocale, getLocale } = await mod("i18n/index.js");
const { instructionMethods } = await mod("core/semantic/index.js");
const { investigationModuleFor } = await mod("core/semantic-modules/index.js");
const startLocale = getLocale();
setLocale("en");
test.after(() => setLocale(startLocale));

const route = (method, routePath) => {
  const found = routes.find((r) => r.method === method && r.path === routePath);
  assert.ok(found, `${method} ${routePath}`);
  return found;
};
const LIST = route("GET", "/api/semantic/instructions");
const PART = route("GET", "/api/semantic/instructions/part");
const SAVE = route("PUT", "/api/config/semantic/instructions");
const REMOVE = route("DELETE", "/api/config/semantic/instructions");

const FOLDER = ".jgates/ai-review";
const LIMIT = 64 * 1024;
const DIMENSIONS = ["functional-correctness", "tests", "maintainability", "architecture", "performance-reliability", "security"];
const sha256 = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");

/** A project folder and the server context a handler gets. */
function project(prefix = "jgates-ins-routes-") {
  const dir = tmp(prefix);
  const log = [];
  return { dir, log, server: { projectDir: dir, policyMode: false, log: (line) => log.push(line) } };
}
const fileOf = (dir, rel) => path.join(dir, ".jgates", "ai-review", ...rel.split("/"));
function writeByHand(dir, rel, content) {
  fs.mkdirSync(path.dirname(fileOf(dir, rel)), { recursive: true });
  fs.writeFileSync(fileOf(dir, rel), content);
}
const list = (p) => LIST.handler({ server: p.server }).json;
const part = (p, query) => PART.handler({ server: p.server, query }).json.part;
const save = (p, body) => SAVE.handler({ server: p.server, body }).json;
const remove = (p, query) => REMOVE.handler({ server: p.server, query }).json;
const methodOf = (doc, id) => doc.methods.find((m) => m.id === id);
const partOf = (doc, id, name) => methodOf(doc, id).parts.find((x) => x.part === name);
/** Every file and folder under a directory, to prove that a refused request left nothing behind. */
const tree = (dir) => fs.readdirSync(dir, { recursive: true }).map((entry) => String(entry).split(path.sep).join("/")).sort();

/** The refusal a handler throws (HttpError: status, code, message, details). */
function refusal(work) {
  try {
    work();
  } catch (error) {
    return error;
  }
  return assert.fail("the request was not refused");
}
const refused = (work, status, code) => {
  const error = refusal(work);
  assert.deepEqual([error.status, error.code], [status, code], error.message);
  return error;
};

test("list: every method of the build with its parts in the order a review uses them, the state of each and no text", () => {
  const p = project();
  const doc = list(p);
  assert.deepEqual([doc.status, doc.folder, doc.source, doc.limitBytes, doc.editable, doc.locked], ["OK", FOLDER, "project", LIMIT, true, null]);
  assert.deepEqual(doc.problems, []);
  assert.deepEqual(doc.methods.map((m) => m.id), instructionMethods().map((m) => m.id));
  assert.ok(doc.methods.length >= 10 && doc.methods.every((m) => m.available && !m.customized));

  const general = methodOf(doc, "general-review");
  assert.deepEqual(general.criteriaStages, ["evidence-planning", "hunting"]);
  assert.deepEqual(general.parts.map((x) => [x.part, x.mode, x.file, x.state]), [
    ["objective", "replace", `${FOLDER}/general-review/objective.md`, "default"],
    ["criteria", "replace", `${FOLDER}/general-review/criteria.md`, "default"],
    ["stage:evidence-planning", "replace", `${FOLDER}/general-review/evidence-planning.md`, "default"],
    ["stage-append:evidence-planning", "append", `${FOLDER}/general-review/evidence-planning.append.md`, "default"],
    ["stage:hunting", "replace", `${FOLDER}/general-review/hunting.md`, "default"],
    ["stage-append:hunting", "append", `${FOLDER}/general-review/hunting.append.md`, "default"],
    ["stage:coverage-pass", "replace", `${FOLDER}/general-review/coverage-pass.md`, "default"],
    ["stage-append:coverage-pass", "append", `${FOLDER}/general-review/coverage-pass.append.md`, "default"],
    ["stage:challenge", "replace", `${FOLDER}/general-review/challenge.md`, "default"],
    ["stage-append:challenge", "append", `${FOLDER}/general-review/challenge.append.md`, "default"],
    ["extra", "append", `${FOLDER}/general-review/extra.md`, "default"],
  ]);
  assert.deepEqual(partOf(doc, "general-review", "stage:hunting").stage.id, "hunting");
  // A method without a criteria block has no criteria part.
  assert.equal(methodOf(doc, "security-audit").parts.some((x) => x.part === "criteria"), false);
  assert.deepEqual([doc.global.method, doc.global.part, doc.global.mode, doc.global.file, doc.global.state, doc.global.sha256], [null, "global-extra", "append", `${FOLDER}/extra.md`, "default", null]);
  // The list carries no text: the texts come one part at a time.
  for (const x of [doc.global, ...doc.methods.flatMap((m) => m.parts)]) assert.ok(!("defaultText" in x) && !("currentText" in x), x.part);
  assert.ok(!JSON.stringify(doc).includes(investigationModuleFor(["general-review"]).objective));

  // Files written by hand show as customized, with the hash of the text as it is used.
  writeByHand(p.dir, "general-review/extra.md", "Prefer small functions.\r\n");
  writeByHand(p.dir, "general-review/hunting.md", "Hunt only in src.\n");
  writeByHand(p.dir, "extra.md", "Dates are UTC.\n");
  const after = list(p);
  assert.deepEqual([partOf(after, "general-review", "extra").state, partOf(after, "general-review", "extra").sha256], ["customized", sha256("Prefer small functions.")]);
  assert.equal(partOf(after, "general-review", "stage:hunting").state, "customized");
  assert.equal(partOf(after, "general-review", "stage-append:hunting").state, "default");
  assert.deepEqual([after.global.state, after.global.sha256], ["customized", sha256("Dates are UTC.")]);
  // The text added to every method counts for each of them (a review records it), while their own parts stay default.
  assert.equal(methodOf(after, "security-audit").customized, true);
  assert.ok(methodOf(after, "security-audit").parts.every((x) => x.state === "default"));
  assert.deepEqual(after.problems, []);
});

test("read one part: the method's own text and the project's text; the shared part needs no method; an unknown one is 404 in the person's language", () => {
  const p = project();
  const hunting = investigationModuleFor(["general-review"]).stages.find((s) => s.id === "hunting").instructions;
  const answer = PART.handler({ server: p.server, query: { method: "general-review", part: "stage:hunting" } });
  assert.deepEqual([answer.status, answer.json.status, answer.json.limitBytes, answer.json.editable, answer.json.locked], [200, "OK", LIMIT, true, null]);
  assert.deepEqual([answer.json.part.defaultText, answer.json.part.currentText, answer.json.part.state, answer.json.part.sha256], [hunting, null, "default", null]);
  // An addition has no text of the method.
  assert.equal(part(p, { method: "general-review", part: "stage-append:hunting" }).defaultText, null);
  assert.equal(part(p, { method: "general-review", part: "extra" }).defaultText, null);

  writeByHand(p.dir, "general-review/hunting.md", "\r\nHunt only in src.\r\n\r\n");
  writeByHand(p.dir, "extra.md", "Dates are UTC.\n");
  const replaced = part(p, { method: "general-review", part: "stage:hunting" });
  assert.deepEqual([replaced.currentText, replaced.state, replaced.sha256, replaced.sameAsDefault, replaced.defaultText], ["Hunt only in src.", "customized", sha256("Hunt only in src."), false, hunting]);
  const shared = part(p, { part: "global-extra" });
  assert.deepEqual([shared.method, shared.currentText, shared.defaultText, shared.file], [null, "Dates are UTC.", null, `${FOLDER}/extra.md`]);
  // A replacement that holds exactly the method's own text says so.
  writeByHand(p.dir, "general-review/hunting.md", `${hunting}\n`);
  assert.equal(part(p, { method: "general-review", part: "stage:hunting" }).sameAsDefault, true);

  for (const query of [{ method: "no-such-method", part: "extra" }, { method: "security-audit", part: "criteria" }, { method: "general-review", part: "stage:no-such-stage" }, { part: "extra" }, { method: "general-review", part: "global-extra" }]) {
    const error = refused(() => PART.handler({ server: p.server, query }), 404, "INSTRUCTION_PART_NOT_FOUND");
    assert.match(error.message, /^This version has no such part of the review instructions: /);
    assert.ok(error.message.includes(query.part) && error.fix);
  }
  setLocale("pt-BR");
  try {
    assert.match(refusal(() => PART.handler({ server: p.server, query: { part: "extra" } })).message, /^Esta versão não tem essa parte das instruções de revisão: extra\.$/);
  } finally {
    setLocale("en");
  }
});

test("the size limit holds for what is read: a file above it is a problem of its part and its content never comes back", () => {
  const p = project();
  writeByHand(p.dir, "general-review/extra.md", `MARK-TOO-LARGE ${"x".repeat(LIMIT)}`);
  const read = PART.handler({ server: p.server, query: { method: "general-review", part: "extra" } }).json;
  assert.deepEqual([read.part.currentText, read.part.state, read.part.sha256], [null, "default", null]);
  assert.deepEqual(read.part.problems.map((x) => [x.code, x.part, x.method]), [["SEMANTIC_INSTRUCTIONS_TOO_LARGE", "extra", "general-review"]]);
  assert.ok(!JSON.stringify(read).includes("MARK-TOO-LARGE") && !JSON.stringify(list(p)).includes("MARK-TOO-LARGE"));
  // The save route accepts a text of the largest size with the escapes JSON adds, and nothing far beyond it.
  assert.equal(SAVE.maxBody, 4 * LIMIT);
  assert.equal(SAVE.body.properties.text.maxLength, 2 * LIMIT);
});

test("save: creates and replaces the file through the core, answers the part and the list, and honors the revision the editor read", () => {
  const p = project();
  const extra = { method: "general-review", part: "extra" };
  const created = SAVE.handler({ server: p.server, body: { ...extra, text: "Prefer small functions.\r\n\r\n", expected: null } });
  assert.equal(created.status, 200);
  assert.deepEqual(created.json.save, { file: `${FOLDER}/general-review/extra.md`, sha256: sha256("Prefer small functions.") });
  // Stored as it is used: LF line endings and one final line break.
  assert.equal(fs.readFileSync(fileOf(p.dir, "general-review/extra.md"), "utf8"), "Prefer small functions.\n");
  assert.deepEqual([created.json.part.state, created.json.part.currentText, created.json.part.sha256], ["customized", "Prefer small functions.", sha256("Prefer small functions.")]);
  assert.equal(partOf(created.json.instructions, "general-review", "extra").state, "customized");
  assert.equal(methodOf(created.json.instructions, "general-review").customized, true);
  assert.deepEqual(p.log, [`semantic instruction saved: ${FOLDER}/general-review/extra.md`]);

  // The same editor state sent again no longer matches the file: nothing is overwritten.
  const stale = refused(() => save(p, { ...extra, text: "Another text.", expected: null }), 409, "REVISION_CONFLICT");
  assert.equal(stale.details.currentRevision, sha256("Prefer small functions."));
  assert.ok(stale.message.includes(`${FOLDER}/general-review/extra.md`) && stale.fix);
  assert.equal(fs.readFileSync(fileOf(p.dir, "general-review/extra.md"), "utf8"), "Prefer small functions.\n");
  // With the revision that was read, the text is replaced.
  const replaced = save(p, { ...extra, text: "Prefer pure functions.", expected: created.json.save.sha256 });
  assert.equal(fs.readFileSync(fileOf(p.dir, "general-review/extra.md"), "utf8"), "Prefer pure functions.\n");
  // A change made by hand after the read is a conflict too.
  writeByHand(p.dir, "general-review/extra.md", "Edited in the editor of the person.\n");
  refused(() => save(p, { ...extra, text: "Lost update.", expected: replaced.save.sha256 }), 409, "REVISION_CONFLICT");
  assert.equal(fs.readFileSync(fileOf(p.dir, "general-review/extra.md"), "utf8"), "Edited in the editor of the person.\n");

  // A stage may have a replacement and an addition at once, each in its own file.
  save(p, { method: "general-review", part: "stage:hunting", text: "Hunt only in src.", expected: null });
  const both = save(p, { method: "general-review", part: "stage-append:hunting", text: "Look twice at SQL.", expected: null });
  assert.deepEqual(fs.readdirSync(fileOf(p.dir, "general-review")).sort(), ["extra.md", "hunting.append.md", "hunting.md"]);
  assert.deepEqual(["stage:hunting", "stage-append:hunting"].map((name) => partOf(both.instructions, "general-review", name).state), ["customized", "customized"]);
  // The text added to every method goes directly in the folder.
  const shared = save(p, { method: null, part: "global-extra", text: "Dates are UTC.", expected: null });
  assert.equal(fs.readFileSync(fileOf(p.dir, "extra.md"), "utf8"), "Dates are UTC.\n");
  assert.deepEqual([shared.part.method, shared.part.state, shared.instructions.global.state], [null, "customized", "customized"]);
  assert.deepEqual(shared.instructions.problems, []);
});

test("save: each refusal of the validation comes back with its code and its sentence, and writes nothing", () => {
  const p = project();
  const without = (id) => DIMENSIONS.filter((d) => d !== id).map((d) => `- ${d}: a rule`).join("\n");
  const cases = [
    { name: "an empty text", body: { method: "general-review", part: "extra", text: " \r\n\n" }, status: 422, code: "SEMANTIC_INSTRUCTIONS_EMPTY", file: `${FOLDER}/general-review/extra.md`, says: /is empty/ },
    { name: "a text above the limit", body: { method: "general-review", part: "extra", text: "x".repeat(LIMIT + 1) }, status: 422, code: "SEMANTIC_INSTRUCTIONS_TOO_LARGE", file: `${FOLDER}/general-review/extra.md`, says: /has 65537 bytes; an instruction file may have at most 65536/ },
    { name: "a text that is not text", body: { method: "general-review", part: "extra", text: "a\u0000b" }, status: 422, code: "SEMANTIC_INSTRUCTIONS_NOT_TEXT", file: `${FOLDER}/general-review/extra.md`, says: /is not UTF-8 text/ },
    { name: "general-review criteria that lost a dimension id", body: { method: "general-review", part: "criteria", text: `Only these.\n${without("architecture")}` }, status: 422, code: "SEMANTIC_INSTRUCTIONS_CRITERIA", file: `${FOLDER}/general-review/criteria.md`, says: /does not name the dimension id architecture/ },
    { name: "an empty text for every method", body: { method: null, part: "global-extra", text: "" }, status: 422, code: "SEMANTIC_INSTRUCTIONS_EMPTY", file: `${FOLDER}/extra.md`, says: /is empty/ },
    { name: "a method that does not exist", body: { method: "no-such-method", part: "extra", text: "Text." }, status: 404, code: "SEMANTIC_INSTRUCTIONS_UNKNOWN_METHOD", file: `${FOLDER}/no-such-method`, says: /Method folders: general-review, security-audit, / },
    { name: "a stage the method does not have", body: { method: "general-review", part: "stage:no-such-stage", text: "Text." }, status: 404, code: "SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE", file: `${FOLDER}/general-review/`, says: /hunting\.md/ },
    { name: "criteria of a method without a criteria block", body: { method: "security-audit", part: "criteria", text: "Text." }, status: 404, code: "SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE", file: `${FOLDER}/security-audit/`, says: /reconnaissance\.md/ },
  ];
  for (const c of cases) {
    const error = refused(() => save(p, { ...c.body, expected: null }), c.status, c.code);
    assert.ok(error.message.includes(c.file), `${c.name}: ${error.message}`);
    assert.match(error.message, c.says, c.name);
    assert.equal(error.details.problems.length, 1, c.name);
    assert.deepEqual([error.details.problems[0].code, error.details.problems[0].message], [c.code, error.message], c.name);
    assert.equal(fs.existsSync(path.join(p.dir, ".jgates")), false, `${c.name}: a refused text writes nothing`);
  }
  assert.deepEqual(p.log, []);
  // A criteria text that names every id is accepted, whatever else it says.
  assert.equal(save(p, { method: "general-review", part: "criteria", text: `Only these.\n${without("none")}`, expected: null }).part.state, "customized");
  // The sentence follows the language of the person; the code stays.
  setLocale("pt-BR");
  try {
    const translated = refused(() => save(p, { method: "general-review", part: "extra", text: "   ", expected: null }), 422, "SEMANTIC_INSTRUCTIONS_EMPTY");
    assert.match(translated.message, /\.jgates\/ai-review\/general-review\/extra\.md está vazio/);
  } finally {
    setLocale("en");
  }
});

test("a file with a problem: the list names it with its part, saving a text over it or removing it solves it; a stray file belongs to no part", () => {
  const p = project();
  writeByHand(p.dir, "general-review/extra.md", "  \n");
  writeByHand(p.dir, "general-review/huntng.md", "A typo in the name.\n");
  writeByHand(p.dir, "notes.txt", "todo\n");
  writeByHand(p.dir, "general-reveiw/extra.md", "A typo in the folder.\n");
  const doc = list(p);
  const byFile = Object.fromEntries(doc.problems.map((x) => [x.file, x]));
  assert.deepEqual(Object.keys(byFile).sort(), [`${FOLDER}/general-reveiw`, `${FOLDER}/general-review/extra.md`, `${FOLDER}/general-review/huntng.md`, `${FOLDER}/notes.txt`]);
  assert.deepEqual([byFile[`${FOLDER}/general-review/extra.md`].code, byFile[`${FOLDER}/general-review/extra.md`].method, byFile[`${FOLDER}/general-review/extra.md`].part], ["SEMANTIC_INSTRUCTIONS_EMPTY", "general-review", "extra"]);
  assert.deepEqual([byFile[`${FOLDER}/general-review/huntng.md`].code, byFile[`${FOLDER}/general-review/huntng.md`].method, byFile[`${FOLDER}/general-review/huntng.md`].part], ["SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE", "general-review", null]);
  assert.deepEqual([byFile[`${FOLDER}/notes.txt`].code, byFile[`${FOLDER}/notes.txt`].method, byFile[`${FOLDER}/notes.txt`].part], ["SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE", null, null]);
  assert.deepEqual([byFile[`${FOLDER}/general-reveiw`].code, byFile[`${FOLDER}/general-reveiw`].part], ["SEMANTIC_INSTRUCTIONS_UNKNOWN_METHOD", null]);
  // Every problem is a sentence that names its file, never only a code.
  for (const x of doc.problems) assert.ok(x.message.includes(x.file) && !x.message.includes("SEMANTIC_INSTRUCTIONS_"), x.message);
  // The part whose file is empty carries the problem; the others carry none.
  const extra = partOf(doc, "general-review", "extra");
  assert.deepEqual([extra.state, extra.sha256, extra.problems.map((x) => x.code)], ["default", null, ["SEMANTIC_INSTRUCTIONS_EMPTY"]]);
  assert.deepEqual(partOf(doc, "general-review", "objective").problems, []);
  assert.deepEqual(doc.global.problems, []);

  // A text saved over the empty file (the editor read no usable text, so it expects none) solves that problem.
  const fixed = save(p, { method: "general-review", part: "extra", text: "Our rules.", expected: null });
  assert.deepEqual(fixed.part.problems, []);
  assert.equal(fixed.instructions.problems.length, 3);
  // An empty file is removed without a revision, since none could be read.
  writeByHand(p.dir, "general-review/hunting.append.md", "");
  assert.equal(list(p).problems.length, 4);
  const removed = remove(p, { method: "general-review", part: "stage-append:hunting" });
  assert.deepEqual(removed.removal, { file: `${FOLDER}/general-review/hunting.append.md`, removed: true });
  assert.equal(removed.instructions.problems.length, 3);
});

test("remove: deletes the project's file so the method's own text applies again, honors the revision, and removing twice is no error", () => {
  const p = project();
  const saved = save(p, { method: "general-review", part: "stage:hunting", text: "Hunt only in src.", expected: null });
  const shared = save(p, { method: null, part: "global-extra", text: "Dates are UTC.", expected: null });
  const target = { method: "general-review", part: "stage:hunting" };

  // Without the revision that was read (or with another one) nothing is removed.
  refused(() => remove(p, target), 409, "REVISION_CONFLICT");
  refused(() => remove(p, { ...target, expected: sha256("something else") }), 409, "REVISION_CONFLICT");
  assert.equal(fs.existsSync(fileOf(p.dir, "general-review/hunting.md")), true);

  const answer = REMOVE.handler({ server: p.server, query: { ...target, expected: saved.save.sha256 } });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json.removal, { file: `${FOLDER}/general-review/hunting.md`, removed: true });
  assert.deepEqual([answer.json.part.state, answer.json.part.currentText, answer.json.part.sha256], ["default", null, null]);
  assert.equal(partOf(answer.json.instructions, "general-review", "stage:hunting").state, "default");
  assert.equal(fs.existsSync(fileOf(p.dir, "general-review")), false, "the method's folder goes when it is left empty");
  assert.equal(p.log.at(-1), `semantic instruction removed: ${FOLDER}/general-review/hunting.md`);
  // Removing what is already gone answers that nothing was removed.
  assert.deepEqual(remove(p, target).removal, { file: `${FOLDER}/general-review/hunting.md`, removed: false });

  const gone = remove(p, { part: "global-extra", expected: shared.save.sha256 });
  assert.deepEqual([gone.removal.removed, gone.instructions.global.state], [true, "default"]);
  assert.equal(fs.existsSync(fileOf(p.dir, "extra.md")), false);
  assert.ok(gone.instructions.methods.every((m) => !m.customized));

  refused(() => remove(p, { method: "no-such-method", part: "extra" }), 404, "SEMANTIC_INSTRUCTIONS_UNKNOWN_METHOD");
  refused(() => remove(p, { method: "general-review", part: "stage:no-such-stage" }), 404, "SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE");
  refused(() => remove(p, { part: "extra" }), 404, "SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE");
});

test("governed mode: reading says the policy locks it, the writes are refused by the handlers and by the server's own lock; a policy being edited is written", async () => {
  const { MUTATING_ROUTES, modeRefusal, setPolicyEditing } = await mod("server/policy-mode.js");
  const p = project();
  const saved = save(p, { method: "general-review", part: "extra", text: "Our rules.", expected: null });
  const before = tree(p.dir);
  assert.equal(MUTATING_ROUTES["PUT /api/config/semantic/instructions"], "project-config");
  assert.equal(MUTATING_ROUTES["DELETE /api/config/semantic/instructions"], "project-config");
  assert.equal(modeRefusal("PUT", "/api/config/semantic/instructions"), null, "the local mode writes");

  process.env.JGATES_POLICY_DIR = path.join(tmp("jgates-ins-policy-"), "company-policy");
  try {
    const doc = list(p);
    assert.deepEqual([doc.editable, doc.locked], [false, { reason: "governed", policy: "company-policy" }]);
    assert.equal(partOf(doc, "general-review", "extra").state, "customized", "what the project has is still shown");
    const read = PART.handler({ server: p.server, query: { method: "general-review", part: "extra" } }).json;
    assert.deepEqual([read.editable, read.locked.policy, read.part.currentText], [false, "company-policy", "Our rules."]);

    const locked = refused(() => save(p, { method: "general-review", part: "extra", text: "Changed.", expected: saved.save.sha256 }), 403, "GOVERNED_LOCKED");
    assert.match(locked.message, /company-policy/);
    refused(() => save(p, { method: null, part: "global-extra", text: "New.", expected: null }), 403, "GOVERNED_LOCKED");
    refused(() => remove(p, { method: "general-review", part: "extra", expected: saved.save.sha256 }), 403, "GOVERNED_LOCKED");
    assert.deepEqual(tree(p.dir), before);
    assert.equal(fs.readFileSync(fileOf(p.dir, "general-review/extra.md"), "utf8"), "Our rules.\n");

    // The server refuses the same routes before a handler runs, and leaves the reads open.
    for (const method of ["PUT", "DELETE"]) {
      const refusedByMode = modeRefusal(method, "/api/config/semantic/instructions");
      assert.deepEqual([refusedByMode?.status, refusedByMode?.code], [403, "GOVERNED_LOCKED"], method);
    }
    assert.equal(modeRefusal("GET", "/api/semantic/instructions"), null);
    assert.equal(modeRefusal("GET", "/api/semantic/instructions/part"), null);
  } finally {
    delete process.env.JGATES_POLICY_DIR;
  }

  // While the interface edits a CI policy the folder is the policy itself: its instructions are the ones written.
  const policy = project("jgates-ins-policy-edit-");
  setPolicyEditing(policy.dir);
  try {
    assert.equal(modeRefusal("PUT", "/api/config/semantic/instructions"), null);
    const written = SAVE.handler({ server: { ...policy.server, policyMode: true }, body: { method: null, part: "global-extra", text: "Policy rules.", expected: null } }).json;
    assert.equal(written.instructions.editable, true);
    assert.equal(fs.readFileSync(fileOf(policy.dir, "extra.md"), "utf8"), "Policy rules.\n");
  } finally {
    setPolicyEditing(null);
  }
});

test("path safety: the router's schemas refuse anything shaped like a path, and a name that reaches a handler never becomes one", async (t) => {
  const { Router } = await mod("server/router.js");
  const router = await Router.load();
  const compiled = (method, routePath) => {
    const found = router.match(method, routePath);
    assert.ok(found && "route" in found, `${method} ${routePath}`);
    return found.route;
  };
  const body = compiled("PUT", "/api/config/semantic/instructions").body;
  const valid = { method: "general-review", part: "stage:hunting", text: "Text.", expected: null };
  assert.equal(body(valid), true);
  assert.equal(body({ method: null, part: "global-extra", text: "Text.", expected: "a".repeat(64) }), true);
  const hostileNames = ["..", "../outside", "general-review/..", "general-review\\..", "C:\\Windows", "/etc", ".git", "General-Review", "a", ""];
  for (const method of hostileNames) assert.equal(body({ ...valid, method }), false, `method ${JSON.stringify(method)}`);
  const hostileParts = ["..", "../extra", "extra.md", "stage:../hunting", "stage:a/b", "stage:a\\b", "stage:.hidden", "stage:", "hunting.md", "/extra", "extra/../../x", "stage:hunting:again", ""];
  for (const name of hostileParts) assert.equal(body({ ...valid, part: name }), false, `part ${JSON.stringify(name)}`);
  // No field names a file, and the text and the revision have their shapes.
  for (const extra of [{ file: "x.md" }, { path: "../x" }, { dir: "C:\\" }]) assert.equal(body({ ...valid, ...extra }), false, JSON.stringify(extra));
  assert.equal(body({ ...valid, text: 7 }), false);
  assert.equal(body({ ...valid, text: "x".repeat(2 * LIMIT + 1) }), false);
  assert.equal(body({ ...valid, expected: "not-a-hash" }), false);
  for (const missing of ["method", "part", "text", "expected"]) {
    const { [missing]: _left, ...rest } = valid;
    assert.equal(body(rest), false, `without ${missing}`);
  }
  for (const [method, routePath] of [["GET", "/api/semantic/instructions/part"], ["DELETE", "/api/config/semantic/instructions"]]) {
    const query = compiled(method, routePath).query;
    assert.equal(query({ method: "general-review", part: "extra" }), true);
    assert.equal(query({ part: "global-extra" }), true);
    for (const name of hostileNames.filter((n) => n !== "")) assert.equal(query({ method: name, part: "extra" }), false, `${method} method ${name}`);
    for (const name of hostileParts) assert.equal(query({ method: "general-review", part: name }), false, `${method} part ${name}`);
    assert.equal(query({ method: "general-review", part: "extra", file: "x.md" }), false);
    assert.equal(query({ method: "general-review" }), false);
  }
  // The list takes no input at all.
  assert.equal(compiled("GET", "/api/semantic/instructions").query({ dir: ".." }), false);

  // Past the schema (a handler called directly), a hostile name is still only looked up in the registry: every one is
  // refused, and nothing appears in the project or beside it.
  const root = tmp("jgates-ins-safety-");
  const dir = path.join(root, "project");
  fs.mkdirSync(dir);
  const p = { dir, server: { projectDir: dir, policyMode: false, log() {} } };
  const before = tree(root);
  const hostileTargets = [
    { method: "..", part: "extra" },
    { method: "../outside", part: "extra" },
    { method: "general-review/../..", part: "extra" },
    { method: "general-review", part: "../../../outside" },
    { method: "general-review", part: "stage:../../outside" },
    { method: "general-review", part: "extra.md" },
    { method: null, part: "../outside" },
    { method: null, part: "extra" },
    { method: path.join(root, "outside"), part: "extra" },
  ];
  for (const target of hostileTargets) {
    const written = refusal(() => save(p, { ...target, text: "OUTSIDE-MARK", expected: null }));
    assert.equal(written.status, 404, JSON.stringify(target));
    assert.match(written.code, /^SEMANTIC_INSTRUCTIONS_UNKNOWN_(METHOD|FILE)$/);
    assert.equal(refusal(() => remove(p, target)).status, 404, JSON.stringify(target));
    assert.equal(refusal(() => PART.handler({ server: p.server, query: { ...(target.method === null ? {} : { method: target.method }), part: target.part } })).status, 404, JSON.stringify(target));
  }
  assert.deepEqual(tree(root), before);

  // A method folder that is a link out of the project is never written through nor removed from.
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "extra.md"), "OUTSIDE-MARK keep me.\n");
  fs.mkdirSync(path.join(dir, ".jgates", "ai-review"), { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(dir, ".jgates", "ai-review", "general-review"), "junction");
  } catch (error) {
    t.diagnostic(`this machine cannot create a folder link (${error.code}): the link case was not exercised`);
    return;
  }
  const linked = list(p);
  assert.deepEqual(linked.problems.map((x) => x.code), ["SEMANTIC_INSTRUCTIONS_OUTSIDE"]);
  assert.ok(!JSON.stringify(linked).includes("OUTSIDE-MARK"));
  assert.equal(part(p, { method: "general-review", part: "extra" }).currentText, null);
  refused(() => save(p, { method: "general-review", part: "extra", text: "Written through the link.", expected: null }), 409, "SEMANTIC_INSTRUCTIONS_OUTSIDE");
  refused(() => save(p, { method: "general-review", part: "stage:hunting", text: "Written through the link.", expected: null }), 409, "SEMANTIC_INSTRUCTIONS_OUTSIDE");
  refused(() => remove(p, { method: "general-review", part: "extra" }), 409, "SEMANTIC_INSTRUCTIONS_OUTSIDE");
  assert.deepEqual(fs.readdirSync(outside), ["extra.md"]);
  assert.equal(fs.readFileSync(path.join(outside, "extra.md"), "utf8"), "OUTSIDE-MARK keep me.\n");
});
