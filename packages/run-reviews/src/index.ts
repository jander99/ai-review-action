/**
 * Public API surface of `run-reviews`. Re-exports the event context and the
 * decision-review pipeline entry point so the root action can wire the
 * package end-to-end without going through `@actions/core` I/O. The
 * standalone action entrypoint lives in `./action.ts`; importing this module
 * never triggers side effects.
 */

export {
  runReviews,
  parseReviewMode,
  computeReviewDiff,
  readBaseInstructions,
  REVIEW_DIFF_EXCLUDE_PATHSPECS,
  REPO_INSTRUCTION_FILES,
  REPO_INSTRUCTION_MAX_CHARS,
  CONTEXT_FILE_MAX_BYTES,
  DEFAULT_THRESHOLDS,
} from './main';
export type { RunReviewsOptions, RunReviewsResult } from './main';

export { parseLlmProvider } from '@jander99/ai-review-agentic-review';

export { getEventContext, titleOrRefForHeading } from './event-context';
export type { EventContext } from './types';

export { readContextArtifacts, truncateContext } from './context-artifacts';
export { parsePrompts } from './prompt-composer';
export { parseReviewTypes, resolveReviewTypes } from './review-types';
export { REVIEW_DIFF_MAX_BYTES } from '@jander99/ai-review-review-pipeline';
