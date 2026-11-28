import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parseArgs } from "../dist/cli/args.js";
import { scopeFlags } from "../dist/cli/commands/semantic.js";
import { loadCommands } from "../dist/cli/loader.js";

// The commands in the product documentation (docs/jgates/*.md) are real.
//
// The static checks parse commands and validate navigation labels against the product. The fixture checks run
// executable examples from Bash fences in docs/jgates with JGATES_HOME in a temp folder.
// A page is extended by dropping a new docs/jgates/<name>.<locale>.md; nothing here lists the pages except PAGE_SETUP,
// which says how a page starts (see below), and REQUIRED_PAGES, the pages every locale must have.

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..", "..");
const MAIN = path.resolve(here, "..", "dist", "cli", "main.js");
const DOCS = path.join(ROOT, "docs", "jgates");
const require = createRequire(import.meta.url);
const fixture = require("../../tests/fixtures/jgates/main-fixture.js");

const LOCALES = ["pt-BR", "en"];
const REQUIRED_PAGES = [
  "getting-started",
  "ci",
  "templates-and-profiles",
  "editor",
  "adapters",
  "compatibility",
  "quality-integrations",
  "security",
  "semantic-gate",
  "agents",
  "data-folder",
  "limitations",
  "troubleshooting",
  "services",
  "extension",
  "storage",
];

/**
 * How a page starts, by page name. `init` (the default): the fixture already has the configuration `jgates init` writes.
 * `none`: a clean fixture (the page runs `jgates init` itself). `tools`: init plus an instance `ruff-api` in tools.yml.
 */
const PAGE_SETUP = { "getting-started": "none", editor: "tools", adapters: "tools" };

/**
 * Commands never executed by the test (they serve, download, delete or run the whole gate, or they talk to the container
 * engine); they are still checked statically. The lifecycle commands (setup, status, deps, clean, uninstall) and the tools
 * subcommands that build, download, export or import touch the engine and the machine, so a test never runs them for real.
 */
const ENGINE_TOOLS_SUBCOMMANDS = new Set(["update-data", "prepare-codeql", "export", "import", "build-extension", "test", "add-custom"]);
const NOT_EXECUTED = [
  (t) => t[0] === "ui",
  (t) => t[0] === "run",
  // A Semantic run needs a configured provider and spends model calls: its pages are checked for the command, its flags
  // and its subcommands (the other tests of this file), never executed.
  (t) => t[0] === "semantic" && t[1] === "run",
  (t) => ["setup", "status", "deps", "clean", "uninstall"].includes(t[0]),
  (t) => t[0] === "tools" && t[1] === "prepare" && !t.includes("--dry-run"),
  (t) => t[0] === "tools" && ENGINE_TOOLS_SUBCOMMANDS.has(t[1]) && !(t[1] === "add-custom" && t.includes("--dry-run")),
  (t) => t[0] === "gc" && t.includes("--yes"),
  (t) => t[0] === "doctor" && t.some((flag) => ["--fix", "--yes", "--include-optional"].includes(flag)),
];

const homes = [];
const dirs = [];
test.after(() => {
  for (const d of [...homes, ...dirs]) fs.rmSync(d, { recursive: true, force: true });
});

// In-image mode (tests/setup/in-image.mjs): the repository .venv stands for the sidecar environment of the tools image.
const VENV_PYTHON = [path.join("Scripts", "python.exe"), path.join("bin", "python")].map((p) => path.join(ROOT, ".venv", p)).find((p) => fs.existsSync(p));

