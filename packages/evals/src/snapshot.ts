/**
 * Staged snapshots: a case as it looks after a set of bugs is fixed.
 *
 * Fixes are stored in the case (from git history), never written by a model.
 * Applying a subset gives the new file texts, the whole change from the
 * original base to that head (every file of the case, not just the fix), and
 * ground-truth ranges remapped through the line shifts. Bugs that share an
 * edit's lines are fixed together.
 */

import type { EvalCase, FileEdit, KnownBug, LineRange, StageSnapshot } from './types';

const editKey = (e: FileEdit) => `${e.file}\0${e.line}\0${e.before.join('\n')}\0${e.after.join('\n')}`;

export function dedupeEdits(edits: ReadonlyArray<FileEdit>): FileEdit[] {
  return [...new Map(edits.map((e) => [editKey(e), e])).values()];
}

const overlapsRange = (e: FileEdit, file: string, r: LineRange) =>
  e.file === file && e.before.length > 0 && e.line <= r.endLine && e.line + e.before.length - 1 >= r.startLine;

const editsFor = (c: EvalCase, ids: Iterable<string>) => dedupeEdits([...ids].flatMap((id) => c.fixes?.[id] ?? []));

/** Fix ids closed over shared lines: an edit that rewrites another bug's range fixes it too. */
export function expandFixed(c: EvalCase, fixed: ReadonlySet<string>): Set<string> {
  const out = new Set(fixed);
  for (let changed = true; changed; ) {
    changed = false;
    const edits = editsFor(c, out);
    for (const bug of c.bugs) {
      if (out.has(bug.id)) continue;
      if (bug.ranges.some((r) => edits.some((e) => overlapsRange(e, bug.file, r)))) {
        out.add(bug.id);
        changed = true;
      }
    }
  }
  return out;
}

/** `edits` of one file, last first, so applying one never moves the next. */
function descending(edits: ReadonlyArray<FileEdit>, where: string): FileEdit[] {
  const sorted = [...edits].sort((a, b) => b.line - a.line || b.before.length - a.before.length);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].line + sorted[i].before.length > sorted[i - 1].line) throw new Error(`${where}: fix edits overlap in ${sorted[i].file}`);
  }
  return sorted;
}

function applyEdits(text: string, edits: ReadonlyArray<FileEdit>, where: string): string {
  const lines = text.split('\n');
  for (const e of descending(edits, where)) {
    const actual = lines.slice(e.line - 1, e.line - 1 + e.before.length);
    if (actual.join('\n') !== e.before.join('\n')) throw new Error(`${where}: edit does not match ${e.file}:${e.line}`);
    lines.splice(e.line - 1, e.before.length, ...e.after);
  }
  return lines.join('\n');
}

interface NewLine {
  readonly text: string;
  readonly added: boolean;
}

interface Hunk {
  readonly oldStart: number;
  readonly newStart: number;
  readonly old: string[];
  readonly now: NewLine[];
}

interface FileDiff {
  readonly header: string[];
  readonly path: string;
  readonly hunks: Hunk[];
}

function parseDiff(diff: string): FileDiff[] {
  const files: FileDiff[] = [];
  const lines = diff.split('\n');
  for (let i = 0; i < lines.length; i++) {
    // Plain string search: a regex for this header backtracks badly on crafted names.
    if (lines[i].startsWith('diff --git a/')) {
      files.push({ header: [lines[i]], path: lines[i].slice(lines[i].lastIndexOf(' b/') + 3), hunks: [] });
      continue;
    }
    const file = files[files.length - 1];
    if (!file) continue;
    const at = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i]);
    if (!at) {
      if (lines[i] !== '' && !lines[i].startsWith('\\') && file.hunks.length === 0) file.header.push(lines[i]);
      continue;
    }
    let oldLeft = Number(at[2] ?? 1);
    let newLeft = Number(at[4] ?? 1);
    const hunk: Hunk = { oldStart: Number(at[1]), newStart: Number(at[3]), old: [], now: [] };
    // Counting, not prefix matching: a hunk line may itself start with `--- `.
    while ((oldLeft > 0 || newLeft > 0) && i + 1 < lines.length) {
      const line = lines[++i];
      if (line.startsWith('\\')) continue;
      const text = line.slice(1);
      if (line.startsWith('-')) {
        hunk.old.push(text);
        oldLeft--;
      } else if (line.startsWith('+')) {
        hunk.now.push({ text, added: true });
        newLeft--;
      } else {
        hunk.old.push(text);
        hunk.now.push({ text, added: false });
        oldLeft--;
        newLeft--;
      }
    }
    file.hunks.push(hunk);
  }
  return files;
}

