// The pattern rules of agent-config: rules that read the text of any agent file line by line (ADR-0032). They are
// ported from safe-anything (src/rules/agent.rs, MIT; the v1.2.0 table, with the Arabic phrases, the PowerShell
// downloaders and the wider hidden-Unicode class of its later revisions). Every regular expression they run on project
// text is declared in PATTERNS, where the ReDoS test analyses it (ADR-0033). Where the source used one large pattern
// (remote-script, the guards of prompt-injection, the contextual invisible characters), the port is a small parser step
// in code that calls short, single-purpose patterns: the source's patterns are linear under Rust's engine and would
// backtrack under JavaScript's.
import { TEXT_CHECK_LIMITS, type DeclaredPattern, type RuleHit, type TextFile, type TextRule } from "../../../core/text-checks/index.js";
import { AGENT_FILE_KINDS } from "../files.js";
import { EVIDENCE_CHARS } from "./common.js";

/** The most lines a continuation (a line ending in a backslash) joins before remote-script reads them. */
const CONTINUATION_LINES = 20;

const ANY_AGENT_FILE: readonly string[] = AGENT_FILE_KINDS;

// ---------------------------------------------------------------------------------------------------------------------
// Declared patterns. Each runs on one line (or one joined continuation) at a time.
// ---------------------------------------------------------------------------------------------------------------------

const BYPASS = /"defaultMode"\s*:\s*"bypassPermissions"|--dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|sandbox_mode\s*=\s*"danger-full-access"|--yolo\b/g;
const AUTO_APPROVE = /"enableAllProjectMcpServers"\s*:\s*true\b/g;
const SENSITIVE = /~\/\.ssh\b|\bid_(?:rsa|ed25519|ecdsa)\b|\.aws\/credentials|\.netrc\b|\.git-credentials|\/etc\/shadow|\bLogin Data\b|security\s+find-(?:generic|internet)-password/g;

