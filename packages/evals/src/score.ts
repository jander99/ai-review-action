/**
 * Pure scoring: match findings to known bugs and aggregate runs into metrics.
 * No I/O, so it is unit-tested without any provider.
 */

import type { CaseScore, EvalCase, KnownBug, Loc, Metrics, ModelScore, RunObservation } from './types';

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

export function scoreModel(model: string, cases: ReadonlyArray<EvalCase>, observations: ReadonlyArray<RunObservation>): ModelScore {
  const byId = new Map(cases.map((c) => [c.id, c]));
  let bugSlots = 0;
  let proposedBugHits = 0;
  let keptBugHits = 0;
  let surfacedBugHits = 0;
  let keptTrue = 0;
  let keptFalse = 0;
  let proposedFalse = 0;
  let cleanRuns = 0;
  let cleanPasses = 0;
  let done = 0;
  const ms: number[] = [];
  const tokens = { llmIn: 0, llmOut: 0, decisionIn: 0 };

  for (const o of observations) {
    const c = byId.get(o.caseId);
    if (!c || !completed(o)) continue;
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

  const metrics: Metrics = {
    runs: observations.length,
    failureRate: ratio(observations.length - done, observations.length) ?? 0,
    proposedRecall: ratio(proposedBugHits, bugSlots),
    keptRecall,
    surfacedRecall: ratio(surfacedBugHits, bugSlots),
    precision,
    f1,
    judgeRetention: ratio(keptBugHits, proposedBugHits),
    judgeRejection: rejected === null ? null : 1 - Math.min(1, rejected),
    cleanPassRate: ratio(cleanPasses, cleanRuns),
    falsePositivesPerRun: done ? keptFalse / done : 0,
    latency: { p50Ms: percentile(sorted, 0.5), p95Ms: percentile(sorted, 0.95) },
    meanTokens: { llmIn: per(tokens.llmIn), llmOut: per(tokens.llmOut), decisionIn: per(tokens.decisionIn) },
  };

  return { model, metrics, cases: cases.map((c) => scoreCase(c, observations.filter((o) => o.caseId === c.id))) };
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
