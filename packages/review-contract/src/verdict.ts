/**
 * The machine-readable verdict: what a workflow gates on.
 *
 * Built by deterministic code from judged findings; the validator is what a
 * consumer (and the tests) can hold the JSON to.
 */

import { FINDING_CATEGORIES, JUDGE_SEVERITIES, type FindingCategory, type JudgeSeverity } from './policy';
import type { PostableFinding } from './findings';

export const VERDICT_SCHEMA_VERSION = 1;
export const VERDICTS = ['pass', 'warn', 'block'] as const;
export type Verdict = typeof VERDICTS[number];
export const VERDICT_FINDING_STATUSES = ['kept', 'repeated', 'uncertain'] as const;
export type VerdictFindingStatus = typeof VERDICT_FINDING_STATUSES[number];

export interface VerdictFinding {
  readonly file: string;
  readonly line: number;
  readonly severity: JudgeSeverity;
  readonly category: FindingCategory;
  readonly blocking: boolean;
  readonly status: VerdictFindingStatus;
  readonly summary: string;
  readonly evidence: string;
}

export interface VerdictProvenance {
  readonly llmModel: string;
  readonly decisionModel: string;
  readonly promptHash: string;
  readonly actionVersion: string;
}

export interface ReviewVerdict {
  readonly schemaVersion: typeof VERDICT_SCHEMA_VERSION;
  readonly verdict: Verdict;
  readonly findings: ReadonlyArray<VerdictFinding>;
  readonly counts: { kept: number; uncertain: number; dropped: number; blocking: number };
  readonly provenance: VerdictProvenance;
}

export interface VerdictInput {
  readonly kept: ReadonlyArray<PostableFinding>;
  readonly uncertain: ReadonlyArray<PostableFinding>;
  readonly repeated: ReadonlyArray<PostableFinding>;
  readonly dropped: number;
  /** Part of the change went unreviewed, so the result can never be a pass. */
  readonly incomplete: boolean;
  readonly provenance: VerdictProvenance;
}

export function buildVerdict(input: VerdictInput): ReviewVerdict {
  const entries = (list: ReadonlyArray<PostableFinding>, status: VerdictFindingStatus): VerdictFinding[] =>
    list.map((p) => ({
      file: p.finding.file,
      line: p.finding.startLine,
      severity: p.judgeSeverity,
      category: p.finding.category,
      blocking: p.blocking,
      status,
      summary: p.finding.title,
      evidence: p.finding.evidence,
    }));
  const findings = [
    ...entries(input.kept, 'kept'),
    ...entries(input.repeated, 'repeated'),
    ...entries(input.uncertain, 'uncertain'),
  ];
  const blocking = findings.filter((f) => f.blocking).length;
  return {
    schemaVersion: VERDICT_SCHEMA_VERSION,
    verdict: blocking > 0 ? 'block' : findings.length > 0 || input.incomplete ? 'warn' : 'pass',
    findings,
    counts: { kept: input.kept.length, uncertain: input.uncertain.length, dropped: input.dropped, blocking },
    provenance: input.provenance,
  };
}

export type VerdictConclusion = 'success' | 'neutral' | 'failure';

/**
 * The check run conclusion for a completed review. A review that produced
 * nothing is already `warn` (it is incomplete), so it is never `success`;
 * a review that failed has no verdict at all.
 */
export function verdictConclusion(verdict: Verdict | null): VerdictConclusion {
  if (verdict === 'pass') return 'success';
  if (verdict === 'warn') return 'neutral';
  return 'failure';
}

/** Every way `value` departs from the verdict shape; empty when it conforms. */
export function validateVerdict(value: unknown): string[] {
  const errors: string[] = [];
  const object = (v: unknown, at: string): Record<string, unknown> => {
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
    errors.push(`${at} must be an object`);
    return {};
  };
  const oneOf = (v: unknown, allowed: ReadonlyArray<unknown>, at: string) => {
    if (!allowed.includes(v)) errors.push(`${at} must be one of: ${allowed.join(', ')}`);
  };
  const string = (v: unknown, at: string) => {
    if (typeof v !== 'string') errors.push(`${at} must be a string`);
  };
  const count = (v: unknown, at: string) => {
    if (!Number.isInteger(v) || (v as number) < 0) errors.push(`${at} must be a non-negative integer`);
  };

  const root = object(value, 'verdict document');
  oneOf(root.schemaVersion, [VERDICT_SCHEMA_VERSION], 'schemaVersion');
  oneOf(root.verdict, VERDICTS, 'verdict');
  if (!Array.isArray(root.findings)) errors.push('findings must be an array');
  for (const [i, entry] of (Array.isArray(root.findings) ? root.findings : []).entries()) {
    const at = `findings[${i}]`;
    const f = object(entry, at);
    for (const key of ['file', 'summary', 'evidence']) string(f[key], `${at}.${key}`);
    count(f.line, `${at}.line`);
    oneOf(f.severity, JUDGE_SEVERITIES, `${at}.severity`);
    oneOf(f.category, FINDING_CATEGORIES, `${at}.category`);
    oneOf(f.status, VERDICT_FINDING_STATUSES, `${at}.status`);
    oneOf(f.blocking, [true, false], `${at}.blocking`);
  }
  const counts = object(root.counts, 'counts');
  for (const key of ['kept', 'uncertain', 'dropped', 'blocking']) count(counts[key], `counts.${key}`);
  const provenance = object(root.provenance, 'provenance');
  for (const key of ['llmModel', 'decisionModel', 'promptHash', 'actionVersion']) string(provenance[key], `provenance.${key}`);
  return errors;
}
