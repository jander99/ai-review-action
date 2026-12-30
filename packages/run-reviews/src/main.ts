/**
 * `runReviews`: the action's review step on the decision-API pipeline.
 *
 * Gathers the event, diff, file context and base-branch instructions, then
 * delegates all judgement to `runReviewPipeline`. Everything here is I/O and
 * wiring; the pipeline stays pure.
 */

import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  DEFAULT_BLOCK_CATEGORIES,
  DEFAULT_THRESHOLDS,
  buildVerdict,
  parseUnifiedDiff,
  validateThresholds,
  type FindingCategory,
  type PolicyThresholds,
  type PostableFinding,
  type PriorFinding,
  type ProviderConfig,
  type ReviewVerdict,
} from '@jander99/ai-review-review-contract';
import { createDecisionClient, type DecisionClient } from '@jander99/ai-review-decisions';
import { createLlmClient, DEFAULT_TIMEOUT_MS, type LlmClient } from '@jander99/ai-review-llm-clients';
import { agenticClients, repoView, rewriting, type runAgent } from '@jander99/ai-review-agentic-review';
import { fetchPriorReviews } from '@jander99/ai-review-previous-reviews';
import {
  ONE_SHOT_PROMPTS,
  runReviewPipeline,
  type ContextFile,
  type PipelineStatus,
  type ReviewPipelineResult,
} from '@jander99/ai-review-review-pipeline';
import { readContextArtifacts } from './context-artifacts';
import { getEventContext, titleOrRefForHeading } from './event-context';
import { parsePrompts } from './prompt-composer';
import { BASE_REVIEW_TYPE, REVIEW_TYPE_DIR, resolveReviewTypes, type ReviewType } from './review-types';
import type { EventContext } from './types';

export { DEFAULT_THRESHOLDS };
export { titleOrRefForHeading };

/** Hex sha256 of a string or buffer: the only identity used in provenance. */
function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * sha256 of the running bundle. `GITHUB_ACTION_REF` is a moving tag, so this
 * is what actually identifies the code that produced a verdict.
 */
function bundleHash(): string {
  try {
    const entry = process.argv[1];
    return entry ? sha256(fs.readFileSync(entry)) : '';
  } catch {
    return '';
  }
}

/** Excludes for the diff the reviewer (and the pipeline) sees: generated bundles are not reviewable. */
export const REVIEW_DIFF_EXCLUDE_PATHSPECS: ReadonlyArray<string> = [
  ':(exclude)dist/**',
  ':(exclude)packages/*/dist*/**',
];

export const REVIEW_DIFF_MAX_BYTES = 200_000;

export const REVIEW_MODES = ['one-shot', 'agentic'] as const;
export type ReviewMode = typeof REVIEW_MODES[number];

export function parseReviewMode(raw: string): ReviewMode {
  const value = raw.trim().toLowerCase() || 'one-shot';
  const mode = REVIEW_MODES.find((m) => m === value);
  if (!mode) throw new Error(`review-mode must be one of ${REVIEW_MODES.join(', ')} (received '${raw}')`);
  return mode;
}

/** Instruction files read from the base commit, most specific first. */
export const REPO_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md'] as const;
export const REPO_INSTRUCTION_MAX_CHARS = 32_000;
/** Per-file cap for head file text handed to the proposer. */
export const CONTEXT_FILE_MAX_BYTES = 1_000_000;

/**
 * The filtered diff for this event. An empty diff is a real state (nothing to
 * review), so no placeholder is invented; a failing `git diff` throws instead
 * of masquerading as one.
 */
export function computeReviewDiff(ctx: EventContext, workingDir: string): { diff: string; truncated: boolean } {
  const range = resolveDiffRange(ctx, workingDir);
  if (!range) {
    return { diff: '', truncated: false };
  }
  const result = spawnSync('git', ['-C', workingDir, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', range, '--', ...REVIEW_DIFF_EXCLUDE_PATHSPECS], {
    encoding: 'utf8',
    maxBuffer: REVIEW_DIFF_MAX_BYTES * 2,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15_000,
  });
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const overflowed = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS';
  if (overflowed) {
    // Too large to buffer: review the leading part rather than nothing.
    return { diff: stdout.slice(0, REVIEW_DIFF_MAX_BYTES), truncated: true };
  }
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? String(result.stderr ?? '').trim();
    throw new Error(`git diff ${range} failed${detail ? `: ${detail}` : ''}. Is the base commit fetched (fetch-depth: 0)?`);
  }
  if (!stdout.trim()) {
    return { diff: '', truncated: false };
  }
  if (stdout.length <= REVIEW_DIFF_MAX_BYTES) {
    return { diff: stdout, truncated: false };
  }
  return { diff: stdout.slice(0, REVIEW_DIFF_MAX_BYTES), truncated: true };
}

