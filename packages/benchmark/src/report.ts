/**
 * Markdown report: one summary row per model, gate results, and a per-case
 * breakdown folded into <details>. Written to stand alone in a release body.
 */

import type { GateViolation } from './config';
import type { ConfirmationMetrics, GraderId } from './confirm';
import type { ConfigStamp, SelectionStamp } from './stamp';
import { renderStability, type ModelStability } from './stability/render';
import type { EvalCase, ModelScore, StagedScore } from './types';

const pct = (v: number | null) => (v === null ? '–' : `${Math.round(v * 100)}%`);
const num = (v: number) => (Math.round(v * 100) / 100).toString();
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export interface ReportStamp {
  readonly schemaVersion: number;
  readonly graderVersion?: number;
  readonly suite: { readonly version: number; readonly hash: string };
  readonly selection: SelectionStamp;
  readonly config: ConfigStamp;
  readonly gitCommit?: string;
  readonly gitDirty?: boolean;
}

export interface ReportInput {
  readonly title: string;
  readonly runs: number;
  readonly cases: ReadonlyArray<EvalCase>;
  readonly scores: ReadonlyArray<ModelScore>;
  /** Present when the run used more than one stage. */
  readonly staged?: ReadonlyArray<StagedScore>;
  readonly violations: ReadonlyArray<GateViolation>;
  readonly gated: boolean;
  /** Printed under the header, one paragraph each. */
  readonly notes?: ReadonlyArray<string>;
  /** Judge stability per model; omitted when the run had none. */
  readonly stability?: ReadonlyArray<ModelStability>;
  /** Hit confirmation per model; omitted when the grader was off. */
  readonly confirmation?: ReadonlyArray<{ readonly model: string; readonly grader: GraderId; readonly metrics: ConfirmationMetrics }>;
  /** What produced this report: suite, selection and config. */
  readonly stamp?: ReportStamp;
  /** Outside datasets, scored apart from `cases` and `scores`; never gated. */
  readonly external?: ReadonlyArray<ExternalReport>;
}

export interface ExternalReport {
  readonly dataset: string;
  /** The pinned manifest this run used. */
  readonly manifestHash: string;
  readonly cases: ReadonlyArray<EvalCase>;
  readonly scores: ReadonlyArray<ModelScore>;
  /** Hit confirmation per model on this dataset; omitted when the grader was off. */
  readonly confirmation?: ReadonlyArray<{ readonly model: string; readonly grader: GraderId; readonly metrics: ConfirmationMetrics }>;
}

const SUMMARY_HEADER = [
  '| Model | Proposed recall | Surfaced recall | Kept recall | Precision | F1 | Clean pass | Judge keeps bugs | FP/run | Repeats/run | Failed | p95 | Tokens in/out |',
  '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
];

function summaryRow(s: ModelScore): string {
  const m = s.metrics;
  return `| ${s.model} | ${pct(m.proposedRecall)} | ${pct(m.surfacedRecall)} | ${pct(m.keptRecall)} | ${pct(m.precision)} | ${pct(m.f1)} | ${pct(m.cleanPassRate)} | ${pct(m.judgeRetention)} | ${num(m.falsePositivesPerRun)} | ${num(m.duplicatesPerRun)} | ${pct(m.failureRate)} | ${secs(m.latency.p95Ms)} | ${m.meanTokens.llmIn + m.meanTokens.decisionIn}/${m.meanTokens.llmOut} |`;
}

/** Recall split by case kind: seeded bugs are nearly always proposed, so they mostly test the judge. */
function renderKinds(scores: ReadonlyArray<ModelScore>): string[] {
  const rows = scores.flatMap((s) => Object.entries(s.metrics.recallByKind).map(([kind, r]) =>
    `| ${s.model} | ${kind} | ${r.bugs} | ${pct(r.proposed / r.bugs)} | ${pct(r.surfaced / r.bugs)} | ${pct(r.kept / r.bugs)} |`));
  return rows.length ? ['| Model | Kind | Bugs x runs | Proposed | Surfaced | Kept |', '|---|---|---|---|---|---|', ...rows, ''] : [];
}

function renderSeverities(scores: ReadonlyArray<ModelScore>): string[] {
  const list = (counts: Readonly<Record<string, number>>) => Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
  const lines = scores.filter((s) => Object.keys({ ...s.metrics.severities.onBug, ...s.metrics.severities.other }).length)
    .map((s) => `- ${s.model}: on a known bug: ${list(s.metrics.severities.onBug)}; other: ${list(s.metrics.severities.other)}`);
  return lines.length ? ['Severity of kept findings (not graded, never gated):', '', ...lines, ''] : [];
}

