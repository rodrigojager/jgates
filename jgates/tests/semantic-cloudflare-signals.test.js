import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// CF2 (acceptance K2): the routing signals of the vendored attack-class files, matched by the host against the resolved
// scope, mark companions and blocks in the coverage-planning catalog. A term is used only when the structural proof of
// `safePattern` accepts it; the scan reads each subject once within its bounds; the coverage plan records a reason for
// every marked block it leaves out; a scope with no match still plans the ordinary blocks. No test spends model tokens:
// the module functions are called directly on fixture text.

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "..", "dist");
const load = (rel) => import(pathToFileURL(path.join(dist, rel)).href);
const signals = await load("core/semantic-modules/cloudflare/signals.js");
const { blockCatalog } = await load("core/semantic-modules/cloudflare/brief.js");
const { checkCoveragePlan, NO_PLANNER_REASON, STAGE } = await load("core/semantic-modules/cloudflare/checks.js");
const { loadVendored } = await load("core/semantic-modules/cloudflare/source.js");
const cf = await load("core/semantic-modules/cloudflare/index.js");
const { safePattern, matchSignals, SIGNAL_LIMITS, SIGNAL_SCAN_BOUND, signalsOf } = signals;
const material = loadVendored();

// An LLM client, a webhook handler and a Dockerfile: the AI, web and cloud companions match; nothing in it names a
// desktop, mobile, IPC or memory-safety concern.
const K2 = {
  "src/llm-client.js": [
    'import OpenAI from "openai";',
    "",
    "const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });",
    "",
    "export async function answer(question) {",
    '  const system_prompt = "Answer briefly.";',
    '  const reply = await client.chat.completions.create({ model: "gpt-4o-mini", messages: [{ role: "system", content: system_prompt }, { role: "user", content: question }] });',
    '  return reply.choices[0]?.message?.content ?? "";',
    "}",
    "",
  ].join("\n"),
  "src/webhook.js": [
    'import crypto from "node:crypto";',
    "",
    "// Receives the payment provider's webhook; the session cookie is never read here.",
    "export function webhook(req, res) {",
    '  const signature = `${req.headers["x-signature"] ?? ""}`;',
    '  const expected = crypto.createHmac("sha256", process.env.WEBHOOK_SECRET ?? "").update(req.rawBody).digest("hex");',
    "  if (signature !== expected) {",
    '    res.status(401).send("bad signature");',
    "    return;",
    "  }",
    "  res.status(204).end();",
    "}",
    "",
  ].join("\n"),
  Dockerfile: ["FROM node:20-alpine", "WORKDIR /app", "COPY package.json ./", "RUN npm ci --omit=dev", "COPY dist ./dist", "USER node", 'CMD ["node", "dist/server.js"]', ""].join("\n"),
};
const AI = "AI-AND-LLM.md";
const WEB = "WEB-PROTOCOL-AND-AUTH.md";
const CLOUD = "CLOUD-AND-DEPLOYMENT.md";
const UNWANTED = ["DESKTOP-MOBILE-AND-LOCAL-IPC.md", "MEMORY-SAFETY-AND-BINARY.md"];

const scopeOf = (files) => ({ toExamine: Object.keys(files), resolution: {} });
const readerOf = (files) => {
  const reads = [];
  return { reads, read: (p) => (reads.push(p), p in files ? files[p] : null) };
};

/** An artifact-check context for the coverage-planning check, with the signal match kept in the module inputs. */
function planContext(files, match) {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "jg-cf-signals-"));
  return {
    runDir,
    ctx: {
      seen: new Set(Object.keys(files)),
      baseRead: new Set(),
      candidate: null,
      readable: (p) => p in files,
      lines: (p) => (p in files ? files[p].split("\n").length : null),
      run: { runDir, scope: scopeOf(files), rigor: "standard", readFile: (p) => files[p] ?? null, inputs: match ? { signals: match } : undefined },
    },
  };
}

