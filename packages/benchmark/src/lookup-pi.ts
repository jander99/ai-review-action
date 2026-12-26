/**
 * The lookup agent on pi (`pi-agent-core` and `pi-ai`, not the coding agent,
 * whose tools reach the working tree and a shell). Pi has no structured output,
 * so the agent reports through a tool.
 */

import { Agent, type AgentTool } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Model } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-responses';
import { z } from 'zod';
import { LookupFindings, MAX_LINES, MAX_LOOKUPS, MAX_TURNS, readTool, searchTool, type AgentOutput, type AgentRun } from './lookup';

export const REPORT_TOOL = 'report_findings';
const REPORT_NOTE = `\n\nWhen you are done, call ${REPORT_TOOL} exactly once with your findings.`;
const CONTEXT_WINDOW = 200_000;

type Params = AgentTool['parameters'];

const object = (properties: Record<string, unknown>, required: ReadonlyArray<string>) => ({ type: 'object', additionalProperties: false, properties, required }) as unknown as Params;
const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }], details: {} });

export async function piAgent({ system, prompt, maxTokens, config, repo }: AgentRun): Promise<AgentOutput> {
  const lookups: string[] = [];
  let findings: unknown;
  let turns = 0;
  const lookup = (name: string, args: unknown, run: () => string) => {
    if (lookups.length >= MAX_LOOKUPS) return text('Lookup limit reached. Report your findings now.');
    lookups.push(`${name} ${JSON.stringify(args)}`);
    return text(run());
  };
  const tools: AgentTool[] = [
    {
      name: 'search',
      label: 'search',
      description: 'Search every file in the repository for a fixed string. Returns path:line:text.',
      parameters: object({ text: { type: 'string', minLength: 1 } }, ['text']),
      execute: async (_id, args) => lookup('search', args, () => searchTool(repo, (args as { text: string }).text)),
    },
    {
      name: 'read_file',
      label: 'read_file',
      description: `Read up to ${MAX_LINES} lines of a file by repository-relative path, from startLine.`,
      parameters: object({ path: { type: 'string' }, startLine: { type: 'integer' } }, ['path']),
      execute: async (_id, args) => {
        const { path, startLine } = args as { path: string; startLine?: number };
        return lookup('read_file', args, () => readTool(repo, path, startLine));
      },
    },
    {
      name: REPORT_TOOL,
      label: REPORT_TOOL,
      description: 'Give your findings. An empty list means you found no defects.',
      parameters: z.toJSONSchema(LookupFindings) as unknown as Params,
      execute: async (_id, args) => {
        findings = args;
        return { ...text('Recorded.'), terminate: true };
      },
    },
  ];
  const model: Model<'openai-responses'> = {
    id: config.model,
    name: config.model,
    api: 'openai-responses',
    provider: 'openai-compatible',
    baseUrl: config.baseUrl ?? 'https://api.openai.com/v1',
    reasoning: config.reasoningEffort !== undefined,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: CONTEXT_WINDOW,
    // Zero leaves the output limit to the provider, as the other modes do.
    maxTokens: maxTokens ?? 0,
  };
  const agent = new Agent({
    initialState: { systemPrompt: system + REPORT_NOTE, model, thinkingLevel: (config.reasoningEffort ?? 'off') as 'off' | 'low', tools },
    streamFn: (m, context, options) =>
      streamSimple(m as Model<'openai-responses'>, context, { ...options, apiKey: config.apiKey, timeoutMs: config.timeoutMs, maxRetries: 2 }),
    finishTurn: () => (++turns >= MAX_TURNS ? { action: 'end' } : undefined),
  });
  const failed = () => {
    // Pi reports a provider failure on the message instead of throwing.
    if (agent.state.errorMessage) throw new Error(agent.state.errorMessage);
  };
  await agent.prompt(prompt);
  failed();
  if (findings === undefined && turns < MAX_TURNS) {
    await agent.prompt(`Call ${REPORT_TOOL} with your findings now.`);
    failed();
  }
  if (findings === undefined) throw new Error(`the agent stopped after ${turns} turns without findings`);
  const replies = agent.state.messages.filter((m) => m.role === 'assistant') as AssistantMessage[];
  const sum = (of: (m: AssistantMessage) => number) => replies.reduce((n, m) => n + of(m), 0);
  return {
    findings,
    lookups,
    usage: {
      // Pi counts cached input apart; the ledger counts it as part of the input.
      inputTokens: sum((m) => m.usage.input + m.usage.cacheRead + m.usage.cacheWrite),
      outputTokens: sum((m) => m.usage.output),
      cachedInputTokens: sum((m) => m.usage.cacheRead),
      reasoningTokens: sum((m) => m.usage.reasoning ?? 0),
    },
  };
}
