import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The security-audit baseline module (core/semantic-modules/cloudflare): the vendored, pinned Cloudflare material and
// its distribution record, the registration that makes purpose "security" runnable, the host checks of the ledger and
// the records, and whole runs through the real phase pipeline with a deterministic fake auditor (it decides only from
// what it reads through the host tools): a vulnerable fixture ends with a confirmed candidate and its clean twin with
// none, prior-ledger handling carries a same-source record to current verification, and a disputed verification or a
// budget that cannot fund the method is never favorable. No test spends model tokens.

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const VENDOR = path.join(ROOT, "jgates", "vendor", "cloudflare-security-audit");
const auditor = await import(pathToFileURL(path.join(ROOT, "tests", "v2", "fixtures", "cloudflare", "auditor.mjs")).href);
const { FIXTURES, FINGERPRINT, fakeAuditor, listed, load, runAudit, setupWorkspace } = auditor;
const modules = await load("core/semantic-modules/index.js");
const cf = modules.securityAudit;
const distribution = await load("core/distribution/index.js");
const { buildSemanticPlan, explanationOf } = await load("core/semantic/index.js");
const { RESUME_STATE } = await load("core/semantic-executor/index.js");
const { setLocale, getLocale } = await load("i18n/index.js");

// Files around the fixture's code, as a real project has them: two dependency manifests and a module with code (the
// audit must read them), and what is outside a security audit's subject (documentation, version-control ignore rules,
// a spelling dictionary, a package file that holds only a docstring).
const AROUND = {
  "requirements.txt": "flask==3.0.3\n",
  "pyproject.toml": '[project]\nname = "sample"\nversion = "0.1.0"\n',
  "pkg/version.py": '"""The version of the package."""\n\n__version__ = "0.1.0"\n',
  "pkg/__init__.py": '"""Package marker: nothing runs here."""\n',
  "README.md": "# Sample\n\nHow to run it.\n",
  ".gitignore": "*.log\n",
  "cspell.json": '{ "version": "0.2", "words": ["jgates"] }\n',
};
const CODE = ["jgates.yml", "src/routes.js", "src/db.js", "src/driver.js"];
const DUE = ["pkg/version.py", "pyproject.toml", "requirements.txt"];
const OUTSIDE = [".gitignore", "README.md", "cspell.json", "pkg/__init__.py"];
const gapsOf = (investigation, code) => investigation.coverage.gaps.filter((g) => g.code === code).map((g) => g.path).sort();
const stageOf = (investigation, id) => investigation.stages.find((s) => s.id === id);
const source = await load("core/semantic-modules/cloudflare/source.js");
const { loadMapping } = await load("core/coverage/asvs/mapping.js");

// The blocks of the earlier pin (c1c8a8c, 2026-09-14), by file: every reference must stay valid at the new pin.
const EARLIER_PIN = {
  "AI-AND-LLM.md": ["Core discipline","Context, retrieval, and memory attack classes","Indirect injection through retrieved or ingested content","Cross-session or cross-tenant context bleed","Persistent memory poisoning","Prompt role and provenance confusion","Tool and action attack classes","Tool-argument injection into a downstream sink","Excessive agency and confused-deputy authority","Action-confirmation and approval binding","Tool-schema and dispatcher disagreement","Unbounded delegated action loops","MCP and sub-agent trust classes","Sub-agent and MCP trust inheritance","MCP server and tool identity confusion","MCP metadata and schema as policy","Output and disclosure attack classes","Insecure output rendering","Sensitive context extraction","Universal moves","Validation rules"],
  "ATTACK-CLASSES.md": ["Injection","Access control","Resource and file handling","Cryptography and secrets","Business logic","Feature abuse and data leakage","Chained vulnerabilities and trust boundaries","Wildcard","Obvious things"],
  "CLIENT-SIDE.md": ["Core discipline","DOM and object-state attack classes","DOM-based XSS","DOM clobbering","Prototype pollution and gadget chain","Cross-origin messaging and network attack classes","`postMessage` origin and source trust","Cross-site WebSocket request use","Credentialed CORS trust","Service-worker and browser-storage attack classes","Service-worker registration and scope takeover","Service-worker cache and identity confusion","Browser-storage disclosure and stale authorization","Cross-context storage and broadcast confusion","Cross-site information leak classes","XS-Leaks and cross-origin state oracles","Window and opener state disclosure","UI-redress and navigation attack classes","Clickjacking","Client-side navigation confusion","Universal moves","Validation rules"],
  "CLOUD-AND-DEPLOYMENT.md": ["Core discipline","Workload identity and IAM attack classes","Workload identity overreach","Cross-account or cross-tenant role confusion","Application authorization delegated to cloud metadata","Ingress, network, and control-plane attack classes","Unexpected service or management-plane reachability","Trusted-proxy and mesh identity bypass","Metadata and internal-service reachability","Container and orchestration attack classes","Host or control-plane capability exposure","Admission and policy path inconsistency","Namespace and label trust confusion","Configuration and secret lifecycle attack classes","Security-control precedence drift","Secret exposure across workload boundaries","Credential renewal and outage fallback","Managed storage, events, and edge attack classes","Object and signed-URL policy confusion","Event-source identity confusion","Edge/runtime boundary mismatch","Universal moves","Validation rules"],
  "DATA-ISOLATION-AND-LIFECYCLE.md": ["Core discipline","Tenant and object-isolation attack classes","Missing tenant or owner enforcement","Composite-key and namespace collision","Policy and query disagreement","Blob and signed-reference overreach","Derived-data and disclosure attack classes","Search, cache, and index ACL drift","Analytics, logs, traces, and diagnostics as alternate readers","Enumeration and aggregate oracles","Export, backup, restore, and migration attack classes","Export and backup scope expansion","Import and restore authority expansion","Migration default and ownership confusion","Backup and replication boundary drift","Deletion, revocation, and lifecycle attack classes","Soft-delete and tombstone bypass","Stale authorization and derived copy use","Retention and queued-work overrun","Restore reintroduces invalid state","Universal moves","Validation rules"],
  "DESKTOP-MOBILE-AND-LOCAL-IPC.md": ["Core discipline","Deep-link, callback, and navigation attack classes","Custom-scheme and deep-link ambiguity","App and account handoff confusion","File-open and intent authority confusion","Webview and native-bridge attack classes","Navigation-origin to bridge confusion","Over-broad native bridge capabilities","Webview file and universal access","Local IPC and exported-component attack classes","IPC peer-authentication gaps","Claimed principal versus channel identity","Exported service, activity, receiver, or provider overreach","IPC lifecycle and correlation confusion","Privileged-helper and local-file attack classes","Privileged helper as confused deputy","Install, update, and repair path trust","Local file ownership and TOCTOU","Credential-store and local-secret boundary mismatch","Application-state and device-lifecycle attack classes","Account switch, logout, and device restore leakage","Pending-action and user-presence confusion","Universal moves","Validation rules"],
  "MEMORY-SAFETY-AND-BINARY.md": ["Core discipline","Bounds, integer, and representation attack classes","Out-of-bounds read or write","Integer overflow, underflow, truncation, and signedness","Unit and pointer-depth confusion","Uninitialized or partially initialized data","Lifetime, type, and concurrency attack classes","Use-after-free, stale view, and double free","Type confusion and invalid downcast","Reference-count and ownership races","Shared-state races and TOCTOU","Lock-order, deadlock, and starvation","FFI and ABI attack classes","Pointer-length and ownership contract mismatch","Layout, alignment, and enum disagreement","Unwind, exception, and thread-affinity violations","Binary loading and runtime attack classes","Library, plugin, and executable search-order trust","Missing artifact identity or signature binding","Malformed binary metadata and relocation handling","JIT and generated-code consistency","Unload, reload, and teardown safety","Kernel and privileged-interface attack classes","User-copy bounds and repeated reads","Privileged object lifecycle and dispatch consistency","Under-authorized powerful interfaces","Universal moves","Validation rules"],
  "PROTOCOLS-RPC-AND-MESSAGING.md": ["Core discipline","Framing, schema, and interpretation attack classes","Message boundary and canonicalization disagreement","Union, enum, and default confusion","Envelope and payload identity mismatch","RPC identity and authorization attack classes","Interceptor and method-path inconsistency","Peer identity to application-principal confusion","Per-item and streaming authorization gaps","Callback and reply-correlation confusion","Broker and queue isolation attack classes","Topic, routing-key, and subscription scope gaps","Dead-letter, retry, and diagnostic disclosure","Untrusted producer treated as control plane","Replay, ordering, and transaction attack classes","Duplicate delivery and idempotency gaps","Out-of-order and stale message acceptance","Acknowledgment/commit ordering defects","Partial multi-consumer transitions","Universal moves","Validation rules"],
  "RESOURCE-EXHAUSTION-AND-AVAILABILITY.md": ["Core discipline","Computational amplification attack classes","Superlinear parsing, matching, or evaluation","Decompression and representation amplification","Database and downstream query amplification","Resource accumulation attack classes","Unbounded buffering and cardinality","File descriptor, handle, and temporary-resource leaks","Detached work after cancellation","Quota and scheduling attack classes","Pre-authentication work imbalance","Quota-accounting scope and reset gaps","Worker, pool, and priority starvation","Failure and recovery attack classes","Reachable fatal error or deadlock","Retry storm and fail-open amplification","Poison-record and head-of-line blocking","Unsafe recovery and capacity rollback","Universal moves","Validation rules"],
  "SUPPLY-CHAIN-AND-RELEASE.md": ["Core discipline","Dependency and build-input attack classes","Dependency source and namespace confusion","Mutable and unbound build inputs","Generated-source and codegen provenance gaps","Build-context inclusion","CI and automation attack classes","Untrusted code in a privileged workflow","Workflow command and expression confusion","Cache, artifact, and workspace trust mixing","Automation identity overreach","Release and update attack classes","Build-to-promotion substitution","Release authorization and signing-policy gaps","Update metadata and rollback confusion","Plugin and extension trust expansion","Universal moves","Validation rules"],
  "WEB-PROTOCOL-AND-AUTH.md": ["Core discipline","HTTP framing and cache attack classes","Request framing and desynchronization","Web cache poisoning through unkeyed input","Cache deception and private-response caching","Host and forwarded-header trust","Response-header injection","Browser-session attack classes","Ordinary CSRF","Session fixation and invalidation","Cookie scope and transport","Federated-identity attack classes","JWT verification and claim binding","OAuth/OIDC request and callback binding","SAML signed-object and assertion binding","MFA, passkey, and account-transition attack classes","MFA enrollment and assurance downgrade","Step-up binding and bypass","WebAuthn and passkey verification","Account linking and identity collision","Password reset and broader recovery","API-key and mTLS attack classes","API-key scope and resource binding","API-key exposure and unsafe transport","mTLS peer and application-identity confusion","Certificate lifecycle fallback","Universal moves","Validation rules"],
};
const NEW_PIN = "0f8d276b99c3d6ad50bd37c919d8ee76f92c5ba9";
const vendoredText = (file) => fs.readFileSync(path.join(VENDOR, "attack-classes", file), "utf8").replace(/\r\n/g, "\n");

