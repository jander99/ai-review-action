/**
 * Root-action orchestration: read inputs, run the review, publish it.
 *
 * One module so the two entrypoints (`main.ts` for the bundle, `action-entry.ts`
 * for the leaf action) stay thin wrappers with only their own
 * `require.main === module` guard. Everything dispatchable lives in
 * `runWithDeps`, which takes its dependencies as an argument so tests can stub
 * them without touching the network.
 */

import * as core from '@actions/core';
import { context } from '@actions/github';
import {
  DEFAULT_THRESHOLDS,
  parseBlockCategories,
  renderProvenanceFooter,
  validateThresholds,
  verdictConclusion,
  type PolicyThresholds,
} from '@jander99/ai-review-review-contract';
import { listDecisionProviders } from '@jander99/ai-review-decisions';
import { postCheckRun, type PostCheckRunOptions, type PostCheckRunResult } from '@jander99/ai-review-post-check-run';
import { postErrorComment, type PostErrorCommentOptions, type PostErrorCommentResult } from '@jander99/ai-review-post-error-comment';
import { postReview, type PostReviewOptions, type PostReviewResult, type ReviewEvent } from '@jander99/ai-review-post-comment';
import { parseLlmProvider, parseReviewMode, parseReviewTypes, runReviews, type RunReviewsOptions, type RunReviewsResult } from '@jander99/ai-review-run-reviews';

export { runReviews, postReview, postCheckRun, postErrorComment };

const DEFAULT_MAX_COMMENT_CHARS = 65_000;
const REVIEW_EVENTS: ReadonlyArray<ReviewEvent> = ['COMMENT', 'REQUEST_CHANGES', 'APPROVE'];

export interface RunDeps {
  runReviews(options: RunReviewsOptions): Promise<RunReviewsResult>;
  postReview(
    options: PostReviewOptions,
    ctx: { owner: string; repo: string; pullNumber: number },
  ): Promise<PostReviewResult>;
  postCheckRun(options: PostCheckRunOptions): Promise<PostCheckRunResult>;
  postErrorComment(
    options: PostErrorCommentOptions,
    ctx: { owner: string; repo: string; issueNumber: number },
  ): Promise<PostErrorCommentResult>;
}

export const runDeps: RunDeps = { runReviews, postReview, postCheckRun, postErrorComment };

function requiredInput(name: string): string {
  const value = core.getInput(name);
  if (!value) {
    throw new Error(`missing required input: ${name}`);
  }
  return value;
}

function numberInput(name: string, fallback: number): number {
  const raw = core.getInput(name).trim();
  if (!raw) {
    return fallback;
  }
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`${name} must be a number (received '${raw}')`);
  }
  return value;
}

