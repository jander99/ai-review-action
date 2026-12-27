/**
 * Profiles and their Pareto frontier, from ledger rows. Every value is a ratio
 * of sums over a profile's trials; intervals resample whole cases.
 */

import { createHash } from 'node:crypto';
import { randomFrom } from './compare';
import type { LedgerRow } from './ledger';

export interface Price {
  readonly input: number;
  readonly cachedInput?: number;
  readonly output?: number;
}
export type Prices = Readonly<Record<string, Price>>;

type Sums = Record<'trials' | 'bugs' | 'proposedHits' | 'keptHits' | 'kept' | 'keptFalse' | 'clean' | 'cleanPasses' | 'usd' | 'tokens' | 'seconds', number>;

/** USD for one trial, or NaN when a model has no price. */
export function trialCost(row: LedgerRow, prices: Prices): number {
  const llm = prices[row.llmModel];
  const judge = prices[row.decisionModel];
  if (!llm || (!judge && row.decisionIn > 0)) return NaN;
  const cached = row.llmCachedIn ?? 0;
  return ((row.llmIn - cached) * llm.input + cached * (llm.cachedInput ?? llm.input) + row.llmOut * (llm.output ?? 0) + row.decisionIn * (judge?.input ?? 0)) / 1e6;
}

const div = (a: number, b: number) => (b > 0 ? a / b : NaN);

/** What can be put on an axis, and which direction is better. */
export const AXES = {
  keptRecall: { label: 'Kept recall', better: 'higher', of: (s: Sums) => div(s.keptHits, s.bugs) },
  proposedRecall: { label: 'Proposed recall', better: 'higher', of: (s: Sums) => div(s.proposedHits, s.bugs) },
  precision: { label: 'Precision', better: 'higher', of: (s: Sums) => div(s.keptHits, s.keptHits + s.keptFalse) },
  cleanPassRate: { label: 'Clean pass rate', better: 'higher', of: (s: Sums) => div(s.cleanPasses, s.clean) },
  costPerTrial: { label: 'USD per trial', better: 'lower', of: (s: Sums) => div(s.usd, s.trials) },
  costPerBug: { label: 'USD per bug caught', better: 'lower', of: (s: Sums) => div(s.usd, s.keptHits) },
  tokensPerBug: { label: 'Tokens per bug caught', better: 'lower', of: (s: Sums) => div(s.tokens, s.keptHits) },
  secondsPerTrial: { label: 'Seconds per trial', better: 'lower', of: (s: Sums) => div(s.seconds, s.trials) },
  secondsPerBug: { label: 'Seconds per bug caught', better: 'lower', of: (s: Sums) => div(s.seconds, s.keptHits) },
} as const;

export type AxisName = keyof typeof AXES;

export interface Value {
  readonly value: number;
  readonly low: number;
  readonly high: number;
}

export interface Profile {
  readonly name: string;
  /** Profiles are only comparable over the same cases under one grader. */
  readonly group: string;
  readonly trials: number;
  readonly runs: number;
  readonly values: Record<AxisName, Value>;
  onFrontier: boolean;
}

/** Mode, tools, skills and label, with the defaults older rows imply. */
const variantOf = (r: LedgerRow) => [r.mode ?? 'one-shot', [...(r.tools ?? [])].sort(), [...(r.skills ?? [])].sort(), r.label ?? null] as const;

function variantName(r: LedgerRow): string {
  const [mode, tools, skills, label] = variantOf(r);
  return [mode, ...tools.map((t) => `+${t}`), ...skills.map((s) => `+skill:${s}`), ...(label ? [`"${label}"`] : [])].join(' ');
}

const profileName = (r: LedgerRow) =>
  `${r.llmModel} ${r.effort ?? 'default'} · ${variantName(r)} · prompt ${short(r.promptHash)} · ${r.decisionModel} ${r.thresholds.keep}/${r.thresholds.drop}${r.maxOutputTokens ? ` · ${r.maxOutputTokens} max out` : ''}`;

