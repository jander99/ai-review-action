/**
 * The machine-readable verdict: what a workflow gates on.
 *
 * Built by deterministic code from judged findings; the validator is what a
 * consumer (and the tests) can hold the JSON to.
 */

import { FINDING_CATEGORIES, JUDGE_SEVERITIES, type FindingCategory, type JudgeSeverity, type PolicyThresholds } from './policy';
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
  readonly llmProvider: string;
  readonly llmModel: string;
  readonly decisionProvider: string;
  readonly decisionModel: string;
  /** Prompt sources as configured: a workspace-relative `file:` path, or a `text:` hash. */
  readonly prompts: ReadonlyArray<string>;
  readonly promptHash: string;
  /** sha256 of each context artifact, sorted by path. */
  readonly contextHashes: ReadonlyArray<{ readonly path: string; readonly sha256: string }>;
  readonly prTitleHash: string;
  readonly prBodyHash: string;
  /** Moving ref (e.g. `v2`); it is not a commit. */
  readonly actionVersion: string;
  /** Commit of the action when known; empty otherwise. */
  readonly actionCommit: string;
  /** sha256 of the running bundle: identifies the exact code when the ref moves. */
  readonly bundleHash: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly thresholds: PolicyThresholds;
  readonly blockCategories: ReadonlyArray<FindingCategory>;
  readonly reasoningEffort: string;
  /** `one-shot` or `agentic`; absent in verdicts written before agentic review. */
  readonly reviewMode?: string;
  readonly maxOutputTokens: number | null;
  readonly contextPerFileChars: number | null;
  readonly contextMaxChars: number | null;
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
 * First line of the provenance footer. Review cleanup only touches bodies
 * carrying an `ai-review` marker, never every comment from the bot.
 */
export const PROVENANCE_MARKER = '<!-- ai-review-provenance -->';

const shortHash = (hash: string): string => (hash ? hash.slice(0, 12) : 'unknown');

/**
 * The audit footer appended to the posted review. It carries no secrets and
 * no base URLs, only models, hashes, refs and thresholds. The posting code
 * appends it after truncation so it always survives.
 */
export function renderProvenanceFooter(p: VerdictProvenance): string {
  const context = p.contextHashes.length === 0
    ? 'none'
    : p.contextHashes.map((c) => `${c.path} (${shortHash(c.sha256)})`).join(', ');
  return [
    PROVENANCE_MARKER,
    '<sub>',
    `AI Review · proposer ${p.llmProvider}/${p.llmModel} · judge ${p.decisionProvider}/${p.decisionModel}`,
    `prompts ${p.prompts.join(', ') || 'none'} · promptHash ${shortHash(p.promptHash)}`,
    `context ${context}`,
    `PR title ${shortHash(p.prTitleHash)} · PR body ${shortHash(p.prBodyHash)}`,
    `action ${p.actionVersion || 'unknown'}${p.actionCommit ? `@${shortHash(p.actionCommit)}` : ''} · bundle ${shortHash(p.bundleHash)}`,
    `base ${shortHash(p.baseSha)} → head ${shortHash(p.headSha)}`,
    `thresholds keep=${p.thresholds.keep} drop=${p.thresholds.drop} severity=${p.thresholds.severity} · block ${p.blockCategories.join(', ') || 'none'} · mode ${p.reviewMode ?? 'one-shot'} · reasoning ${p.reasoningEffort || 'default'} · max output ${p.maxOutputTokens ?? 'default'} · context ${p.contextPerFileChars ?? 'default'}/${p.contextMaxChars ?? 'default'} chars per file/total`,
    '</sub>',
  ].join('\n');
}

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
  for (const key of [
    'llmProvider', 'llmModel', 'decisionProvider', 'decisionModel', 'promptHash',
    'prTitleHash', 'prBodyHash', 'actionVersion', 'actionCommit', 'bundleHash',
    'baseSha', 'headSha', 'reasoningEffort',
  ]) string(provenance[key], `provenance.${key}`);
  if (provenance.reviewMode !== undefined) string(provenance.reviewMode, 'provenance.reviewMode');
  if (!Array.isArray(provenance.prompts)) errors.push('provenance.prompts must be an array');
  else for (const [i, entry] of provenance.prompts.entries()) string(entry, `provenance.prompts[${i}]`);
  if (!Array.isArray(provenance.contextHashes)) errors.push('provenance.contextHashes must be an array');
  else for (const [i, entry] of provenance.contextHashes.entries()) {
    const at = `provenance.contextHashes[${i}]`;
    const c = object(entry, at);
    string(c.path, `${at}.path`);
    string(c.sha256, `${at}.sha256`);
  }
  const thresholds = object(provenance.thresholds, 'provenance.thresholds');
  for (const key of ['keep', 'drop', 'severity']) {
    const value = thresholds[key];
    if (typeof value !== 'number' || value < 0 || value > 1) errors.push(`provenance.thresholds.${key} must be a number between 0 and 1`);
  }
  if (!Array.isArray(provenance.blockCategories)) errors.push('provenance.blockCategories must be an array');
  else for (const [i, entry] of provenance.blockCategories.entries()) oneOf(entry, FINDING_CATEGORIES, `provenance.blockCategories[${i}]`);
  for (const key of ['maxOutputTokens', 'contextPerFileChars', 'contextMaxChars']) {
    const value = provenance[key];
    if (value !== null && (typeof value !== 'number' || !Number.isInteger(value) || value < 1)) {
      errors.push(`provenance.${key} must be null or a positive integer`);
    }
  }
  return errors;
}
