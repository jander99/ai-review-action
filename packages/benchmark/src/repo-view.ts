/**
 * The repository as a case's change leaves it: the files at a pinned commit,
 * overlaid with the case's head files. Read from git objects only, so a tool
 * cannot reach an untracked file, a symlink target or the working tree.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { EvalCase } from './types';

/** Paths a lookup never sees: built output, and the benchmark's own answers. */
const HIDDEN = ['dist/', 'packages/benchmark/cases/', 'packages/benchmark/lookup-cases/', 'packages/benchmark/scripts/case-definitions.json'];
const hidden = (path: string) => HIDDEN.some((h) => path.startsWith(h) || path.includes(`/${h}`));

export interface RepoView {
  /** `path:line:text` for every line holding `text`. */
  search(text: string): string[];
  /** The file's lines, or null when the change leaves no such file. */
  read(path: string): string[] | null;
}

const git = (dir: string, args: ReadonlyArray<string>): string =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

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
  const overlay = new Map(Object.entries(c.files));
  const deleted = new Set([...c.diff.matchAll(/^diff --git a\/(\S+) b\/\S+\ndeleted file/gm)].map((m) => m[1]));
  const replaced = (path: string) => overlay.has(path) || deleted.has(path) || hidden(path);
  return {
    search(text) {
      let out = '';
      try {
        out = git(dir, ['grep', '-nIF', '-e', text, commit]);
      } catch (err) {
        // Exit 1 is "no match"; anything else is a real failure.
        if ((err as { status?: number }).status !== 1) throw err;
      }
      const committed = out.split('\n').map((l) => l.slice(commit.length + 1)).filter((l) => l !== '' && !replaced(l.slice(0, l.indexOf(':'))));
      const changed = [...overlay].flatMap(([path, body]) => body.split('\n').flatMap((l, i) => (l.includes(text) ? [`${path}:${i + 1}:${l}`] : [])));
      return [...changed, ...committed];
    },
    read(path) {
      const body = overlay.get(path);
      if (body !== undefined) return body.split('\n');
      if (replaced(path)) return null;
      try {
        // A symlink's blob is its target path, which is all a reader gets.
        return git(dir, ['cat-file', 'blob', `${commit}:${path}`]).split('\n');
      } catch {
        return null;
      }
    },
  };
}
