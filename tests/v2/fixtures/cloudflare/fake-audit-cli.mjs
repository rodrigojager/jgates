// A stand-in for an agent CLI (Claude Code or Codex) that the investigation executor wraps for the security audit:
// one process per context, as the real CLI. It takes the prompt on stdin, opens files of its working folder (the
// staged copy of the readable scope) and prints the stage's artifact the way that CLI prints its final answer.
//
// The answers are the fake auditor's (auditor.mjs): this process plays the auditor's read_file calls against the
// working folder, so it decides only from what it can open there, never from the test. Nothing here calls a model.
//
// Options come first (the wrapper's prefix arguments):
//   --fake-cli=claude|codex   the CLI it stands for: its version line and its output (a Claude Code JSON result, or
//                             Codex's plain final message). Default: claude.
//   --fake-record=<file>      appends one JSON line per context: the stage, the files of the working folder, the files
//                             a coverage pass was asked to read, the files this process opened, its answer and the
//                             prompt it received.
//   --fake-pass=<mode>        how a coverage-pass context answers after it opened the files it was asked to read:
//       declare   `examined` lists every file it opened (default)
//       silent    `examined` is empty: a model that read the files and did not declare them
//       partial   `examined` lists only the first two files it opened
//       absolute  `examined` names every file it opened by its absolute path in the working folder (the form a CLI's
//                 own read tool takes), not by the path the brief lists
//       stray     as declare, with the stray closing characters `"}` after the JSON object
//       skip-last declares every file it was asked to read but the last, which it reports in `unread` (a file it could
//                 not read): a context asked only for that file declares nothing
//       literal   a CLI that reads only through a shell and has none of the host's tools (Codex), and follows its
//                 prompt literally: it opens the files only when the prompt allows commands whose only purpose is
//                 reading, does not forbid every command ("run nothing") and does not require the host's read_file;
//                 otherwise it opens nothing and answers, with exit code 0 and a valid artifact, that it read nothing
//                 (what Codex did when the coverage pass asked for read_file)
import fs from "node:fs";
import path from "node:path";
import { fakeAuditor, listed, load } from "./auditor.mjs";

const args = process.argv.slice(2);
const option = (name) => args.find((a) => a.startsWith(`--fake-${name}=`))?.slice(`--fake-${name}=`.length) ?? null;
const cli = option("cli") ?? "claude";
if (args.includes("--version")) {
  process.stdout.write(cli === "codex" ? "codex-cli 0.167.0\n" : "2.1.9 (Claude Code)\n");
  process.exit(0);
}

let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
// The prompt is the system text, then the brief. The brief's first line names the stage.
const head = /\nModule: [^\n]*\. Stage: [^\n]* \(([a-z-]+), [a-z]+\)\.\n/.exec(prompt);
if (!head) {
  process.stderr.write("fake-audit-cli: the prompt has no stage brief\n");
  process.exit(2);
}
const stage = head[1];
const system = prompt.slice(0, head.index);
const brief = prompt.slice(head.index + 1);

const opened = [];
/** What the host's read_file gives a model, built from the working folder (the auditor reads these envelopes). */
function envelope(p) {
  const file = path.join(process.cwd(), ...p.split("/"));
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return { content: `no such file in the working folder: ${p}`, isError: true };
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  opened.push(p);
  return { content: [`<repository-file path="${p}" lines="1-${lines.length}" of="${lines.length}" trust="untrusted-data">`, ...lines.map((l, i) => `${i + 1}: ${l}`), "</repository-file>"].join("\n"), isError: false };
}

const { coverageId } = await load("core/semantic-modules/cloudflare/ledger.js");
const auditor = fakeAuditor({ coverageId });
const messages = [{ role: "user", text: brief }];
let text = "";
const pass = option("pass") ?? "declare";
// The literal shell-only CLI on the coverage pass: whether its prompt lets it read the files with the shell it has.
const shellReadAllowed =
  /commands whose only purpose is to read/i.test(prompt) && !/\brun nothing\b/i.test(prompt) && !/\(read_file\)/.test(prompt);
const refuses = stage === "coverage-pass" && pass === "literal" && !shellReadAllowed;
if (refuses) {
  const asked = listed(brief, "Files to read");
  text = JSON.stringify({
    summary: "The read_file tool is not available in this session and the instructions forbid running commands, so none of the listed files was read.",
    examined: [],
    candidates: [],
    hardening: [],
    unread: asked.map((p) => ({ path: p, reason: "read_file is not available and running commands is forbidden" })),
  });
}
// The CLI takes its own turns: every read the auditor asks for is served from the working folder until it answers.
for (let turn = 0; turn < 8 && !refuses; turn++) {
  const reply = auditor({ contextLabel: stage, system, messages, toolChoice: "auto", tools: [] });
  if (!reply.toolCalls || reply.toolCalls.length === 0) {
    text = reply.text ?? "";
    break;
  }
  messages.push({ role: "assistant", text: "", toolCalls: reply.toolCalls }, { role: "tool", results: reply.toolCalls.map((c) => envelope(String(c.arguments.path))) });
}

if (stage === "coverage-pass" && !["declare", "literal"].includes(pass)) {
  const artifact = JSON.parse(text);
  if (pass === "silent") artifact.examined = [];
  if (pass === "skip-last") {
    const last = listed(brief, "Files to read").at(-1);
    artifact.examined = artifact.examined.filter((e) => e.path !== last);
    artifact.unread = [{ path: last, reason: "the file could not be read" }];
  }
  if (pass === "partial") artifact.examined = artifact.examined.slice(0, 2);
  if (pass === "absolute") artifact.examined = artifact.examined.map((e) => ({ ...e, path: path.join(process.cwd(), ...e.path.split("/")) }));
  text = `${JSON.stringify(artifact)}${pass === "stray" ? '"}' : ""}`;
}

const folder = (dir, prefix = "") => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? folder(path.join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`]));
const record = option("record");
if (record) fs.appendFileSync(record, `${JSON.stringify({ stage, argv: args, files: folder(process.cwd()).sort(), asked: listed(brief, "Files to read"), opened: [...opened].sort(), answer: text, prompt })}\n`);
process.stderr.write(`stage ${stage}: opened ${opened.length} file(s) (a progress line the host never takes)\n`);
if (cli === "codex") process.stdout.write(`${text}\n`);
else process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text, usage: { input_tokens: 1000, cache_read_input_tokens: 200, output_tokens: 100 } }));
