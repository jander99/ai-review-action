/**
 * Read a run's call logs: where the tokens went, what the agent looked up, and
 * which bugs were lost where; or one review as a conversation. No calls.
 */

import type { DecideRequest, DecideResult } from '@jander99/ai-review-decisions';
import type { Cite, TranscriptMessage } from '@jander99/ai-review-agentic-review';
import type { LlmUsage } from '@jander99/ai-review-llm-clients';
import type { SavedRun } from './replay';
import { matchesBug } from './score';
import type { CallRecord, EvalCase } from './types';

export interface Trial {
  readonly model: string;
  readonly saved: SavedRun;
  /** Names the run the trial came from, when several are read together. */
  readonly source?: string;
}

type AssistantTurn = Extract<TranscriptMessage, { role: 'assistant' }>;
type Spend = Required<LlmUsage>;

const NONE: Spend = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cachedInputTokens: 0 };
const plus = (a: Spend, b?: Partial<LlmUsage>): Spend => ({
  inputTokens: a.inputTokens + (b?.inputTokens ?? 0),
  outputTokens: a.outputTokens + (b?.outputTokens ?? 0),
  reasoningTokens: a.reasoningTokens + (b?.reasoningTokens ?? 0),
  cachedInputTokens: a.cachedInputTokens + (b?.cachedInputTokens ?? 0),
});

const turnsOf = (call: CallRecord): AssistantTurn[] => (call.transcript?.messages ?? []).filter((m): m is AssistantTurn => m.role === 'assistant');

/** What one call was billed, also when it failed: a transcript or the error may still say. */
function spendOf(call: CallRecord): Spend {
  if (call.transcript) return turnsOf(call).reduce((sum, t) => plus(sum, t.usage), NONE);
  const of = (v: unknown) => (v as { usage?: Partial<LlmUsage> } | undefined)?.usage;
  return plus(NONE, of(call.response) ?? of(call.error));
}

export interface Lookup {
  readonly name: string;
  readonly argument: string;
  readonly result: string;
  /** Some finding cited lines of a file this lookup showed. */
  readonly cited: boolean;
}

const citesOf = (call: CallRecord): Cite[] => ((call.response as { cites?: Cite[][] } | undefined)?.cites ?? []).flat();

export function lookupsOf(call: CallRecord): Lookup[] {
  const messages = call.transcript?.messages ?? [];
  const results = new Map(messages.flatMap((m) => (m.role === 'tool' ? [[m.id, m.text] as const] : [])));
  const cited = [...new Set(citesOf(call).map((c) => c.file))];
  return turnsOf(call).flatMap((t) => t.toolCalls).filter((c) => c.name === 'search' || c.name === 'read_file').map((c) => {
    const args = (c.arguments ?? {}) as { text?: string; path?: string };
    const result = results.get(c.id) ?? '';
    const lines = result.split('\n');
    return {
      name: c.name,
      argument: c.name === 'search' ? String(args.text ?? '') : String(args.path ?? ''),
      result,
      cited: cited.some((file) => (c.name === 'search' ? lines.some((l) => l.startsWith(`${file}:`)) : args.path === file)),
    };
  });
}

