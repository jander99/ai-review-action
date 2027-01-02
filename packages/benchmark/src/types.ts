/**
 * Benchmark data model: cases (a diff with known bugs, or none), per-run
 * observations, and the scores computed from them.
 */

import type { Transcript } from '@jander99/ai-review-agentic-review';
import type { JudgeSeverity } from '@jander99/ai-review-review-contract';

export interface LineRange {
  readonly startLine: number;
  readonly endLine: number;
}

export interface Loc extends LineRange {
  readonly file: string;
}

/**
 * A finding as saved. The text is kept so a later grader can read it; results
 * written before schema v2 hold the location only.
 */
export interface Finding extends Loc {
  readonly title?: string;
  readonly claim?: string;
  readonly evidence?: string;
  readonly category?: string;
  /** Set only on findings the judge ruled on. */
  readonly severity?: string;
  /** The hit check's answer per known bug id, on kept findings that hit one by location. */
  readonly verdicts?: Readonly<Record<string, Verdict>>;
}

/** Whether a finding on a known bug's lines describes that bug. */
export const VERDICTS = ['describes', 'other', 'unsure'] as const;
export type Verdict = (typeof VERDICTS)[number];

/** What answered the hit check; answers from different checks are not comparable. */
export interface HitCheck {
  readonly provider: string;
  readonly model: string;
  readonly promptVersion: number;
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

/**
 * One whole-line replacement that fixes (part of) a bug: the `before` lines
 * starting at `line` become `after`. An empty `before` inserts ahead of `line`.
 */
export interface FileEdit {
  readonly file: string;
  readonly line: number;
  readonly before: ReadonlyArray<string>;
  readonly after: ReadonlyArray<string>;
}

/**
 * Where a case's file text came from when it is not this repo: the upstream
 * repository at a pinned commit, the license it is redistributed under and
 * the license file (at that commit) that holds its text. `notice` is the
 * upstream copyright line, when its license or NOTICE file states one.
 */
export interface CaseOrigin {
  readonly repo: string;
  readonly sha: string;
  readonly license: string;
  readonly licenseFile: string;
  readonly notice?: string;
}

export interface EvalCase {
  readonly id: string;
  readonly kind: CaseKind;
  readonly source: string;
  /** Set on cases built from another repository. */
  readonly origin?: CaseOrigin;
  /** Set when the diff is too big for one prompt. `files` then holds only the files with bugs. */
  readonly large?: true;
  readonly title: string;
  readonly diff: string;
  readonly files: Readonly<Record<string, string>>;
  readonly bugs: ReadonlyArray<KnownBug>;
  /**
   * Bug id -> edits that fix it, used to check the case's labels. A shared
   * edit may appear under several bugs.
   */
  readonly fixes?: Readonly<Record<string, ReadonlyArray<FileEdit>>>;
}

export type RunStatus = 'ok' | 'no_findings_produced' | 'failed';

/** A finding with the judge's probabilities for it. */
export interface JudgedScore {
  readonly finding: Finding;
  readonly pSupported: number;
  readonly severity: Readonly<Record<JudgeSeverity, number>>;
}

/** What one pipeline run on one case produced. */
export interface RunObservation {
  readonly caseId: string;
  readonly run: number;
  readonly status: RunStatus;
  readonly error?: string;
  readonly proposed: ReadonlyArray<Finding>;
  readonly kept: ReadonlyArray<Finding>;
  readonly uncertain: ReadonlyArray<Finding>;
  /**
   * Every finding the judge scored, dropped ones too, so new thresholds can be
   * applied without a call. Completed runs only; absent before schema v3.
   */
  readonly judged?: ReadonlyArray<JudgedScore>;
  readonly ms: number;
  readonly llmCalls: number;
  /** Agentic reviews only: repository lookups made, and model turns taken. */
  readonly lookups?: number;
  readonly turns?: number;
  /** Concrete model ids the providers reported, when they report any. */
  readonly resolvedModels?: { readonly llm: ReadonlyArray<string>; readonly decision: ReadonlyArray<string> };
  readonly tokens: {
    readonly llmIn: number;
    readonly llmOut: number;
    readonly decisionIn: number;
    /** Part of llmOut; absent when the provider does not report it. */
    readonly llmReasoning?: number;
    /** Part of llmIn; absent when the provider does not report it. */
    readonly llmCachedIn?: number;
  };
}

/** One provider call, kept verbatim so a run can be studied afterwards. */
export interface CallRecord {
  readonly type: 'llm' | 'decision';
  readonly ms: number;
  readonly request: unknown;
  readonly response?: unknown;
  readonly error?: unknown;
  /** Every turn behind an agentic proposer call, failed ones included. */
  readonly transcript?: Transcript;
}

export interface CaseScore {
  readonly caseId: string;
  readonly kind: CaseKind;
  readonly runs: number;
  readonly failed: number;
  /** Per bug id: share of all runs in which the bug was kept. */
  readonly bugKeptRate: Readonly<Record<string, number>>;
  readonly meanKeptFalse: number;
}

/** Known bugs reached at each step, as counts so groups can be summed. */
export interface RecallCounts {
  readonly bugs: number;
  readonly proposed: number;
  /** Kept, or shown as uncertain. */
  readonly surfaced: number;
  readonly kept: number;
}

/** Recall and the clean pass rate count a failed run as a miss (grader v2). */
export interface Metrics {
  readonly runs: number;
  readonly failureRate: number;
  /** Share of known bugs the proposer named. */
  readonly proposedRecall: number | null;
  /** Share of known bugs that were kept (posted as findings). */
  readonly keptRecall: number | null;
  /**
   * Like keptRecall, but a hit needs real line overlap: no slack. It costs
   * nothing, so it shows how much of keptRecall comes from nearby lines.
   */
  readonly strictRecall: number | null;
  /**
   * Like keptRecall, but a kept finding must describe the bug, as answered by
   * the hit check. Null when a bug's hits are not all checked and none
   * describes it, since the bug may then have been found.
   */
  readonly confirmedRecall: number | null;
  /** The hit check's answers over kept findings on a known bug's lines. */
  readonly hitVerdicts: Readonly<Record<Verdict | 'unchecked', number>>;
  /** Share of known bugs kept or shown as uncertain. */
  readonly surfacedRecall: number | null;
  /**
   * Known bugs kept over those plus kept findings that match none. Repeats of
   * one bug count once. Strict: an unlisted but real issue counts as false, so
   * this is a lower bound.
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
  /** Kept findings that repeat a bug another kept finding already hit. */
  readonly duplicatesPerRun: number;
  readonly recallByKind: Partial<Readonly<Record<CaseKind, RecallCounts>>>;
  /** Kept findings by the judge's severity, on a known bug or not. Never gated: cases carry no expected severity. */
  readonly severities: { readonly onBug: Readonly<Record<string, number>>; readonly other: Readonly<Record<string, number>> };
  readonly latency: { readonly p50Ms: number; readonly p95Ms: number };
  readonly meanTokens: { readonly llmIn: number; readonly llmOut: number; readonly decisionIn: number };
}

export interface ModelScore {
  readonly model: string;
  readonly metrics: Metrics;
  readonly cases: ReadonlyArray<CaseScore>;
}