test("vendored material: pinned upstream URL, commit SHA and MIT license; the distribution check accepts the pack", () => {
  const record = JSON.parse(fs.readFileSync(path.join(VENDOR, "jgates-pack.json"), "utf8"));
  assert.equal(record.source.url, "https://github.com/cloudflare/security-audit-skill");
  assert.match(record.source.revision, /^[0-9a-f]{40}$/);
  assert.equal(record.source.revision, cf.UPSTREAM.revision, "the module and the record pin the same commit");
  assert.equal(record.source.revision, NEW_PIN);
  assert.equal(record.spdx, "MIT");
  const license = fs.readFileSync(path.join(VENDOR, "LICENSE"), "utf8");
  assert.match(license, /MIT License/);
  assert.match(license, /Copyright \(c\) 2025-2026 Cloudflare, Inc\./);
  assert.match(license, /Permission is hereby granted, free of charge/);
  const notice = fs.readFileSync(path.join(VENDOR, "NOTICE.md"), "utf8");
  assert.ok(notice.includes(record.source.revision) && notice.includes(record.source.url));
  const report = distribution.checkPack(VENDOR);
  assert.equal(report.ok, true, JSON.stringify(report.problems));
  assert.equal(record.artifact.sha256, report.identity, "the record pins the content identity");
  // The whole vendor root as a shipping root (what `jgates tools distribution --packs vendor` checks).
  const all = distribution.checkDistribution({ roots: [path.join(ROOT, "jgates", "vendor")], manifests: [] });
  assert.equal(all.ok, true, JSON.stringify(all.problems));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "jgates", "package.json"), "utf8"));
  assert.ok(pkg.files.includes("vendor/"), "the vendored material ships with the package");
});

test("vendored blocks: every upstream ordinary class and companion section is addressable by its exact reference", () => {
  const v = cf.loadVendored();
  for (const name of ["Injection", "Access control", "Resource and file handling", "Cryptography and secrets", "Business logic", "Feature abuse and data leakage", "Chained vulnerabilities and trust boundaries", "Wildcard", "Obvious things"]) {
    assert.ok(v.blocks.has(`ATTACK-CLASSES.md#${name}`), name);
  }
  assert.equal(v.companions.length, 10);
  for (const c of v.companions) {
    assert.ok(v.blocks.has(`${c.file}#Core discipline`) && v.blocks.has(`${c.file}#Validation rules`) && v.blocks.has(`${c.file}#Universal moves`), c.file);
    assert.ok(c.whenToUse.length > 50, c.file);
  }
  assert.match(v.blocks.get("WEB-PROTOCOL-AND-AUTH.md#Ordinary CSRF").text, /^\*\*Ordinary CSRF\*\*\nA browser sends ambient credentials/);
  for (const p of Object.values(v.prompts)) assert.ok(p.length > 300);
});

