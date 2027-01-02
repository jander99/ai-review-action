/**
 * Runner: the real review pipeline, run N times per case, with clients
 * injected so tests can use fakes. Proposed findings are captured by
 * wrapping the LLM client, since the pipeline only reports what survived.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { transcriptOf, type Transcript } from '@jander99/ai-review-agentic-review';
import type { DecideRequest, DecisionClient } from '@jander99/ai-review-decisions';
import { DEFAULT_THRESHOLDS, parseUnifiedDiff, type PolicyThresholds } from '@jander99/ai-review-review-contract';
import { parseJudgeAnswers, reviewDiff, runPool, runReviewPipeline, type ProposerClient, type ProposerPrompts, type ReviewPipelineResult } from '@jander99/ai-review-review-pipeline';
import type { CallRecord, EvalCase, Finding, JudgedScore, RunObservation } from './types';

/** The action's own code review prompt, so the benchmark measures what people run. */
export const TASK_PROMPT =
  `${readFileSync(join(__dirname, '..', '..', '..', 'prompts', 'code.md'), 'utf8').trim()}\n\n` +
  'Dependency lockfiles and generated bundles are omitted from this change; do not report them as missing or out of date.';

export interface RunClients {
  readonly llm: ProposerClient;
  readonly decisions: DecisionClient;
  readonly prompts: ProposerPrompts;
  /** Reads a changed file as the change leaves it. Needed by large cases, which do not carry them all. */
  readonly readFile?: (path: string) => string | undefined;
  /** Rewrites a decision request before it is recorded and sent. */
  readonly evidence?: (req: DecideRequest) => DecideRequest;
}

export interface RunOptions {
  readonly runs: number;
  readonly concurrency: number;
  readonly thresholds?: PolicyThresholds;
  readonly maxOutputTokens?: number;
  readonly maxFindings?: number;
  readonly log?: (m: string) => void;
  /** Called as each run finishes, with every provider call it made. */
  readonly onRun?: (o: RunObservation, calls: ReadonlyArray<CallRecord>) => void;
}

/** Saved text is capped so a runaway model cannot bloat results.json. */
const MAX_TEXT = 4000;
const TEXT_FIELDS = ['title', 'claim', 'evidence', 'category'] as const;

/** The saved form of a finding: location and text, nothing else the model sent. */
const toFinding = (f: Finding): Finding => ({
  file: f.file,
  startLine: f.startLine,
  endLine: f.endLine,
  ...Object.fromEntries(TEXT_FIELDS.flatMap((k) => (typeof f[k] === 'string' ? [[k, (f[k] as string).slice(0, MAX_TEXT)]] : []))),
});

/** An unjudged finding carries a placeholder severity; leave it out. */
const toRuled = (p: ReviewPipelineResult['kept'][number]): Finding => ({
  ...toFinding(p.finding),
  ...(p.pSupported === null ? {} : { severity: p.severity }),
});

/** The finding a judge request is about; undefined for the triage request. */
function judgedFinding(req: DecideRequest): Finding | undefined {
  try {
    return (JSON.parse(req.state) as { untrusted?: { finding?: Finding } }).untrusted?.finding;
  } catch {
    return undefined;
  }
}

const errorRecord = (err: unknown) => {
  const e = err as { kind?: string; status?: number; details?: unknown; usage?: unknown };
  return { message: err instanceof Error ? err.message : String(err), kind: e?.kind, status: e?.status, details: e?.details, usage: e?.usage };
};

