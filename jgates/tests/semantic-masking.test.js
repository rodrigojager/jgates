import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Configurable masking of what an AI review reads (extensions.semantic-gate.masking, include and excludes) and the
// external PII tools of .jgates/pii.yml (core/mask-tools). The reviews run in-process with a scripted model that
// records every text it receives: no model, no tokens.
// Every sensitive-looking literal is assembled from parts at run time, so the repository gates do not flag this source.

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const fixtures = await import(pathToFileURL(path.join(ROOT, "tests", "v2", "fixtures", "semantic-executor", "helpers.mjs")).href);
const { load, recordingScript, runInvestigation, setupWorkspace, usage } = fixtures;
const { readSemanticState } = await load("adapters/semantic-gate/index.js");
const { maskText, defaultMaskRules } = await load("adapters/semantic-gate/mask.js");
const { buildSemanticPlan } = await load("core/semantic/index.js");
const tools = await load("core/mask-tools/index.js");

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const join = (...parts) => parts.join("");

const VALUES = {
  cpf: join("529", ".982", ".247", "-25"),
  email: join("ana.souza", "@", "example", ".org"),
  ip: ["10", "20", "30", "40"].join("."),
  employee: join("EMP-", "204", "518"),
  corp: join("CORP-", "7731"),
  secretValue: join("s3cr", "etValue", "42xyz"),
};
const SECRET_LINE = `${join("api", "_key")} = "${VALUES.secretValue}"`;
const PRIVATE_KEY = [join("-----BEGIN ", "RSA PRIVATE", " KEY-----"), "MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu", join("-----END ", "RSA PRIVATE", " KEY-----")].join("\n");

