/**
 * The repository as a case's change leaves it: the files at a pinned commit,
 * overlaid with the case's head files.
 */

import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { git, repoView, type RepoView } from '@jander99/ai-review-agentic-review';
import type { EvalCase } from './types';

/** Paths a lookup never sees: built output, and the benchmark's own answers. */
const HIDDEN = ['dist/', 'packages/benchmark/cases/', 'packages/benchmark/lookup-cases/', 'packages/benchmark/scripts/case-definitions.json'];
const hidden = (path: string) => HIDDEN.some((h) => path.startsWith(h) || path.includes(`/${h}`));

const has = (dir: string, commit: string): boolean => {
  try {
    git(dir, ['cat-file', '-e', `${commit}^{commit}`]);
    return true;
  } catch {
    return false;
  }
};

/** The commit a case sits on, and a checkout that holds it (fetched if needed). */
function checkout(c: EvalCase, root: string, cache: string): { dir: string; commit: string } {
  if (!c.origin) {
    const commit = /\b[0-9a-f]{7,40}\b/.exec(c.source)?.[0];
    if (!commit || !has(root, commit)) throw new Error(`${c.id}: commit ${commit ?? '(none)'} is not in this clone; fetch the full history`);
    return { dir: root, commit };
  }
  const { repo, sha } = c.origin;
  const dir = join(cache, repo.replace('/', '__'));
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    git(dir, ['init', '-q']);
    git(dir, ['remote', 'add', 'origin', `https://github.com/${repo}.git`]);
  }
  if (!has(dir, sha)) git(dir, ['fetch', '-q', '--depth', '1', 'origin', sha]);
  return { dir, commit: sha };
}

export function openRepo(c: EvalCase, root: string, cache: string): RepoView {
  const { dir, commit } = checkout(c, root, cache);
  const deleted = new Set([...c.diff.matchAll(/^diff --git a\/(\S+) b\/\S+\ndeleted file/gm)].map((m) => m[1]));
  return repoView(dir, commit, { hidden, deleted, overlay: new Map(Object.entries(c.files)) });
}
