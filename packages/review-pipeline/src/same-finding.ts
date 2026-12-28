/**
 * When several reviews run on one change, two of them can report the same
 * defect. The judge is asked about findings close to each other in one file,
 * and only the stronger of a matching pair is posted.
 */

import type { DecideRequest, DecisionClient } from '@jander99/ai-review-decisions';
import { JUDGE_SEVERITIES, type PostableFinding } from '@jander99/ai-review-review-contract';
import { UNTRUSTED_NOTE } from './judge';

/** Findings further apart than this many lines are never compared. */
export const SAME_FINDING_MAX_GAP = 10;
/** How sure the judge must be that two findings are one. */
export const SAME_FINDING_THRESHOLD = 0.7;

export interface ReviewedFinding {
  /** The review that proposed it, such as `code`. */
  readonly review: string;
  readonly kept: boolean;
  readonly posted: PostableFinding;
}

const near = ({ posted: { finding: a } }: ReviewedFinding, { posted: { finding: b } }: ReviewedFinding): boolean =>
  a.file === b.file && a.startLine - b.endLine <= SAME_FINDING_MAX_GAP && b.startLine - a.endLine <= SAME_FINDING_MAX_GAP;

const described = ({ posted: { finding: f } }: ReviewedFinding) => ({ startLine: f.startLine, endLine: f.endLine, title: f.title, claim: f.claim });

export function buildSameFindingRequest(finding: ReviewedFinding, others: ReadonlyArray<ReviewedFinding>): DecideRequest {
  return {
    state: JSON.stringify({
      note: UNTRUSTED_NOTE,
      untrusted: { file: finding.posted.finding.file, finding: described(finding), others: others.map((o, i) => ({ id: `other-${i + 1}`, ...described(o) })) },
    }, null, 2),
    questions: {
      same_as: {
        type: 'choice',
        text: 'Which of the others reports the same defect as the finding: the same faulty code going wrong for the same reason, so that one fix resolves both? Pick its id, or none. Being close together is not enough.',
        options: [...others.map((_, i) => `other-${i + 1}`), 'none'],
      },
    },
  };
}

/** A finding that blocks is never lost to one that does not. */
function stronger(a: ReviewedFinding, b: ReviewedFinding): boolean {
  const rank = ({ kept, posted }: ReviewedFinding) => [posted.blocking ? 1 : 0, kept ? 1 : 0, -JUDGE_SEVERITIES.indexOf(posted.judgeSeverity), posted.pSupported ?? 0];
  const [x, y] = [rank(a), rank(b)];
  const i = x.findIndex((value, n) => value !== y[n]);
  return i >= 0 && x[i] > y[i];
}

/** Findings of different reviews that match are merged into the stronger one; the order is kept. */
export async function mergeSameFindings(
  client: DecisionClient,
  findings: ReadonlyArray<ReviewedFinding>,
  log: (m: string) => void,
): Promise<{ findings: ReviewedFinding[]; merged: number; inputTokens: number }> {
  const out: Array<{ best: ReviewedFinding; reviews: Set<string> }> = [];
  let merged = 0;
  let inputTokens = 0;
  // One at a time: each is compared with what the earlier ones were merged into.
  for (const finding of findings) {
    const candidates = out.filter((o) => !o.reviews.has(finding.review) && near(o.best, finding));
    let match = candidates.find((o) => o.best.posted.finding.id === finding.posted.finding.id);
    if (!match && candidates.length > 0) {
      try {
        const res = await client.decide(buildSameFindingRequest(finding, candidates.map((o) => o.best)));
        inputTokens += res.usage.inputTokens;
        const answer = res.answers.same_as;
        const probabilities = answer?.type === 'choice' ? answer.probabilities : {};
        match = candidates.find((_, i) => (probabilities[`other-${i + 1}`] ?? 0) >= SAME_FINDING_THRESHOLD);
      } catch (err) {
        // Posting both is better than losing the review.
        log(`could not check for repeated findings in ${finding.posted.finding.file}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (match) {
      merged += 1;
      match.reviews.add(finding.review);
      if (stronger(finding, match.best)) match.best = finding;
    } else {
      out.push({ best: finding, reviews: new Set([finding.review]) });
    }
  }
  return {
    findings: out.map(({ best, reviews }) => {
      if (reviews.size === 1) return best;
      const others = [...reviews].filter((r) => r !== best.review).join(' and ');
      return { ...best, posted: { ...best.posted, note: [best.posted.note, `also found by the ${others} review`].filter(Boolean).join('; ') } };
    }),
    merged,
    inputTokens,
  };
}