test("new pin: 24 ordinary blocks and 305 companion classes; every block of the earlier pin keeps its reference; text as the file has it", () => {
  const v = cf.loadVendored();
  const blocks = [...v.blocks.values()];
  assert.equal(blocks.filter((b) => b.kind === "ordinary").length, 24);
  assert.equal(blocks.filter((b) => b.kind === "class").length, 305);
  for (const [file, names] of Object.entries(EARLIER_PIN)) {
    for (const name of names) assert.ok(v.blocks.has(`${file}#${name}`), `${file}#${name}`);
  }
  // The exact names: "More to check: <topic>" and a parenthetical inside a bold class name.
  assert.ok(v.blocks.has("ATTACK-CLASSES.md#Absent and uneven controls"));
  assert.ok(v.blocks.has("ATTACK-CLASSES.md#More to check: API styles"));
  assert.equal(blocks.filter((b) => b.kind === "ordinary" && b.name.startsWith("More to check: ")).length, 14);
  const parenthetical = "RESOURCE-EXHAUSTION-AND-AVAILABILITY.md#Cost and spend amplification (new class under Quota and scheduling)";
  assert.ok(v.blocks.has(parenthetical), parenthetical);
  assert.equal(blocks.filter((b) => b.kind === "class" && b.name.includes("(")).length, 6);
  assert.ok(v.blocks.has("AI-AND-LLM.md#More attack classes"));
  // Coverage ids encode those names losslessly.
  const refs = { surface: "api", boundary: "caller", subsystem: "billing", attack_class: "Cost and spend amplification (new class under Quota and scheduling)" };
  const id = cf.coverageId(refs);
  assert.match(id, /Cost%20and%20spend%20amplification%20%28new%20class%20under%20Quota%20and%20scheduling%29$/);
  assert.equal(decodeURIComponent(id.split("::")[3]), refs.attack_class);
  assert.match(cf.coverageId({ ...refs, attack_class: "More to check: API styles" }), /::More%20to%20check%3A%20API%20styles$/);
  // Each block's text is a slice of its file, routing lines included.
  for (const b of blocks) assert.ok(vendoredText(b.file).includes(b.text), b.ref);
  assert.match(v.blocks.get("ATTACK-CLASSES.md#More to check: API styles").text, /\n {2}Signals: serializer, expand, projection, fields, select_related/);
});

test("routing data: Signals: and Path signals: are read for a file, a section, a class and a bullet", () => {
  const v = cf.loadVendored();
  // File: the two lines under a companion's title.
  const ai = v.companions.find((c) => c.file === "AI-AND-LLM.md");
  assert.ok(ai.signals.includes("openai") && ai.signals.includes("mcp\\b") && ai.signals.includes("chat\\.completions"), JSON.stringify(ai.signals));
  assert.deepEqual(ai.pathSignals, ["llm", "prompt", "mcp", "agent", "openai", "anthropic"]);
  for (const c of v.companions) assert.ok(c.signals.length > 0 && c.pathSignals.length > 0, c.file);
  const cloud = v.companions.find((c) => c.file === "CLOUD-AND-DEPLOYMENT.md");
  assert.ok(cloud.pathSignals.includes("\\.tf$"), JSON.stringify(cloud.pathSignals));
  // Section: the line under an attack-class section heading.
  assert.deepEqual(v.blocks.get("AI-AND-LLM.md#Context, retrieval, and memory attack classes").signals, ["embedding", "vector", "retriev", "rag", "memory", "chunk"]);
  assert.deepEqual(v.blocks.get("AI-AND-LLM.md#Core discipline").signals, []);
  // Class: the line under a class name.
  assert.deepEqual(v.blocks.get("AI-AND-LLM.md#Model artifact loading and provenance").signals, ["pickle", "torch", "checkpoint", "safetensors", "from_pretrained", "huggingface"]);
  assert.deepEqual(v.blocks.get("AI-AND-LLM.md#Indirect injection through retrieved or ingested content").signals, []);
  // Bullet: the indented lines under each bullet of a "More to check" block, as data of that block.
  const auth = v.blocks.get("ATTACK-CLASSES.md#More to check: Authentication and identity");
  assert.deepEqual(auth.signals, ["redirect", "follow_redirects", "authorization", "keepalive", "proxy", "casefold", "normaliz", "nfkc", "unicode", "lowercase"]);
  assert.deepEqual(auth.pathSignals, []);
  assert.deepEqual(v.blocks.get("ATTACK-CLASSES.md#Injection").signals, []);
});

test("routing data: a companion without its two title lines fails the load with the file's name", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-cf-vendor-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.cpSync(VENDOR, tmp, { recursive: true });
  const file = path.join(tmp, "attack-classes", "CLIENT-SIDE.md");
  const lines = vendoredText("CLIENT-SIDE.md").split("\n");
  assert.match(lines[1], /^Signals: /);
  assert.match(lines[2], /^Path signals: /);
  fs.writeFileSync(file, [lines[0], ...lines.slice(3)].join("\n"));
  assert.throws(() => cf.loadVendored(tmp), /CLIENT-SIDE\.md/);
  // A "More to check" bullet without its Signals: line names its block.
  fs.cpSync(path.join(VENDOR, "attack-classes", "CLIENT-SIDE.md"), file);
  const ordinary = path.join(tmp, "attack-classes", "ATTACK-CLASSES.md");
  fs.writeFileSync(ordinary, vendoredText("ATTACK-CLASSES.md").replace("\n  Signals: serializer, expand, projection, fields, select_related", ""));
  assert.throws(() => cf.loadVendored(tmp), /ATTACK-CLASSES\.md#More to check: API styles/);
  fs.cpSync(path.join(VENDOR, "attack-classes", "ATTACK-CLASSES.md"), ordinary);
  assert.equal([...cf.loadVendored(tmp).blocks.values()].filter((b) => b.kind === "class").length, 305);
  cf.loadVendored();
});

test("identities: the manifest's pack identity is the computed one; the material hash is another identity", () => {
  const record = JSON.parse(fs.readFileSync(path.join(VENDOR, "jgates-pack.json"), "utf8"));
  const identity = source.packIdentity(VENDOR);
  assert.match(identity, /^sha256:[0-9a-f]{64}$/);
  assert.equal(record.artifact.sha256, identity);
  assert.equal(distribution.checkPack(VENDOR).identity, identity);
  const material = cf.loadVendored().sha256;
  assert.match(material, /^[0-9a-f]{64}$/);
  assert.notEqual(`sha256:${material}`, identity, "the material hash covers only the texts a review receives");
});

test("ASVS mapping: every attack class it names exists at the new pin", () => {
  const v = cf.loadVendored();
  const named = [];
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") {
      if (value.unit === "semantic-ledger" && typeof value.id === "string") named.push(value.id);
      Object.values(value).forEach(walk);
    }
  };
  walk(loadMapping().entries);
  assert.ok(named.length > 0, "the mapping names attack classes");
  for (const ref of named) assert.ok(v.blocks.has(ref) && v.blocks.get(ref).kind !== "section", `unknown attack class ${ref}`);
});

