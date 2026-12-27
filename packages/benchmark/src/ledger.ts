/**
 * The trial ledger: one JSON line per trial (model, case, run), holding raw
 * counts only. Ratios are derived by whoever reads it, by summing first.
 */

import { createHash } from 'node:crypto';
import { matchesBug } from './score';
import { ONE_SHOT, canonicalJson } from './stamp';
import { assertFresh, type SavedResults } from './regrade';
import type { EvalCase, Loc, RunObservation } from './types';

export const LEDGER_VERSION = 1;

/** What a case asks and how it is scored; a title or description edit leaves it alone. */
export const caseHash = (c: EvalCase): string =>
  `sha256:${createHash('sha256').update(canonicalJson({ kind: c.kind, diff: c.diff, files: c.files, bugs: c.bugs.map((b) => ({ file: b.file, ranges: b.ranges })) })).digest('hex')}`;

/** A trial's identity within the ledger. */
export const ledgerKey = (row: LedgerRow): string => JSON.stringify([row.runId, row.model, row.caseId, row.run]);

export interface LedgerRow {
  readonly v: number;
  readonly runId: string;
  readonly generatedAt: string;
  readonly gitCommit: string | null;
  readonly gitDirty: boolean | null;
  readonly suite: string;
  readonly grader: number;
  readonly tier: string | null;
  readonly promptHash: string | null;
  readonly configHash: string;
  readonly model: string;
  readonly llmProvider: string;
  readonly llmModel: string;
  readonly llmResolved: ReadonlyArray<string>;
  readonly effort: string | null;
  readonly maxOutputTokens: number | null;
  readonly decisionProvider: string;
  readonly decisionModel: string;
  /** Absent in rows written before it. */
  readonly decisionResolved?: ReadonlyArray<string>;
  /** How the review was produced; absent in rows written before these fields. */
  readonly mode?: string;
  readonly tools?: ReadonlyArray<string>;
  readonly skills?: ReadonlyArray<string>;
  readonly label?: string | null;
  readonly thresholds: { readonly keep: number; readonly drop: number; readonly severity: number };
  readonly caseId: string;
  /** Absent in rows written before it, which fall back to the suite hash. */
  readonly caseHash?: string;
  readonly kind: string;
  readonly run: number;
  readonly status: string;
  readonly ms: number;
  readonly llmCalls: number;
  /** Agentic reviews only; null otherwise and absent in older rows. */
  readonly lookups?: number | null;
  readonly turns?: number | null;
  readonly llmIn: number;
  readonly llmOut: number;
  readonly llmReasoning: number | null;
  readonly llmCachedIn: number | null;
  readonly decisionIn: number;
  /** Known bugs in the case, and how many this trial proposed, kept and surfaced. */
  readonly bugs: number;
  readonly proposedHits: number;
  readonly keptHits: number;
  readonly surfacedHits: number;
  /** Findings proposed and kept, and kept findings that match no known bug. */
  readonly proposed: number;
  readonly kept: number;
  readonly keptFalse: number;
}

function counts(c: EvalCase, o: RunObservation) {
  const ok = o.status === 'ok';
  const proposed = ok ? o.proposed : [];
  const kept = ok ? o.kept : [];
  const hits = (findings: ReadonlyArray<Loc>) => c.bugs.filter((bug) => findings.some((f) => matchesBug(f, bug))).length;
  return {
    bugs: c.bugs.length,
    proposedHits: hits(proposed),
    keptHits: hits(kept),
    surfacedHits: hits(ok ? [...kept, ...o.uncertain] : []),
    proposed: proposed.length,
    kept: kept.length,
    keptFalse: kept.filter((f) => !c.bugs.some((bug) => matchesBug(f, bug))).length,
  };
}

/**
 * Rows for every suite trial in a single-stage result. Refuses a result from
 * another suite, whose known bugs this checkout might score differently.
 * External cases are not included: they are reported apart and never gated.
 */
export function ledgerRows(saved: SavedResults, cases: ReadonlyArray<EvalCase>, suiteHash: string, graderVersion: number): LedgerRow[] {
  const { config, suite, generatedAt } = saved;
  if (!config || !suite || !generatedAt) throw new Error('not a stamped benchmark result (config, suite or generatedAt missing)');
  assertFresh(saved);
  if (saved.pooledFrom) throw new Error('this result pools several runs; append each of those runs instead');
  if (config.stages !== 1) throw new Error('the ledger takes single-stage results only');
  if (suite.hash !== suiteHash) throw new Error(`result was run on suite ${suite.hash}, this checkout has ${suiteHash}; append it from a matching checkout`);
  if (saved.graderVersion !== graderVersion) throw new Error(`result was graded by grader v${saved.graderVersion}, this checkout has v${graderVersion}`);
  const byId = new Map(cases.map((c) => [c.id, c]));
  return saved.results.flatMap((r) => {
    const stamp = config.models.find((m) => m.name === r.model);
    if (!stamp || !r.observations) throw new Error(`no config stamp or observations for model ${r.model}`);
    return r.observations.map((o): LedgerRow => {
      const c = byId.get(o.caseId);
      if (!c) throw new Error(`unknown case ${o.caseId}`);
      return {
        v: LEDGER_VERSION,
        runId: `${saved.gitCommit ?? 'unknown'}@${generatedAt}`,
        generatedAt,
        gitCommit: saved.gitCommit ?? null,
        gitDirty: saved.gitDirty ?? null,
        suite: suite.hash,
        grader: graderVersion,
        tier: saved.selection?.tier ?? null,
        promptHash: config.promptHash ?? null,
        configHash: config.hash,
        model: r.model,
        llmProvider: stamp.llm.provider,
        llmModel: stamp.llm.model,
        llmResolved: stamp.llm.resolved,
        effort: stamp.reasoningEffort ?? null,
        maxOutputTokens: stamp.maxOutputTokens,
        decisionProvider: stamp.decision.provider,
        decisionModel: stamp.decision.model,
        decisionResolved: stamp.decision.resolved,
        thresholds: stamp.thresholds,
        ...(config.variant ?? ONE_SHOT),
        caseId: o.caseId,
        caseHash: caseHash(c),
        kind: c.kind,
        run: o.run,
        status: o.status,
        ms: o.ms,
        llmCalls: o.llmCalls,
        lookups: o.lookups ?? null,
        turns: o.turns ?? null,
        llmIn: o.tokens.llmIn,
        llmOut: o.tokens.llmOut,
        llmReasoning: o.tokens.llmReasoning ?? null,
        llmCachedIn: o.tokens.llmCachedIn ?? null,
        decisionIn: o.tokens.decisionIn,
        ...counts(c, o),
      };
    });
  });
}
