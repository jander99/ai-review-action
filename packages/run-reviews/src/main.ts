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
import { agenticClients, parseLlmProvider, repoView, rewriting, type runAgent } from '@jander99/ai-review-agentic-review';
import { fetchPriorReviews } from '@jander99/ai-review-previous-reviews';
import {
  runReviewPipeline,
  type ChangedFile,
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

/** The part of the diff shown to the proposer; findings are checked against all of it. */
export const REVIEW_DIFF_MAX_BYTES = 200_000;
/** Read from git at most. Past this, files are still listed but a finding on them is dropped. */
const FULL_DIFF_MAX_BYTES = 64 * 1024 * 1024;

/** Agentic is the only mode. `one-shot` is refused, not switched: an agentic review sends more of the repository out. */
export function parseReviewMode(raw: string): 'agentic' {
  const mode = raw.trim().toLowerCase() || 'agentic';
  if (mode === 'one-shot') {
    throw new Error("review-mode 'one-shot' was removed in v3. Every review is now agentic and can send any tracked file to the LLM provider. Remove review-mode to accept that, or stay on v2");
  }
  if (mode !== 'agentic') throw new Error(`review-mode must be empty or agentic (received '${raw}')`);
  return mode;
}

/** Instruction files read from the base commit, most specific first. */
export const REPO_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md'] as const;
export const REPO_INSTRUCTION_MAX_CHARS = 32_000;
/** Per-file cap for head file text handed to the proposer. */
export const CONTEXT_FILE_MAX_BYTES = 1_000_000;

export interface ReviewDiff {
  /** At most REVIEW_DIFF_MAX_BYTES, in whole lines. */
  readonly diff: string;
  readonly truncated: boolean;
  readonly fullDiff: string;
  /** Every changed file, generated ones included. */
  readonly changedFiles: ReadonlyArray<ChangedFile>;
}

/** The start of `text`, cut after a line so no path or line is left half-written. */
function cutLines(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, text.lastIndexOf('\n', max - 1) + 1);
}

/**
 * The filtered diff for this event. An empty diff is a real state (nothing to
 * review), so no placeholder is invented; a failing `git diff` throws instead
 * of masquerading as one.
 */
export function computeReviewDiff(ctx: EventContext, workingDir: string): ReviewDiff {
  const range = resolveDiffRange(ctx, workingDir);
  if (!range) {
    return { diff: '', truncated: false, fullDiff: '', changedFiles: [] };
  }
  const gitDiff = (args: ReadonlyArray<string>): { text: string; overflowed: boolean } => {
    const result = spawnSync('git', ['-C', workingDir, 'diff', '--no-ext-diff', '--no-textconv', ...args], {
      encoding: 'utf8',
      maxBuffer: FULL_DIFF_MAX_BYTES,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    });
    const text = typeof result.stdout === 'string' ? result.stdout : '';
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS') return { text, overflowed: true };
    if (result.error || result.status !== 0) {
      const detail = result.error?.message ?? String(result.stderr ?? '').trim();
      throw new Error(`git diff ${range} failed${detail ? `: ${detail}` : ''}. Is the base commit fetched (fetch-depth: 0)?`);
    }
    return { text, overflowed: false };
  };
  const filtered = ['--', ...REVIEW_DIFF_EXCLUDE_PATHSPECS];
  const { text, overflowed } = gitDiff(['--no-color', '--src-prefix=a/', '--dst-prefix=b/', range, ...filtered]);
  // Too large to buffer: keep the leading part rather than nothing.
  const fullDiff = overflowed ? cutLines(text, text.length - 1) : text.trim() ? text : '';
  const diff = cutLines(fullDiff, REVIEW_DIFF_MAX_BYTES);

  const list = (args: ReadonlyArray<string>): ChangedFile[] => {
    const listed = gitDiff(['--numstat', '-z', range, ...args]);
    // A cut list would pass for a whole one.
    if (listed.overflowed) throw new Error(`git diff ${range} changes too many files to list`);
    return parseNumstat(listed.text);
  };
  const reviewable = list(filtered);
  const paths = new Set(reviewable.map((f) => f.path));
  const generated = list([]).filter((f) => !paths.has(f.path));
  return {
    diff,
    truncated: overflowed || diff.length < fullDiff.length,
    fullDiff,
    changedFiles: [...reviewable, ...generated.map((f) => ({ ...f, generated: true }))],
  };
}

/** `git diff --numstat -z`: `added TAB removed TAB path NUL`, or for a rename an empty path, then old NUL new NUL. */
function parseNumstat(text: string): ChangedFile[] {
  const fields = text.split('\0');
  const files: ChangedFile[] = [];
  for (let i = 0; i < fields.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[i]);
    if (!match) continue;
    const path = match[3] || fields[(i += 2)];
    const count = (raw: string) => (raw === '-' ? null : Number(raw));
    files.push({ path, added: count(match[1]), removed: count(match[2]) });
  }
  return files;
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