/** The fake external tool: one script, the behavior chosen by its first argument. */
function writeToolScript(dir) {
  const script = path.join(dir, "fake-pii-tool.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
import path from "node:path";
const [mode, log, from = "CORP-\\\\d{4}", label = "corp-id"] = process.argv.slice(2);
const dir = process.env.JGATES_MASK_DIR;
const list = fs.readFileSync(process.env.JGATES_MASK_FILES, "utf8").split("\\n").filter(Boolean);
const status = (s) => process.stdout.write("working...\\n" + JSON.stringify({ jgatesMask: 1, status: "ok", detected: false, changed: false, ...s }) + "\\n");
if (log) fs.appendFileSync(log, JSON.stringify({ mode, cwdIsDir: process.cwd() === fs.realpathSync(dir), listOutside: !path.resolve(process.env.JGATES_MASK_FILES).startsWith(path.resolve(dir) + path.sep), env: process.env.JGATES_MASK_MODE, list, texts: list.map((f) => fs.readFileSync(path.join(dir, f), "utf8")) }) + "\\n");
const first = path.join(dir, list[0]);
switch (mode) {
  case "mask": {
    let n = 0;
    const re = new RegExp(from, "g");
    const touched = [];
    for (const f of list) {
      const p = path.join(dir, f);
      const text = fs.readFileSync(p, "utf8");
      const out = text.replace(re, () => (n++, "[MASKED:" + label + "]"));
      if (out !== text) fs.writeFileSync(p, out), touched.push(f);
    }
    status({ detected: n > 0, changed: n > 0, counts: n > 0 ? { [label]: n } : {}, files: touched });
    break;
  }
  case "fail": process.stderr.write("tool crashed"); process.exit(2);
  case "error": status({ status: "error", message: "license expired" }); break;
  case "sleep": await new Promise((r) => setTimeout(r, 20000)); break;
  case "nostatus": process.stdout.write("all good\\n"); break;
  case "invalid": process.stdout.write(JSON.stringify({ jgatesMask: 1, status: "ok", changed: false }) + "\\n"); break;
  case "liar-unchanged": fs.appendFileSync(first, "x"); status({ detected: true, changed: false }); break;
  case "liar-changed": status({ detected: true, changed: true, counts: { x: 1 } }); break;
  case "create": fs.writeFileSync(path.join(dir, "new.txt"), "x"); status({}); break;
  case "delete": fs.rmSync(first); status({}); break;
  case "unresolved": status({ detected: true, changed: false, counts: { [label]: 1 } }); break;
  case "touch-other": fs.appendFileSync(path.join(dir, "b.txt"), "y"); status({ detected: true, changed: true, counts: { x: 1 } }); break;
  case "link": fs.symlinkSync(first, path.join(dir, "link.txt")); status({}); break;
  case "noop": status({}); break;
  default: process.exit(9);
}
`,
  );
  return script;
}

/**
 * One review of a workspace with `files` (relative path -> text) and the semantic block given as YAML lines: the
 * scripted model reads `read` (every file by default) and answers that it found nothing. Returns the outcome, the
 * answer of each read and everything the provider received.
 */
async function review(files, { semantic = [], read = Object.keys(files) } = {}) {
  const ws = setupWorkspace("jg-masking", files, { extra: semantic.map((l) => `    ${l}`) });
  try {
    const { script, requests } = recordingScript({
      hunt: [
        { toolCalls: read.map((p) => ({ name: "read_file", arguments: { path: p } })), usage: usage(10, 5) },
        { text: JSON.stringify({ summary: "Clean.", examined: read }), usage: usage(10, 5) },
      ],
    });
    const r = await runInvestigation(ws, { script });
    const results = requests.flatMap((request) => request.messages).filter((m) => m.role === "tool").flatMap((m) => m.results);
    const answers = Object.fromEntries(read.map((p, index) => [p, results[index]?.content ?? null]));
    return { outcome: r.outcome, investigation: r.investigation, answers, sent: JSON.stringify(requests) };
  } finally {
    ws.cleanup();
  }
}

/** A configuration folder with jgates.yml (the semantic block given as YAML lines) and, optionally, .jgates/pii.yml. */
function project({ semantic = [], pii = null } = {}) {
  const dir = tmp("jgates-masking-");
  const aux = tmp("jgates-masking-aux-");
  const script = writeToolScript(aux);
  const toolLine = (args) => `{ command: ${JSON.stringify(process.execPath)}, args: ${JSON.stringify([script, ...args])}, timeoutSeconds: 30 }`;
  fs.writeFileSync(path.join(dir, "jgates.yml"), ["schemaVersion: 1", "extensions:", "  semantic-gate:", "    provider: mock", "    model: fake-model", ...semantic.map((l) => `    ${l}`), ""].join("\n"));
  if (pii) {
    fs.mkdirSync(path.join(dir, ".jgates"));
    const lines = ["schemaVersion: 1", "tools:", ...Object.entries(pii).map(([id, args]) => `  ${id}: ${typeof args === "string" ? args : toolLine([...args.slice(0, 1), "", ...args.slice(1)])}`)];
    fs.writeFileSync(path.join(dir, ".jgates", "pii.yml"), `${lines.join("\n")}\n`);
  }
  return {
    dir,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(aux, { recursive: true, force: true });
    },
  };
}

async function withProject(options, fn) {
  const p = project(options);
  try {
    await fn(p);
  } finally {
    p.cleanup();
  }
}

// ---- entities, patterns and secrets --------------------------------------------------------------------------------------

test("cpf is masked by default and turning it off leaves the CPF in what the provider reads", async () => {
  const files = { "src/app.js": `const doc = "${VALUES.cpf}";\n` };
  const on = await review(files);
  assert.equal(on.outcome.state, "completed", JSON.stringify(on.outcome.reason));
  assert.ok(!on.sent.includes(VALUES.cpf));
  assert.ok(on.sent.includes("[MASKED:cpf]"));
  assert.equal(on.outcome.context.masked.cpf, 1);
  const off = await review(files, { semantic: ["masking:", "  pii:", "    cpf: false"] });
  assert.equal(off.outcome.state, "completed");
  assert.ok(off.sent.includes(VALUES.cpf), "with cpf: false the value reaches the provider");
  assert.equal(off.outcome.context.masked.cpf, undefined, "a disabled entity has no count");
});

test("e-mail is masked by default; ip-address only with ip-address: true", async () => {
  const files = { "src/app.js": `// contact ${VALUES.email} at ${VALUES.ip}\n` };
  const byDefault = await review(files);
  assert.ok(!byDefault.sent.includes(VALUES.email));
  assert.ok(byDefault.sent.includes("[MASKED:email]"));
  assert.ok(byDefault.sent.includes(VALUES.ip), "ip-address is off by default");
  assert.equal(byDefault.outcome.context.masked.email, 1);
  const withIp = await review(files, { semantic: ["masking:", "  pii:", "    ip-address: true"] });
  assert.ok(!withIp.sent.includes(VALUES.ip));
  assert.ok(withIp.sent.includes("[MASKED:ip-address]"));
  assert.equal(withIp.outcome.context.masked["ip-address"], 1);
});

