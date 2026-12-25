/**
 * Anthropic adapter (Messages API).
 *
 * No sampling params: current models reject temperature/top_p/top_k, so the
 * body carries only what is needed. Structured output goes through
 * `output_config.format`, and the parsed reply is re-checked against the
 * schema.
 */

import Anthropic from '@anthropic-ai/sdk';
import { jsonSchemaOutputFormat } from '@anthropic-ai/sdk/helpers/json-schema';
import type { ProviderConfig } from '@jander99/ai-review-review-contract';
import { redactSecret } from '@jander99/ai-review-review-contract';
import { LlmError } from '../errors';
import { effortOption, withEffortHint } from '../effort';
import { checkAgainstSchema } from '../schema';
import { DEFAULT_MAX_TOKENS, DEFAULT_TIMEOUT_MS } from '../types';
import type { LlmClient, LlmRequest, LlmResult } from '../types';

const DEFAULT_BASE_URL = 'https://api.anthropic.com';

function mapError(error: unknown, apiKey: string): LlmError {
  if (error instanceof LlmError) {
    return error;
  }
  const message = redactSecret(error instanceof Error ? error.message : String(error), apiKey);
  const provider = 'anthropic';
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    return new LlmError('auth', message, provider, error.status);
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new LlmError('rate_limit', message, provider, error.status);
  }
  if (error instanceof Anthropic.BadRequestError) {
    const status = (error as { status?: number }).status;
    const tooLong = status === 413 || /prompt is too long|maximum context length|too many tokens/i.test(message);
    return new LlmError(tooLong ? 'context_too_long' : 'other', message, provider, status);
  }
  if (error instanceof Anthropic.APIUserAbortError || (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))) {
    return new LlmError('transient', `anthropic request timed out: ${message}`, provider);
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new LlmError('transient', message, provider);
  }
  if (error instanceof Anthropic.InternalServerError) {
    return new LlmError('transient', message, provider, error.status);
  }
  // The stream's parser raises a base AnthropicError when the reply cannot be parsed
  // into the requested schema; that is invalid model output, not a transport fault.
  if (/parse structured output|not valid JSON/i.test(message)) {
    return new LlmError('invalid_output', message, provider);
  }
  return new LlmError('other', message, provider);
}

function budgetError(): LlmError {
  return new LlmError('output_budget', 'anthropic hit the output budget before a complete answer; raise llm-max-output-tokens', 'anthropic');
}

export function createAnthropicClient(config: ProviderConfig): LlmClient {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const client = new Anthropic({
    apiKey: config.apiKey,
    authToken: null,
    baseURL: config.baseUrl ?? DEFAULT_BASE_URL,
    maxRetries: Number(config.options?.maxRetries ?? 3),
    timeout: timeoutMs,
  });
  const maxInputTokens = Number(config.options?.maxInputTokens ?? 200_000);
  const effort = effortOption(config.options) as 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined;

  return {
    provider: 'anthropic',
    capabilities: { supportsSeed: false, maxInputTokens },
    async complete<T = unknown>(req: LlmRequest): Promise<LlmResult<T>> {
      try {
        // Streamed so a long silent thinking phase cannot hit fetch's header
        // timeout; the deadline bounds the whole request.
        const stream = client.messages
          .stream(
            {
              model: config.model,
              max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
              system: req.system,
              messages: [{ role: 'user', content: req.prompt }],
              output_config: {
                format: jsonSchemaOutputFormat(req.jsonSchema as Parameters<typeof jsonSchemaOutputFormat>[0]),
                ...(effort ? { effort } : {}),
              },
            },
            { signal: AbortSignal.timeout(timeoutMs) },
          );
        let response;
        try {
          response = await stream.finalMessage();
        } catch (error) {
          // Truncated JSON fails the stream's parser; at the cap that is a budget problem.
          if (stream.currentMessage?.stop_reason === 'max_tokens') {
            throw budgetError();
          }
          throw error;
        }
        if (response.stop_reason === 'refusal') {
          throw new LlmError('refusal', 'anthropic refused the request', 'anthropic');
        }
        if ((response.parsed_output === null || response.parsed_output === undefined) && response.stop_reason === 'max_tokens') {
          throw budgetError();
        }
        if (response.parsed_output === null || response.parsed_output === undefined) {
          throw new LlmError('invalid_output', 'anthropic returned no parsed output', 'anthropic');
        }
        const check = checkAgainstSchema(response.parsed_output, req.jsonSchema);
        if (!check.ok) {
          throw new LlmError('invalid_output', 'anthropic output does not match the expected schema', 'anthropic', undefined, check.errors);
        }
        return {
          value: response.parsed_output as T,
          usage: {
            inputTokens: response.usage.input_tokens,
            outputTokens: response.usage.output_tokens,
            ...(response.usage.output_tokens_details
              ? { reasoningTokens: response.usage.output_tokens_details.thinking_tokens }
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
