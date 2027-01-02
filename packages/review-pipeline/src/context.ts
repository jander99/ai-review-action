/**
 * Context assembly for the proposer.
 *
 * The diff is the review's subject and the context files are supporting
 * material, so files are dropped first. Everything is fenced as untrusted
 * input, and every omission is recorded (as a note, or in the coverage for
 * the diff) rather than silently shrinking the prompt.
 */

import { numberDiffLines } from '@jander99/ai-review-review-contract';
import type { Coverage } from './coverage';

export const CONTEXT_MAX_BYTES = 300_000;
/** The part of the diff shown to the proposer; findings are checked against all of it. */
export const REVIEW_DIFF_MAX_BYTES = 200_000;
export const PROMPT_RESERVE_TOKENS = 8_000;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** The start of `text`, cut after a line so no path or line is left half-written. */
export function cutLines(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, text.lastIndexOf('\n', max - 1) + 1);
}

/** What the proposer is shown of a change's whole diff. */
export const reviewDiff = (fullDiff: string): string => cutLines(fullDiff, REVIEW_DIFF_MAX_BYTES);

/** Wrap content in a tag, neutralizing any closing tag the content contains. */
export function fence(tag: string, content: string): string {
  const neutralized = content.split(`</${tag}>`).join(`<\\/${tag}>`);
  return `<${tag}>\n${neutralized}\n</${tag}>`;
}

export interface ContextFile {
  readonly path: string;
  readonly text: string;
}

export interface ReviewContext {
  readonly diff: string;
  readonly diffTruncated: boolean;
  readonly files: ReadonlyArray<ContextFile>;
  readonly notes: ReadonlyArray<string>;
  readonly artifacts?: ReadonlyArray<ContextFile>;
  /** Every changed file, and whether its diff is in `diff`. */
  readonly coverage?: Coverage;
}

function splitDiffSections(diff: string): string[] {
  // Split on the raw `diff --git` headers: renames, quoted paths and git's
  // byte-order file order all stay correct because no path is re-derived.
  if (diff.trim() === '') {
    return [];
  }
  return diff.split(/^(?=diff --git )/m).filter((section) => section.trim() !== '');
}

export function buildReviewContext(
  input: { diff: string; diffTruncated: boolean; files: ReadonlyArray<ContextFile>; artifacts?: ReadonlyArray<ContextFile> },
  budgetTokens: number,
): ReviewContext {
  const notes: string[] = [];

  const files = [...input.files].sort((a, b) => a.path.localeCompare(b.path)).filter((file) => {
    if (file.text.length > CONTEXT_MAX_BYTES) {
      notes.push(`context omitted: ${file.path}`);
      return false;
    }
    return true;
  });

  const artifacts = [...(input.artifacts ?? [])];
  let sections = splitDiffSections(input.diff);
  let diffTruncated = input.diffTruncated;

  // The proposer sees the diff with line numbers, so size it that way.
  const size = () =>
    estimateTokens(numberDiffLines(sections.join(''))) +
    [...files, ...artifacts].reduce((sum, f) => sum + estimateTokens(f.text), 0);

  while (files.length > 0 && size() + PROMPT_RESERVE_TOKENS > budgetTokens) {
    const dropped = files.pop()!;
    notes.push(`context omitted: ${dropped.path}`);
  }
  while (artifacts.length > 0 && size() + PROMPT_RESERVE_TOKENS > budgetTokens) {
    notes.push(`context omitted: ${artifacts.pop()!.path}`);
  }
  while (sections.length > 1 && size() + PROMPT_RESERVE_TOKENS > budgetTokens) {
    // Not noted here: the coverage names every file whose diff is missing.
    sections = sections.slice(0, -1);
    diffTruncated = true;
  }

  return { diff: sections.join(''), diffTruncated, files, notes, artifacts };
}
