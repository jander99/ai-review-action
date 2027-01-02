import { BROKEN_CLEAN_FAILS, GATE_ALPHA, brokenCleanMinRuns, gateModel } from './gate';
import type { SavedResults } from './regrade';
import { GRADER_VERSION, scoreMetrics } from './score';
import { canonicalJson, ONE_SHOT, SCHEMA_VERSION, type ModelStamp } from './stamp';
import type { Suite } from './suite';
import type { CaseKind, EvalCase, Metrics, RunObservation } from './types';

export const DEFAULT_COMPARE_SEED = 133;
const RESAMPLES = 10_000;
const MIN_INTERVAL_COVERAGE = 0.9;

const metric = (name: string, read: (m: Metrics) => number | null, lowerIsBetter = false) => ({ name, read, lowerIsBetter });
const completedMetric = (read: (m: Metrics) => number) => (m: Metrics) => m.failureRate === 1 ? null : read(m);
/**
 * A tokens-per-review mean warns when it rose by at least this share of the
 * baseline and its 95% interval is above zero. Identical configs differ by
 * chance, output most: each share sits just above the largest such rise seen
 * between identical runs (README, 'Token warning').
 */
const TOKEN_WARN_RISE: Readonly<Record<string, number>> = {
  'meanTokens.llmIn': 0.2,
  'meanTokens.llmOut': 0.35,
  'meanTokens.decisionIn': 0.15,
  'meanTokens.total': 0.15,
};
type TokenKind = 'llmIn' | 'llmOut' | 'decisionIn';
const TOKEN_KINDS: ReadonlyArray<TokenKind> = ['llmIn', 'llmOut', 'decisionIn'];
const tokenMetric = (kind: TokenKind) => metric(`meanTokens.${kind}`, completedMetric((m) => m.meanTokens[kind]), true);
const METRICS = [
  metric('keptRecall', (m) => m.keptRecall),
  metric('cleanPassRate', (m) => m.cleanPassRate),
  metric('confirmedRecall', (m) => m.confirmedRecall),
  metric('proposedRecall', (m) => m.proposedRecall),
  metric('surfacedRecall', (m) => m.surfacedRecall),
  metric('precision', (m) => m.precision),
  metric('f1', (m) => m.f1),
  metric('judgeRetention', (m) => m.judgeRetention),
  metric('judgeRejection', (m) => m.judgeRejection),
  metric('falsePositivesPerRun', completedMetric((m) => m.falsePositivesPerRun), true),
  metric('duplicatesPerRun', completedMetric((m) => m.duplicatesPerRun), true),
  metric('failureRate', (m) => m.failureRate, true),
  metric('latency.p50Ms', completedMetric((m) => m.latency.p50Ms), true),
  metric('latency.p95Ms', completedMetric((m) => m.latency.p95Ms), true),
  ...TOKEN_KINDS.map(tokenMetric),
  metric('meanTokens.total', completedMetric((m) => TOKEN_KINDS.reduce((sum, kind) => sum + m.meanTokens[kind], 0)), true),
];

type Interval = readonly [number, number];
type Label = 'likely better' | 'likely worse' | 'within noise' | 'not measurable';

function label(ci: Interval | null, lowerIsBetter: boolean): Label {
  if (!ci) return 'not measurable';
  if (ci[0] > 0) return lowerIsBetter ? 'likely worse' : 'likely better';
  if (ci[1] < 0) return lowerIsBetter ? 'likely better' : 'likely worse';
  return 'within noise';
}

// Mulberry32: use the same draws for both inputs, and for every model.
export function randomFrom(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let n = Math.imul(state ^ (state >>> 15), state | 1);
    n ^= n + Math.imul(n ^ (n >>> 7), n | 61);
    return ((n ^ (n >>> 14)) >>> 0) / 0x100000000;
  };
}

function assertSeed(seed: number) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('--seed must be an unsigned 32-bit integer');
}

const nonemptyString = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0;

