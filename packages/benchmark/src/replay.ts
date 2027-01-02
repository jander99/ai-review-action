/**
 * Run saved proposals through the current pipeline again. The proposer's
 * replies and the triage answer always come from the run's call logs. The
 * judge's answers do too, unless a live judge is given: then only the judge
 * is called, so a judge change can be measured on the same proposals.
 */

import type { DecideRequest, DecideResult, DecisionClient } from '@jander99/ai-review-decisions';
import { LlmError, type LlmClient, type LlmErrorKind } from '@jander99/ai-review-llm-clients';
import type { PolicyThresholds } from '@jander99/ai-review-review-contract';
import type { ProposerPrompts } from '@jander99/ai-review-review-pipeline';
import { runCase } from './run';
import type { CallRecord, EvalCase, RunObservation } from './types';

/** Added to a result made by `replay`; the ledger and baselines refuse it. */
export interface ReplayStamp {
  readonly startedAt: string | null;
  readonly gitCommit: string | null;
  /** The prompts the saved proposals came from. */
  readonly promptHash: string | null;
  readonly judge: 'recorded' | 'live';
  /** Set when the judge was shown another number of lines around each finding. */
  readonly contextRadius?: number;
  /** Triage and proposer requests this checkout words differently; their saved replies were used anyway. */
  readonly changedRequests: number;
}

export interface SavedRun {
  readonly observation: RunObservation;
  readonly calls: ReadonlyArray<CallRecord>;
}

export interface ReplayOptions {
  readonly prompts: ProposerPrompts;
  readonly thresholds: PolicyThresholds;
  readonly maxOutputTokens?: number;
  readonly maxFindings?: number;
  /** The recorded clients' limits: they decide what is cut from a request. */
  readonly capabilities: { readonly llm: LlmClient['capabilities']; readonly decision: DecisionClient['capabilities'] };
  /** Reads a large case's other files. */
  readonly readFile?: (path: string) => string | undefined;
  /** Calls this judge instead of reading the recorded answers. */
  readonly judge?: DecisionClient;
  /** Changes what the judge is asked, so it needs `judge`. */
  readonly contextRadius?: number;
}

interface JudgeState {
  readonly untrusted?: { readonly finding?: Readonly<Record<string, unknown>>; citedCode?: unknown };
}

const stateOf = (req: DecideRequest): JudgeState | undefined => {
  try {
    return JSON.parse(req.state) as JudgeState;
  } catch {
    return undefined;
  }
};

/** Identifies the finding a judge request is about; undefined for triage. */
const findingKey = (req: DecideRequest): string | undefined => {
  const f = stateOf(req)?.untrusted?.finding;
  return f && JSON.stringify([f.file, f.startLine, f.endLine, f.title, f.claim]);
};

const same = (a: DecideRequest, b: DecideRequest) => JSON.stringify([a.state, a.questions]) === JSON.stringify([b.state, b.questions]);

function answer<R>(call: CallRecord, provider: string): R {
  if (call.error === undefined) return call.response as R;
  const e = call.error as { message?: string; kind?: LlmErrorKind; status?: number; details?: string; usage?: LlmError['usage'] };
  const message = e.message ?? 'recorded error';
  throw e.kind ? new LlmError(e.kind, message, provider, e.status, e.details, e.usage) : new Error(message);
}

export async function replayRun(c: EvalCase, saved: SavedRun, opts: ReplayOptions): Promise<{ observation: RunObservation; changedRequests: number }> {
  const where = `${c.id} run ${saved.observation.run + 1}`;
  const proposals = saved.calls.filter((x) => x.type === 'llm');
  const decided = saved.calls.filter((x) => x.type === 'decision').map((call) => ({ call, request: call.request as DecideRequest, used: false }));
  const triage = decided.find((x) => findingKey(x.request) === undefined);
  let changedRequests = 0;
  // runCase turns a client error into a failed review; a gap in the log is not one.
  let gap: Error | undefined;
  const missing = (what: string): never => {
    gap ??= new Error(`${where}: ${what}`);
    throw gap;
  };

  const llm: LlmClient = {
    provider: 'replay',
    capabilities: opts.capabilities.llm,
    async complete(req) {
      const call = proposals.shift() ?? missing('the pipeline asks the proposer more often than the saved run did, so it cannot be replayed');
      const was = call.request as { system?: string; prompt?: string };
      if (was.system !== req.system || was.prompt !== req.prompt) changedRequests += 1;
      return answer(call, 'replay');
    },
  };
  const decisions: DecisionClient = {
    provider: 'replay',
    capabilities: opts.capabilities.decision,
    async decide(req) {
      if (findingKey(req) === undefined) {
        if (!triage) return missing('no triage call was saved');
        if (!same(triage.request, req)) changedRequests += 1;
        return answer<DecideResult>(triage.call, 'replay');
      }
      if (opts.judge) return opts.judge.decide(req);
      const hit = decided.find((x) => !x.used && same(x.request, req));
      if (!hit) return missing('the judge would now be asked something the saved run did not ask; pass --judge to call it');
      hit.used = true;
      return answer<DecideResult>(hit.call, 'replay');
    },
  };
  /** Lines an agentic reviewer cited were read from the repository; take them from the log. */
  const evidence = (req: DecideRequest): DecideRequest => {
    const key = findingKey(req);
    const was = key && decided.find((x) => findingKey(x.request) === key);
    const citedCode = was ? stateOf(was.request)?.untrusted?.citedCode : undefined;
    const state = citedCode === undefined ? undefined : stateOf(req);
    if (!state?.untrusted) return req;
    state.untrusted.citedCode = citedCode;
    return { ...req, state: JSON.stringify(state, null, 2) };
  };

  const observation = await runCase(c, saved.observation.run, { llm, decisions, evidence, prompts: opts.prompts, readFile: opts.readFile }, opts.thresholds, opts.maxOutputTokens, [], opts.maxFindings, opts.contextRadius);
  if (gap) throw gap;
  // Replaying takes no time worth reporting; the recorded review did.
  return { observation: { ...observation, ms: saved.observation.ms }, changedRequests };
}
