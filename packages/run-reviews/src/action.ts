import * as core from '@actions/core';
import { parseLlmProvider } from '@jander99/ai-review-agentic-review';
import { parseBlockCategories } from '@jander99/ai-review-review-contract';
import { DEFAULT_THRESHOLDS, parseReviewMode, runReviews, type RunReviewsOptions, type RunReviewsResult } from './main';
import { parseReviewTypes } from './review-types';

function optional(input: string, fallback: number): number {
  const raw = core.getInput(input) || `${fallback}`;
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`${input} must be a number (received '${raw}')`);
  }
  return value;
}

function positiveInteger(input: string): number | undefined {
  const raw = core.getInput(input).trim();
  if (!raw) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${input} must be a positive whole number (received '${raw}')`);
  }
  return value;
}

function buildOptionsFromCore(): RunReviewsOptions {
  const effort = core.getInput('llm-reasoning-effort').trim();
  const timeoutSeconds = positiveInteger('llm-timeout-seconds');
  return {
    prompts: core.getInput('prompts') || undefined,
    reviewTypes: parseReviewTypes(core.getInput('review-type')),
    reviewMode: parseReviewMode(core.getInput('review-mode')),
    llm: {
      provider: parseLlmProvider(core.getInput('llm-provider')),
      config: {
        apiKey: core.getInput('llm-api-key', { required: true }),
        baseUrl: core.getInput('llm-base-url') || undefined,
        model: core.getInput('llm-model', { required: true }),
        timeoutMs: timeoutSeconds === undefined ? undefined : timeoutSeconds * 1000,
        options: effort && effort !== 'default' ? { reasoningEffort: effort } : undefined,
      },
    },
    decision: {
      provider: core.getInput('decision-provider', { required: true }),
      config: {
        apiKey: core.getInput('decision-api-key', { required: true }),
        baseUrl: core.getInput('decision-base-url') || undefined,
        model: core.getInput('decision-model', { required: true }),
      },
    },
    thresholds: {
      keep: optional('keep-threshold', DEFAULT_THRESHOLDS.keep),
      drop: optional('drop-threshold', DEFAULT_THRESHOLDS.drop),
      severity: optional('severity-threshold', DEFAULT_THRESHOLDS.severity),
    },
    blockCategories: parseBlockCategories(core.getInput('block-categories')),
    maxOutputTokens: positiveInteger('llm-max-output-tokens'),
    verdictPath: core.getInput('verdict-path') || undefined,
    contextPaths: core.getInput('context-paths') || undefined,
    contextPerFileChars: positiveInteger('context-per-file-chars'),
    contextMaxChars: positiveInteger('context-max-chars'),
    githubToken: core.getInput('github-token') || process.env.GITHUB_TOKEN,
  };
}

function writeOutputs(result: RunReviewsResult): void {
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
  // `failure-reason` is the single canonical failure output, regardless of
  // which stage produced the failure.
  core.setOutput('failure-reason', result.failureReason);
  if (result.status === 'failed') {
    core.setFailed(result.failureReason || 'Review failed');
  }
}

async function run(): Promise<void> {
  const options = buildOptionsFromCore();
  // Never let keys reach the log, even if they appear in an error message.
  core.setSecret(options.llm.config.apiKey);
  core.setSecret(options.decision.config.apiKey);
  const result = await runReviews(options);
  writeOutputs(result);
}

// Standalone action entrypoint. This file is the leaf action's
// `dist/main.cjs` entrypoint; it MUST stay gated on `require.main ===
// module` so importing the package from the root bundle (which esbuild
// flattens into a single file) does not trigger this IIFE.
if (require.main === module) {
  run().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    // Emit the canonical failure output before failing the step.
    core.setOutput('failure-reason', `run-reviews failed: ${message}`);
    core.setFailed(`run-reviews failed: ${message}`);
  });
}