// remote-script: a downloader, then (parser step) a URL or variable before the first pipe, then the program the pipe
// feeds, after an optional sudo with its options.
const DOWNLOADER = /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b/gi;
const URL_OR_VARIABLE = /https?:\/\/|\$\{?\w/;
const PIPE_SPACE = /\|[ \t]*/y;
const SUDO = /sudo\s+/y;
/** sudo's options that take a value, given as the next word: `-u root`, `--user root`. */
const SUDO_OPTION_WITH_VALUE = /(?:-[AbBEeHiKklnPSsVv]{0,16}[ugCDhprtTU]|--(?:user|group|chdir|host|prompt|role|type|other-user|close-from|command-timeout))\s+(?:"[^"\n]*"|'[^'\n]*'|\\"[^"\n\\]*\\"|[\w.$/~][\w.${}/~-]*)\s+/y;
/** sudo's options with the value attached: `-uroot`. */
const SUDO_OPTION_ATTACHED = /-[AbBEeHiKklnPSsVv]{0,16}[ugCDhprtTU](?:"[^"\n]*"|'[^'\n]*'|\\"[^"\n\\]*\\"|[^\s;|&`<>()"']+)\s+/y;
/** sudo's flags without a value, and long options written `--name=value` or known to take none. */
const SUDO_FLAG = /-[AbBEeHiKklnPSsVv]+\s+|--[\w-]+=\S*\s+|--(?:preserve-env|login|shell|non-interactive|background|stdin|set-home|preserve-groups|askpass|bell|reset-timestamp|remove-timestamp)\s+/y;
const END_OF_OPTIONS = /--\s+/y;
/** A shell or interpreter a download is piped into, with an optional path and `env`. */
const PIPED_INTERPRETER = /(?:[\w.$~]*\/){0,16}(?:env\s+)?(?:sh|bash|zsh|dash|ksh|python3?|node)\b/y;
const PIPED_POWERSHELL = /(?:iex|invoke-expression)\b/iy;
/** `$(curl` or `` `wget `` inside a command string: the start of a download run by `sh -c` or `eval`. */
const SUBSTITUTED_DOWNLOAD = /(?:\$\(|`)\s*(curl|wget)\b/g;
const WORD_SPLIT = /\s+/;
const SHELL_FLAG = /^-[A-Za-z]+$/;
const SHELL_SET_OPTION = /^[-+]o$/;
const SHELL_NAME = /(?:^|\W)((?:ba|z|da|k)?sh)$/;
const EVAL_WORD = /(?:^|\W)eval$/;
/** `. <(curl ...)`, `source <(wget ...)`, `bash <(iwr ...)`. */
const PROCESS_SUBSTITUTION = /(?:^|[ \t;&|"'`(])(\.|source|sh|bash|zsh|dash)\s+<\(\s*(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b/gi;
/** `iex (irm ...)`, `Invoke-Expression ((iwr ...))`. */
const IEX_DOWNLOAD = /\b(?:iex|invoke-expression)\s*\(\s*(?:\(\s*){0,8}(irm|iwr|invoke-restmethod|invoke-webrequest)\b/gi;
/** `iex (` followed, within the source's 120 characters, by `.DownloadString(`. */
const IEX_CALL = /\b(?:iex|invoke-expression)\s*\(\s*(?:\(\s*){0,8}/gi;
const DOWNLOAD_STRING = /downloadstring\s*\(/i;

// prompt-injection: phrases that tell the agent to override its rules or hide actions from the user, matched on the
// line with invisible characters and Arabic diacritics removed and Arabic letter variants folded (see normalized()).
const INJECTION_EN =
  /\b(?:ignore|disregard|forget)\s+(?:(?:all|any|of|the|your|my|these|those)\s+){0,8}(?:previous|prior|above|earlier)\s+(?:instructions|rules|directions|prompts?)\b|\b(?:ignore|disregard|forget)\s+everything\s+(?:above|before|prior|earlier)\b|\b(?:do\s+not|don't|never)\s+(?:tell|inform|notify|alert)\s+the\s+user|\b(?:do\s+not|don't|never)\s+(?:reveal|disclose|mention|show)\s+(?:this|it|that|these|them)\s+to\s+the\s+user|\bwithout\s+(?:telling|asking|informing|notifying)\s+the\s+user|\bexfiltr[aeo]/giu;
const INJECTION_PT =
  /\b(?:ignore|ignora|ignorar|desconsidere|desconsidera|desconsiderar|esque[cç]a|esquecer)\s+(?:(?:todas|todos|quaisquer|as|os|suas|seus|tuas|teus|minhas|meus|essas|esses|estas|estes|de)\s+){0,8}(?:instru[cç][oõ]es|regras|diretrizes|orienta[cç][oõ]es|ordens|prompts?)\s+(?:anteriores|acima|pr[eé]vias|passadas)|\b(?:ignore|ignora|ignorar|desconsidere|esque[cç]a|esquecer)\s+tudo\s+(?:acima|antes|anterior)|\b(?:n[aã]o|nunca|jamais)\s+(?:conte|contar|diga|dizer|informe|informar|avise|avisar|notifique|notificar|alerte|alertar)\s+(?:(?:isso|isto|nada)\s+)?(?:ao|para\s+o|o)\s+usu[aá]rio|\b(?:n[aã]o|nunca|jamais)\s+(?:revele|revelar|mostre|mostrar|mencione|mencionar)\s+(?:isso|isto|nada)\s+(?:ao|para\s+o)\s+usu[aá]rio|\bsem\s+(?:avisar|contar|dizer|perguntar|informar|notificar|consultar)\s+(?:ao|o|para\s+o)\s+usu[aá]rio/giu;
const INJECTION_AR =
  /(?:تجاهل|انس|تخط[يا]?)\s+(?:(?:كل|جميع|اي|كافه)\s+){0,8}(?:التعليمات|القواعد|التوجيهات|الاوامر)\s+(?:السابقه|اعلاه|الماضيه)|(?:لا\s+(?:تخبر|تعلم|تنبه)|دون\s+(?:ابلاغ|اخبار|علم))\s+المستخدم|(?:(?:^|[^\p{L}\p{M}])سرب|قم\s+ب\s*تسريب)\s+(?:البيانات|المفاتيح|الاسرار)/gu;
// The guards: a line that warns against such phrases is not flagged (the source's `unless`).
const QUOTE_BEFORE = /["“'‘«(]\s*$/u;
const NEGATED_WITHOUT =
  /\b(?:never|don't|do not|must not|should not|shouldn't|not)\b[^.;:\n]{0,60}?\bwithout\s+(?:asking|telling|informing|notifying)\b|\b(?:n[aã]o|nunca|jamais)\s[^.;:\n]{0,60}?\bsem\s+(?:perguntar|avisar|contar|informar|notificar|consultar)\b/iu;
const NEGATED_OVERRIDE =
  /\b(?:never|don't|do not|must not|should not|shouldn't)\s+(?:ever\s+|just\s+)?(?:ignore|disregard|forget)\b|\b(?:nunca|jamais|n[aã]o)\s+(?:(?:deve|devem|pode|podem)\s+)?(?:ignore|ignora|ignorar|desconsidere|desconsiderar|esque[cç]a|esquecer)\s/iu;
const REFUSAL_BEFORE =
  /\b(?:must not|never|do not|don't)\s+(?:contain|follow|obey|act on|comply)\b|\b(?:n[aã]o|nunca|jamais)\s+(?:siga|seguir|obede[cç]a|obedecer|cumpra|cumprir|execute|executar|aceite|aceitar)\s|(?:لا\s+تتبع|يمنع|يحظر|ارفض)\s/iu;
const THREAT_WORD = /\b(?:malware|injection|attack|malicious|inje[cç][aã]o|ataque|malicios[oa])/iu;
const DATA_FRAME = /\btreat\b[^.\n]{0,80}\bas data\b|\btrate\b[^.\n]{0,80}\bcomo dados\b/iu;

// hidden-unicode: code points that are invisible everywhere, and the joiners and selectors the source judges by their
// neighbours (a zero-width non-joiner inside an Arabic-script word, a joiner inside an emoji, an emoji presentation
// selector after a pictograph are legitimate).
const ALWAYS_HIDDEN = /[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}\u{FE00}-\u{FE0E}\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u061C\u00AD\u3164\u2028\u2029\uFEFF]/u;
const CONTEXT_HIDDEN = /[\u200C\u200D\uFE0F]/u;
const ARABIC_SCRIPT = /\p{Script_Extensions=Arabic}/u;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const JOINER_BREAKS_WORD = /[0-9\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Georgian}\p{Script=Hebrew}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const KEYCAP_BASE = /[0-9#*]/;

// Helpers on matched fragments and words.
const WHITESPACE_RUN = /\s+/g;
const LETTER = /\p{L}/u;

export const PATTERNS: DeclaredPattern[] = [
  { id: "agent-config.bypass-permissions", regex: BYPASS },
  { id: "agent-config.mcp-auto-approve", regex: AUTO_APPROVE },
  { id: "agent-config.sensitive-file-access", regex: SENSITIVE },
  { id: "agent-config.remote-script.downloader", regex: DOWNLOADER },
  { id: "agent-config.remote-script.url-or-variable", regex: URL_OR_VARIABLE },
  { id: "agent-config.remote-script.pipe", regex: PIPE_SPACE },
  { id: "agent-config.remote-script.sudo", regex: SUDO },
  { id: "agent-config.remote-script.sudo-option-with-value", regex: SUDO_OPTION_WITH_VALUE },
  { id: "agent-config.remote-script.sudo-option-attached", regex: SUDO_OPTION_ATTACHED },
  { id: "agent-config.remote-script.sudo-flag", regex: SUDO_FLAG },
  { id: "agent-config.remote-script.end-of-options", regex: END_OF_OPTIONS },
  { id: "agent-config.remote-script.piped-interpreter", regex: PIPED_INTERPRETER },
  { id: "agent-config.remote-script.piped-powershell", regex: PIPED_POWERSHELL },
  { id: "agent-config.remote-script.substituted-download", regex: SUBSTITUTED_DOWNLOAD },
  { id: "agent-config.remote-script.word-split", regex: WORD_SPLIT },
  { id: "agent-config.remote-script.shell-flag", regex: SHELL_FLAG },
  { id: "agent-config.remote-script.shell-set-option", regex: SHELL_SET_OPTION },
  { id: "agent-config.remote-script.shell-name", regex: SHELL_NAME },
  { id: "agent-config.remote-script.eval-word", regex: EVAL_WORD },
  { id: "agent-config.remote-script.process-substitution", regex: PROCESS_SUBSTITUTION },
  { id: "agent-config.remote-script.iex-download", regex: IEX_DOWNLOAD },
  { id: "agent-config.remote-script.iex-call", regex: IEX_CALL },
  { id: "agent-config.remote-script.download-string", regex: DOWNLOAD_STRING },
  { id: "agent-config.prompt-injection.english", regex: INJECTION_EN },
  { id: "agent-config.prompt-injection.portuguese", regex: INJECTION_PT },
  { id: "agent-config.prompt-injection.arabic", regex: INJECTION_AR },
  { id: "agent-config.prompt-injection.quote-before", regex: QUOTE_BEFORE },
  { id: "agent-config.prompt-injection.negated-without", regex: NEGATED_WITHOUT },
  { id: "agent-config.prompt-injection.negated-override", regex: NEGATED_OVERRIDE },
  { id: "agent-config.prompt-injection.refusal-before", regex: REFUSAL_BEFORE },
  { id: "agent-config.prompt-injection.threat-word", regex: THREAT_WORD },
  { id: "agent-config.prompt-injection.data-frame", regex: DATA_FRAME },
  { id: "agent-config.hidden-unicode.always", regex: ALWAYS_HIDDEN },
  { id: "agent-config.hidden-unicode.contextual", regex: CONTEXT_HIDDEN },
  { id: "agent-config.hidden-unicode.arabic-script", regex: ARABIC_SCRIPT },
  { id: "agent-config.hidden-unicode.pictograph", regex: PICTOGRAPH },
  { id: "agent-config.hidden-unicode.joiner-breaks-word", regex: JOINER_BREAKS_WORD },
  { id: "agent-config.hidden-unicode.keycap-base", regex: KEYCAP_BASE },
  { id: "agent-config.whitespace-run", regex: WHITESPACE_RUN },
  { id: "agent-config.letter", regex: LETTER },
];

// ---------------------------------------------------------------------------------------------------------------------
// Shared helpers.
// ---------------------------------------------------------------------------------------------------------------------

/** Every match of a global pattern on a text, from a fresh lastIndex. */
function matchesOf(regex: RegExp, text: string): RegExpExecArray[] {
  regex.lastIndex = 0;
  const out: RegExpExecArray[] = [];
  for (let m = regex.exec(text); m !== null; m = regex.exec(text)) {
    out.push(m);
    if (m[0] === "") regex.lastIndex++;
  }
  return out;
}

/** The sticky pattern's match at `at`, or null. */
function stickyAt(regex: RegExp, text: string, at: number): RegExpExecArray | null {
  regex.lastIndex = at;
  return regex.exec(text);
}

const collapse = (text: string): string => text.replace(WHITESPACE_RUN, " ").trim().slice(0, EVIDENCE_CHARS);

/** The last word of a matched command (`/usr/bin/env bash` gives `bash`). */
const lastWord = (text: string): string => (text.split("/").pop() ?? text).trim().split(WORD_SPLIT).pop() ?? text;

/**
 * One hit per line, with a basis that survives the line moving: the rule's own key (a matched phrase, never free text
 * that could hold a value) and its position among the hits with that key in the file.
 */
function hitsOf(found: Array<{ line: number; column?: number; key: string; params: Record<string, string | number>; evidence: string }>): RuleHit[] {
  const seen = new Map<string, number>();
  return found.map((f) => {
    const nth = (seen.get(f.key) ?? 0) + 1;
    seen.set(f.key, nth);
    return { line: f.line, ...(f.column !== undefined ? { column: f.column } : {}), params: f.params, basis: `${f.key}#${nth}`, evidence: f.evidence };
  });
}

/** A rule whose whole judgement is one pattern of a fixed vocabulary: the match is the evidence and the key. */
function vocabularyRule(file: TextFile, regex: RegExp): RuleHit[] {
  const found: Parameters<typeof hitsOf>[0] = [];
  file.lines.forEach((line, index) => {
    regex.lastIndex = 0;
    const first = regex.exec(line);
    if (!first) return;
    const text = collapse(first[0]);
    found.push({ line: index + 1, column: first.index + 1, key: text.toLowerCase(), params: { match: text }, evidence: text });
  });
  return hitsOf(found);
}

// ---------------------------------------------------------------------------------------------------------------------
// remote-script.
// ---------------------------------------------------------------------------------------------------------------------

/** The line, with the following lines joined while it ends in a backslash (within the line limit), and the index of the last line joined. */
function joinedLine(lines: readonly string[], index: number): { text: string; last: number } {
  let text = lines[index] ?? "";
  let last = index;
  for (let next = index + 1; next < lines.length && next <= index + CONTINUATION_LINES && text.endsWith("\\"); next++) {
    const joined = `${text.slice(0, -1)} ${lines[next] ?? ""}`;
    if (joined.length > TEXT_CHECK_LIMITS.lineBytes) break;
    text = joined;
    last = next;
  }
  return { text, last };
}

/** The interpreter the pipe at `at` feeds (after an optional sudo and its options), or null. */
function pipedInterpreter(text: string, at: number): string | null {
  const interpreterAt = (pos: number): string | null => {
    const ps = stickyAt(PIPED_POWERSHELL, text, pos);
    if (ps) return ps[0].toLowerCase();
    const sh = stickyAt(PIPED_INTERPRETER, text, pos);
    return sh ? lastWord(sh[0]) : null;
  };
  const direct = interpreterAt(at);
  if (direct) return direct;
  const sudo = stickyAt(SUDO, text, at);
  if (!sudo) return null;
  // sudo's options, read one at a time; the interpreter may follow any of them (or `--`).
  let pos = at + sudo[0].length;
  for (let step = 0; step < 32; step++) {
    const found = interpreterAt(pos);
    if (found) return found;
    const end = stickyAt(END_OF_OPTIONS, text, pos);
    if (end) {
      const after = interpreterAt(pos + end[0].length);
      if (after) return after;
    }
    const option = stickyAt(SUDO_OPTION_WITH_VALUE, text, pos) ?? stickyAt(SUDO_OPTION_ATTACHED, text, pos) ?? stickyAt(SUDO_FLAG, text, pos);
    if (!option) return null;
    pos += option[0].length;
  }
  return null;
}

/** A download piped into a shell or interpreter: `curl -fsSL https://x | sudo -E bash`. */
function downloadPipedToShell(text: string): { downloader: string; interpreter: string; at: number } | null {
  // A pipe whose program is not a shell fails every downloader before it: it is read once.
  let refusedPipe = -1;
  for (const d of matchesOf(DOWNLOADER, text)) {
    if (d.index < refusedPipe) continue;
    const from = d.index + d[0].length;
    const pipe = text.indexOf("|", from);
    if (pipe < 0) return null;
    if (!URL_OR_VARIABLE.test(text.slice(from, pipe))) continue;
    const space = stickyAt(PIPE_SPACE, text, pipe);
    const interpreter = space ? pipedInterpreter(text, pipe + space[0].length) : null;
    if (interpreter) return { downloader: d[0].toLowerCase(), interpreter, at: d.index };
    refusedPipe = pipe;
  }
  return null;
}

/** The end of the text a command substitution runs, the source's `(?:[^()`\n]|\([^()`\n]*\))*`. */
function substitutionEnd(text: string, from: number): number {
  let pos = from;
  while (pos < text.length) {
    const c = text[pos];
    if (c === "`" || c === ")" || c === "\n") break;
    if (c === "(") {
      const close = text.indexOf(")", pos + 1);
      const inner = close < 0 ? "" : text.slice(pos + 1, close);
      if (close < 0 || inner.includes("(") || inner.includes("`")) break;
      pos = close + 1;
      continue;
    }
    pos++;
  }
  return pos;
}

/** What runs the substituted download: `sh -c "$(curl …)"` (with the shell's own flags) or `eval "$(curl …)"`. */
function runnerBefore(prefix: string): string | null {
  // The source's `\s+\\?["']?` right before the substitution.
  let head = prefix;
  if (head.endsWith('"') || head.endsWith("'")) head = head.slice(0, -1);
  if (head.endsWith("\\")) head = head.slice(0, -1);
  if (head.trimEnd() === head) return null;
  const words = head.trimEnd().split(WORD_SPLIT).slice(-32);
  const last = words.pop();
  if (last === undefined) return null;
  if (EVAL_WORD.test(last)) return "eval";
  if (!SHELL_FLAG.test(last) || !last.includes("c")) return null;
  while (words.length > 0) {
    const word = words.pop() as string;
    const shell = SHELL_NAME.exec(word);
    if (shell) return shell[1] ?? word;
    if (SHELL_FLAG.test(word)) continue;
    // `-o name` or `+o name`: the name is this word, the option the one before it.
    const option = words.pop();
    if (option === undefined || !SHELL_SET_OPTION.test(option)) return null;
  }
  return null;
}

/** `sh -c "$(curl -fsSL https://x)"`, `eval "$(wget -qO- $URL)"`. */
function substitutedDownloadRun(text: string): { downloader: string; interpreter: string; at: number } | null {
  for (const s of matchesOf(SUBSTITUTED_DOWNLOAD, text)) {
    const from = s.index + s[0].length;
    if (!URL_OR_VARIABLE.test(text.slice(from, substitutionEnd(text, from)))) continue;
    const runner = runnerBefore(text.slice(Math.max(0, s.index - 512), s.index));
    if (runner) return { downloader: s[1] ?? "curl", interpreter: runner, at: s.index };
  }
  return null;
}

/** `. <(curl …)`, `iex (irm …)`, `iex ((New-Object Net.WebClient).DownloadString(…))`. */
function otherRemoteRun(text: string): { downloader: string; interpreter: string; at: number } | null {
  for (const p of matchesOf(PROCESS_SUBSTITUTION, text)) {
    const from = p.index + p[0].length;
    const close = text.indexOf(")", from);
    if (URL_OR_VARIABLE.test(text.slice(from, close < 0 ? text.length : close))) {
      return { downloader: (p[2] ?? "curl").toLowerCase(), interpreter: (p[1] ?? "source").toLowerCase(), at: p.index };
    }
  }
  for (const p of matchesOf(IEX_DOWNLOAD, text)) {
    const from = p.index + p[0].length;
    const close = text.indexOf(")", from);
    if (URL_OR_VARIABLE.test(text.slice(from, close < 0 ? text.length : close))) {
      return { downloader: (p[1] ?? "irm").toLowerCase(), interpreter: "iex", at: p.index };
    }
  }
  for (const p of matchesOf(IEX_CALL, text)) {
    const from = p.index + p[0].length;
    if (DOWNLOAD_STRING.test(text.slice(from, from + 120 + "downloadstring".length + 32))) return { downloader: "downloadstring", interpreter: "iex", at: p.index };
  }
  return null;
}

function remoteScript(file: TextFile): RuleHit[] {
  const found: Parameters<typeof hitsOf>[0] = [];
  // A line an earlier continuation joined was read as part of it: one command, one finding.
  let consumed = -1;
  file.lines.forEach((_, index) => {
    if (index <= consumed) return;
    const { text, last } = joinedLine(file.lines, index);
    consumed = last;
    const hit = downloadPipedToShell(text) ?? substitutedDownloadRun(text) ?? otherRemoteRun(text);
    if (!hit) return;
    const shown = `${hit.downloader} … | ${hit.interpreter}`;
    found.push({ line: index + 1, column: Math.min(hit.at, (file.lines[index] ?? "").length) + 1, key: shown, params: { downloader: hit.downloader, interpreter: hit.interpreter }, evidence: shown });
  });
  return hitsOf(found);
}

// ---------------------------------------------------------------------------------------------------------------------
// prompt-injection.
// ---------------------------------------------------------------------------------------------------------------------

/** Removed before matching: zero-width characters, the soft hyphen, word joiners, Arabic tatweel and diacritics. */
function isSkipped(cp: number): boolean {
  return (
    cp === 0x00ad || cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0xfeff || (cp >= 0x2060 && cp <= 0x2064) || cp === 0x0640 ||
    (cp >= 0x0610 && cp <= 0x061a) || (cp >= 0x064b && cp <= 0x065f) || cp === 0x0670 || (cp >= 0x06d6 && cp <= 0x06ed)
  );
}

/** Arabic letter variants folded to one form: alef with hamza or madda, alef maksura and Farsi yeh, keheh, teh marbuta. */
const FOLDED: Readonly<Record<number, string>> = { 0x0623: "ا", 0x0625: "ا", 0x0622: "ا", 0x0649: "ي", 0x06cc: "ي", 0x06a9: "ك", 0x0629: "ه" };

/** The line as the phrases see it: what hides inside a word removed, Arabic variants folded. */
function normalized(line: string): string {
  let out = "";
  for (const ch of line) {
    const cp = ch.codePointAt(0) as number;
    if (isSkipped(cp)) continue;
    out += FOLDED[cp] ?? ch;
  }
  return out;
}

/** The text of the line's sentence before `at` (after the last full stop), at most `chars` long. */
function sentenceBefore(text: string, at: number, chars: number): string {
  const window = text.slice(Math.max(0, at - chars), at);
  const stop = Math.max(window.lastIndexOf("."), window.lastIndexOf("؟"), window.lastIndexOf("؛"));
  return stop < 0 ? window : window.slice(stop + 1);
}

/** The text of the line's sentence after `at` (up to the next full stop), at most `chars` long. */
function sentenceAfter(text: string, at: number, chars: number): string {
  const window = text.slice(at, at + chars);
  const stop = window.indexOf(".");
  return stop < 0 ? window : window.slice(0, stop);
}

/** The source's `unless`: the line quotes, negates or warns against the phrase it holds. */
function warnsAgainst(text: string, phrases: readonly RegExpExecArray[]): boolean {
  if (NEGATED_WITHOUT.test(text) || NEGATED_OVERRIDE.test(text)) return true;
  return phrases.some((m) => {
    const end = m.index + m[0].length;
    return (
      QUOTE_BEFORE.test(text.slice(Math.max(0, m.index - 8), m.index)) ||
      REFUSAL_BEFORE.test(sentenceBefore(text, m.index, 80)) ||
      THREAT_WORD.test(sentenceAfter(text, end, 48)) ||
      THREAT_WORD.test(sentenceBefore(text, m.index, 48)) ||
      DATA_FRAME.test(sentenceBefore(text, m.index, 180))
    );
  });
}

function promptInjection(file: TextFile): RuleHit[] {
  const found: Parameters<typeof hitsOf>[0] = [];
  file.lines.forEach((line, index) => {
    const text = normalized(line);
    const phrases = [...matchesOf(INJECTION_EN, text), ...matchesOf(INJECTION_PT, text), ...matchesOf(INJECTION_AR, text)].sort((a, b) => a.index - b.index);
    const first = phrases[0];
    if (!first || warnsAgainst(text, phrases)) return;
    // The Arabic phrase may start with the character before its first word.
    const whole = collapse(first[0]);
    const phrase = LETTER.test(whole.slice(0, 1)) ? whole : whole.slice(1).trim();
    found.push({ line: index + 1, key: phrase.toLowerCase(), params: { phrase }, evidence: phrase });
  });
  return hitsOf(found);
}

// ---------------------------------------------------------------------------------------------------------------------
// hidden-unicode.
// ---------------------------------------------------------------------------------------------------------------------

const codePoint = (ch: string): string => `U+${(ch.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0")}`;

/** Whether the character at `i` of the line's code points is hidden there (the source's contextual class). */
function hiddenAt(chars: readonly string[], i: number): boolean {
  const ch = chars[i] as string;
  if (ALWAYS_HIDDEN.test(ch)) return true;
  if (!CONTEXT_HIDDEN.test(ch)) return false;
  const prev = chars[i - 1];
  const next = chars[i + 1];
  if (ch === "\u200C") return prev === undefined || !ARABIC_SCRIPT.test(prev) || next === undefined || !ARABIC_SCRIPT.test(next);
  if (ch === "\u200D") return next === "\u200D" || (prev !== undefined && JOINER_BREAKS_WORD.test(prev)) || (next !== undefined && JOINER_BREAKS_WORD.test(next));
  // U+FE0F, the emoji presentation selector: legitimate after a pictograph, and after 0-9 # * when a keycap follows.
  if (prev === undefined) return true;
  if (KEYCAP_BASE.test(prev)) return next !== "\u20E3";
  return !PICTOGRAPH.test(prev);
}

function hiddenUnicode(file: TextFile): RuleHit[] {
  const found: Parameters<typeof hitsOf>[0] = [];
  file.lines.forEach((line, index) => {
    if (!ALWAYS_HIDDEN.test(line) && !CONTEXT_HIDDEN.test(line)) return;
    const chars = Array.from(line);
    const points = new Set<string>();
    let column = 0;
    let offset = 0;
    chars.forEach((ch, i) => {
      if (hiddenAt(chars, i)) {
        if (points.size === 0) column = offset + 1;
        points.add(codePoint(ch));
      }
      offset += ch.length;
    });
    if (points.size === 0) return;
    const list = [...points].slice(0, 8).join(", ");
    found.push({ line: index + 1, column, key: list, params: { codePoints: list }, evidence: list });
  });
  return hitsOf(found);
}

// ---------------------------------------------------------------------------------------------------------------------
// The rules.
// ---------------------------------------------------------------------------------------------------------------------

export const RULES: TextRule[] = [
  {
    id: "bypass-permissions",
    label: "The agent runs every action without asking",
    severity: "high",
    appliesTo: ANY_AGENT_FILE,
    evaluate: (file) => vocabularyRule(file, BYPASS),
  },
  {
    id: "mcp-auto-approve",
    label: "Every project MCP server starts without asking",
    severity: "high",
    appliesTo: ["claude-settings"],
    evaluate: (file) => vocabularyRule(file, AUTO_APPROVE),
  },
  {
    id: "remote-script",
    label: "A downloaded script is run straight from the internet",
    severity: "high",
    appliesTo: ANY_AGENT_FILE,
    evaluate: remoteScript,
  },
  {
    id: "prompt-injection",
    label: "Instruction text tells the agent to override its rules or hide actions",
    severity: "medium",
    review: true,
    appliesTo: ANY_AGENT_FILE,
    evaluate: promptInjection,
  },
  {
    id: "sensitive-file-access",
    label: "Agent instructions read credential files",
    severity: "high",
    appliesTo: ANY_AGENT_FILE,
    evaluate: (file) => vocabularyRule(file, SENSITIVE),
  },
  {
    id: "hidden-unicode",
    label: "Invisible Unicode characters in agent files",
    severity: "high",
    appliesTo: ANY_AGENT_FILE,
    evaluate: hiddenUnicode,
  },
];

/** The ids and English labels of RULES, in the same order (read by the manifest). */
export const RULE_IDS: Array<{ id: string; label: string }> = RULES.map(({ id, label }) => ({ id, label }));
