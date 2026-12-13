/**
 * Staged snapshots: a case rewritten after a set of bugs is fixed.
 *
 * Fixes are exact, line-aligned text replacements. Applying a subset gives
 * the new file texts, a base -> current unified diff built from the edits
 * themselves, and ground-truth ranges remapped through the line shifts.
 * Bugs whose fix edits overlap another bug are fixed together: a single
 * hunk can resolve more than one bug.
 */

import type { EvalCase, FileEdit, KnownBug, LineRange, StageSnapshot } from './types';

interface LocatedEdit extends FileEdit {
  readonly start: number;
  readonly end: number;
  readonly startLine: number;
  readonly oldCount: number;
  readonly newLines: ReadonlyArray<string>;
}

const CONTEXT = 3;

const editKey = (e: FileEdit) => `${e.file}\0${e.before}\0${e.after}`;

export function dedupeEdits(edits: ReadonlyArray<FileEdit>): FileEdit[] {
  const seen = new Map<string, FileEdit>();
  for (const e of edits) seen.set(editKey(e), e);
  return [...seen.values()];
}

function locate(text: string, e: FileEdit, where: string): number {
  const at = text.indexOf(e.before);
  if (at < 0) throw new Error(`${where}: edit text not found in ${e.file}`);
  if (text.indexOf(e.before, at + 1) >= 0) throw new Error(`${where}: edit text is not unique in ${e.file}`);
  return at;
}

const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length;

function locateAll(c: EvalCase, edits: ReadonlyArray<FileEdit>): LocatedEdit[] {
  return dedupeEdits(edits).map((e) => {
    const text = c.files[e.file];
    if (text === undefined) throw new Error(`fix edit for ${e.file}, which the case does not carry`);
    const start = locate(text, e, c.id);
    const end = start + e.before.length;
    return {
      ...e,
      start,
      end,
      startLine: lineOf(text, start),
      oldCount: e.before.split('\n').length,
      newLines: e.after === '' ? [] : e.after.split('\n'),
    };
  });
}

const overlapsRange = (e: LocatedEdit, file: string, r: LineRange) =>
  e.file === file && e.startLine <= r.endLine && e.startLine + e.oldCount - 1 >= r.startLine;

/**
 * Fix ids closed over shared edits: if a selected bug's edit overlaps another
 * bug's range, that bug is fixed too, and its own edits are applied as well.
 */
export function expandFixed(c: EvalCase, fixed: ReadonlySet<string>): Set<string> {
  const out = new Set(fixed);
  if (!c.fixes) return out;
  for (let changed = true; changed; ) {
    changed = false;
    const edits = locateAll(c, [...out].flatMap((id) => c.fixes?.[id] ?? []));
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

function applyEdits(text: string, edits: ReadonlyArray<LocatedEdit>, where: string): string {
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start < sorted[i - 1].end) throw new Error(`${where}: fix edits overlap in ${sorted[i].file}`);
  }
  let out = text;
  for (const e of [...sorted].reverse()) out = out.slice(0, e.start) + e.after + out.slice(e.end);
  return out;
}

interface HunkRange {
  start: number;
  end: number;
}

/** Unified diff hunks from line-aligned edits, with 3 lines of context. */
function hunksFor(text: string, edits: ReadonlyArray<LocatedEdit>): string[] {
  const lines = text.split('\n');
  const ranges: HunkRange[] = edits
    .map((e) => ({
      start: Math.max(0, e.startLine - 1 - CONTEXT),
      end: Math.min(lines.length, e.startLine - 1 + e.oldCount + CONTEXT),
    }))
    .sort((a, b) => a.start - b.start);
  const merged: HunkRange[] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }

  const out: string[] = [];
  let deltaBefore = 0;
  for (const m of merged) {
    const inside = edits
      .filter((e) => e.startLine - 1 >= m.start && e.startLine - 1 + e.oldCount <= m.end)
      .sort((a, b) => a.startLine - b.startLine);
    const oldCount = m.end - m.start;
    const delta = inside.reduce((d, e) => d + e.newLines.length - e.oldCount, 0);
    out.push(`@@ -${m.start + 1},${oldCount} +${m.start + 1 + deltaBefore},${oldCount + delta} @@`);
    for (let i = m.start; i < m.end; ) {
      const e = inside.find((x) => x.startLine - 1 === i);
      if (e) {
        for (let k = 0; k < e.oldCount; k++) out.push(`-${lines[i + k]}`);
        for (const line of e.newLines) out.push(`+${line}`);
        i += e.oldCount;
      } else {
        out.push(` ${lines[i]}`);
        i += 1;
      }
    }
    deltaBefore += delta;
  }
  return out;
}

/** Shift a range past edits that end before it. Remaining ranges never overlap an edit. */
function remapRange(c: EvalCase, range: LineRange, file: string, edits: ReadonlyArray<LocatedEdit>): LineRange {
  for (const e of edits) {
    if (overlapsRange(e, file, range)) {
      throw new Error(`${c.id}: a remaining bug range overlaps a fix edit; the fixer should have expanded the fixed set`);
    }
  }
  const shift = (line: number) =>
    edits
      .filter((e) => e.file === file && e.startLine + e.oldCount - 1 < line)
      .reduce((d, e) => d + e.newLines.length - e.oldCount, 0);
  return { startLine: range.startLine + shift(range.startLine), endLine: range.endLine + shift(range.endLine) };
}

export function buildSnapshot(c: EvalCase, fixed: ReadonlySet<string>): StageSnapshot {
  const allFixed = expandFixed(c, fixed);
  const edits = locateAll(c, [...allFixed].flatMap((id) => c.fixes?.[id] ?? []));
  if (edits.length === 0) return { diff: c.diff, files: c.files, bugs: c.bugs };

  const byFile = new Map<string, LocatedEdit[]>();
  for (const e of edits) byFile.set(e.file, [...(byFile.get(e.file) ?? []), e]);

  const files: Record<string, string> = {};
  const diff: string[] = [];
  for (const file of [...byFile.keys()].sort()) {
    const before = c.files[file];
    const fileEdits = byFile.get(file) ?? [];
    const after = applyEdits(before, fileEdits, c.id);
    if (after === before) continue;
    files[file] = after;
    diff.push(`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, ...hunksFor(before, fileEdits));
  }

  const bugs: KnownBug[] = c.bugs
    .filter((b) => !allFixed.has(b.id))
    .map((b) => ({
      ...b,
      ranges: b.ranges.map((r) => remapRange(c, r, b.file, byFile.get(b.file) ?? [])),
    }));

  return { diff: diff.length ? `${diff.join('\n')}\n` : '', files, bugs };
}
