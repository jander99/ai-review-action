/**
 * LLM client interface.
 *
 * One narrow surface for "send a prompt, get schema-validated JSON back",
 * so the pipeline never knows which vendor answered.
 */

import type { ProviderCapabilities } from '@jander99/ai-review-review-contract';

export type JsonSchema = Readonly<Record<string, unknown>>;

export const DEFAULT_MAX_TOKENS = 4096;

/**
 * Default deadline for one whole request, streamed reply included. Reasoning
 * models can think for many minutes before answering; at 120s most larger
 * reviews timed out in the benchmark.
 */
export const DEFAULT_TIMEOUT_MS = 2_400_000;

export interface LlmRequest {
  readonly system: string;
  readonly prompt: string;
  readonly jsonSchema: JsonSchema;
  readonly seed?: number;
  readonly maxTokens?: number;
}

export interface LlmUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Part of outputTokens spent reasoning, when the provider reports it. */
  readonly reasoningTokens?: number;
  /** Part of inputTokens served from the provider's cache, when it reports it. */
  readonly cachedInputTokens?: number;
}

export interface LlmResult<T = unknown> {
  readonly value: T;
  readonly usage: LlmUsage;
  /** Concrete model id the provider says answered, when it reports one. */
  readonly model?: string;
}

export interface LlmClient {
  readonly provider: string;
  readonly capabilities: ProviderCapabilities;
  complete<T = unknown>(req: LlmRequest): Promise<LlmResult<T>>;
}

export type LlmClientFactory = (config: ProviderConfig) => LlmClient;

import type { ProviderConfig } from '@jander99/ai-review-review-contract';
