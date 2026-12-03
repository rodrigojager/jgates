// The regular expressions the core itself runs on project text (ADR-0033): the ReDoS test analyses each one with the
// flags it runs with.
import type { DeclaredPattern } from "./types.js";

/** Splits decoded text into lines: CRLF, LF or a lone CR ends a line. */
export const LINE_BREAK = /\r\n|\n|\r/;

export const PATTERNS: DeclaredPattern[] = [{ id: "core.line-break", regex: LINE_BREAK }];