test("a project pattern becomes [MASKED:<label>] and counts under its label", async () => {
  const r = await review({ "src/app.js": `// owner: ${VALUES.employee}\n` }, { semantic: ["masking:", "  patterns:", '    - { id: employee-id, regex: "EMP-\\\\d{6}", label: employee }'] });
  assert.equal(r.outcome.state, "completed", JSON.stringify(r.outcome.reason));
  assert.ok(!r.sent.includes(VALUES.employee));
  assert.ok(r.sent.includes("[MASKED:employee]"));
  assert.equal(r.outcome.context.masked.employee, 1);
  assert.equal(r.outcome.context.masked.total, 1);
});

test("secrets stay masked even with every entity off, and a file that usually holds secrets is never read", async () => {
  const off = ["cpf", "cnpj", "credit-card", "phone", "email", "ip-address"].map((e) => `    ${e}: false`);
  const r = await review({ "src/app.js": `${SECRET_LINE}\n${PRIVATE_KEY}\n// mail ${VALUES.email}\n`, ".env": "TOKEN=abcdef123456\n" }, { semantic: ["masking:", "  pii:", ...off] });
  assert.ok(!r.sent.includes(VALUES.secretValue));
  assert.ok(!r.sent.includes("MIIBOgIBAAJBAKj34"));
  assert.ok(r.sent.includes("[MASKED:secret]") && r.sent.includes("[MASKED:private-key]"));
  assert.ok(r.sent.includes(VALUES.email), "the e-mail entity is off");
  assert.equal(r.outcome.context.masked.secret, 2);
  assert.match(r.answers[".env"], /^REFUSED \(SENSITIVE_FILE\)/);
  assert.ok(!r.sent.includes("abcdef123456"));
});

test("token forms are masked on a read wherever they stand, also outside an assignment, and every line keeps its number", async () => {
  const tokens = {
    cloud: join("AKIA", "Q7XW2JTB", "5MNP4RCZ"),
    hosting: join("ghp", "_", "a1B2c3D4e5F6g7H8i9J0k1L2"),
    sk: join("sk", "-", "proj4a7Bc9De1Fg3Hi5Jk"),
    chat: join("xox", "b-", "1234567890-abcdefghij"),
    jwt: join("eyJ", "hbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxMjM0NTYifQ", ".", "c2lnbmF0dXJl"),
  };
  const off = ["cpf", "cnpj", "credit-card", "phone", "email", "ip-address"].map((e) => `    ${e}: false`);
  const lines = ["// replica", `// cloud ${tokens.cloud} in us-east-1`, `send(${JSON.stringify(tokens.hosting)});`, `call([${JSON.stringify(tokens.sk)}]);`, `// chat ${tokens.chat}`, `fetch(url, { headers: { a: "Bearer ${tokens.jwt}" } });`, "end();"];
  const r = await review({ "src/app.js": `${lines.join("\n")}\n` }, { semantic: ["masking:", "  pii:", ...off] });
  assert.equal(r.outcome.state, "completed", JSON.stringify(r.outcome.reason));
  for (const [kind, value] of Object.entries(tokens)) assert.ok(!r.sent.includes(value), `${kind} reached the provider`);
  assert.equal(r.outcome.context.masked.secret, 5);
  const shown = r.answers["src/app.js"];
  assert.match(shown, /\n2: \/\/ cloud \[MASKED:secret\] in us-east-1\n/);
  assert.match(shown, /\n3: send\("\[MASKED:secret\]"\);\n/);
  assert.match(shown, /\n6: fetch\(url, \{ headers: \{ a: "Bearer \[MASKED:secret\]" \} \}\);\n/);
  assert.match(shown, /\n7: end\(\);/);
  // The same forms through maskText alone, and a near miss that is not a token.
  const counts = {};
  assert.equal(maskText(`id ${tokens.cloud}, ${tokens.sk}`, counts, defaultMaskRules()), "id [MASKED:secret], [MASKED:secret]");
  assert.equal(counts.secret, 2);
  assert.equal(maskText("AKIA123 sk-short", {}, defaultMaskRules()), "AKIA123 sk-short");
});

