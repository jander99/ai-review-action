/**
 * Run stamps record what produced a result. Compare can use different configs
 * to measure a change; matching config stamps help investigate run variance.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DEFAULT_THRESHOLDS, FINDINGS_JSON_SCHEMA, type PolicyThresholds } from '@jander99/ai-review-review-contract';
import { CONTEXT_SLICE_RADIUS, ONE_SHOT_PROMPTS, buildJudgeRequest, buildReviewContext, buildTriageRequest, type ProposerPrompts, type ReviewDepth } from '@jander99/ai-review-review-pipeline';
import type { ModelEntry } from './config';
import { AGENTIC_PROMPTS, AGENT_FINDINGS_SCHEMA, LOOKUP_TOOLS, citeKey, withCitedCode } from '@jander99/ai-review-agentic-review';
import { TASK_PROMPT } from './run';
import type { RunObservation } from './types';

/** Version of the results.json shape (`schemaVersion`). */
export const SCHEMA_VERSION = 3;

export interface SelectionFilter {
  readonly cases?: string;
  readonly kind?: string;
}

export interface SelectionStamp {
  /** The suite tier an older run was limited to; suites have had no tiers since v9. */
  readonly tier?: string | null;
  readonly filters: { readonly cases: string | null; readonly kind: string | null };
  /** Case ids actually run, in run order. */
  readonly caseIds: ReadonlyArray<string>;
}

export function selectionStamp(filter: SelectionFilter, caseIds: ReadonlyArray<string>): SelectionStamp {
  return {
    filters: { cases: filter.cases ?? null, kind: filter.kind ?? null },
    caseIds,
  };
}

/** Stable JSON: object keys sorted, so equal configs serialize equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The hash of a config made from a saved one by changing what `change` names. */
export const derivedHash = (from: string, change: unknown): string =>
  `sha256:${createHash('sha256').update(canonicalJson({ from, change })).digest('hex')}`;

export interface ConfigInput {
  readonly models: ReadonlyArray<ModelEntry>;
  readonly runs: number;
  readonly maxFindings?: number;
  /** How reviews are produced; one-shot when unset. */
  readonly mode?: ReviewMode;
  /** Names an experiment the other stamps would not show. Outside the hash. */
  readonly label?: string;
}

/**
 * How the review was produced, beyond model settings. A change that adds a
 * mode, a tool or a skill must say so here, so its runs are not pooled with
 * the ones before it.
 */
export interface Variant {
  readonly mode: string;
  readonly tools: ReadonlyArray<string>;
  readonly skills: ReadonlyArray<string>;
  readonly label: string | null;
}

/** Every run so far: one model call per review, no tools. */
export const ONE_SHOT: Variant = { mode: 'one-shot', tools: [], skills: [], label: null };

/** `lookup-pi` is the action's agentic review; `lookup` in older rows was Strands. */
export type ReviewMode = 'one-shot' | 'lookup-pi';

const variantFor = (mode: ReviewMode = 'one-shot'): Variant => (mode === 'one-shot' ? ONE_SHOT : { ...ONE_SHOT, mode, tools: LOOKUP_TOOLS });

export interface ModelStamp {
  readonly name: string;
  readonly llm: { readonly provider: string; readonly model: string; readonly resolved: ReadonlyArray<string> };
  readonly decision: { readonly provider: string; readonly model: string; readonly resolved: ReadonlyArray<string> };
  /** The thresholds in effect: the entry's, else the policy defaults. */
  readonly thresholds: PolicyThresholds;
  readonly maxOutputTokens: number | null;
  /** The reviewer's reasoning effort; null when unset. Absent in older results. */
  readonly reasoningEffort?: string | null;
}

export interface ConfigStamp {
  readonly hash: string;
  readonly models: ReadonlyArray<ModelStamp>;
  readonly runs: number;
  /** Reviews per trial in older results, whose staged runs are refused. */
  readonly stages?: number;
  readonly maxFindings: number | null;
  /** Everything the proposer and judge are asked (see `promptHash`). Absent in older results. */
  readonly promptHash?: string;
  /** Absent in older results, which were all one-shot. */
  readonly variant?: Variant;
}

/** Resolved model ids per matrix entry name, from providers that report one. */
export type ResolvedModels = Readonly<Record<string, NonNullable<RunObservation['resolvedModels']>>>;

/** Every concrete id reported across a set of observations. */
export function resolvedFrom(observations: ReadonlyArray<RunObservation>): NonNullable<RunObservation['resolvedModels']> {
  const ids = (side: 'llm' | 'decision') => [...new Set(observations.flatMap((o) => o.resolvedModels?.[side] ?? []))].sort();
  return { llm: ids('llm'), decision: ids('decision') };
}