function renderExternal(x: ExternalReport): string[] {
  const bugs = x.cases.reduce((n, c) => n + c.bugs.length, 0);
  const languages = new Map<string, number>();
  for (const c of x.cases) languages.set(c.language ?? 'unknown', (languages.get(c.language ?? 'unknown') ?? 0) + 1);
  const out = [
    `### External: ${x.dataset}`,
    '',
    `${x.cases.length} cases, ${bugs} golden findings (${[...languages].map(([l, n]) => `${l} ${n}`).join(', ')}). Manifest ${x.manifestHash}. These cases are never gated.`,
    '',
    'Golden sets are not exhaustive, and most of these labels were written by models and not checked by a person. A finding that matches no golden finding may still be real, so precision here is a lower bound.',
    '',
    ...SUMMARY_HEADER,
  ];
  for (const s of x.scores) out.push(summaryRow(s));
  out.push('', 'These cases have no clean members, so clean pass is not measured.', '');
  if (x.confirmation?.length) {
    out.push('| Model | Confirmed recall | Confirmed / graded | Unsure | No verdict | Grader |', '|---|---|---|---|---|---|');
    for (const { model, grader, metrics: c } of x.confirmation) {
      out.push(`| ${model} | ${pct(c.confirmedRecall)} | ${pct(c.hitConfirmationRate)} (${c.confirmed}/${c.graded}) | ${c.unsure} | ${c.unconfirmed} | ${grader.provider}/${grader.model} (prompt v${grader.promptVersion}) |`);
    }
    out.push('');
  }
  for (const s of x.scores) {
    out.push(`<details><summary>${s.model}: ${x.dataset} per case</summary>`, '', '| Case | Language | Runs | Failed | Bugs kept (rate) | Extra kept/run |', '|---|---|---|---|---|---|');
    for (const c of s.cases) {
      const lang = x.cases.find((k) => k.id === c.caseId)?.language ?? '–';
      const rates = Object.entries(c.bugKeptRate).map(([id, rate]) => `${id} ${pct(rate)}`).join(', ') || '–';
      out.push(`| ${c.caseId} | ${lang} | ${c.runs} | ${c.failed} | ${rates} | ${num(c.meanKeptFalse)} |`);
    }
    out.push('', '</details>', '');
  }
  return out;
}