test("registration: purpose security plans security-audit and is no longer blocked as unavailable", () => {
  assert.deepEqual(modules.unavailableModules, []);
  assert.ok(modules.registeredInvestigationModules().some((m) => m.methodId === "security-audit" && m.module === "security-audit"));
  const ws = setupWorkspace("cf-plan", FIXTURES.clean);
  try {
    const plan = buildSemanticPlan({ workspacePath: ws.dir, home: ws.home, env: ws.env, purpose: "security" });
    assert.deepEqual(plan.methods.map((m) => m.id), ["security-audit"]);
    assert.equal(plan.blockers.some((b) => b.code === "SEMANTIC_METHOD_UNAVAILABLE"), false, JSON.stringify(plan.blockers));
    assert.equal(plan.ready, true, JSON.stringify(plan.blockers));
  } finally {
    ws.cleanup();
  }
});

test("ledger: coverage IDs are lossless RFC 3986 encodings; the state table is enforced", () => {
  assert.equal(cf.encodeRef("src/a.js#GET /x"), "src%2Fa.js%23GET%20%2Fx");
  assert.equal(cf.encodeRef("é~"), "%C3%A9~");
  const id = cf.coverageId({ surface: "s", boundary: "b", subsystem: "x", attack_class: "ATTACK-CLASSES.md#Injection", lifecycle: "restore" });
  assert.equal(id, "s::b::x::ATTACK-CLASSES.md%23Injection::restore");
  const unit = (over) => ({ coverage_id: "s::b::x::a", canonical_refs: { surface: "s", boundary: "b", subsystem: "x", attack_class: "a" }, status: "planned", state: "pending", agent_id: null, reviewed_paths: [], local_checks: [], result_fingerprints: [], unresolved: [], ...over });
  assert.deepEqual(cf.validateLedger([unit({})]), []);
  assert.ok(cf.validateLedger([unit({ status: "covered", state: "examined", agent_id: "hunting" })]).some((p) => /covered unit has owned evidence/.test(p)));
  assert.ok(cf.validateLedger([unit({ status: "deferred" })]).some((p) => /reason/.test(p)));
  assert.ok(cf.validateLedger([unit({}), unit({})]).some((p) => /duplicate/.test(p)));
});

test("records: verdict branches stay distinct; references must have been read; severity never exceeds impact", () => {
  const seen = new Set(["src/routes.js"]);
  const ctx = { seen, lines: () => 10 };
  const base = { fingerprint: "a:b", title: "t", description: "d", trace: [{ kind: "sink", file: "src/routes.js", line: 5, scope: "f", description: "x" }], evidence: [{ file: "src/routes.js", line: 5, description: "x" }] };
  assert.ok("record" in cf.checkRecord({ ...base, claimed_root_cause: "c", reason: "guard" }, "rejected", ctx));
  assert.ok(cf.checkRecord({ ...base, claimed_root_cause: "c", reason: "guard", severity: {} }, "rejected", ctx).problems.some((p) => /must not carry severity/.test(p)));
  assert.ok(cf.checkRecord({ ...base, claimed_root_cause: "c", impact: "i", priority: "high", blockers: [], validation_plan: {} }, "needs_validation", ctx).problems.some((p) => /blockers/.test(p)));
  const unread = cf.checkRecord({ ...base, evidence: [{ file: "src/db.js", line: 1, description: "x" }], claimed_root_cause: "c", reason: "r" }, "rejected", ctx);
  assert.ok(unread.problems.some((p) => /never read/.test(p)));
  const sev = cf.checkRecord(
    { ...base, root_cause: "r", intended_behavior: "i", impact: "i", source_argument: "s", conditions: [], remediation: { strategy: "s" }, severity: { likelihood: { score: "high", reason: "r" }, impact: { score: "low", reason: "r" }, overall_severity: "high" }, confidence: { score: "high", reason: "r" } },
    "confirmed",
    ctx,
  );
  assert.ok(sev.problems.some((p) => /cannot exceed/.test(p)));
  assert.ok(cf.checkRecord({ ...base, fingerprint: "bad fingerprint" }, "rejected", ctx).problems.some((p) => /fingerprint/.test(p)));
  const order = cf.checkRecord({ ...base, trace: [base.trace[0], base.trace[0]], claimed_root_cause: "c", reason: "r" }, "rejected", ctx);
  assert.ok(order.problems.some((p) => /begins at entrypoint/.test(p)));
});

test("vulnerable fixture ends with a confirmed candidate and its clean twin with none, through the real phase pipeline", async () => {
  for (const [name, files] of [["vulnerable", FIXTURES.vulnerable], ["clean", FIXTURES.clean]]) {
    const ws = setupWorkspace(`cf-${name}`, files);
    try {
      const requests = [];
      const { result, outcome, investigation, json, audit } = await runAudit(ws, { script: fakeAuditor({ coverageId: cf.coverageId, requests }) });
      assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
      const stages = Object.fromEntries(investigation.stages.map((s) => [s.id, s]));
      for (const id of ["reconnaissance", "coverage-planning", "hunting", "coverage-critic"]) assert.equal(stages[id].state, "completed", `${name}: ${id}`);
      const findings = json("findings.json");
      const ledger = json("coverage-ledger.json");
      const meta = json("run-metadata.json");
      assert.equal(meta.run_status, "complete", JSON.stringify(meta));
      assert.equal(meta.upstream.revision, cf.UPSTREAM.revision);
      assert.equal(meta.ledger_validation.ok, true, JSON.stringify(meta.ledger_validation));
      const injection = ledger.find((u) => u.attack_class === "Injection");
      assert.equal(injection.state, "examined");
      assert.deepEqual(ledger.find((u) => u.canonical_refs.attack_class === "ATTACK-CLASSES.md#Cryptography and secrets").state, "not-applicable");
      if (name === "vulnerable") {
        assert.deepEqual(investigation.candidates.map((c) => [c.status, c.confirmation]), [["confirmed", "confirmed"]]);
        const [c] = investigation.candidates;
        assert.equal(c.severity, "blocking", "a high overall severity is a blocking JGates finding");
        assert.equal(c.verification.outcome, "verified");
        assert.equal(findings.length, 1);
        assert.equal(findings[0].verdict, "confirmed");
        assert.equal(findings[0].fingerprint, FINGERPRINT);
        assert.equal(findings[0].evidence_basis, "source-argument");
        assert.ok(findings[0].evidence.some((e) => e.file === "src/db.js"), "the refuter's own evidence, from the helper it read");
        assert.equal(injection.status, "candidate");
        assert.deepEqual(injection.result_fingerprints, [FINGERPRINT]);
        assert.deepEqual(injection.local_checks.map((k) => k.agent_id), ["hunting", "refutation-c1", "verification-c1"]);
        assert.equal(outcome.conclusion.status, "REJECTED");
        assert.equal(result.findings.length, 1);
        assert.equal(stages.refutation.contexts.length, 1);
        assert.equal(stages.verification.contexts.length, 1);
        // Independent contexts: the refuter and the verifier never see the hunter's conversation.
        const refute = requests.filter((r) => r.contextLabel === "refutation:C1");
        assert.equal(refute[0].messages.length, 1);
        assert.equal(JSON.stringify(refute[0].messages).includes("One injection candidate."), false);
        assert.match(fs.readFileSync(audit("REPORT.md"), "utf8"), /SQL injection in GET \/users/);
        assert.match(fs.readFileSync(audit("agent-context.md"), "utf8"), /<<<JGATES-DATA[\s\S]*sqli:src\/routes\.js:getUser[\s\S]*JGATES-DATA>>>/);
      } else {
        assert.deepEqual(investigation.candidates, []);
        assert.deepEqual(findings, []);
        assert.equal(injection.status, "covered");
        assert.equal(outcome.conclusion.status, "APPROVED");
        assert.deepEqual(result.findings, []);
        assert.equal(stages.refutation.reason, "no candidate to validate");
      }
      for (const f of ["run-metadata.json", "architecture.md", "coverage-ledger.json", "findings.json", "REPORT.md", "FINDINGS-DETAIL.md", "NEEDS-VALIDATION.md", "agent-context.md"]) {
        assert.ok(result.artifacts.outputs.includes(`evidence/security-audit/${f}`), f);
      }
    } finally {
      ws.cleanup();
    }
  }
});

