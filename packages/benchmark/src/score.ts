/**
 * Pure scoring: match findings to known bugs and aggregate runs into metrics.
 * No I/O, so it is unit-tested without any provider.
 */

import type { CaseKind, CaseScore, EvalCase, KnownBug, Loc, Metrics, ModelScore, RunObservation } from './types';

/**
 * Version of the grading rules: matching and metric definitions. Bump it when
 * a change here can score the same findings differently.
 */
export const GRADER_VERSION = 2;

/** Lines of slack either side of a known range: findings anchor near, not on, the bug. */
export const MATCH_SLACK = 3;

export function matchesBug(f: Loc, bug: KnownBug, slack = MATCH_SLACK): boolean {
  return f.file === bug.file && bug.ranges.some((r) => f.startLine <= r.endLine + slack && f.endLine >= r.startLine - slack);
}

const ratio = (num: number, den: number): number | null => (den > 0 ? num / den : null);

function percentile(sorted: number[], q: number): number {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] : 0;
}

/** A run that produced no review has no findings to judge; its known bugs are misses. */
const completed = (o: RunObservation) => o.status === 'ok';

const emptyRecall = () => ({ bugs: 0, proposed: 0, surfaced: 0, kept: 0 });

/**
 * Aggregate scores without computing per-case report rows. Recall and the
 * clean pass rate are over every run, so a failed run is a miss and a model
 * cannot score well by finishing only the easy cases. Precision, latency and
 * tokens describe the reviews that were produced.
 */
export function scoreMetrics(byId: ReadonlyMap<string, EvalCase>, observations: ReadonlyArray<RunObservation>): Metrics {
  const all = emptyRecall();
  const recallByKind: Partial<Record<CaseKind, ReturnType<typeof emptyRecall>>> = {};
  let strictBugHits = 0;
  let confirmed = 0;
  let undecided = false;
  const hitVerdicts = { describes: 0, other: 0, unsure: 0, unchecked: 0 };
  let duplicates = 0;
  let keptFalse = 0;
  let proposedFalse = 0;
  let cleanRuns = 0;
  let cleanPasses = 0;
  let done = 0;
  const severities = { onBug: {} as Record<string, number>, other: {} as Record<string, number> };
  const ms: number[] = [];
  const tokens = { llmIn: 0, llmOut: 0, decisionIn: 0 };

  for (const o of observations) {
    const c = byId.get(o.caseId);
    if (!c) continue;
    const kind = c.bugs.length ? (recallByKind[c.kind] ??= emptyRecall()) : undefined;
    all.bugs += c.bugs.length;
    if (kind) kind.bugs += c.bugs.length;
    if (c.kind === 'clean') cleanRuns += 1;
    if (!completed(o)) continue;
    done += 1;
    ms.push(o.ms);
    tokens.llmIn += o.tokens.llmIn;
    tokens.llmOut += o.tokens.llmOut;
    tokens.decisionIn += o.tokens.decisionIn;

    let found = 0;
    for (const bug of c.bugs) {
      const kept = o.kept.some((f) => matchesBug(f, bug));
      const hit = {
        proposed: o.proposed.some((f) => matchesBug(f, bug)),
        surfaced: kept || o.uncertain.some((f) => matchesBug(f, bug)),
        kept,
      };
      for (const stage of ['proposed', 'surfaced', 'kept'] as const) {
        if (!hit[stage]) continue;
        all[stage] += 1;
        if (kind) kind[stage] += 1;
      }
      if (kept) found += 1;
      const verdicts = o.kept.filter((f) => matchesBug(f, bug)).map((f) => f.verdicts?.[bug.id] ?? 'unchecked');
      for (const v of verdicts) hitVerdicts[v] += 1;
      if (verdicts.includes('describes')) confirmed += 1;
      else if (verdicts.includes('unchecked')) undecided = true;
      if (o.kept.some((f) => matchesBug(f, bug, 0))) strictBugHits += 1;
    }
    const isTrue = (f: Loc) => c.bugs.some((b) => matchesBug(f, b));
    const onBug = o.kept.filter(isTrue).length;
    // A second finding on a bug already found is a repeat, not another success.
    duplicates += Math.max(0, onBug - found);
    keptFalse += o.kept.length - onBug;
    proposedFalse += o.proposed.filter((f) => !isTrue(f)).length;
    for (const f of o.kept) {
      const into = isTrue(f) ? severities.onBug : severities.other;
      const severity = f.severity ?? 'unknown';
      into[severity] = (into[severity] ?? 0) + 1;
    }
    if (c.kind === 'clean' && o.kept.length === 0) cleanPasses += 1;
  }

  const keptRecall = ratio(all.kept, all.bugs);
  const precision = ratio(all.kept, all.kept + keptFalse);
  const f1 = keptRecall !== null && precision !== null && keptRecall + precision > 0
    ? (2 * keptRecall * precision) / (keptRecall + precision)
    : null;
  const rejected = ratio(keptFalse, proposedFalse);
  const sorted = [...ms].sort((a, b) => a - b);
  const per = (n: number) => Math.round(n / (done || 1));

  return {
    runs: observations.length,
    failureRate: ratio(observations.length - done, observations.length) ?? 0,
    proposedRecall: ratio(all.proposed, all.bugs),
    keptRecall,
    strictRecall: ratio(strictBugHits, all.bugs),
    confirmedRecall: undecided ? null : ratio(confirmed, all.bugs),
    hitVerdicts,
    surfacedRecall: ratio(all.surfaced, all.bugs),
    precision,
    f1,
    judgeRetention: ratio(all.kept, all.proposed),
    judgeRejection: rejected === null ? null : 1 - Math.min(1, rejected),
    cleanPassRate: ratio(cleanPasses, cleanRuns),
    falsePositivesPerRun: done ? keptFalse / done : 0,
    duplicatesPerRun: done ? duplicates / done : 0,
    recallByKind,
    severities,
    latency: { p50Ms: percentile(sorted, 0.5), p95Ms: percentile(sorted, 0.95) },
    meanTokens: { llmIn: per(tokens.llmIn), llmOut: per(tokens.llmOut), decisionIn: per(tokens.decisionIn) },
  };
}

export function scoreModel(model: string, cases: ReadonlyArray<EvalCase>, observations: ReadonlyArray<RunObservation>): ModelScore {
  const metrics = scoreMetrics(new Map(cases.map((c) => [c.id, c])), observations);
  return { model, metrics, cases: cases.map((c) => scoreCase(c, observations.filter((o) => o.caseId === c.id))) };
}

function scoreCase(c: EvalCase, obs: ReadonlyArray<RunObservation>): CaseScore {
  const ok = obs.filter(completed);
  const bugKeptRate: Record<string, number> = {};
  for (const bug of c.bugs) {
    // Over every run, like recall: a failed run missed the bug.
    bugKeptRate[bug.id] = obs.length ? ok.filter((o) => o.kept.some((f) => matchesBug(f, bug))).length / obs.length : 0;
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
