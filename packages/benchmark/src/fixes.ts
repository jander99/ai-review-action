/**
 * A case with its bugs fixed. The edits come from git history, never from a
 * model, so they prove where each known bug is: putting them back must give
 * the original file.
 */

import type { EvalCase, FileEdit } from './types';

const editKey = (e: FileEdit) => `${e.file}\0${e.line}\0${e.before.join('\n')}\0${e.after.join('\n')}`;

/** Every file of the case with all stored fixes applied. Bugs may share an edit; it is applied once. */
export function fixedFiles(c: EvalCase): Record<string, string> {
  const edits = [...new Map(Object.values(c.fixes ?? {}).flat().map((e) => [editKey(e), e])).values()];
  // Last first, so applying one never moves the next.
  edits.sort((a, b) => b.line - a.line || b.before.length - a.before.length);
  const files: Record<string, string> = { ...c.files };
  const reached = new Map<string, number>();
  for (const e of edits) {
    if (e.line + e.before.length > (reached.get(e.file) ?? Infinity)) throw new Error(`${c.id}: fix edits overlap in ${e.file}`);
    reached.set(e.file, e.line);
    const lines = files[e.file].split('\n');
    if (lines.slice(e.line - 1, e.line - 1 + e.before.length).join('\n') !== e.before.join('\n')) throw new Error(`${c.id}: edit does not match ${e.file}:${e.line}`);
    lines.splice(e.line - 1, e.before.length, ...e.after);
    files[e.file] = lines.join('\n');
  }
  return files;
}
