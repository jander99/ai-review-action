/**
 * The committed release baseline: a saved results file trimmed to what
 * `compare` reads. Finding text, scores, stability and error text are left
 * out; locations, statuses and token counts stay, so the paired bootstrap can
 * rerun on the baseline's per-case, per-run observations.
 */

import { assertComparableInput } from './compare';
import { assertFresh, type SavedResults } from './regrade';
import { GRADER_VERSION } from './score';
import type { Suite } from './suite';
import type { Finding, RunObservation } from './types';

/** The tier a release runs, and so the tier its baseline must cover. */
export const BASELINE_TIER = 'release';

const slimFinding = (f: Finding): Finding => ({
  file: f.file,
  startLine: f.startLine,
  endLine: f.endLine,
  ...(f.category === undefined ? {} : { category: f.category }),
  ...(f.severity === undefined ? {} : { severity: f.severity }),
});

const slimObservation = (o: RunObservation): RunObservation => {
  // `error` is free text from a provider; the status is enough to compare.
  const { error: _error, judged: _judged, ...rest } = o;
  return { ...rest, proposed: o.proposed.map(slimFinding), kept: o.kept.map(slimFinding), uncertain: o.uncertain.map(slimFinding) };
};

/**
 * Trim a results file into a baseline. Refuses a run that failed its own gate
 * or could not be compared, so a bad run cannot become the reference.
 */
export function slimResults(saved: SavedResults & { readonly violations?: ReadonlyArray<unknown> }): SavedResults {
  assertComparableInput(saved, 'results');
  assertFresh(saved);
  if (saved.violations?.length) throw new Error(`results have ${saved.violations.length} gate violation(s); fix them before using this run as a baseline`);
  return {
    schemaVersion: saved.schemaVersion,
    graderVersion: saved.graderVersion,
    generatedAt: saved.generatedAt,
    suite: saved.suite,
    selection: saved.selection,
    config: saved.config,
    gitCommit: saved.gitCommit,
    gitDirty: saved.gitDirty,
    runs: saved.runs,
    cases: saved.cases,
    results: saved.results.map((r) => ({ model: r.model, observations: r.observations.map(slimObservation) })),
  };
}

/**
 * Cheap checks that run before any provider call: would `compare` accept this
 * baseline for a release run in this checkout? Throws with the reason.
 */
export function assertBaselineCurrent(saved: SavedResults, suite: Suite, runs: number, models: ReadonlyArray<string>): void {
  const base = assertComparableInput(saved, 'baseline');
  if (base.suite.hash !== suite.hash) throw new Error(`baseline was measured on suite ${base.suite.hash}, this checkout has ${suite.hash}`);
  if (base.graderVersion !== GRADER_VERSION) throw new Error(`baseline used grader v${base.graderVersion}, this checkout has v${GRADER_VERSION}`);
  if (base.runs !== runs) throw new Error(`baseline has ${base.runs} runs per case, the release run uses ${runs}`);
  const named = base.results.map((r) => r.model);
  if (named.length !== models.length || models.some((m) => !named.includes(m))) throw new Error(`baseline has model entries ${named.join(', ')}, the release run uses ${models.join(', ')}`);
  const { tier, filters } = base.selection;
  const expected = suite.tiers[BASELINE_TIER] ?? [];
  if (tier !== BASELINE_TIER || filters.cases !== null || filters.kind !== null) throw new Error(`baseline must cover the whole '${BASELINE_TIER}' tier with no filters`);
  const have = new Set(base.cases);
  if (have.size !== expected.length || expected.some((id) => !have.has(id))) throw new Error(`baseline cases differ from the '${BASELINE_TIER}' tier in suite.json`);
}
