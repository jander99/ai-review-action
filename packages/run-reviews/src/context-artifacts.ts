/**
 * Caller-supplied context files (changelogs, rendered manifests, value
 * diffs). Only the named paths are read, only from inside the workspace, in a
 * stable order and within character budgets. The content is untrusted: the
 * pipeline fences it as data.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ContextFile } from '@jander99/ai-review-review-pipeline';

export const CONTEXT_PER_FILE_CHARS = 40_000;
export const CONTEXT_MAX_CHARS = 120_000;
export const CONTEXT_MAX_FILES = 200;
const TRUNCATION_MARKER = '[truncated]';

export interface ContextArtifacts {
  readonly files: ContextFile[];
  /** What was cut or left out, so the review can say so. */
  readonly notes: string[];
}

/** Whether `target` is the workspace or inside it, and not inside a `.git` directory. */
function allowed(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  if (relative === '') return true;
  const segments = relative.split(path.sep);
  return segments[0] !== '..' && !path.isAbsolute(relative) && !segments.includes('.git');
}

/** Files under `directory` in a stable order. Symlinks are not followed. */
function walk(directory: string, out: string[]): void {
  const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    if (out.length >= CONTEXT_MAX_FILES) return;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory() && entry.name !== '.git') walk(full, out);
    else if (entry.isFile() && entry.name !== '.git') out.push(full);
  }
}

/** The first `maxChars` characters' worth of a file, without loading a huge one whole. */
function readStart(file: string, maxChars: number): { text: string; whole: boolean } {
  const size = fs.statSync(file).size;
  // A UTF-8 character is at most four bytes.
  const buffer = Buffer.alloc(Math.min(size, (maxChars + 1) * 4));
  const handle = fs.openSync(file, 'r');
  try {
    const read = fs.readSync(handle, buffer, 0, buffer.length, 0);
    return { text: buffer.subarray(0, read).toString('utf8'), whole: read >= size };
  } finally {
    fs.closeSync(handle);
  }
}

/**
 * Cut to `maxChars` on a line boundary, marker included. A markdown code
 * fence left open by the cut is closed, so it cannot swallow what follows.
 */
export function truncateContext(text: string, maxChars: number): string {
  // Room for the marker and a closing fence.
  const budget = Math.max(0, maxChars - TRUNCATION_MARKER.length - 16);
  const head = text.slice(0, budget);
  const lastBreak = head.lastIndexOf('\n');
  const kept = lastBreak > 0 ? head.slice(0, lastBreak) : head;
  let open = '';
  for (const line of kept.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (!marker) continue;
    if (!open) open = marker;
    else if (marker[0] === open[0] && marker.length >= open.length) open = '';
  }
  return [kept, open, TRUNCATION_MARKER].filter((part) => part !== '').join('\n');
}

/**
 * Read `context-paths`: comma- or newline-separated files and directories,
 * relative to the workspace. A path that is missing or escapes the workspace
 * throws, because reviewing without context the caller asked for is not the
 * review they asked for.
 */
export function readContextArtifacts(
  workspace: string,
  raw: string,
  budget: { perFileChars?: number; maxChars?: number } = {},
): ContextArtifacts {
  const perFile = budget.perFileChars ?? CONTEXT_PER_FILE_CHARS;
  const total = budget.maxChars ?? CONTEXT_MAX_CHARS;
  const requested = raw.split(/[,\n]/).map((entry) => entry.trim()).filter((entry) => entry !== '');
  const files: ContextFile[] = [];
  const notes: string[] = [];
  if (requested.length === 0) return { files, notes };

  const root = fs.realpathSync(workspace);
  const found = new Set<string>();
  for (const entry of requested) {
    const joined = path.resolve(root, entry);
    if (!allowed(root, joined)) {
      throw new Error(`context-paths must stay inside the workspace, outside .git (received '${entry}')`);
    }
    if (!fs.existsSync(joined)) {
      throw new Error(`context-paths entry does not exist: '${entry}'`);
    }
    // A symlink can point anywhere; judge the file it really is.
    const real = fs.realpathSync(joined);
    if (!allowed(root, real)) {
      throw new Error(`context-paths must stay inside the workspace, outside .git ('${entry}' links elsewhere)`);
    }
    if (fs.statSync(real).isDirectory()) {
      const inside: string[] = [];
      walk(real, inside);
      if (inside.length >= CONTEXT_MAX_FILES) notes.push(`context directory capped at ${CONTEXT_MAX_FILES} files: ${entry}`);
      for (const file of inside) found.add(file);
    } else {
      found.add(real);
    }
  }

  let remaining = total;
  for (const file of found) {
    const name = path.relative(root, file).split(path.sep).join('/').replace(/[<>\r\n]/g, '_');
    const limit = Math.min(perFile, remaining);
    const { text, whole } = readStart(file, limit);
    if (text.includes('\u0000')) {
      notes.push(`context file skipped (binary): ${name}`);
      continue;
    }
    const fits = whole && text.length <= limit;
    // Too little room left for a useful slice: say so rather than send a stub.
    if (!fits && limit < 200) {
      notes.push(`context file omitted (budget): ${name}`);
      continue;
    }
    const kept = fits ? text : truncateContext(text, limit);
    if (!fits) notes.push(`context file truncated: ${name}`);
    files.push({ path: name, text: kept });
    remaining -= kept.length;
  }
  return { files, notes };
}