const unit = (attackClass, starting, extra = {}) => ({
  canonical_refs: { surface: `${starting}#entry`, boundary: `${starting}#handler`, subsystem: "src", attack_class: attackClass },
  surface: "entry",
  boundary: "handler",
  subsystem: "src",
  attack_class: attackClass.split("#")[1],
  starting_paths: [starting],
  selected_companion_blocks: [],
  excluded_blocks: [],
  status: "planned",
  priority: 1,
  priority_rationale: "entry point",
  ...extra,
});

test("safePattern accepts the vendored shapes it can prove and refuses the rest", () => {
  for (const term of ["openai", "mcp\\b", "chat\\.completions", "assume_?role", "free\\s*\\(", "curl [^\\n|]*\\|\\s*(ba)?sh\\b", "(^|/)(Dockerfile|Containerfile|docker-compose[^/]*|kustomization\\.ya?ml|serverless\\.ya?ml|wrangler\\.(toml|jsonc?)|_headers|_redirects|_routes\\.json)$", "\\.tf$"]) {
    const re = safePattern(term);
    assert.ok(re instanceof RegExp, `${term} is proved safe`);
    assert.ok(re.flags.includes("i"), `${term} is compiled case-insensitive`);
  }
  for (const term of ["(a+)+$", "(a|a)*", "*innerHTML", "(x)\\1", "(?=a)b", "(?<n>a)", "a*a*", "\\w+\\w", "\\u00e9", "a{1,500}", "a+?", "café", ""]) {
    assert.equal(safePattern(term), null, `${JSON.stringify(term)} is refused`);
  }
  assert.ok(safePattern("OpenAI").test("import OpenAI"), "case-insensitive match");
});

test("a vendored term the proof refuses is not used and its block is offered unmarked", (t) => {
  const match = matchSignals(material, scopeOf({}), () => null);
  assert.deepEqual(match.files, []);
  assert.deepEqual(match.blocks, []);
  for (const s of match.skipped) {
    assert.equal(safePattern(s.pattern), null, `${s.pattern} is listed as skipped only when the proof refuses it`);
    assert.ok(s.reason.length > 0 && s.ref.length > 0);
  }
  assert.ok(match.skipped.some((s) => s.pattern === "*innerHTML"), "an upstream term that is not a valid regular expression is skipped");
  t.diagnostic(`vendored routing terms refused by the proof: ${match.skipped.length} (${[...new Set(match.skipped.map((s) => s.pattern))].join(" ; ")})`);
});

