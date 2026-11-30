import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parsePrompts } from "../dist/adapters/semantic-gate/prompts.js";
import { routes } from "../dist/server/routes/yaml.js";

const rootFile = "jgates.yml";
const prefix = "extensions.semantic-gate";
const field = `${prefix}.prompts.review.file`;
const promptFile = "prompts/review.md";
const rootText = "schemaVersion: 1\n";
const checkRoute = routes.find((route) => route.method === "POST" && route.path === "/api/config/yaml/check");

function project(t) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-audit-c10-"));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const projectDir = path.join(sandbox, "project");
  fs.mkdirSync(path.join(projectDir, "prompts"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, rootFile), rootText);
  return projectDir;
}

async function checkPrompt(projectDir, file) {
  const text = [
    rootText.trimEnd(), "extensions:", "  semantic-gate:", "    prompts:",
    "      review:", "        mode: append", `        file: ${file}`, "",
  ].join("\n");
  const response = await checkRoute.handler({ body: { file: rootFile, text }, server: { projectDir } });
  assert.equal(response.status, 200);
  assert.equal(response.json.valid, true);
  assert.deepEqual(response.json.diagnostics, []);
  assert.equal(fs.readFileSync(path.join(projectDir, rootFile), "utf8"), rootText);
  return response.json.warnings ?? [];
}

function assertWarning(warnings, code, file) {
  assert.equal(warnings.length, 1);
  const warning = warnings[0];
  assert.equal(warning.kind, "reference");
  assert.equal(warning.code, code);
  assert.equal(warning.file, rootFile);
  assert.equal(warning.path, field);
  assert.deepEqual(warning.pathSegments, field.split("."));
  assert.equal(warning.inThisFile, true);
  assert.ok(warning.message.includes(file));
}

test("QA-46: an unsaved missing review prompt produces one reference warning and leaves the YAML valid", async (t) => {
  assertWarning(await checkPrompt(project(t), promptFile), "PROMPT_FILE_MISSING", promptFile);
});

test("QA-46: a prompt present in the project clears the reference warning", async (t) => {
  const dir = project(t);
  fs.writeFileSync(path.join(dir, promptFile), "Use concise examples.\n");
  assert.deepEqual(await checkPrompt(dir, promptFile), []);
});

test("QA-46: an existing prompt outside the project produces one outside reference warning", async (t) => {
  const dir = project(t);
  const outside = "../outside.md";
  fs.writeFileSync(path.resolve(dir, outside), "A harmless prompt outside the project.\n");
  assertWarning(await checkPrompt(dir, outside), "PROMPT_FILE_OUTSIDE", outside);
});

test("QA-46: Semantic settings still reject missing and outside prompt paths and recover when the local file exists", (t) => {
  const dir = project(t);
  const outside = "../outside.md";
  fs.writeFileSync(path.resolve(dir, outside), "A harmless prompt outside the project.\n");
  const parse = (file, problems) => parsePrompts({ review: { mode: "append", file } }, prefix, dir, problems);

  const missing = [];
  assert.deepEqual(parse(promptFile, missing), {});
  assert.deepEqual(missing, [`${field} does not exist or is not a file: ${promptFile}`]);

  const escaped = [];
  assert.deepEqual(parse(outside, escaped), {});
  assert.deepEqual(escaped, [`${field} must stay inside the configuration folder: ${outside}`]);

  const present = [];
  const absolute = path.join(dir, promptFile);
  fs.writeFileSync(absolute, "Use concise examples.\n");
  assert.deepEqual(parse(promptFile, present), { review: { mode: "append", file: promptFile, path: fs.realpathSync(absolute) } });
  assert.deepEqual(present, []);
});
