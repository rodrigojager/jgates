import fs from "node:fs";
import path from "node:path";
import { PREFERENCES_FILE } from "../core/engine/runtime-preference.js";
import { resolveHome } from "../core/home/index.js";
import { DEFAULT_LOCALE, LOCALE_ENV, normalizeLocale, SUPPORTED_LOCALES, type Locale } from "../i18n/index.js";

/**
 * The CLI language when the invocation does not choose one with --locale: JGATES_LOCALE, then the language saved in
 * the interface Preferences, then the product default (the same default the interface starts with).
 */
export function cliLocale(env: NodeJS.ProcessEnv = process.env): Locale {
  const fromEnv = normalizeLocale(env[LOCALE_ENV]);
  if (fromEnv) return fromEnv;
  try {
    const file = path.join(resolveHome({ env }), PREFERENCES_FILE);
    const saved = (JSON.parse(fs.readFileSync(file, "utf8")) as { language?: unknown } | null)?.language;
    return SUPPORTED_LOCALES.find((locale) => locale === saved) ?? DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}
