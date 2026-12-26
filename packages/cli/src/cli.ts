/**
 * `ai-review`: the action's review step, run on a local repository. It takes a
 * snapshot of the working tree and hands `runReviews` the same pull request
 * event the action would get, so both review the same way. Nothing is posted.
 *
 * Exit codes: 0 pass or warn, 1 block, 2 setup error or incomplete review. A
 * partial review is incomplete unless what was reviewed already blocks.
 */

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseReviewMode, runReviews, DEFAULT_THRESHOLDS, type RunReviewsOptions } from '@jander99/ai-review-run-reviews';
import { takeSnapshot } from './snapshot';

const USAGE = `Usage: ai-review [options]

Reviews everything changed since the merge base with the default branch,
including uncommitted and untracked files. Needs LLM_API_KEY and
DECISION_API_KEY. The diff and file contents are sent to both providers.
Relative paths are resolved against the current directory.
Exit codes: 0 pass or warn, 1 block, 2 setup error or incomplete review
(including a change too large to review in full).

  --base <ref>                Compare with this ref (default: origin/HEAD)
  --title <text>              What the change is meant to do
  --prompts <list>            file:/text: prompts (default: code and security review)
  --context-paths <list>      Extra files or directories to show the models
  --out <file>                Also write the review markdown here
  --review-mode <mode>        one-shot (default) or agentic: may search and read the repo
  --llm-provider <name>       Default: openai
  --llm-base-url <url>
  --llm-model <name>
  --reasoning-effort <level>  Default: low; portable: low, medium, high; 'default' sends none
  --decision-provider <name>  Default: systemone
  --decision-base-url <url>
  --decision-model <name>
  -h, --help`;

export interface CliDeps {
  cwd: string;
  env: NodeJS.ProcessEnv;
  out: (text: string) => void;
  err: (text: string) => void;
  clientFactories?: RunReviewsOptions['clientFactories'];
}

/**
 * `runReviews` resolves relative paths against the repository root; a person
 * means them from where they are standing.
 */
function fromCwd(cwd: string, root: string, prompts: string | undefined, contextPaths: string | undefined) {
  const here = realpathSync(cwd);
  return {
    prompts: prompts
      ?.split(/,\s*(?=(?:file|text):)/)
      .map((entry) => entry.trim())
      .map((entry) => {
        const path = entry.startsWith('file:') ? entry.slice('file:'.length).trim() : '';
        return path ? `file:${resolve(here, path)}` : entry;
      })
      .join(','),
    // Kept relative to the root: the list is comma-separated, and a parent directory may contain one.
    contextPaths: contextPaths
      ?.split(/[,\n]/)
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const path = relative(root, resolve(here, entry)) || '.';
        // A directory name below the root can still bring one in.
        if (path.includes(',')) throw new Error(`--context-paths cannot name a path containing a comma: ${path}`);
        return path;
      })
      .join(','),
  };
}

/** The action repo's root, from packages/cli/dist-test/. */
const ACTION_ROOT = resolve(__dirname, '..', '..', '..');

