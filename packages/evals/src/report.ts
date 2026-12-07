/**
 * Markdown report: one summary row per model, gate results, and a per-case
 * breakdown folded into <details>. Written to stand alone in a release body.
 */

import type { GateViolation } from './config';
import type { EvalCase, ModelScore } from './types';

const pct = (v: number | null) => (v === null ? '–' : `${Math.round(v * 100)}%`);
const num = (v: number) => (Math.round(v * 100) / 100).toString();
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export interface ReportInput {
  readonly title: string;
  readonly runs: number;
  readonly cases: ReadonlyArray<EvalCase>;
  readonly scores: ReadonlyArray<ModelScore>;
  readonly violations: ReadonlyArray<GateViolation>;
  readonly gated: boolean;
}

export function renderReport(r: ReportInput): string {
  const kinds = (['mined', 'seeded', 'clean'] as const).map((k) => `${r.cases.filter((c) => c.kind === k).length} ${k}`).join(', ');
  const bugs = r.cases.reduce((s, c) => s + c.bugs.length, 0);
  const out = [
    `## ${r.title}`,
    '',
    `${r.cases.length} cases (${kinds}), ${bugs} known bugs, ${r.runs} run${r.runs === 1 ? '' : 's'} per case.`,
    '',
    '| Model | Kept recall | Precision | F1 | Clean pass | Judge keeps bugs | Judge drops noise | FP/run | Failed | p95 | Tokens in/out |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const s of r.scores) {
    const m = s.metrics;
    out.push(
      `| ${s.model} | ${pct(m.keptRecall)} | ${pct(m.precision)} | ${pct(m.f1)} | ${pct(m.cleanPassRate)} | ${pct(m.judgeRetention)} | ${pct(m.judgeRejection)} | ${num(m.falsePositivesPerRun)} | ${pct(m.failureRate)} | ${secs(m.latency.p95Ms)} | ${m.meanTokens.llmIn + m.meanTokens.decisionIn}/${m.meanTokens.llmOut} |`,
    );
  }
  out.push('');
  if (r.gated) {
    if (r.violations.length === 0) {
      out.push('**Gate: passed.**');
    } else {
      out.push('**Gate: failed.**', '');
      for (const v of r.violations) {
        out.push(`- ${v.model}: ${v.metric} ${v.actual === null ? 'not measured' : num(v.actual)} ${v.bound === 'min' ? '<' : '>'} ${v.bound} ${num(v.limit)}`);
      }
    }
    out.push('');
  }
  out.push(
    'Kept recall: known bugs posted as findings. Precision is strict: any kept finding that is not a known bug counts as false, so it is a lower bound.',
    'Judge columns split the blame: proposer misses show up in recall, judge mistakes in these two.',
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
