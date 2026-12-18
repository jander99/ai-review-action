/** The "Judge stability" section of the markdown report. */

import type { StabilityReport } from './summarize';

const pct = (v: number | null) => (v === null ? '–' : `${Math.round(v * 100)}%`);
const num = (v: number) => (Math.round(v * 100) / 100).toString();

export interface ModelStability {
  readonly model: string;
  readonly report: StabilityReport;
}

export function renderStability(models: ReadonlyArray<ModelStability>): string[] {
  const out = [
    '### Judge stability',
    '',
    'The decision API judges fixed findings repeatedly. A flip is a finding that is kept at least once and dropped at least once. The flip rate rises with the number of repeats, so compare it only between runs with the same count.',
    '',
    '| Model | Repeats | Findings | Judge calls | Failed | Keep/drop flips | Uncertain |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const { model, report: r } of models) {
    out.push(`| ${model} | ${r.runsPerFinding} | ${r.findings.length} | ${r.calls} | ${r.failed} | ${pct(r.keepDropFlipRate)} | ${pct(r.uncertainRate)} |`);
  }
  out.push('', '| Model | Expected | Keep | Drop | Uncertain | Duplicate |', '|---|---|---|---|---|---|');
  for (const { model, report: r } of models) {
    for (const [expected, v] of Object.entries(r.byExpected)) {
      const total = v.keep + v.drop + v.uncertain + v.duplicate;
      if (total === 0) continue;
      const share = (n: number) => `${n} (${pct(n / total)})`;
      out.push(`| ${model} | ${expected} | ${share(v.keep)} | ${share(v.drop)} | ${share(v.uncertain)} | ${share(v.duplicate)} |`);
    }
  }
  out.push('');
  const failed = models.filter((m) => m.report.failed > 0);
  if (failed.length > 0) {
    out.push(`**Failed judge calls:** ${failed.map((m) => `${m.model} ${m.report.failed} of ${m.report.calls}`).join(', ')}. They are in no rate above.`, '');
  }
  for (const { model, report: r } of models) {
    out.push(`<details><summary>${model}: judge stability per finding</summary>`, '', '| Fixture | Finding | Expected | p(supported) mean ± sd | Keep | Drop | Uncertain | Failed |', '|---|---|---|---|---|---|---|---|');
    for (const f of r.findings) {
      const p = f.pSupported ? `${num(f.pSupported.mean)} ± ${num(f.pSupported.sd)}` : '–';
      out.push(`| ${f.fixture} | ${f.findingId}${f.keepDropFlip ? ' (flips)' : ''} | ${f.expected} | ${p} | ${f.verdicts.keep} | ${f.verdicts.drop} | ${f.verdicts.uncertain} | ${f.failed} |`);
    }
    out.push('', '</details>', '');
  }
  return out;
}
