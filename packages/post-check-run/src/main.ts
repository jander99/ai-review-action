import { getOctokit } from '@actions/github';

type Octokit = ReturnType<typeof getOctokit>;

const CHECK_CONCLUSIONS = [
  'action_required',
  'cancelled',
  'failure',
  'neutral',
  'success',
  'skipped',
  'stale',
  'timed_out',
] as const;
type CheckConclusion = (typeof CHECK_CONCLUSIONS)[number];

const MAX_SUMMARY_CHARS = 65000;
const TRUNCATION_MARKER = `\n\n---\n*Review truncated at ${MAX_SUMMARY_CHARS} characters.*`;
const TRUNCATION_MARKER_LENGTH = TRUNCATION_MARKER.length;

export interface PostCheckRunOptions {
  token: string | undefined;
  review: string;
  name: string;
  conclusion: string;
  detailsUrl: string;
  headSha: string;
  owner: string;
  repo: string;
}

export interface PostCheckRunResult {
  checkRunUrl: string;
  /** Why the check run could not be published; publication never throws. */
  error?: string;
  /** The token may not write checks, so no check run exists for it to leave stale. */
  permissionDenied?: boolean;
}

export async function postCheckRun(
  options: PostCheckRunOptions,
  octokitFactory: (token: string | undefined) => Octokit = (token) => getOctokit(token ?? ''),
): Promise<PostCheckRunResult> {
  if (!options.review) {
    return { checkRunUrl: '' };
  }

  const name = options.name || 'ai-review';
  let conclusion: string = options.conclusion || 'neutral';
  if (!(CHECK_CONCLUSIONS as readonly string[]).includes(conclusion)) {
    conclusion = 'neutral';
  }
  const detailsUrl = options.detailsUrl || 'https://github.com';

  if (!options.headSha) {
    return { checkRunUrl: '' };
  }

  let summary = options.review;
  if (summary.length > MAX_SUMMARY_CHARS) {
    const effectiveLimit = Math.max(0, MAX_SUMMARY_CHARS - TRUNCATION_MARKER_LENGTH);
    summary = summary.slice(0, effectiveLimit) + TRUNCATION_MARKER;
  }

  try {
    const octokit = octokitFactory(options.token);
    // Marks runs this action created, so a re-run never takes over another
    // check of the same name (a workflow job, or another app).
    const externalId = `ai-review-action:${name}`;
    const repo = { owner: options.owner, repo: options.repo };
    const fields = {
      ...repo,
      name,
      status: 'completed' as const,
      conclusion: conclusion as CheckConclusion,
      details_url: detailsUrl,
      external_id: externalId,
      output: { title: name, summary },
    };
    const existingId = await findCheckRun(octokit, { ...repo, ref: options.headSha, check_name: name }, externalId);
    const response =
      existingId === undefined
        ? await octokit.rest.checks.create({ ...fields, head_sha: options.headSha })
        : await octokit.rest.checks.update({ ...fields, check_run_id: existingId });
    return { checkRunUrl: response.data.html_url ?? '' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { checkRunUrl: '', error: message, permissionDenied: /not accessible by/i.test(message) };
  }
}

/** The check run a previous attempt created for this commit, if it can be listed. */
async function findCheckRun(
  octokit: Octokit,
  query: { owner: string; repo: string; ref: string; check_name: string },
  externalId: string,
): Promise<number | undefined> {
  try {
    const { data } = await octokit.rest.checks.listForRef({ ...query, per_page: 100 });
    return data.check_runs.find(
      (run: { id: number; external_id: string | null }) => run.external_id === externalId,
    )?.id;
  } catch {
    // Listing is only for de-duplication; creating still works without it.
    return undefined;
  }
}
