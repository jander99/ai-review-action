/**
 * Eval CLI. Runs every model in the matrix over the cases and writes a JSON
 * result and a markdown report. With --gate, exits 1 if any gate fails.
 *
 *   yarn nx run evals:eval -- --runs 3 --report report.md --out results.json [--gate]
 *
 * Options: --models <file>, --model <name,...>, --cases <id-substring>,
 * --kind <mined|seeded|clean>, --runs <n>, --concurrency <n>, --title <text>.
 * This entry reads env (API keys by the names models.json gives); the
 * clients themselves never do.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDecisionClient } from '@jander99/ai-review-decisions';
import { createLlmClient } from '@jander99/ai-review-llm-clients';
import { loadCases } from './cases';
import { checkGate, parseMatrix, type GateViolation, type ModelEntry, type ProviderEntry } from './config';
import { renderReport } from './report';
import { runCases } from './run';
import { createRunLog } from './log';
import { scoreModel } from './score';
import type { ModelScore, RunObservation } from './types';

interface Args {
  models: string;
  only: string[];
  cases?: string;
  kind?: string;
  runs: number;
  concurrency: number;
  out?: string;
  report?: string;
  gate: boolean;
  title: string;
  logDir?: string;
}

export function parseArgs(argv: ReadonlyArray<string>): Args {
  const root = join(__dirname, '..');
  const args: Args = { models: join(root, 'models.json'), only: [], runs: 3, concurrency: 3, gate: false, title: 'AI review eval' };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${flag} needs a value`);
      return v;
    };
    const int = () => {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 1) throw new Error(`${flag} must be a positive integer`);
      return n;
    };
    switch (flag) {
      case '--models': args.models = value(); break;
      case '--model': args.only.push(...value().split(',').map((s) => s.trim()).filter(Boolean)); break;
      case '--cases': args.cases = value(); break;
      case '--kind': args.kind = value(); break;
      case '--runs': args.runs = int(); break;
      case '--concurrency': args.concurrency = int(); break;
      case '--out': args.out = value(); break;
      case '--report': args.report = value(); break;
      case '--title': args.title = value(); break;
      case '--log-dir': args.logDir = value(); break;
      case '--gate': args.gate = true; break;
      default: throw new Error(`unknown option ${flag}`);
    }
  }
  return args;
}

function config(side: ProviderEntry, env: NodeJS.ProcessEnv) {
  const apiKey = env[side.apiKeyEnv];
  if (!apiKey) throw new Error(`${side.apiKeyEnv} is not set`);
  return {
    apiKey,
    model: side.model,
    baseUrl: side.baseUrl,
    timeoutMs: side.timeoutSeconds === undefined ? undefined : side.timeoutSeconds * 1000,
    options: { maxRetries: 2, ...side.options },
  };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const matrix = parseMatrix(JSON.parse(readFileSync(args.models, 'utf8')));
  const models = args.only.length ? matrix.models.filter((m) => args.only.includes(m.name)) : matrix.models;
  const unknown = args.only.filter((n) => !matrix.models.some((m) => m.name === n));
  if (unknown.length) throw new Error(`unknown model(s): ${unknown.join(', ')}`);
  const cases = loadCases(join(__dirname, '..', 'cases'), (c) => (!args.cases || c.id.includes(args.cases)) && (!args.kind || c.kind === args.kind));
  if (cases.length === 0) throw new Error('no cases selected');

  const results: Array<{ model: string; score: ModelScore; observations: RunObservation[] }> = [];
  const violations: GateViolation[] = [];
  const startedAt = new Date().toISOString();
  const log = createRunLog(args.logDir ?? join(__dirname, '..', 'logs', startedAt.replace(/[:.]/g, '-')), {
    startedAt,
    args,
    cases: cases.map((c) => c.id),
    models, // holds key env var names, never keys
  });
  const progress = (m: string) => {
    console.error(m);
    log.line(m);
  };
  console.error(`logging to ${log.dir}`);
  for (const entry of models as ModelEntry[]) {
    progress(`== ${entry.name}: ${cases.length} cases x ${args.runs} runs`);
    const llm = createLlmClient(entry.llm.provider, config(entry.llm, process.env));
    const decisions = createDecisionClient(entry.decision.provider, config(entry.decision, process.env));
    const observations = await runCases(cases, { llm, decisions }, {
      runs: args.runs,
      concurrency: args.concurrency,
      thresholds: entry.thresholds,
      maxOutputTokens: entry.maxOutputTokens,
      log: (m) => progress(`  ${m}`),
      onRun: (o, calls) => log.run(entry.name, o, calls),
    });
    const score = scoreModel(entry.name, cases, observations);
    results.push({ model: entry.name, score, observations });
    if (args.gate) violations.push(...checkGate(entry, score));
  }

  const report = renderReport({ title: args.title, runs: args.runs, cases, scores: results.map((r) => r.score), violations, gated: args.gate });
  log.file('report.md', report + '\n');
  if (args.report) writeFileSync(args.report, report + '\n'); else console.log(report);
  const json = JSON.stringify({ generatedAt: new Date().toISOString(), runs: args.runs, cases: cases.map((c) => c.id), results, violations }, null, 2) + '\n';
  log.file('results.json', json);
  if (args.out) writeFileSync(args.out, json);
  return args.gate && violations.length > 0 ? 1 : 0;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    },
  );
}
