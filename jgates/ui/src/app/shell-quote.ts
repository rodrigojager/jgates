// Quoting of one argument in a command line the UI shows for the person to copy. The server runs on the machine of the
// browser, so the shell is the one of that machine: POSIX shells on Linux and macOS, PowerShell on Windows.
import { quoteArg as quoteShellArg } from "../../../src/core/plan/request-args.js";

/** Whether the browser runs on Windows (where the local server and the person's terminal are). */
export function isWindowsBrowser(): boolean {
  return typeof navigator !== "undefined" && /windows/i.test(navigator.userAgent);
}

/** The argument as typed in a terminal, quoted only when it needs it. */
export function quoteArg(value: string, windows: boolean = isWindowsBrowser()): string {
  return quoteShellArg(value, windows);
}