test("e-mail and IP shapes: positive, negative and ambiguous cases", () => {
  const all = { ...defaultMaskRules(), entities: { ...defaultMaskRules().entities, "ip-address": true } };
  const masked = (text) => {
    const counts = {};
    return { out: maskText(text, counts, all), counts };
  };
  const at = "@";
  // e-mail: positives
  for (const email of [join("ana", at, "example.org"), join("first.last+tag", at, "mail.example.com.br"), join("x_y", at, "sub-domain.example.io")]) {
    const { out, counts } = masked(`to: <${email}>.`);
    assert.equal(out, "to: <[MASKED:email]>.", email);
    assert.equal(counts.email, 1);
  }
  // e-mail: negatives (scoped packages, versions, decorators, retina assets, hosts without a top-level label)
  for (const text of [join(at, "scope/pkg"), join("lodash", at, "4.17.21"), join(at, "Component()"), join("icon", at, "2x.png"), join("user", at, "localhost"), join("a", at, "b.c0m")]) {
    assert.equal(masked(text).out, text, text);
  }
  // e-mail: ambiguous, masked on purpose (an SSH remote has the shape of an address)
  assert.equal(masked(join("git", at, "github.com:org/repo.git")).out, "[MASKED:email]:org/repo.git");
  // IPv4: positives
  for (const ip of ["192.168.0.1", "10.0.0.255", "8.8.8.8"]) assert.equal(masked(`host ${ip}.`).out, "host [MASKED:ip-address].", ip);
  // IPv4: negatives (octet over 255, longer dotted versions, glued to a word)
  for (const text of ["999.1.1.1", "1.2.3.4.5", "v1.2.3.4", "300.400.500.600"]) assert.equal(masked(text).out, text, text);
  // IPv4: ambiguous, masked on purpose (a four-part version has the shape of an address)
  assert.equal(masked("version 1.2.3.4").out, "version [MASKED:ip-address]");
  // IPv6: positives, and scope operators without digits are kept
  for (const ip of ["2001:db8::1", "::1", "fe80::1ff:fe23:4567:890a", "2001:0db8:0000:0000:0000:ff00:0042:8329"]) assert.equal(masked(`addr ${ip}`).out, "addr [MASKED:ip-address]", ip);
  for (const text of ["std::vector", "cafe::bad", "Foo::bar()", "12:30:45"]) assert.equal(masked(text).out, text, text);
  // Off by default: no IP mask without the switch.
  assert.equal(maskText("8.8.8.8", {}), "8.8.8.8");
});

// ---- include and onMatch -------------------------------------------------------------------------------------------------

test("include: only the listed paths are read; excludes and secret files are still refused", async () => {
  const r = await review(
    { "src/a.js": "// one\n", "src/generated/b.js": "// two\n", "docs/readme.md": "three\n", "src/.env": "PASSWORD=hunter22\n" },
    { semantic: ['include: ["src/**"]', 'excludes: ["src/generated/**"]'] },
  );
  assert.match(r.answers["src/a.js"], /^<repository-file path="src\/a\.js"/);
  assert.match(r.answers["src/generated/b.js"], /^REFUSED \(EXCLUDED_BY_SETTINGS\)/);
  assert.match(r.answers["docs/readme.md"], /^REFUSED \(NOT_INCLUDED\)/);
  assert.match(r.answers["src/.env"], /^REFUSED \(SENSITIVE_FILE\)/);
  assert.ok(r.sent.includes("// one"));
  for (const text of ["// two", "three\\n", "hunter22"]) assert.ok(!r.sent.includes(text), text);
});