const short = (hash: string | null) => (hash ? hash.replace('sha256:', '').slice(0, 6) : 'unknown');

const runKey = (row: LedgerRow) => JSON.stringify([row.runId, row.model, row.suite, row.grader]);

/**
 * Names the cases each run covered, by their content, so adding a case to
 * an old suite's other tier leaves a tier's history in one piece. A run with rows that do
 * not record it is named by its suite instead.
 */
function groupNames(rows: ReadonlyArray<LedgerRow>): (row: LedgerRow) => string {
  const runs = new Map<string, LedgerRow[]>();
  for (const row of rows) {
    const list = runs.get(runKey(row));
    if (list) list.push(row); else runs.set(runKey(row), [row]);
  }
  const names = new Map([...runs].map(([key, list]) => {
    const r = list[0];
    const cases = [...new Set(list.map((row) => (row.caseHash ? `${row.caseId}:${row.caseHash}` : '')))].sort();
    const set = cases[0] === ''
      ? `suite ${short(r.suite)}`
      : `${cases.length} cases ${createHash('sha256').update(cases.join('\n')).digest('hex').slice(0, 6)}`;
    return [key, `${r.tier ? `${r.tier}: ` : ''}${set}, grader v${r.grader}`];
  }));
  return (row) => names.get(runKey(row)) as string;
}

const profileKey = (row: LedgerRow, group: string) => JSON.stringify([group, row.llmModel, row.effort, row.promptHash, row.decisionModel, row.thresholds, row.maxOutputTokens, variantOf(row)]);

function add(into: Sums, row: LedgerRow, usd: number): void {
  into.trials += 1;
  into.bugs += row.bugs;
  into.proposedHits += row.proposedHits;
  into.keptHits += row.keptHits;
  into.kept += row.kept;
  into.keptFalse += row.keptFalse;
  if (row.kind === 'clean') {
    into.clean += 1;
    if (row.status === 'ok' && row.kept === 0) into.cleanPasses += 1;
  }
  into.usd += usd;
  into.tokens += row.llmIn + row.llmOut + row.decisionIn;
  into.seconds += row.ms / 1000;
}

const zero = (): Sums => ({ trials: 0, bugs: 0, proposedHits: 0, keptHits: 0, kept: 0, keptFalse: 0, clean: 0, cleanPasses: 0, usd: 0, tokens: 0, seconds: 0 });

const RESAMPLES = 2000;

/** Totals per case. */
function caseSums(rows: ReadonlyArray<LedgerRow>, prices: Prices): Map<string, Sums> {
  const byCase = new Map<string, Sums>();
  for (const row of rows) {
    const sums = byCase.get(row.caseId) ?? zero();
    add(sums, row, trialCost(row, prices));
    byCase.set(row.caseId, sums);
  }
  return byCase;
}

function total(list: ReadonlyArray<Sums>): Sums {
  const out = zero();
  for (const s of list) for (const k of Object.keys(out) as Array<keyof Sums>) out[k] += s[k];
  return out;
}

/** Seeded resamples of case positions, so two lists in the same order are paired. */
function resample(size: number): number[][] {
  const random = randomFrom(1);
  return Array.from({ length: RESAMPLES }, () => Array.from({ length: size }, () => Math.floor(random() * size)));
}

function interval(samples: ReadonlyArray<number>): { low: number; high: number } {
  const seen = samples.filter(Number.isFinite).sort((a, b) => a - b);
  const at = (q: number) => (seen.length ? seen[Math.floor(q * (seen.length - 1))] : NaN);
  return { low: at(0.025), high: at(0.975) };
}

function values(rows: ReadonlyArray<LedgerRow>, prices: Prices): Record<AxisName, Value> {
  const cases = [...caseSums(rows, prices).values()];
  const draws = resample(cases.length).map((picks) => total(picks.map((i) => cases[i])));
  const all = total(cases);
  return Object.fromEntries(Object.entries(AXES).map(([name, axis]) => [name, { value: axis.of(all), ...interval(draws.map(axis.of)) }])) as Record<AxisName, Value>;
}

