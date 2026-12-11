/**
 * Eval data model: cases (a diff with known bugs, or none), per-run
 * observations, and the scores computed from them.
 */

export interface LineRange {
  readonly startLine: number;
  readonly endLine: number;
}

export interface Loc extends LineRange {
  readonly file: string;
}

export interface KnownBug {
  readonly id: string;
  readonly file: string;
  readonly description: string;
  readonly ranges: ReadonlyArray<LineRange>;
}

/**
 * - `mined`: a real fix commit reversed, so the bug is "the change".
 * - `seeded`: a clean commit with one deliberate mutation.
 * - `clean`: a commit with no known bug; any kept finding is a false positive.
 */
export type CaseKind = 'mined' | 'seeded' | 'clean';

export interface EvalCase {
  readonly id: string;
  readonly kind: CaseKind;
  readonly source: string;
  readonly title: string;
  readonly diff: string;
  readonly files: Readonly<Record<string, string>>;
  readonly bugs: ReadonlyArray<KnownBug>;
}

export type RunStatus = 'ok' | 'no_findings_produced' | 'failed';

/** What one pipeline run on one case produced. */
export interface RunObservation {
  readonly caseId: string;
  readonly run: number;
  readonly status: RunStatus;
  readonly error?: string;
  readonly proposed: ReadonlyArray<Loc>;
  readonly kept: ReadonlyArray<Loc>;
  readonly uncertain: ReadonlyArray<Loc>;
  readonly ms: number;
  readonly llmCalls: number;
  readonly tokens: { readonly llmIn: number; readonly llmOut: number; readonly decisionIn: number };
}

/** One provider call, kept verbatim so a run can be studied afterwards. */
export interface CallRecord {
  readonly type: 'llm' | 'decision';
  readonly ms: number;
  readonly request: unknown;
  readonly response?: unknown;
  readonly error?: unknown;
}

export interface CaseScore {
  readonly caseId: string;
  readonly kind: CaseKind;
  readonly runs: number;
  readonly failed: number;
  /** Per bug id: share of completed runs in which the bug was kept. */
  readonly bugKeptRate: Readonly<Record<string, number>>;
  readonly meanKeptFalse: number;
}

export interface Metrics {
  readonly runs: number;
  readonly failureRate: number;
  /** Share of known bugs the proposer named. */
  readonly proposedRecall: number | null;
  /** Share of known bugs that were kept (posted as findings). */
  readonly keptRecall: number | null;
  /** Share of known bugs kept or shown as uncertain. */
  readonly surfacedRecall: number | null;
  /**
   * Kept findings that match a known bug over all kept findings. Strict: an
   * unlisted but real issue counts as false, so this is a lower bound.
   */
  readonly precision: number | null;
  readonly f1: number | null;
  /** Of proposed findings that hit a bug, the share the judge kept. */
  readonly judgeRetention: number | null;
  /** Of proposed findings that hit no bug, the share the judge did not keep. */
  readonly judgeRejection: number | null;
  /** Share of clean-case runs with no kept findings. */
  readonly cleanPassRate: number | null;
  readonly falsePositivesPerRun: number;
  readonly latency: { readonly p50Ms: number; readonly p95Ms: number };
  readonly meanTokens: { readonly llmIn: number; readonly llmOut: number; readonly decisionIn: number };
}

export interface ModelScore {
  readonly model: string;
  readonly metrics: Metrics;
  readonly cases: ReadonlyArray<CaseScore>;
}
