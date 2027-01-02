/**
 * A repository at one commit, read from git objects only, so a lookup cannot
 * reach an untracked file, a symlink target or the working tree.
 */

import { execFileSync } from 'node:child_process';

export interface RepoView {
  /** `path:line:text` for every line holding `text`. */
  search(text: string): string[];
  /** The file's lines, or null when there is no such file to read. */
  read(path: string): string[] | null;
  /** Every file under a directory, or in the whole repository. */
  list(dir?: string): string[];
  /** The last commits that touched a path: id, date and subject. */
  history(path: string): string[];
}

export interface RepoViewOptions {
  /** Paths a lookup never sees. */
  readonly hidden?: (path: string) => boolean;
  /** Files that replace the commit's own (the benchmark's head files). */
  readonly overlay?: ReadonlyMap<string, string>;
  /** Files the change removes from the commit. */
  readonly deleted?: ReadonlySet<string>;
}

const GIT_TIMEOUT_MS = 15_000;
const HISTORY_COMMITS = 15;

export const git = (dir: string, args: ReadonlyArray<string>): string =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], timeout: GIT_TIMEOUT_MS });

/** As git names it, so `./dist/x` cannot pass for something other than `dist/x`. null when it climbs with `..`. */
function gitPath(path: string): string | null {
  const parts = path.split('/').filter((p) => p !== '' && p !== '.');
  return parts.includes('..') ? null : parts.join('/');
}

export function repoView(root: string, commit: string, opts: RepoViewOptions = {}): RepoView {
  const overlay = opts.overlay ?? new Map<string, string>();
  const replaced = (path: string) => overlay.has(path) || opts.deleted?.has(path) === true || opts.hidden?.(path) === true;
  return {
    search(text) {
      let out = '';
      try {
        out = git(root, ['grep', '-nIF', '-e', text, commit]);
      } catch (err) {
        // Exit 1 is "no match"; anything else is a real failure.
        if ((err as { status?: number }).status !== 1) throw err;
      }
      const committed = out.split('\n').map((l) => l.slice(commit.length + 1)).filter((l) => l !== '' && !replaced(l.slice(0, l.indexOf(':'))));
      const changed = [...overlay].flatMap(([path, body]) => body.split('\n').flatMap((l, i) => (l.includes(text) ? [`${path}:${i + 1}:${l}`] : [])));
      return [...changed, ...committed];
    },
    read(asked) {
      const path = gitPath(asked);
      if (!path) return null;
      const body = overlay.get(path);
      if (body !== undefined) return body.split('\n');
      if (replaced(path)) return null;
      try {
        // A symlink's blob is its target path, which is all a reader gets.
        return git(root, ['cat-file', 'blob', `${commit}:${path}`]).split('\n');
      } catch (err) {
        // Exit 128 is "no such blob"; a timeout or an oversized file is not.
        if ((err as { status?: number }).status !== 128) throw err;
        return null;
      }
    },
    list(dir = '') {
      const prefix = gitPath(dir);
      if (prefix === null) return [];
      const under = (path: string) => prefix === '' || path === prefix || path.startsWith(`${prefix}/`);
      const committed = git(root, ['ls-tree', '-r', '-z', '--name-only', commit]).split('\0').filter((p) => p !== '' && !replaced(p));
      return [...committed, ...overlay.keys()].filter(under).sort();
    },
    history(asked) {
      const path = gitPath(asked);
      if (!path || opts.hidden?.(path)) return [];
      // A directory's history would include its hidden files.
      const entry = git(root, ['--literal-pathspecs', 'ls-tree', '-z', commit, '--', path]);
      if (/^\d+ (?!blob)/.test(entry)) return [];
      return git(root, ['--literal-pathspecs', 'log', `-${HISTORY_COMMITS}`, '--format=%h %as %s', commit, '--', path]).split('\n').filter(Boolean);
    },
  };
}