function validModelStamp(model: ModelStamp): boolean {
  const validProvider = (side: ModelStamp['llm']) => nonemptyString(side?.provider) && nonemptyString(side?.model) &&
    Array.isArray(side.resolved) && side.resolved.every(nonemptyString);
  return nonemptyString(model?.name) && validProvider(model.llm) && validProvider(model.decision) &&
    [model.thresholds?.keep, model.thresholds?.drop, model.thresholds?.severity].every(Number.isFinite) &&
    (model.maxOutputTokens === null || Number.isSafeInteger(model.maxOutputTokens));
}

export function assertComparableInput(saved: SavedResults, side: string) {
  const refuse: (reason: string) => never = (reason) => { throw new Error(`${side}: ${reason}`); };
  if (!Array.isArray(saved?.cases) || !saved.cases.length || new Set(saved.cases).size !== saved.cases.length ||
      saved.cases.some((id) => typeof id !== 'string') || !Array.isArray(saved.results) || !saved.results.length) {
    refuse('not a benchmark results file: expected nonempty cases and model results');
  }
  if ((saved.schemaVersion ?? 0) > SCHEMA_VERSION) refuse(`unsupported results schema v${saved.schemaVersion}`);
  const { config, selection, suite } = saved;
  if (typeof suite?.hash !== 'string' || !suite.hash) refuse('missing suite hash');
  if (!selection || canonicalJson(selection.caseIds) !== canonicalJson(saved.cases)) refuse('missing or inconsistent selection stamp');
  if (!Number.isSafeInteger(saved.graderVersion) || (saved.graderVersion ?? 0) < 1) refuse('missing or invalid grader version; regrade both runs');
  if (!config || !nonemptyString(config.hash) ||
      (config.maxFindings !== null && !Number.isSafeInteger(config.maxFindings))) refuse('missing or invalid config stamp');
  if (!Number.isSafeInteger(saved.runs) || saved.runs < 1 || config.runs !== saved.runs) refuse('missing or inconsistent run count');
  if ((config.stages ?? 1) !== 1 || saved.results.some((r) => r?.trajectories !== undefined)) refuse('compare requires single-stage results');
  if (!Array.isArray(config.models) || !config.models.every(validModelStamp) ||
      new Set(config.models.map((m) => m.name)).size !== config.models.length) refuse('missing, invalid or duplicate model config stamps');

  const names = new Set<string>();
  const caseIds = new Set(saved.cases);
  for (const r of saved.results) {
    if (!r || typeof r.model !== 'string' || !r.model || names.has(r.model) || !config.models.some((m) => m.name === r.model)) refuse('missing or duplicate model name or missing model config');
    names.add(r.model);
    if (!Array.isArray(r.observations) || r.observations.length !== saved.cases.length * saved.runs) refuse(`${r.model}: expected one observation per case and run`);
    const seen = new Set<string>();
    for (const o of r.observations as ReadonlyArray<RunObservation>) {
      if (!o || !caseIds.has(o.caseId) || !Number.isInteger(o.run) || o.run < 0 || o.run >= saved.runs) refuse(`${r.model}: invalid case or run in observation`);
      const key = JSON.stringify([o.caseId, o.run]);
      if (seen.has(key)) refuse(`${r.model}: duplicate observation for ${o.caseId}, run ${o.run}`);
      seen.add(key);
      if (!['ok', 'failed', 'no_findings_produced'].includes(o.status) || !Number.isFinite(o.ms) ||
          !o.tokens || ![o.tokens.llmIn, o.tokens.llmOut, o.tokens.decisionIn].every(Number.isFinite) ||
          ![o.proposed, o.kept, o.uncertain].every((list) => Array.isArray(list) && list.every((f) =>
            f && typeof f.file === 'string' && Number.isFinite(f.startLine) && Number.isFinite(f.endLine)))) {
        refuse(`${r.model}: invalid observation for ${o.caseId}, run ${o.run}`);
      }
    }
  }
  return { ...saved, config, selection, suite };
}

function changed(field: string, baseline: unknown, candidate: unknown) {
  return canonicalJson(baseline) === canonicalJson(candidate) ? [] : [{ field, baseline: baseline ?? null, candidate: candidate ?? null }];
}