function resolveDiffRange(ctx: EventContext, workingDir: string): string | null {
  if (ctx.eventName === 'pull_request') {
    if (!ctx.baseSha || !ctx.headSha) {
      throw new Error('Pull request base and head SHAs are required to compute the review diff');
    }
    // Match the pull request's changes: merge base → PR head, not base tip → head.
    return `${ctx.baseSha}...${ctx.headSha}`;
  }
  if (ctx.eventName === 'push') {
    return ctx.before && ctx.after ? `${ctx.before}..${ctx.after}` : null;
  }
  const probe = spawnSync('git', ['-C', workingDir, 'rev-parse', '--verify', '--quiet', 'HEAD~1'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5_000,
  });
  return probe.status === 0 ? 'HEAD~1..HEAD' : null;
}

/**
 * Instruction files as of the base commit. Reading them from the head would
 * let a PR rewrite the rules it is reviewed under.
 */
export function readBaseInstructions(workingDir: string, baseSha: string | undefined): ContextFile[] {
  if (!baseSha) {
    return [];
  }
  const files: ContextFile[] = [];
  for (const file of REPO_INSTRUCTION_FILES) {
    const result = spawnSync('git', ['-C', workingDir, 'show', `${baseSha}:${file}`], {
      encoding: 'utf8',
      maxBuffer: REPO_INSTRUCTION_MAX_CHARS * 8,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
    });
    if (result.status !== 0 || typeof result.stdout !== 'string' || !result.stdout.trim()) {
      continue;
    }
    files.push({ path: file, text: result.stdout.slice(0, REPO_INSTRUCTION_MAX_CHARS) });
  }
  return files;
}

function readHeadFiles(workingDir: string, head: string, diff: string): ContextFile[] {
  const files: ContextFile[] = [];
  const opts: SpawnSyncOptionsWithStringEncoding = {
    encoding: 'utf8',
    maxBuffer: CONTEXT_FILE_MAX_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5_000,
  };
  for (const file of parseUnifiedDiff(diff)) {
    if (file.status === 'deleted' || REPO_INSTRUCTION_FILES.includes(file.path as (typeof REPO_INSTRUCTION_FILES)[number])) {
      // Instruction files are supplied from the base commit, never the head.
      continue;
    }
    // The checkout can be a synthetic merge or a dirty worktree. Read only
    // regular-file blobs from the reviewed tree; never dereference links.
    const entry = spawnSync('git', ['-C', workingDir, '--literal-pathspecs', 'ls-tree', '-z', '-l', head, '--', file.path], opts);
    if (entry.status !== 0) continue;
    const blob = /^100(?:644|755) blob ([0-9a-f]+) +(\d+)\t/.exec(entry.stdout);
    if (!blob || entry.stdout.slice(blob[0].length) !== `${file.path}\0` || Number(blob[2]) > CONTEXT_FILE_MAX_BYTES) continue;

    const result = spawnSync('git', ['-C', workingDir, 'cat-file', 'blob', blob[1]], opts);
    if (result.status === 0 && !result.stdout.includes('\0')) {
      files.push({ path: file.path, text: result.stdout });
    }
  }
  return files;
}

/**
 * What an agentic review may not look up: the generated files left out of the
 * diff, and instruction files, which count only as the base commit has them.
 */
function hiddenFromLookups(file: string): boolean {
  return /^(?:dist\/|packages\/[^/]+\/dist[^/]*\/)/.test(file) || file.startsWith(`${REVIEW_TYPE_DIR}/`) || REPO_INSTRUCTION_FILES.includes(file as (typeof REPO_INSTRUCTION_FILES)[number]);
}

