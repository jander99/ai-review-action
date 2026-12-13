/**
 * Public API surface of `post-comment`.
 */

export { postComment } from './main';
export type { PostCommentOptions, PostCommentResult } from './main';
export { postReview, planReviewComments, supersedePreviousReviews, REVIEW_BODY_MARKER } from './review';
export type { ReviewEvent, InlineComment, PostReviewOptions, PostReviewResult } from './review';
