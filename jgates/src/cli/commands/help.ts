import { GLOBAL_OPTIONS } from "../args.js";
import type { CommandModule, OptionSpec } from "../command.js";
import { EXIT_USAGE, reportError, writeJson } from "../output.js";

function optionName(option: OptionSpec, valueName: string): string {
  const long = `--${option.name}`;
  const value = option.type === "string" ? ` <${option.valueName ?? valueName}>` : "";
  return `${option.alias ? `${option.alias}, ` : ""}${long}${value}`;
}

/**
 * Pattern of a command module: export `command` with name, description, options and run.
 * Descriptions are keys of the "cli" message catalog (an unknown key is shown as is).
 */
export const command: CommandModule = {
  name: "help",
  description: "help_description",
  options: [],
  positionals: "[<command>]",
  run(ctx) {
    const [name, extra] = ctx.args;
    if (extra !== undefined) {
      return reportError(ctx, ctx.json, "UNEXPECTED_ARGUMENT", ctx.t("help_unexpected_argument", { name: extra }), ctx.t("help_command_hint"), EXIT_USAGE);
    }
    const selected = ctx.commands.find((command) => command.name === name);
    if (name !== undefined && !selected) {
      return reportError(ctx, ctx.json, "UNKNOWN_COMMAND", ctx.t("unknown_command", { name }), ctx.t("unknown_command_fix"), EXIT_USAGE);
    }
    if (ctx.json) {
      const commands = (selected ? [selected] : ctx.commands).map((command) => ({
        name: command.name,
        description: ctx.t(command.description),
        subcommands: command.subcommands ?? [],
        ...(command.subcommandArgs ? { subcommandArgs: command.subcommandArgs } : {}),
        ...(command.positionals ? { positionals: command.positionals } : {}),
        options: command.options.map((option) => ({
          name: `--${option.name}`, type: option.type, description: ctx.t(option.description),
        })),
      }));
      writeJson(ctx, {
        schemaVersion: 1,
        status: "OK",
        tool: "jgates",
        version: ctx.version,
        commands,
        globalOptions: GLOBAL_OPTIONS.map((option) => `--${option.name}`),
      });
      return 0;
    }
    const lines = [ctx.t("help_title", { version: ctx.version }), ""];
    const valueName = ctx.t("help_value");
    // A name longer than the column still keeps two spaces before its description.
    const column = (name: string, width: number): string => (name.length + 2 > width ? `${name}  ` : name.padEnd(width));
    const addOptions = (heading: string, options: OptionSpec[]): void => {
      if (options.length === 0) return;
      lines.push("", ctx.t(heading));
      for (const option of options) lines.push(`  ${column(optionName(option, valueName), 32)}${ctx.t(option.description)}`);
    };
    if (selected) {
      const positionals = selected.positionals ?? (selected.subcommands?.length ? ctx.t("help_subcommand_arg") : "");
      const invocation = ["jgates", selected.name, positionals].filter(Boolean).join(" ");
      lines.push(ctx.t("help_command_usage", { invocation }), "", ctx.t(selected.description));
      if (selected.subcommands?.length) {
        lines.push("", ctx.t("help_subcommands"));
        for (const subcommand of selected.subcommands) {
          const args = selected.subcommandArgs?.[subcommand];
          lines.push(args ? `  ${subcommand} ${args}` : `  ${subcommand}`);
        }
      }
      addOptions("help_options", selected.options);
      if (selected.helpNote) lines.push("", selected.helpNote());
    } else {
      lines.push(ctx.t("help_usage"), "", ctx.t("help_commands"));
      for (const command of ctx.commands) lines.push(`  ${command.name.padEnd(14)}${ctx.t(command.description)}`);
      lines.push("", ctx.t("help_command_hint"));
    }
    addOptions("help_global", GLOBAL_OPTIONS);
    lines.push("");
    ctx.stdout(lines.join("\n"));
    return 0;
  },
};