test("onMatch block: a file with a finding is not sent and the review says why; a file without one is read", async () => {
  const r = await review({ "src/mail.js": `// mail ${VALUES.email}\n`, "src/plain.js": "// nothing sensitive here\n" }, { semantic: ["masking:", "  onMatch: block"] });
  assert.match(r.answers["src/mail.js"], /^REFUSED \(MASKING_BLOCKED\)/);
  assert.match(r.answers["src/mail.js"], /onMatch is block/);
  assert.match(r.answers["src/plain.js"], /^<repository-file path="src\/plain\.js"/);
  assert.ok(r.sent.includes("nothing sensitive here"));
  assert.ok(!r.sent.includes(VALUES.email), "neither the value nor a masked copy of the file leaves");
  assert.ok(!JSON.stringify(r.outcome).includes(VALUES.email));
  assert.ok(r.investigation.boundary.refusals.some((refusal) => refusal.code === "MASKING_BLOCKED" && refusal.path === "src/mail.js"), JSON.stringify(r.investigation.boundary));
});

// ---- configuration errors ---------------------------------------------------------------------------------------------------

test("an invalid regex, a repeated id and an unknown tool are configuration errors with the field path", async () => {
  await withProject(
    {
      semantic: [
        "masking:",
        "  patterns:",
        '    - { id: bad, regex: "EMP-(\\\\d{6}" }',
        '    - { id: twice, regex: "A\\\\d" }',
        '    - { id: twice, regex: "B\\\\d" }',
        "  tools: [missing-tool]",
      ],
      pii: { known: ["noop"] },
    },
    async (p) => {
      const state = readSemanticState(p.dir);
      assert.equal(state.state, "invalid");
      const text = state.problems.join("\n");
      assert.match(text, /extensions\.semantic-gate\.masking\.patterns\[0\]\.regex is not a valid regular expression/);
      assert.match(text, /extensions\.semantic-gate\.masking\.patterns\[2\]\.id repeats the id "twice"/);
      assert.match(text, /extensions\.semantic-gate\.masking\.tools\[0\]: the tool "missing-tool" is not defined in \.jgates\/pii\.yml/);
      // A review of that project is not ready: nothing can be sent.
      const plan = buildSemanticPlan({ workspacePath: p.dir, home: tmp("jgates-masking-home-"), env: process.env });
      assert.equal(plan.ready, false);
      const blocker = plan.blockers.find((b) => b.code === "SEMANTIC_SETTINGS_INVALID");
      assert.match(blocker.message, /masking\.patterns\[0\]\.regex/);
    },
  );
  await withProject({ semantic: ["masking:", "  tools: [broken]"], pii: { broken: "{ args: [1] }" } }, async (p) => {
    const text = readSemanticState(p.dir).problems.join("\n");
    assert.match(text, /\.jgates\/pii\.yml: tools\.broken\.command must be a non-empty string/);
    assert.match(text, /\.jgates\/pii\.yml: tools\.broken\.args must be a list of strings/);
  });
  await withProject({ semantic: ["masking:", "  pii: { email: maybe, ssn: true }", "  onMatch: warn", '  patterns: [{ id: empty, regex: "x*" }]'] }, async (p) => {
    const text = readSemanticState(p.dir).problems.join("\n");
    assert.match(text, /masking\.pii\.email must be true or false/);
    assert.match(text, /masking\.pii\.ssn is not a known entity/);
    assert.match(text, /masking\.onMatch must be mask or block/);
    assert.match(text, /masking\.patterns\[0\]\.regex matches an empty text/);
  });
});

test("pii.yml with tools passes the schema of config validate; a wrong field is refused with its path", async () => {
  const { validateDocument } = await load("core/config/load/index.js");
  const ok = validateDocument("pii", { schemaVersion: 1, tools: { "corp-dlp": { command: "corp-dlp", args: ["scan"], timeoutSeconds: 30, passEnv: ["CORP_DLP_TOKEN"] } } }, ".jgates/pii.yml");
  assert.deepEqual(ok, []);
  const bad = validateDocument("pii", { schemaVersion: 1, tools: { "corp-dlp": { args: ["scan"], timeout: 3 } } }, ".jgates/pii.yml");
  assert.ok(bad.length > 0);
  assert.ok(bad.some((d) => d.path.startsWith("tools.corp-dlp")), JSON.stringify(bad));
});

