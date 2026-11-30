// dotnet-test adapter: `dotnet test` of the one solution or project of a .NET component, in the step container of the
// tools image, with the TRX logger and the results in the run folder. The unit run filters `Category!=<category>` and
// collects coverlet's "XPlat Code Coverage" when coverage is selected (the test project must reference
// coverlet.collector); the integration run filters `Category=<category>`. See ../test-common for the shared plan and run.
import fs from "node:fs";
import path from "node:path";
import { translator } from "../../i18n/index.js";
import { attributes, tags, textBetween } from "../../core/evidence/xml.js";
import { listFiles } from "../../core/selection/tests.js";
import { dotnetTarget } from "../dotnet-analyzers/index.js";
import { makeTestAdapter, readText, workspaceRelative, type TestRunnerSpec } from "../test-common/index.js";
import { dotnetTestManifest } from "./manifest.js";
import { parseCobertura, parseTrx } from "./normalize.js";
import { methodOf, scanDotnetProperties } from "./properties.js";

export { dotnetTestManifest } from "./manifest.js";
export { parseCobertura, parseTrx } from "./normalize.js";
export { fsCheckProperties, scanDotnetProperties } from "./properties.js";

/** Whether a project or props file of the folder references coverlet.collector. */
export function referencesCoverlet(scanDir: string): boolean {
  for (const f of listFiles(scanDir, (_rel, name) => /\.(?:csproj|fsproj|vbproj|props)$/.test(name))) {
    if (/Include\s*=\s*"coverlet\.collector"/i.test(readText(path.join(scanDir, ...f.split("/"))) ?? "")) return true;
  }
  return false;
}

const PROJECT_FILE = /\.(?:csproj|fsproj|vbproj)$/i;
const TEST_PACKAGE = /^(?:Microsoft\.NET\.Test\.Sdk|xunit|xunit\.v3|NUnit|MSTest\.TestFramework|TUnit|Expecto|FsCheck(?:\.[\w.]+)?)$/i;
const TEST_PROPERTY = /^(?:IsTestProject|IsTestingPlatformApplication)$/i;

function mayDeclareTests(file: string): boolean {
  const text = readText(file);
  if (text === null) return true;
  try {
    const elements = [...tags(text)];
    if (elements[0]?.name !== "Project" || elements[0].closing) return true;
    for (const [index, tag] of elements.entries()) {
      if (tag.closing) continue;
      // Imports, custom SDKs and expressions can supply evidence only after MSBuild evaluates them.
      if (tag.name === "Import") return true;
      if (tag.name === "Project" || tag.name === "Sdk") {
        const attrs = attributes(tag.attrs);
        const sdk = tag.name === "Project" ? attrs.Sdk : attrs.Name;
        if (sdk && !/^Microsoft\.NET\.Sdk(?:\.[\w.]+)?$/i.test(sdk)) return true;
      }
      if (tag.name === "PackageReference") {
        const attrs = attributes(tag.attrs);
        const name = attrs.Include ?? attrs.Update ?? "";
        if (name.split(";").some((id) => TEST_PACKAGE.test(id.trim())) || /[$@%]\(/.test(name)) return true;
      }
      if (TEST_PROPERTY.test(tag.name) && !tag.selfClosing) {
        const end = elements[index + 1];
        if (!end?.closing || end.name !== tag.name) return true;
        const value = textBetween(text, tag.end, end.start).trim();
        if (/^true$/i.test(value) || /[$@%]\(/.test(value)) return true;
      }
    }
  } catch {
    // Unreadable declarations cannot establish that a suite is absent.
    return true;
  }
  return false;
}

/** Component-relative test projects, including projects whose declarations are inconclusive. */
export function testProjectsOf(scanDir: string, workspaceDir = scanDir): string[] {
  const workspace = path.resolve(workspaceDir);
  const buildFiles = new Map<string, boolean>();
  return listFiles(scanDir, (_rel, name) => PROJECT_FILE.test(name)).filter((file) => {
    if (mayDeclareTests(path.join(scanDir, file))) return true;
    const projectDir = path.dirname(path.resolve(scanDir, file));
    const relative = path.relative(workspace, projectDir);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return true;
    // A nested component can inherit test markers from Directory.Build files at the workspace root.
    for (let dir = projectDir; ; dir = path.dirname(dir)) {
      let mayInheritTests = buildFiles.get(dir);
      if (mayInheritTests === undefined) {
        mayInheritTests = ["Directory.Build.props", "Directory.Build.targets"].some((name) => {
          const buildFile = path.join(dir, name);
          return fs.existsSync(buildFile) && mayDeclareTests(buildFile);
        });
        buildFiles.set(dir, mayInheritTests);
      }
      if (mayInheritTests) return true;
      if (path.relative(workspace, dir) === "") return false;
    }
  });
}

/** A solution member outside the bounded project scan makes a no-suite conclusion unsafe. */
function targetProjectsKnown(scanDir: string): boolean {
  const target = dotnetTarget(scanDir);
  if ("skip" in target) return false;
  const projects = new Set(listFiles(scanDir, (_rel, name) => PROJECT_FILE.test(name)));
  if (PROJECT_FILE.test(target.file)) return projects.has(target.file);
  const text = readText(path.join(scanDir, target.file));
  if (text === null) return false;
  try {
    const members = /\.slnx$/i.test(target.file)
      ? [...tags(text)].filter((tag) => !tag.closing && tag.name === "Project").map((tag) => attributes(tag.attrs).Path ?? "")
      : [...text.matchAll(/^\s*Project\("[^"]+"\)\s*=\s*"[^"]*",\s*"([^"]+)"/gim)]
          .map((match) => match[1] ?? "").filter((file) => /[.][^./\\]*proj$/i.test(file));
    return members.length > 0 && members.every((member) => projects.has(path.posix.normalize(member.replace(/\\/g, "/"))));
  } catch {
    return false;
  }
}

function filesUnder(dir: string, accept: (name: string) => boolean): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number): void => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && accept(e.name)) out.push(p);
    }
  };
  walk(dir, 0);
  return out;
}

