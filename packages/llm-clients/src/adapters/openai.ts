/**
 * OpenAI adapter (Responses API, streamed).
 *
 * Structured output is requested with a strict JSON schema, then the reply
 * is re-checked by `parseAndCheck` — the schema is a request, not a promise.
 */

import OpenAI from 'openai';
import type { ProviderConfig } from '@jander99/ai-review-review-contract';
import { redactSecret } from '@jander99/ai-review-review-contract';
import { LlmError } from '../errors';
import { effortOption, withEffortHint } from '../effort';
import { parseAndCheck } from '../schema';
import { DEFAULT_MAX_TOKENS, DEFAULT_TIMEOUT_MS } from '../types';
import type { LlmClient, LlmRequest, LlmResult } from '../types';

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

function mapError(error: unknown, apiKey: string): LlmError {
  if (error instanceof LlmError) {
    return error;
  }
  const message = redactSecret(error instanceof Error ? error.message : String(error), apiKey);
  const provider = 'openai';
  if (error instanceof OpenAI.AuthenticationError || error instanceof OpenAI.PermissionDeniedError) {
    return new LlmError('auth', message, provider, error.status);
  }
  if (error instanceof OpenAI.RateLimitError) {
    return new LlmError('rate_limit', message, provider, error.status);
  }
  if (error instanceof OpenAI.BadRequestError) {
    const code = (error as { code?: string }).code;
    return new LlmError(code === 'context_length_exceeded' ? 'context_too_long' : 'other', message, provider, error.status);
  }
  if (error instanceof OpenAI.APIUserAbortError || (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))) {
    return new LlmError('transient', `openai request timed out: ${message}`, provider);
  }
  if (error instanceof OpenAI.APIConnectionTimeoutError) {
    return new LlmError('transient', message, provider);
  }
  if (error instanceof OpenAI.APIConnectionError) {
    return new LlmError('transient', message, provider);
  }
  if (error instanceof OpenAI.InternalServerError) {
    return new LlmError('transient', message, provider, error.status);
  }
  return new LlmError('other', message, provider);
}

interface StopInfo {
  readonly status?: string | null;
  readonly incomplete_details?: { readonly reason?: string | null } | null;
  readonly max_output_tokens?: number | null;
  readonly usage?: { readonly input_tokens?: number; readonly output_tokens?: number } | null;
}

const billed = (response: StopInfo) => ({
  inputTokens: response.usage?.input_tokens ?? 0,
  outputTokens: response.usage?.output_tokens ?? 0,
});

/** The reply stopped at the output cap: an explicit stop reason, or output at the cap. */
function hitCap(response: StopInfo, requested: number): boolean {
  const cap = response.max_output_tokens ?? requested;
  return response.incomplete_details?.reason === 'max_output_tokens' || (response.usage?.output_tokens ?? 0) >= cap;
}

/**
 * An empty reply has a cause worth naming. The explicit stop reason wins;
 * without one, output at the cap means reasoning used the whole budget (some
 * gateways report that as status 'completed'). Otherwise the caller's JSON
 * parse reports it as non-JSON output.
 */
function throwIfNoAnswer(response: StopInfo, requested: number): void {
  const reason = response.incomplete_details?.reason ?? null;
  const cap = response.max_output_tokens ?? requested;
  if (response.status === 'incomplete' && reason && reason !== 'max_output_tokens') {
    const kind = reason === 'content_filter' ? 'refusal' : 'invalid_output';
    throw new LlmError(kind, `openai stopped before answering (${reason})`, 'openai');
  }
  if (hitCap(response, requested)) {
    throw new LlmError(
      'output_budget',
      `openai used the whole output budget (${cap} tokens) before answering; raise llm-max-output-tokens or lower llm-reasoning-effort`,
      'openai',
      undefined,
      undefined,
      billed(response),
    );
  }
}