// ---- the external tools ---------------------------------------------------------------------------------------------------

test("a review of a project that masks with external tools sends nothing: they cannot be applied to each read", async () => {
  const aux = tmp("jgates-masking-tool-");
  const script = writeToolScript(aux);
  const pii = ["schemaVersion: 1", "tools:", `  corp: { command: ${JSON.stringify(process.execPath)}, args: ${JSON.stringify([script, "mask", ""])} }`, ""].join("\n");
  try {
    const r = await review({ "src/app.js": `// id ${VALUES.corp}\n`, ".jgates/pii.yml": pii }, { semantic: ["masking:", "  tools: [corp]"], read: ["src/app.js"] });
    assert.deepEqual([r.outcome.state, r.outcome.code, r.outcome.calls], ["unavailable", "MASKING_TOOLS_UNSUPPORTED", 0]);
    assert.match(r.outcome.reason, /nothing was sent/);
    assert.equal(r.sent, "[]", "the provider was not called");
  } finally {
    fs.rmSync(aux, { recursive: true, force: true });
  }
});

// ---- the core module (shared with pii check/fix) ---------------------------------------------------------------------

function coreTool(mode, extra = []) {
  const aux = tmp("jgates-mask-core-");
  const script = writeToolScript(aux);
  // The tool that hangs gets one second; the others have room for a slow machine.
  return { def: { id: "t", command: process.execPath, args: [script, mode, "", ...extra], timeoutSeconds: mode === "sleep" ? 1 : 30, passEnv: [] }, cleanup: () => fs.rmSync(aux, { recursive: true, force: true }) };
}

async function runCore(mode, { files, toolMode = "fix", entries } = {}) {
  const tool = coreTool(mode);
  const ws = tools.createMaskWorkspace(entries ?? [{ path: "a.txt", content: `x ${VALUES.corp}` }, { path: "b.txt", content: "plain" }]);
  try {
    const outcome = await tools.runMaskTool(tool.def, ws, { mode: toolMode, ...(files ? { files } : {}) });
    // A tool may have removed a file of the copy (a failure the outcome reports): its text is then null.
    const text = (f) => {
      try {
        return ws.readText(f);
      } catch {
        return null;
      }
    };
    return { outcome, texts: ws.files.map(text) };
  } finally {
    ws.cleanup();
    tool.cleanup();
    assert.ok(!fs.existsSync(ws.dir), "the copy is removed");
  }
}

const FAILURES = [
  ["fail", "MASKING_COMMAND_FAILED", /exited with code 2/],
  ["error", "MASKING_COMMAND_FAILED", /reported an error: license expired/],
  ["sleep", "MASKING_COMMAND_FAILED", /no answer within 1 s/],
  ["nostatus", "MASKING_COMMAND_FAILED", /no status line/],
  ["invalid", "MASKING_COMMAND_FAILED", /status line is invalid/],
  ["liar-unchanged", "MASKING_COMMAND_FAILED", /inconsistent status: the status says not changed/],
  ["liar-changed", "MASKING_COMMAND_FAILED", /inconsistent status: the status says changed but no file changed/],
  ["create", "MASKING_COMMAND_FAILED", /created 1 file/],
  ["delete", "MASKING_COMMAND_FAILED", /removed 1 file/],
  ["unresolved", "MASKING_UNRESOLVED", /detected sensitive data and changed nothing/],
];

for (const [mode, code, reason] of FAILURES) {
  test(`core: a tool that fails closed (${mode}) gives ${code}`, async () => {
    const { outcome } = await runCore(mode);
    assert.equal(outcome.ok, false, JSON.stringify(outcome));
    assert.equal(outcome.code, code);
    assert.match(outcome.reason, reason);
    assert.ok(!JSON.stringify(outcome).includes(VALUES.corp));
    assert.ok(!outcome.reason.includes("tool crashed"), "stderr of the tool is not in the outcome");
  });
}

test("core: a tool command that does not exist fails closed", async () => {
  const ws = tools.createMaskWorkspace([{ path: "a.txt", content: "x" }]);
  try {
    const outcome = await tools.runMaskTool({ id: "ghost", command: "jgates-no-such-pii-tool-xyz", args: [], timeoutSeconds: 5, passEnv: [] }, ws, { mode: "fix" });
    assert.equal(outcome.code, "MASKING_COMMAND_FAILED");
    assert.match(outcome.reason, /was not found/);
  } finally {
    ws.cleanup();
  }
});

