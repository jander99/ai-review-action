/**
 * Gemini adapter (generateContent, streamed).
 *
 * Gemini takes the schema inline as `responseJsonSchema`, supports a seed,
 * and reports blocked prompts through `promptFeedback` rather than an error.
 */

import { GoogleGenAI, ApiError } from '@google/genai';
import type { ThinkingConfig } from '@google/genai';
import type { ProviderConfig } from '@jander99/ai-review-review-contract';
import { redactSecret } from '@jander99/ai-review-review-contract';
import { LlmError } from '../errors';
import { effortOption, withEffortHint } from '../effort';
import { parseAndCheck } from '../schema';
import { DEFAULT_MAX_TOKENS, DEFAULT_TIMEOUT_MS } from '../types';
import type { LlmClient, LlmRequest, LlmResult } from '../types';

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com';

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    // Keep the timer referenced: an unref'd timer never fires when the raced
    // promise is the only other pending work, so the event loop drains first
    // and node --test reports 'Promise resolution is still pending'.
    timer = setTimeout(() => reject(new Error(`Request timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function mapError(error: unknown, apiKey: string): LlmError {
  if (error instanceof LlmError) {
    return error;
  }
  const message = redactSecret(error instanceof Error ? error.message : String(error), apiKey);
  const provider = 'gemini';
  if (error instanceof ApiError) {
    const status = error.status;
    if (status === 401 || status === 403) {
      return new LlmError('auth', message, provider, status);
    }
    if (status === 429) {
      return new LlmError('rate_limit', message, provider, status);
    }
    if (status === 400 && /context|token/i.test(message)) {
      return new LlmError('context_too_long', message, provider, status);
    }
    if (status >= 500) {
      return new LlmError('transient', message, provider, status);
    }
    return new LlmError('other', message, provider, status);
  }
  if (/fetch failed|network|ECONN|timeout|timed out|aborted/i.test(message)) {
    return new LlmError('transient', message, provider);
  }
  return new LlmError('other', message, provider);
}

export function createGeminiClient(config: ProviderConfig): LlmClient {
  const ai = new GoogleGenAI({
    apiKey: config.apiKey,
    vertexai: false,
    httpOptions: {
      baseUrl: config.baseUrl ?? DEFAULT_BASE_URL,
      timeout: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      // The Gemini SDK has no maxRetries; `attempts` counts the original request.
      retryOptions: { attempts: Number(config.options?.maxRetries ?? 3) + 1 },
    },
  });
  const maxInputTokens = Number(config.options?.maxInputTokens ?? 1_000_000);
  const effort = effortOption(config.options);

  return {
    provider: 'gemini',
    capabilities: { supportsSeed: true, maxInputTokens },
    async complete<T = unknown>(req: LlmRequest): Promise<LlmResult<T>> {
      try {
        const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        // Streamed so a long silent thinking phase cannot hit fetch's header
        // timeout. httpOptions.timeout does not abort a hanging fetch on its
        // own, so the whole stream is raced against the deadline, and the
        // abort signal stops the underlying request when it fires.
        const controller = new AbortController();
        const consume = async () => {
          const stream = await ai.models.generateContentStream({
            model: config.model,
            contents: req.prompt,
            config: {
              systemInstruction: req.system,
              responseMimeType: 'application/json',
              responseJsonSchema: req.jsonSchema as Record<string, unknown>,
              maxOutputTokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
              temperature: 0,
              abortSignal: controller.signal,
              ...(req.seed === undefined ? {} : { seed: req.seed }),
              // generateContent takes the enum names (LOW, MEDIUM, ...); the Interactions
              // API takes lowercase. Uppercase keeps provider-specific values usable too.
              ...(effort ? { thinkingConfig: { thinkingLevel: effort.toUpperCase() as ThinkingConfig['thinkingLevel'] } } : {}),
            },
          });
          let text = '';
          let blockReason: string | undefined;
          let finishReason: string | undefined;
          let model: string | undefined;
          let usage: { promptTokenCount?: number; candidatesTokenCount?: number } | undefined;
          for await (const chunk of stream) {
            blockReason ??= chunk.promptFeedback?.blockReason;
            finishReason = chunk.candidates?.[0]?.finishReason ?? finishReason;
            model ??= chunk.modelVersion;
            usage = chunk.usageMetadata ?? usage;
            text += chunk.text ?? '';
          }
          return { text, blockReason, finishReason, model, usage };
        };
        const response = await withTimeout(consume(), timeoutMs).finally(() => controller.abort());
        if (response.blockReason) {
          throw new LlmError('refusal', 'gemini blocked the prompt', 'gemini', undefined, response.blockReason);
        }
        if (response.finishReason === 'SAFETY') {
          throw new LlmError('refusal', 'gemini stopped on safety', 'gemini');
        }
        let value: T;
        try {
          value = parseAndCheck(response.text, req.jsonSchema, 'gemini') as T;
        } catch (error) {
          if (error instanceof LlmError && response.finishReason === 'MAX_TOKENS') {
            throw new LlmError('output_budget', 'gemini hit the output budget before a complete answer; raise llm-max-output-tokens', 'gemini', undefined, error.details);
          }
          throw error;
        }
        return {
          value,
          usage: {
            inputTokens: response.usage?.promptTokenCount ?? 0,
            outputTokens: response.usage?.candidatesTokenCount ?? 0,
          },
          ...(response.model ? { model: response.model } : {}),
        };
      } catch (error) {
        throw withEffortHint(mapError(error, config.apiKey), effort);
      }
    },
  };
}