function compareModel(cases: ReadonlyMap<string, EvalCase>, strata: ReadonlyArray<ReadonlyArray<string>>, baseline: ReadonlyArray<RunObservation>, candidate: ReadonlyArray<RunObservation>, seed: number, sameHitCheck: boolean) {
  const group = (observations: ReadonlyArray<RunObservation>) => {
    const byId = new Map<string, RunObservation[]>();
    for (const o of observations) {
      const runs = byId.get(o.caseId) ?? [];
      runs.push(o);
      byId.set(o.caseId, runs);
    }
    return byId;
  };
  const baseGroups = group(baseline);
  const candidateGroups = group(candidate);
  const baseMetrics = scoreMetrics(cases, baseline);
  const candidateMetrics = scoreMetrics(cases, candidate);
  // Recall and the clean pass rate score failed runs as misses, but need one
  // completed run of their own kind to say anything. A completed review always
  // uses tokens, so a zero count is one the provider did not report.
  const ran = (observations: ReadonlyArray<RunObservation>) => {
    const completed = observations.filter((o) => o.status === 'ok');
    const done = completed.map((o) => cases.get(o.caseId));
    const counted = TOKEN_KINDS.map((kind) => [`meanTokens.${kind}`, completed.every((o) => o.tokens[kind] > 0)] as const);
    return {
      keptRecall: done.some((c) => c?.bugs.length),
      confirmedRecall: sameHitCheck && done.some((c) => c?.bugs.length),
      cleanPassRate: done.some((c) => c?.kind === 'clean'),
      ...Object.fromEntries(counted),
      'meanTokens.total': counted.every(([, all]) => all),
    } as Record<string, boolean>;
  };
  const measuredBase = ran(baseline);
  const measuredCandidate = ran(candidate);
  const point = METRICS.map(({ name, read }) => ({
    baseline: measuredBase[name] === false ? null : read(baseMetrics),
    candidate: measuredCandidate[name] === false ? null : read(candidateMetrics),
    draws: [] as number[],
  }));
  const random = randomFrom(seed);
  for (let sample = 0; sample < RESAMPLES; sample++) {
    const ids = strata.flatMap((ids) => ids.map(() => ids[Math.floor(random() * ids.length)]));
    // Duplicated cases contribute all their runs each time they are drawn.
    const base = scoreMetrics(cases, ids.flatMap((id) => baseGroups.get(id) ?? []));
    const next = scoreMetrics(cases, ids.flatMap((id) => candidateGroups.get(id) ?? []));
    for (const [i, { read }] of METRICS.entries()) {
      const row = point[i];
      if (row.baseline === null || row.candidate === null) continue;
      const a = read(base);
      const b = read(next);
      if (a !== null && b !== null) row.draws.push(b - a);
    }
  }
  const metrics = METRICS.map(({ name: metric, lowerIsBetter }, i) => {
    const { baseline, candidate, draws } = point[i];
    const delta = baseline === null || candidate === null ? null : candidate - baseline;
    draws.sort((a, b) => a - b);
    // Central percentile interval. Missing denominators are not zero scores.
    const ci: Interval | null = delta === null || !draws.length ? null
      : [draws[Math.ceil(0.025 * draws.length) - 1], draws[Math.ceil(0.975 * draws.length) - 1]];
    const lowCoverage = ci !== null && draws.length < MIN_INTERVAL_COVERAGE * RESAMPLES;
    return {
      metric, baseline, candidate, delta, ci, width: ci ? ci[1] - ci[0] : null,
      samples: draws.length, lowCoverage,
      label: label(ci, lowerIsBetter),
    };
  });
  return { metrics, tokens: tokenChanges(metrics), gate: gateModel(cases, baseGroups, candidateGroups) };
}

/** A warning only: nothing here reaches the gate. */
function tokenChanges(metrics: ReadonlyArray<{ metric: string; baseline: number | null; delta: number | null; ci: Interval | null }>) {
  return metrics.filter((row) => row.metric in TOKEN_WARN_RISE).map(({ metric, baseline, delta, ci }) => {
    const change = baseline && delta !== null ? delta / baseline : null;
    const status: 'rose' | 'no warning' | 'unknown' = change === null || !ci ? 'unknown'
      : change >= TOKEN_WARN_RISE[metric] && ci[0] > 0 ? 'rose' : 'no warning';
    return { metric, change, threshold: TOKEN_WARN_RISE[metric], status };
  });
}