/**
 * One profile per model pair, effort, prompt and thresholds. A profile is on
 * the frontier when no other in its group is at least as good on both axes
 * and better on one; a profile missing either value is never on it.
 */
export function paretoProfiles(rows: ReadonlyArray<LedgerRow>, x: AxisName, y: AxisName, prices: Prices): Profile[] {
  const groupOf = groupNames(rows);
  const grouped = new Map<string, LedgerRow[]>();
  for (const row of rows) {
    const key = profileKey(row, groupOf(row));
    const list = grouped.get(key);
    if (list) list.push(row); else grouped.set(key, [row]);
  }
  const profiles: Profile[] = [...grouped.values()].map((list) => {
    const r = list[0];
    return {
      name: profileName(r),
      group: groupOf(r),
      trials: list.length,
      runs: new Set(list.map((row) => row.runId)).size,
      values: values(list, prices),
      onFrontier: false,
    };
  });
  const score = (p: Profile, axis: AxisName) => (AXES[axis].better === 'higher' ? p.values[axis].value : -p.values[axis].value);
  const complete = (p: Profile) => Number.isFinite(p.values[x].value) && Number.isFinite(p.values[y].value);
  for (const p of profiles) {
    p.onFrontier = complete(p) && !profiles.some((q) => q !== p && q.group === p.group && complete(q) &&
      score(q, x) >= score(p, x) && score(q, y) >= score(p, y) && (score(q, x) > score(p, x) || score(q, y) > score(p, y)));
  }
  return profiles.sort((a, b) => a.group.localeCompare(b.group) || score(b, y) - score(a, y));
}

const format = (n: number) => (!Number.isFinite(n) ? '—' : n === 0 ? '0' : Math.abs(n) >= 100 ? n.toFixed(0) : String(Number(n.toPrecision(3))));
const cell = (v: Value) => `${format(v.value)} [${format(v.low)}, ${format(v.high)}]`;

/** Text for one Markdown table cell; labels are free text. */
const tableText = (s: string) => s.replace(/[\\|]/g, '\\$&').replace(/[\r\n]+/g, ' ');

