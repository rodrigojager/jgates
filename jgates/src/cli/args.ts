import type { OptionSpec } from "./command.js";

export interface Parsed {
  command: string | null;
  args: string[];
  options: Record<string, string | boolean>;
  /**
   * Every value of each string option, in command line order. `options` keeps the last one (the behaviour of the
   * commands that take a single value); a repeatable option such as --skip reads all of them here.
   */
  lists: Record<string, string[]>;
  /** Set when the command line is invalid. */
  problem: { kind: "unknown_flag" | "missing_value" | "unexpected_value"; name: string } | null;
}

export const GLOBAL_OPTIONS: OptionSpec[] = [
  { name: "json", type: "boolean", description: "global_option_json" },
  { name: "version", type: "boolean", alias: "-v", description: "global_option_version" },
  { name: "help", type: "boolean", alias: "-h", description: "global_option_help" },
  { name: "locale", type: "string", valueName: "en|pt-BR", description: "global_option_locale" },
];

export function parseArgs(argv: string[], specsFor: (command: string | null) => OptionSpec[]): Parsed {
  const out: Parsed = { command: null, args: [], options: {}, lists: {}, problem: null };
  type Flag = { name: string; value: string | undefined; index: number };
  const pending: Flag[] = [];
  let specs = GLOBAL_OPTIONS;
  let problemIndex = argv.length;
  const invalid = (flag: Flag, kind: NonNullable<Parsed["problem"]>["kind"]): void => {
    if (flag.index >= problemIndex) return;
    problemIndex = flag.index;
    out.problem = { kind, name: `--${flag.name}` };
  };
  const readFlag = (flag: Flag, spec: OptionSpec | undefined, next?: string): boolean => {
    if (!spec) invalid(flag, "unknown_flag");
    else if (spec.type === "boolean") {
      if (flag.value === undefined) out.options[flag.name] = true;
      else invalid(flag, "unexpected_value");
    } else {
      const value = flag.value ?? next;
      if (value === undefined) invalid(flag, "missing_value");
      else {
        out.options[flag.name] = value;
        (out.lists[flag.name] ??= []).push(value);
        return flag.value === undefined;
      }
    }
    return false;
  };
  const resolvePending = (): void => {
    specs = [...GLOBAL_OPTIONS, ...specsFor(out.command)];
    for (const flag of pending) readFlag(flag, specs.find((spec) => spec.name === flag.name));
  };
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index] as string;
    const alias = specs.find((spec) => spec.alias === token);
    if (alias) out.options[alias.name] = true;
    else if (token.startsWith("--")) {
      const equals = token.indexOf("=");
      const flag = {
        name: token.slice(2, equals === -1 ? undefined : equals),
        value: equals === -1 ? undefined : token.slice(equals + 1),
        index,
      };
      const spec = specs.find((option) => option.name === flag.name);
      const next = argv[index + 1];
      const nextIsOption = next !== undefined && (next.startsWith("--") || specs.some((option) => option.alias === next));
      // Command-specific flags before the command can use inline values. Only known global flags can take a separate value there.
      if (!spec && out.command === null) pending.push(flag);
      else if (readFlag(flag, spec, nextIsOption ? undefined : next)) index++;
    } else if (out.command === null && !token.startsWith("-")) {
      out.command = token;
      resolvePending();
    } else {
      out.args.push(token);
    }
  }
  if (out.command === null) resolvePending();
  return out;
}
