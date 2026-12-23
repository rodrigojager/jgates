#!/usr/bin/env node
import { normalizeLocale, setLocale, translator } from "../i18n/index.js";
import { parseArgs } from "./args.js";
import type { CommandContext } from "./command.js";
import { loadCommands, defaultCommandsDir } from "./loader.js";
import { cliLocale } from "./locale.js";
import { EXIT_INTERNAL, EXIT_USAGE, reportError, writeJson, type Sink } from "./output.js";
import { readVersion } from "./version.js";
import { buildIdentity } from "../core/build-identity/index.js";

const sink: Sink = {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
};

// The reader of the output may leave early (`jgates ... | head`): what is left to write is dropped, the work goes on.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
  });
}

export async function main(argv: string[]): Promise<number> {
  let json: boolean | undefined;
  const t = translator("cli");
  const fallbackLocale = cliLocale();
  setLocale(fallbackLocale);
  try {
    // JGATES_EXTRA_COMMANDS_DIR adds one more folder of command modules (used by tests).
    const extra = process.env.JGATES_EXTRA_COMMANDS_DIR;
    const modules = await loadCommands(extra ? [defaultCommandsDir(), extra] : [defaultCommandsDir()]);
    const parsed = parseArgs(argv, (name) => modules.find((m) => m.name === name)?.options ?? []);
    json = parsed.options.json === true;
    const requested = parsed.options.locale;
    if (typeof requested === "string") {
      const locale = normalizeLocale(requested);
      if (!locale) return reportError(sink, json, "BAD_LOCALE", t("bad_locale", { value: requested }), t("bad_locale_fix"), EXIT_USAGE);
      setLocale(locale);
    }
    const version = readVersion();

    if (parsed.problem) {
      const { kind, name } = parsed.problem;
      return reportError(sink, json, kind.toUpperCase(), t(kind, { name }), t(`${kind}_fix`, { name }), EXIT_USAGE);
    }
    if (parsed.options.version) {
      // The build goes to stderr (and into the JSON): stdout stays "jgates <version>" for scripts that read it.
      const build = buildIdentity();
      if (json) writeJson(sink, { schemaVersion: 1, status: "OK", version, build });
      else {
        sink.stdout(`jgates ${version}\n`);
        sink.stderr(`build ${build.hash.slice(0, 8)} · ${build.dir}\n`);
      }
      return 0;
    }
    const name = parsed.options.help || parsed.command === null ? "help" : parsed.command;
    const target = modules.find((m) => m.name === name);
    if (!target) {
      return reportError(sink, json, "UNKNOWN_COMMAND", t("unknown_command", { name }), t("unknown_command_fix"), EXIT_USAGE);
    }
    const context: CommandContext = {
      args: parsed.options.help && parsed.command !== null && parsed.command !== "help" ? [parsed.command] : parsed.args,
      options: parsed.options,
      lists: parsed.lists,
      json,
      version,
      commands: modules.filter((m) => m.hidden !== true),
      t,
      ...sink,
    };
    return await target.run(context);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return reportError(sink, json ?? argv.includes("--json"), "INTERNAL_ERROR", t("internal_error", { detail }), t("internal_error_fix"), EXIT_INTERNAL);
  }
}

process.exitCode = await main(process.argv.slice(2));
