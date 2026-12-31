/**
 * Agentic review: the proposer is a small agent that may search and read the
 * repository before it answers, and cites the lines each finding rests on.
 * Code reads those lines and hands them to the judge. Triage, policy and
 * thresholds are the one-shot ones.
 */

import type { DecideRequest } from '@jander99/ai-review-decisions';
import type { LlmClient, LlmRequest, LlmResult } from '@jander99/ai-review-llm-clients';
import { redactSecret } from '@jander99/ai-review-review-contract';
import type { ProposerPrompts } from '@jander99/ai-review-review-pipeline';
import { AGENTIC_PROMPTS, runAgent, type AgentConfig } from './agent';
import type { RepoView } from './repo-view';
import { transcriptOf, withTranscript } from './transcript';
import { citeKey, citedCode, withCitedCode, type Cite, type CitedCode } from './tools';

export * from './agent';
export * from './file-window';
export * from './providers';
export * from './repo-view';
export * from './tools';
export * from './transcript';

export interface AgenticClients {
  readonly llm: LlmClient;
  /** Pass these to the pipeline: its own default says nothing can be looked up. */
  readonly prompts: ProposerPrompts;
  /** Adds a finding's cited lines to the judge request that rules on it. */
  readonly evidence: (req: DecideRequest) => DecideRequest;
}

/** Clients for one review of one repository. `base` supplies provider and limits; tests pass their own `run`. */
export function agenticClients(base: LlmClient, config: AgentConfig, repo: RepoView, maxJudgeTokens?: number, run: typeof runAgent = runAgent): AgenticClients {
  const cited = new Map<string, CitedCode[]>();
  const llm: LlmClient = {
    provider: base.provider,
    capabilities: base.capabilities,
    async complete<T>(req: LlmRequest): Promise<LlmResult<T>> {
      try {
        const ran = await run({ system: req.system, prompt: req.prompt, maxTokens: req.maxTokens, config, repo });
        const reported = (ran.findings as { findings?: unknown }).findings;
        if (!Array.isArray(reported)) throw withTranscript(new Error('the agent reported no findings list'), ran.transcript);
        const findings = reported as Array<{ file: string; title: string; cites?: Cite[] }>;
        // The pipeline keeps the first of two findings with one file and title.
        for (const f of findings) {
          const key = citeKey(f.file, f.title);
          if (!cited.has(key)) cited.set(key, citedCode(repo, f.cites ?? []));
        }
        return {
          value: { findings: findings.map(({ cites: _cites, ...finding }) => finding) } as T,
          usage: ran.usage,
          model: config.model,
          // Extra to the interface: the benchmark keeps it in its call log.
          ...{ lookups: ran.lookups, turns: ran.turns, resends: ran.resends, cites: findings.map((f) => f.cites ?? []), transcript: ran.transcript },
        };
      } catch (err) {
        const message = redactSecret(err instanceof Error ? err.message : String(err), config.apiKey);
        // The original error can hold the key, so only the redacted text goes on.
        throw withTranscript(Object.assign(new Error(message), { cause: message }), transcriptOf(err));
      }
    },
  };
  return { llm, prompts: AGENTIC_PROMPTS, evidence: (req) => withCitedCode(req, cited, maxJudgeTokens) };
}