export function createOpenAiClient(config: ProviderConfig): LlmClient {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const client = new OpenAI({
    apiKey: config.apiKey,
    baseURL: config.baseUrl ?? DEFAULT_BASE_URL,
    maxRetries: Number(config.options?.maxRetries ?? 3),
    timeout: timeoutMs,
  });
  const maxInputTokens = Number(config.options?.maxInputTokens ?? 128_000);
  const effort = effortOption(config.options) as 'minimal' | 'low' | 'medium' | 'high' | undefined;

  return {
    provider: 'openai',
    capabilities: { supportsSeed: false, maxInputTokens },
    async complete<T = unknown>(req: LlmRequest): Promise<LlmResult<T>> {
      try {
        // Streamed so a long silent reasoning phase cannot hit fetch's
        // header timeout; the deadline below bounds the whole request.
        const deadline = AbortSignal.timeout(timeoutMs);
        const stream = await client.responses.create(
          {
            model: config.model,
            instructions: req.system,
            input: req.prompt,
            max_output_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
            store: false,
            stream: true,
            ...(effort ? { reasoning: { effort } } : {}),
            text: {
              format: {
                type: 'json_schema',
                name: 'review_output',
                schema: req.jsonSchema as Record<string, unknown>,
                strict: true,
              },
            },
          },
          { signal: deadline },
        );
        let response: OpenAI.Responses.Response | undefined;
        let deltas = '';
        for await (const event of stream) {
          if (event.type === 'response.output_text.delta') {
            deltas += event.delta;
          } else if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
            response = event.response;
          } else if (event.type === 'error') {
            throw new LlmError('transient', `openai stream error: ${redactSecret(event.message, config.apiKey)}`, 'openai');
          }
        }
        if (!response) {
          // The SDK ends an aborted stream quietly, so name the real cause.
          if (deadline.aborted) {
            throw new LlmError('transient', `openai request timed out after ${timeoutMs / 1000}s; raise llm-timeout-seconds`, 'openai');
          }
          throw new LlmError('transient', 'openai stream ended without a final response', 'openai');
        }
        if (response.status === 'failed') {
          throw new LlmError('transient', `openai response failed: ${redactSecret(response.error?.message ?? 'unknown error', config.apiKey)}`, 'openai');
        }
        let text = '';
        for (const item of response.output) {
          if (item.type === 'message') {
            for (const part of item.content) {
              if (part.type === 'refusal') {
                throw new LlmError('refusal', 'openai refused the request', 'openai', undefined, part.refusal);
              }
              if (part.type === 'output_text') {
                text += part.text;
              }
            }
          }
        }
        // Some gateways leave the final output empty and only stream deltas.
        text = text || deltas;
        if (!text) {
          throwIfNoAnswer(response, req.maxTokens ?? DEFAULT_MAX_TOKENS);
        }
        let value: T;
        try {
          value = parseAndCheck(text, req.jsonSchema, 'openai') as T;
        } catch (error) {
          // Text cut off at the cap is truncated JSON, not a malformed answer.
          if (error instanceof LlmError && hitCap(response, req.maxTokens ?? DEFAULT_MAX_TOKENS)) {
            throw new LlmError('output_budget', `openai hit the output budget mid-answer; raise llm-max-output-tokens or lower llm-reasoning-effort`, 'openai', undefined, error.details, billed(response));
          }
          throw error;
        }
        return {
          value,
          usage: {
            inputTokens: response.usage?.input_tokens ?? 0,
            outputTokens: response.usage?.output_tokens ?? 0,
            ...(response.usage?.output_tokens_details?.reasoning_tokens !== undefined
              ? { reasoningTokens: response.usage.output_tokens_details.reasoning_tokens }
              : {}),
            ...(response.usage?.input_tokens_details?.cached_tokens !== undefined
              ? { cachedInputTokens: response.usage.input_tokens_details.cached_tokens }
              : {}),
          },
          ...(response.model ? { model: response.model } : {}),
        };
      } catch (error) {
        throw withEffortHint(mapError(error, config.apiKey), effort);
      }
    },
  };
}
