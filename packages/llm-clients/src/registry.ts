/**
 * Provider registry: provider id → factory.
 *
 * This is every provider with an adapter. Which of them a review can use is
 * decided by `agentic-review/src/providers.ts`, which checks `llm-provider`.
 */

import type { ProviderConfig } from '@jander99/ai-review-review-contract';
import type { LlmClient, LlmClientFactory } from './types';
import { LlmError } from './errors';
import { createOpenAiClient } from './adapters/openai';
import { createAnthropicClient } from './adapters/anthropic';
import { createGeminiClient } from './adapters/gemini';

const factories: Record<string, LlmClientFactory> = {
  openai: createOpenAiClient,
  anthropic: createAnthropicClient,
  gemini: createGeminiClient,
};

export function registerLlmProvider(provider: string, factory: LlmClientFactory): void {
  factories[provider] = factory;
}

export function listLlmProviders(): string[] {
  return Object.keys(factories).sort();
}

export function createLlmClient(provider: string, config: ProviderConfig): LlmClient {
  const factory = factories[provider];
  if (!factory) {
    throw new LlmError('other', `llm-provider must be one of: ${listLlmProviders().join(', ')} (received '${provider}')`, provider);
  }
  if (!config.apiKey) {
    throw new LlmError('other', 'llm-api-key is required', provider);
  }
  if (!config.model) {
    throw new LlmError('other', 'llm-model is required', provider);
  }
  return factory(config);
}