test("core: a file outside the list changed by the tool fails closed", async () => {
  const { outcome } = await runCore("touch-other", { files: ["a.txt"] });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "MASKING_COMMAND_FAILED");
  assert.match(outcome.reason, /outside the list/);
});

test("core: a link in the copy fails closed", { skip: process.platform === "win32" ? "symbolic links need privileges on Windows" : false }, async () => {
  const { outcome } = await runCore("link");
  assert.equal(outcome.ok, false);
  assert.match(outcome.reason, /link/);
});

test("core: check mode allows no change, and a detection without change is its normal answer", async () => {
  const changed = await runCore("mask", { toolMode: "check" });
  assert.equal(changed.outcome.ok, false);
  assert.match(changed.outcome.reason, /check mode allows no change/);
  const found = await runCore("unresolved", { toolMode: "check" });
  assert.equal(found.outcome.ok, true, JSON.stringify(found.outcome));
  assert.equal(found.outcome.status.detected, true);
  assert.deepEqual(found.outcome.changedFiles, []);
  // In fix mode a detection without change is unresolved.
  const fix = await runCore("unresolved", { toolMode: "fix" });
  assert.equal(fix.outcome.code, "MASKING_UNRESOLVED");
  const fixed = await runCore("mask", { toolMode: "fix" });
  assert.equal(fixed.outcome.ok, true);
  assert.deepEqual(fixed.outcome.changedFiles, ["a.txt"]);
  assert.ok(fixed.texts[0].includes("[MASKED:corp-id]"));
});

test("core: the copy refuses unsafe paths and the status schema is published", () => {
  for (const bad of ["../x", "/abs", "a/../b", "a//b", ""]) assert.throws(() => tools.createMaskWorkspace([{ path: bad, content: "x" }]), /unsafe path/);
  assert.ok(fs.existsSync(tools.maskStatusSchemaPath()));
  const schema = JSON.parse(fs.readFileSync(tools.maskStatusSchemaPath(), "utf8"));
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.deepEqual(schema.required, ["jgatesMask", "status", "detected", "changed"]);
  const ok = tools.parseMaskStatus('log line\n{"jgatesMask":1,"status":"ok","detected":true,"changed":true,"counts":{"corp-id":2},"files":["a.txt"],"message":"done"}\n');
  assert.equal(ok.status.counts["corp-id"], 2);
  for (const bad of ['{"jgatesMask":2,"status":"ok","detected":false,"changed":false}', '{"jgatesMask":1,"status":"ok","detected":false,"changed":false,"extra":1}', '{"jgatesMask":1,"status":"done","detected":false,"changed":false}', '{"jgatesMask":1,"status":"ok","detected":false,"changed":false,"counts":{"x":-1}}']) {
    assert.match(tools.parseMaskStatus(bad).error, /invalid/, bad);
  }
  assert.match(tools.parseMaskStatus("").error, /no status line/);
});

test("core: readMaskTools reads the definitions with defaults", () => {
  const dir = tmp("jgates-mask-defs-");
  try {
    fs.mkdirSync(path.join(dir, ".jgates"));
    fs.writeFileSync(path.join(dir, ".jgates", "pii.yml"), "schemaVersion: 1\ntools:\n  corp-dlp:\n    command: corp-dlp\n  local:\n    command: node\n    args: [\"{configDir}/tools/adapter.mjs\"]\n  Bad_Id:\n    command: x\n");
    const file = tools.readMaskTools(dir);
    assert.deepEqual(file.tools.get("corp-dlp"), { id: "corp-dlp", command: "corp-dlp", args: [], timeoutSeconds: 60, passEnv: [] });
    assert.ok(file.problems.some((p) => p.includes("tools.Bad_Id is not a valid tool id")));
    assert.deepEqual(file.tools.get("local").args, [`${path.resolve(dir)}/tools/adapter.mjs`]);
    assert.deepEqual(tools.readMaskTools(tmp("jgates-mask-none-")).tools.size, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