/** Compare observations offline. Do not trust the scores saved in either file. */
export function compareRuns(baseline: SavedResults, candidate: SavedResults, cases: ReadonlyArray<EvalCase>, suite: Suite, seed = DEFAULT_COMPARE_SEED) {
  assertSeed(seed);
  const base = assertComparableInput(baseline, 'baseline');
  const next = assertComparableInput(candidate, 'candidate');
  if (base.suite.hash !== next.suite.hash) throw new Error('suite hash mismatch between baseline and candidate');
  if (base.suite.hash !== suite.hash) throw new Error('suite hash mismatch with this checkout; use a checkout with the matching suite');
  if (canonicalJson(base.selection) !== canonicalJson(next.selection)) throw new Error('selection mismatch between baseline and candidate');
  if (base.graderVersion !== next.graderVersion || base.graderVersion !== GRADER_VERSION) throw new Error(`grader version mismatch; regrade both runs with the current grader (v${GRADER_VERSION})`);

  const byModel = new Map(next.results.map((r) => [r.model, r]));
  const missing = base.results.filter((r) => !byModel.has(r.model)).map((r) => r.model);
  const added = next.results.filter((r) => !base.results.some((b) => b.model === r.model)).map((r) => r.model);
  if (missing.length || added.length) throw new Error(`model names differ (baseline only: ${missing.join(', ') || 'none'}; candidate only: ${added.join(', ') || 'none'})`);
  const byId = new Map(cases.map((c) => [c.id, c]));
  const strata = new Map<CaseKind, string[]>();
  for (const id of base.cases) {
    const c = byId.get(id);
    if (!c) throw new Error(`results name a case this checkout does not have: ${id}`);
    const group = strata.get(c.kind) ?? [];
    group.push(id);
    strata.set(c.kind, group);
  }
  const configChanges = [
    ...(['hash', 'maxFindings'] as const).flatMap((key) => changed(`config.${key}`, base.config[key], next.config[key])),
    ...changed('config.promptHash', base.config.promptHash ?? null, next.config.promptHash ?? null),
    // Results from before variants were all one-shot.
    ...(['mode', 'tools', 'skills', 'label'] as const).flatMap((key) => changed(`config.${key}`, (base.config.variant ?? ONE_SHOT)[key], (next.config.variant ?? ONE_SHOT)[key])),
    ...changed('gitCommit', base.gitCommit, next.gitCommit),
    ...changed('gitDirty', base.gitDirty, next.gitDirty),
  ];
  const models = base.results.map((r) => {
    const a = base.config.models.find((m) => m.name === r.model);
    const b = next.config.models.find((m) => m.name === r.model);
    const other = byModel.get(r.model);
    if (!a || !b || !other) throw new Error(`missing comparison data for ${r.model}`);
    return {
      model: r.model,
      configChanges: (['llm', 'decision', 'thresholds', 'maxOutputTokens', 'reasoningEffort'] as const).flatMap((key) => changed(key, a[key] ?? null, b[key] ?? null))
        .concat(changed('hitCheck', r.hitCheck ?? null, other.hitCheck ?? null)),
      ...compareModel(byId, [...strata.values()], r.observations, other.observations, seed, r.hitCheck !== undefined && canonicalJson(r.hitCheck) === canonicalJson(other.hitCheck ?? null)),
    };
  });
  return {
    seed,
    resamples: RESAMPLES,
    caseCounts: Object.fromEntries([...strata].map(([kind, ids]) => [kind, ids.length])),
    configChanges,
    models,
    runs: { baseline: base.runs, candidate: next.runs },
    gateFailed: models.some(({ gate }) => gate.tests.some((t) => t.failure !== null) || !!gate.brokenCleanCases?.length),
  };
}

