/**
 * The repository as a case's change leaves it: the files at a pinned commit,
 * overlaid with the case's head files.
 */

import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { git, repoView, type RepoView } from '@jander99/ai-review-agentic-review';
import type { EvalCase } from './types';

/** Paths a lookup never sees: built output, and the benchmark's own answers. */
const HIDDEN = ['dist/', 'packages/benchmark/cases/', 'packages/benchmark/scripts/case-definitions.json'];
const hidden = (path: string) => HIDDEN.some((h) => path.startsWith(h) || path.includes(`/${h}`));

/** The full id of a revision this clone holds, or null. */
const resolve = (dir: string, rev: string): string | null => {
  try {
    return git(dir, ['rev-parse', '-q', '--verify', `${rev}^{commit}`]).trim();
  } catch {
    return null;
  }
};

/**
 * The commit a case sits on, and a checkout that holds it (fetched if needed).
 * A mined case names its fix, whose tests and changelog give the bug away, so
 * it sits on the fix's parent: the repository as it was with the bug.
 */
function checkout(c: EvalCase, root: string, cache: string): { dir: string; commit: string } {
  const mined = c.kind === 'mined';
  const at = (sha: string) => (mined ? `${sha}^` : sha);
  if (!c.origin) {
    const named = /\b[0-9a-f]{7,40}\b/.exec(c.source)?.[0];
    const commit = named ? resolve(root, at(named)) : null;
    if (!commit) throw new Error(`${c.id}: commit ${named ? at(named) : '(none)'} is not in this clone; fetch the full history`);
    return { dir: root, commit };
  }
  const { repo, sha } = c.origin;
  const dir = join(cache, repo.replace('/', '__'));
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-q']);
    git(dir, ['remote', 'add', 'origin', `https://github.com/${repo}.git`]);
  }
  if (!resolve(dir, at(sha))) git(dir, ['fetch', '-q', '--depth', mined ? '2' : '1', 'origin', sha]);
  const commit = resolve(dir, at(sha));
  if (!commit) throw new Error(`${c.id}: ${repo} has no commit ${at(sha)}`);
  return { dir, commit };
}

/** Where the clones of other repositories are kept. */
export const caseCache = (root: string): string => process.env.CASE_REPO_CACHE || join(root, '.cache', 'case-repos');

export function openRepo(c: EvalCase, root: string, cache: string): RepoView {
  const { dir, commit } = checkout(c, root, cache);
  const deleted = new Set([...c.diff.matchAll(/^diff --git a\/(\S+) b\/\S+\ndeleted file/gm)].map((m) => m[1]));
  return repoView(dir, commit, { hidden, deleted, overlay: new Map(Object.entries(c.files)) });
}

/** A changed file's text, or undefined when it is missing or binary. */
export const readFrom = (repo: RepoView) => (path: string): string | undefined => {
  const text = repo.read(path)?.join('\n');
  return text?.includes('\0') ? undefined : text;
};
