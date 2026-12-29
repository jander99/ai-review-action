/** Cuts changed files down to the lines around each change; the agent can read the rest. */

import { parseUnifiedDiff } from '@jander99/ai-review-review-contract';
import type { ReviewContext } from '@jander99/ai-review-review-pipeline';

/** Lines kept either side of a hunk. */
export const WINDOW_LINES = 100;

const omitted = (from: number, to: number): string => `[lines ${from}-${to} not shown]`;

export function windowText(text: string, changed: Iterable<number>, radius = WINDOW_LINES): string {
  const lines = text.split('\n');
  // A final newline is not a line of its own.
  const count = lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
  const keep = new Set<number>();
  for (const n of changed) for (let i = Math.max(1, n - radius); i <= Math.min(count, n + radius); i++) keep.add(i);
  if (keep.size === count) return text;
  const out: string[] = [];
  let gap = 0;
  for (let n = 1; n <= count + 1; n++) {
    const shown = n > count || keep.has(n);
    if (!shown) gap ||= n;
    else if (gap) {
      out.push(omitted(gap, n - 1));
      gap = 0;
    }
    if (keep.has(n)) out.push(lines[n - 1]);
  }
  return out.join('\n');
}

/** A file the diff does not show is left whole: there is nothing to centre a window on. */
export function windowFiles(ctx: ReviewContext): ReviewContext {
  const changed = new Map(parseUnifiedDiff(ctx.diff).map((f) => [f.path, f.hunks.flatMap((h) => [...h.rightLines])]));
  return {
    ...ctx,
    files: ctx.files.map((f) => {
      const lines = changed.get(f.path);
      return lines?.length ? { ...f, text: windowText(f.text, lines) } : f;
    }),
  };
}
