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

export function loadStabilityFixtures(dir: string): StabilityFixture[] {
  return files(dir).map((f) => {
    const fixture = JSON.parse(readFileSync(join(dir, f), 'utf8')) as StabilityFixture;
    if (typeof fixture.sha !== 'string' || !fixture.sha) throw new Error(`${f}: sha must be a non-empty string`);
    if (!Array.isArray(fixture.findings) || fixture.findings.length === 0) throw new Error(`${f}: findings must be a non-empty array`);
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
