/**
 * Pure scoring: match findings to known bugs and aggregate runs into metrics.
 * No I/O, so it is unit-tested without any provider.
 */

import type { CaseScore, EvalCase, KnownBug, Loc, Metrics, ModelScore, RunObservation, StagedMetrics, StagedScore, TrajectoryObservation } from './types';

/**
 * Version of the grading rules: matching and metric definitions. Bump it when
 * a change here can score the same findings differently.
 */
export const GRADER_VERSION = 1;

/** Lines of slack either side of a known range: findings anchor near, not on, the bug. */
export const MATCH_SLACK = 3;

export function matchesBug(f: Loc, bug: KnownBug, slack = MATCH_SLACK): boolean {
  return f.file === bug.file && bug.ranges.some((r) => f.startLine <= r.endLine + slack && f.endLine >= r.startLine - slack);
}

const ratio = (num: number, den: number): number | null => (den > 0 ? num / den : null);

function percentile(sorted: number[], q: number): number {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] : 0;
}

/** A run counts toward quality metrics only if the pipeline produced a review. */
const completed = (o: RunObservation) => o.status === 'ok';

/** Aggregate scores without computing per-case report rows. */
export function scoreMetrics(byId: ReadonlyMap<string, EvalCase>, observations: ReadonlyArray<RunObservation>, countFailedAsMisses = false): Metrics {
  let bugSlots = 0;
  let proposedBugHits = 0;
  let keptBugHits = 0;
  let strictBugHits = 0;
  let surfacedBugHits = 0;
  let keptTrue = 0;
  let keptFalse = 0;
  let proposedFalse = 0;
  let cleanRuns = 0;
  let cleanPasses = 0;
  let failedBugSlots = 0;
  let failedCleanRuns = 0;
  let done = 0;
  const ms: number[] = [];
  const tokens = { llmIn: 0, llmOut: 0, decisionIn: 0 };

  for (const o of observations) {
    const c = byId.get(o.caseId);
    if (!c) continue;
    if (!completed(o)) {
      if (countFailedAsMisses) {
        failedBugSlots += c.bugs.length;
        if (c.kind === 'clean') failedCleanRuns += 1;
      }
      continue;
    }
    done += 1;
    ms.push(o.ms);
    tokens.llmIn += o.tokens.llmIn;
    tokens.llmOut += o.tokens.llmOut;
    tokens.decisionIn += o.tokens.decisionIn;

    for (const bug of c.bugs) {
      bugSlots += 1;
      if (o.proposed.some((f) => matchesBug(f, bug))) proposedBugHits += 1;
      const kept = o.kept.some((f) => matchesBug(f, bug));
      if (kept) keptBugHits += 1;
      if (o.kept.some((f) => matchesBug(f, bug, 0))) strictBugHits += 1;
      if (kept || o.uncertain.some((f) => matchesBug(f, bug))) surfacedBugHits += 1;
    }
    const isTrue = (f: Loc) => c.bugs.some((b) => matchesBug(f, b));
    const kt = o.kept.filter(isTrue).length;
    keptTrue += kt;
    keptFalse += o.kept.length - kt;
    proposedFalse += o.proposed.filter((f) => !isTrue(f)).length;
    if (c.kind === 'clean') {
      cleanRuns += 1;
      if (o.kept.length === 0) cleanPasses += 1;
    }
  }

  const keptRecall = ratio(keptBugHits, bugSlots);
  const precision = ratio(keptTrue, keptTrue + keptFalse);
  const f1 = keptRecall !== null && precision !== null && keptRecall + precision > 0
    ? (2 * keptRecall * precision) / (keptRecall + precision)
    : null;
  const rejected = ratio(keptFalse, proposedFalse);
  const sorted = [...ms].sort((a, b) => a - b);
  const per = (n: number) => Math.round(n / (done || 1));

  return {
    runs: observations.length,
    failureRate: ratio(observations.length - done, observations.length) ?? 0,
    proposedRecall: ratio(proposedBugHits, bugSlots),
    keptRecall: ratio(keptBugHits, bugSlots + failedBugSlots),
    strictRecall: ratio(strictBugHits, bugSlots + failedBugSlots),
    surfacedRecall: ratio(surfacedBugHits, bugSlots),
    precision,
    f1,
    judgeRetention: ratio(keptBugHits, proposedBugHits),
    judgeRejection: rejected === null ? null : 1 - Math.min(1, rejected),
    cleanPassRate: ratio(cleanPasses, cleanRuns + failedCleanRuns),
    falsePositivesPerRun: done ? keptFalse / done : 0,
    latency: { p50Ms: percentile(sorted, 0.5), p95Ms: percentile(sorted, 0.95) },
    meanTokens: { llmIn: per(tokens.llmIn), llmOut: per(tokens.llmOut), decisionIn: per(tokens.decisionIn) },
  };
}

export function scoreModel(model: string, cases: ReadonlyArray<EvalCase>, observations: ReadonlyArray<RunObservation>): ModelScore {
  const metrics = scoreMetrics(new Map(cases.map((c) => [c.id, c])), observations);
  return { model, metrics, cases: cases.map((c) => scoreCase(c, observations.filter((o) => o.caseId === c.id))) };
}

/**
 * Aggregate whole trajectories. A bug slot is one trajectory x one original
 * bug: baseRecall counts it when stage 0 kept it, cumulativeRecall when any
 * stage did, and gainedRecall when only a later stage did.
 */
