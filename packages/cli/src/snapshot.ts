/**
 * Turns the working tree into something the action can review: a throwaway
 * commit of everything on disk, and the merge base to compare it with. The
 * real index, branches and working tree are not touched; the snapshot's objects
 * stay unreachable in the object database until git collects them.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { REVIEW_DIFF_EXCLUDE_PATHSPECS } from '@jander99/ai-review-run-reviews';

export interface Snapshot {
  root: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
  branch: string;
  /** Files git does not track yet; they are part of the review. */
  untracked: string[];
  /** Whether anything the review can see differs from the base. */
  changed: boolean;
}

const DEFAULT_BASES = ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'];

function run(dir: string, args: string[], env?: NodeJS.ProcessEnv) {
  return spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 16_000_000, env });
}

function git(dir: string, args: string[], env?: NodeJS.ProcessEnv): string {
  const result = run(dir, args, env);
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.error?.message ?? result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

/** `tempDir` receives the scratch index; the caller removes it. */
export function takeSnapshot(cwd: string, base: string | undefined, tempDir: string, env: NodeJS.ProcessEnv): Snapshot {
  const root = git(cwd, ['rev-parse', '--show-toplevel']);
  if (run(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).status !== 0) {
    throw new Error('the current branch has no commits yet; commit something first');
  }
  const baseRef = (base ? [base] : DEFAULT_BASES).find(
    (ref) => run(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).status === 0,
  );
  if (!baseRef) {
    throw new Error(base ? `base ref not found: ${base}` : 'no default branch found; pass --base <ref>');
  }
  const baseSha = git(root, ['merge-base', baseRef, 'HEAD']);

  const index = join(tempDir, 'index');
  const realIndex = resolve(root, git(root, ['rev-parse', '--git-path', 'index']));
  if (existsSync(realIndex)) copyFileSync(realIndex, index);
  const scratch: NodeJS.ProcessEnv = {
    ...env,
    GIT_INDEX_FILE: index,
    GIT_AUTHOR_NAME: 'ai-review',
    GIT_AUTHOR_EMAIL: 'ai-review@localhost',
    GIT_COMMITTER_NAME: 'ai-review',
    GIT_COMMITTER_EMAIL: 'ai-review@localhost',
  };
  // -z, and no trimming: file names may hold any character.
  const listed = run(root, ['ls-files', '-z', '--others', '--exclude-standard'], env);
  if (listed.error || listed.status !== 0) {
    throw new Error(`git ls-files failed: ${listed.error?.message ?? listed.stderr.trim()}`);
  }
  const untracked = listed.stdout.split('\0').filter(Boolean);
  git(root, ['add', '-A'], scratch);
  const tree = git(root, ['write-tree'], scratch);
  const headSha = git(root, ['commit-tree', tree, '-p', 'HEAD', '-m', 'ai-review snapshot'], scratch);

  const diff = run(root, ['diff', '--quiet', '--no-ext-diff', '--no-textconv', baseSha, headSha, '--', ...REVIEW_DIFF_EXCLUDE_PATHSPECS]);
  if (diff.status !== 0 && diff.status !== 1) {
    throw new Error(`git diff failed: ${diff.error?.message ?? diff.stderr.trim()}`);
  }
  const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);

  return {
    root,
    baseRef,
    baseSha,
    headSha,
    // A detached HEAD has no branch name; this also heads the review without --title.
    branch: branch === 'HEAD' ? git(root, ['rev-parse', '--short', 'HEAD']) : branch,
    untracked,
    changed: diff.status === 1,
  };
}
