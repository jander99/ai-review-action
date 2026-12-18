/**
 * The stability fixtures: ten squash commits, each with its diff, the text of
 * the touched files and three hand-written findings. Self-contained: the
 * `sha` is provenance only, nothing is fetched at run time.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ProposedFinding } from '@jander99/ai-review-review-contract';
import type { SuiteCase } from '../suite';
import type { Expected } from './summarize';

export interface StabilityFixture {
  readonly sha: string;
  readonly diff: string;
  readonly files: Readonly<Record<string, string>>;
  readonly findings: ReadonlyArray<ProposedFinding & { readonly expected: Expected }>;
}

/** Where the fixtures live, given the benchmark package root. */
export const stabilityFixturesDir = (packageRoot: string): string => join(packageRoot, 'src', 'stability', 'fixtures');

const files = (dir: string) => readdirSync(dir).filter((f) => f.endsWith('.json')).sort();

const EXPECTED = ['supported', 'unsupported', 'borderline'];

/** Checked before any judge call is paid for; a bad fixture would otherwise fail at the summary. */
function validateFixture(fixture: StabilityFixture, name: string): void {
  if (typeof fixture.sha !== 'string' || !fixture.sha || fixture.sha.includes('/')) throw new Error(`${name}: sha must be a non-empty string without '/'`);
  if (typeof fixture.diff !== 'string' || !fixture.diff) throw new Error(`${name}: diff must be a non-empty string`);
  if (!fixture.files || typeof fixture.files !== 'object' || Object.values(fixture.files).some((t) => typeof t !== 'string')) {
    throw new Error(`${name}: files must map paths to text`);
  }
  if (!Array.isArray(fixture.findings) || fixture.findings.length === 0) throw new Error(`${name}: findings must be a non-empty array`);
  const ids = new Set<string>();
  for (const f of fixture.findings) {
    if (typeof f?.id !== 'string' || !f.id) throw new Error(`${name}: every finding needs an id`);
    if (ids.has(f.id)) throw new Error(`${name}: finding id ${f.id} is duplicated`);
    ids.add(f.id);
    if (!EXPECTED.includes(f.expected)) throw new Error(`${name}: finding ${f.id} expected must be one of ${EXPECTED.join(', ')}`);
  }
}

export function loadStabilityFixtures(dir: string): StabilityFixture[] {
  return files(dir).map((f) => {
    const fixture = JSON.parse(readFileSync(join(dir, f), 'utf8')) as StabilityFixture;
    validateFixture(fixture, f);
    return fixture;
  });
}

/** Fixture files as hashed into the suite: id `stability/<sha>`, bytes as committed. */
export function readStabilityEntries(dir: string): SuiteCase[] {
  return files(dir).map((f) => {
    const bytes = readFileSync(join(dir, f));
    const sha = (JSON.parse(bytes.toString('utf8')) as { sha?: unknown }).sha;
    if (typeof sha !== 'string' || !sha) throw new Error(`${f}: sha must be a non-empty string`);
    return { id: `stability/${sha}`, bytes };
  });
}