test("K2: an LLM client, a webhook handler and a Dockerfile mark the AI, web and cloud companions and no desktop or memory-safety class", (t) => {
  const { reads, read } = readerOf(K2);
  const match = matchSignals(material, scopeOf(K2), read);
  assert.deepEqual([...reads].sort(), Object.keys(K2).sort(), "each subject is read once");
  assert.equal(match.bound, null);
  const files = new Map(match.files.map((f) => [f.file, f.paths]));
  assert.deepEqual(files.get(AI), ["src/llm-client.js"]);
  assert.ok(files.get(WEB)?.includes("src/webhook.js"), JSON.stringify(match.files));
  assert.ok(files.get(CLOUD)?.includes("Dockerfile"), JSON.stringify(match.files));
  for (const file of UNWANTED) {
    assert.ok(!files.has(file), `${file} is not marked`);
    assert.deepEqual(match.blocks.filter((b) => b.ref.startsWith(`${file}#`)), [], `no block of ${file} is marked`);
  }
  assert.ok(match.blocks.some((b) => b.ref.startsWith(`${AI}#`)), "a block of the AI companion is marked");
  for (const b of match.blocks) assert.ok(b.paths.length > 0 && b.paths.length <= SIGNAL_LIMITS.pathsPerBlock);

  const before = blockCatalog(material);
  const after = blockCatalog(material, match);
  assert.ok(!/^\s+\*/m.test(before) && !before.includes(" | *"), "without a signal match nothing is marked");
  assert.match(after, new RegExp(`^  \\*${AI.replace(/\./g, "\\.")}# \\[src/llm-client\\.js\\]: `, "m"));
  assert.match(after, /\*CLOUD-AND-DEPLOYMENT\.md# \[Dockerfile\]: /);
  for (const file of UNWANTED) assert.match(after, new RegExp(`^  ${file.replace(/\./g, "\\.")}#: `, "m"), `${file} is listed unmarked`);
  // The measurement of the planning context before and after (the hunting brief does not change: it pastes the selected
  // blocks as they are and carries no catalog).
  t.diagnostic(`planning catalog: ${before.length} chars (~${Math.ceil(before.length / 4)} tokens) without marks, ${after.length} chars (~${Math.ceil(after.length / 4)} tokens) with the K2 marks; limit ${cf.PLANNING_CATALOG_TOKENS} tokens`);
});

test("K2: a marked block the plan leaves out has a recorded reason, the planner's or the host's", () => {
  const match = matchSignals(material, scopeOf(K2), (p) => K2[p] ?? null);
  const marked = match.blocks.map((b) => b.ref);
  assert.ok(marked.length >= 2, JSON.stringify(marked));
  const [explained] = marked.filter((r) => !r.startsWith("ATTACK-CLASSES.md#"));
  assert.ok(explained, "a marked companion block exists");
  const { runDir, ctx } = planContext(K2, match);
  try {
    const check = checkCoveragePlan(material)(
      {
        architecture: "A small service: an LLM client, a webhook handler and a container image.",
        units: [unit("ATTACK-CLASSES.md#Injection", "src/webhook.js")],
        marked_omitted: [{ block: explained, reason: "the handler never forwards model output to a sink" }],
      },
      ctx,
    );
    assert.equal(check.ok, true, JSON.stringify(check.problems));
    const omitted = new Map(check.value.marked_omitted.map((m) => [m.block, m.reason]));
    assert.equal(omitted.get(explained), "the handler never forwards model output to a sink");
    for (const ref of marked.filter((r) => r !== explained && r !== "ATTACK-CLASSES.md#Injection")) {
      assert.equal(omitted.get(ref), NO_PLANNER_REASON, `${ref}: the host records that the plan gave no reason`);
      assert.ok(check.problems.some((p) => p.includes(ref)), `${ref}: the missing reason is reported`);
    }
    assert.deepEqual(check.value.unmarked_selected, []);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("K2: a planned unit that selects an unmarked block keeps the planner's reason", () => {
  const match = matchSignals(material, scopeOf(K2), (p) => K2[p] ?? null);
  const travelling = ["Core discipline", "Universal moves", "Validation rules"];
  const unmarkedDesktop = [...material.blocks.values()].find((b) => b.file === UNWANTED[0] && b.kind !== "ordinary" && b.signals.length > 0 && !travelling.includes(b.name));
  assert.ok(unmarkedDesktop);
  const { runDir, ctx } = planContext(K2, match);
  try {
    const check = checkCoveragePlan(material)(
      {
        architecture: "summary",
        units: [unit("ATTACK-CLASSES.md#Injection", "src/llm-client.js", { selected_companion_blocks: [unmarkedDesktop.ref] })],
        unmarked_selected: [{ block: unmarkedDesktop.ref, reason: "the client is embedded in a desktop shell" }],
      },
      ctx,
    );
    assert.equal(check.ok, true, JSON.stringify(check.problems));
    assert.deepEqual(check.value.unmarked_selected, [{ block: unmarkedDesktop.ref, reason: "the client is embedded in a desktop shell" }]);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("a scope with no match still plans the ordinary blocks", () => {
  const files = { "values.csv": "1,2\n3,4\n" };
  const match = matchSignals(material, scopeOf(files), (p) => files[p] ?? null);
  assert.deepEqual(match.files, []);
  assert.deepEqual(match.blocks, []);
  const catalog = blockCatalog(material, match);
  for (const b of [...material.blocks.values()].filter((x) => x.kind === "ordinary")) assert.ok(catalog.includes(b.ref), `${b.ref} is offered`);
  const { runDir, ctx } = planContext(files, match);
  try {
    const check = checkCoveragePlan(material)({ architecture: "data only", units: [unit("ATTACK-CLASSES.md#Injection", "values.csv")] }, ctx);
    assert.equal(check.ok, true, JSON.stringify(check.problems));
    assert.equal(check.value.units[0].status, "planned");
    assert.equal(check.value.units[0].ordinary_attack_class_block, "ATTACK-CLASSES.md#Injection");
    assert.deepEqual(check.value.marked_omitted, []);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("the scan reads a file of the maximum size whole and stops at the bound beyond it", () => {
  const term = "kubectl";
  const exact = " ".repeat(SIGNAL_LIMITS.fileBytes - term.length) + term;
  assert.equal(Buffer.byteLength(exact), SIGNAL_LIMITS.fileBytes);
  const atMax = matchSignals(material, scopeOf({ "ops/run.txt": exact }), () => exact);
  assert.equal(atMax.bound, null, "a file of exactly the maximum size is read whole");
  assert.deepEqual(atMax.files.find((f) => f.file === CLOUD)?.paths, ["ops/run.txt"]);

  const over = " ".repeat(SIGNAL_LIMITS.fileBytes) + term;
  const beyond = matchSignals(material, scopeOf({ "ops/run.txt": over }), () => over);
  assert.ok(beyond.bound?.startsWith(`${SIGNAL_SCAN_BOUND}: `), String(beyond.bound));
  assert.match(beyond.bound, /ops\/run\.txt/);
  assert.equal(beyond.files.find((f) => f.file === CLOUD), undefined, "text past the bound is not scanned");
});

test("the scan stops reading text at its bound for a review", () => {
  const filler = " ".repeat(SIGNAL_LIMITS.fileBytes);
  const count = SIGNAL_LIMITS.reviewBytes / SIGNAL_LIMITS.fileBytes;
  const files = Object.fromEntries(Array.from({ length: count }, (_, i) => [`fill/f${String(i).padStart(3, "0")}.txt`, filler]));
  files["zz/last.txt"] = "kubectl apply";
  const { reads, read } = readerOf(files);
  const match = matchSignals(material, scopeOf(files), read);
  assert.ok(match.bound?.startsWith(`${SIGNAL_SCAN_BOUND}: `), String(match.bound));
  assert.ok(!reads.includes("zz/last.txt"), "nothing is read past the review bound");
  assert.equal(match.files.find((f) => f.file === CLOUD), undefined);
});

test("the module keeps the match in its inputs and the critic sees the marked blocks no unit took", () => {
  const module = cf.securityAuditModule(material);
  const answer = module.applicability({ scope: scopeOf(K2), rigor: "standard", runDir: os.tmpdir(), workspacePath: os.tmpdir(), env: {}, readableFiles: () => Object.keys(K2), readable: (p) => p in K2, readFile: (p) => K2[p] ?? null });
  assert.equal(answer.applicable, true);
  const kept = signalsOf(answer.inputs);
  assert.ok(kept && kept.files.some((f) => f.file === AI));
  assert.equal(answer.record.signals.blocks, kept.blocks.length);

  const { runDir, ctx } = planContext(K2, kept);
  try {
    const plan = checkCoveragePlan(material)({ architecture: "summary", units: [unit("ATTACK-CLASSES.md#Injection", "src/webhook.js")] }, ctx).value;
    const critic = module.stages.find((s) => s.id === STAGE.critic);
    const brief = module.brief({ stage: critic, candidate: null, accepted: { [STAGE.plan]: plan }, candidates: [], scope: { ...scopeOf(K2), resolution: { mode: "full", inheritedCoverage: { state: "none", code: "NONE", message: "none" } } }, rigor: "standard", runDir, readable: () => true, readFile: (p) => K2[p] ?? null, deliverBase: () => {}, inputs: answer.inputs });
    assert.match(brief, /Marked blocks no unit took/);
    const notTaken = kept.blocks.filter((b) => b.ref !== "ATTACK-CLASSES.md#Injection");
    for (const b of notTaken) assert.ok(brief.includes(JSON.stringify(b.ref)), `${b.ref} is listed for the critic`);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
