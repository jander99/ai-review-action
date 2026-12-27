/**
 * On-disk record of one benchmark invocation. Everything is written as it happens,
 * so an interrupted or failed run still leaves what it learned.
 */

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CallRecord, RunObservation } from './types';

const slug = (s: string) => s.replace(/[^A-Za-z0-9.-]+/g, '_');

/** Where one model's calls are saved, relative to the log directory. */
export const runLogDir = (model: string): string => join('runs', slug(model));

/** Where one run's calls are saved, relative to the log directory; `run` counts from 0. */
export const runLogFile = (model: string, caseId: string, run: number): string => join(runLogDir(model), `${caseId}__${run + 1}.json`);

export interface RunLog {
  readonly dir: string;
  line(message: string): void;
  run(model: string, observation: RunObservation, calls: ReadonlyArray<CallRecord>): void;
  file(name: string, text: string): void;
}

export function createRunLog(dir: string, meta: unknown): RunLog {
  mkdirSync(dir, { recursive: true });
  const file = (name: string, text: string) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  };
  file('meta.json', JSON.stringify(meta, null, 2) + '\n');
  return {
    dir,
    file,
    line(message) {
      appendFileSync(join(dir, 'progress.log'), `${new Date().toISOString()} ${message}\n`);
    },
    run(model, observation, calls) {
      file(runLogFile(model, observation.caseId, observation.run), JSON.stringify({ observation, calls }, null, 2) + '\n');
    },
  };
}