/** The entry without its gate: gate limits judge a result, they do not produce it. */
function withoutGate(entry: ModelEntry): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...entry };
  delete copy.gate;
  return copy;
}

const hashedConfig = (cfg: ConfigInput) => ({
  models: cfg.models.map((m) => ({ ...withoutGate(m), thresholds: m.thresholds ?? DEFAULT_THRESHOLDS })),
  runs: cfg.runs,
  maxFindings: cfg.maxFindings ?? null,
  // Staged runs and judge stability, since removed: kept so the hash matches runs made without them.
  stages: 1,
  fix: 'reported',
  stabilityRuns: null,
  // Left out for one-shot, so its hash matches runs from before other modes.
  ...((cfg.mode ?? 'one-shot') === 'one-shot' ? {} : { variant: variantFor(cfg.mode) }),
});

export function configHash(cfg: ConfigInput): string {
  return `sha256:${createHash('sha256').update(canonicalJson(hashedConfig(cfg))).digest('hex')}`;
}

/** A tiny fixed change, so the requests built from it differ only when their wording does. */
const PROBE = {
  finding: { id: 'id', suggestedFix: null, file: 'a.ts', relatedFiles: [], startLine: 1, endLine: 1, title: 'title', claim: 'claim', evidence: 'evidence', category: 'correctness' as const },
  diff: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n',
  text: 'new\n',
  budget: 1_000_000,
};

/** The prompts a review mode uses. */
export const promptsFor = (mode: ReviewMode = 'one-shot'): ProposerPrompts => (mode === 'one-shot' ? ONE_SHOT_PROMPTS : AGENTIC_PROMPTS);

/**
 * What every model call of a review is asked, for one fixed change: the triage
 * and judge questions, the proposer's prompts at both depths, and the answer
 * schema. A wording change anywhere in the pipeline gives a new hash.
 */
export function reviewRequests(mode: ReviewMode = 'one-shot', contextRadius = CONTEXT_SLICE_RADIUS): unknown {
  const { finding, diff, text, budget } = PROBE;
  const agentic = mode !== 'one-shot';
  const prompts = promptsFor(mode);
  const ctx = buildReviewContext({ diff, diffTruncated: false, files: [{ path: finding.file, text }] }, budget);
  const prompt = (depth: ReviewDepth) => prompts.task(ctx, { taskPrompt: TASK_PROMPT, repoInstructions: [], triage: { depth, line: '', reasons: [] } });
  const judge = buildJudgeRequest({ finding, hunks: diff, context: text, priorFindings: [] });
  return {
    triage: buildTriageRequest({ diff }, budget),
    system: prompts.system,
    prompts: [prompt('light'), prompt('detailed')],
    schema: agentic ? AGENT_FINDINGS_SCHEMA : FINDINGS_JSON_SCHEMA,
    judge: agentic ? withCitedCode(judge, new Map([[citeKey(finding.file, finding.title), [{ file: 'b.ts', lines: '1: cited' }]]])) : judge,
    judgeContextLines: contextRadius,
  };
}

export const promptHash = (mode: ReviewMode = 'one-shot', contextRadius?: number): string =>
  `sha256:${createHash('sha256').update(canonicalJson(reviewRequests(mode, contextRadius))).digest('hex')}`;

export function configStamp(cfg: ConfigInput, resolved: ResolvedModels = {}): ConfigStamp {
  return {
    hash: configHash(cfg),
    models: cfg.models.map((m) => ({
      name: m.name,
      llm: { provider: m.llm.provider, model: m.llm.model, resolved: resolved[m.name]?.llm ?? [] },
      decision: { provider: m.decision.provider, model: m.decision.model, resolved: resolved[m.name]?.decision ?? [] },
      thresholds: m.thresholds ?? DEFAULT_THRESHOLDS,
      maxOutputTokens: m.maxOutputTokens ?? null,
      reasoningEffort: (m.llm.options?.reasoningEffort as string | undefined) ?? null,
    })),
    promptHash: promptHash(cfg.mode),
    variant: { ...variantFor(cfg.mode), label: cfg.label ?? null },
    runs: cfg.runs,
    maxFindings: cfg.maxFindings ?? null,
  };
}

export interface GitState {
  readonly gitCommit: string;
  /** Tracked files differ from that commit. */
  readonly gitDirty: boolean;
}

/** The checkout holding `cwd`, or undefined outside one. */
export function gitState(cwd: string): GitState | undefined {
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    const gitCommit = git('rev-parse', 'HEAD');
    return gitCommit ? { gitCommit, gitDirty: git('status', '--porcelain', '--untracked-files=no') !== '' } : undefined;
  } catch {
    return undefined;
  }
}
