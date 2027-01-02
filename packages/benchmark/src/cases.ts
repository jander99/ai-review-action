/**
 * Load and validate benchmark cases. A case that cannot be scored (a bug range
 * outside its file, a bug in a file the case does not carry) is rejected
 * here rather than silently scoring zero.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { REVIEW_DIFF_MAX_BYTES } from '@jander99/ai-review-review-pipeline';
import type { CaseKind, EvalCase, FileEdit } from './types';

const KINDS: ReadonlyArray<CaseKind> = ['mined', 'seeded', 'clean'];

/** Licenses whose terms allow redistributing a copy with the notice kept. */
export const REDISTRIBUTABLE_LICENSES: ReadonlyArray<string> = ['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC'];
/** Largest upstream file, and largest diff of a case that is not `large`. */
export const MAX_CASE_FILE_BYTES = 200_000;
export const MAX_CASE_DIFF_BYTES = 50_000;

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
  if (c.large !== undefined && (c.large !== true || c.diff.length <= REVIEW_DIFF_MAX_BYTES)) fail(`large is for a diff over ${REVIEW_DIFF_MAX_BYTES} characters`);
  if (c.origin !== undefined) {
    const o = c.origin;
    if (typeof o?.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(o.repo)) fail('origin.repo must be owner/name');
    if (typeof o.sha !== 'string' || !/^[0-9a-f]{40}$/.test(o.sha)) fail('origin.sha must be a 40-character commit id');
    if (!REDISTRIBUTABLE_LICENSES.includes(o.license)) fail(`origin.license must be one of ${REDISTRIBUTABLE_LICENSES.join(', ')}`);
    if (typeof o.licenseFile !== 'string' || !o.licenseFile.trim()) fail('origin.licenseFile must name the upstream license file');
    if (o.notice !== undefined && (typeof o.notice !== 'string' || !o.notice.trim())) fail('origin.notice, when present, must be non-empty');
    for (const [file, text] of Object.entries(c.files)) {
      if (Buffer.byteLength(text) > MAX_CASE_FILE_BYTES) fail(`${file} is over ${MAX_CASE_FILE_BYTES} bytes`);
    }
    if (!c.large && Buffer.byteLength(c.diff) > MAX_CASE_DIFF_BYTES) fail(`diff is over ${MAX_CASE_DIFF_BYTES} bytes`);
  }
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
        const lines = (v: unknown): v is string[] => Array.isArray(v) && v.every((l) => typeof l === 'string');
        if (typeof e?.file !== 'string' || !Number.isInteger(e.line) || e.line < 1 || !lines(e.before) || !lines(e.after)) {
          fail(`bug ${bug.id}: each edit needs file, line, before and after`);
        }
        const text = c.files[e.file];
        if (text === undefined) fail(`bug ${bug.id}: fix edit for ${e.file}, which the case does not carry`);
        if (text.split('\n').slice(e.line - 1, e.line - 1 + e.before.length).join('\n') !== e.before.join('\n')) {
          fail(`bug ${bug.id}: fix edit does not match ${e.file}:${e.line}`);
        }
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