/** A positive whole number, or undefined when the input is empty. */
function positiveIntegerInput(name: string): number | undefined {
  const raw = core.getInput(name).trim();
  if (!raw) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive whole number (received '${raw}')`);
  }
  return value;
}

function secondsInput(name: string): number | undefined {
  const seconds = positiveIntegerInput(name);
  return seconds === undefined ? undefined : seconds * 1000;
}

/** LLM adapter options from inputs; only set keys are passed. */
function llmOptionsInput(): Record<string, unknown> | undefined {
  const effort = core.getInput('llm-reasoning-effort').trim();
  return effort && effort !== 'default' ? { reasoningEffort: effort } : undefined;
}

function booleanInput(name: string, fallback: boolean): boolean {
  const raw = core.getInput(name).trim().toLowerCase();
  if (!raw) {
    return fallback;
  }
  if (['true', '1', 'yes'].includes(raw)) return true;
  if (['false', '0', 'no'].includes(raw)) return false;
  throw new Error(`Input does not meet boolean specification for '${name}': '${raw}'. Expected true|false.`);
}

const CHECK_CONCLUSION_OVERRIDES = ['action_required', 'cancelled', 'failure', 'neutral', 'success', 'skipped', 'stale', 'timed_out'];

const FAILURE_POLICIES = ['fail-closed', 'fail-open'] as const;
type FailurePolicy = typeof FAILURE_POLICIES[number];

function failurePolicyInput(): FailurePolicy {
  const raw = core.getInput('failure-policy').trim().toLowerCase() || 'fail-closed';
  const policy = FAILURE_POLICIES.find((candidate) => candidate === raw);
  if (!policy) {
    throw new Error(`failure-policy must be one of ${FAILURE_POLICIES.join(', ')} (received '${raw}')`);
  }
  return policy;
}

/** Rejected here: an unknown value would otherwise publish as `neutral`, which passes a gate. */
function checkConclusionInput(): void {
  const raw = core.getInput('check-conclusion').trim();
  if (raw && !CHECK_CONCLUSION_OVERRIDES.includes(raw)) {
    throw new Error(`check-conclusion must be empty or one of: ${CHECK_CONCLUSION_OVERRIDES.join(', ')} (received '${raw}')`);
  }
}

function reviewEventInput(): ReviewEvent {
  const raw = (core.getInput('review-event') || 'COMMENT').trim().toUpperCase();
  const event = REVIEW_EVENTS.find((candidate) => candidate === raw);
  if (!event) {
    throw new Error(`review-event must be one of ${REVIEW_EVENTS.join(', ')} (received '${raw}')`);
  }
  return event;
}

function providerInput(name: string, known: ReadonlyArray<string>): string {
  const value = requiredInput(name);
  if (!known.includes(value)) {
    throw new Error(`${name} must be one of: ${known.join(', ')} (received '${value}')`);
  }
  return value;
}

/**
 * Every input the action reads, typed. Throws with the offending input's name
 * in the message so a workflow author can find it without reading this file.
 */
export function readActionInputs(): RunReviewsOptions & { reviewEvent: ReviewEvent } {
  const thresholds: PolicyThresholds = {
      keep: numberInput('keep-threshold', DEFAULT_THRESHOLDS.keep),
      drop: numberInput('drop-threshold', DEFAULT_THRESHOLDS.drop),
      severity: numberInput('severity-threshold', DEFAULT_THRESHOLDS.severity),
  };
  validateThresholds(thresholds);
  checkConclusionInput();
  failurePolicyInput();

  return {
    prompts: core.getInput('prompts') || undefined,
    reviewTypes: parseReviewTypes(core.getInput('review-type')),
    reviewMode: parseReviewMode(core.getInput('review-mode')),
    llm: {
      provider: parseLlmProvider(core.getInput('llm-provider')),
      config: {
        baseUrl: core.getInput('llm-base-url') || undefined,
        apiKey: requiredInput('llm-api-key'),
        model: requiredInput('llm-model'),
        timeoutMs: secondsInput('llm-timeout-seconds'),
        options: llmOptionsInput(),
      },
    },
    decision: {
      provider: providerInput('decision-provider', listDecisionProviders()),
      config: {
        baseUrl: core.getInput('decision-base-url') || undefined,
        apiKey: requiredInput('decision-api-key'),
        model: requiredInput('decision-model'),
      },
    },
    thresholds,
    blockCategories: parseBlockCategories(core.getInput('block-categories')),
    maxOutputTokens: positiveIntegerInput('llm-max-output-tokens'),
    githubToken: core.getInput('github-token') || process.env.GITHUB_TOKEN || undefined,
    verdictPath: core.getInput('verdict-path') || undefined,
    contextPaths: core.getInput('context-paths') || undefined,
    contextPerFileChars: positiveIntegerInput('context-per-file-chars'),
    contextMaxChars: positiveIntegerInput('context-max-chars'),
    priorReviews: booleanInput('prior-reviews', false),
    reviewEvent: reviewEventInput(),
  };
}

interface PublishContext {
  readonly eventName: string;
  readonly owner: string;
  readonly repo: string;
  readonly issueNumber: number;
  readonly pullNumber: number;
  readonly githubToken: string;
  readonly maxCommentChars: number;
  readonly postComment: boolean;
  readonly postCheckRun: boolean;
  readonly checkName: string;
  readonly checkConclusion: string;
  readonly checkDetailsUrl: string;
  /** The commit the check run is attached to. */
  readonly headSha: string;
  /** Anything but an explicit fail-open is closed, including an invalid value. */
  readonly failClosed: boolean;
}

function publishContext(githubToken: string): PublishContext {
  const issueNumber = context.issue.number;
  return {
    eventName: process.env.GITHUB_EVENT_NAME || '',
    owner: context.repo.owner,
    repo: context.repo.repo,
    issueNumber,
    pullNumber: issueNumber,
    githubToken,
    maxCommentChars: numberInput('max-comment-chars', DEFAULT_MAX_COMMENT_CHARS),
    postComment: booleanInput('post-comment', true),
    postCheckRun: booleanInput('post-check-run', true),
    checkName: core.getInput('check-name') || 'ai-review',
    checkConclusion: core.getInput('check-conclusion').trim(),
    checkDetailsUrl: core.getInput('check-details-url') || 'https://github.com',
    // On a PR, GITHUB_SHA is the throwaway merge commit; the check must sit
    // on the head commit to show up on the pull request.
    headSha:
      (process.env.GITHUB_EVENT_NAME === 'pull_request' && context.payload.pull_request?.head?.sha) ||
      process.env.GITHUB_SHA ||
      '',
    failClosed: core.getInput('failure-policy').trim().toLowerCase() !== 'fail-open',
  };
}

const MISSING_TOKEN_WARNING =
  'github-token is not available; review and error comments/check-runs will not be published. Pass github-token: ${{ github.token }} to the action.';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Add the text to the workflow run's page. It needs no token, so it also works
 * where nothing else can be published, such as fork pull requests. A workflow
 * that turned both kinds of publishing off wants outputs only.
 */
async function writeJobSummary(markdown: string, ctx: PublishContext): Promise<void> {
  if (!markdown || !process.env.GITHUB_STEP_SUMMARY || !(ctx.postComment || ctx.postCheckRun)) return;
  try {
    await core.summary.addRaw(markdown, true).write();
  } catch (error) {
    core.warning(`Job summary was not written: ${errorMessage(error)}`);
  }
}

/**
 * Post a failure as a check run and, on a PR, an error comment. Each is
 * attempted on its own: one failing must not cost the other.
 */
async function publishError(reason: string, deps: RunDeps, ctx: PublishContext, failClosed: boolean): Promise<void> {
  core.setOutput('comment-url', '');
  core.setOutput('check-run-url', '');
  await writeJobSummary(`# AI review failed\n\n${reason}\n`, ctx);
  if (!ctx.githubToken) {
    core.warning(MISSING_TOKEN_WARNING);
    return;
  }
  if (ctx.postCheckRun) {
    try {
      const result = await deps.postCheckRun({
        token: ctx.githubToken,
        review: reason,
        name: ctx.checkName,
        conclusion: failClosed ? 'failure' : 'neutral',
        detailsUrl: ctx.checkDetailsUrl,
        headSha: ctx.headSha,
        owner: ctx.owner,
        repo: ctx.repo,
      });
      reportCheckRun(result);
    } catch (error) {
      core.warning(`Failure check run was not published: ${errorMessage(error)}`);
    }
  }
  if (ctx.eventName === 'pull_request' && ctx.postComment) {
    try {
      const result = await deps.postErrorComment(
        {
          token: ctx.githubToken,
          reason,
          postComment: ctx.postComment,
          maxChars: ctx.maxCommentChars,
          title: 'AI review failed.',
        },
        { owner: ctx.owner, repo: ctx.repo, issueNumber: ctx.issueNumber },
      );
      core.setOutput('comment-url', result.commentUrl);
    } catch (error) {
      core.warning(`Failure comment was not published: ${errorMessage(error)}`);
    }
  }
}

