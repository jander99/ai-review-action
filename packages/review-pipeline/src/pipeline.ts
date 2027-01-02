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
  JUDGE_TO_CONTRACT_SEVERITY,
  parseUnifiedDiffResult,
  validateReviewDocument,
  type FindingCategory,
  type PolicyThresholds,
  type PostableFinding,
  type PriorFinding,
  type ProposedFinding,
} from '@jander99/ai-review-review-contract';
import type { DecisionClient } from '@jander99/ai-review-decisions';
import { buildReviewContext, type ContextFile } from './context';
import { coverageOf, isPartial, withRead, type ChangedFile } from './coverage';
import { judgeAll } from './judge-all';
import { runPool } from './pool';
import { proposeFindings, type ProposeOutcome, type ProposerClient, type ProposerPrompts } from './propose';
import { mergeSameFindings } from './same-finding';

/** Proposer requests in flight at once when several reviews run. */
const REVIEW_CONCURRENCY = 3;
import { renderReview } from './render';
import { buildTriageRequest, decideTriage } from './triage';

export interface PipelineInput {
  readonly title: string;
  readonly prTitle?: string;
  readonly prBody?: string;
  /** The part of the change the proposer may be shown. */
  readonly diff: string;
  readonly diffTruncated: boolean;
  /** The whole change, when `diff` was cut. A finding may be on any file in it. */
  readonly fullDiff?: string;
  /** Every changed file; those in the diff when unset. */
  readonly changedFiles?: ReadonlyArray<ChangedFile>;
  /** Reads a changed file that is not in `files`, for the judge. */
  readonly readFile?: (path: string) => string | undefined;
  readonly files: ReadonlyArray<ContextFile>;
  readonly repoInstructions: ReadonlyArray<ContextFile>;
  /** The code review's focus. */
  readonly taskPrompt: string;
  /** Further reviews of the same change, each with its own proposer request. */
  readonly extraReviews?: ReadonlyArray<{ readonly name: string; readonly taskPrompt: string }>;
  readonly priorFindings: ReadonlyArray<PriorFinding>;
  /** Caller-supplied context, shown to the proposer and the judge. */
  readonly artifacts?: ReadonlyArray<ContextFile>;
  readonly artifactNotes?: ReadonlyArray<string>;
}

export interface ReviewPipelineDeps {
  readonly llm: ProposerClient;
  readonly decisions: DecisionClient;
  readonly prompts: ProposerPrompts;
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
  const { files: diffFiles, unparsed } = parseUnifiedDiffResult(input.fullDiff ?? input.diff);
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
        coverage: coverageOf(diffFiles, input.diff, input.changedFiles),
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

  const { changedLines } = coverageOf(diffFiles, input.diff, input.changedFiles);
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

