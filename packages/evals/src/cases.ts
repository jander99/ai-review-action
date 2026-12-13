/**
 * Load and validate eval cases. A case that cannot be scored (a bug range
 * outside its file, a bug in a file the case does not carry) is rejected
 * here rather than silently scoring zero.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CaseKind, EvalCase, FileEdit } from './types';

const KINDS: ReadonlyArray<CaseKind> = ['mined', 'seeded', 'clean'];

export function validateCase(value: unknown, where = 'case'): EvalCase {
  const c = value as EvalCase;
  const fail = (msg: string): never => {
    throw new Error(`${where}: ${msg}`);
  };
  if (typeof c?.id !== 'string' || !c.id) fail('id must be a non-empty string');
  if (!KINDS.includes(c.kind)) fail(`kind must be one of ${KINDS.join(', ')}`);
  if (typeof c.diff !== 'string' || !c.diff.trim()) fail('diff must be non-empty');
  if (!c.files || typeof c.files !== 'object') fail('files must be an object');
  if (!Array.isArray(c.bugs)) fail('bugs must be an array');
  if (c.kind === 'clean' && c.bugs.length > 0) fail('a clean case has no bugs');
  if (c.kind !== 'clean' && c.bugs.length === 0) fail(`a ${c.kind} case needs at least one bug`);
  const ids = new Set<string>();
  for (const bug of c.bugs) {
    if (ids.has(bug.id)) fail(`bug id ${bug.id} is duplicated`);
    ids.add(bug.id);
    const text = c.files[bug.file];
    if (text === undefined) fail(`bug ${bug.id}: file ${bug.file} is not in files`);
    if (!c.diff.includes(`b/${bug.file}`)) fail(`bug ${bug.id}: file ${bug.file} is not in the diff`);
    const lines = text.split('\n').length;
    if (!Array.isArray(bug.ranges) || bug.ranges.length === 0) fail(`bug ${bug.id}: needs at least one range`);
    for (const r of bug.ranges) {
      if (!(r.startLine >= 1 && r.endLine >= r.startLine && r.endLine <= lines)) {
        fail(`bug ${bug.id}: range ${r.startLine}-${r.endLine} is outside ${bug.file} (${lines} lines)`);
      }
    }
  }
  if (c.fixes !== undefined) {
    const fixes = c.fixes as Readonly<Record<string, ReadonlyArray<FileEdit>>>;
    if (!fixes || typeof fixes !== 'object') fail('fixes must be an object');
    for (const bug of c.bugs) {
      const edits: ReadonlyArray<FileEdit> = fixes[bug.id] ?? [];
      if (edits.length === 0) fail(`bug ${bug.id}: needs at least one fix edit`);
      for (const e of edits) {
        if (typeof e?.file !== 'string' || typeof e.before !== 'string' || typeof e.after !== 'string' || !e.before) {
          fail(`bug ${bug.id}: each edit needs file, before and after`);
        }
        const text = c.files[e.file];
        if (text === undefined) fail(`bug ${bug.id}: fix edit for ${e.file}, which the case does not carry`);
        const at = text.indexOf(e.before);
        if (at < 0) fail(`bug ${bug.id}: fix edit text not found in ${e.file}`);
        if (text.indexOf(e.before, at + 1) >= 0) fail(`bug ${bug.id}: fix edit text is not unique in ${e.file}`);
        const end = at + e.before.length;
        if (at > 0 && text[at - 1] !== '\n') fail(`bug ${bug.id}: fix edit must start at a line boundary in ${e.file}`);
        if (end < text.length && text[end] !== '\n') fail(`bug ${bug.id}: fix edit must end at a line boundary in ${e.file}`);
      }
    }
  }
  return c;
}

export function loadCases(dir: string, filter?: (c: EvalCase) => boolean): EvalCase[] {
  const cases = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => validateCase(JSON.parse(readFileSync(join(dir, f), 'utf8')), f));
  return filter ? cases.filter(filter) : cases;
}
