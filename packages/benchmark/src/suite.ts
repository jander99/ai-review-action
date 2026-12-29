/**
 * The suite manifest: a version and a content hash over every case in `cases/`.
 * A run covers all of them unless a filter narrows it.
 */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { EvalCase } from './types';

export interface SuiteCase {
  readonly id: string;
  readonly bytes: string | Uint8Array;
}

export interface Suite {
  readonly version: number;
  readonly hash: string;
}

export interface CaseFilter {
  readonly cases?: string;
  readonly kind?: string;
}

/** sha256 over (id, bytes) pairs in id order; the input order does not matter. */
export function suiteHash(cases: ReadonlyArray<SuiteCase>): string {
  const hash = createHash('sha256');
  for (const c of [...cases].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    hash.update(c.id).update('\0').update(c.bytes).update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

/** Raw case files as hashed: id from the JSON, bytes as committed. */
export function readCaseEntries(dir: string): SuiteCase[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => {
      const bytes = readFileSync(join(dir, f));
      const id = (JSON.parse(bytes.toString('utf8')) as { id?: unknown }).id;
      if (typeof id !== 'string' || !id) throw new Error(`${f}: id must be a non-empty string`);
      return { id, bytes };
    });
}

export function loadSuite(file: string): Suite {
  const value = JSON.parse(readFileSync(file, 'utf8')) as Partial<Suite>;
  const version = value.version;
  const hash = value.hash;
  if (!Number.isInteger(version) || (version as number) < 1) throw new Error(`${file}: version must be a positive integer`);
  if (typeof hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(hash)) throw new Error(`${file}: hash must be sha256:<hex>`);
  return { version: version as number, hash };
}

/** A suite is only meaningful if it describes the cases on disk. */
export function assertSuite(suite: Suite, cases: ReadonlyArray<SuiteCase>): void {
  const actual = suiteHash(cases);
  if (actual !== suite.hash) throw new Error(`cases changed; bump the suite version (suite.json has ${suite.hash}, the cases hash to ${actual})`);
}

/** The id and kind filters; both narrow. `cases` is one or more id substrings, comma-separated; any may match. */
export function selectCases(cases: ReadonlyArray<EvalCase>, filter: CaseFilter): EvalCase[] {
  const texts = (filter.cases ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  return cases.filter((c) => (texts.length === 0 || texts.some((t) => c.id.includes(t))) && (!filter.kind || c.kind === filter.kind));
}