export function renderReport(r: ReportInput): string {
  const kinds = (['mined', 'seeded', 'clean'] as const).map((k) => `${r.cases.filter((c) => c.kind === k).length} ${k}`).join(', ');
  const bugs = r.cases.reduce((s, c) => s + c.bugs.length, 0);
  const out = [
    `## ${r.title}`,
    '',
    `${r.cases.length} cases (${kinds}), ${bugs} known bugs, ${r.runs} run${r.runs === 1 ? '' : 's'} per case.`,
    '',
    ...(r.notes ?? []).flatMap((n) => [n, '']),
  ];
  if (r.stamp) {
    const { suite, selection: sel, config: cfg } = r.stamp;
    const filters = [sel.tier ? `tier ${sel.tier}` : '', sel.filters.cases ? `cases ~ "${sel.filters.cases}"` : '', sel.filters.kind ? `kind ${sel.filters.kind}` : ''].filter(Boolean).join(', ') || 'none';
    out.push(
      `Schema v${r.stamp.schemaVersion}${r.stamp.graderVersion ? ` · grader v${r.stamp.graderVersion}` : ''} · suite v${suite.version} (${suite.hash})`,
      `Selection (${filters}) → ${sel.caseIds.length} cases: ${sel.caseIds.join(', ')}`,
      `Config ${cfg.hash} · ${cfg.runs} runs · ${cfg.stabilityRuns ? `${cfg.stabilityRuns} judge-stability repeats` : 'no judge stability'} · ${cfg.stages} stage${cfg.stages === 1 ? '' : 's'} (fix ${cfg.fix}) · max findings ${cfg.maxFindings ?? 'pipeline cap'}`,
      ...cfg.models.map((m) => `- ${m.name}: ${m.llm.provider}/${m.llm.model}${m.llm.resolved.length ? ` (resolved ${m.llm.resolved.join(', ')})` : ''} + ${m.decision.provider}/${m.decision.model}${m.decision.resolved.length ? ` (resolved ${m.decision.resolved.join(', ')})` : ''} · thresholds ${JSON.stringify(m.thresholds)}`),
      ...(r.stamp.gitCommit ? [`Commit ${r.stamp.gitCommit}${r.stamp.gitDirty ? ' (with uncommitted changes)' : ''}`] : []),
      '',
    );
  }
  out.push(...SUMMARY_HEADER);
  for (const s of r.scores) out.push(summaryRow(s));
  out.push('', ...renderKinds(r.scores), ...renderSeverities(r.scores));
  for (const x of r.external ?? []) out.push(...renderExternal(x));
  if (r.confirmation?.length) {
    out.push(
      '### Hit confirmation',
      '',
      'A location hit is confirmed when the grader says the finding describes the known bug. The grader reuses the decision API, so it is not independent of the judge, and these numbers gate nothing.',
      '',
      '| Model | Confirmed recall | Confirmed / graded | Unsure | No verdict | Grader |',
      '|---|---|---|---|---|---|',
    );
    for (const { model, grader, metrics: c } of r.confirmation) {
      out.push(`| ${model} | ${pct(c.confirmedRecall)} | ${pct(c.hitConfirmationRate)} (${c.confirmed}/${c.graded}) | ${c.unsure} | ${c.unconfirmed} | ${grader.provider}/${grader.model} (prompt v${grader.promptVersion}) |`);
    }
    out.push('');
  }
  if (r.staged?.length) {
    out.push(
      '### Staged loop',
      '',
      '| Model | Success | Base recall | Cumulative | Gained | Clean pass | FP/stage | Mean stages | Failed | p95 | Tokens in/out |',
      '|---|---|---|---|---|---|---|---|---|---|---|',
    );
    for (const s of r.staged) {
      const m = s.metrics;
      out.push(
        `| ${s.model} | ${pct(m.successRate)} | ${pct(m.baseRecall)} | ${pct(m.cumulativeRecall)} | ${pct(m.gainedRecall)} | ${pct(m.cleanPassRate)} | ${num(m.falsePositivesPerStage)} | ${num(m.meanStages)} | ${pct(m.failureRate)} | ${secs(m.latency.p95Ms)} | ${m.meanTokens.llmIn + m.meanTokens.decisionIn}/${m.meanTokens.llmOut} |`,
      );
    }
    out.push(
      '',
      'Success is the share of runs on bug cases that detected at least one known bug. Base recall is stage 0. Cumulative counts a bug kept at any stage; gained counts bugs first kept after a fix. FP/stage counts kept findings that hit no remaining bug, so re-flagging fixed code lands there.',
      '',
    );
    out.push('| Model | Review | Reviews run | New bugs | FP/review |', '|---|---|---|---|---|');
    for (const s of r.staged) {
      s.metrics.byStage.forEach((t, i) => out.push(`| ${s.model} | ${i + 1} | ${t.reviews} | ${t.newBugs} | ${num(t.falsePositivesPerReview)} |`));
    }
    out.push('');
    for (const s of r.staged) {
      out.push(`<details><summary>${s.model}: per case (staged)</summary>`, '', '| Case | Kind | Trajectories | Bugs | Base hit | Cumulative | Mean stages |', '|---|---|---|---|---|---|---|');
      for (const c of s.cases) {
        out.push(`| ${c.caseId} | ${c.kind} | ${c.trajectories} | ${c.bugs} | ${pct(c.baseHitRate)} | ${pct(c.cumulativeHitRate)} | ${num(c.meanStages)} |`);
      }
      out.push('', '</details>', '');
    }
  }
  if (r.stability?.length) out.push(...renderStability(r.stability));
  if (r.gated) {
    if (r.violations.length === 0) {
      out.push('**Gate: passed.**');
    } else {
      out.push('**Gate: failed.**', '');
      for (const v of r.violations) {
        const actual = v.actual === null ? 'not measured' : num(v.actual);
        out.push(
          v.bound === 'equal'
            ? `- ${v.model}: judge stability ${v.actual === null ? 'was off or did not finish' : `ran ${actual} repeats`}, but the flip-rate limit holds only for ${num(v.limit)}; run with --stability-runs ${num(v.limit)}`
            : `- ${v.model}: ${v.metric} ${actual} ${v.bound === 'min' ? '<' : '>'} ${v.bound} ${num(v.limit)}`,
        );
      }
    }
    out.push('');
  }
  out.push(
    'Recall is over every run: a failed run is a miss. Proposed: the proposer named the bug. Surfaced: it was kept or shown as uncertain. Kept: it was posted.',
    'A fall in proposed recall points at the proposer; a gap between proposed and kept points at the judge or its thresholds.',
    'Precision counts each bug once and is strict: any kept finding that is not a known bug counts as false, so it is a lower bound.',
    '',
  );
  for (const s of r.scores) {
    out.push(`<details><summary>${s.model}: per case</summary>`, '', '| Case | Kind | Runs | Failed | Bugs kept (rate) | Extra kept/run |', '|---|---|---|---|---|---|');
    for (const c of s.cases) {
      const rates = Object.entries(c.bugKeptRate).map(([id, rate]) => `${id} ${pct(rate)}`).join(', ') || '–';
      out.push(`| ${c.caseId} | ${c.kind} | ${c.runs} | ${c.failed} | ${rates} | ${num(c.meanKeptFalse)} |`);
    }
    out.push('', '</details>', '');
  }
  return out.join('\n');
}
