/**
 * The regression gate: did this suite get worse? It compares whole runs of the
 * same case, so it says nothing about new cases (the bootstrap in `compare`
 * estimates that). Pure and exact: no sampling and no seed.
 */

import { matchesBug } from './score';
import type { EvalCase, RunObservation } from './types';

/**
 * One-sided level of each permutation test. Two tests can fail the gate, so
 * this holds them near 5% together.
 */
export const GATE_ALPHA = 0.025;

/**
 * The broken-clean-case rule: a clean case that passed every baseline run fails
 * in at least `BROKEN_CLEAN_FAILS` candidate runs. It needs enough baseline runs
 * to tell "always passed" from luck: a case that did not change, with just that
 * many failures among all its runs, must have them all in the candidate at most
 * this often. With 3 candidate runs that takes 9 baseline runs.
 */
export const BROKEN_CLEAN_FAILS = 2;
export const BROKEN_CLEAN_LEVEL = 0.05;

/** Fewest baseline runs the rule accepts for this many candidate runs; null when it can never fail. */
export function brokenCleanMinRuns(candidateRuns: number): number | null {
  if (candidateRuns < BROKEN_CLEAN_FAILS) return null;
  let n = 1;
  while (choose(candidateRuns, BROKEN_CLEAN_FAILS) / choose(n + candidateRuns, BROKEN_CLEAN_FAILS) > BROKEN_CLEAN_LEVEL) n += 1;
  return n;
}

/** A case's value in each run, or null for cases the metric does not cover. */
type Score = (c: EvalCase, o: RunObservation) => number | null;

/** Failed runs are misses (grader v2). */
const SCORES: Record<'keptRecall' | 'cleanPassRate', Score> = {
  keptRecall: (c, o) => c.bugs.length ? (o.status === 'ok' ? c.bugs.filter((b) => o.kept.some((f) => matchesBug(f, b))).length : 0) : null,
  cleanPassRate: (c, o) => c.kind === 'clean' ? Number(o.status === 'ok' && !o.kept.length) : null,
};

type Groups = ReadonlyMap<string, ReadonlyArray<RunObservation>>;

/** n choose m. */
function choose(n: number, m: number): number {
  let result = 1;
  for (let i = 1; i <= m; i++) result = (result * (n - m + i)) / i;
  return result;
}

/** Chance of each total when `m` of these whole runs are picked at random. */
function subsetTotals(values: ReadonlyArray<number>, m: number): Map<number, number> {
  const picked = Array.from({ length: m + 1 }, () => new Map<number, number>());
  picked[0].set(0, 1);
  for (const value of values) {
    for (let k = m - 1; k >= 0; k--) {
      for (const [total, ways] of picked[k]) picked[k + 1].set(total + value, (picked[k + 1].get(total + value) ?? 0) + ways);
    }
  }
  const all = choose(values.length, m);
  return new Map([...picked[m]].map(([total, ways]) => [total, ways / all]));
}

/**
 * One-sided permutation test that shuffles runs within each case between
 * baseline and candidate. A run keeps all its bugs together. Every case has the
 * same run counts, so the candidate's total orders the shuffles as the rate
 * difference does, and its distribution is the convolution of the per-case ones.
 * `smallest` is the p these run counts could give at best.
 */
function permutationTest(score: Score, cases: ReadonlyMap<string, EvalCase>, baseline: Groups, candidate: Groups) {
  let observed = 0;
  let smallest = 1;
  let totals = new Map([[0, 1]]);
  for (const [id, c] of cases) {
    const values = (groups: Groups) => (groups.get(id) ?? []).flatMap((o) => score(c, o) ?? []);
    const a = values(baseline);
    const b = values(candidate);
    if (!a.length || !b.length) continue;
    observed += b.reduce((sum, v) => sum + v, 0);
    smallest /= choose(a.length + b.length, b.length);
    const next = new Map<number, number>();
    for (const [x, p] of subsetTotals([...a, ...b], b.length)) {
      for (const [total, q] of totals) next.set(total + x, (next.get(total + x) ?? 0) + p * q);
    }
    totals = next;
  }
  const p = [...totals].reduce((sum, [total, q]) => total <= observed ? sum + q : sum, 0);
  return { pValue: Math.min(1, p), smallest };
}

/** Clean cases the broken-clean-case rule fails on, or null when the run counts are too few for it. */
function brokenCleanCases(cases: ReadonlyMap<string, EvalCase>, baseline: Groups, candidate: Groups): string[] | null {
  const runs = (groups: Groups) => Math.max(0, ...[...groups.values()].map((r) => r.length));
  const needed = brokenCleanMinRuns(runs(candidate));
  if (needed === null || runs(baseline) < needed) return null;
  const passes = (c: EvalCase) => (o: RunObservation) => SCORES.cleanPassRate(c, o) === 1;
  return [...cases].filter(([id, c]) => c.kind === 'clean' &&
    (baseline.get(id) ?? []).every(passes(c)) &&
    (candidate.get(id) ?? []).filter((o) => !passes(c)(o)).length >= BROKEN_CLEAN_FAILS,
  ).map(([id]) => id);
}

/**
 * A metric is measured by a side only if one of its runs on such a case
 * completed: all clean cases failing is not a 0% pass rate. Losing a metric the
 * baseline had fails the gate.
 */
export function gateModel(cases: ReadonlyMap<string, EvalCase>, baseline: Groups, candidate: Groups) {
  const tests = (Object.keys(SCORES) as Array<keyof typeof SCORES>).map((metric) => {
    const measured = (groups: Groups) => [...groups].some(([id, runs]) => {
      const c = cases.get(id);
      return !!c && runs.some((o) => o.status === 'ok' && SCORES[metric](c, o) !== null);
    });
    const hadBaseline = measured(baseline);
    const { pValue, smallest } = permutationTest(SCORES[metric], cases, baseline, candidate);
    const testable = hadBaseline && measured(candidate) && smallest <= GATE_ALPHA;
    const failure = hadBaseline && !measured(candidate) ? 'candidate not measurable' as const
      : testable && pValue <= GATE_ALPHA ? 'worse' as const : null;
    return { metric, pValue: testable ? pValue : null, failure };
  });
  return { tests, brokenCleanCases: brokenCleanCases(cases, baseline, candidate) };
}