function jgates(args, { cwd, home } = {}) {
  const r = spawnSync(process.execPath, [MAIN, ...args], {
    encoding: "utf8",
    cwd,
    timeout: 90000,
    env: { ...process.env, ...(VENV_PYTHON && !process.env.JGATES_PYTHON ? { JGATES_PYTHON: VENV_PYTHON } : {}), JGATES_HOME: home, NO_COLOR: "1" },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Splits examples at whitespace, keeping quoted arguments and documented placeholders together. */
export function splitWords(line) {
  const words = [];
  let current = "";
  let quote = null;
  let started = false;
  for (const ch of line) {
    if (quote) {
      if (quote === ">" || ch !== quote) current += ch;
      if (ch === quote) quote = null;
    } else if (ch === "<") {
      current += ch;
      quote = ">";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || current) words.push(current);
      current = "";
      started = false;
    } else current += ch;
  }
  if (started || current) words.push(current);
  return words;
}

/** The `jgates ...` command lines of the ```bash / ```sh blocks of a page (continuations with a trailing backslash joined). */
export function extractCommands(markdown) {
  const commands = [];
  const fence = /^```(bash|sh|shell)\s*\n([\s\S]*?)^```/gm;
  let match;
  while ((match = fence.exec(markdown))) {
    const lines = match[2].replace(/\\\n/g, " ").split("\n");
    for (const raw of lines) {
      const line = raw.trim();
      if (!line.startsWith("jgates ")) continue;
      const words = splitWords(line.replace(/\s+#.*$/, ""));
      commands.push({ line, words: words.slice(1) });
    }
  }
  return commands;
}

const pages = fs
  .readdirSync(DOCS)
  .filter((f) => /\.(pt-BR|en)\.md$/.test(f))
  .sort();

const CLI_COMMANDS = new Map((await loadCommands()).filter((c) => !c.hidden).map((c) => [c.name, c]));
const optionsFor = (name) => CLI_COMMANDS.get(name)?.options ?? [];

function checkCommand(source, line) {
  const shell = line.replace(/^npx\s+/, "").replace(/\s+#.*$/, "");
  // Usage blocks denote optional arguments with brackets. The parser sees the arguments inside them.
  const words = splitWords(shell).slice(1).map((word) => word.replace(/^\[|\]$/g, ""));
  // Use a known command for the documented generic command-help form in each language.
  if (/^<(command|comando)>$/.test(words[0])) words[0] = "tools";
  const parsed = parseArgs(words, optionsFor);
  const context = `${source}: ${line}`;
  assert.equal(parsed.problem, null, `${context}: ${parsed.problem?.kind} ${parsed.problem?.name}`);
  const name = parsed.command;
  if (name === null && (parsed.options.help || parsed.options.version)) return;
  const command = CLI_COMMANDS.get(name);
  assert.ok(command, `${context}: unknown command ${name}`);
  if (name === "help" && parsed.args[0] && !/^<[^>]+>$/.test(parsed.args[0])) {
    assert.ok(CLI_COMMANDS.has(parsed.args[0]), `${context}: unknown help topic`);
  }
  const [first, second] = parsed.args;
  const action = name === "coverage" ? second : first;
  if (name === "coverage" && first !== undefined) assert.equal(first, "asvs", `${context}: unknown coverage map`);
  if (action && !/^<[^>]+>$/.test(action) && !(name === "api" && action === "METHOD") && command.subcommands?.length) {
    for (const alternative of action.split("|")) {
      assert.ok(command.subcommands.includes(alternative), `${context}: unknown ${name} action ${alternative}`);
    }
  }
  if (name === "tools" && first === "config" && second) {
    const actions = command.subcommandArgs.config.match(/^<([^>]+)>/)[1].split("|");
    assert.ok(actions.includes(second), `${context}: unknown tools config action ${second}`);
  }
  if (name === "semantic" && /^(plan|run)(\|(plan|run))*$/.test(first)) {
    const scope = scopeFlags(parsed);
    assert.ok(scope.ok, `${context}: ${scope.code} ${JSON.stringify(scope.params)}`);
  }
}

function checkMarkdownCommands(source, markdown) {
  const text = markdown.replace(/\r\n/g, "\n");
  const lines = text.replace(/\\\n/g, " ").split("\n");
  const prose = text.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, "");
  for (const match of prose.matchAll(/`([^`\n]+)`/g)) lines.push(match[1]);
  for (const line of lines) {
    const command = line.trim().match(/^(?:-\s+)?(?:run:\s+)?(?:printf\s.*?\s\|\s+)?((?:npx\s+)?jgates\s+.*)$/)?.[1];
    if (command) checkCommand(source, command);
  }
}

/** True when `text` appears in a file under jgates/src or jgates/ui/src (portable replacement for `grep -rlF`). */
function isReadInSources(text) {
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (walk(full)) return true;
      } else if (fs.readFileSync(full, "utf8").includes(text)) return true;
    }
    return false;
  };
  return [path.join(ROOT, "jgates", "src"), path.join(ROOT, "jgates", "ui", "src")].some((dir) => fs.existsSync(dir) && walk(dir));
}

const isTemplate = (words) => words.some((w) => /<[^>]+>/.test(w));

/**
 * The body files the pages tell the reader to write before a `jgates api` write, each built as its page says (from the
 * answer of the GET the page shows before it), so the documented write really runs. A page that names another file
 * fails its test until the file has its recipe here.
 */
const BODY_FILES = {
  // getting-started: {"expectedRevision":"<revision from GET>","changes":{"failFast":true}}
  "execution.json": (get) => ({ expectedRevision: get("/api/config/execution").revision, changes: { failFast: true } }),
  // semantic-gate: expectedRevision is the form.revision of GET /api/semantic, then provider and model.
  "semantic-provider.json": (get) => ({ expectedRevision: get("/api/semantic").form.revision, provider: "codex-cli", model: "gpt-5.5" }),
};

function makeProject(kind) {
  const { dir } = fixture.createMainFixture();
  dirs.push(dir);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "jgates-docs-home-"));
  homes.push(home);
  if (kind !== "none") {
    const init = jgates(["init", "--cwd", dir, "--no-interactive"], { home });
    assert.equal(init.code, 0, init.err + init.out);
  }
  if (kind === "tools") {
    fs.writeFileSync(path.join(dir, ".jgates", "tools.yml"), "schemaVersion: 1\ntools:\n  ruff-api:\n    adapter: ruff\n    component: api\n    runner: container\n    config: api/pyproject.toml\n");
    fs.writeFileSync(path.join(dir, "jgates.yml"), fs.readFileSync(path.join(dir, "jgates.yml"), "utf8").replace("  - .jgates/profiles.yml\n", "  - .jgates/profiles.yml\n  - .jgates/tools.yml\n"));
  }
  return { dir, home };
}

const pageName = (file) => file.replace(/\.(pt-BR|en)\.md$/, "");
const localeOf = (file) => (file.endsWith(".en.md") ? "en" : "pt-BR");

const UI = path.join(ROOT, "jgates", "ui", "src");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

function navigationLabels(locale) {
  const file = path.join(UI, "app", "areas.ts");
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const nav = source.statements.filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find((declaration) => declaration.name.getText(source) === "NAV")?.initializer;
  assert.ok(nav && ts.isArrayLiteralExpression(nav), "areas.ts must declare NAV as an array");
  const catalog = readJson(path.join(UI, "i18n", `ui.${locale}.json`));
  const property = (node, name) => node.properties.find((entry) => ts.isPropertyAssignment(entry) && entry.name.getText(source) === name)?.initializer;
  const labels = new Set();
  for (const group of nav.elements) {
    const label = property(group, "label");
    if (!label) continue;
    const items = property(group, "items");
    for (const item of items.elements) labels.add(`${catalog[label.text]} > ${catalog[property(item, "label").text]}`);
  }
  return labels;
}

function checkNavigation(source, markdown, labels) {
  for (const [, route] of markdown.matchAll(/\*\*([^*\n]+ > [^*\n]+)\*\*/g)) {
    assert.ok(labels.has(route), `${source}: the ${route} navigation path is absent from the UI`);
  }
}

test("every required page exists in both languages", () => {
  for (const name of REQUIRED_PAGES) for (const locale of LOCALES) assert.ok(pages.includes(`${name}.${locale}.md`), `docs/jgates/${name}.${locale}.md is missing`);
});

test("the two languages of a page carry the same commands and the same structure", () => {
  const names = new Set(pages.map(pageName));
  for (const name of names) {
    const pt = fs.readFileSync(path.join(DOCS, `${name}.pt-BR.md`), "utf8");
    const en = fs.readFileSync(path.join(DOCS, `${name}.en.md`), "utf8");
    assert.deepEqual(
      extractCommands(en).map((c) => c.line),
      extractCommands(pt).map((c) => c.line),
      `${name}: the commands differ between pt-BR and en`,
    );
    const headings = (text) => (text.match(/^#{1,3} /gm) ?? []).length;
    assert.equal(headings(en), headings(pt), `${name}: the number of headings differs between pt-BR and en`);
    const blocks = (text) => (text.match(/^```/gm) ?? []).length;
    assert.equal(blocks(en), blocks(pt), `${name}: the number of code blocks differs between pt-BR and en`);
  }
});

