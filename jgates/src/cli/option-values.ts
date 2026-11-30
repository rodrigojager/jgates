import type { CommandContext } from "./command.js";

/** Every value of a repeatable flag, with a fallback for callers without a collected list. */
export function optionValues(ctx: CommandContext, name: string): string[] {
  const list = ctx.lists?.[name];
  if (list && list.length > 0) return [...list];
  const one = ctx.options[name];
  return typeof one === "string" ? [one] : [];
}