export const dotnetTestSpec: TestRunnerSpec = {
  manifest: dotnetTestManifest,
  tool: "dotnet test",
  stack: "dotnet",
  imageTool: "dotnet",
  overrideEnv: "JGATES_DOTNET",
  framework: "FsCheck",
  testSuite(scanDir, workspaceDir) {
    const present = testProjectsOf(scanDir, workspaceDir).length > 0 || !targetProjectsKnown(scanDir);
    return { present, reason: present ? "" : translator("test-stacks")("test_dotnet_no_suite") };
  },
  prepare({ scanDir, root, mode, selection, detection, coverage, out }) {
    const t = translator("test-stacks");
    const target = dotnetTarget(scanDir);
    if ("skip" in target) return target;
    const category = selection.value as string;
    const coverlet = coverage && referencesCoverlet(scanDir);
    const at = (name: string): string => (root ? `${root}/${name}` : name);
    return {
      args: [
        "test",
        target.file,
        "--nologo",
        "--logger",
        "trx;LogFileName=results.trx",
        "--results-directory",
        `${out}/results`,
        // The unit run leaves the category out only when the component has tests in it.
        ...(mode === "integration" ? ["--filter", `Category=${category}`] : detection.present ? ["--filter", `Category!=${category}`] : []),
        ...(coverlet ? ["--collect", "XPlat Code Coverage"] : []),
        "-p:UseSharedCompilation=false",
        "-nodeReuse:false",
      ],
      env: { DOTNET_NOLOGO: "1", DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_CLI_UI_LANGUAGE: "en", DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1", MSBUILDDISABLENODEREUSE: "1", VSLANG: "1033", NO_COLOR: "1" },
      // dotnet test builds the projects: bin/ and obj/ next to them (redirected into the dependency volume in a step).
      workspaceWrites: [at("bin"), at("obj")],
      configFiles: ["Directory.Build.props", "Directory.Packages.props", ".runsettings"].filter((f) => fs.existsSync(path.join(scanDir, f))),
      coverage: { collected: coverlet, problem: coverage && !coverlet ? t("test_cov_no_coverlet") : null },
      contract: { target: target.file },
    };
  },
  read({ outDir, workspaceView, cwdView }) {
    const results = path.join(outDir, "results");
    const trx = filesUnder(results, (n) => n.endsWith(".trx")).map((f) => readText(f) ?? "");
    const tests = parseTrx(trx, (printed) => workspaceRelative(printed, workspaceView, cwdView));
    // Merge the collector reports in GUID folders, excluding the copies that the TRX logger writes under In/.
    const cobertura = filesUnder(results, (n) => n === "coverage.cobertura.xml")
      .filter((f) => path.dirname(path.dirname(f)) === results)
      .map((f) => readText(f) ?? "");
    return { tests, coverage: parseCobertura(cobertura) };
  },
  properties(_cases, { cwd }) {
    const scan = scanDotnetProperties(cwd);
    return { uses: scan.uses, isProperty: (c) => scan.names.has(methodOf(c.name)) };
  },
};

export const dotnetTestAdapter = makeTestAdapter(dotnetTestSpec);
