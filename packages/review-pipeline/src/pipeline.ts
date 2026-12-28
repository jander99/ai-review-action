/**
 * The review pipeline: triage → propose → judge → policy → render.
 *
 * Pure orchestration over injected clients — no @actions/core, no env reads,
 * no process.exit — so the same code runs in the action, in tests, and in the
 * stability benchmark. Every failure returns a reason instead of throwing,
 * because a half-finished review must never be posted.
 */

import {
  MAX_CHARS,
  applyPolicy,
  DEFAULT_BLOCK_CATEGORIES,
  isBlocking,
  countChangedLines,
  JUDGE_TO_CONTRACT_SEVERITY,
  parseUnifiedDiffResult,
  validateReviewDocument,
  type FindingCategory,
  type PolicyThresholds,
  type PostableFinding,
  type PriorFinding,
} from '@jander99/ai-review-review-contract';
import type { DecisionClient } from '@jander99/ai-review-decisions';
import type { LlmClient } from '@jander99/ai-review-llm-clients';
import { buildReviewContext, type ContextFile } from './context';
import { judgeAll } from './judge-all';
import { ONE_SHOT_PROMPTS, proposeFindings, type ProposerPrompts } from './propose';
import { renderReview } from './render';
import { buildTriageRequest, decideTriage } from './triage';

export interface PipelineInput {
  readonly title: string;
  readonly prTitle?: string;
  readonly prBody?: string;
  readonly diff: string;
  readonly diffTruncated: boolean;
  readonly files: ReadonlyArray<ContextFile>;
  readonly repoInstructions: ReadonlyArray<ContextFile>;
  readonly taskPrompt: string;
  readonly priorFindings: ReadonlyArray<PriorFinding>;
  /** Caller-supplied context, shown to the proposer and the judge. */
  readonly artifacts?: ReadonlyArray<ContextFile>;
  readonly artifactNotes?: ReadonlyArray<string>;
}

export interface ReviewPipelineDeps {
  readonly llm: LlmClient;
  readonly decisions: DecisionClient;
  /** The review mode's prompts. Defaults to ONE_SHOT_PROMPTS. */
  readonly prompts?: ProposerPrompts;
  readonly thresholds: PolicyThresholds;
  /** Categories that block a merge. Defaults to DEFAULT_BLOCK_CATEGORIES. */
  readonly blockCategories?: ReadonlyArray<FindingCategory>;
  readonly log: (m: string) => void;
  /** Proposer output budget, reasoning included. Defaults to PROPOSER_MAX_TOKENS. */
  readonly maxOutputTokens?: number;
  /** Lowers the proposer's findings cap; the depth's own cap when unset. */
  readonly maxFindings?: number;
  /** Lines of code the judge sees either side of a finding. Only the benchmark sets it. */
  readonly contextRadius?: number;
}

export type PipelineStatus = 'ok' | 'no_findings_produced' | 'failed';

export interface ReviewPipelineResult {
  readonly status: PipelineStatus;
  readonly document: string;
  readonly triage: string;
  readonly kept: ReadonlyArray<PostableFinding>;
  readonly uncertain: ReadonlyArray<PostableFinding>;
  /** Supported findings an earlier review already posted: not reposted, but still present. */
  readonly repeated: ReadonlyArray<PostableFinding>;
  readonly counts: { kept: number; uncertain: number; dropped: number; duplicates: number; unjudged: number };
  readonly usage: { llmInputTokens: number; llmOutputTokens: number; decisionInputTokens: number };
  /** Part of the change was never shown to the proposer. */
  readonly incomplete: boolean;
  readonly failureReason: string;
}

const EMPTY_USAGE = { llmInputTokens: 0, llmOutputTokens: 0, decisionInputTokens: 0 };

function failure(reason: string, triage = '', usage = EMPTY_USAGE): ReviewPipelineResult {
  return {
    status: 'failed',
    document: '',
    triage,
    kept: [],
    uncertain: [],
    repeated: [],
    counts: { kept: 0, uncertain: 0, dropped: 0, duplicates: 0, unjudged: 0 },
    usage,
    incomplete: true,
    failureReason: reason,
  };
}

