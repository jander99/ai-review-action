/**
 * LLM client types and single-request provider adapters.
 *
 * Reviews are agentic and send their requests through pi, so no review calls an
 * adapter's `complete`. They use the types, the setup checks in
 * `createLlmClient`, and the adapter's `capabilities`.
 */

export * from './types';
export * from './errors';
export * from './schema';
export * from './registry';