export function renderComparison(result: ReturnType<typeof compareRuns>): string {
  const fmt = (n: number | null) => n === null ? '—' : Number(n.toPrecision(4)).toString();
  const cell = (s: string) => s.replace(/[|\r\n]/g, (c) => c === '|' ? '&#124;' : ' ');
  const differences = (changes: typeof result.configChanges) => changes.map(({ field, baseline, candidate }) =>
    `- ${field}: ${canonicalJson(baseline)} → ${canonicalJson(candidate)}`);
  type Token = (typeof result.models)[number]['tokens'][number];
  const tokenName = ({ metric }: Token) => metric.replace('meanTokens.', '');
  const percent = (t: Token) => t.change === null ? `${tokenName(t)} unknown`
    : `${tokenName(t)} ${t.change < 0 ? '' : '+'}${(t.change * 100).toFixed(1)}%`;
  const tokenSummary = (tokens: ReadonlyArray<Token>) => {
    const rose = tokens.some((t) => t.status === 'rose');
    const unknown = tokens.some((t) => t.status === 'unknown');
    const verdict = rose ? `⚠️ WARNING, rose${unknown ? ' (some counts unknown)' : ''}`
      : unknown ? 'unknown (missing token counts or no completed run)' : 'no warning';
    return `${verdict}: ${tokens.map((t) => t.status === 'rose' ? `**${percent(t)}**` : percent(t)).join(', ')}`;
  };
  return [
    '# Benchmark comparison',
    '',
    `Cases by kind: ${Object.entries(result.caseCounts).map(([kind, count]) => `${kind} ${count}`).join(', ')}. Runs per case: baseline ${result.runs.baseline}, candidate ${result.runs.candidate}.`,
    `Regression gate: ${result.gateFailed ? 'failed' : 'passed'}. It asks whether this suite got worse: a one-sided permutation test of runs within each case (fails at p <= ${GATE_ALPHA}) on keptRecall and cleanPassRate, and clean cases that always passed now failing ${BROKEN_CLEAN_FAILS}+ runs. Failed runs count as misses.`,
    `Tokens per review warn (never fail the gate) on a rise of ${Object.entries(TOKEN_WARN_RISE).map(([name, rise]) => `${name.replace('meanTokens.', '')} ${rise * 100}%`).join(', ')} or more with a 95% interval above zero. Smaller rises are not flagged.`,
    '',
    `The tables estimate the change on new code and do not gate: ${result.resamples} paired case resamples stratified by kind (seed ${result.seed}). Deltas are candidate minus baseline.`,
    `Within noise does not mean no regression. Confidence intervals use only resamples where both scores are defined (low coverage: under ${MIN_INTERVAL_COVERAGE * 100}% usable).`,
    '',
    ...(result.configChanges.some(({ field }) => field === 'config.hash')
      ? ['The config hash also covers settings not shown individually, such as provider options, base URLs and timeouts.'] : []),
    ...differences(result.configChanges),
    ...result.models.flatMap(({ model, configChanges, metrics, tokens, gate }) => [
      '',
      `## ${cell(model)}`,
      '',
      ...differences(configChanges),
      ...(configChanges.length ? [''] : []),
      `- Tokens per review: ${tokenSummary(tokens)}`,
      ...gate.tests.map((t) => `- Gate ${t.metric}: ${
        t.failure === 'candidate not measurable' ? 'candidate missing; gate failed'
          : t.pValue === null ? 'not measurable'
            : `p = ${fmt(t.pValue)}, ${t.failure ? 'worse; gate failed' : 'passed'}`}`),
      `- Gate broken clean cases: ${
        gate.brokenCleanCases === null
          ? brokenCleanMinRuns(result.runs.candidate) === null
            ? `not measurable (needs ${BROKEN_CLEAN_FAILS}+ candidate runs)`
            : `not measurable (needs ${brokenCleanMinRuns(result.runs.candidate)}+ baseline runs)`
          : gate.brokenCleanCases.length ? `${gate.brokenCleanCases.join(', ')}; gate failed` : 'none'}`,
      '',
      '| Metric | Baseline | Candidate | Delta | 95% CI | Width | Label |',
      '|---|---:|---:|---:|---|---:|---|',
      ...metrics.map((row) => {
        const ci = row.ci ? `[${row.ci.map(fmt).join(', ')}] (${row.samples}/${result.resamples})` : '—';
        return `| ${row.metric} | ${fmt(row.baseline)} | ${fmt(row.candidate)} | ${fmt(row.delta)} | ${ci} | ${fmt(row.width)} | ${row.label}${row.lowCoverage ? ' (low coverage)' : ''} |`;
      }),
    ]),
  ].join('\n');
}