function errorKind(err: unknown): string {
  const kind = (err as { kind?: unknown })?.kind;
  return typeof kind === 'string' ? kind : 'other';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runReviewPipeline(input: PipelineInput, deps: ReviewPipelineDeps): Promise<ReviewPipelineResult> {
  const { files: diffFiles, unparsed } = parseUnifiedDiffResult(input.diff);
  if (unparsed) {
    return failure('Could not parse all file sections in the review diff');
  }
  if (diffFiles.length === 0) {
    return {
      status: 'ok',
      document: renderReview({
        title: input.title,
        triage: '',
        scope: ['No reviewable changes (the diff is empty after excluding generated files).'],
        kept: [],
        uncertain: [],
        duplicates: 0,
        depth: 'light',
        diffFiles,
        changedLines: 0,
      }),
      triage: '',
      kept: [],
      uncertain: [],
      repeated: [],
      counts: { kept: 0, uncertain: 0, dropped: 0, duplicates: 0, unjudged: 0 },
      usage: EMPTY_USAGE,
      incomplete: input.diffTruncated,
      failureReason: '',
    };
  }

  const changedLines = countChangedLines(diffFiles);
  const hasIntent = Boolean(input.prTitle || input.prBody);

  let triageRes;
  try {
    triageRes = await deps.decisions.decide(
      buildTriageRequest({ prTitle: input.prTitle, prBody: input.prBody, diff: input.diff }, deps.decisions.capabilities.maxInputTokens),
    );
  } catch (err) {
    return failure(`Decision API failed during triage: ${errorKind(err)}: ${errorMessage(err)}`);
  }
  const triage = decideTriage(triageRes, changedLines, hasIntent);
  const decisionInputTokens = triageRes.usage.inputTokens;

  const ctx = buildReviewContext(
    { diff: input.diff, diffTruncated: input.diffTruncated, files: input.files, artifacts: input.artifacts },
    deps.llm.capabilities.maxInputTokens,
  );
  const prompts = deps.prompts ?? ONE_SHOT_PROMPTS;
  const prompt = prompts.task(ctx, {
    taskPrompt: input.taskPrompt,
    repoInstructions: input.repoInstructions,
    triage,
    maxFindings: deps.maxFindings,
  });

  let proposed;
  try {
    proposed = await proposeFindings(deps.llm, prompt, diffFiles, triage.depth, deps.log, deps.maxOutputTokens, deps.maxFindings, prompts.system);
  } catch (err) {
    return failure(`LLM provider failed: ${errorKind(err)}: ${errorMessage(err)}`, triage.line);
  }
  if (proposed.status === 'invalid') {
    return {
      status: 'no_findings_produced',
      document: renderReview({
        title: input.title,
        triage: triage.line,
        scope: [`The proposer returned no valid findings (${proposed.reason}); this is not a clean pass.`],
        kept: [],
        uncertain: [],
        duplicates: 0,
        depth: triage.depth,
        diffFiles,
        changedLines,
      }),
      triage: triage.line,
      kept: [],
      uncertain: [],
      repeated: [],
      counts: { kept: 0, uncertain: 0, dropped: 0, duplicates: 0, unjudged: 0 },
      usage: { llmInputTokens: proposed.usage.inputTokens, llmOutputTokens: proposed.usage.outputTokens, decisionInputTokens },
      incomplete: true,
      failureReason: proposed.reason,
    };
  }

  const fileTexts = new Map(input.files.map((file) => [file.path, file.text]));
  const judged = await judgeAll(deps.decisions, proposed.findings, { diffFiles, fileTexts, priorFindings: input.priorFindings, artifacts: ctx.artifacts, contextRadius: deps.contextRadius });

  const usage = {
    llmInputTokens: proposed.usage.inputTokens,
    llmOutputTokens: proposed.usage.outputTokens,
    decisionInputTokens: decisionInputTokens + judged.inputTokens,
  };

  if (judged.failures.length > 0) {
    return failure(
      `Decision API failed for ${judged.failures.length} of ${proposed.findings.length} findings; not posting a partial review: ${errorMessage(judged.failures[0])}`,
      triage.line,
      usage,
    );
  }

  const kept: PostableFinding[] = [];
  const uncertain: PostableFinding[] = [];
  const repeated: PostableFinding[] = [];
  const blockCategories = deps.blockCategories ?? DEFAULT_BLOCK_CATEGORIES;
  const counts = { kept: 0, uncertain: 0, dropped: 0, duplicates: 0, unjudged: 0 };

  for (const { finding, judgement } of judged.judged) {
    if (!judgement) {
      counts.unjudged += 1;
      counts.uncertain += 1;
      uncertain.push({
        finding,
        severity: 'Suggestion',
        judgeSeverity: 'nit',
        pSupported: null,
        note: 'unjudged: too large',
        blocking: false,
      });
      continue;
    }
    const outcome = applyPolicy(judgement, deps.thresholds);
    const severity = JUDGE_TO_CONTRACT_SEVERITY[outcome.severity];
    const blocking = isBlocking(finding.category, outcome.severity, blockCategories);
    const judgedFinding = { finding, severity, judgeSeverity: outcome.severity, pSupported: judgement.pSupported };
    if (outcome.verdict === 'duplicate') {
      // Prior state is advisory only (#113): a match is counted for the
      // summary but must not change whether the finding is kept or blocks.
      counts.duplicates += 1;
    }
    // The duplicate verdict is deliberately folded back into keep/uncertain:
    // prior reviews can never change blocking or the verdict.
    const verdict = outcome.verdict === 'duplicate'
      ? (judgement.pSupported >= deps.thresholds.keep ? 'keep' : 'uncertain')
      : outcome.verdict;
    const repeatNote = outcome.duplicateOf ? `repeats prior ${outcome.duplicateOf}` : '';
    if (verdict === 'keep') {
      counts.kept += 1;
      kept.push({ ...judgedFinding, note: [blocking ? 'blocking' : '', repeatNote].filter(Boolean).join('; '), blocking });
    } else if (verdict === 'uncertain') {
      counts.uncertain += 1;
      // Not established well enough to stop a merge.
      uncertain.push({ ...judgedFinding, note: [`P(supported)=${judgement.pSupported.toFixed(2)}`, repeatNote].filter(Boolean).join('; '), blocking: false });
    } else {
      counts.dropped += 1;
    }
  }

  const document = renderReview({
    title: input.title,
    triage: triage.line,
    scope: [...ctx.notes, ...(input.artifactNotes ?? [])],
    kept,
    uncertain,
    duplicates: counts.duplicates,
    depth: triage.depth,
    diffFiles,
    changedLines,
  });

  const validated = validateReviewDocument(document);
  if (!validated.valid) {
    deps.log(`rendered review rejected by validation:\n${document}`);
    return failure(`internal: rendered review failed validation: ${validated.reason}`, triage.line, usage);
  }
  if (document.length > MAX_CHARS) {
    return failure(`internal: rendered review exceeds ${MAX_CHARS} chars`, triage.line, usage);
  }

  return { status: 'ok', document, triage: triage.line, kept, uncertain, repeated, counts, usage, incomplete: ctx.diffTruncated, failureReason: '' };
}
