/** The lookup agent on Strands Agents. */

import { Agent, BeforeToolCallEvent, NullConversationManager, tool } from '@strands-agents/sdk';
import { OpenAIModel } from '@strands-agents/sdk/models/openai';
import { z } from 'zod';
import { LOOKUP_TOOLS, LookupFindings, MAX_LINES, MAX_LOOKUPS, MAX_TURNS, readTool, searchTool, type AgentOutput, type AgentRun } from './lookup';

export async function strandsAgent({ system, prompt, maxTokens, config, repo }: AgentRun): Promise<AgentOutput> {
  const lookups: string[] = [];
  const tools = [
    tool({
      name: 'search',
      description: 'Search every file in the repository for a fixed string. Returns path:line:text.',
      inputSchema: z.object({ text: z.string().min(1) }),
      callback: ({ text }) => searchTool(repo, text),
    }),
    tool({
      name: 'read_file',
      description: `Read up to ${MAX_LINES} lines of a file by repository-relative path, from startLine.`,
      inputSchema: z.object({ path: z.string(), startLine: z.number().int().optional() }),
      callback: ({ path, startLine }) => readTool(repo, path, startLine),
    }),
  ];
  const agent = new Agent({
    model: new OpenAIModel({
      api: 'responses',
      modelId: config.model,
      apiKey: config.apiKey,
      clientConfig: { ...(config.baseUrl ? { baseURL: config.baseUrl } : {}), timeout: config.timeoutMs },
      ...(maxTokens ? { maxTokens } : {}),
      ...(config.reasoningEffort ? { params: { reasoning: { effort: config.reasoningEffort } } } : {}),
    }),
    tools,
    systemPrompt: system,
    printer: false,
    // The OpenAI SDK already retries, and the default manager may trim the diff.
    retryStrategy: null,
    conversationManager: new NullConversationManager(),
  });
  agent.addHook(BeforeToolCallEvent, (e) => {
    if (!LOOKUP_TOOLS.includes(e.toolUse.name)) return;
    if (lookups.length >= MAX_LOOKUPS) e.cancel = 'Lookup limit reached. Report your findings now.';
    else lookups.push(`${e.toolUse.name} ${JSON.stringify(e.toolUse.input)}`);
  });
  const res = await agent.invoke(prompt, { structuredOutputSchema: LookupFindings, limits: { turns: MAX_TURNS } });
  if (!res.structuredOutput) throw new Error(`the agent stopped (${res.stopReason}) without findings`);
  const usage = res.metrics?.accumulatedUsage;
  return {
    findings: res.structuredOutput,
    lookups,
    usage: {
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      ...(usage?.cacheReadInputTokens === undefined ? {} : { cachedInputTokens: usage.cacheReadInputTokens }),
    },
  };
}
