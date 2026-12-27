/**
 * Rescore a saved single-stage run with the current grader. No provider is
 * called: the saved findings and verdicts are all there is to grade.
 */

import { confirmationMetrics, type ConfirmationFailure, type ConfirmationMetrics, type GraderId, type VerdictCache } from './confirm';
import { JUDGE_TO_CONTRACT_SEVERITY, applyPolicy, validateThresholds, type PolicyThresholds } from '@jander99/ai-review-review-contract';
import type { ReplayStamp } from './replay';
import { renderReport } from './report';
import { GRADER_VERSION, scoreModel } from './score';
import { SCHEMA_VERSION, canonicalJson, derivedHash, type ConfigStamp, type GitState, type SelectionStamp } from './stamp';
import type { StabilityResult } from './stability';
import type { Suite } from './suite';
import type { EvalCase, ModelScore, RunObservation } from './types';

/** The parts of results.json that regrading reads; older files lack the stamps. */
export interface SavedResults {
  readonly schemaVersion?: number;
  readonly graderVersion?: number;
  readonly generatedAt?: string;
  readonly suite?: { readonly version: number; readonly hash: string };
  readonly selection?: SelectionStamp;
  readonly config?: ConfigStamp;
  readonly gitCommit?: string;
  readonly gitDirty?: boolean;
  /** Set on a pooled baseline: when each of its runs was made. */
  readonly pooledFrom?: ReadonlyArray<string>;
  /** Set when saved proposals were run again rather than made for this result. */
  readonly replayedFrom?: ReplayStamp;
  /** Set when new thresholds were applied to saved scores: the ones the run used, per model. */
  readonly thresholdsFrom?: Readonly<Record<string, PolicyThresholds>>;
  readonly runs: number;
  readonly cases: ReadonlyArray<string>;
  readonly results: ReadonlyArray<{
    readonly model: string;
    readonly observations: ReadonlyArray<RunObservation>;
    readonly score?: ModelScore;
    readonly trajectories?: unknown;
    /** Judge verdicts need no regrading; they are carried over as saved. */
    readonly stability?: StabilityResult;
    /** Grader verdicts are cached, so regrading confirms hits without a call. */
    readonly confirmation?: {
      readonly grader: GraderId;
      readonly verdicts: VerdictCache;
      readonly failures?: ReadonlyArray<ConfirmationFailure>;
      readonly metrics?: ConfirmationMetrics;
    };
  }>;
}

export interface RegradeOptions {
  readonly title: string;
  /** Accept a result that records no suite hash. */
  readonly allowUnhashed?: boolean;
  /** Apply these to the saved judge scores; one left out stays as it was. */
  readonly thresholds?: Partial<PolicyThresholds>;
  /** The checkout doing the regrade. */
  readonly git?: GitState;
}

/** Refuses a result that no fresh run produced, before it is recorded as one. */
export function assertFresh(saved: SavedResults): void {
  if (saved.replayedFrom) throw new Error('this result replays saved proposals; only a fresh run can be used here');
  if (saved.thresholdsFrom) throw new Error('this result had new thresholds applied to saved scores; only a fresh run can be used here');
}

/** Decide keep, uncertain and drop again from the saved judge scores. */
export function applyThresholds(o: RunObservation, t: PolicyThresholds): RunObservation {
  if (o.status !== 'ok') return o;
  if (!o.judged) throw new Error(`${o.caseId} run ${o.run + 1} has no saved judge scores (they start with schema v3); use replay on its log directory`);
  const ruled = o.judged.map((j) => {
    const { verdict, severity } = applyPolicy({ pSupported: j.pSupported, severity: j.severity, duplicate: null }, t);
    return { verdict, finding: { ...j.finding, severity: JUDGE_TO_CONTRACT_SEVERITY[severity] } };
  });
  const of = (verdict: string) => ruled.filter((r) => r.verdict === verdict).map((r) => r.finding);
  // A finding too large to judge has no severity and stays uncertain.
  return { ...o, kept: of('keep'), uncertain: [...of('uncertain'), ...o.uncertain.filter((f) => f.severity === undefined)] };
}

function withThresholds(saved: SavedResults, change: Partial<PolicyThresholds>): SavedResults {
  const { config } = saved;
  if (!config) throw new Error('--thresholds needs a stamped result: this one does not say which thresholds it used');
  const models = config.models.map((m) => ({ ...m, thresholds: { ...m.thresholds, ...change } }));
  for (const m of models) validateThresholds(m.thresholds);
  const results = saved.results.map((r) => {
    const model = models.find((m) => m.name === r.model);
    if (!model) throw new Error(`no config stamp for model ${r.model}`);
    return { ...r, observations: r.observations.map((o) => applyThresholds(o, model.thresholds)) };
  });
  const moved = canonicalJson(models) !== canonicalJson(config.models);
  return {
    ...saved,
    results,
    config: moved ? { ...config, models, hash: derivedHash(config.hash, { thresholds: models.map((m) => m.thresholds) }) } : config,
    thresholdsFrom: saved.thresholdsFrom ?? Object.fromEntries(config.models.map((m) => [m.name, m.thresholds])),
  };
}