export async function main(argv: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      base: { type: 'string' },
      title: { type: 'string' },
      prompts: { type: 'string' },
      'context-paths': { type: 'string' },
      out: { type: 'string' },
      'review-mode': { type: 'string', default: 'one-shot' },
      'llm-provider': { type: 'string', default: 'openai' },
      'llm-base-url': { type: 'string' },
      'llm-model': { type: 'string' },
      'reasoning-effort': { type: 'string', default: 'low' },
      'decision-provider': { type: 'string', default: 'systemone' },
      'decision-base-url': { type: 'string' },
      'decision-model': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    deps.out(USAGE);
    return 0;
  }

  const temp = mkdtempSync(join(tmpdir(), 'ai-review-'));
  const savedEnv = { ...process.env };
  try {
    const snapshot = takeSnapshot(deps.cwd, values.base, temp, deps.env);
    if (!snapshot.changed) {
      deps.out(`Nothing to review: no reviewable changes since ${snapshot.baseRef}.`);
      return 0;
    }

    const llmKey = deps.env.LLM_API_KEY;
    const decisionKey = deps.env.DECISION_API_KEY;
    if (!llmKey || !decisionKey) throw new Error('set LLM_API_KEY and DECISION_API_KEY');
    // The subq defaults only make sense for the default providers.
    const llmDefault = values['llm-provider'] === 'openai';
    const decisionDefault = values['decision-provider'] === 'systemone';
    const llmModel = values['llm-model'] ?? (llmDefault ? 'subq-savant-latest' : undefined);
    const decisionModel = values['decision-model'] ?? (decisionDefault ? 'subq-snap-latest' : undefined);
    const missing = [!llmModel && '--llm-model', !decisionModel && '--decision-model'].filter(Boolean).join(' and ');
    if (!llmModel || !decisionModel) throw new Error(`pass ${missing} with a non-default provider`);

    deps.err(`Reviewing ${snapshot.branch} against ${snapshot.baseRef} (merge base ${snapshot.baseSha.slice(0, 12)}).`);
    if (snapshot.untracked.length) deps.err(`Includes untracked files: ${snapshot.untracked.join(', ')}`);

    // `runReviews` reads its event and workspace from the runner environment.
    const eventPath = join(temp, 'event.json');
    writeFileSync(eventPath, JSON.stringify({
      pull_request: { title: values.title, base: { sha: snapshot.baseSha }, head: { ref: snapshot.branch, sha: snapshot.headSha } },
    }));
    Object.assign(process.env, {
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_WORKSPACE: snapshot.root,
      RUNNER_TEMP: temp,
    });

    const effort = values['reasoning-effort'];
    const given = fromCwd(deps.cwd, snapshot.root, values.prompts, values['context-paths']);
    const prompts = given.prompts
      ?? ['code-review', 'security-review'].map((name) => `file:${join(ACTION_ROOT, 'examples', 'prompts', `${name}.md`)}`).join(',');
    const result = await runReviews({
      prompts,
      reviewMode: parseReviewMode(values['review-mode']),
      llm: {
        provider: values['llm-provider'],
        config: {
          apiKey: llmKey,
          model: llmModel,
          baseUrl: values['llm-base-url'] ?? (llmDefault ? 'https://api.subq.ai/v1' : undefined),
          timeoutMs: 2_400_000,
          options: effort === 'default' ? undefined : { reasoningEffort: effort },
        },
      },
      decision: {
        provider: values['decision-provider'],
        config: {
          apiKey: decisionKey,
          model: decisionModel,
          baseUrl: values['decision-base-url'] ?? (decisionDefault ? 'https://api.subq.ai' : undefined),
        },
      },
      thresholds: DEFAULT_THRESHOLDS,
      maxOutputTokens: 64_000,
      contextPaths: given.contextPaths,
      clientFactories: deps.clientFactories,
    });

    if (result.review) {
      deps.out(result.review);
      if (values.out) writeFileSync(resolve(deps.cwd, values.out), result.review);
    }
    if (result.status !== 'ok' || !result.verdict) {
      deps.err(`Review incomplete: ${result.failureReason}`);
      return 2;
    }
    deps.err(`Verdict: ${result.verdict.verdict}`);
    if (result.verdict.verdict === 'block') return 1;
    if (result.incomplete || result.counts.unjudged > 0) {
      deps.err('Review incomplete: part of the change was too large to review.');
      return 2;
    }
    return 0;
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    rmSync(temp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const out = (text: string) => process.stdout.write(`${text}\n`);
  const err = (text: string) => process.stderr.write(`${text}\n`);
  // The pipeline logs progress with console.log; keep stdout for the review.
  console.log = console.error;
  main(process.argv.slice(2), { cwd: process.cwd(), env: process.env, out, err }).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      err(error instanceof Error ? error.message : String(error));
      process.exitCode = 2;
    },
  );
}