for (const file of pages) {
  const text = fs.readFileSync(path.join(DOCS, file), "utf8");
  const commands = extractCommands(text);

  test(`${file}: documented CLI examples parse`, () => {
    checkMarkdownCommands(file, text);
  });

  test(`${file}: the commands without placeholders run against the main fixture`, () => {
    const executable = commands.filter((c) => !isTemplate(c.words) && !NOT_EXECUTED.some((skip) => skip(c.words)));
    if (executable.length === 0) return;
    const { dir, home } = makeProject(PAGE_SETUP[pageName(file)] ?? "init");
    for (const { line, words } of executable) {
      // Commands that work on the data folder (gc) have no --cwd; the others run against the fixture.
      const args = words.includes("--cwd") || !optionsFor(words[0]).some((option) => option.name === "cwd") ? words : [...words, "--cwd", dir];
      const bodyFile = words[0] === "api" && words.includes("--body-file") ? words[words.indexOf("--body-file") + 1] : null;
      if (bodyFile) {
        const recipe = BODY_FILES[bodyFile];
        assert.ok(recipe, `${file}: "${line}" reads ${bodyFile}; add how the page says to write it to BODY_FILES`);
        const get = (route) => {
          const answer = jgates(["api", "GET", route, "--cwd", dir, "--json"], { cwd: dir, home });
          assert.equal(answer.code, 0, `${file}: GET ${route}, needed to write ${bodyFile}, exited ${answer.code}\n${answer.err}`);
          return JSON.parse(answer.out);
        };
        fs.writeFileSync(path.join(dir, bodyFile), JSON.stringify(recipe(get)));
      }
      const r = jgates(args, { cwd: dir, home });
      assert.equal(r.code, 0, `${file}: "${line}" exited ${r.code}\n${r.err}\n${r.out.slice(0, 600)}`);
    }
  });

  test(`${file}: no removed or invented feature is documented`, () => {
    // The per-tool image variables of the host-runner era are gone (the tools image comes from release/tools-image.json, or
    // JGATES_TOOLS_IMAGE in development); JGATES_TOOLS_IMAGE_DIGEST is real and is also checked against the sources below.
    assert.ok(!/JGATES_(SEMGREP|GITLEAKS|TRIVY|OSV|CHECKOV|SIDECAR|ZAP|MEGALINTER|QUALITY|SCANNER)[A-Z_]*_IMAGE/.test(text), `${file}: the per-tool JGATES_*_IMAGE variables no longer exist`);
    const fenced = (text.match(/^```[a-z]*\n[\s\S]*?^```/gm) ?? []).join("\n");
    assert.ok(!/npm (publish|i(nstall)? -g jgates)\b/.test(fenced), `${file}: the package is not published`);
    for (const name of new Set(text.match(/\bJGATES_[A-Z_]+\b/g) ?? [])) {
      assert.ok(isReadInSources(name), `${file}: ${name} is not read anywhere in jgates/src`);
    }
    for (const route of new Set(text.match(/#\/[a-z][a-z/-]*/g) ?? [])) {
      const screens = path.join(ROOT, "jgates", "ui", "src", "screens");
      const known = fs.readdirSync(screens).some((d) => {
        const index = path.join(screens, d, "index.tsx");
        // A route written with a parameter (`#/semantic/results/<run>`) ends in "/" here and names a screen whose path
        // goes on with that parameter (`/semantic/results/:id`).
        const wanted = route.endsWith("/") ? `path: "${route.slice(1)}:` : `path: "${route.slice(1)}"`;
        return fs.existsSync(index) && fs.readFileSync(index, "utf8").includes(wanted);
      });
      assert.ok(known, `${file}: the interface has no screen at ${route}`);
    }
  });
}

// ---- Nothing is installed on the host ----
//
// JGates runs every check in the tools image, so no page tells you to install a scanner, a linter, a test runner or a
// language toolchain on your machine. Installing JGates itself (npm), the container engine and the Dockerfile lines of the
// user's own image are the only installs a page may show.

const HOST_INSTALL = [
  /\b(pip3?|pipx|uv tool|uv pip|poetry|conda) (install|add)\b/,
  /\bnpm (install|i|add) (-g|--global)\s+(?!\.\/jgates-)\S*(eslint|prettier|vitest|jest|ruff|semgrep|stryker|typescript|tsc|playwright)/,
  /\b(cargo|go|dotnet tool) install\b/,
  /\b(apt|apt-get|dnf|yum|brew|winget|choco|scoop)\s+install\b(?!.*(docker|moby|podman|rancher))/i,
  /\brustup (toolchain )?(install|add)\b/,
  /\bnvm install\b|\bpyenv install\b/,
];

function fencedShell(markdown) {
  const fence = /^(`{3,}|~{3,})(?:bash|sh|shell|powershell|cmd)[ \t]*\r?\n([\s\S]*?)^\1[ \t]*\r?$/gm;
  const lines = [];
  let match;
  while ((match = fence.exec(markdown))) lines.push(...match[2].split("\n"));
  return lines;
}

test("no page tells you to install a scanner, a linter or a test runner on the host", () => {
  const sources = [
    ...pages.map((f) => ({ name: `docs/jgates/${f}`, text: fs.readFileSync(path.join(DOCS, f), "utf8") })),
    // The README is checked without its Development section: that one builds this repository (its Python test environment).
    { name: "README.md", text: fs.readFileSync(path.join(ROOT, "README.md"), "utf8").replace(/^### (Development|Desenvolvimento)[\s\S]*?(?=^### |^---|(?![\s\S]))/gm, "") },
  ];
  for (const { name, text } of sources) {
    for (const line of fencedShell(text)) for (const pattern of HOST_INSTALL) assert.doesNotMatch(line, pattern, `${name}: a command block tells you to install a tool on the host: ${line}`);
    assert.doesNotMatch(text, /<JGATES_HOME>\/tools\/python/, `${name}: the old local Python toolchain no longer exists`);
    assert.doesNotMatch(text, /\(s\)/, `${name}: write natural plurals, never "(s)"`);
  }
});

// ---- README.md: two halves (English first, then Português) with the same content, and real commands ----

const README = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
const [readmeIntro, readmeRest] = [README.slice(0, README.indexOf("\n## English")), README.slice(README.indexOf("\n## English"))];
const readmeEn = readmeRest.slice(0, readmeRest.indexOf("\n## Português"));
const readmePt = readmeRest.slice(readmeRest.indexOf("\n## Português"));

test("README.md starts with the title and the English introduction, then the English part, then the Portuguese part", () => {
  const english = README.indexOf("\n## English");
  const portuguese = README.indexOf("\n## Português");
  assert.ok(english > 0 && portuguese > english, "the English part comes before the Portuguese part");
  const intro = readmeIntro.split("\n").filter((line) => line.trim() !== "" && line.trim() !== "---");
  assert.equal(intro[0], "# JGates", "README.md starts with the title");
  // The introduction: the tagline, what JGates is for and its two gates, the way to each part, and the demonstration.
  assert.match(intro[1], /^\*\*[^*]+\*\*$/, "the tagline comes right after the title");
  assert.match(readmeIntro, /\*\*Quality\*\*[\s\S]*\*\*Semantic\*\*/, "the introduction names the two gates");
  assert.match(readmeIntro, /\[Português\]\(#português\)/, "the introduction links to the Portuguese part");
  for (const m of readmeIntro.matchAll(/\]\(#([^)]+)\)/g)) {
    const anchors = [...README.matchAll(/^#{2,4} (.+)$/gm)].map((h) => h[1].trim().toLowerCase().replace(/[^\p{L}\p{N} -]/gu, "").replace(/ /g, "-"));
    assert.ok(anchors.includes(m[1]), `the introduction links to #${m[1]}, which no heading has`);
  }
  // It is the English one: outside the link to the Portuguese part, no Portuguese word.
  assert.doesNotMatch(readmeIntro.replace(/\[Português\]\(#português\)/, ""), /[ãõçáéíóúâêô]/i, "the introduction is in English");
  assert.match(readmePt, /^\n## Português\n\nO JGates valida um repositório/, "the Portuguese part opens with its own paragraph");
});

test("README.md has a Portuguese and an English part with the same structure and the same commands", () => {
  assert.ok(readmeIntro.length > 0 && readmePt.length > 0 && readmeEn.length > 0, "README.md needs an intro, an English part and a Português part");
  const headings = (text) => (text.match(/^#{3,4} /gm) ?? []).length;
  assert.equal(headings(readmeEn), headings(readmePt), "the number of sections differs between the Portuguese and the English part");
  const blocks = (text) => (text.match(/^```/gm) ?? []).length;
  assert.equal(blocks(readmeEn), blocks(readmePt), "the number of code blocks differs between the two parts");
  const bullets = (text) => (text.match(/^[-*] /gm) ?? []).length;
  assert.equal(bullets(readmeEn), bullets(readmePt), "the number of list items differs between the two parts");
  const lines = (text) => extractCommands(text).map((c) => c.line);
  assert.deepEqual(lines(readmeEn), lines(readmePt), "the commands differ between the two parts");
  const links = (text) => [...text.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)].map((m) => m[1].replace(/\.(pt-BR|en)\.md$/, ".md"));
  assert.deepEqual(links(readmeEn), links(readmePt), "the links differ between the two parts");
});

test("README.md: CLI examples parse and links and cited files exist", () => {
  assert.ok(extractCommands(README).length >= 6, "the README should show the jgates commands");
  checkMarkdownCommands("README.md", README);
  for (const m of README.matchAll(/\]\(([^)#:]+)(?:#[^)]*)?\)/g)) assert.ok(fs.existsSync(path.join(ROOT, m[1])), `README.md links to ${m[1]}, which does not exist`);
  for (const m of README.matchAll(/`((?:docs|examples|jgates|quality-gate|semantic-gate|use-[a-z-]+)\/[A-Za-z0-9_./-]+)`/g)) assert.ok(fs.existsSync(path.join(ROOT, m[1])), `README.md cites ${m[1]}, which does not exist`);
});

test("the skills, CI examples and both Help catalogs use supported CLI commands", () => {
  for (const file of ["jgates/skill/SKILL.md", "use-jgates-quality/SKILL.md", "use-jgates-semantic/SKILL.md"]) {
    checkMarkdownCommands(file, fs.readFileSync(path.join(ROOT, file), "utf8"));
  }
  const ci = path.join(ROOT, "examples", "ci");
  for (const file of fs.readdirSync(ci).filter((name) => /\.ya?ml$/.test(name))) {
    checkMarkdownCommands(file, fs.readFileSync(path.join(ci, file), "utf8"));
  }
  for (const locale of LOCALES) {
    const catalog = readJson(path.join(UI, "screens", "help", `messages.${locale}.json`));
    for (const [key, line] of Object.entries(catalog)) {
      if (key.startsWith("help_cmd_")) checkCommand(`${locale} Help ${key}`, line);
    }
  }
});

test("documented navigation paths match the sidebar labels in both languages", () => {
  for (const locale of LOCALES) {
    const labels = navigationLabels(locale);
    checkNavigation(`README.md (${locale})`, locale === "en" ? readmeEn : readmePt, labels);
    for (const file of pages.filter((name) => localeOf(name) === locale)) {
      checkNavigation(file, fs.readFileSync(path.join(DOCS, file), "utf8"), labels);
    }
  }
});

test("the documentation carries no company, pilot, hosting or old-name material", () => {
  const files = [
    "README.md",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "quality-gate/README.md",
    "semantic-gate/README.md",
    "jgates/skill/SKILL.md",
    "use-jgates-quality/SKILL.md",
    "use-jgates-semantic/SKILL.md",
    "quality-gate/skill/quality-gate.md",
    ...fs.readdirSync(DOCS).map((f) => `docs/jgates/${f}`),
  ];
  // The retired quality command name and the old project name are spelled in pieces so a repository-wide search for them stays empty.
  const retiredQuality = "quality[-_ ]?" + "check";
  const oldProject = "cyber" + "vinci";
  const banned = new RegExp(
    `${oldProject}|(?<!in)corporat|empresa|company|piloto|pilot\\b|\\bvps\\b|máquina do dono|revisão do dono|code-approval|quality-ci|${retiredQuality}|use-quality-gate|use-semantic-gate|ghcr\\.io\\/rodrigojager`,
    "i"
  );
  for (const file of files) {
    fs.readFileSync(path.join(ROOT, file), "utf8")
      .split("\n")
      .forEach((line, i) => assert.doesNotMatch(line, banned, `${file}:${i + 1} carries material that does not belong in the public documentation: ${line}`));
  }
  assert.ok(!fs.existsSync(path.join(ROOT, "docs", "tutorial-gitlab-quality-gate.en.md")), "the GitLab tutorials were replaced by docs/jgates/ci.*");
  assert.match(fs.readFileSync(path.join(ROOT, "LICENSE"), "utf8"), /Copyright \(c\) 2026 JGates contributors/);
});