const n = (v: number) => Math.round(v).toLocaleString('en-US');
const pct = (part: number, whole: number) => (whole ? `${Math.round((100 * part) / whole)}%` : '–');
const cell = (s: string) => s.replace(/[\\|]/g, '\\$&').replace(/\s+/g, ' ');
const table = (head: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>): string =>
  [`| ${head.join(' | ')} |`, `|${head.map((_, i) => (i ? '---:' : '---')).join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');

/** Control characters in model or repository text could drive the terminal. */
const printable = (s: string) => s.replace(/[^\P{Cc}\t\n]/gu, '');

const TOP = 10;
const nameOf = ({ saved: { observation: o }, source }: Trial) => `${source ? `${source} ` : ''}${o.caseId} run ${o.run + 1}`;

function summaryOf(trials: ReadonlyArray<Trial>, cases: ReadonlyMap<string, EvalCase>): string {
  const reviews = trials.map((t) => {
    const llm = t.saved.calls.filter((c) => c.type === 'llm');
    const decisions = t.saved.calls.filter((c) => c.type === 'decision');
    return {
      ...t,
      llm,
      proposer: llm.reduce((sum, c) => plus(sum, spendOf(c)), NONE),
      judge: decisions.reduce((sum, c) => plus(sum, spendOf(c)), NONE).inputTokens,
      judgeCalls: decisions.length,
    };
  });
  const count = reviews.length;
  const total = reviews.reduce((sum, r) => plus(sum, r.proposer), NONE);
  const judge = reviews.reduce((sum, r) => sum + r.judge, 0);
  const out: string[] = [];

  out.push('### Tokens', '', table(['Stage', 'Per review', 'Total', 'Share'], [
    ['Proposer input', n(total.inputTokens / count), n(total.inputTokens), '100%'],
    ['…of it cached', n(total.cachedInputTokens / count), n(total.cachedInputTokens), pct(total.cachedInputTokens, total.inputTokens)],
    ['Proposer output', n(total.outputTokens / count), n(total.outputTokens), '100%'],
    ['…of it reasoning', n(total.reasoningTokens / count), n(total.reasoningTokens), pct(total.reasoningTokens, total.outputTokens)],
    ['Judge input', n(judge / count), n(judge), '100%'],
  ]), '');

  const byCase = [...new Set(reviews.map((r) => r.saved.observation.caseId))].map((id) => {
    const mine = reviews.filter((r) => r.saved.observation.caseId === id);
    const spend = mine.reduce((sum, r) => plus(sum, r.proposer), NONE);
    return { id, runs: mine.length, in: spend.inputTokens / mine.length, out: spend.outputTokens / mine.length };
  }).sort((a, b) => b.in + b.out - a.in - a.out);
  out.push(`### Most proposer tokens per review (${Math.min(TOP, byCase.length)} of ${byCase.length} cases)`, '', table(['Case', 'Reviews', 'Input', 'Output'], byCase.slice(0, TOP).map((c) => [c.id, String(c.runs), n(c.in), n(c.out)])), '');

  const agentic = reviews.flatMap((r) => r.llm).filter((c) => c.transcript);
  if (agentic.length) {
    const longest = Math.max(...agentic.map((c) => turnsOf(c).length));
    out.push('### Agent turns', '', table(['Turn', 'Reviews', 'Input', 'New input', 'Output', 'Reasoning'], Array.from({ length: longest }, (_, i) => {
      const at = agentic.flatMap((c) => turnsOf(c)[i] ?? []);
      const s = at.reduce((sum, t) => plus(sum, t.usage), NONE);
      return [String(i + 1), String(at.length), n(s.inputTokens / at.length), n((s.inputTokens - s.cachedInputTokens) / at.length), n(s.outputTokens / at.length), n(s.reasoningTokens / at.length)];
    })), '', 'Averages per review that reached the turn. New input is input the provider did not serve from its cache.', '');
    const lookups = agentic.flatMap(lookupsOf);
    if (lookups.length) {
      out.push('### Lookups', '', table(['Tool', 'Calls', 'Characters returned, mean', 'Showed a file a finding cites'], ['search', 'read_file'].flatMap((name) => {
        const mine = lookups.filter((l) => l.name === name);
        return mine.length ? [[name, String(mine.length), n(mine.reduce((sum, l) => sum + l.result.length, 0) / mine.length), `${mine.filter((l) => l.cited).length} (${pct(mine.filter((l) => l.cited).length, mine.length)})`]] : [];
      })), '', 'A lookup that rules a suspicion out is useful too, and is not counted as cited.', '');
    }
  } else if (reviews.some((r) => r.saved.observation.lookups !== undefined)) {
    out.push('No agent turns or lookup results: these logs were made before transcripts were saved.', '');
  }

  const lost: string[][] = [];
  for (const id of byCase.map((c) => c.id).sort()) {
    const mine = reviews.filter((r) => r.saved.observation.caseId === id).map((r) => r.saved.observation);
    for (const bug of cases.get(id)?.bugs ?? []) {
      const hit = (list: ReadonlyArray<Parameters<typeof matchesBug>[0]>) => list.some((f) => matchesBug(f, bug));
      const proposed = mine.filter((o) => hit(o.proposed));
      const kept = proposed.filter((o) => hit(o.kept));
      if (kept.length === mine.length) continue;
      // The best chance the bug had in each review that lost it at the judge.
      const scores = proposed.filter((o) => !hit(o.kept)).flatMap((o) => {
        const p = (o.judged ?? []).filter((j) => matchesBug(j.finding, bug)).map((j) => j.pSupported).filter((v): v is number => typeof v === 'number');
        return p.length ? [Math.max(...p)] : [];
      });
      lost.push([`${id} / ${bug.id}`, String(mine.length), String(mine.length - proposed.length), String(proposed.length - kept.length), scores.length ? scores.map((p) => p.toFixed(2)).join(', ') : '–']);
    }
  }
  lost.sort((a, b) => Number(b[3]) - Number(a[3]) || Number(b[2]) - Number(a[2]));
  if (lost.length) out.push('### Bugs not kept in every review', '', table(['Bug', 'Reviews', 'Not proposed', 'Lost at the judge', 'Judge scores when lost'], lost), '');

  const falses = reviews.flatMap((r) => r.saved.observation.kept
    .filter((f) => cases.has(r.saved.observation.caseId) && !cases.get(r.saved.observation.caseId)?.bugs.some((b) => matchesBug(f, b)))
    .map((f) => [nameOf(r), `${f.file}:${f.startLine}`, printable(String(f.title ?? ''))]));
  if (falses.length) out.push('### Kept findings on no known bug', '', table(['Review', 'Where', 'Title'], falses), '');

  const failed = reviews.filter((r) => r.saved.observation.status !== 'ok');
  if (failed.length) out.push('### Failed reviews', '', ...failed.map((r) => `- ${nameOf(r)}: ${printable(r.saved.observation.error ?? r.saved.observation.status)} (${n(r.proposer.inputTokens)} in, ${n(r.proposer.outputTokens)} out)`), '');
  return out.join('\n');
}

