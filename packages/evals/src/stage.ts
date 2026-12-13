/**
 * Staged runner: the closed review loop.
 *
 * Each trajectory reviews a snapshot, then a fixer applies fixes for some
 * bugs and the next stage reviews the rewritten diff. `--runs` repeats whole
 * trajectories, which is where proposer/judge non-determinism is sampled.
 */

import type { DecisionClient } from '@jander99/ai-review-decisions';
import type { LlmClient } from '@jander99/ai-review-llm-clients';
import type { PolicyThresholds } from '@jander99/ai-review-review-contract';
import { DEFAULT_THRESHOLDS } from '@jander99/ai-review-review-contract';
import { runPool } from '@jander99/ai-review-review-pipeline';
import { matchesBug } from './score';
import { buildSnapshot } from './snapshot';
import { runCase, type RunOptions } from './run';
import type { CallRecord, EvalCase, RunObservation, StageObservation, StopReason, TrajectoryObservation } from './types';

export type FixerMode = 'reported' | 'all' | 'none';

export interface StageOptions {
  /** Independent trajectories per case. */
  readonly runs: number;
  readonly concurrency: number;
  /** Upper bound on reviews per trajectory. */
  readonly maxStages: number;
  readonly fix: FixerMode;
  readonly thresholds?: PolicyThresholds;
  readonly maxOutputTokens?: number;
  readonly log?: (m: string) => void;
  /** Called after every reviewed stage, with the provider calls it made. */
  readonly onStage?: (caseId: string, stage: StageObservation, calls: ReadonlyArray<CallRecord>) => void;
}

/** One trajectory: review, fix what the mode selects, review the rewritten diff. */
export async function runTrajectory(
  c: EvalCase,
  run: number,
  clients: { llm: LlmClient; decisions: DecisionClient },
  opts: StageOptions,
): Promise<TrajectoryObservation> {
  const stages: StageObservation[] = [];
  const fixed = new Set<string>();
  let stopped: StopReason = 'max_stages';

  for (let stage = 0; stage < opts.maxStages; stage++) {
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
    const observation = await runCase(view, stage, clients, opts.thresholds ?? DEFAULT_THRESHOLDS, opts.maxOutputTokens, calls);
    const found = snapshot.bugs.filter((b) => observation.kept.some((f) => matchesBug(f, b))).map((b) => b.id);
    const stageObservation: StageObservation = {
      stage,
      fixedBefore: [...fixed].sort(),
      remaining: snapshot.bugs.map((b) => b.id),
      found,
      observation,
    };
    stages.push(stageObservation);
    opts.onStage?.(c.id, stageObservation, calls);
    opts.log?.(`${c.id} stage ${stage}: ${observation.status}, remaining ${snapshot.bugs.length}, found ${found.length}, kept ${observation.kept.length}`);

    if (observation.status === 'failed') {
      stopped = 'failed';
      break;
    }
    const remaining = snapshot.bugs.map((b) => b.id);
    const toFix = opts.fix === 'all' ? remaining : opts.fix === 'reported' ? found : [];
    if (toFix.length === 0) {
      if (opts.fix === 'none' && stage < opts.maxStages - 1) continue;
      if (remaining.length === 0) stopped = 'all_fixed';
      else stopped = opts.fix === 'none' ? 'max_stages' : 'no_progress';
      break;
    }
    for (const id of toFix) fixed.add(id);
    if (stage === opts.maxStages - 1) stopped = 'max_stages';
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
