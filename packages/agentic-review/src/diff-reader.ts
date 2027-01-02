/** The whole change, one file's diff at a time, and a record of which lines the agent was shown. */

import { numberDiffLines, parseUnifiedDiff } from '@jander99/ai-review-review-contract';
import type { ReadDiff, ReviewedChange } from '@jander99/ai-review-review-pipeline';

/** What one `read_diff` call returns at most. */
export const DIFF_PAGE_LINES = 600;
export const DIFF_PAGE_CHARS = 24_000;
/** Data files can hold a whole document on one line. */
const MAX_DIFF_LINE_CHARS = 500;

interface Section {
  /** As shown: numbered, with long lines cut. */
  readonly lines: ReadonlyArray<string>;
  /** Lines the change adds or removes. */
  readonly changed: ReadonlySet<number>;
  readonly long: ReadonlySet<number>;
  readonly seen: Set<number>;
}

function section(text: string): Section {
  const raw = text.trimEnd().split('\n');
  const changed = new Set<number>();
  const long = new Set<number>();
  let inHunk = false;
  const lines = numberDiffLines(raw.join('\n')).split('\n').map((line, i) => {
    inHunk ||= raw[i].startsWith('@@');
    if (inHunk && /^[+-]/.test(raw[i])) changed.add(i);
    if (line.length <= MAX_DIFF_LINE_CHARS) return line;
    long.add(i);
    return `${line.slice(0, MAX_DIFF_LINE_CHARS)} [line cut]`;
  });
  return { lines, changed, long, seen: new Set() };
}

export class DiffReader {
  private readonly sections: ReadonlyMap<string, Section>;
  /** Lines in the prompt, where long ones are not cut. */
  private readonly atStart: ReadonlyMap<string, ReadonlySet<number>>;

  constructor(change: ReviewedChange) {
    this.sections = new Map(change.files.map((f) => [f.path, section(f.text)]));
    // A diff that was cut is shown from its start.
    for (const f of parseUnifiedDiff(change.shownDiff)) {
      const s = this.sections.get(f.path);
      for (let i = 0; s && i < f.text.trimEnd().split('\n').length; i++) s.seen.add(i);
    }
    this.atStart = new Map([...this.sections].map(([path, s]) => [path, new Set(s.seen)]));
  }

  /** The diffs of `paths`, as many as fit; `from` is a line of the first one's diff. */
  read(paths: ReadonlyArray<string>, from = 1): string {
    const out: string[] = [];
    let left = DIFF_PAGE_CHARS;
    let room = DIFF_PAGE_LINES;
    for (const [n, path] of paths.entries()) {
      const s = this.sections.get(path);
      if (!s) {
        out.push(`${path}: (not a file under review in this change)`);
        continue;
      }
      if (left <= 0 || room <= 0) {
        out.push(`[Not shown, no room left in this call: ${paths.slice(n).join(', ')}]`);
        break;
      }
      const start = n === 0 ? Math.max(1, from) - 1 : 0;
      let i = start;
      for (; i < s.lines.length && room > 0 && left > 0; i++) {
        out.push(s.lines[i]);
        s.seen.add(i);
        room--;
        left -= s.lines[i].length + 1;
      }
      if (start >= s.lines.length) out.push(`${path}: (its diff has ${s.lines.length} lines)`);
      else if (i < s.lines.length) out.push(`[Lines ${start + 1}-${i} of ${s.lines.length} of the diff of ${path}. Call read_diff with from: ${i + 1} for more.]`);
    }
    return out.join('\n');
  }

  /** Files with diff lines not yet shown, most unseen changes first. */
  unread(): Array<{ path: string; lines: number }> {
    return [...this.sections]
      .map(([path, s]) => ({ path, lines: [...s.changed].filter((i) => !s.seen.has(i)).length }))
      .filter((f) => f.lines > 0)
      .sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path));
  }

  /** The files read beyond what the agent started with. */
  opened(): ReadDiff[] {
    return [...this.sections].flatMap(([path, s]) => {
      const start = this.atStart.get(path) as ReadonlySet<number>;
      if (s.seen.size <= start.size) return [];
      const shownLines = [...s.changed].filter((i) => start.has(i) || (s.seen.has(i) && !s.long.has(i))).length;
      return [{ path, shownLines, whole: shownLines === s.changed.size }];
    });
  }
}