test("prior ledger: a same-source confirmed record is carried to current refutation and verification; changed source returns as current work", async () => {
  const ws = setupWorkspace("cf-prior", FIXTURES.vulnerable);
  try {
    const first = await runAudit(ws, { script: fakeAuditor({ coverageId: cf.coverageId }) });
    assert.equal(first.json("findings.json")[0].verdict, "confirmed");
    const firstId = first.result.runId;

    // Unchanged source: the record is carried, the hunter may not re-report it, a fresh refuter re-checks it.
    const second = await runAudit(ws, { scope: { mode: "full", baseline: firstId }, script: fakeAuditor({ coverageId: cf.coverageId }) });
    assert.equal(second.outcome.state, "completed", JSON.stringify(second.outcome.reason));
    const meta = second.json("run-metadata.json");
    assert.equal(meta.prior_run.state, "read");
    assert.equal(meta.prior_run.baselineRunId, firstId);
    const [carried] = second.investigation.candidates;
    assert.equal(second.investigation.candidates.length, 1);
    assert.equal(carried.details.reported_by, `prior:${firstId}`);
    assert.equal(carried.details.carried.verdict, "confirmed");
    assert.equal(carried.status, "confirmed");
    assert.equal(carried.validation.context, "refutation:C1", "the carried record went through current refutation");
    assert.equal(carried.verification.outcome, "verified");
    const hunt = second.investigation.stages.find((s) => s.id === "hunting").contexts[0];
    assert.ok(hunt.artifact.problems.some((p) => /carried or unchanged prior record/.test(p)), JSON.stringify(hunt.artifact.problems));
    const unit = second.json("coverage-ledger.json").find((u) => u.attack_class === "Injection");
    assert.equal(unit.prior_status, "prior_confirmed_same_source");
    assert.equal(unit.status, "candidate");
    assert.equal(unit.agent_id, "refutation-c1", "the verifier that re-checks a carried record owns its unit");
    assert.equal(second.json("findings.json")[0].carried.baselineRunId, firstId);
    const planBrief = second.investigation.stages.find((s) => s.id === "coverage-planning");
    assert.equal(planBrief.state, "completed");

    // Changed source: nothing is carried; the unit returns as current work and the hunter finds the root cause again.
    fs.writeFileSync(path.join(ws.dir, "src", "routes.js"), `// users routes\n${FIXTURES.vulnerable["src/routes.js"]}`);
    ws.git("commit", "-qam", "comment");
    const third = await runAudit(ws, { scope: { mode: "full", baseline: second.result.runId }, script: fakeAuditor({ coverageId: cf.coverageId }) });
    assert.equal(third.outcome.state, "completed", JSON.stringify(third.outcome.reason));
    const [again] = third.investigation.candidates;
    assert.equal(again.details.carried, undefined);
    assert.equal(again.details.reported_by, "hunting");
    assert.equal(third.json("coverage-ledger.json").find((u) => u.attack_class === "Injection").prior_status, "prior_confirmed_changed_source");
  } finally {
    ws.cleanup();
  }
});

test("prior ledger: a review records its material hash; a baseline planned with other material is not carried and the run says why", async () => {
  const ws = setupWorkspace("cf-material", FIXTURES.vulnerable);
  try {
    const recordOf = (run) => JSON.parse(fs.readFileSync(path.join(run.result.runDir, "evidence", "investigation.json"), "utf8"));
    const first = await runAudit(ws, { script: fakeAuditor({ coverageId: cf.coverageId }) });
    assert.equal(first.json("findings.json")[0].verdict, "confirmed");
    const material = cf.loadVendored().sha256;
    const recorded = recordOf(first);
    assert.equal(recorded.module.provenance.vendoredSha256, material, "the review records the hash of the texts it received");
    assert.equal(recorded.module.provenance.revision, NEW_PIN);
    assert.equal(recorded.module.version, `3+${NEW_PIN.slice(0, 7)}`, "the module version follows the pin");

    const expectNotCarried = async (baseline) => {
      const next = await runAudit(ws, { scope: { mode: "full", baseline: baseline.result.runId }, script: fakeAuditor({ coverageId: cf.coverageId }) });
      const meta = next.json("run-metadata.json");
      assert.equal(meta.prior_run.state, "missing");
      assert.equal(meta.prior_run.baselineRunId, baseline.result.runId);
      assert.match(meta.prior_run.message, /planned with other material/);
      assert.ok(next.investigation.candidates.every((c) => c.details.carried === undefined && !String(c.details.reported_by ?? "").startsWith("prior:")), JSON.stringify(next.investigation.candidates.map((c) => c.details)));
      assert.ok(next.json("coverage-ledger.json").every((u) => !/^prior_confirmed/.test(String(u.prior_status ?? ""))), "no prior unit is seeded from the baseline");
      return next;
    };

    // A baseline planned with other material: its recorded hash differs.
    const file = path.join(first.result.runDir, "evidence", "investigation.json");
    fs.writeFileSync(file, JSON.stringify({ ...recorded, module: { ...recorded.module, provenance: { ...recorded.module.provenance, vendoredSha256: "0".repeat(64) } } }));
    await expectNotCarried(first);

    // A baseline that records no material hash at all.
    const { vendoredSha256: _dropped, ...withoutHash } = recorded.module.provenance;
    fs.writeFileSync(file, JSON.stringify({ ...recorded, module: { ...recorded.module, provenance: withoutHash } }));
    await expectNotCarried(first);

    // The same material: the baseline is read again.
    fs.writeFileSync(file, JSON.stringify(recorded));
    const same = await runAudit(ws, { scope: { mode: "full", baseline: first.result.runId }, script: fakeAuditor({ coverageId: cf.coverageId }) });
    assert.equal(same.json("run-metadata.json").prior_run.state, "read");
  } finally {
    ws.cleanup();
  }
});

