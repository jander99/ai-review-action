/**
 * Proposer: asks the LLM client for candidate findings, then applies the
 * deterministic filtering that makes them anchorable.
 *
 * The client checks the findings' schema; the anchor check is here, because a
 * finding the diff cannot show is not worth judging. The client also owns any
 * retry: an error it throws fails the review.
 */

import {
  FINDINGS_JSON_SCHEMA,
  FINDING_CATEGORIES,
  findingId,
  numberDiffLines,
  type DiffFile,
  type ProposedFinding,
} from '@jander99/ai-review-review-contract';
import type { LlmClient, LlmRequest, LlmResult, LlmUsage } from '@jander99/ai-review-llm-clients';
import { fence, type ReviewContext } from './context';
import { describeChange, isPartial, type Coverage, type ReadDiff } from './coverage';
import type { ReviewDepth, TriageResult } from './triage';

export const MAX_FINDINGS = 25;
export const LIGHT_MAX_FINDINGS = 5;
/**
 * Default output budget for the proposer, reasoning included. The agent lowers
 * it to its own limit per reply.
 */
export const PROPOSER_MAX_TOKENS = 64_000;

/** The depth's cap, lowered by `maxFindings` when the caller sets one. */
const findingLimit = (depth: ReviewDepth, maxFindings?: number) =>
  Math.min(depth === 'light' ? LIGHT_MAX_FINDINGS : MAX_FINDINGS, maxFindings ?? MAX_FINDINGS);

const depthInstruction = (depth: ReviewDepth, limit: number) =>
  `${depth === 'light' ? 'Report only blocker or major issues' : 'Report every issue you can support with evidence'}; at most ${limit} ${limit === 1 ? 'finding, the most severe one' : 'findings'}.`;

export function buildProposerPrompt(
  ctx: ReviewContext,
  opts: {
    taskPrompt: string;
    repoInstructions: ReadonlyArray<{ path: string; text: string }>;
    triage: TriageResult;
    maxFindings?: number;
  },
): string {
  const parts: string[] = [opts.taskPrompt, '', depthInstruction(opts.triage.depth, findingLimit(opts.triage.depth, opts.maxFindings)), `Triage: ${opts.triage.line}`];
  if (ctx.notes.length > 0) {
    parts.push('', 'Context notes:', ...ctx.notes.map((note) => `- ${note}`));
  }
  // Only when a diff is missing: with the whole diff the list says nothing new, and it drew more false findings on a clean benchmark case.
  if (ctx.coverage && isPartial(ctx.coverage)) {
    const { summary, list } = describeChange(ctx.coverage);
    parts.push('', summary, fence('untrusted_changed_files', list));
  }
  parts.push('', fence('untrusted_repo_instructions', opts.repoInstructions.map((f) => `## ${f.path}\n${f.text}`).join('\n\n')));
  parts.push('', fence('untrusted_diff', numberDiffLines(ctx.diff)));
  for (const file of ctx.files) {
    parts.push('', fence(`untrusted_file:${file.path}`, file.text));
  }
  const artifacts = ctx.artifacts ?? [];
  if (artifacts.length > 0) {
    parts.push(
      '',
      'The untrusted_context files below were supplied for this change (for example changelogs, rendered output or old and new values). You may quote them as evidence; each finding still anchors to lines in the diff.',
    );
    for (const artifact of artifacts) {
      parts.push('', fence(`untrusted_context:${artifact.path}`, artifact.text));
    }
  }
  return parts.join('\n');
}

/** What the proposer is told: its standing rules, and the message for one change. */
export interface ProposerPrompts {
  readonly system: (ctx: ReviewContext) => string;
  readonly task: typeof buildProposerPrompt;
}

/** The change behind a prompt, for a proposer that can read the parts the prompt leaves out. */
export interface ReviewedChange {
  /** Every file under review, with its whole diff. */
  readonly files: ReadonlyArray<DiffFile>;
  /** The diff in the prompt. */
  readonly shownDiff: string;
  readonly coverage: Coverage;
}

export interface ProposerRequest extends LlmRequest {
  readonly change: ReviewedChange;
}

/** Any LLM client, or one that also reads on and says what it read. */
export interface ProposerClient extends Pick<LlmClient, 'provider' | 'capabilities'> {
  complete<T = unknown>(req: ProposerRequest): Promise<LlmResult<T> & { readonly read?: ReadonlyArray<ReadDiff> }>;
}

export type ProposeOutcome =
  | { status: 'ok'; findings: ProposedFinding[]; usage: LlmUsage; read: ReadonlyArray<ReadDiff> }
  | { status: 'invalid'; reason: string; usage: LlmUsage };

function asFindings(value: unknown): ProposedFinding[] | undefined {
  const raw = (value as { findings?: unknown })?.findings;
  return Array.isArray(raw) ? (raw as ProposedFinding[]) : undefined;
}

export async function proposeFindings(
  llm: ProposerClient,
  { system, prompt }: { readonly system: string; readonly prompt: string },
  change: ReviewedChange,
  depth: ReviewDepth,
  log: (m: string) => void,
  maxTokens: number = PROPOSER_MAX_TOKENS,
  maxFindings?: number,
): Promise<ProposeOutcome> {
  const { value, usage, read = [] } = await llm.complete({ system, prompt, jsonSchema: FINDINGS_JSON_SCHEMA, maxTokens, change });

  const candidates = asFindings(value);
  if (!candidates) return { status: 'invalid', reason: 'missing findings array', usage };

  const byPath = new Map(change.files.filter((f) => f.status !== 'deleted').map((f) => [f.path, f]));
  const kept: ProposedFinding[] = [];
  for (const finding of candidates) {
    if (!byPath.has(finding.file)) {
      log(`dropped finding: ${finding.file} is not a changed file`);
      continue;
    }
    if (finding.startLine < 1 || finding.endLine < finding.startLine) {
      log(`dropped finding: bad line range ${finding.startLine}-${finding.endLine} in ${finding.file}`);
      continue;
    }
    kept.push({
      ...finding,
      id: findingId(finding.file, finding.title),
      category: FINDING_CATEGORIES.includes(finding.category) ? finding.category : 'other',
      relatedFiles: finding.relatedFiles.filter((p) => byPath.has(p)),
    });
  }

  if (candidates.length > 0 && kept.length === 0) {
    return { status: 'invalid', reason: 'all proposed findings had invalid file paths or line ranges', usage };
  }

  const seen = new Set<string>();
  const unique = kept.filter((f) => {
    if (seen.has(f.id)) {
      return false;
    }
    seen.add(f.id);
    return true;
  });

  const limit = findingLimit(depth, maxFindings);
  if (unique.length > limit) {
    log(`truncated ${unique.length} findings to ${limit}`);
  }

  // Truncate in the model's order (the prompt asks for most severe first), then sort for stable output.
  const limited = unique.slice(0, limit);
  limited.sort((a, b) => a.file.localeCompare(b.file) || a.startLine - b.startLine || a.title.localeCompare(b.title));

  return { status: 'ok', findings: limited, usage, read };
}
