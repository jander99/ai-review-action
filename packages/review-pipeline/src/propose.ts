/**
 * Proposer: one schema-validated LLM call that turns the review context into
 * candidate findings, plus the deterministic filtering that makes them
 * anchorable.
 *
 * Validation is enforced twice — the schema at the provider, and the anchor
 * check here — because a finding the diff cannot show is not worth judging.
 */

import {
  FINDINGS_JSON_SCHEMA,
  FINDING_CATEGORIES,
  ONE_SHOT_SYSTEM_PROMPT,
  findingId,
  numberDiffLines,
  type DiffFile,
  type ProposedFinding,
} from '@jander99/ai-review-review-contract';
import { type LlmClient, type LlmError, type LlmUsage } from '@jander99/ai-review-llm-clients';
import { fence, type ReviewContext } from './context';
import type { ReviewDepth, TriageResult } from './triage';

export const MAX_FINDINGS = 25;
export const LIGHT_MAX_FINDINGS = 5;
/**
 * Default output budget for the proposer. Reasoning models spend it on hidden
 * reasoning before any answer: subq-savant-1.4 used 12-18k tokens per review
 * on small reviews in the benchmark and more than 32k on large ones.
 */
export const PROPOSER_MAX_TOKENS = 64_000;
export const PROPOSER_SEED = 42;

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

/** What one review mode tells the proposer: its standing rules, and the message for one change. */
export interface ProposerPrompts {
  readonly system: string;
  readonly task: typeof buildProposerPrompt;
}

export const ONE_SHOT_PROMPTS: ProposerPrompts = { system: ONE_SHOT_SYSTEM_PROMPT, task: buildProposerPrompt };

export type ProposeOutcome =
  | { status: 'ok'; findings: ProposedFinding[]; usage: LlmUsage }
  | { status: 'invalid'; reason: string; usage: LlmUsage };

function asFindings(value: unknown): ProposedFinding[] | undefined {
  const raw = (value as { findings?: unknown })?.findings;
  return Array.isArray(raw) ? (raw as ProposedFinding[]) : undefined;
}

function isLlmError(err: unknown): err is LlmError {
  // Structural check: the error may cross a bundle boundary, where
  // instanceof against a second copy of the class would be false.
  return err instanceof Error && err.name === 'LlmError' && typeof (err as LlmError).kind === 'string';
}

export async function proposeFindings(
  llm: LlmClient,
  prompt: string,
  diffFiles: ReadonlyArray<DiffFile>,
  depth: ReviewDepth,
  log: (m: string) => void,
  maxTokens: number = PROPOSER_MAX_TOKENS,
  maxFindings?: number,
  system: string = ONE_SHOT_SYSTEM_PROMPT,
): Promise<ProposeOutcome> {
  const usage = { inputTokens: 0, outputTokens: 0 } as { inputTokens: number; outputTokens: number };
  const request = (p: string) => ({
    system,
    prompt: p,
    jsonSchema: FINDINGS_JSON_SCHEMA,
    maxTokens,
    ...(llm.capabilities.supportsSeed ? { seed: PROPOSER_SEED } : {}),
  });

  const count = (u?: LlmUsage) => {
    usage.inputTokens += u?.inputTokens ?? 0;
    usage.outputTokens += u?.outputTokens ?? 0;
  };
  const callOnce = async (p: string) => {
    try {
      const res = await llm.complete(request(p));
      count(res.usage);
      return res.value;
    } catch (err) {
      if (isLlmError(err)) count(err.usage);
      throw err;
    }
  };

  let value: unknown;
  try {
    value = await callOnce(prompt);
  } catch (err) {
    // Hitting the output cap is deterministic for the same request and cap:
    // replaying it would only spend the budget (and the time) again.
    if (isLlmError(err) && err.kind === 'output_budget') {
      return { status: 'invalid', reason: err.message, usage };
    }
    if (!isLlmError(err) || err.kind !== 'invalid_output') {
      throw err;
    }
    try {
      value = await callOnce(
        `${prompt}\n\nYour previous reply failed schema validation: ${err.details ?? err.message}. Reply again with JSON matching the schema.`,
      );
    } catch (retryErr) {
      if (isLlmError(retryErr) && (retryErr.kind === 'invalid_output' || retryErr.kind === 'output_budget')) {
        return { status: 'invalid', reason: retryErr.message, usage };
      }
      throw retryErr;
    }
  }

  const candidates = asFindings(value);
  if (!candidates) return { status: 'invalid', reason: 'missing findings array', usage };

  const byPath = new Map(diffFiles.filter((f) => f.status !== 'deleted').map((f) => [f.path, f]));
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

  return { status: 'ok', findings: limited, usage };
}
