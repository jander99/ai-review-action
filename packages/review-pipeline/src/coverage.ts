/**
 * Which changed files the proposer was given the diff of. When some are
 * missing, the model and the reader of the review are both told.
 */

import { lineCounts, parseUnifiedDiff, type DiffFile } from '@jander99/ai-review-review-contract';

/** A file the change touches, whether or not its diff fits in the review. */
export interface ChangedFile {
  readonly path: string;
  /** null for a binary file. */
  readonly added: number | null;
  readonly removed: number | null;
  /** Left out of every review on purpose, so not a gap in this one. */
  readonly generated?: boolean;
}

export interface CoveredFile extends ChangedFile {
  readonly status?: DiffFile['status'];
  readonly shown: 'all' | 'part' | 'none';
  readonly shownLines: number;
}

export interface Coverage {
  /** Every reviewable changed file. */
  readonly files: ReadonlyArray<CoveredFile>;
  readonly generated: number;
  readonly changedLines: number;
  readonly shownLines: number;
}

/** What a proposer read of one file's diff during its review. */
export interface ReadDiff {
  readonly path: string;
  /** Changed lines it has been shown, those it started with included. */
  readonly shownLines: number;
  readonly whole: boolean;
}

const MAX_PROMPT_FILES = 300;
const MAX_SCOPE_FILES = 20;

const linesOf = (f: { added: number | null; removed: number | null }): number => (f.added ?? 0) + (f.removed ?? 0);
const sum = (numbers: ReadonlyArray<number>): number => numbers.reduce((a, b) => a + b, 0);

/** `diffFiles` is the whole change, `shownDiff` the part the proposer gets. Without `changed`, the files are the diff's. */
export function coverageOf(diffFiles: ReadonlyArray<DiffFile>, shownDiff: string, changed?: ReadonlyArray<ChangedFile>): Coverage {
  const whole = new Map(diffFiles.map((f) => [f.path, f]));
  const shown = new Map(parseUnifiedDiff(shownDiff).map((f) => [f.path, f]));
  const all: ReadonlyArray<ChangedFile> = changed ?? diffFiles.map((f) => ({ path: f.path, ...lineCounts(f) }));
  let shownLines = 0;
  const files = all.filter((f) => !f.generated).map((f): CoveredFile => {
    const full = whole.get(f.path);
    const part = shown.get(f.path);
    const base = { ...f, ...(full ? { status: full.status } : {}) };
    if (!part) return { ...base, shown: 'none', shownLines: 0 };
    const lines = linesOf(lineCounts(part));
    shownLines += lines;
    // Git's count is higher when even the whole diff was too long to hold.
    if (part.text.trimEnd() === full?.text.trimEnd() && lines >= linesOf(f)) return { ...base, shown: 'all', shownLines: lines };
    // A cut can leave a file's headers and none of its changes.
    return { ...base, shown: lines > 0 ? 'part' : 'none', shownLines: lines };
  });
  return { files, generated: all.length - files.length, changedLines: sum(files.map(linesOf)), shownLines };
}

/** The coverage once every review has read on. A file counts only as far as all of them saw it. */
export function withRead(c: Coverage, reviews: ReadonlyArray<ReadonlyArray<ReadDiff>>): Coverage {
  let { shownLines } = c;
  const files = c.files.map((f) => {
    if (f.shown === 'all' || reviews.length === 0) return f;
    const reads = reviews.map((r) => r.find((x) => x.path === f.path));
    if (reads.some((r) => !r)) return f;
    const lines = Math.min(...(reads as ReadDiff[]).map((r) => r.shownLines));
    shownLines += Math.max(0, lines - f.shownLines);
    const shown = (reads as ReadDiff[]).every((r) => r.whole) && lines >= linesOf(f) ? 'all' as const : lines > 0 ? 'part' as const : f.shown;
    return { ...f, shown, shownLines: Math.max(lines, f.shownLines) };
  });
  return { ...c, files, shownLines };
}

export const isPartial = (c: Coverage): boolean => c.files.some((f) => f.shown !== 'all');

/** A change whose diff was cut, at a glance, for the prompt. The paths are untrusted, so the caller fences `list`. */
export function describeChange(c: Coverage): { summary: string; list: string } {
  const total = (key: 'added' | 'removed') => sum(c.files.map((f) => f[key] ?? 0));
  const summary = [
    `The change touches ${c.files.length} ${c.files.length === 1 ? 'file' : 'files'} (+${total('added')} -${total('removed')}), listed below.`,
    ...(c.generated > 0 ? [`Another ${c.generated} generated ${c.generated === 1 ? 'file is' : 'files are'} not under review.`] : []),
    'Files marked [diff not shown] or [diff partly shown] did not fit in this message.',
  ].join(' ');
  const mark = { all: '', part: ' [diff partly shown]', none: ' [diff not shown]' };
  const lines = c.files.slice(0, MAX_PROMPT_FILES).map((f) => {
    // A line break in a name would look like another entry.
    const quoted = JSON.stringify(f.path);
    const path = quoted === `"${f.path}"` ? f.path : quoted;
    const status = f.status && f.status !== 'modified' ? ` (${f.status})` : '';
    return `${path}${status} ${f.added === null ? 'binary' : `+${f.added} -${f.removed}`}${mark[f.shown]}`;
  });
  if (c.files.length > MAX_PROMPT_FILES) lines.push(`[${c.files.length - MAX_PROMPT_FILES} more files not listed]`);
  return { summary, list: lines.join('\n') };
}

/** What was and was not reviewed, as Scope bullets. */
export function coverageScope(c: Coverage, depth: string): string[] {
  const missed = c.files.filter((f) => f.shown !== 'all');
  const scope = missed.length === 0
    ? [`Reviewed ${c.files.length} files (${c.changedLines} changed lines); depth: ${depth}.`]
    : [
        `**Partial review:** ${c.files.length - missed.length} of ${c.files.length} files (${c.shownLines} of ${c.changedLines} changed lines); depth: ${depth}.`,
        `Not fully reviewed, because the diff is too large: ${missed.slice(0, MAX_SCOPE_FILES).map((f) => `\`${f.path.replace(/[`\s]+/g, '_')}\`${f.shown === 'part' ? ' (in part)' : ''}`).join(', ')}${missed.length > MAX_SCOPE_FILES ? ` and ${missed.length - MAX_SCOPE_FILES} more` : ''}.`,
      ];
  return c.generated > 0 ? [...scope, `Skipped ${c.generated} generated ${c.generated === 1 ? 'file' : 'files'}.`] : scope;
}
