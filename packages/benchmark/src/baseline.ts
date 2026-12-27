/**
 * The committed release baseline: a saved results file trimmed to what
 * `compare` reads. Finding text, scores, stability and error text are left
 * out; locations, statuses and token counts stay, so the paired bootstrap can
 * rerun on the baseline's per-case, per-run observations.
 */

import { assertComparableInput } from './compare';
import { assertFresh, type SavedResults } from './regrade';
import { GRADER_VERSION } from './score';
import { canonicalJson, ONE_SHOT, type ReviewMode } from './stamp';
import type { Suite } from './suite';
import type { Finding, RunObservation } from './types';

export interface ReleaseSuite {
  readonly mode: ReviewMode;
  readonly tier: string;
}

/** What a release runs, each against its own baseline. `release.yml` lists the same ones. */
export const RELEASE_SUITES: ReadonlyArray<ReleaseSuite> = [
  { mode: 'one-shot', tier: 'release' },
  { mode: 'lookup-pi', tier: 'release' },
  { mode: 'lookup-pi', tier: 'cross-file' },
];

/** Where a suite's baseline is committed, relative to the package. `benchmark.yml` builds the same name. */
export const baselineFile = ({ mode, tier }: ReleaseSuite): string => `baselines/${mode}-${tier}.json`;

/** The suite a results file measured, by its own stamps. */
export const suiteOf = (saved: SavedResults) => ({ mode: (saved.config?.variant ?? ONE_SHOT).mode, tier: saved.selection?.tier ?? null });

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
    ...(saved.pooledFrom ? { pooledFrom: saved.pooledFrom } : {}),
    results: saved.results.map((r) => ({ model: r.model, observations: r.observations.map(slimObservation) })),
  };
}

/** What every run in a pool must share. The run count is in `config.hash` too, so all used the same `--runs`. */
function poolIdentity(saved: SavedResults): ReadonlyArray<readonly [string, unknown]> {
  const { runs: _runs, models, ...config } = saved.config as NonNullable<SavedResults['config']>;
  return [
    ['suite hash', saved.suite?.hash],
    ['grader version', saved.graderVersion],
    ['tier or case selection', saved.selection],
    ['resolved models or model settings', [...models].sort((a, b) => a.name.localeCompare(b.name))],
    ['config', config],
    ['git commit', [saved.gitCommit, saved.gitDirty]],
  ];
}

/** Times and token counts tell runs apart, and survive trimming and regrading. */
const runIds = (saved: SavedResults): string[] => Array.from({ length: saved.runs }, (_, run) => canonicalJson(
  saved.results.flatMap((r) => r.observations.filter((o) => o.run === run).map((o) => [r.model, o.caseId, o.ms, o.tokens])).map(canonicalJson).sort(),
));

/**
 * One baseline from several runs of one config: each case gets all their runs,
 * renumbered. It reads like any other baseline.
 */
export function poolResults(inputs: ReadonlyArray<SavedResults>): SavedResults {
  if (inputs.length < 2) throw new Error('pooling needs at least two results files');
  const slim = inputs.map(slimResults);
  const [first] = slim;
  const identity = poolIdentity(first);
  const seen = new Set<string>();
  let runs = 0;
  const offsets = slim.map((saved, i) => {
    for (const [j, [name, value]] of poolIdentity(saved).entries()) {
      if (canonicalJson(value) !== canonicalJson(identity[j][1])) throw new Error(`cannot pool: input ${i + 1} differs from input 1 in ${name}`);
    }
    for (const id of runIds(saved)) {
      if (seen.has(id)) throw new Error(`cannot pool: input ${i + 1} repeats a run already in the pool`);
      seen.add(id);
    }
    runs += saved.runs;
    return runs - saved.runs;
  });
  return {
    ...first,
    config: { ...(first.config as NonNullable<SavedResults['config']>), runs },
    runs,
    pooledFrom: slim.flatMap((saved) => saved.pooledFrom ?? [saved.generatedAt ?? 'unknown']),
    results: first.results.map((r) => ({
      model: r.model,
      observations: slim.flatMap((saved, i) => (saved.results.find((other) => other.model === r.model)?.observations ?? [])
        .map((o) => ({ ...o, run: o.run + offsets[i] }))),
    })),
  };
}

/**
 * Cheap checks that run before any provider call: would `compare` accept this
 * baseline for a release run in this checkout? Throws with the reason.
 */
export function assertBaselineCurrent(saved: SavedResults, suite: Suite, runs: number, models: ReadonlyArray<string>, { mode, tier: wanted }: ReleaseSuite): void {
  const base = assertComparableInput(saved, 'baseline');
  // `compare` only reports a mode difference, so the wrong file would gate one mode on the other.
  if (suiteOf(saved).mode !== mode) throw new Error(`baseline was measured in mode ${suiteOf(saved).mode}, expected ${mode}`);
  if (base.suite.hash !== suite.hash) throw new Error(`baseline was measured on suite ${base.suite.hash}, this checkout has ${suite.hash}`);
  if (base.graderVersion !== GRADER_VERSION) throw new Error(`baseline used grader v${base.graderVersion}, this checkout has v${GRADER_VERSION}`);
  if (base.runs < runs) throw new Error(`baseline has ${base.runs} runs per case, the release run uses ${runs}`);
  const named = base.results.map((r) => r.model);
  if (named.length !== models.length || models.some((m) => !named.includes(m))) throw new Error(`baseline has model entries ${named.join(', ')}, the release run uses ${models.join(', ')}`);
  const { tier, filters } = base.selection;
  const expected = suite.tiers[wanted] ?? [];
  if (tier !== wanted || filters.cases !== null || filters.kind !== null) throw new Error(`baseline must cover the whole '${wanted}' tier with no filters`);
  const have = new Set(base.cases);
  if (have.size !== expected.length || expected.some((id) => !have.has(id))) throw new Error(`baseline cases differ from the '${wanted}' tier in suite.json`);
}