test("fresh verification: a rejection of a confirmed record is not applied; the record stays unresolved and the run is incomplete", async () => {
  const ws = setupWorkspace("cf-dispute", FIXTURES.vulnerable);
  try {
    const base = fakeAuditor({ coverageId: cf.coverageId });
    const script = (request) => {
      const turn = request.messages.filter((m) => m.role === "assistant").length;
      if (request.contextLabel.startsWith("verification") && turn === 1) {
        return {
          text: JSON.stringify({
            decision: "replace",
            reason: "I think the driver escapes it.",
            record: { verdict: "rejected", fingerprint: FINGERPRINT, title: "SQL injection in GET /users", description: "d", claimed_root_cause: "c", trace: [{ kind: "sink", file: "src/db.js", line: 4, scope: "raw", description: "x" }], evidence: [{ file: "src/db.js", line: 4, description: "x" }], reason: "escaped" },
          }),
        };
      }
      return base(request);
    };
    const { outcome, investigation, json } = await runAudit(ws, { script });
    const [c] = investigation.candidates;
    assert.equal(c.verification.outcome, "disputed");
    assert.equal(c.status, "unresolved");
    assert.match(c.reason, /disputed the confirmed record/);
    assert.equal(outcome.state, "budget-exhausted", "incomplete, never favorable");
    assert.equal(outcome.conclusion.status, "INCOMPLETE");
    const meta = json("run-metadata.json");
    assert.equal(meta.run_status, "incomplete");
    assert.equal(meta.incomplete_reason, "verification_disputed_needs_further_independent_verification");
    assert.deepEqual(json("findings.json"), [], "an unvalidated record never enters findings.json");
    assert.deepEqual(meta.unvalidated.map((u) => u.fingerprint), [FINGERPRINT]);
  } finally {
    ws.cleanup();
  }
});

test("budget gate: limits that cannot fund reconnaissance and the reserves launch no context and end incomplete", async () => {
  const ws = setupWorkspace("cf-budget", FIXTURES.vulnerable);
  try {
    const requests = [];
    const { outcome, investigation, json } = await runAudit(ws, { budget: { maxCalls: 3 }, script: fakeAuditor({ coverageId: cf.coverageId, requests }) });
    assert.deepEqual(requests, [], "no model call was sent");
    assert.equal(outcome.state, "budget-exhausted");
    assert.ok(investigation.stages.every((s) => s.state === "budget-exhausted"));
    assert.match(investigation.budget.exhausted.message, /cannot fund the security-audit minimum/);
    assert.equal(json("run-metadata.json").incomplete_reason, "budget_cannot_fund_reconnaissance_and_reserves");
  } finally {
    ws.cleanup();
  }
});

test("focus: ignore rules, spelling dictionaries, documentation and files with no code are outside the audit; manifests and deployment files are not", () => {
  const focus = (p, text = "content\n") => cf.inAuditFocus({ path: p, readFile: () => text });
  // What the audit must read.
  for (const p of ["src/app.py", "pyproject.toml", "requirements.txt", "requirements-dev.txt", "package.json", "package-lock.json", "poetry.lock", "Dockerfile", "docker-compose.yml", ".github/workflows/ci.yml", ".dockerignore", ".npmignore", ".gitmodules", "CODEOWNERS", "robots.txt", "docs/requirements.txt", "docs/page.mdx", "cspell.config.js", "bin/history"]) {
    assert.equal(focus(p), true, p);
  }
  // Outside its subject, by what the file is.
  for (const p of [".gitignore", "sub/.gitignore", ".gitattributes", ".hgignore", "cspell.json", ".cspell.json", "cspell.config.yaml", ".cspell/words.txt", ".codespellrc", "README.md", "docs/guide.rst", "docs/intro.adoc", "CHANGELOG.md", "LICENSE", "LICENSE.txt", "readme.txt", "SECURITY.md"]) {
    assert.equal(focus(p), false, p);
  }
  // Instructions a coding agent acts on are input a tool obeys: they stay in the audit although they are Markdown.
  for (const p of ["AGENTS.md", "CLAUDE.md", "skills/review/SKILL.md", ".claude/commands/ship.md", ".github/copilot-instructions.md", ".github/prompts/fix.prompt.md"]) assert.equal(focus(p), true, p);
  // A file with nothing in it, and a source file with only comments, docstrings and blank lines.
  assert.equal(focus("pkg/__init__.py", ""), false);
  assert.equal(focus("pkg/__init__.py", '"""Domain layer: greeting rules."""\n'), false);
  assert.equal(focus("pkg/__init__.py", "# marker\n\n'''docs'''\n"), false);
  assert.equal(focus("pkg/__init__.py", '"""Sample."""\n\n__version__ = "0.1.0"\n'), true, "an assignment is code");
  assert.equal(focus("pkg/__init__.py", 'f"""{run()}"""\n'), true, "a formatted string runs code");
  assert.equal(focus("pkg/__init__.py", '"""never closed\n'), true);
  assert.equal(focus("src/index.ts", "// only a note\n/* and\n a block */\n"), false);
  assert.equal(focus("src/index.ts", "/* note */ export {};\n"), true);
  assert.equal(focus("src/index.ts", '"use strict";\n'), true, "only Python has docstrings");
  assert.equal(focus("run.sh", "#!/bin/sh\n# nothing yet\n"), false);
  assert.equal(focus("settings.yml", "# only a comment\n"), true, "not a source file: it stays, the pass reads it");
  assert.equal(cf.inAuditFocus({ path: "src/app.py", readFile: () => null }), true, "a file that cannot be read stays in the focus");
  assert.equal(cf.hasNoCode("# a\n\n", { hash: true, slash: false, docstrings: false }), true);
  assert.equal(cf.hasNoCode("x = 1  # a\n", { hash: true, slash: false, docstrings: true }), false);
});

