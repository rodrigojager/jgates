#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("ruff 0.17.2");
} else {
  if (args[0] !== "check") throw new Error("Expected a Ruff check");
  const configIndex = args.indexOf("--config");
  if (configIndex === -1) throw new Error("Expected the target lint configuration");
  fs.readFileSync(args[configIndex + 1], "utf8");

  const readPython = (file) => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const a = readPython("a.py");
  const old = readPython("old.py");
  const b = readPython("b.py");
  const source = a.includes("base_source") ? "base" : a ? "target" : "empty-tree";
  fs.appendFileSync(path.join(__dirname, "invocations.log"), source + "\n");

  if (source === "base" && a.includes("base_unavailable")) {
    console.error("fake lint cannot interpret the base source");
    process.exitCode = 2;
  } else {
    const finding = (code, file, message) => ({
      code,
      filename: path.resolve(file),
      message,
      location: { row: 1, column: 1 },
    });
    const findings = [];
    if (old.includes("old_error")) findings.push(finding("E1", "old.py", "Existing error"));
    if (b.includes("calls_a") && a.includes("breaks_caller")) findings.push(finding("E2", "b.py", "New caller error"));
    if (a.includes("local_error")) findings.push(finding("E3", "a.py", "New local error"));
    console.log(JSON.stringify(findings));
    process.exitCode = Number(findings.length > 0);
  }
}