export function scoreStaged(model: string, cases: ReadonlyArray<EvalCase>, trajectories: ReadonlyArray<TrajectoryObservation>): StagedScore {
  const byId = new Map(cases.map((c) => [c.id, c]));
  let bugRuns = 0;
  let successes = 0;
  const positions: Array<{ reviews: number; completed: number; newBugs: number; keptFalse: number }> = [];
  let bugSlots = 0;
  let baseHits = 0;
  let cumulativeHits = 0;
  let gainedHits = 0;
  let cleanStages = 0;
  let cleanPasses = 0;
  let keptFalse = 0;
  let reviewed = 0;
  let completed = 0;
  const ms: number[] = [];
  const tokens = { llmIn: 0, llmOut: 0, decisionIn: 0 };

  for (const t of trajectories) {
    const c = byId.get(t.caseId);
    if (c?.bugs.length) {
      bugRuns += 1;
      if (t.stages.some((s) => s.found.length > 0)) successes += 1;
    }
    const seen = new Set<string>();
    for (const s of t.stages) {
      const at = (positions[s.stage] ??= { reviews: 0, completed: 0, newBugs: 0, keptFalse: 0 });
      at.reviews += 1;
      for (const id of s.found) {
        if (!seen.has(id)) at.newBugs += 1;
        seen.add(id);
      }
    }
    if (c) {
      for (const bug of c.bugs) {
        bugSlots += 1;
        const hitAt0 = t.stages[0]?.found.includes(bug.id) ?? false;
        const hitAny = t.stages.some((s) => s.found.includes(bug.id));
        if (hitAt0) baseHits += 1;
        if (hitAny) {
          cumulativeHits += 1;
          if (!hitAt0) gainedHits += 1;
        }
      }
    }
    for (const s of t.stages) {
      reviewed += 1;
      const o = s.observation;
      if (o.status !== 'ok') continue;
      completed += 1;
      ms.push(o.ms);
      tokens.llmIn += o.tokens.llmIn;
      tokens.llmOut += o.tokens.llmOut;
      tokens.decisionIn += o.tokens.decisionIn;
      const remaining = (c?.bugs ?? []).filter((b) => s.remaining.includes(b.id));
      const misses = o.kept.filter((f) => !remaining.some((b) => matchesBug(f, b))).length;
      keptFalse += misses;
      positions[s.stage].completed += 1;
      positions[s.stage].keptFalse += misses;
      if (c?.kind === 'clean') {
        cleanStages += 1;
        if (o.kept.length === 0) cleanPasses += 1;
      }
    }
  }

  const sorted = [...ms].sort((a, b) => a - b);
  const per = (n: number) => Math.round(n / (completed || 1));
  const metrics: StagedMetrics = {
    trajectories: trajectories.length,
    bugSlots,
    successRate: ratio(successes, bugRuns),
    byStage: positions.map((p) => ({ reviews: p.reviews, newBugs: p.newBugs, falsePositivesPerReview: p.completed ? p.keptFalse / p.completed : 0 })),
    baseRecall: ratio(baseHits, bugSlots),
    cumulativeRecall: ratio(cumulativeHits, bugSlots),
    gainedRecall: ratio(gainedHits, bugSlots),
    cleanPassRate: ratio(cleanPasses, cleanStages),
    falsePositivesPerStage: completed ? keptFalse / completed : 0,
    meanStages: trajectories.length ? reviewed / trajectories.length : 0,
    failureRate: ratio(reviewed - completed, reviewed) ?? 0,
    latency: { p50Ms: percentile(sorted, 0.5), p95Ms: percentile(sorted, 0.95) },
    meanTokens: { llmIn: per(tokens.llmIn), llmOut: per(tokens.llmOut), decisionIn: per(tokens.decisionIn) },
  };

  return {
    model,
    metrics,
    cases: cases.map((c) => {
      const ts = trajectories.filter((t) => t.caseId === c.id);
      const slots = ts.length * c.bugs.length;
      const base = ts.reduce((n, t) => n + c.bugs.filter((b) => t.stages[0]?.found.includes(b.id)).length, 0);
      const cum = ts.reduce((n, t) => n + c.bugs.filter((b) => t.stages.some((s) => s.found.includes(b.id))).length, 0);
      return {
        caseId: c.id,
        kind: c.kind,
        trajectories: ts.length,
        bugs: c.bugs.length,
        baseHitRate: ratio(base, slots),
        cumulativeHitRate: ratio(cum, slots),
        meanStages: ts.length ? ts.reduce((n, t) => n + t.stages.length, 0) / ts.length : 0,
      };
    }),
  };
}

function scoreCase(c: EvalCase, obs: ReadonlyArray<RunObservation>): CaseScore {
  const ok = obs.filter(completed);
  const bugKeptRate: Record<string, number> = {};
  for (const bug of c.bugs) {
    bugKeptRate[bug.id] = ok.length ? ok.filter((o) => o.kept.some((f) => matchesBug(f, bug))).length / ok.length : 0;
  }
  const falses = ok.map((o) => o.kept.filter((f) => !c.bugs.some((b) => matchesBug(f, b))).length);
  return {
    caseId: c.id,
    kind: c.kind,
    runs: ok.length,
    failed: obs.length - ok.length,
    bugKeptRate,
    meanKeptFalse: falses.length ? falses.reduce((s, v) => s + v, 0) / falses.length : 0,
  };
}