export interface RunReviewsOptions {
  /** Extra instructions for every review: `file:` and `text:` sources. */
  prompts?: string;
  /** Reviews to run besides `code`, from `parseReviewTypes`. */
  reviewTypes?: ReadonlyArray<string>;
  /** `agentic` lets the proposer search and read the repository; `one-shot` when unset. */
  reviewMode?: ReviewMode;
  llm: { provider: string; config: ProviderConfig };
  decision: { provider: string; config: ProviderConfig };
  thresholds: PolicyThresholds;
  /** Categories that block a merge; the pipeline default when unset. */
  blockCategories?: ReadonlyArray<FindingCategory>;
  /** Proposer output budget, reasoning included; the pipeline default when unset. */
  maxOutputTokens?: number;
  githubToken?: string;
  /** Also write the verdict JSON here (relative to the workspace). */
  verdictPath?: string;
  /** Extra context files or directories to show the models (the `context-paths` input). */
  contextPaths?: string;
  contextPerFileChars?: number;
  contextMaxChars?: number;
  /**
   * Feed prior bot findings to the judge as advisory context. Default false:
   * a run is a function of the commit, never of history.
   */
  priorReviews?: boolean;
  /** Tests only: swap the real client factories, or the agent an agentic review runs. */
  clientFactories?: { llm?: typeof createLlmClient; decision?: typeof createDecisionClient; agent?: typeof runAgent };
}

export interface RunReviewsResult {
  status: PipelineStatus;
  review: string;
  reviewOutputPath: string;
  triage: string;
  kept: ReadonlyArray<PostableFinding>;
  uncertain: ReadonlyArray<PostableFinding>;
  repeated: ReadonlyArray<PostableFinding>;
  counts: ReviewPipelineResult['counts'];
  usage: ReviewPipelineResult['usage'];
  diff: string;
  headSha: string;
  /** null when the review failed: there is no verdict to gate on. */
  verdict: ReviewVerdict | null;
  /** Part of the change was never shown to the proposer. */
  incomplete: boolean;
  failureReason: string;
}

