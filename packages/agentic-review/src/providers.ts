/**
 * The proposing LLM providers the action knows, and whether the agent can run
 * on them yet. To add one, give `runAgent` its pi stream and model settings,
 * then turn it on here.
 */
const LLM_PROVIDERS: ReadonlyMap<string, boolean> = new Map([['openai', true], ['anthropic', false], ['gemini', false]]);

/** The provider to use, `openai` when unset. Throws for one the agent cannot run on. */
export function parseLlmProvider(raw: string): string {
  const provider = raw.trim() || 'openai';
  const supported = LLM_PROVIDERS.get(provider);
  if (supported === undefined) {
    throw new Error(`llm-provider must be one of: ${[...LLM_PROVIDERS.keys()].join(', ')} (received '${raw}')`);
  }
  if (!supported) {
    throw new Error(`llm-provider '${provider}' is not supported yet: reviews are now agentic, and that works only with openai or an OpenAI-compatible llm-base-url. Use llm-provider: openai, or stay on v2`);
  }
  return provider;
}