test("coverage pass: files of the audit's focus that the first stages left unread are read while budget remains, and the audit ends complete", async () => {
  const ws = setupWorkspace("cf-pass", { ...FIXTURES.clean, ...AROUND });
  try {
    const requests = [];
    // Reconnaissance reads the code and the README, the hunter its unit: the manifests and pkg/version.py stay unread.
    const { result, outcome, investigation, json, audit } = await runAudit(ws, { script: fakeAuditor({ coverageId: cf.coverageId, reconReads: [...CODE, "README.md"], requests }) });
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    assert.deepEqual(investigation.stages.map((s) => s.id), ["reconnaissance", "coverage-planning", "hunting", "coverage-critic", "coverage-pass", "refutation", "verification"]);
    const pass = stageOf(investigation, "coverage-pass");
    assert.equal(pass.state, "completed");
    assert.deepEqual(pass.contexts.map((c) => [c.label, c.artifact.valid]), [["coverage-pass:1", true]]);
    // The context is told exactly which files to read: the unread ones of the focus, never the out-of-focus ones.
    const first = requests.find((r) => r.contextLabel === "coverage-pass:1");
    assert.equal(first.messages.length, 1, "a fresh context");
    assert.deepEqual(listed(first.messages[0].text, "Files to read").sort(), DUE);
    assert.equal(investigation.complete, true, JSON.stringify(investigation.incomplete));
    assert.equal(result.decision, "passed");
    assert.equal(outcome.conclusion.status, "APPROVED");
    assert.equal(investigation.coverage.focus, cf.SECURITY_AUDIT_FOCUS);
    assert.deepEqual({ ...investigation.coverage.pass, read: [...investigation.coverage.pass.read].sort() }, { stage: "coverage-pass", contexts: 1, read: DUE, stopped: null });
    assert.deepEqual(gapsOf(investigation, "NOT_EXAMINED"), []);
    // A file outside the focus that a context read all the same counts as read; the others are shown as outside it.
    assert.deepEqual(gapsOf(investigation, "OUT_OF_METHOD_FOCUS"), OUTSIDE.filter((p) => p !== "README.md"));
    assert.ok(investigation.usage.calls < investigation.budget.limits.maxCalls, "the pass ran inside the budget");
    assert.equal(investigation.budget.exhausted, null);
    const meta = json("run-metadata.json");
    assert.equal(meta.run_status, "complete", JSON.stringify(meta.incomplete_reason));
    assert.deepEqual(meta.coverage_pass, { state: "completed", contexts: 1, files_read: DUE });
    assert.deepEqual(meta.subjects_not_read, []);
    assert.deepEqual(meta.phases.find((p) => p.phase === "Hunting").stages.map((s) => s.id), ["hunting", "coverage-critic", "coverage-pass"]);
    assert.match(fs.readFileSync(audit("REPORT.md"), "utf8"), /Coverage pass \(the files the earlier stages left unread\): 3 file\(s\) read/);
    // A run that resumes this one finds the pass among the completed stages, with what it read.
    const state = JSON.parse(fs.readFileSync(path.join(result.runDir, RESUME_STATE), "utf8"));
    assert.ok(state.completedStages.includes("coverage-pass"));
    assert.equal(state.coveragePass.stage, "coverage-pass");
  } finally {
    ws.cleanup();
  }
});

test("coverage pass: a candidate it finds goes through the same independent refutation and fresh verification", async () => {
  const ws = setupWorkspace("cf-pass-candidate", FIXTURES.vulnerable);
  try {
    // Nobody opens the handler before the pass: reconnaissance and the hunter read the helper only.
    const { outcome, investigation, json } = await runAudit(ws, { script: fakeAuditor({ coverageId: cf.coverageId, reconReads: ["jgates.yml", "src/db.js", "src/driver.js"], hunterReads: ["src/db.js"] }) });
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    assert.deepEqual(investigation.coverage.pass.read, ["src/routes.js"]);
    const [c] = investigation.candidates;
    assert.equal(investigation.candidates.length, 1);
    assert.deepEqual(c.reportedBy, { stage: "coverage-pass", context: "coverage-pass:1" });
    assert.equal(c.details.reported_by, "coverage-pass-1");
    assert.equal(c.validation.context, "refutation:C1");
    assert.equal(c.status, "confirmed");
    assert.equal(c.verification.outcome, "verified");
    assert.equal(investigation.complete, true);
    assert.equal(outcome.conclusion.status, "REJECTED");
    const [finding] = json("findings.json");
    assert.deepEqual([finding.fingerprint, finding.verdict, finding.decided_by], [FINGERPRINT, "confirmed", "refutation-c1"]);
    assert.deepEqual(finding.coverage_ids, [], "a pass candidate belongs to no coverage unit");
    assert.equal(json("run-metadata.json").ledger_validation.ok, true);
  } finally {
    ws.cleanup();
  }
});

