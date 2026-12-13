/**
 * Post findings as one batched pull-request review.
 *
 * Inline comments are only possible on lines the diff shows, so findings are
 * planned against the parsed diff first: anchored ones become inline
 * comments, the rest are folded into the review body. A review GitHub
 * rejects (422) is retried once as body-only rather than lost.
 */

import { getOctokit } from '@actions/github';

type Octokit = ReturnType<typeof getOctokit>;
import {
  findAnchorHunk,
  parseUnifiedDiff,
  renderFindingComment,
  PROVENANCE_MARKER,
  type PostableFinding,
} from '@jander99/ai-review-review-contract';

export type ReviewEvent = 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE';

/**
 * Invisible marker on every review body the action posts. Superseding only
 * touches content carrying it (or the finding marker), never every comment
 * from `github-actions[bot]`.
 */
export const REVIEW_BODY_MARKER = '<!-- ai-review -->';
const FINDING_MARKER = 'ai-review-finding';
const SUPERSEDE_CLASSIFIER = 'OUTDATED';
const MINIMIZE_COMMENT = `mutation Minimize($subjectId: ID!) {
  minimizeComment(input: {subjectId: $subjectId, classifier: ${SUPERSEDE_CLASSIFIER}}) {
    minimizedComment { isMinimized }
  }
}`;

export interface InlineComment {
  path: string;
  line: number;
  side: 'RIGHT';
  start_line?: number;
  start_side?: 'RIGHT';
  body: string;
}

const INLINE_BODY_MAX_CHARS = 65_000;
const BODY_ONLY_HEADING = '## Findings not on changed lines';

