/**
 * Markdown report: one summary row per model, gate results, and a per-case
 * breakdown folded into <details>. Written to stand alone in a release body.
 */

import type { GateViolation } from './config';
import type { ConfigStamp, SelectionStamp } from './stamp';
import type { EvalCase, ModelScore } from './types';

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
  readonly violations: ReadonlyArray<GateViolation>;
  readonly gated: boolean;
  /** Printed under the header, one paragraph each. */
  readonly notes?: ReadonlyArray<string>;
  /** What produced this report: suite, selection and config. */
  readonly stamp?: ReportStamp;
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

function renderHitCheck(scores: ReadonlyArray<ModelScore>): string[] {
  const lines = scores.flatMap(({ model, metrics: { confirmedRecall, hitVerdicts: v } }) => {
    const hits = v.describes + v.other + v.unsure + v.unchecked;
    if (v.unchecked === hits) return [];
    return [`- ${model}: **confirmed recall ${pct(confirmedRecall)}**. Of ${hits} kept findings on a known bug's lines, ${v.describes} describe it, ${v.other} describe something else, ${v.unsure} are unclear${v.unchecked ? ` and ${v.unchecked} were not checked (run \`confirm\` to fill them in)` : ''}.`];
  });
  return lines.length ? ['Hit check (a model reads each hit; never gated):', '', ...lines, ''] : [];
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
      `Config ${cfg.hash} · ${cfg.runs} runs · max findings ${cfg.maxFindings ?? 'pipeline cap'}`,
      ...cfg.models.map((m) => `- ${m.name}: ${m.llm.provider}/${m.llm.model}${m.llm.resolved.length ? ` (resolved ${m.llm.resolved.join(', ')})` : ''} + ${m.decision.provider}/${m.decision.model}${m.decision.resolved.length ? ` (resolved ${m.decision.resolved.join(', ')})` : ''} · thresholds ${JSON.stringify(m.thresholds)}`),
      ...(r.stamp.gitCommit ? [`Commit ${r.stamp.gitCommit}${r.stamp.gitDirty ? ' (with uncommitted changes)' : ''}`] : []),
      '',
    );
  }
  out.push(...SUMMARY_HEADER);
  for (const s of r.scores) out.push(summaryRow(s));
  out.push('', ...renderHitCheck(r.scores), ...renderKinds(r.scores), ...renderSeverities(r.scores));
  if (r.gated) {
    if (r.violations.length === 0) {
      out.push('**Gate: passed.**');
    } else {
      out.push('**Gate: failed.**', '');
      for (const v of r.violations) {
        const actual = v.actual === null ? 'not measured' : num(v.actual);
        out.push(
          `- ${v.model}: ${v.metric} ${actual} ${v.bound === 'min' ? '<' : '>'} ${v.bound} ${num(v.limit)}`,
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