test("coverage pass: it stops at the budget, and the result says which file of the focus was not read and why; an unread manifest keeps the audit incomplete", async () => {
  const ws = setupWorkspace("cf-pass-budget", { ...FIXTURES.clean, ...AROUND });
  try {
    const requests = [];
    // Nine calls: four are reserved for validation, and reconnaissance, planning and hunting spend the other five.
    const { result, outcome, investigation, json } = await runAudit(ws, { budget: { maxCalls: 9 }, script: fakeAuditor({ coverageId: cf.coverageId, reconReads: CODE, requests }) });
    assert.deepEqual([investigation.budget.limits.maxCalls, investigation.budget.reserve.calls], [9, 4]);
    assert.equal(requests.some((r) => r.contextLabel.startsWith("coverage-pass")), false, "no model call beyond the exploration share");
    assert.equal(stageOf(investigation, "coverage-critic").state, "completed", "the reserve still paid for the critic");
    const pass = stageOf(investigation, "coverage-pass");
    assert.equal(pass.state, "budget-exhausted");
    assert.deepEqual(pass.contexts.map((c) => [c.label, c.status]), [["coverage-pass:1", "budget"]]);
    assert.equal(outcome.state, "budget-exhausted");
    assert.equal(result.decision, "incomplete");
    assert.equal(result.complete, false);
    assert.equal(outcome.conclusion.status, "INCOMPLETE");
    assert.deepEqual([investigation.budget.exhausted.stage, investigation.budget.exhausted.dimension], ["coverage-pass", "calls"]);
    // The result: which files, and why.
    assert.match(outcome.reason, /the exploration share of 5 call\(s\) is spent \(4 reserved for validation\) during coverage-pass/);
    assert.match(outcome.reason, /3 subject\(s\) the method examines were not read \(/);
    for (const p of DUE) assert.ok(outcome.reason.includes(p), `${p} in: ${outcome.reason}`);
    for (const p of OUTSIDE) assert.equal(outcome.reason.includes(p), false, `${p} is not work left undone`);
    assert.deepEqual(gapsOf(investigation, "NOT_EXAMINED"), DUE);
    const manifest = investigation.coverage.gaps.find((g) => g.path === "requirements.txt");
    assert.match(manifest.reason, /^the coverage pass stopped before reading it: the exploration share of 5 call\(s\) is spent/);
    assert.deepEqual(gapsOf(investigation, "OUT_OF_METHOD_FOCUS"), OUTSIDE);
    assert.deepEqual(investigation.coverage.pass, { stage: "coverage-pass", contexts: 0, read: [], stopped: "budget", reason: investigation.budget.exhausted.message });
    // The same for the screen (worded there in the person's language) and for the audit's own records.
    const explanation = explanationOf(outcome, investigation);
    assert.deepEqual([explanation.kind, explanation.stage, [...explanation.unread].sort()], ["budget", "coverage-pass", DUE]);
    const meta = json("run-metadata.json");
    assert.equal(meta.run_status, "incomplete");
    assert.equal(meta.incomplete_reason, "budget_exhausted_during_coverage-pass");
    assert.deepEqual([...meta.subjects_not_read].sort(), DUE);
  } finally {
    ws.cleanup();
  }
});

test("focus: a file outside the audit's subject that nobody read does not make it incomplete, and the result shows it as outside the method", async () => {
  const ws = setupWorkspace("cf-focus", { ...FIXTURES.clean, ...AROUND });
  try {
    const requests = [];
    const { result, outcome, investigation } = await runAudit(ws, { script: fakeAuditor({ coverageId: cf.coverageId, reconReads: [...CODE, ...DUE], requests }) });
    assert.equal(outcome.state, "completed", JSON.stringify(outcome.reason));
    assert.equal(investigation.complete, true, JSON.stringify(investigation.incomplete));
    assert.equal(result.decision, "passed");
    // Nothing of the focus was unread: the pass starts no context and spends nothing.
    const pass = stageOf(investigation, "coverage-pass");
    assert.deepEqual([pass.state, pass.contexts.length, pass.reason], ["completed", 0, "every subject the method examines was already read"]);
    assert.equal(requests.some((r) => r.contextLabel.startsWith("coverage-pass")), false);
    assert.deepEqual(gapsOf(investigation, "OUT_OF_METHOD_FOCUS"), OUTSIDE);
    for (const g of investigation.coverage.gaps.filter((x) => x.code === "OUT_OF_METHOD_FOCUS")) assert.equal(g.reason, `outside what this method examines (${cf.SECURITY_AUDIT_FOCUS})`);
    assert.deepEqual(gapsOf(investigation, "NOT_EXAMINED"), []);
    // The result screen's data: these files are apart from the unresolved ones, under the code the screen words.
    const { workspaceId } = await load("core/ids/index.js");
    const views = await load("server/routes/semantic-views.js");
    const server = { home: ws.home, workspace: { id: workspaceId(ws.dir), path: ws.dir }, policyMode: false, log: () => undefined };
    const report = views.routes.find((r) => r.method === "GET" && r.path === "/api/semantic/runs/:id/report").handler({ params: { id: result.runId }, server }).json.report;
    assert.equal(report.complete, true);
    assert.equal(report.focus, cf.SECURITY_AUDIT_FOCUS);
    assert.deepEqual(report.units.outOfScope.filter((u) => u.code === "OUT_OF_METHOD_FOCUS").map((u) => u.id).sort(), OUTSIDE);
    assert.deepEqual(report.units.unresolved.map((u) => u.id).filter((id) => OUTSIDE.includes(id)), []);
  } finally {
    ws.cleanup();
  }
});

test("coverage pass: a context that reads none of its files ends the pass; the files stay gaps with that reason and the audit is incomplete", async () => {
  const ws = setupWorkspace("cf-pass-idle", { ...FIXTURES.clean, ...AROUND });
  const before = getLocale();
  setLocale("en");
  try {
    const { result, outcome, investigation } = await runAudit(ws, { script: fakeAuditor({ coverageId: cf.coverageId, reconReads: CODE, passReads: () => [] }) });
    const pass = stageOf(investigation, "coverage-pass");
    assert.deepEqual([pass.state, pass.contexts.length], ["completed", 1], "one context, not one per unread file");
    assert.equal(investigation.coverage.pass.stopped, "no-progress");
    assert.equal(outcome.state, "completed");
    assert.equal(investigation.complete, false);
    assert.equal(result.decision, "incomplete");
    assert.match(outcome.reason, /The review finished, but no artifact declared 3 files of the scope as read \(.*requirements\.txt.*\), so it is not complete\./);
    assert.deepEqual(gapsOf(investigation, "NOT_EXAMINED"), DUE);
    assert.equal(investigation.coverage.gaps.find((g) => g.path === "pyproject.toml").reason, "the coverage pass asked a context to read it and no artifact declared it as read");
    assert.ok(investigation.coverage.gaps.some((g) => g.code === "DECLARED_BY_MODEL" && g.stage === "coverage-pass" && g.path === "pyproject.toml"), "what the context said about it is kept");
  } finally {
    setLocale(before);
    ws.cleanup();
  }
});

test("coverage pass and resume: a run that resumes a pass stopped half way is given only what is still unread", async () => {
  const ws = setupWorkspace("cf-pass-resume", { ...FIXTURES.clean, ...AROUND });
  try {
    const request = { schemaVersion: 1, method: "security-audit", quality: null, purpose: "security", scope: null };
    // Each context of the first run reads one file; the provider fails when the second context starts.
    const base = fakeAuditor({ coverageId: cf.coverageId, reconReads: CODE, passReads: (asked) => asked.slice(0, 1) });
    const failing = (r) => {
      if (r.contextLabel === "coverage-pass:2") throw new Error("the provider is down");
      return base(r);
    };
    const first = await runAudit(ws, { script: failing, request });
    assert.equal(first.result.complete, false);
    assert.deepEqual(stageOf(first.investigation, "coverage-pass").contexts.map((c) => [c.label, c.status]), [["coverage-pass:1", "answered"], ["coverage-pass:2", "error"]]);
    const state = JSON.parse(fs.readFileSync(path.join(first.result.runDir, RESUME_STATE), "utf8"));
    assert.deepEqual(state.completedStages, ["reconnaissance", "coverage-planning", "hunting", "coverage-critic"]);
    const readFirst = DUE.filter((p) => !gapsOf(first.investigation, "NOT_EXAMINED").includes(p));
    assert.equal(readFirst.length, 1);

    const requests = [];
    const second = await runAudit(ws, { script: fakeAuditor({ coverageId: cf.coverageId, requests }), resume: first.result.runId, request });
    assert.equal(second.outcome.state, "completed", JSON.stringify(second.outcome.reason));
    assert.deepEqual(second.investigation.stages.map((s) => s.reused?.runId ?? null), [first.result.runId, first.result.runId, first.result.runId, first.result.runId, null, null, null]);
    assert.deepEqual([...new Set(requests.map((r) => r.contextLabel))], ["coverage-pass:1"], "only the pass ran, in one context");
    assert.deepEqual(listed(requests[0].messages[0].text, "Files to read").sort(), DUE.filter((p) => !readFirst.includes(p)), "the file the first run read is not read again");
    assert.equal(second.investigation.complete, true);
    assert.deepEqual(gapsOf(second.investigation, "NOT_EXAMINED"), []);
  } finally {
    ws.cleanup();
  }
});

test("invalid output: a reconnaissance answer that is not the JSON artifact makes the run invalid, never favorable", async () => {
  const ws = setupWorkspace("cf-invalid", FIXTURES.clean);
  try {
    const base = fakeAuditor({ coverageId: cf.coverageId });
    const script = (request) => (request.contextLabel === "reconnaissance" ? { text: "Looks fine to me." } : base(request));
    const { result, outcome } = await runAudit(ws, { script });
    assert.equal(outcome.state, "invalid");
    assert.equal(result.decision, "invalid");
    assert.equal(outcome.conclusion.status, "INVALID");
  } finally {
    ws.cleanup();
  }
});
