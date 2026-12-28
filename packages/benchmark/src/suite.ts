/**
 * A suite's manifest: a version and a content hash over every case in its
 * `cases/`. A run covers all of one suite unless a filter narrows it.
 */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadCases } from './cases';
import type { EvalCase } from './types';

/**
 * Each suite's folder under packages/benchmark. `held-out` is for checkpoints
 * only: tuning a prompt or threshold on it would make it another `main`.
 */
const SUITES = { main: '.', 'held-out': 'heldout' } as const;
export type SuiteName = keyof typeof SUITES;

export function parseSuiteName(value: string): SuiteName {
  if (!Object.keys(SUITES).includes(value)) throw new Error(`suite must be one of ${Object.keys(SUITES).join(', ')}`);
  return value as SuiteName;
}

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

/** A suite's manifest and cases, checked against each other. */
export function openSuite(root: string, name: SuiteName): { suite: Suite; cases: EvalCase[] } {
  const dir = join(root, SUITES[name]);
  const suite = loadSuite(join(dir, 'suite.json'));
  assertSuite(suite, readCaseEntries(join(dir, 'cases')));
  return { suite, cases: loadCases(join(dir, 'cases')) };
}

/** The suite a saved run used, or `main` when none here has its hash, which callers then refuse. */
export function openSuiteOf(root: string, hash: string | undefined): { suite: Suite; cases: EvalCase[] } {
  const names = Object.keys(SUITES) as SuiteName[];
  return openSuite(root, names.find((name) => loadSuite(join(root, SUITES[name], 'suite.json')).hash === hash) ?? 'main');
}

/** The id-substring and kind filters; every filter narrows. */
export function selectCases(cases: ReadonlyArray<EvalCase>, filter: CaseFilter): EvalCase[] {
  return cases.filter((c) => (!filter.cases || c.id.includes(filter.cases)) && (!filter.kind || c.kind === filter.kind));
}