/**
 * The one way a review that did not complete ends: reported, with no verdict,
 * and the job failed unless the workflow chose fail-open.
 */
async function reportFailure(reason: string, deps: RunDeps, ctx: PublishContext, failClosed = ctx.failClosed): Promise<void> {
  core.setOutput('failure-reason', reason);
  core.setOutput('verdict', '');
  await publishError(reason, deps, ctx, failClosed);
  if (failClosed) {
    core.setFailed(reason);
  } else {
    core.warning(reason);
  }
}

/** Expose the check run URL; a publication problem is warned about here. */
function reportCheckRun(result: PostCheckRunResult): void {
  if (result.error) {
    core.warning(`Check run was not published (does the token have checks: write?): ${result.error}`);
  }
  core.setOutput('check-run-url', result.checkRunUrl);
}

function writeReviewOutputs(result: RunReviewsResult): void {
  core.setOutput('review', result.review);
  core.setOutput('verdict', result.verdict ? JSON.stringify(result.verdict) : '');
  core.setOutput('triage', result.triage);
  core.setOutput('review-output-path', result.reviewOutputPath);
  core.setOutput('findings-kept', result.counts.kept);
  core.setOutput('findings-uncertain', result.counts.uncertain);
  core.setOutput('findings-dropped', result.counts.dropped);
  core.setOutput(
    'tokens',
    JSON.stringify({
      llmInput: result.usage.llmInputTokens,
      llmOutput: result.usage.llmOutputTokens,
      decisionInput: result.usage.decisionInputTokens,
    }),
  );
  core.setOutput('failure-reason', result.failureReason);
}

