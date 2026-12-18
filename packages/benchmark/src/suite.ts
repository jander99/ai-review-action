/**
 * The suite manifest: which cases exist (by content hash) and which tiers
 * run them.
 *
 * `hash` covers the sorted case files, id and bytes. A case fetched at run
 * time is not in `cases/`; its manifest entry feeds the same hash by
 * appending an `{id, bytes}` pair, which is why `suiteHash` takes a list
 * rather than a directory.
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
  readonly tiers: Readonly<Record<string, ReadonlyArray<string>>>;
}

export interface CaseFilter {
  readonly tier?: string;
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
  const tiers = value.tiers;
  if (!Number.isInteger(version) || (version as number) < 1) throw new Error(`${file}: version must be a positive integer`);
  if (typeof hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(hash)) throw new Error(`${file}: hash must be sha256:<hex>`);
  if (!tiers || typeof tiers !== 'object' || Object.keys(tiers).length === 0) throw new Error(`${file}: tiers must be a non-empty object`);
  for (const [name, list] of Object.entries(tiers)) {
    if (!Array.isArray(list) || list.some((id) => typeof id !== 'string')) throw new Error(`${file}: tier '${name}' must be an array of case ids`);
  }
  return { version: version as number, hash, tiers };
}

/**
 * A suite is only meaningful if it describes the cases on disk: the hash
 * matches, every tier id is a real case, and every case is in a tier.
 * `extra` entries (the judge-stability fixtures) feed the hash but are in no tier.
 */
export function assertSuite(suite: Suite, cases: ReadonlyArray<SuiteCase>, extra: ReadonlyArray<SuiteCase> = []): void {
  const actual = suiteHash([...cases, ...extra]);
  if (actual !== suite.hash) {
    throw new Error(`cases changed; bump the suite version (suite.json has ${suite.hash}, the cases and stability fixtures hash to ${actual})`);
  }
  const known = new Set(cases.map((c) => c.id));
  const tiered = new Set<string>();
  for (const [name, list] of Object.entries(suite.tiers)) {
    for (const id of list) {
      if (!known.has(id)) throw new Error(`suite.json: tier '${name}' names unknown case '${id}'`);
      tiered.add(id);
    }
  }
  for (const c of cases) {
    if (!tiered.has(c.id)) throw new Error(`suite.json: case '${c.id}' is in no tier`);
  }
}

/** Tier first, then the id-substring and kind filters; every filter narrows. */
export function selectCases(cases: ReadonlyArray<EvalCase>, suite: Suite, filter: CaseFilter): EvalCase[] {
  let tier: ReadonlyArray<string> | undefined;
  if (filter.tier !== undefined) {
    tier = suite.tiers[filter.tier];
    if (!tier) throw new Error(`unknown tier '${filter.tier}'; suite.json has: ${Object.keys(suite.tiers).join(', ')}`);
  }
  return cases.filter(
    (c) => (!tier || tier.includes(c.id)) && (!filter.cases || c.id.includes(filter.cases)) && (!filter.kind || c.kind === filter.kind),
  );
}
