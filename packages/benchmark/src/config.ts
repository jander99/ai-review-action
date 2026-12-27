/**
 * The model matrix (`models.json`) and the release gate.
 *
 * Keys are never stored in the file: each side names the env var that holds
 * its key, so the same file works locally and in CI.
 */

import type { PolicyThresholds } from '@jander99/ai-review-review-contract';
import type { Metrics, ModelScore } from './types';

export interface ProviderEntry {
  readonly provider: string;
  readonly model: string;
  readonly baseUrl?: string;
  readonly apiKeyEnv: string;
  /** Deadline for one whole request; the adapter default when unset. */
  readonly timeoutSeconds?: number;
  readonly options?: Readonly<Record<string, unknown>>;
}

/**
 * Metric floors (`min`) and ceilings (`max`); unset metrics are not gated.
 * `max.keepDropFlipRate` limits judge stability and needs `stabilityRuns`: the
 * repeat count the limit was set for, since the rate rises with it.
 */
export interface GateSpec {
  readonly min?: Partial<Record<GateMetric, number>>;
  readonly max?: Partial<Record<GateMetric | 'keepDropFlipRate', number>>;
  readonly stabilityRuns?: number;
}

export type GateMetric = Exclude<keyof Metrics, 'latency' | 'meanTokens' | 'runs' | 'recallByKind' | 'severities'>;

export interface ModelEntry {
  readonly name: string;
  readonly llm: ProviderEntry;
  readonly decision: ProviderEntry;
  readonly thresholds?: PolicyThresholds;
  /** Proposer output budget, reasoning included; the pipeline default when unset. */
  readonly maxOutputTokens?: number;
  readonly gate?: GateSpec;
}

export interface ModelMatrix {
  readonly models: ReadonlyArray<ModelEntry>;
}

const GATE_METRICS: ReadonlyArray<GateMetric> = [
  'failureRate', 'proposedRecall', 'keptRecall', 'surfacedRecall', 'precision', 'f1',
  'judgeRetention', 'judgeRejection', 'cleanPassRate', 'falsePositivesPerRun', 'duplicatesPerRun',
];

function provider(value: unknown, where: string): ProviderEntry {
  const v = value as Partial<ProviderEntry> | undefined;
  for (const key of ['provider', 'model', 'apiKeyEnv'] as const) {
    if (typeof v?.[key] !== 'string' || !v[key]) throw new Error(`${where}.${key} must be a non-empty string`);
  }
  if (v?.timeoutSeconds !== undefined && !(Number.isInteger(v.timeoutSeconds) && v.timeoutSeconds > 0)) {
    throw new Error(`${where}.timeoutSeconds must be a positive integer`);
  }
  return v as ProviderEntry;
}

export function parseMatrix(json: unknown): ModelMatrix {
  const models = (json as { models?: unknown })?.models;
  if (!Array.isArray(models) || models.length === 0) throw new Error('models.json: "models" must be a non-empty array');
  const names = new Set<string>();
  return {
    models: models.map((m: Partial<ModelEntry>, i) => {
      const where = `models[${i}]`;
      if (typeof m.name !== 'string' || !m.name) throw new Error(`${where}.name must be a non-empty string`);
      if (names.has(m.name)) throw new Error(`${where}.name '${m.name}' is duplicated`);
      names.add(m.name);
      if (m.maxOutputTokens !== undefined && !(Number.isInteger(m.maxOutputTokens) && m.maxOutputTokens > 0)) {
        throw new Error(`${where}.maxOutputTokens must be a positive integer`);
      }
      for (const side of ['min', 'max'] as const) {
        for (const key of Object.keys(m.gate?.[side] ?? {})) {
          const stability = side === 'max' && key === 'keepDropFlipRate';
          if (!stability && !GATE_METRICS.includes(key as GateMetric)) throw new Error(`${where}.gate.${side}.${key} is not a gateable metric`);
        }
      }
      const runs = m.gate?.stabilityRuns;
      if (runs !== undefined && !(Number.isInteger(runs) && runs > 0)) throw new Error(`${where}.gate.stabilityRuns must be a positive integer`);
      if (m.gate?.max?.keepDropFlipRate !== undefined && runs === undefined) {
        throw new Error(`${where}.gate.stabilityRuns is required with max.keepDropFlipRate: the rate depends on the repeat count`);
      }
      return { ...m, name: m.name, llm: provider(m.llm, `${where}.llm`), decision: provider(m.decision, `${where}.decision`) } as ModelEntry;
    }),
  };
}

export interface GateViolation {
  readonly model: string;
  readonly metric: GateMetric | 'keepDropFlipRate' | 'stabilityRuns' | 'stabilityFailureRate';
  readonly bound: 'min' | 'max' | 'equal';
  readonly limit: number;
  readonly actual: number | null;
}

/** A missing metric (null: nothing to measure) fails a gate that asks for it. */
export function checkGate(entry: ModelEntry, score: ModelScore): GateViolation[] {
  const out: GateViolation[] = [];
  for (const bound of ['min', 'max'] as const) {
    for (const [metric, limit] of Object.entries(entry.gate?.[bound] ?? {}) as Array<[GateMetric | 'keepDropFlipRate', number]>) {
      if (metric === 'keepDropFlipRate') continue; // judged by checkStabilityGate
      const actual = score.metrics[metric];
      const bad = actual === null || (bound === 'min' ? actual < limit : actual > limit);
      if (bad) out.push({ model: entry.name, metric, bound, limit, actual });
    }
  }
  return out;
}

/** What a stability run measured, for the gate: the repeat count and the rate. */
export interface StabilityGateInput {
  readonly runs: number;
  readonly keepDropFlipRate: number | null;
  /** Judge calls attempted and failed. */
  readonly calls: number;
  readonly failed: number;
}

/** Share of judge calls that may fail before the flip rate stops meaning anything. */
export const MAX_STABILITY_FAILURE_RATE = 0.05;

/**
 * The flip-rate limit holds only for the repeat count it was set for. A run
 * with another count, or with stability off, fails the gate rather than being
 * compared against a rate it cannot match. So does a run where more than 5% of
 * judge calls failed: the verdicts that remain say little about stability.
 */
export function checkStabilityGate(entry: ModelEntry, stability: StabilityGateInput | undefined): GateViolation[] {
  const limit = entry.gate?.max?.keepDropFlipRate;
  if (limit === undefined) return [];
  const want = entry.gate?.stabilityRuns as number;
  if (!stability || stability.runs !== want) {
    return [{ model: entry.name, metric: 'stabilityRuns', bound: 'equal', limit: want, actual: stability?.runs ?? null }];
  }
  const failureRate = stability.calls > 0 ? stability.failed / stability.calls : 1;
  if (failureRate > MAX_STABILITY_FAILURE_RATE) {
    return [{ model: entry.name, metric: 'stabilityFailureRate', bound: 'max', limit: MAX_STABILITY_FAILURE_RATE, actual: failureRate }];
  }
  const actual = stability.keepDropFlipRate;
  return actual === null || actual > limit ? [{ model: entry.name, metric: 'keepDropFlipRate', bound: 'max', limit, actual }] : [];
}
