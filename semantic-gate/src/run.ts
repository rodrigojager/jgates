import path from "node:path";
import { collectGitReviewContext } from "./context.js";
import { callProvider } from "./providers.js";
import { buildPromptChunks, buildSynthesisStages, resolvePrompts, systemPrompt } from "./prompt.js";
import type { EffectivePrompts, SynthesisPartial } from "./prompt.js";
import { writeReports } from "./report.js";
import { cliMessages } from "./cli-messages.js";
import { collectChunkBlockers, consolidateChunks, normalizeProviderText, readBlockerDispositions } from "./result.js";
import type { BlockerDisposition, NormalizeContext } from "./result.js";
import type { ChunkOutcome, GateResult, ObjectiveInput, ProviderResponse, SemanticGateConfig } from "./types.js";

export interface RunSemanticGateOptions {
  cwd: string;
  config: SemanticGateConfig;
  objective: ObjectiveInput;
}

export async function runSemanticGate(options: RunSemanticGateOptions): Promise<{
  result: GateResult;
  reports?: { jsonPath: string; markdownPath: string; rawPath: string };
}> {
  // The prompt files are read first: a missing project prompt fails before any git or provider work.
  const prompts = resolvePrompts(options.config.prompts);
  const gitContext = await collectGitReviewContext(options.cwd, options.config);
  if (gitContext.changedFiles.length === 0) {
    const messages = cliMessages();
    const reason = gitContext.scopeReport.emptyReason === "fully-excluded"
      ? messages.emptyFullyExcluded
      : messages.emptyUnchanged;
    const coverage = messages.emptyCoverage(options.config.scope, reason);
    const emptyResult: GateResult = {
      scopeReport: gitContext.scopeReport,
      gate: "semantic",
      status: "APPROVED",
      score: 100,
      threshold: options.config.threshold,
      deterministicSummaryUsed: false,
      objectiveSource: options.objective.source,
      changesReviewed: coverage,
      scoreAppliesTo: scoreAppliesToForScope(options.config.scope),
      hardBlockers: [],
      scoreBreakdown: [
        { category: "functional", weight: 25, score: 100, observations: "No files were reviewed in the selected scope." },
        { category: "tests", weight: 20, score: 100, observations: "No files were reviewed in the selected scope." },
        { category: "security", weight: 20, score: 100, observations: "No files were reviewed in the selected scope." },
        { category: "maintainability", weight: 15, score: 100, observations: "No files were reviewed in the selected scope." },
        { category: "architecture", weight: 10, score: 100, observations: "No files were reviewed in the selected scope." },
        { category: "performance", weight: 10, score: 100, observations: "No files were reviewed in the selected scope." },
      ],
      commandsExecuted: gitContext.commandsExecuted,
      findings: [],
      requiredFixPlan: [],
      rerunCommands: [
        "semantic-gate run --scope changed --objective-file <objective-file> --json",
        "quality-gate . --scope changed --json --no-interactive",
      ],
      approvalNotes: messages.emptyReviewSkipped(reason),
      residualRisks: [],
      contextWarnings: [coverage, ...gitContext.warnings],
      provider: options.config.provider ?? "unconfigured",
    };
    if (options.config.writeReports) {
      const providerResponses: ProviderResponse[] = [{
        text: JSON.stringify({
          status: emptyResult.status,
          score: emptyResult.score,
          findings: [],
          requiredFixPlan: emptyResult.requiredFixPlan,
          hardBlockers: emptyResult.hardBlockers,
          scoreBreakdown: emptyResult.scoreBreakdown,
        }),
        raw: { status: emptyResult.status },
      }];
      return { result: emptyResult, reports: writeReports(emptyResult, providerResponses, path.resolve(gitContext.repoRoot, options.config.outputDir)) };
    }
    return { result: emptyResult };
  }

  const chunks = buildPromptChunks(options.objective, gitContext, options.config, prompts);
  const providerResponses: ProviderResponse[] = [];
  const outcomes: ChunkOutcome[] = [];
  const context: NormalizeContext = {
    config: options.config,
    objective: options.objective,
    gitContext,
    provider: options.config.provider ?? "unconfigured",
    ...(options.config.model === undefined ? {} : { model: options.config.model }),
  };
  const request = async (prompt: string, label: string) => {
    const response = await callProvider({
      prompt,
      system: systemPrompt(prompts),
      config: options.config,
      cwd: options.cwd,
      chunkLabel: label,
    });
    providerResponses.push(response);
    return response.text;
  };

  for (const { label, files, prompt } of chunks) {
    const result = normalizeProviderText(await request(prompt, label), context);
    outcomes.push({ label, files, result });
  }

  let result: GateResult;
  if (outcomes.length === 1) {
    result = outcomes[0]!.result;
  } else if (outcomes.some(({ result }) => result.status === "INVALID")) {
    // A chunk without a valid verdict makes the whole review incomplete; synthesis must not paper over it.
    result = consolidateChunks(outcomes, context);
  } else {
    const synthesis = await synthesizeChunks(outcomes, context, prompts, request);
    result = consolidateChunks(outcomes, context, "result" in synthesis ? synthesis : undefined);
    if ("warning" in synthesis) result.contextWarnings.push(synthesis.warning);
  }

  result.scoreAppliesTo = scoreAppliesToForScope(options.config.scope);
  const outputDir = path.resolve(gitContext.repoRoot, options.config.outputDir);
  if (options.config.writeReports) {
    return { result, reports: writeReports(result, providerResponses, outputDir) };
  }
  return { result };
}