/** A changed file's text at the reviewed commit, or undefined when it is not one to show. */
function readHeadFile(workingDir: string, head: string, file: string): string | undefined {
  // Instruction files are supplied from the base commit, never the head.
  if (REPO_INSTRUCTION_FILES.includes(file as (typeof REPO_INSTRUCTION_FILES)[number])) return undefined;
  const opts: SpawnSyncOptionsWithStringEncoding = {
    encoding: 'utf8',
    maxBuffer: CONTEXT_FILE_MAX_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5_000,
  };
  // The checkout can be a synthetic merge or a dirty worktree. Read only
  // regular-file blobs from the reviewed tree; never dereference links.
  const entry = spawnSync('git', ['-C', workingDir, '--literal-pathspecs', 'ls-tree', '-z', '-l', head, '--', file], opts);
  if (entry.status !== 0) return undefined;
  const blob = /^100(?:644|755) blob ([0-9a-f]+) +(\d+)\t/.exec(entry.stdout);
  if (!blob || entry.stdout.slice(blob[0].length) !== `${file}\0` || Number(blob[2]) > CONTEXT_FILE_MAX_BYTES) return undefined;

  const result = spawnSync('git', ['-C', workingDir, 'cat-file', 'blob', blob[1]], opts);
  return result.status === 0 && !result.stdout.includes('\0') ? result.stdout : undefined;
}

function readHeadFiles(workingDir: string, head: string, diff: string): ContextFile[] {
  return parseUnifiedDiff(diff).flatMap((file) => {
    const text = file.status === 'deleted' ? undefined : readHeadFile(workingDir, head, file.path);
    return text === undefined ? [] : [{ path: file.path, text }];
  });
}

/**
 * What a review may not look up: the generated files left out of the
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
  /** `agentic` or unset; anything else fails the review. */
  reviewMode?: string;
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
  /** Tests only: swap the decision client, or the agent that proposes findings. */
  clientFactories?: { decision?: typeof createDecisionClient; agent?: typeof runAgent };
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
  /** The whole reviewable diff, which inline comments anchor to. */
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

  let reviewMode: string;
  let llmProvider: string;
  try {
    validateThresholds(options.thresholds);
    reviewMode = parseReviewMode(options.reviewMode ?? '');
    llmProvider = parseLlmProvider(options.llm.provider);
  } catch (err) {
    return { ...empty, failureReason: err instanceof Error ? err.message : String(err) };
  }

  let llm: LlmClient;
  let decisions: DecisionClient;
  try {
    llm = createLlmClient(llmProvider, options.llm.config);
    decisions = (options.clientFactories?.decision ?? createDecisionClient)(options.decision.provider, options.decision.config);
  } catch (err) {
    return { ...empty, failureReason: `Review setup failed: ${err instanceof Error ? err.message : String(err)}` };
  }

  const ctx = getEventContext();
  const workingDir = process.env.GITHUB_WORKSPACE || process.cwd();
  const { diff, truncated, fullDiff, changedFiles } = computeReviewDiff(ctx, workingDir);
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

  const { apiKey, model, baseUrl, timeoutMs, options: llmOptions } = options.llm.config;
  const agentic = agenticClients(
    llm,
    { apiKey, model, baseUrl, timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS, reasoningEffort: llmOptions?.reasoningEffort as string | undefined },
    repoView(workingDir, headSha || 'HEAD', { hidden: hiddenFromLookups }),
    decisions.capabilities.maxInputTokens,
    options.clientFactories?.agent,
  );

  const result = await runReviewPipeline(
    {
      title: titleOrRefForHeading(ctx),
      prTitle: ctx.prTitle,
      prBody: ctx.prBody,
      diff,
      diffTruncated: truncated,
      fullDiff,
      changedFiles,
      readFile: (file) => readHeadFile(workingDir, headSha || 'HEAD', file),
      files: readHeadFiles(workingDir, headSha || 'HEAD', diff),
      repoInstructions: readBaseInstructions(workingDir, ctx.baseSha ?? ctx.before),
      taskPrompt: base.taskPrompt,
      extraReviews: extra,
      priorFindings,
      artifacts: artifacts.files,
      artifactNotes: artifacts.notes,
    },
    { llm: agentic.llm, decisions: rewriting(decisions, agentic.evidence), prompts: agentic.prompts, thresholds: options.thresholds, blockCategories: options.blockCategories, maxOutputTokens: options.maxOutputTokens, log: (m) => console.log(m) },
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
            llmProvider,
            llmModel: options.llm.config.model,
            decisionProvider: options.decision.provider,
            decisionModel: options.decision.config.model,
            prompts: [
              ...types.map(({ name, source }) => `type:${name}${source === 'repository' ? `(${REVIEW_TYPE_DIR}/${name}.md)` : ''}`),
              ...promptEntries.map((entry) => entry.type === 'file'
                ? `file:${path.relative(workingDir, entry.source) || entry.source}`
                : `text:${sha256(entry.content).slice(0, 12)}`),
            ],
            promptHash: sha256([agentic.prompts.system, base.taskPrompt, ...extra.map((r) => r.taskPrompt)].join('\n')),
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
    diff: fullDiff,
    headSha,
    incomplete: result.incomplete,
    failureReason: result.failureReason,
  };
}