export async function runReviews(options: RunReviewsOptions): Promise<RunReviewsResult> {
  const empty: RunReviewsResult = {
    status: 'failed',
    review: '',
    reviewOutputPath: '',
    triage: '',
    kept: [],
    uncertain: [],
    repeated: [],
    counts: { kept: 0, uncertain: 0, dropped: 0, duplicates: 0, unjudged: 0 },
    usage: { llmInputTokens: 0, llmOutputTokens: 0, decisionInputTokens: 0 },
    diff: '',
    headSha: '',
    verdict: null,
    incomplete: true,
    failureReason: '',
  };

  try {
    validateThresholds(options.thresholds);
  } catch (err) {
    return { ...empty, failureReason: err instanceof Error ? err.message : String(err) };
  }

  const reviewMode = options.reviewMode ?? 'one-shot';
  if (reviewMode === 'agentic' && options.llm.provider !== 'openai') {
    return { ...empty, failureReason: `review-mode agentic supports llm-provider openai only (received '${options.llm.provider}')` };
  }

  let llm: LlmClient;
  let decisions: DecisionClient;
  try {
    llm = (options.clientFactories?.llm ?? createLlmClient)(options.llm.provider, options.llm.config);
    decisions = (options.clientFactories?.decision ?? createDecisionClient)(options.decision.provider, options.decision.config);
  } catch (err) {
    return { ...empty, failureReason: `Review setup failed: ${err instanceof Error ? err.message : String(err)}` };
  }

  const ctx = getEventContext();
  const workingDir = process.env.GITHUB_WORKSPACE || process.cwd();
  const { diff, truncated } = computeReviewDiff(ctx, workingDir);
  const headSha = ctx.headSha ?? ctx.after ?? '';
  const reviewOutputPath = ctx.reviewOutputPath ?? '';

  let priorFindings: PriorFinding[] = [];
  if (options.priorReviews && ctx.eventName === 'pull_request' && ctx.prNumber && ctx.repository) {
    const [owner, ...rest] = ctx.repository.split('/');
    try {
      const prior = await fetchPriorReviews({
        token: options.githubToken,
        owner,
        repo: rest.join('/'),
        issueNumber: ctx.prNumber,
      });
      priorFindings = [...(prior?.findings ?? [])];
    } catch (err) {
      console.warn(`Prior review fetch failed; proceeding without prior findings: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const promptEntries = options.prompts?.trim() ? parsePrompts(options.prompts) : [];
  let types: ReviewType[];
  try {
    types = resolveReviewTypes(options.reviewTypes ?? [BASE_REVIEW_TYPE], workingDir, ctx.baseSha ?? ctx.before);
  } catch (err) {
    return { ...empty, failureReason: `Review setup failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  const [base, ...extra] = types.map(({ name, text }) => ({
    name,
    taskPrompt: [text, ...promptEntries.map((entry) => entry.content)].join('\n\n'),
  }));

  const artifacts = readContextArtifacts(workingDir, options.contextPaths ?? '', {
    perFileChars: options.contextPerFileChars,
    maxChars: options.contextMaxChars,
  });

  let clients = { llm, decisions, prompts: ONE_SHOT_PROMPTS };
  if (reviewMode === 'agentic') {
    const { apiKey, model, baseUrl, timeoutMs, options: llmOptions } = options.llm.config;
    const agentic = agenticClients(
      llm,
      { apiKey, model, baseUrl, timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS, reasoningEffort: llmOptions?.reasoningEffort as string | undefined },
      repoView(workingDir, headSha || 'HEAD', { hidden: hiddenFromLookups }),
      decisions.capabilities.maxInputTokens,
      options.clientFactories?.agent,
    );
    clients = { llm: agentic.llm, decisions: rewriting(decisions, agentic.evidence), prompts: agentic.prompts };
  }

  const result = await runReviewPipeline(
    {
      title: titleOrRefForHeading(ctx),
      prTitle: ctx.prTitle,
      prBody: ctx.prBody,
      diff,
      diffTruncated: truncated,
      files: readHeadFiles(workingDir, headSha || 'HEAD', diff),
      repoInstructions: readBaseInstructions(workingDir, ctx.baseSha ?? ctx.before),
      taskPrompt: base.taskPrompt,
      extraReviews: extra,
      priorFindings,
      artifacts: artifacts.files,
      artifactNotes: artifacts.notes,
    },
    { ...clients, thresholds: options.thresholds, blockCategories: options.blockCategories, maxOutputTokens: options.maxOutputTokens, log: (m) => console.log(m) },
  );

  if (reviewOutputPath && result.document) {
    fs.mkdirSync(path.dirname(reviewOutputPath), { recursive: true });
    fs.writeFileSync(reviewOutputPath, result.document, { encoding: 'utf8', mode: 0o600 });
  }

  const verdict =
    result.status === 'failed'
      ? null
      : buildVerdict({
          kept: result.kept,
          uncertain: result.uncertain,
          repeated: result.repeated,
          dropped: result.counts.dropped,
          incomplete: result.incomplete,
          provenance: {
            llmProvider: options.llm.provider,
            llmModel: options.llm.config.model,
            decisionProvider: options.decision.provider,
            decisionModel: options.decision.config.model,
            prompts: [
              ...types.map(({ name, source }) => `type:${name}${source === 'repository' ? `(${REVIEW_TYPE_DIR}/${name}.md)` : ''}`),
              ...promptEntries.map((entry) => entry.type === 'file'
                ? `file:${path.relative(workingDir, entry.source) || entry.source}`
                : `text:${sha256(entry.content).slice(0, 12)}`),
            ],
            promptHash: sha256([clients.prompts.system, base.taskPrompt, ...extra.map((r) => r.taskPrompt)].join('\n')),
            reviewMode,
            contextHashes: artifacts.files
              .map((file) => ({ path: file.path, sha256: sha256(file.text) }))
              .sort((left, right) => left.path.localeCompare(right.path)),
            prTitleHash: sha256(ctx.prTitle ?? ''),
            prBodyHash: sha256(ctx.prBody ?? ''),
            actionVersion: process.env.GITHUB_ACTION_REF ?? '',
            actionCommit: '',
            bundleHash: bundleHash(),
            baseSha: ctx.baseSha ?? ctx.before ?? '',
            headSha,
            thresholds: options.thresholds,
            blockCategories: options.blockCategories ?? DEFAULT_BLOCK_CATEGORIES,
            reasoningEffort: typeof options.llm.config.options?.reasoningEffort === 'string'
              ? options.llm.config.options.reasoningEffort
              : '',
            maxOutputTokens: options.maxOutputTokens ?? null,
            contextPerFileChars: options.contextPerFileChars ?? null,
            contextMaxChars: options.contextMaxChars ?? null,
          },
        });
  if (verdict && options.verdictPath) {
    const target = path.resolve(workingDir, options.verdictPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify(verdict, null, 2)}\n`, 'utf8');
  }

  return {
    status: result.status,
    verdict,
    review: result.document,
    reviewOutputPath,
    triage: result.triage,
    kept: result.kept,
    uncertain: result.uncertain,
    repeated: result.repeated,
    counts: result.counts,
    usage: result.usage,
    diff,
    headSha,
    incomplete: result.incomplete,
    failureReason: result.failureReason,
  };
}