/** GitHub rejects a review with a 422 when a comment anchors outside the diff. */
const ANCHOR_FAILURE_STATUS = 422;

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n\n*(truncated)*` : text;
}

export function planReviewComments(
  findings: ReadonlyArray<PostableFinding>,
  diff: string,
): { inline: InlineComment[]; bodyOnly: PostableFinding[] } {
  const files = new Map(parseUnifiedDiff(diff).map((f) => [f.path, f]));
  const inline: InlineComment[] = [];
  const bodyOnly: PostableFinding[] = [];

  for (const finding of findings) {
    const file = files.get(finding.finding.file);
    const { startLine, endLine } = finding.finding;
    const hunk = file && file.status !== 'deleted' ? findAnchorHunk(file, startLine, endLine) : null;
    if (!hunk) {
      bodyOnly.push(finding);
      continue;
    }
    const body = truncate(renderFindingComment(finding, { suggestion: true }), INLINE_BODY_MAX_CHARS);
    inline.push(
      startLine === endLine
        ? { path: finding.finding.file, line: endLine, side: 'RIGHT', body }
        : { path: finding.finding.file, start_line: startLine, start_side: 'RIGHT', line: endLine, side: 'RIGHT', body },
    );
  }

  return { inline, bodyOnly };
}

export interface PostReviewOptions {
  token: string | undefined;
  postComment: boolean;
  body: string;
  findings: ReadonlyArray<PostableFinding>;
  diff: string;
  commitSha: string;
  event: ReviewEvent;
  maxChars: number;
  /**
   * Appended after truncation, so audit provenance always survives a body
   * that is cut from the end.
   */
  footer?: string;
  /** Hide this action's earlier reviews and inline comments. Default true. */
  supersede?: boolean;
  /** Receives cleanup problems; cleanup never throws and never changes the outcome. */
  onWarning?: (message: string) => void;
}

export interface PostReviewResult {
  reviewUrl: string;
  inlineCount: number;
  bodyOnlyCount: number;
  /** Earlier action reviews hidden as superseded (0 when cleanup is off). */
  supersededReviews: number;
  /** Earlier action reviews dismissed so they no longer gate (0 when none). */
  dismissedReviews: number;
  /** Earlier action inline comments hidden as superseded. */
  supersededComments: number;
  /** Cleanup problems, already logged: they never change the verdict. */
  cleanupWarnings: ReadonlyArray<string>;
}

function truncateBody(body: string, maxChars: number, footer = ''): string {
  const suffix = footer ? `\n\n${footer}` : '';
  if (body.length + suffix.length <= maxChars) {
    return body + suffix;
  }
  const truncationMarker = `\n\n---\n*Review truncated at ${maxChars} characters.*`;
  // Reserve room for both the marker and the footer: truncation cuts from the
  // end, so the footer is only guaranteed to survive if it is budgeted first.
  const effectiveLimit = Math.max(0, maxChars - truncationMarker.length - suffix.length);
  return body.slice(0, effectiveLimit) + truncationMarker + suffix;
}

function withBodyOnlySection(body: string, bodyOnly: ReadonlyArray<PostableFinding>): string {
  if (bodyOnly.length === 0) {
    return body;
  }
  const rendered = bodyOnly.map((f) => renderFindingComment(f, { suggestion: false })).join('\n\n---\n\n');
  return `${body}\n\n${BODY_ONLY_HEADING}\n\n${rendered}`;
}

interface SupersedeOutcome {
  supersededReviews: number;
  dismissedReviews: number;
  supersededComments: number;
  cleanupWarnings: string[];
}

const emptySupersede = (): SupersedeOutcome => ({
  supersededReviews: 0,
  dismissedReviews: 0,
  supersededComments: 0,
  cleanupWarnings: [],
});

function isAiReviewBody(body: unknown): boolean {
  // Either marker identifies this action's own review body: the provenance
  // footer (older posts) or the body marker (every post since).
  return typeof body === 'string' && (body.includes(PROVENANCE_MARKER) || body.includes(REVIEW_BODY_MARKER));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ReviewSummary {
  readonly id: number;
  readonly node_id?: string;
  readonly state?: string;
  readonly body?: string | null;
}

interface ReviewCommentSummary {
  readonly id: number;
  readonly node_id?: string;
  readonly pull_request_review_id?: number | null;
  readonly body?: string | null;
}

async function paginateAll<T>(octokit: Octokit, fn: unknown, params: Record<string, unknown>): Promise<T[]> {
  if (!fn) return [];
  if (octokit.paginate) return (await octokit.paginate(fn as never, params as never)) as T[];
  return (await (fn as (p: Record<string, unknown>) => Promise<{ data: T[] }>)(params)).data;
}

/**
 * Hide this action's earlier reviews and inline comments on the PR, and
 * dismiss earlier gating reviews. Only content carrying the action's markers
 * is touched. Every step is individually guarded: cleanup is best effort and
 * can never change the review's outcome.
 */
export async function supersedePreviousReviews(
  octokit: Octokit,
  ctx: { owner: string; repo: string; pullNumber: number },
  currentReviewId: number | undefined,
  onWarning: (message: string) => void,
): Promise<SupersedeOutcome> {
  const outcome = emptySupersede();
  const warn = (message: string): void => {
    outcome.cleanupWarnings.push(message);
    onWarning(message);
  };
  const minimize = async (nodeId: unknown, what: string): Promise<boolean> => {
    if (typeof nodeId !== 'string' || !nodeId) {
      warn(`could not hide ${what}: no node id`);
      return false;
    }
    try {
      await octokit.graphql(MINIMIZE_COMMENT, { subjectId: nodeId });
      return true;
    } catch (error) {
      warn(`could not hide ${what}: ${errorMessage(error)}`);
      return false;
    }
  };
  const base = { owner: ctx.owner, repo: ctx.repo, pull_number: ctx.pullNumber };

  try {
    const reviews = await paginateAll<ReviewSummary>(octokit, octokit.rest.pulls.listReviews, { ...base, per_page: 100 });
    for (const review of reviews) {
      if (!review || review.id === currentReviewId || review.state === 'PENDING') continue;
      if (!isAiReviewBody(review.body)) continue;
      if (await minimize(review.node_id, `review ${review.id}`)) outcome.supersededReviews += 1;
      if (review.state !== 'APPROVED' && review.state !== 'CHANGES_REQUESTED') continue;
      // A minimized review still gates: dismiss it so it cannot keep a
      // required check red (or green) after a newer run.
      try {
        await octokit.rest.pulls.dismissReview({ ...base, review_id: review.id, message: 'Superseded by a newer AI review.' });
        outcome.dismissedReviews += 1;
      } catch (error) {
        warn(`could not dismiss review ${review.id}: ${errorMessage(error)}`);
      }
    }
  } catch (error) {
    warn(`could not list earlier reviews: ${errorMessage(error)}`);
  }

  try {
    const comments = await paginateAll<ReviewCommentSummary>(octokit, octokit.rest.pulls.listReviewComments, { ...base, per_page: 100 });
    for (const comment of comments) {
      if (!comment || comment.pull_request_review_id === currentReviewId) continue;
      if (typeof comment.body !== 'string' || !comment.body.includes(FINDING_MARKER)) continue;
      if (await minimize(comment.node_id, `comment ${comment.id}`)) outcome.supersededComments += 1;
    }
  } catch (error) {
    warn(`could not list earlier inline comments: ${errorMessage(error)}`);
  }

  return outcome;
}

export async function postReview(
  options: PostReviewOptions,
  ctx: { owner: string; repo: string; pullNumber: number },
  octokitFactory: (token: string | undefined) => Octokit = (token) => getOctokit(token ?? ''),
): Promise<PostReviewResult> {
  const { inline, bodyOnly } = planReviewComments(options.findings, options.diff);
  if (!options.postComment) {
    return { reviewUrl: '', inlineCount: inline.length, bodyOnlyCount: bodyOnly.length, ...emptySupersede() };
  }

  const octokit = octokitFactory(options.token);
  const base = {
    owner: ctx.owner,
    repo: ctx.repo,
    pull_number: ctx.pullNumber,
    commit_id: options.commitSha,
    event: options.event,
  };
  const onWarning = options.onWarning ?? (() => {});
  // The marker is prepended (not appended) so it survives body truncation;
  // superseding then only ever touches this action's own content.
  const markedBody = `${REVIEW_BODY_MARKER}\n\n${options.body}`;
  const body = truncateBody(withBodyOnlySection(markedBody, bodyOnly), options.maxChars, options.footer);
  const cleanup = async (reviewId: number | undefined): Promise<SupersedeOutcome> =>
    options.supersede === false ? emptySupersede() : supersedePreviousReviews(octokit, ctx, reviewId, onWarning);

  try {
    const response = await octokit.rest.pulls.createReview({ ...base, body, comments: inline });
    return {
      reviewUrl: response.data.html_url ?? '',
      inlineCount: inline.length,
      bodyOnlyCount: bodyOnly.length,
      ...(await cleanup(response.data.id)),
    };
  } catch (err) {
    if ((err as { status?: number }).status !== ANCHOR_FAILURE_STATUS) {
      throw err;
    }
    // The inline anchors were rejected: keep the content by posting every
    // finding in the body instead of losing the review.
    const fallback = truncateBody(withBodyOnlySection(markedBody, options.findings), options.maxChars, options.footer);
    const retry = await octokit.rest.pulls.createReview({ ...base, body: fallback, comments: [] });
    return {
      reviewUrl: retry.data.html_url ?? '',
      inlineCount: 0,
      bodyOnlyCount: options.findings.length,
      ...(await cleanup(retry.data.id)),
    };
  }
}
