/**
 * Load and validate eval cases. A case that cannot be scored (a bug range
 * outside its file, a bug in a file the case does not carry) is rejected
 * here rather than silently scoring zero.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CaseKind, EvalCase } from './types';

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
  return c;
}

export function loadCases(dir: string, filter?: (c: EvalCase) => boolean): EvalCase[] {
  const cases = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => validateCase(JSON.parse(readFileSync(join(dir, f), 'utf8')), f));
  return filter ? cases.filter(filter) : cases;
}
