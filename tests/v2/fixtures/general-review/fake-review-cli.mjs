// A stand-in for an agent CLI (as Claude Code: its version line and its JSON result) that plays one general review:
// one process per context, as the real CLI. It takes the prompt on stdin, opens files of its working folder (the staged
// copy of the readable scope) and prints the stage's artifact. Nothing here calls a model.
//
// Options come first (the wrapper's prefix arguments):
//   --fake-reads=<mode>  what the agent could read and what it says about it:
//       all             it opens every file of the folder; the plan lists them in files_read and hunting examines the
//                       six dimensions over them (default)
//       none            its tools refused every read (what a CLI without a working sandbox does): it opens nothing. The
//                       plan still names the files each dimension needs, taken from the subject names, with an empty
//                       files_read, and hunting reports the six dimensions pending
//       one-pending     as all, but hunting leaves one dimension (performance-reliability) pending
//       not-applicable  as all, but the plan marks one dimension (tests) not applicable with a reason and hunting leaves
//                       it pending for that reason
//       overclaim       it opens nothing and still lists in files_read a file that is not in the folder
//       forgets-one     as all, but the plan and hunting never name the last subject (it seemed irrelevant): the
//                       coverage pass is given it, reads it and says what it holds
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const option = (name) => args.find((a) => a.startsWith(`--fake-${name}=`))?.slice(`--fake-${name}=`.length) ?? null;
if (args.includes("--version")) {
  process.stdout.write("2.1.169 (Claude Code)\n");
  process.exit(0);
}

const DIMENSIONS = ["functional-correctness", "tests", "maintainability", "architecture", "performance-reliability", "security"];
const prompt = fs.readFileSync(0, "utf8");
const head = /\nModule: [^\n]*\. Stage: [^\n]* \(([a-z-]+), [a-z]+\)\.\n/.exec(prompt);
if (!head) {
  process.stderr.write("fake-review-cli: the prompt has no stage brief\n");
  process.exit(2);
}
const stage = head[1];
const reads = option("reads") ?? "all";

/** The paths listed under a heading of the brief ("  - path" lines). */
function listed(heading) {
  const at = prompt.indexOf(heading);
  if (at < 0) return [];
  const out = [];
  for (const line of prompt.slice(at).split("\n").slice(1)) {
    const m = /^ {2}- (.+)$/.exec(line);
    if (!m) break;
    out.push(m[1]);
  }
  return out;
}
const subjects = listed("Subjects to examine");
const canRead = !["none", "overclaim"].includes(reads);
const opened = [];
if (canRead) {
  for (const p of subjects) {
    const file = path.join(process.cwd(), ...p.split("/"));
    if (!fs.existsSync(file)) continue;
    fs.readFileSync(file, "utf8");
    opened.push(p);
  }
}

const declared = reads === "forgets-one" ? opened.slice(0, -1) : opened;
const REFUSED ="Could not list or read the staged files; the file-listing command was rejected.";
let artifact;
if (stage === "evidence-planning") {
  artifact = {
    summary: canRead ? "A pricing helper and its test." : `The subjects appear to form a small pricing module. ${REFUSED}`,
    files_read: reads === "overclaim" ? ["src/never-staged.js"] : declared,
    dimensions: DIMENSIONS.map((id) => ({
      id,
      files: subjects,
      hypotheses: [`${id}: a hypothesis to test`],
      ...(reads === "not-applicable" && id === "tests" ? { not_applicable: "the scope holds no behavior a test could cover" } : {}),
    })),
  };
} else if (stage === "hunting") {
  const pending = (id) => !canRead || (reads === "one-pending" && id === "performance-reliability") || (reads === "not-applicable" && id === "tests");
  artifact = {
    summary: canRead ? "Nothing to report." : `Unable to examine the staged repository. ${REFUSED}`,
    dimensions: DIMENSIONS.map((id) =>
      pending(id)
        ? { id, state: "pending", reviewed_paths: [], checks: [], reason: !canRead ? REFUSED : reads === "not-applicable" ? "not applicable, as planned" : "ran out of time before the loops were examined" }
        : { id, state: "examined", reviewed_paths: declared, checks: [`checked ${id}`] },
    ),
    candidates: [],
    gaps: canRead ? [] : [{ reason: "The available shell tool rejected the read-only file-listing attempts, so no subject file could be examined." }],
  };
} else if (stage === "coverage-pass") {
  // The coverage pass lists the files no artifact declared; this agent reads them as it reads the subjects.
  const toRead = listed("Files to read");
  const read = canRead ? toRead.filter((p) => fs.existsSync(path.join(process.cwd(), ...p.split("/")))) : [];
  for (const p of read) fs.readFileSync(path.join(process.cwd(), ...p.split("/")), "utf8");
  artifact = {
    summary: canRead ? "Read the remaining files." : REFUSED,
    examined: read.map((p) => ({ path: p, note: "nothing for this review" })),
    candidates: [],
    unread: toRead.filter((p) => !read.includes(p)).map((p) => ({ path: p, reason: REFUSED })),
  };
} else {
  process.stderr.write(`fake-review-cli: no answer for the stage ${stage}\n`);
  process.exit(2);
}
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(artifact), usage: { input_tokens: 1000, cache_read_input_tokens: 0, output_tokens: 100 } }));
