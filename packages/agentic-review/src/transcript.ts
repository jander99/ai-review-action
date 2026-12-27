/** The agent's conversation in a form worth saving: what was sent, answered and spent, turn by turn. */

import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';
import type { LlmUsage } from '@jander99/ai-review-llm-clients';
import { redactSecret } from '@jander99/ai-review-review-contract';

export interface TranscriptToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
  /** Set when the model's arguments were not valid JSON. */
  readonly argumentsError?: string;
}

export type TranscriptMessage =
  | { readonly role: 'system' | 'user'; readonly text: string }
  | {
      readonly role: 'assistant';
      readonly text?: string;
      /** The provider's reasoning summary, when it sends one. */
      readonly reasoning?: string;
      readonly toolCalls: ReadonlyArray<TranscriptToolCall>;
      readonly usage: LlmUsage;
      readonly stopReason: string;
      readonly error?: string;
    }
  | { readonly role: 'tool'; readonly id: string; readonly name: string; readonly text: string; readonly isError?: true };

export interface Transcript {
  readonly tools: ReadonlyArray<{ readonly name: string; readonly description: string; readonly parameters: unknown }>;
  readonly messages: ReadonlyArray<TranscriptMessage>;
}

type Part = { type: string; text?: string; thinking?: string };

const textOf = (content: unknown): string =>
  typeof content === 'string' ? content : ((content ?? []) as Part[]).flatMap((p) => (p.type === 'text' ? [p.text ?? ''] : [])).join('\n');

/** Pi counts cached input apart; here it is part of the input, as in the one-shot adapters. */
export const usageOf = (u: { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning?: number }): Required<LlmUsage> => ({
  inputTokens: u.input + u.cacheRead + u.cacheWrite,
  outputTokens: u.output,
  cachedInputTokens: u.cacheRead,
  reasoningTokens: u.reasoning ?? 0,
});

function toTranscriptMessages(m: AgentMessage): TranscriptMessage[] {
  switch (m.role) {
    case 'system':
    case 'user':
      return [{ role: m.role, text: textOf(m.content) }];
    case 'assistant': {
      const text = textOf(m.content);
      const reasoning = m.content.flatMap((p) => (p.type === 'thinking' && p.thinking ? [p.thinking] : [])).join('\n');
      return [{
        role: 'assistant',
        ...(text ? { text } : {}),
        ...(reasoning ? { reasoning } : {}),
        toolCalls: m.content.flatMap((p) => (p.type === 'toolCall' ? [{ id: p.id, name: p.name, arguments: p.arguments, ...(p.argumentsError ? { argumentsError: p.argumentsError } : {}) }] : [])),
        usage: usageOf(m.usage),
        stopReason: m.stopReason,
        ...(m.errorMessage ? { error: m.errorMessage } : {}),
      }];
    }
    case 'toolResult':
      return [{ role: 'tool', id: m.toolCallId, name: m.toolName, text: textOf(m.content), ...(m.isError ? { isError: true as const } : {}) }];
    default:
      return [];
  }
}

/** `secret` is removed from every string: a provider's error can repeat the key. */
export function toTranscript(messages: ReadonlyArray<AgentMessage>, tools: ReadonlyArray<AgentTool>, secret: string): Transcript {
  const clean = (v: unknown): unknown => {
    if (typeof v === 'string') return redactSecret(v, secret);
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]));
    return v;
  };
  return clean({
    tools: tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
    messages: messages.flatMap(toTranscriptMessages),
  }) as Transcript;
}

/**
 * Put a failed run's transcript on its error. Not enumerable, so printing the
 * error in a workflow log does not print the repository code it holds.
 */
export const withTranscript = <E extends Error>(err: E, transcript: Transcript | undefined): E =>
  transcript ? Object.defineProperty(err, 'transcript', { value: transcript, enumerable: false }) : err;

export const transcriptOf = (v: unknown): Transcript | undefined => (v as { transcript?: Transcript } | null | undefined)?.transcript;
