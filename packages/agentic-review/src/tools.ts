/** What the agent can look up, and how the lines it cites reach the judge. */

import type { DecideRequest, DecisionClient } from '@jander99/ai-review-decisions';
import { estimateTokens } from '@jander99/ai-review-review-pipeline';
import type { RepoView } from './repo-view';

/** The last three are offered only when the prompt could not hold the whole diff. */
export const LOOKUP_TOOLS: ReadonlyArray<string> = ['read_file', 'search', 'file_history', 'list_files', 'read_diff'];
export const MAX_LINES = 150;
const MAX_CHARS = 8000;
const MAX_LINE_CHARS = 300;
const MAX_CITES = 12;
const MAX_CITE_LINES = 60;
const MAX_CITED_CHARS = 12_000;

export interface Cite {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
}

export interface CitedCode {
  readonly file: string;
  readonly lines: string;
}

const cap = (lines: ReadonlyArray<string>): string => {
  const text = lines.slice(0, MAX_LINES).join('\n').slice(0, MAX_CHARS);
  return lines.length > MAX_LINES || lines.join('\n').length > MAX_CHARS ? `${text}\n[truncated]` : text;
};

export const searchTool = (repo: RepoView, text: string): string => cap(repo.search(text).map((l) => l.slice(0, MAX_LINE_CHARS))) || '(no matches)';

export function readTool(repo: RepoView, path: string, startLine = 1): string {
  const lines = repo.read(path);
  if (!lines) return '(no such file)';
  const from = Math.max(1, startLine);
  return cap(lines.slice(from - 1).map((l, i) => `${from + i}: ${l}`)) || '(past the end of the file)';
}

/** The files under a directory; a long list is folded into its subdirectories. */
export function listTool(repo: RepoView, dir = ''): string {
  const files = repo.list(dir);
  if (files.length <= MAX_LINES) return cap(files) || '(no files there)';
  const depth = dir.split('/').filter((p) => p && p !== '.').length + 1;
  const entries = new Map<string, number>();
  for (const f of files) {
    const parts = f.split('/');
    const entry = parts.length > depth ? `${parts.slice(0, depth).join('/')}/` : f;
    entries.set(entry, (entries.get(entry) ?? 0) + 1);
  }
  return cap([...entries].map(([entry, n]) => (entry.endsWith('/') ? `${entry} (${n} ${n === 1 ? 'file' : 'files'})` : entry)));
}

export const historyTool = (repo: RepoView, path: string): string => cap(repo.history(path).map((l) => l.slice(0, MAX_LINE_CHARS))) || '(no commits found)';

/** The cited lines, as the repository has them; the model supplies only ranges. */
export function citedCode(repo: RepoView, cites: ReadonlyArray<Cite>): CitedCode[] {
  let left = MAX_CITED_CHARS;
  return cites.slice(0, MAX_CITES).flatMap(({ file, startLine, endLine }) => {
    const lines = repo.read(file);
    const from = Math.max(1, startLine);
    const to = Math.min(lines?.length ?? 0, endLine, from + MAX_CITE_LINES - 1);
    if (!lines || to < from || left <= 0) return [];
    const text = lines.slice(from - 1, to).map((l, i) => `${from + i}: ${l}`).join('\n').slice(0, left);
    left -= text.length;
    return [{ file, lines: text }];
  });
}

export const citeKey = (file: unknown, title: unknown): string => JSON.stringify([file, title]);

/** Add a finding's cited lines to the judge request that rules on it. */
export function withCitedCode(req: DecideRequest, cited: ReadonlyMap<string, ReadonlyArray<CitedCode>>, maxInputTokens = Infinity): DecideRequest {
  let state: { untrusted?: { finding?: { file?: unknown; title?: unknown }; citedCode?: unknown } };
  try {
    state = JSON.parse(req.state);
  } catch {
    return req; // the triage request is not a finding
  }
  const finding = state.untrusted?.finding;
  const code = finding && cited.get(citeKey(finding.file, finding.title));
  if (!state.untrusted || !code?.length) return req;
  state.untrusted.citedCode = code;
  const next = JSON.stringify(state, null, 2);
  // Judging without the extra lines beats failing the review on an oversized request.
  return estimateTokens(next) > maxInputTokens ? req : { ...req, state: next };
}

/** `client`, with every request passed through `rewrite`. */
export function rewriting(client: DecisionClient, rewrite: (req: DecideRequest) => DecideRequest): DecisionClient {
  return { provider: client.provider, capabilities: client.capabilities, decide: (req) => client.decide(rewrite(req)) };
}
