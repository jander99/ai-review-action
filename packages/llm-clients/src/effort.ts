/**
 * Provider-neutral reasoning effort (`llm-reasoning-effort`).
 *
 * `low`, `medium` and `high` are portable: every adapter maps them to its
 * provider's own setting. Any other value is passed through unchanged,
 * because support varies by provider and model (`minimal` on OpenAI and
 * Gemini, `max` on Anthropic, and so on). `default` is stripped before an
 * adapter is built, so no setting is sent for models that do not reason.
 */

import { LlmError } from './errors';

export function effortOption(options: Readonly<Record<string, unknown>> | undefined): string | undefined {
  const effort = options?.reasoningEffort;
  return typeof effort === 'string' && effort !== '' ? effort : undefined;
}

/**
 * A provider rejecting the effort value answers with a generic 400. Point
 * the message at the input that caused it: the value came from the user,
 * and the portable set is small enough to name.
 */
export function withEffortHint(error: LlmError, effort: string | undefined): LlmError {
  if (!effort || error.kind !== 'other' || error.status !== 400 || /llm-reasoning-effort/.test(error.message)) {
    return error;
  }
  return new LlmError(
    error.kind,
    `${error.message} (llm-reasoning-effort: '${effort}'; low, medium and high are portable, other values depend on the provider and model)`,
    error.provider,
    error.status,
    error.details,
    error.usage,
  );
}
