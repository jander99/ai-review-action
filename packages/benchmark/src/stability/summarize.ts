/**
 * Folds repeated judge verdicts into a stability report: how often the judge
 * flips a finding between keep and drop, and how often it lands in the
 * uncertain band. Pure, so the runner stays out of the way of its tests.
 *
 * `keepDropFlipRate` rises with the number of repeats, so rates from runs with
 * different repeat counts are not comparable; the report carries the count.
 */

import type { PolicyVerdict } from '@jander99/ai-review-review-contract';

export type Expected = 'supported' | 'unsupported' | 'borderline';

const EXPECTED: ReadonlyArray<Expected> = ['supported', 'unsupported', 'borderline'];

export interface StabilityRun {
  readonly fixture: string;
  readonly findingId: string;
  readonly pSupported: number;
  readonly verdict: PolicyVerdict;
}

/** A judge call that threw: counted and reported, never dropped. */
export interface StabilityFailure {
  readonly fixture: string;
  readonly findingId: string;
  readonly message: string;
}

export interface StabilityFindingStats {
  readonly fixture: string;
  readonly findingId: string;
  readonly expected: Expected;
  /** Null when every call for this finding failed. */
  readonly pSupported: { readonly mean: number; readonly sd: number; readonly min: number; readonly max: number } | null;
  readonly verdicts: Readonly<Record<PolicyVerdict, number>>;
  readonly failed: number;
  readonly keepDropFlip: boolean;
}

export interface StabilityReport {
  /** Repeats requested per finding. */
  readonly runsPerFinding: number;
  readonly findings: ReadonlyArray<StabilityFindingStats>;
  /** Judge calls attempted, including failed ones. */
  readonly calls: number;
  readonly failed: number;
  /** Over findings with at least one verdict; null when there are none. */
  readonly keepDropFlipRate: number | null;
  /** Over verdicts; null when there are none. */
  readonly uncertainRate: number | null;
  /** Verdict counts grouped by each finding's `expected` tag. */
  readonly byExpected: Readonly<Record<Expected, Readonly<Record<PolicyVerdict, number>>>>;
}

export interface SummarizeInput {
  readonly runs: ReadonlyArray<StabilityRun>;
  readonly failures: ReadonlyArray<StabilityFailure>;
  /** `<fixture>/<findingId>` to its expected tag; also lists every finding that was judged. */
  readonly expected: Readonly<Record<string, Expected>>;
  readonly runsPerFinding: number;
}

const emptyVerdicts = (): Record<PolicyVerdict, number> => ({ keep: 0, drop: 0, uncertain: 0, duplicate: 0 });

export function summarizeStability(input: SummarizeInput): StabilityReport {
  const { runs, failures, expected, runsPerFinding } = input;
  const grouped = new Map<string, StabilityRun[]>();
  const failedBy = new Map<string, number>();
  for (const run of runs) {
    const key = `${run.fixture}/${run.findingId}`;
    const list = grouped.get(key);
    if (list) list.push(run);
    else grouped.set(key, [run]);
  }
  for (const f of failures) {
    const key = `${f.fixture}/${f.findingId}`;
    failedBy.set(key, (failedBy.get(key) ?? 0) + 1);
  }

  const byExpected = Object.fromEntries(EXPECTED.map((e) => [e, emptyVerdicts()])) as Record<Expected, Record<PolicyVerdict, number>>;
  const findings: StabilityFindingStats[] = [];
  let measured = 0;
  let flipped = 0;
  let uncertain = 0;

  for (const key of Object.keys(expected).sort()) {
    const list = grouped.get(key) ?? [];
    const verdicts = emptyVerdicts();
    for (const r of list) {
      verdicts[r.verdict] += 1;
      byExpected[expected[key]][r.verdict] += 1;
    }
    const keepDropFlip = verdicts.keep > 0 && verdicts.drop > 0;
    const [fixture, ...rest] = key.split('/');
    const values = list.map((r) => r.pSupported);
    const mean = values.reduce((a, b) => a + b, 0) / (values.length || 1);
    const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length || 1);
    if (list.length > 0) {
      measured += 1;
      if (keepDropFlip) flipped += 1;
      uncertain += verdicts.uncertain;
    }
    findings.push({
      fixture,
      findingId: rest.join('/'),
      expected: expected[key],
      pSupported: list.length > 0 ? { mean, sd: Math.sqrt(variance), min: Math.min(...values), max: Math.max(...values) } : null,
      verdicts,
      failed: failedBy.get(key) ?? 0,
      keepDropFlip,
    });
  }

  return {
    runsPerFinding,
    findings,
    calls: runs.length + failures.length,
    failed: failures.length,
    keepDropFlipRate: measured > 0 ? flipped / measured : null,
    uncertainRate: runs.length > 0 ? uncertain / runs.length : null,
    byExpected,
  };
}
