/**
 * Staged runner: review -> apply the stored fixes for what was detected ->
 * fresh review of the whole change, at most MAX_STAGES times. `--runs`
 * repeats whole trajectories, which is where non-determinism is sampled.
 */

import type { DecisionClient } from '@jander99/ai-review-decisions';
import type { LlmClient } from '@jander99/ai-review-llm-clients';
import type { PolicyThresholds } from '@jander99/ai-review-review-contract';
import { DEFAULT_THRESHOLDS } from '@jander99/ai-review-review-contract';
import { runPool } from '@jander99/ai-review-review-pipeline';
import { matchesBug } from './score';
import { buildSnapshot, expandFixed } from './snapshot';
import { runCase, type RunOptions } from './run';
import type { CallRecord, EvalCase, RunObservation, StageObservation, StopReason, TrajectoryObservation } from './types';

/** `reported` fixes what each review detected; `none` is the control that re-reviews the same input. */
export type FixerMode = 'reported' | 'none';

/** People rarely ask for more than three reviews of one change. */
export const MAX_STAGES = 3;

export interface StageOptions {
  /** Independent trajectories per case. */
  readonly runs: number;
  readonly concurrency: number;
  /** Reviews per trajectory, capped at MAX_STAGES. */
  readonly maxStages: number;
  readonly fix: FixerMode;
  readonly thresholds?: PolicyThresholds;
  readonly maxOutputTokens?: number;
  /** Cap on the findings one review may propose. */
  readonly maxFindings?: number;
  readonly log?: (m: string) => void;
  /** Called after every reviewed stage, with the provider calls it made. */
  readonly onStage?: (caseId: string, stage: StageObservation, calls: ReadonlyArray<CallRecord>) => void;
}

/**
 * One trajectory. In `reported` mode it ends early when no review has detected
 * any known bug, or after the one review that follows the last fix. Once a bug
 * has been detected, a later review that finds nothing new does not end it.
 */
export async function runTrajectory(
  c: EvalCase,
  run: number,
  clients: { llm: LlmClient; decisions: DecisionClient },
  opts: StageOptions,
): Promise<TrajectoryObservation> {
  const stages: StageObservation[] = [];
  const fixed = new Set<string>();
  const maxStages = Math.min(opts.maxStages, MAX_STAGES);
  let stopped: StopReason = 'max_stages';

  for (let stage = 0; stage < maxStages; stage++) {
    const snapshot = buildSnapshot(c, fixed);
    const view: EvalCase = {
      id: stage === 0 ? c.id : `${c.id}@${stage}`,
      kind: c.kind,
      source: c.source,
      title: c.title,
      diff: snapshot.diff,
      files: snapshot.files,
      bugs: snapshot.bugs,
    };
    const calls: CallRecord[] = [];
    const observation = await runCase(view, run, clients, opts.thresholds ?? DEFAULT_THRESHOLDS, opts.maxOutputTokens, calls, opts.maxFindings);
    const found = snapshot.bugs.filter((b) => observation.kept.some((f) => matchesBug(f, b))).map((b) => b.id);
    const stageObservation: StageObservation = {
      stage,
      fixedBefore: [...expandFixed(c, fixed)].sort(),
      remaining: snapshot.bugs.map((b) => b.id),
      found,
      observation,
    };
    stages.push(stageObservation);
    opts.onStage?.(c.id, stageObservation, calls);
    opts.log?.(`${c.id} run ${run + 1} stage ${stage + 1}: ${observation.status}, remaining ${snapshot.bugs.length}, found ${found.length}, kept ${observation.kept.length}`);

    if (observation.status === 'failed') {
      stopped = 'failed';
      break;
    }
    if (opts.fix === 'none') continue;
    if (snapshot.bugs.length === 0) {
      stopped = 'all_fixed';
      break;
    }
    for (const id of found) fixed.add(id);
    if (fixed.size === 0) {
      stopped = 'no_detection';
      break;
    }
    if (expandFixed(c, fixed).size === c.bugs.length && stage === maxStages - 1) stopped = 'all_fixed';
  }

  return { caseId: c.id, run, stages, stopped };
}

export async function runTrajectories(
  cases: ReadonlyArray<EvalCase>,
  clients: { llm: LlmClient; decisions: DecisionClient },
  opts: StageOptions,
): Promise<TrajectoryObservation[]> {
  const jobs = cases.flatMap((c) => Array.from({ length: opts.runs }, (_, run) => ({ c, run })));
  const settled = await runPool(jobs, Math.max(1, opts.concurrency), ({ c, run }) => runTrajectory(c, run, clients, opts));
  return settled.map((s) => (s as { ok: true; value: TrajectoryObservation }).value);
}

export type { RunOptions, RunObservation };
