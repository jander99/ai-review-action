/**
 * Review types: `code` always runs, and each other name adds a reviewer with
 * its own prompt file. A name is looked up in the reviewed repository first,
 * then among the prompts shipped with this action.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export const BASE_REVIEW_TYPE = 'code';
/** Where a repository keeps its own review prompts, as `<name>.md`. */
export const REVIEW_TYPE_DIR = '.github/ai-review';
export const REVIEW_TYPE_MAX_CHARS = 32_000;

export interface ReviewType {
  readonly name: string;
  /** Who supplied the prompt. */
  readonly source: 'repository' | 'action';
  readonly text: string;
}

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The names to run, `code` first, without repeats. */
export function parseReviewTypes(raw: string): string[] {
  const names = raw.split(/[,\n]/).map((name) => name.trim()).filter(Boolean);
  for (const name of names) {
    if (!NAME.test(name)) throw new Error(`review-type '${name}' is not a valid name: use lowercase letters, numbers and dashes`);
  }
  return [...new Set([BASE_REVIEW_TYPE, ...names])];
}

/** `prompts/` at the action's root, from whichever bundle this runs in. */
function actionPromptDir(): string {
  let dir = __dirname;
  for (let up = 0; up < 4; up++) {
    if (fs.existsSync(path.join(dir, 'prompts', `${BASE_REVIEW_TYPE}.md`))) return path.join(dir, 'prompts');
    dir = path.dirname(dir);
  }
  throw new Error('the action\'s own prompts/ directory is missing');
}

const git = (workingDir: string, ...args: string[]) =>
  spawnSync('git', ['-C', workingDir, '--literal-pathspecs', ...args], { encoding: 'utf8', maxBuffer: 1_000_000, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 });

/** The repository's prompt files at the base commit, by review type. */
function repositoryPrompts(workingDir: string, baseSha: string | undefined): Map<string, { mode: string; blob: string }> {
  const found = new Map<string, { mode: string; blob: string }>();
  if (!baseSha) return found;
  // No such commit or directory means the repository has none.
  const tree = git(workingDir, 'ls-tree', '-z', baseSha, '--', `${REVIEW_TYPE_DIR}/`);
  if (tree.status !== 0) return found;
  for (const entry of tree.stdout.split('\0')) {
    const [, mode, blob, file] = /^(\d+) \w+ ([0-9a-f]+)\t(.+)$/.exec(entry) ?? [];
    const name = file && path.posix.basename(file, '.md');
    if (name && file === `${REVIEW_TYPE_DIR}/${name}.md` && NAME.test(name)) found.set(name, { mode, blob });
  }
  return found;
}

/**
 * The prompt of each review type. A repository's own come from the base
 * commit: read from the head, a pull request could rewrite its own review.
 */
export function resolveReviewTypes(names: ReadonlyArray<string>, workingDir: string, baseSha: string | undefined): ReviewType[] {
  const own = repositoryPrompts(workingDir, baseSha);
  const shippedDir = actionPromptDir();
  const shipped = fs.readdirSync(shippedDir).filter((f) => f.endsWith('.md')).map((f) => path.basename(f, '.md'));
  return names.map((name): ReviewType => {
    const file = own.get(name);
    if (file) {
      const where = `${REVIEW_TYPE_DIR}/${name}.md`;
      if (!file.mode.startsWith('100')) throw new Error(`review-type '${name}': ${where} must be a regular file`);
      const blob = git(workingDir, 'cat-file', 'blob', file.blob);
      if (blob.status !== 0) throw new Error(`review-type '${name}': could not read ${where}`);
      const text = blob.stdout.trim();
      if (!text) throw new Error(`review-type '${name}': ${where} is empty`);
      if (text.length > REVIEW_TYPE_MAX_CHARS) throw new Error(`review-type '${name}': ${where} is over ${REVIEW_TYPE_MAX_CHARS} characters`);
      return { name, source: 'repository', text };
    }
    if (shipped.includes(name)) {
      return { name, source: 'action', text: fs.readFileSync(path.join(shippedDir, `${name}.md`), 'utf8').trim() };
    }
    const known = [...new Set([...shipped, ...own.keys()])].sort().join(', ');
    throw new Error(`review-type '${name}' has no prompt. Add ${REVIEW_TYPE_DIR}/${name}.md on the base branch (one added in this pull request does not count until it is merged), or use one of: ${known}`);
  });
}
