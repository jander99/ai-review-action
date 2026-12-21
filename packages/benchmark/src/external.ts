/**
 * External cases: generated on demand into a gitignored directory by
 * `scripts/import-<source>.cjs`, then loaded with `--external <dir>`.
 * The directory carries a `MANIFEST` file, one `<dataset> <sha256>` line per
 * dataset, so a run records which pinned manifest produced the cases.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadCases } from './cases';
import type { ConfirmationMetrics, GraderId } from './confirm';
import type { ExternalReport } from './report';
import { scoreModel } from './score';
import type { EvalCase, ModelScore, RunObservation } from './types';

export function loadExternalCases(dir: string, idFilter?: string): EvalCase[] {
  if (!existsSync(dir)) throw new Error(`--external ${dir}: directory not found; generate it with scripts/import-reviewbench.cjs`);
  const cases = loadCases(dir, (c) => !idFilter || c.id.includes(idFilter));
  const wrong = cases.find((c) => c.kind !== 'external');
  if (wrong) throw new Error(`--external ${dir}: ${wrong.id} is a ${wrong.kind} case; only external cases belong there`);
  return cases;
}

/** Dataset id -> manifest hash, from `<dir>/MANIFEST`. */
export function readExternalManifest(dir: string): Record<string, string> {
  const file = join(dir, 'MANIFEST');
  if (!existsSync(file)) throw new Error(`${file} is missing; regenerate the external cases`);
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const m = /^([a-z0-9][a-z0-9-]*) (sha256:[0-9a-f]{64})$/.exec(line.trim());
    if (!m) throw new Error(`${file}: bad line '${line}'`);
    out[m[1]] = m[2];
  }
  return out;
}

/** One report section per dataset, scored from the observations on its cases only. */
export function externalReports(
  cases: ReadonlyArray<EvalCase>,
  manifests: Readonly<Record<string, string>>,
  results: ReadonlyArray<{
    readonly model: string;
    readonly externalObservations?: ReadonlyArray<RunObservation>;
    /** Hit confirmation on external cases, by dataset. */
    readonly externalConfirmation?: Readonly<Record<string, { readonly grader: GraderId; readonly metrics: ConfirmationMetrics }>>;
  }>,
): ExternalReport[] {
  const datasets = [...new Set(cases.map((c) => c.dataset ?? 'unknown'))].sort();
  return datasets.map((dataset) => {
    const mine = cases.filter((c) => (c.dataset ?? 'unknown') === dataset);
    const ids = new Set(mine.map((c) => c.id));
    const scores: ModelScore[] = results.map((r) => scoreModel(r.model, mine, (r.externalObservations ?? []).filter((o) => ids.has(o.caseId))));
    const manifestHash = manifests[dataset];
    if (!manifestHash) throw new Error(`MANIFEST has no line for dataset ${dataset}`);
    const confirmation = results.flatMap((r) => {
      const c = r.externalConfirmation?.[dataset];
      return c ? [{ model: r.model, grader: c.grader, metrics: c.metrics }] : [];
    });
    return { dataset, manifestHash, cases: mine, scores, ...(confirmation.length ? { confirmation } : {}) };
  });
}