export async function runCase(
  c: EvalCase,
  run: number,
  clients: RunClients,
  thresholds: PolicyThresholds,
  maxOutputTokens?: number,
  calls: CallRecord[] = [],
  maxFindings?: number,
  contextRadius?: number,
): Promise<RunObservation> {
  let proposed: Finding[] = [];
  let llmCalls = 0;
  const llmModels = new Set<string>();
  const judgeModels = new Set<string>();
  const resolved = () =>
    llmModels.size || judgeModels.size ? { resolvedModels: { llm: [...llmModels].sort(), decision: [...judgeModels].sort() } } : {};
  const base = clients.llm;
  const record = async <R>(type: CallRecord['type'], request: unknown, call: () => Promise<R>): Promise<R> => {
    const at = Date.now();
    try {
      const response = await call();
      const { transcript, ...reply } = response as { transcript?: Transcript };
      calls.push({ type, ms: Date.now() - at, request, response: reply, ...(transcript ? { transcript } : {}) });
      return response;
    } catch (err) {
      const transcript = transcriptOf(err);
      calls.push({ type, ms: Date.now() - at, request, error: errorRecord(err), ...(transcript ? { transcript } : {}) });
      throw err;
    }
  };
  const agent: { lookups?: number; turns?: number } = {};
  const breakdown: { llmReasoning?: number; llmCachedIn?: number } = {};
  const llm: ProposerClient = {
    provider: base.provider,
    capabilities: base.capabilities,
    async complete<T>(req: Parameters<ProposerClient['complete']>[0]) {
      llmCalls += 1;
      // The case holds the whole diff already.
      const { change: _change, ...logged } = req;
      const res = await record('llm', logged, () => base.complete<T>(req));
      if (res.usage.reasoningTokens !== undefined) breakdown.llmReasoning = (breakdown.llmReasoning ?? 0) + res.usage.reasoningTokens;
      if (res.usage.cachedInputTokens !== undefined) breakdown.llmCachedIn = (breakdown.llmCachedIn ?? 0) + res.usage.cachedInputTokens;
      if (res.model) llmModels.add(res.model);
      // Extra to the interface; only the agentic client reports them.
      const { lookups, turns } = res as { lookups?: unknown; turns?: unknown };
      if (Array.isArray(lookups)) agent.lookups = (agent.lookups ?? 0) + lookups.length;
      if (typeof turns === 'number') agent.turns = (agent.turns ?? 0) + turns;
      const list = (res.value as { findings?: unknown })?.findings;
      if (Array.isArray(list)) {
        proposed = list.filter((f): f is Finding => typeof f?.file === 'string' && Number.isFinite(f.startLine) && Number.isFinite(f.endLine)).map(toFinding);
      }
      return res;
    },
  };
  // One slot per judge call, taken when it starts, so the order is the pipeline's.
  const judged: Array<JudgedScore | undefined> = [];
  const decisions: DecisionClient = {
    provider: clients.decisions.provider,
    capabilities: clients.decisions.capabilities,
    async decide(req) {
      const sent = clients.evidence?.(req) ?? req;
      const finding = judgedFinding(req);
      const slot = finding ? judged.push(undefined) - 1 : -1;
      const res = await record('decision', sent, () => clients.decisions.decide(sent));
      if (res.model) judgeModels.add(res.model);
      if (finding) {
        // The judge is not shown the category, so take it from the proposal.
        const category = proposed.find((f) => f.file === finding.file && f.title === finding.title && f.claim === finding.claim)?.category;
        const { pSupported, severity } = parseJudgeAnswers(res, []);
        judged[slot] = { finding: toFinding({ ...finding, category }), pSupported, severity };
      }
      return res;
    },
  };
  const started = Date.now();
  // Cut as the action cuts it.
  const diff = reviewDiff(c.diff);
  const readFile = (path: string) => c.files[path] ?? clients.readFile?.(path);
  const files = c.large
    ? parseUnifiedDiff(diff).flatMap(({ path, status }) => {
        const text = status === 'deleted' ? undefined : readFile(path);
        return text === undefined ? [] : [{ path, text }];
      })
    : Object.entries(c.files).map(([path, text]) => ({ path, text }));
  const empty = { proposed: [], kept: [], uncertain: [], llmCalls, tokens: { llmIn: 0, llmOut: 0, decisionIn: 0 } };
  try {
    const result = await runReviewPipeline(
      {
        title: c.title,
        diff,
        diffTruncated: diff.length < c.diff.length,
        fullDiff: c.diff,
        readFile,
        files,
        repoInstructions: [],
        taskPrompt: TASK_PROMPT,
        priorFindings: [],
      },
      { llm, decisions, prompts: clients.prompts, thresholds, maxOutputTokens, maxFindings, contextRadius, log: () => {} },
    );
    return {
      caseId: c.id,
      run,
      status: result.status,
      ...(result.failureReason ? { error: result.failureReason } : {}),
      proposed,
      kept: result.kept.map(toRuled),
      uncertain: result.uncertain.map(toRuled),
      ...(result.status === 'ok' ? { judged: judged.filter((j) => j !== undefined) } : {}),
      ms: Date.now() - started,
      llmCalls,
      ...agent,
      tokens: { llmIn: result.usage.llmInputTokens, llmOut: result.usage.llmOutputTokens, decisionIn: result.usage.decisionInputTokens, ...breakdown },
      ...resolved(),
    };
  } catch (err) {
    return { caseId: c.id, run, status: 'failed', error: err instanceof Error ? err.message : String(err), ...empty, llmCalls, ...agent, ms: Date.now() - started, ...resolved() };
  }
}

/** Every (case, run) pair through a bounded pool; output keeps case then run order. */
export async function runCases(
  cases: ReadonlyArray<EvalCase>,
  /** Builds one run's clients: a review reads its own case's repository. */
  clientsFor: (c: EvalCase) => RunClients,
  opts: RunOptions,
): Promise<RunObservation[]> {
  const jobs = cases.flatMap((c) => Array.from({ length: opts.runs }, (_, run) => ({ c, run })));
  const settled = await runPool(jobs, Math.max(1, opts.concurrency), async ({ c, run }) => {
    const calls: CallRecord[] = [];
    const o = await runCase(c, run, clientsFor(c), opts.thresholds ?? DEFAULT_THRESHOLDS, opts.maxOutputTokens, calls, opts.maxFindings);
    opts.onRun?.(o, calls);
    opts.log?.(`${c.id} run ${run + 1}/${opts.runs}: ${o.status}, proposed ${o.proposed.length}, kept ${o.kept.length}${o.error ? ` (${o.error})` : ''}`);
    return o;
  });
  // runCase never throws, so every slot is ok.
  return settled.map((s) => (s as { ok: true; value: RunObservation }).value);
}