export function regrade(saved: SavedResults, cases: ReadonlyArray<EvalCase>, suite: Suite, opts: RegradeOptions) {
  if (!Array.isArray(saved?.results) || !Array.isArray(saved.cases) || saved.results.some((r) => !Array.isArray(r?.observations) || r.observations.some((o: RunObservation) => !o || !Array.isArray(o.proposed) || !Array.isArray(o.kept) || !Array.isArray(o.uncertain)))) {
    throw new Error('not a benchmark results file: expected "cases" and "results[].observations" with proposed, kept and uncertain lists');
  }
  if ((saved.schemaVersion ?? 0) > SCHEMA_VERSION) {
    throw new Error(`results use schema v${saved.schemaVersion}; this checkout reads up to v${SCHEMA_VERSION}`);
  }
  if ((saved.config?.stages ?? 1) > 1 || saved.results.some((r) => r.trajectories)) {
    throw new Error('staged results cannot be regraded: the grader chose which fixes were applied between reviews, so run the benchmark again');
  }
  const warnings: string[] = [];
  if (!saved.suite?.hash) {
    if (!opts.allowUnhashed) {
      throw new Error('results record no suite hash, so the known bugs cannot be checked; pass --allow-unhashed to grade against the current cases');
    }
    warnings.push('No suite hash in these results: graded against the current cases, which may differ from the ones the run used.');
  } else if (saved.suite.hash !== suite.hash) {
    throw new Error(`suite hash mismatch: results have ${saved.suite.hash}, this checkout has ${suite.hash}; regrade from a checkout with that suite`);
  }

  if (opts.thresholds) {
    saved = withThresholds(saved, opts.thresholds);
    warnings.push('New thresholds were applied to saved judge scores. They also decide how deep a review goes (triage), which stays as it was in the run.');
  }

  const byId = new Map(cases.map((c) => [c.id, c]));
  const selected = saved.cases.map((id) => {
    const c = byId.get(id);
    if (!c) throw new Error(`results name a case this checkout does not have: ${id}`);
    return c;
  });

  const textless = (saved.schemaVersion ?? 0) < 2 && saved.results.some((r) =>
    r.observations.some((o: RunObservation) => [...o.proposed, ...o.kept, ...o.uncertain].some((f) => f.title === undefined && f.claim === undefined)),
  );
  if (textless) warnings.push('Some saved findings have no text: they are graded by location only.');

  const results = saved.results.map((r) => ({
    model: r.model,
    score: scoreModel(r.model, selected, r.observations),
    observations: r.observations,
    ...(r.stability ? { stability: r.stability } : {}),
    // Recomputed from the cached verdicts: regrading never calls the grader.
    ...(r.confirmation
      ? { confirmation: { grader: r.confirmation.grader, verdicts: r.confirmation.verdicts, failures: r.confirmation.failures ?? [], metrics: confirmationMetrics(selected, r.observations, r.confirmation.grader, r.confirmation.verdicts) } }
      : {}),
  }));
  const regradedFrom = {
    graderVersion: saved.graderVersion ?? null,
    generatedAt: saved.generatedAt ?? null,
    gitCommit: saved.gitCommit ?? null,
    gitDirty: saved.gitDirty ?? null,
  };
  const commit = opts.git ? ` at commit ${opts.git.gitCommit}${opts.git.gitDirty ? ' (with uncommitted changes)' : ''}` : '';
  const note = `Regraded from saved findings with grader v${GRADER_VERSION} (was ${saved.graderVersion ? `v${saved.graderVersion}` : 'unversioned'})${commit}. No provider was called.`;
  const { suite: suiteStamp, selection, config, replayedFrom, thresholdsFrom, pooledFrom } = saved;
  const gitCommit = opts.git?.gitCommit ?? saved.gitCommit;
  const gitDirty = opts.git?.gitDirty ?? saved.gitDirty;
  const stamp = suiteStamp && selection && config
    ? { schemaVersion: SCHEMA_VERSION, graderVersion: GRADER_VERSION, suite: suiteStamp, selection, config, gitCommit, gitDirty }
    : undefined;
  const report = renderReport({
    title: opts.title,
    runs: saved.runs,
    cases: selected,
    scores: results.map((r) => r.score),
    violations: [],
    gated: false,
    stability: saved.results.flatMap((r) => (r.stability ? [{ model: r.model, report: r.stability.report }] : [])),
    confirmation: results.flatMap((r) => (r.confirmation ? [{ model: r.model, grader: r.confirmation.grader, metrics: r.confirmation.metrics }] : [])),
    notes: [note, ...warnings.map((w) => `**Warning:** ${w}`)],
    stamp,
  });

  return {
    results: {
      schemaVersion: SCHEMA_VERSION,
      graderVersion: GRADER_VERSION,
      generatedAt: new Date().toISOString(),
      regradedFrom,
      ...(replayedFrom ? { replayedFrom } : {}),
      ...(thresholdsFrom ? { thresholdsFrom } : {}),
      ...(pooledFrom ? { pooledFrom } : {}),
      suite: suiteStamp,
      selection,
      config,
      gitCommit,
      gitDirty,
      runs: saved.runs,
      cases: saved.cases,
      results,
      violations: [],
    },
    report,
    warnings,
  };
}