export function paretoReport(profiles: ReadonlyArray<Profile>, x: AxisName, y: AxisName): string {
  const lines = [`# ${AXES[y].label} against ${AXES[x].label}`, '', '★ marks the Pareto frontier. Brackets are 95% intervals from resampling cases.'];
  for (const group of new Set(profiles.map((p) => p.group))) {
    lines.push('', `## ${group}`, '', `| | Profile | Trials (runs) | ${AXES[x].label} | ${AXES[y].label} |`, '| --- | --- | --- | --- | --- |');
    for (const p of profiles.filter((q) => q.group === group)) {
      lines.push(`| ${p.onFrontier ? '★' : ''} | ${tableText(p.name)} | ${p.trials} (${p.runs}) | ${cell(p.values[x])} | ${cell(p.values[y])} |`);
    }
  }
  return lines.join('\n');
}

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A self-contained page: one scatter per group, numbered points, and the table. */
export function paretoChart(profiles: ReadonlyArray<Profile>, x: AxisName, y: AxisName): string {
  const W = 720, H = 420, L = 70, R = 20, T = 20, B = 50;
  const sections = [...new Set(profiles.map((p) => p.group))].map((group) => {
    const list = profiles.filter((p) => p.group === group);
    const shown = list.filter((p) => Number.isFinite(p.values[x].value) && Number.isFinite(p.values[y].value));
    const scale = (axis: AxisName, from: number, to: number) => {
      const all = shown.flatMap((p) => [p.values[axis].low, p.values[axis].high, p.values[axis].value]).filter(Number.isFinite);
      const min = Math.min(...all), max = Math.max(...all);
      const pad = (max - min || Math.abs(max) || 1) * 0.08;
      const lo = min - pad, hi = max + pad;
      return { at: (v: number) => from + ((v - lo) / (hi - lo)) * (to - from), ticks: [0, 1, 2, 3, 4].map((i) => lo + ((hi - lo) * i) / 4) };
    };
    let plot = '<p>No profile has both values.</p>';
    if (shown.length) {
      const sx = scale(x, L, W - R), sy = scale(y, H - B, T);
      const grid = sx.ticks.map((v) => `<text x="${sx.at(v)}" y="${H - B + 18}" text-anchor="middle">${format(v)}</text>`).join('') +
        sy.ticks.map((v) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${sy.at(v)}" y2="${sy.at(v)}"/><text x="${L - 8}" y="${sy.at(v) + 4}" text-anchor="end">${format(v)}</text>`).join('');
      const front = shown.filter((p) => p.onFrontier).sort((a, b) => a.values[x].value - b.values[x].value);
      const line = `<polyline class="front" points="${front.map((p) => `${sx.at(p.values[x].value)},${sy.at(p.values[y].value)}`).join(' ')}"/>`;
      const points = shown.map((p) => {
        const cx = sx.at(p.values[x].value), cy = sy.at(p.values[y].value);
        const kind = p.onFrontier ? 'on' : 'off';
        return `<g class="${kind}"><title>${escape(p.name)}\n${AXES[x].label}: ${cell(p.values[x])}\n${AXES[y].label}: ${cell(p.values[y])}</title>` +
          `<line class="ci" x1="${sx.at(p.values[x].low)}" x2="${sx.at(p.values[x].high)}" y1="${cy}" y2="${cy}"/>` +
          `<line class="ci" x1="${cx}" x2="${cx}" y1="${sy.at(p.values[y].low)}" y2="${sy.at(p.values[y].high)}"/>` +
          `<circle cx="${cx}" cy="${cy}" r="6"/><text x="${cx + 9}" y="${cy - 8}">${list.indexOf(p) + 1}</text></g>`;
      }).join('');
      plot = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${AXES[y].label} against ${AXES[x].label}">${grid}${line}${points}` +
        `<text x="${(L + W - R) / 2}" y="${H - 8}" text-anchor="middle">${AXES[x].label} (${AXES[x].better} is better)</text>` +
        `<text transform="translate(14 ${(T + H - B) / 2}) rotate(-90)" text-anchor="middle">${AXES[y].label} (${AXES[y].better} is better)</text></svg>`;
    }
    const rows = list.map((p, i) => `<tr><td>${i + 1}${p.onFrontier ? ' ★' : ''}</td><td>${escape(p.name)}</td><td>${p.trials} (${p.runs})</td><td>${cell(p.values[x])}</td><td>${cell(p.values[y])}</td></tr>`).join('');
    return `<h2>${escape(group)}</h2>${plot}<table><tr><th></th><th>Profile</th><th>Trials (runs)</th><th>${AXES[x].label}</th><th>${AXES[y].label}</th></tr>${rows}</table>`;
  });
  return `<!DOCTYPE html>
<meta charset="utf-8"><title>Pareto: ${AXES[y].label} against ${AXES[x].label}</title>
<style>
:root{color-scheme:light dark;--bg:#fcfcfb;--ink:#0b0b0b;--muted:#52514e;--grid:#e4e3df;--on:#2a78d6}
@media (prefers-color-scheme:dark){:root{--bg:#1a1a19;--ink:#fff;--muted:#c3c2b7;--grid:#383835;--on:#3987e5}}
body{background:var(--bg);color:var(--ink);font:14px system-ui,sans-serif;max-width:760px;margin:24px auto;padding:0 16px}
svg{width:100%;height:auto}svg text{fill:var(--muted);font-size:12px}
.grid{stroke:var(--grid)}.front{fill:none;stroke:var(--on);stroke-width:2}
circle{stroke:var(--bg);stroke-width:2}.on circle{fill:var(--on)}.off circle{fill:var(--muted)}
.ci{stroke:var(--muted);opacity:.35}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid var(--grid);padding:4px 8px;text-align:left}
</style>
<h1>${AXES[y].label} against ${AXES[x].label}</h1>
<p>Blue points and line are the Pareto frontier (★). Whiskers are 95% intervals from resampling cases.</p>
${sections.join('\n')}
`;
}

export interface HistoryRun {
  readonly group: string;
  readonly at: string;
  readonly commit: string;
  readonly profile: string;
  readonly trials: number;
  readonly failed: number;
  readonly value: Value;
  /** Against the previous run of the same models and effort on this suite. */
  readonly change: (Value & { readonly verdict: 'better' | 'worse' | 'noise' }) | null;
}

/** The difference between two runs, resampling the cases they share together. */
function change(before: Map<string, Sums>, after: Map<string, Sums>, axis: AxisName): HistoryRun['change'] {
  const ids = [...after.keys()].filter((id) => before.has(id)).sort();
  const { of, better } = AXES[axis];
  const delta = (picks: ReadonlyArray<number>) => of(total(picks.map((i) => after.get(ids[i]) as Sums))) - of(total(picks.map((i) => before.get(ids[i]) as Sums)));
  const value = delta(ids.map((_, i) => i));
  if (!Number.isFinite(value)) return null;
  const { low, high } = interval(resample(ids.length).map(delta));
  const sign = better === 'higher' ? 1 : -1;
  const verdict = low > 0 ? (sign > 0 ? 'better' : 'worse') : high < 0 ? (sign > 0 ? 'worse' : 'better') : 'noise';
  return { value, low, high, verdict };
}

/** Every run in time order, one entry per profile it ran. */
export function historyRuns(rows: ReadonlyArray<LedgerRow>, axis: AxisName, prices: Prices): HistoryRun[] {
  const groupOf = groupNames(rows);
  const runs = new Map<string, LedgerRow[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.runId, profileKey(row, groupOf(row))]);
    const list = runs.get(key);
    if (list) list.push(row); else runs.set(key, [row]);
  }
  const previous = new Map<string, Map<string, Sums>>();
  return [...runs.values()].sort((a, b) => a[0].generatedAt.localeCompare(b[0].generatedAt)).map((list) => {
    const r = list[0];
    const series = JSON.stringify([groupOf(r), r.llmModel, r.effort, r.decisionModel]);
    const sums = caseSums(list, prices);
    const before = previous.get(series);
    previous.set(series, sums);
    return {
      group: groupOf(r),
      at: r.generatedAt,
      commit: r.gitCommit?.slice(0, 7) ?? 'unknown',
      profile: profileName(r),
      trials: list.length,
      failed: list.filter((row) => row.status !== 'ok').length,
      value: values(list, prices)[axis],
      change: before ? change(before, sums, axis) : null,
    };
  });
}

export function historyReport(runs: ReadonlyArray<HistoryRun>, axis: AxisName): string {
  const lines = [`# ${AXES[axis].label} over time`, '', `${AXES[axis].better === 'higher' ? 'Higher' : 'Lower'} is better. Change is against the previous run of the same models and effort; "noise" means its 95% interval includes zero.`];
  for (const group of new Set(runs.map((r) => r.group))) {
    lines.push('', `## ${group}`, '', `| Run | Commit | Profile | Trials (failed) | ${AXES[axis].label} | Change |`, '| --- | --- | --- | --- | --- | --- |');
    for (const r of runs.filter((q) => q.group === group)) {
      const delta = r.change ? `${r.change.value > 0 ? '+' : ''}${cell(r.change)} ${r.change.verdict}` : '—';
      lines.push(`| ${r.at.slice(0, 16).replace('T', ' ')} | ${r.commit} | ${tableText(r.profile)} | ${r.trials} (${r.failed}) | ${cell(r.value)} | ${delta} |`);
    }
  }
  return lines.join('\n');
}