/** Totals for each model in the logs. Cases this checkout lacks are left out of the bug tables. */
export function renderSummary(trials: ReadonlyArray<Trial>, cases: ReadonlyMap<string, EvalCase>): string {
  return [...new Set(trials.map((t) => t.model))].map((model) => {
    const mine = trials.filter((t) => t.model === model);
    return `## ${model}: ${mine.length} reviews\n\n${summaryOf(mine, cases)}`;
  }).join('\n');
}

const MAX_SHOWN = 1500;

/** One review as a conversation, in the order it happened. */
export function renderTrial({ model, saved }: Trial, opts: { readonly full?: boolean } = {}): string {
  const show = (text: string) => {
    const clean = printable(text);
    return opts.full || clean.length <= MAX_SHOWN ? clean : `${clean.slice(0, MAX_SHOWN)}\n[… ${n(clean.length - MAX_SHOWN)} more characters; --full shows them]`;
  };
  const json = (v: unknown) => show(typeof v === 'string' ? v : JSON.stringify(v, null, 2) ?? '');
  const spent = (u: Partial<LlmUsage>) => `${n(u.inputTokens ?? 0)} in (${n(u.cachedInputTokens ?? 0)} cached), ${n(u.outputTokens ?? 0)} out (${n(u.reasoningTokens ?? 0)} reasoning)`;
  const o = saved.observation;
  const out = [`# ${o.caseId} run ${o.run + 1}, ${model}: ${o.status}`, ''];
  const block = (title: string, body?: string) => out.push(`## ${title}`, '', ...(body ? [body, ''] : []));

  for (const call of saved.calls) {
    const seconds = `${(call.ms / 1000).toFixed(1)}s`;
    if (call.type === 'decision') {
      const req = call.request as DecideRequest;
      let finding: { title?: string } | undefined;
      try {
        finding = (JSON.parse(req.state) as { untrusted?: { finding?: { title?: string } } }).untrusted?.finding;
      } catch { /* the triage state need not be JSON */ }
      const answers = (call.response as DecideResult | undefined)?.answers;
      block(`${finding ? `Judge: ${printable(String(finding.title))}` : 'Triage'} (${seconds}, ${n(spendOf(call).inputTokens)} in)`);
      out.push(show(req.state), '', ...Object.entries(req.questions).map(([key, q]) => `- ${q.text} → ${JSON.stringify(answers?.[key] ?? null)}`), '');
    } else if (call.transcript) {
      block(`Proposer, ${turnsOf(call).length} turns (${seconds}, ${spent(spendOf(call))})`);
      let turn = 0;
      for (const m of call.transcript.messages) {
        if (m.role === 'assistant') {
          turn += 1;
          out.push(`### Turn ${turn}: ${m.stopReason} (${spent(m.usage)})`, '');
          if (m.reasoning) out.push('Reasoning summary:', show(m.reasoning), '');
          if (m.text) out.push(show(m.text), '');
          for (const c of m.toolCalls) out.push(`→ ${c.name} ${json(c.arguments)}${c.argumentsError ? ` (${show(c.argumentsError)})` : ''}`, '');
          if (m.error) out.push(`Error: ${show(m.error)}`, '');
        } else if (m.role === 'tool') out.push(`← ${m.name}${m.isError ? ' failed' : ''}, ${n(m.text.length)} characters`, show(m.text), '');
        else out.push(`### ${m.role === 'system' ? 'System prompt' : 'Prompt'}`, '', show(m.text), '');
      }
    } else {
      const req = call.request as { system?: string; prompt?: string };
      const { value, lookups } = (call.response ?? {}) as { value?: unknown; lookups?: string[] };
      block(`Proposer (${seconds}, ${spent(spendOf(call))})`);
      if (lookups) out.push('This agentic review was logged before transcripts were saved: the instructions for looking things up, the results and the turns are missing.', '');
      out.push('### System prompt', '', show(req.system ?? ''), '', '### Prompt', '', show(req.prompt ?? ''), '');
      if (lookups?.length) out.push('### Lookups', '', ...lookups.map((l) => `- ${show(l)}`), '');
      if (value !== undefined) out.push('### Reply', '', json(value), '');
    }
    if (call.error !== undefined) out.push(`Error: ${json((call.error as { message?: string }).message ?? call.error)}`, '');
  }
  block('Outcome');
  const list = (name: string, findings: ReadonlyArray<{ file: string; startLine: number; title?: unknown }>) => out.push(`- ${name}: ${findings.length}`, ...findings.map((f) => `  - ${f.file}:${f.startLine} ${printable(String(f.title ?? ''))}`));
  list('Proposed', o.proposed);
  list('Kept', o.kept);
  list('Uncertain', o.uncertain);
  if (o.error) out.push(`- Error: ${show(o.error)}`);
  return out.join('\n');
}
