/**
 * Judge stability: judge each fixed finding repeatedly with the model's
 * decision API and thresholds, and record every verdict. A call that throws
 * is recorded as a failure, not dropped.
 */

import type { DecisionClient } from '@jander99/ai-review-decisions';
import { applyPolicy, type PolicyThresholds } from '@jander99/ai-review-review-contract';
import { judgeFinding, runPool } from '@jander99/ai-review-review-pipeline';
import type { StabilityFixture } from './fixtures';
import { summarizeStability, type Expected, type StabilityFailure, type StabilityReport, type StabilityRun } from './summarize';

export interface StabilityRunOptions {
  /** Judgements per finding. */
  readonly runs: number;
  /** Findings judged at once; each finding's repeats run in sequence. */
  readonly pool: number;
  readonly thresholds: PolicyThresholds;
  readonly log?: (m: string) => void;
}

export interface StabilityOutcome {
  readonly runs: ReadonlyArray<StabilityRun>;
  readonly failures: ReadonlyArray<StabilityFailure>;
  /** `<fixture>/<findingId>` to its expected tag, for every finding judged. */
  readonly expected: Readonly<Record<string, Expected>>;
}

/** Judge calls a run will make; print this before starting. */
export const judgeCalls = (fixtures: ReadonlyArray<StabilityFixture>, runs: number): number =>
  fixtures.reduce((n, f) => n + f.findings.length, 0) * runs;

export async function runStability(
  decisions: DecisionClient,
  fixtures: ReadonlyArray<StabilityFixture>,
  opts: StabilityRunOptions,
): Promise<StabilityOutcome> {
  const jobs = fixtures.flatMap((fixture) => fixture.findings.map((finding) => ({ fixture, finding })));
  const expected: Record<string, Expected> = {};
  for (const { fixture, finding } of jobs) expected[`${fixture.sha}/${finding.id}`] = finding.expected;

  const settled = await runPool(jobs, opts.pool, async ({ fixture, finding }) => {
    const runs: StabilityRun[] = [];
    const failures: StabilityFailure[] = [];
    const { expected: _expected, ...proposed } = finding;
    for (let i = 0; i < opts.runs; i++) {
      try {
        const { judgement } = await judgeFinding(decisions, {
          finding: proposed,
          hunks: fixture.diff,
          context: fixture.files[finding.file] ?? '',
          priorFindings: [],
        });
        runs.push({ fixture: fixture.sha, findingId: finding.id, pSupported: judgement.pSupported, verdict: applyPolicy(judgement, opts.thresholds).verdict });
      } catch (err) {
        failures.push({ fixture: fixture.sha, findingId: finding.id, message: err instanceof Error ? err.message : String(err) });
      }
    }
    opts.log?.(`stability ${fixture.sha}/${finding.id}: ${runs.length} judged, ${failures.length} failed`);
    return { runs, failures };
  });

  // The worker catches every judge error, so a rejected job is a bug here.
  const done = settled.map((s) => {
    if (!s.ok) throw s.error;
    return s.value;
  });
  return { runs: done.flatMap((d) => d.runs), failures: done.flatMap((d) => d.failures), expected };
}

/** What results.json keeps per model: the raw verdicts and failures, and the summary. */
export interface StabilityResult {
  readonly runsPerFinding: number;
  readonly report: StabilityReport;
  readonly runs: ReadonlyArray<StabilityRun>;
  readonly failures: ReadonlyArray<StabilityFailure>;
}

export async function measureStability(
  decisions: DecisionClient,
  fixtures: ReadonlyArray<StabilityFixture>,
  opts: StabilityRunOptions,
): Promise<StabilityResult> {
  const { runs, failures, expected } = await runStability(decisions, fixtures, opts);
  return { runsPerFinding: opts.runs, report: summarizeStability({ runs, failures, expected, runsPerFinding: opts.runs }), runs, failures };
}