function scoreAppliesToForScope(scope: SemanticGateConfig["scope"]): GateResult["scoreAppliesTo"] {
  return scope === "full" ? "entire-project" : scope === "paths" ? "selected-paths" : "changed-files";
}

async function synthesizeChunks(
  outcomes: ChunkOutcome[],
  context: NormalizeContext,
  prompts: EffectivePrompts,
  request: (prompt: string, label: string) => Promise<string>,
): Promise<{ result: GateResult; dispositions: BlockerDisposition[]; stages: GateResult[] } | { warning: string }> {
  const catalog = cliMessages();
  const ledger = collectChunkBlockers(outcomes);
  let partials: SynthesisPartial[] = outcomes.map((outcome) => ({
    ...outcome,
    blockers: ledger.filter(({ chunk }) => chunk === outcome.label),
  }));
  const dispositions: BlockerDisposition[] = [];
  const stages: GateResult[] = [];
  let previousSingletonRound = false;
  for (let round = 1; ; round += 1) {
    const batches = buildSynthesisStages(context.objective, context.gitContext, partials, context.config, prompts, round);
    if (batches.length === 0) return { warning: catalog.synthesisTooLarge };
    // A singleton round may shorten the reviews. Require a reduction in batch count before repeating it.
    const singletonRound = batches.length === partials.length;
    if (previousSingletonRound && singletonRound) return { warning: catalog.synthesisStalled };
    previousSingletonRound = singletonRound;

    const next: SynthesisPartial[] = [];
    for (const { label, prompt, partialIndexes } of batches) {
      const inputs = partialIndexes.map((index) => partials[index]!);
      const blockers = inputs.flatMap((input) => input.blockers);
      const eligibleIds = new Set(blockers.map(({ id }) => id));
      let text: string;
      try {
        text = await request(prompt, label);
      } catch {
        return { warning: catalog.synthesisFailed };
      }
      const result = normalizeProviderText(text, context);
      if (result.status === "INVALID") return { warning: catalog.synthesisInvalid };
      for (const disposition of readBlockerDispositions(text)) {
        if (eligibleIds.has(disposition.id)) dispositions.push(disposition);
      }
      if (label === "final-synthesis") return { result, dispositions, stages };

      stages.push(result);
      next.push({ label, files: inputs.flatMap((input) => input.files), result, blockers });
    }
    partials = next;
  }
}
