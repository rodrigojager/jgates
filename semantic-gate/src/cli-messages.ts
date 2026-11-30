const en = {
  providerTimedOut: "The provider request timed out.",
  providerCancelled: "The provider request was cancelled.",
  unknownOption: (flag: string, command: string) => `Unknown option --${flag} for ${command}.`,
  optionSuggestion: (flag: string) => `Did you mean --${flag}?`,
  missingOptionValue: (flag: string) =>
    `Missing value for --${flag}. Use --${flag}=value if the value starts with --.`,
  optionHelp: `Configuration options for run, status, setup, and models:
  --threshold <number> --output <json|markdown> --timeout-ms <ms>
  --max-context-chars <n> --max-file-chars <n> --max-file-bytes <n> --max-diff-chars <n>
  --context-strategy <single|chunked|auto> --output-dir <dir>
  --include-untracked / --no-include-untracked
  --write-reports / --no-write-reports
  --codex-sandbox <mode> --codex-bypass-sandbox / --no-codex-bypass-sandbox
  --codex-skip-git-repo-check / --no-codex-skip-git-repo-check
  --connection <name> --base-url <url> --allow-insecure-http <true|false>
  --api-key-env <name> --api-key-provider <name> --secret-store <value>
  --temperature <number> --headers <json> --prompts <json>
  --command <program> --command-args <json> --command-prompt-mode <stdin|argument>
  --command-output <text|json> --model-list-command <program> --model-list-args <json>
  --paths <list> --excludes <list> --includes <list>

Other options:
  --cwd <dir>                   Set the working directory.
  --no-interactive              Accepted by run for use in scripts.
  --project / --global          Choose where to save settings in config, setup, or models set-default.
  --verify / --no-verify        Control provider verification in models set-default.`,
  synthesisTooLarge: "Synthesis was skipped because a partial review exceeded maxContextChars.",
  synthesisStalled: "Synthesis was skipped because the intermediate reviews could not be combined within maxContextChars.",
  synthesisFailed: "Synthesis was skipped because a synthesis request failed.",
  synthesisInvalid: "Synthesis was skipped because a synthesis response did not contain a valid verdict.",
  blockerAdjudicated: (id: string, chunk: string, reason: string) => `Blocker ${id} from ${chunk} was adjudicated. Reason: ${reason}`,
  mergedLocally: "Merged locally from chunk-level semantic reviews because final synthesis was unavailable.",
  emptyFullyExcluded: "Every changed file was excluded by the selected rules.",
  emptyUnchanged: "No changes were found in the selected comparison.",
  emptyCoverage: (scope: string, reason: string) => "No files matched scope=" + scope + ". " + reason,
  emptyReviewSkipped: (reason: string) => reason + " Review was skipped.",
};

const ptBR: typeof en = {
  providerTimedOut: "O tempo limite da solicitação ao provedor foi atingido.",
  providerCancelled: "A solicitação ao provedor foi cancelada.",
  unknownOption: (flag, command) => `Opção --${flag} desconhecida para ${command}.`,
  optionSuggestion: (flag) => `Você quis dizer --${flag}?`,
  missingOptionValue: (flag) =>
    `Falta o valor de --${flag}. Use --${flag}=valor se o valor começar com --.`,
  optionHelp: `Opções de configuração para run, status, setup e models:
  --threshold <número> --output <json|markdown> --timeout-ms <ms>
  --max-context-chars <n> --max-file-chars <n> --max-file-bytes <n> --max-diff-chars <n>
  --context-strategy <single|chunked|auto> --output-dir <pasta>
  --include-untracked / --no-include-untracked
  --write-reports / --no-write-reports
  --codex-sandbox <modo> --codex-bypass-sandbox / --no-codex-bypass-sandbox
  --codex-skip-git-repo-check / --no-codex-skip-git-repo-check
  --connection <nome> --base-url <url> --allow-insecure-http <true|false>
  --api-key-env <nome> --api-key-provider <nome> --secret-store <valor>
  --temperature <número> --headers <json> --prompts <json>
  --command <programa> --command-args <json> --command-prompt-mode <stdin|argument>
  --command-output <text|json> --model-list-command <programa> --model-list-args <json>
  --paths <lista> --excludes <lista> --includes <lista>

Outras opções:
  --cwd <pasta>                 Define a pasta de trabalho.
  --no-interactive              Aceita por run para uso em scripts.
  --project / --global          Escolhe onde salvar a configuração em config, setup ou models set-default.
  --verify / --no-verify        Controla a verificação pelo provedor em models set-default.`,
  synthesisTooLarge: "A síntese foi ignorada porque uma revisão parcial excedeu maxContextChars.",
  synthesisStalled: "A síntese foi ignorada porque as revisões intermediárias não puderam ser reunidas dentro de maxContextChars.",
  synthesisFailed: "A síntese foi ignorada porque uma solicitação de síntese falhou.",
  synthesisInvalid: "A síntese foi ignorada porque uma resposta da síntese não trouxe um parecer válido.",
  blockerAdjudicated: (id, chunk, reason) => `O bloqueio ${id} de ${chunk} foi reavaliado. Motivo: ${reason}`,
  mergedLocally: "Consolidado localmente a partir das revisões semânticas de cada parte porque a síntese final não estava disponível.",
  emptyFullyExcluded: "Todos os arquivos alterados foram excluídos pelas regras selecionadas.",
  emptyUnchanged: "Nenhuma alteração foi encontrada na comparação selecionada.",
  emptyCoverage: (scope, reason) => "Nenhum arquivo correspondeu a scope=" + scope + ". " + reason,
  emptyReviewSkipped: (reason) => reason + " A revisão não foi executada.",
};

export function cliMessages(): typeof en {
  // An empty variable is unset for the locale (POSIX), so the next one decides.
  const locale = process.env.JGATES_LOCALE || process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG;
  return locale && /^pt(?:[-_.@]|$)/i.test(locale) ? ptBR : en;
}
