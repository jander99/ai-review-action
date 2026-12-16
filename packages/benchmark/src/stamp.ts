/**
 * Run stamps: what produced a result. Two runs are comparable only when the
 * suite hash, the selection and the config hash all match.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { ModelEntry } from './config';

/** Version of the results.json shape (`schemaVersion`). */
export const SCHEMA_VERSION = 1;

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

export interface ConfigInput {
  readonly models: ReadonlyArray<ModelEntry>;
  readonly runs: number;
  readonly stages: number;
  readonly fix: string;
  readonly maxFindings?: number;
}

export interface ModelStamp {
  readonly name: string;
  readonly llm: { readonly provider: string; readonly model: string; readonly resolved: ReadonlyArray<string> };
  readonly decision: { readonly provider: string; readonly model: string };
  readonly thresholds: ModelEntry['thresholds'] | null;
  readonly maxOutputTokens: number | null;
}

export interface ConfigStamp {
  readonly hash: string;
  readonly models: ReadonlyArray<ModelStamp>;
  readonly runs: number;
  readonly stages: number;
  readonly fix: string;
  readonly maxFindings: number | null;
}

/** Resolved model ids per matrix entry name, from providers that report one. */
export type ResolvedModels = Readonly<Record<string, ReadonlyArray<string>>>;

/** The entry without its gate: gate limits judge a result, they do not produce it. */
function withoutGate(entry: ModelEntry): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...entry };
  delete copy.gate;
  return copy;
}

const hashedConfig = (cfg: ConfigInput) => ({
  models: cfg.models.map(withoutGate),
  runs: cfg.runs,
  stages: cfg.stages,
  fix: cfg.fix,
  maxFindings: cfg.maxFindings ?? null,
});

export function configHash(cfg: ConfigInput): string {
  return `sha256:${createHash('sha256').update(canonicalJson(hashedConfig(cfg))).digest('hex')}`;
}

export function configStamp(cfg: ConfigInput, resolved: ResolvedModels = {}): ConfigStamp {
  return {
    hash: configHash(cfg),
    models: cfg.models.map((m) => ({
      name: m.name,
      llm: { provider: m.llm.provider, model: m.llm.model, resolved: resolved[m.name] ?? [] },
      decision: { provider: m.decision.provider, model: m.decision.model },
      thresholds: m.thresholds ?? null,
      maxOutputTokens: m.maxOutputTokens ?? null,
    })),
    runs: cfg.runs,
    stages: cfg.stages,
    fix: cfg.fix,
    maxFindings: cfg.maxFindings ?? null,
  };
}

/** HEAD of the checkout at `cwd`, or undefined outside a git checkout. */
export function gitCommit(cwd: string): string | undefined {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return sha || undefined;
  } catch {
    return undefined;
  }
}
