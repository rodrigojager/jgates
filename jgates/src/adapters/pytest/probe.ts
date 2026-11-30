// Asks the Python of the run whether pytest answers and whether the coverage plugin is active, without installing or
// writing anything. The plugin check runs `pytest --help` in the component with the project's own configuration but
// without conftest.py, so planning never executes project code.
// Container-first: the answer comes from the tools image's image.json (pytest, pytest-cov) without starting anything;
// the project's own environment is prepared in its dependency volume by the run. Inside the image only, JGATES_PYTHON
// names the project's Python, which is asked as before.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { resolveProjectPython } from "../../core/bridge/index.js";
import { imageProbeUnlessOverridden, inImageOverride, probeImageTool } from "../../core/tools-image/catalogue.js";
import { findOnPath } from "../../core/runner/path-lookup.js";
import { probeEnv } from "../../core/runner/probe-env.js";

export interface PytestProbe {
  /** Absolute path of the Python interpreter, or null when none was found. */
  python: string | null;
  version: string | null;
  /** Why pytest is not usable. */
  problem: "python_missing" | "no_pytest" | null;
  detail: string;
  /** pytest-cov answers `--cov` with the configuration of the component. */
  coverage: boolean;
  /**
   * The tools image's pytest: the `pytest` command of the step container (the project's own pytest from its dependency
   * environment comes first on the step's PATH when the project declares it). Absent or false: `python -m pytest`.
   */
  command?: boolean;
  /** The pytest command (JGATES_PYTEST inside the image), and the arguments before pytest's own. */
  executable?: string;
  prefix?: string[];
  /** Minor version of the image's Python (the dependency environments are created with it), e.g. "3.15". */
  pythonMinor?: string | null;
}

const versions = new Map<string, { mtimeMs: number; version: string | null; detail: string }>();

function safeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return probeEnv(env, { PATH: env.PATH ?? "", HOME: env.HOME ?? "", PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8" });
}

export function probePytest(env: NodeJS.ProcessEnv, cwd: string, { checkCoverage = true }: { checkCoverage?: boolean } = {}): PytestProbe {
  // Inside the image only: JGATES_PYTEST names the pytest command itself (a Node script stands for it through Node); the
  // versions are the image catalogue's, nothing is asked.
  const named = inImageOverride(env, "JGATES_PYTEST");
  if (named !== null) {
    const abs = findOnPath(named, env);
    if (!abs) return { python: null, version: null, problem: "no_pytest", detail: named, coverage: false };
    const python = probeImageTool("python", env).version;
    const script = /\.(?:mjs|cjs|js)$/i.test(abs);
    return {
      python: "python",
      version: probeImageTool("pytest", env).version ?? "0.0.0",
      problem: null,
      detail: "",
      coverage: checkCoverage && probeImageTool("pytest-cov", env).problem === null,
      command: true,
      executable: script ? process.execPath : abs,
      prefix: script ? [abs] : [],
      pythonMinor: python ? (/^(\d+\.\d+)/.exec(python)?.[1] ?? null) : null,
    };
  }
  const image = imageProbeUnlessOverridden("pytest", env, "JGATES_PYTHON");
  if (image) {
    if (image.problem !== null) return { python: null, version: null, problem: "no_pytest", detail: image.detail, coverage: false };
    const python = probeImageTool("python", env).version;
    return {
      python: "python",
      version: image.version,
      problem: null,
      detail: "",
      coverage: checkCoverage && probeImageTool("pytest-cov", env).problem === null,
      command: true,
      pythonMinor: python ? (/^(\d+\.\d+)/.exec(python)?.[1] ?? null) : null,
    };
  }
  const { interpreter, tried } = resolveProjectPython(env);
  if (!interpreter) return { python: null, version: null, problem: "python_missing", detail: tried.join(", "), coverage: false };
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(interpreter).mtimeMs;
  } catch {
    mtimeMs = 0;
  }
  let known = versions.get(interpreter);
  if (!known || known.mtimeMs !== mtimeMs) {
    const r = spawnSync(interpreter, ["-c", "import pytest; print(pytest.__version__)"], { encoding: "utf8", timeout: 30_000, env: safeEnv(env), windowsHide: true });
    const version = r.status === 0 ? (/(\d+\.\d+\.\d+\S*)/.exec(r.stdout)?.[1] ?? null) : null;
    known = { mtimeMs, version, detail: version ? "" : (r.stderr.trim().split(/\r?\n/).pop() ?? "") };
    versions.set(interpreter, known);
  }
  if (!known.version) return { python: interpreter, version: null, problem: "no_pytest", detail: interpreter, coverage: false };
  if (!checkCoverage) return { python: interpreter, version: known.version, problem: null, detail: "", coverage: false };
  const help = spawnSync(interpreter, ["-m", "pytest", "--help", "--noconftest", "-p", "no:cacheprovider"], { encoding: "utf8", timeout: 60_000, cwd, env: safeEnv(env), windowsHide: true });
  const coverage = help.status === 0 && /--cov=\[?SOURCE/.test(help.stdout);
  return { python: interpreter, version: known.version, problem: null, detail: "", coverage };
}
