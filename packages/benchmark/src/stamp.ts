/**
 * Run stamps record what produced a result. Compare can use different configs
 * to measure a change; matching config stamps help investigate run variance.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DEFAULT_THRESHOLDS, PROPOSER_SYSTEM_PROMPT, type PolicyThresholds } from '@jander99/ai-review-review-contract';
import type { ModelEntry } from './config';
import { LOOKUP_TOOLS, agenticSystemPrompt } from '@jander99/ai-review-agentic-review';
import { TASK_PROMPT } from './run';
import type { RunObservation } from './types';

/** Version of the results.json shape (`schemaVersion`). */
export const SCHEMA_VERSION = 3;

export interface SelectionFilter {
  readonly tier?: string;
  readonly cases?: string;
  readonly kind?: string;
}

export interface SelectionStamp {
  readonly tier: string | null;
  readonly filters: { readonly cases: string | null; readonly kind: string | null };
  /** Case ids actually run, in run order. */
  readonly caseIds: ReadonlyArray<string>;
}

export function selectionStamp(filter: SelectionFilter, caseIds: ReadonlyArray<string>): SelectionStamp {
  return {
    tier: filter.tier ?? null,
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
  readonly stages: number;
  readonly fix: string;
  readonly maxFindings?: number;
  /** Judge-stability repeats per finding; unset when stability was off. */
  readonly stabilityRuns?: number;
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
  readonly stages: number;
  readonly fix: string;
  readonly maxFindings: number | null;
  readonly stabilityRuns: number | null;
  /** The proposer's system and task prompts. Absent in older results. */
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
  stages: cfg.stages,
  fix: cfg.fix,
  maxFindings: cfg.maxFindings ?? null,
  stabilityRuns: cfg.stabilityRuns ?? null,
});

export function configHash(cfg: ConfigInput): string {
  return `sha256:${createHash('sha256').update(canonicalJson(hashedConfig(cfg))).digest('hex')}`;
}

export const promptHash = (mode: ReviewMode = 'one-shot'): string => {
  const system = mode === 'one-shot' ? PROPOSER_SYSTEM_PROMPT : agenticSystemPrompt(PROPOSER_SYSTEM_PROMPT);
  return `sha256:${createHash('sha256').update(`${system}\n${TASK_PROMPT}`).digest('hex')}`;
};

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
    stages: cfg.stages,
    fix: cfg.fix,
    maxFindings: cfg.maxFindings ?? null,
    stabilityRuns: cfg.stabilityRuns ?? null,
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