  const built = buildReviewContext(
    { diff: input.diff, diffTruncated: input.diffTruncated, files: input.files, artifacts: input.artifacts },
    deps.llm.capabilities.maxInputTokens,
  );
  const sent = coverageOf(diffFiles, built.diff, input.changedFiles);
  const ctx = { ...built, coverage: sent };
  const change = { files: diffFiles, shownDiff: built.diff, coverage: sent };
  const reviews = [{ name: 'code', taskPrompt: input.taskPrompt }, ...(input.extraReviews ?? [])];
  /** Names the review in a message, when there is more than one. */
  const of = (i: number) => (reviews.length > 1 ? ` (${reviews[i].name} review)` : '');
  const settled = await runPool(reviews, REVIEW_CONCURRENCY, ({ taskPrompt }) => {
    const prompt = deps.prompts.task(ctx, { taskPrompt, repoInstructions: input.repoInstructions, triage, maxFindings: deps.maxFindings });
    return proposeFindings(deps.llm, { system: deps.prompts.system(ctx), prompt }, change, triage.depth, deps.log, deps.maxOutputTokens, deps.maxFindings);
  });
  const outcomes: ProposeOutcome[] = [];
  for (const [i, s] of settled.entries()) {
    if (!s.ok) return failure(`LLM provider failed${of(i)}: ${errorKind(s.error)}: ${errorMessage(s.error)}`, triage.line);
    outcomes.push(s.value);
  }
  const coverage = withRead(sent, outcomes.map((o) => (o.status === 'ok' ? o.read : [])));
  const incomplete = isPartial(coverage) || (input.fullDiff === undefined && input.diffTruncated);
  // The review names only the first few.
  if (isPartial(coverage)) deps.log(`diff not fully read by the model: ${coverage.files.filter((f) => f.shown !== 'all').map((f) => JSON.stringify(f.path)).join(', ')}`);
  const llmUsage = {
    llmInputTokens: outcomes.reduce((n, o) => n + o.usage.inputTokens, 0),
    llmOutputTokens: outcomes.reduce((n, o) => n + o.usage.outputTokens, 0),
  };
  const proposed: ProposedFinding[] = [];
  /** The review each finding came from. */
  const source = new Map<ProposedFinding, string>();
  let invalid = '';
  for (const [i, outcome] of outcomes.entries()) {
    if (outcome.status === 'invalid') invalid ||= `${outcome.reason}${of(i)}`;
    else for (const finding of outcome.findings) {
      proposed.push(finding);
      source.set(finding, reviews[i].name);
    }
  }
  // One review without an answer leaves the change partly unreviewed, so none is posted.
  if (invalid) {
    return {
      status: 'no_findings_produced',
      document: renderReview({
        title: input.title,
        triage: triage.line,
        scope: [`The proposer returned no valid findings (${invalid}); this is not a clean pass.`],
        kept: [],
        uncertain: [],
        duplicates: 0,
        depth: triage.depth,
        coverage,
      }),
      triage: triage.line,
      kept: [],
      uncertain: [],
      repeated: [],
      counts: { kept: 0, uncertain: 0, dropped: 0, duplicates: 0, unjudged: 0 },
      usage: { ...llmUsage, decisionInputTokens },
      incomplete: true,
      failureReason: invalid,
    };
  }

  const fileTexts = new Map(input.files.map((file) => [file.path, file.text]));
  for (const { file } of proposed) {
    const text = fileTexts.has(file) ? undefined : input.readFile?.(file);
    if (text !== undefined) fileTexts.set(file, text);
  }
  const judged = await judgeAll(deps.decisions, proposed, { diffFiles, fileTexts, priorFindings: input.priorFindings, artifacts: ctx.artifacts, contextRadius: deps.contextRadius });

  const usage = {
    ...llmUsage,
    decisionInputTokens: decisionInputTokens + judged.inputTokens,
  };

  if (judged.failures.length > 0) {
    return failure(
      `Decision API failed for ${judged.failures.length} of ${proposed.length} findings; not posting a partial review: ${errorMessage(judged.failures[0])}`,
      triage.line,
      usage,
    );
  }

  let kept: PostableFinding[] = [];
  let uncertain: PostableFinding[] = [];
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

  if (reviews.length > 1) {
    const reviewed = (list: ReadonlyArray<PostableFinding>, isKept: boolean) =>
      list.map((posted) => ({ review: source.get(posted.finding) as string, kept: isKept, posted }));
    const same = await mergeSameFindings(deps.decisions, [...reviewed(kept, true), ...reviewed(uncertain, false)], deps.log);
    kept = same.findings.filter((f) => f.kept).map((f) => f.posted);
    uncertain = same.findings.filter((f) => !f.kept).map((f) => f.posted);
    counts.kept = kept.length;
    counts.uncertain = uncertain.length;
    usage.decisionInputTokens += same.inputTokens;
    if (same.merged > 0) deps.log(`merged ${same.merged} findings reported by more than one review`);
  }

  const document = renderReview({
    title: input.title,
    triage: triage.line,
    scope: [...(reviews.length > 1 ? [`Reviews: ${reviews.map((r) => r.name).join(', ')}.`] : []), ...ctx.notes, ...(input.artifactNotes ?? [])],
    kept,
    uncertain,
    duplicates: counts.duplicates,
    depth: triage.depth,
    coverage,
  });

  const validated = validateReviewDocument(document);
  if (!validated.valid) {
    deps.log(`rendered review rejected by validation:\n${document}`);
    return failure(`internal: rendered review failed validation: ${validated.reason}`, triage.line, usage);
  }
  if (document.length > MAX_CHARS) {
    return failure(`internal: rendered review exceeds ${MAX_CHARS} chars`, triage.line, usage);
  }

  return { status: 'ok', document, triage: triage.line, kept, uncertain, repeated, counts, usage, incomplete, failureReason: '' };
}
