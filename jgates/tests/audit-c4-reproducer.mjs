import fs from "node:fs";
import path from "node:path";

const [trace, ...args] = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("2.1.169 (Claude Code)\n");
  process.exit(0);
}

function stagedFiles(dir, relative = "") {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const name = path.posix.join(relative, entry.name);
    return entry.isDirectory() ? stagedFiles(path.join(dir, entry.name), name) : [name];
  });
}

const prompt = fs.readFileSync(0, "utf8");
const files = stagedFiles(process.cwd()).sort();
fs.writeFileSync(trace, JSON.stringify({ prompt, files }));
fs.readFileSync("reservations/index.js", "utf8");
fs.readFileSync("stock/index.js", "utf8");

process.stdout.write(JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  result: JSON.stringify({
    summary: "Inspected both inventory modules.",
    defect: "A reservation can return a negative balance.",
    test: null,
    not_reproducible: "scripted refusal after inspecting both staged inventory files",
  }),
  usage: { input_tokens: 120, output_tokens: 90 },
}));
