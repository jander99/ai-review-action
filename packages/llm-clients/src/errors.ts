/**
 * Shared LLM-provider error taxonomy.
 *
 * Every adapter maps its provider's errors onto these kinds so the pipeline
 * can react (retry, fail, report) without knowing the vendor.
 */

export type LlmErrorKind =
  | 'rate_limit'
  | 'auth'
  | 'context_too_long'
  | 'refusal'
  | 'invalid_output'
  /**
   * The model hit its output cap before a complete answer (often all of it
   * spent on hidden reasoning). Replaying the same request reproduces it,
   * so callers should not retry it as they would other invalid output.
   */
  | 'output_budget'
  | 'transient'
  | 'other';

export class LlmError extends Error {
  constructor(
    readonly kind: LlmErrorKind,
    message: string,
    readonly provider: string,
    readonly status?: number,
    readonly details?: string,
    /** Tokens billed for a reply that produced no usable answer. */
    readonly usage?: { readonly inputTokens: number; readonly outputTokens: number },
  ) {
    super(message);
    this.name = 'LlmError';
  }
}