/** Line diff by longest common subsequence: hunks are small. */
function lineDiff(a: ReadonlyArray<string>, b: ReadonlyArray<string>): string[] {
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push(` ${a[i]}`);
      i++;
      j++;
    } else if (i < a.length && (j >= b.length || lcs[i + 1][j] >= lcs[i][j + 1])) {
      out.push(`-${a[i++]}`);
    } else {
      out.push(`+${b[j++]}`);
    }
  }
  return out;
}

/**
 * The case's diff with its new side edited. A mined case's diff never shows
 * the fixed side as removed (that would give the answer away), so its new
 * lines stay additions; other cases are re-diffed against the original base.
 */
function rebuildDiff(c: EvalCase, edits: ReadonlyArray<FileEdit>): string {
  const out: string[] = [];
  let applied = 0;
  for (const file of parseDiff(c.diff)) {
    const own = descending(edits.filter((e) => e.file === file.path), c.id);
    const body: string[] = [];
    let delta = 0;
    for (const hunk of file.hunks) {
      const now = [...hunk.now];
      for (const e of own) {
        const at = e.line - hunk.newStart;
        if (at < 0 || at + e.before.length > hunk.now.length) continue;
        now.splice(at, e.before.length, ...e.after.map((text) => ({ text, added: true })));
        applied++;
      }
      const lines = c.kind === 'mined' ? now.map((l) => `${l.added ? '+' : ' '}${l.text}`) : lineDiff(hunk.old, now.map((l) => l.text));
      const oldCount = lines.filter((l) => l[0] !== '+').length;
      const newCount = lines.filter((l) => l[0] !== '-').length;
      if (lines.some((l) => l[0] !== ' ')) body.push(`@@ -${hunk.oldStart},${oldCount} +${hunk.newStart + delta},${newCount} @@`, ...lines);
      delta += now.length - hunk.now.length;
    }
    if (body.length) out.push(...file.header, ...body);
  }
  if (applied !== edits.length) throw new Error(`${c.id}: every fix edit must fall inside exactly one hunk of the diff`);
  return out.length ? `${out.join('\n')}\n` : '';
}

/** Shift a range past the edits above it. */
function remapRange(c: EvalCase, range: LineRange, file: string, edits: ReadonlyArray<FileEdit>): LineRange {
  if (edits.some((e) => overlapsRange(e, file, range))) {
    throw new Error(`${c.id}: a remaining bug range overlaps a fix edit; the fixed set should have been expanded`);
  }
  const shift = (line: number) =>
    edits.filter((e) => e.file === file && e.line + e.before.length - 1 < line).reduce((d, e) => d + e.after.length - e.before.length, 0);
  return { startLine: range.startLine + shift(range.startLine), endLine: range.endLine + shift(range.endLine) };
}

export function buildSnapshot(c: EvalCase, fixed: ReadonlySet<string>): StageSnapshot {
  const allFixed = expandFixed(c, fixed);
  const edits = editsFor(c, allFixed);
  if (edits.length === 0) return { diff: c.diff, files: c.files, bugs: c.bugs };

  const files: Record<string, string> = { ...c.files };
  for (const file of new Set(edits.map((e) => e.file))) {
    files[file] = applyEdits(c.files[file], edits.filter((e) => e.file === file), c.id);
  }
  const bugs: KnownBug[] = c.bugs
    .filter((b) => !allFixed.has(b.id))
    .map((b) => ({ ...b, ranges: b.ranges.map((r) => remapRange(c, r, b.file, edits)) }));
  return { diff: rebuildDiff(c, edits), files, bugs };
}