/** Publish a successful review: the job summary, a check run, and an inline review on a PR. */
async function publishReview(
  result: RunReviewsResult,
  reviewEvent: ReviewEvent,
  deps: RunDeps,
  ctx: PublishContext,
): Promise<void> {
  core.setOutput('comment-url', '');
  core.setOutput('check-run-url', '');
  await writeJobSummary(result.review, ctx);
  if (result.status === 'ok' && result.incomplete) {
    core.warning('Partial review: the change was too large to show the model in full. The Scope section lists the files it did not see.');
  }
  if (!ctx.githubToken) {
    core.warning(MISSING_TOKEN_WARNING);
    return;
  }
  if (ctx.eventName === 'pull_request') {
    const review = await deps.postReview(
      {
        token: ctx.githubToken,
        postComment: ctx.postComment,
        body: result.review,
        findings: result.kept,
        diff: result.diff,
        commitSha: result.headSha,
        // Only a completed review may approve or request changes.
        event: result.status === 'ok' ? reviewEvent : 'COMMENT',
        maxChars: ctx.maxCommentChars,
        // Appended after truncation by post-comment, so it always survives.
        footer: result.verdict?.provenance ? renderProvenanceFooter(result.verdict.provenance) : '',
        // Cleanup is best effort: a failure warns and never changes the verdict.
        onWarning: (message: string) => core.warning(message),
      },
      { owner: ctx.owner, repo: ctx.repo, pullNumber: ctx.pullNumber },
    );
    core.setOutput('comment-url', review.reviewUrl);
  }
  if (ctx.postCheckRun) {
    const check = await deps.postCheckRun({
      token: ctx.githubToken,
      review: result.review,
      name: ctx.checkName,
      // An override never turns a review that produced nothing into success.
      conclusion:
        result.status === 'no_findings_produced'
          ? 'neutral'
          : ctx.checkConclusion || verdictConclusion(result.verdict?.verdict ?? null),
      detailsUrl: ctx.checkDetailsUrl,
      headSha: ctx.eventName === 'pull_request' ? result.headSha : ctx.headSha,
      owner: ctx.owner,
      repo: ctx.repo,
    });
    reportCheckRun(check);
    // A missing permission only warns: no check exists, so a required one
    // stays unmet. Any other error may leave an earlier attempt's result
    // standing, so it counts as a failure.
    if (check.error && !check.permissionDenied) {
      throw new Error(`check run was not published: ${check.error}`);
    }
  }
}

export async function runWithDeps(deps: RunDeps): Promise<void> {
  const githubToken = core.getInput('github-token') || process.env.GITHUB_TOKEN || '';
  if (!githubToken) {
    core.warning(MISSING_TOKEN_WARNING);
  }
  const ctx = publishContext(githubToken);

  // Keys are secrets the moment they are read; register them before any
  // error message could carry them into the log.
  const llmApiKey = core.getInput('llm-api-key');
  const decisionApiKey = core.getInput('decision-api-key');
  if (llmApiKey) core.setSecret(llmApiKey);
  if (decisionApiKey) core.setSecret(decisionApiKey);

  let inputs: ReturnType<typeof readActionInputs>;
  try {
    inputs = readActionInputs();
  } catch (error) {
    // A misconfigured workflow fails whatever the policy says.
    await reportFailure(errorMessage(error), deps, ctx, true);
    return;
  }
  const { reviewEvent, ...reviewOptions } = inputs;

  let result: RunReviewsResult;
  try {
    result = await deps.runReviews(reviewOptions);
  } catch (error) {
    await reportFailure(`Review failed: ${errorMessage(error)}`, deps, ctx);
    return;
  }
  writeReviewOutputs(result);

  if (result.status === 'failed') {
    await reportFailure(result.failureReason || 'Review failed', deps, ctx);
    return;
  }

  if (result.status === 'no_findings_produced') {
    const reason = `No findings produced: ${result.failureReason || 'the proposer returned no valid findings'}`;
    if (ctx.failClosed) {
      await reportFailure(reason, deps, ctx);
      return;
    }
    core.warning(reason);
  }

  try {
    await publishReview(result, reviewEvent, deps, ctx);
  } catch (error) {
    await reportFailure(`Publishing the review failed: ${errorMessage(error)}`, deps, ctx);
  }
}

export async function run(): Promise<void> {
  try {
    await runWithDeps(runDeps);
  } catch (error) {
    const reason = `Root action failed: ${errorMessage(error)}`;
    // Final backstop: a throw outside runWithDeps's own handling still
    // reaches the PR as a failing check run and an error comment.
    try {
      const token = core.getInput('github-token') || process.env.GITHUB_TOKEN || '';
      await reportFailure(reason, runDeps, publishContext(token));
    } catch {
      // The context itself could not be read; setFailed is what is left.
      core.setFailed(reason);
    }
  }
}
