/**
 * Benchmark CLI. Runs every model in the matrix over the cases and writes a JSON
 * result and a markdown report. With --gate, exits 1 if any gate fails.
 *
 *   yarn nx run benchmark:benchmark -- --runs 3 --report report.md --out results.json [--gate]
 *
 * Options: --models <file>, --model <name,...>, --cases <id-substring,...>,
 * --kind <mined|seeded|clean>, --runs <n>, --concurrency <n>, --title <text>,
 * --max-findings <n>, --label <text>.
 *
 *   yarn nx run benchmark:benchmark -- regrade <results.json> [--report <file>] [--out <file>]
 *
 * Rescores a saved run without any provider call. Also --title, --allow-unhashed,
 * --thresholds keep=0.6,drop=0.3,severity=0.5 (any of them).
 *
 *   yarn nx run benchmark:benchmark -- confirm <results.json> --out <file> [--report <file>] [--models <file>] [--concurrency <n>]
 *   yarn nx run benchmark:benchmark -- agreement <hit-labels.json> [--models <file>] [--concurrency <n>]
 *
 * Asks the decision model whether saved hits describe their known bug, and how
 * often it agrees with a person. Neither runs a review.
 *
 *   yarn nx run benchmark:benchmark -- replay <log-dir> [--judge] [--judge-model <id>] [--context-radius <n>] [--concurrency <n>] [--report <file>] [--out <file>]
 *
 * Runs a logged run's proposals through this checkout's pipeline. Offline
 * unless --judge, --judge-model or --context-radius, which call only the judge.
 *
 *   yarn nx run benchmark:benchmark -- inspect <log-dir>... [--case <id>] [--run <n>] [--model <name>] [--full] [--out <file>]
 *
 * Reads call logs, no provider calls: totals over the runs given, or with
 * --case one review as a conversation.
 *
 *   yarn nx run benchmark:benchmark -- compare <baseline> <candidate> [--seed <n>] [--out <file>]
 *
 * Compares two saved runs offline. Exits 1 for a failed gate, 2 for a refusal.
 *
 *   yarn nx run benchmark:benchmark -- baseline write <results.json> --out <file>
 *   yarn nx run benchmark:benchmark -- baseline pool <results.json> <results.json>... --out <file>
 *
 *   yarn nx run benchmark:metrics-append -- <results.json> --ledger <trials.jsonl>
 *
 * Adds one line per trial to a ledger, skipping trials already in it. No calls.
 *
 *   yarn nx run benchmark:metrics-pareto -- [--x costPerBug] [--y keptRecall] [--ledger <file>] [--prices <file>] [--out <report.md>] [--chart <page.html>]
 *   yarn nx run benchmark:metrics-history -- [--y keptRecall] [--ledger <file>] [--prices <file>] [--out <report.md>]
 *
 * Ranks the ledger's profiles on two axes and marks the Pareto frontier. No calls.
 *
 * This entry reads env (API keys by the names models.json gives); the
 * clients themselves never do.
 */

import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { createDecisionClient } from '@jander99/ai-review-decisions';
import { createLlmClient, DEFAULT_TIMEOUT_MS } from '@jander99/ai-review-llm-clients';
import { loadCases } from './cases';
import { ledgerKey, ledgerRows, type LedgerRow } from './ledger';
import { AXES, historyReport, historyRuns, paretoChart, paretoProfiles, paretoReport, type AxisName, type Prices } from './pareto';
import { poolResults, slimResults } from './baseline';
import { compareRuns, renderComparison } from './compare';
import { agreement, checkHits, hitCheckStamp, type HitLabel } from './confirm';
import { checkGate, parseMatrix, type GateViolation, type ModelEntry, type ProviderEntry } from './config';
import { renderSummary, renderTrial, type Trial } from './inspect';
import { regrade, type SavedResults } from './regrade';
import { replayRun, type SavedRun } from './replay';
import { renderReport } from './report';
import { runCases } from './run';
import { AGENTIC_PROMPTS, agenticClients, type RepoView } from '@jander99/ai-review-agentic-review';
import { caseCache, openRepo, readFrom } from './repo-view';
import { GRADER_VERSION, scoreModel } from './score';
import { createRunLog, runLogDir, runLogFile } from './log';
import { assertSuite, loadSuite, readCaseEntries, selectCases } from './suite';
import { AGENTIC, ONE_SHOT, SCHEMA_VERSION, canonicalJson, configStamp, derivedHash, gitState, promptHash, resolvedFrom, selectionStamp, type ConfigStamp, type ResolvedModels } from './stamp';
import type { PolicyThresholds } from '@jander99/ai-review-review-contract';
import { CONTEXT_SLICE_RADIUS, runPool } from '@jander99/ai-review-review-pipeline';
import { VERDICTS, type EvalCase, type HitCheck, type ModelScore, type RunObservation, type Verdict } from './types';

interface Args {
  models: string;
  only: string[];
  cases?: string;
  kind?: string;
  runs: number;
  concurrency: number;
  maxFindings?: number;
  out?: string;
  report?: string;
  gate: boolean;
  title: string;
  label?: string;
  logDir?: string;
}

export function parseArgs(argv: ReadonlyArray<string>): Args {
  const root = join(__dirname, '..');
  const args: Args = { models: join(root, 'models.json'), only: [], runs: 3, concurrency: 3, gate: false, title: 'AI review benchmark' };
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
      case '--max-findings': args.maxFindings = int(); break;
      case '--label': args.label = value(); break;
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

interface RegradeArgs {
  input: string;
  report?: string;
  out?: string;
  title: string;
  allowUnhashed: boolean;
  thresholds?: Partial<PolicyThresholds>;
}

/** `keep=0.6,drop=0.3,severity=0.5`, any subset. */
export function parseThresholds(value: string): Partial<PolicyThresholds> {
  const out: Partial<Record<keyof PolicyThresholds, number>> = {};
  for (const part of value.split(',')) {
    const match = /^(keep|drop|severity)=(0|1|0?\.\d+|1\.0+)$/.exec(part.trim());
    if (!match) throw new Error(`--thresholds takes keep=, drop= and severity= with values from 0 to 1 (received '${part}')`);
    out[match[1] as keyof PolicyThresholds] = Number(match[2]);
  }
  return out;
}

export function parseRegradeArgs(argv: ReadonlyArray<string>): RegradeArgs {
  const args: RegradeArgs = { input: '', title: 'AI review benchmark (regraded)', allowUnhashed: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case '--report': args.report = value(); break;
      case '--out': args.out = value(); break;
      case '--title': args.title = value(); break;
      case '--allow-unhashed': args.allowUnhashed = true; break;
      case '--thresholds': args.thresholds = parseThresholds(value()); break;
      default:
        if (flag.startsWith('--')) throw new Error(`unknown option ${flag}`);
        if (args.input) throw new Error('regrade takes one results file');
        args.input = flag;
    }
  }
  if (!args.input) throw new Error('regrade needs a results file');
  return args;
}

function sameFile(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true;
  const opts = { bigint: true, throwIfNoEntry: false } as const;
  const left = statSync(a, opts);
  const right = statSync(b, opts);
  return !!left && !!right && left.dev === right.dev && left.ino === right.ino;
}

/** No clients and no env: a regrade cannot call a provider. */
function regradeMain(argv: ReadonlyArray<string>): number {
  const args = parseRegradeArgs(argv);
  for (const [flag, path] of [['--out', args.out], ['--report', args.report]] as const) {
    if (path && sameFile(path, args.input)) throw new Error(`${flag} would overwrite the input; choose another file`);
  }
  if (args.out && args.report && sameFile(args.out, args.report)) throw new Error('--out and --report name the same file');
  const casesDir = join(__dirname, '..', 'cases');
  const suite = loadSuite(join(__dirname, '..', 'suite.json'));
  assertSuite(suite, readCaseEntries(casesDir));
  const { results, report, warnings } = regrade(JSON.parse(readFileSync(args.input, 'utf8')) as SavedResults, loadCases(casesDir), suite, {
    title: args.title,
    allowUnhashed: args.allowUnhashed,
    thresholds: args.thresholds,
    git: gitState(join(__dirname, '..')),
  });
  for (const w of warnings) console.error(`warning: ${w}`);
  if (args.report) writeFileSync(args.report, report + '\n'); else console.log(report);
  if (args.out) writeFileSync(args.out, JSON.stringify(results, null, 2) + '\n');
  return 0;
}

/**
 * `baseline write <results> --out <file>` trims a run into a baseline;
 * `baseline pool <results>... --out <file>` trims several runs of one config into one.
 */
function baselineMain(argv: ReadonlyArray<string>): number {
  const [sub, ...rest] = argv;
  const flags = new Map<string, string>();
  const inputs: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) {
      const value = rest[++i];
      if (!value || value.startsWith('--')) throw new Error(`${rest[i - 1]} needs a value`);
      flags.set(rest[i - 1], value);
    } else inputs.push(rest[i]);
  }
  const pool = sub === 'pool';
  if (!(pool ? inputs.length > 1 : sub === 'write' && inputs.length === 1)) {
    throw new Error('usage: baseline write <results.json> --out <file> | baseline pool <results.json> <results.json>... --out <file>');
  }
  for (const flag of flags.keys()) if (flag !== '--out') throw new Error(`unknown option ${flag}`);
  const read = (path: string): SavedResults => {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as SavedResults;
    } catch (err) {
      throw Object.assign(new Error(`cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`), { cause: err });
    }
  };
  const out = flags.get('--out');
  if (!out) throw new Error(`baseline ${sub} needs --out`);
  if (inputs.some((input) => sameFile(out, input))) throw new Error('--out would overwrite the input; choose another file');
  const saved = inputs.map(read);
  writeFileSync(out, JSON.stringify(pool ? poolResults(saved) : slimResults(saved[0])) + '\n');
  return 0;
}

function paretoMain(argv: ReadonlyArray<string>, history = false): number {
  const root = join(__dirname, '..');
  const flags = new Map([['--x', 'costPerBug'], ['--y', 'keptRecall'], ['--ledger', join(root, 'logs', 'trials.jsonl')], ['--prices', join(root, 'prices.json')], ['--out', ''], ['--chart', '']]);
  if (history) for (const unused of ['--x', '--chart']) flags.delete(unused);
  for (let i = 0; i < argv.length; i += 2) {
    if (!flags.has(argv[i])) throw new Error(`unknown option ${argv[i]}`);
    if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`${argv[i]} needs a value`);
    flags.set(argv[i], argv[i + 1]);
  }
  const flag = (name: string) => flags.get(name) as string;
  const axis = (name: string): AxisName => {
    const value = flag(name);
    if (!Object.prototype.hasOwnProperty.call(AXES, value)) throw new Error(`${name} must be one of ${Object.keys(AXES).join(', ')}`);
    return value as AxisName;
  };
  const x = history ? 'costPerBug' : axis('--x');
  const y = axis('--y');
  for (const out of ['--out', '--chart']) {
    for (const input of ['--ledger', '--prices']) {
      if (flags.get(out) && sameFile(flag(out), flag(input))) throw new Error(`${out} would overwrite ${input}; choose another file`);
    }
  }
  const rows = readFileSync(flag('--ledger'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as LedgerRow);
  const prices = (JSON.parse(readFileSync(flag('--prices'), 'utf8')) as { models: Prices }).models;
  const unpriced = [...new Set(rows.flatMap((r) => [r.llmModel, r.decisionModel]))].filter((m) => !prices[m]);
  if (unpriced.length) console.error(`warning: no price for ${unpriced.join(', ')}; cost axes show —`);
  const profiles = history ? [] : paretoProfiles(rows, x, y, prices);
  const report = history ? historyReport(historyRuns(rows, y, prices), y) : paretoReport(profiles, x, y);
  if (flag('--out')) writeFileSync(flag('--out'), `${report}\n`); else console.log(report);
  if (flags.get('--chart')) writeFileSync(flag('--chart'), paretoChart(profiles, x, y));
  return 0;
}

/** `metrics append <results> --ledger <file>`: no calls; safe to repeat. */
function metricsMain(argv: ReadonlyArray<string>): number {
  if (argv[0] === 'pareto') return paretoMain(argv.slice(1));
  if (argv[0] === 'history') return paretoMain(argv.slice(1), true);
  const [sub, input, flag, ledger, ...extra] = argv;
  if (sub !== 'append' || !input || flag !== '--ledger' || !ledger || extra.length) {
    throw new Error('usage: metrics append <results.json> --ledger <trials.jsonl> | metrics pareto|history [options]');
  }
  if (sameFile(input, ledger)) throw new Error('--ledger would overwrite the input; choose another file');
  const casesDir = join(__dirname, '..', 'cases');
  const suite = loadSuite(join(__dirname, '..', 'suite.json'));
  assertSuite(suite, readCaseEntries(casesDir));
  const rows = ledgerRows(JSON.parse(readFileSync(input, 'utf8')) as SavedResults, loadCases(casesDir), suite.hash, GRADER_VERSION);
  const before = existsSync(ledger) ? readFileSync(ledger, 'utf8') : '';
  const known = new Set(before.split('\n').filter(Boolean).map((line) => ledgerKey(JSON.parse(line) as LedgerRow)));
  const fresh = rows.filter((row) => !known.has(ledgerKey(row)));
  const gap = before && !before.endsWith('\n') ? '\n' : '';
  appendFileSync(ledger, gap + fresh.map((row) => `${JSON.stringify(row)}\n`).join(''));
  console.log(`added ${fresh.length} of ${rows.length} trials to ${ledger}`);
  return 0;
}

async function compareMain(argv: ReadonlyArray<string>): Promise<number> {
  const inputs: string[] = [];
  let seed: number | undefined;
  let out: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--seed' || arg === '--out') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--seed') {
        if (!/^\d+$/.test(value)) throw new Error('--seed must be an unsigned 32-bit integer');
        seed = Number(value);
      } else out = value;
    } else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else inputs.push(arg);
  }
  if (inputs.length !== 2) throw new Error('compare needs a baseline and a candidate results file');
  if (out && inputs.some((path) => sameFile(path, out))) throw new Error('--out would overwrite an input; choose another file');
  const casesDir = join(__dirname, '..', 'cases');
  const suite = loadSuite(join(__dirname, '..', 'suite.json'));
  assertSuite(suite, readCaseEntries(casesDir));
  const read = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as SavedResults;
  const result = compareRuns(read(inputs[0]), read(inputs[1]), loadCases(casesDir), suite, seed);
  if (out) writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  // Wait for the full report to flush even when stdout is piped.
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(renderComparison(result) + '\n', (err) => err ? reject(err) : resolve());
  });
  return result.gateFailed ? 1 : 0;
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

function parseCheckArgs(name: string, argv: ReadonlyArray<string>, allowed: ReadonlyArray<string>) {
  const flags = new Map([['--models', join(__dirname, '..', 'models.json')], ['--concurrency', '10']]);
  let input = '';
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) {
      if (input) throw new Error(`${name} takes one file`);
      input = argv[i];
      continue;
    }
    if (!['--models', '--concurrency', ...allowed].includes(argv[i])) throw new Error(`unknown option ${argv[i]}`);
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`${argv[i]} needs a value`);
    flags.set(argv[i], value);
    i += 1;
  }
  if (!input) throw new Error(`${name} needs a file`);
  const concurrency = Number(flags.get('--concurrency'));
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('--concurrency must be a positive integer');
  const { models } = parseMatrix(JSON.parse(readFileSync(flags.get('--models') as string, 'utf8')));
  return { input, concurrency, models, out: flags.get('--out'), report: flags.get('--report') };
}

/** `confirm <results> --out <file>`: checks the hits of a saved run that have no answer yet. */
async function confirmMain(argv: ReadonlyArray<string>): Promise<number> {
  const { input, concurrency, models, out, report } = parseCheckArgs('confirm', argv, ['--out', '--report']);
  if (!out) throw new Error('confirm needs --out');
  if (sameFile(out, input) || (report && (sameFile(report, input) || sameFile(report, out)))) throw new Error('--out and --report must be new files');
  const root = join(__dirname, '..');
  const suite = loadSuite(join(root, 'suite.json'));
  assertSuite(suite, readCaseEntries(join(root, 'cases')));
  const cases = loadCases(join(root, 'cases'));
  const saved = JSON.parse(readFileSync(input, 'utf8')) as SavedResults;
  const title = 'AI review benchmark (hits checked)';
  // Refuses another suite, an old grader's schema and broken files before any call.
  regrade(saved, cases, suite, { title });
  if (saved.graderVersion !== GRADER_VERSION) throw new Error(`result was graded by grader v${saved.graderVersion}, this checkout has v${GRADER_VERSION}; regrade it first`);
  const entries = saved.results.map((r) => {
    const entry = models.find((m) => m.name === r.model);
    if (!entry) throw new Error(`no model ${r.model} in the matrix; pass the --models file the run used`);
    return entry;
  });
  let failed = 0;
  const results = [];
  for (const [i, r] of saved.results.entries()) {
    const { decision } = entries[i];
    const hitCheck = hitCheckStamp(decision.provider, decision.model);
    const recheck = canonicalJson(r.hitCheck ?? null) !== canonicalJson(hitCheck);
    const { observations, calls, errors } = await checkHits(createDecisionClient(decision.provider, config(decision, process.env)), cases, r.observations, { concurrency, recheck });
    console.error(`${r.model}: ${calls} calls, ${errors.length} failed`);
    for (const e of errors) console.error(`  ${e}`);
    failed += errors.length;
    results.push({ ...r, hitCheck, observations, score: scoreModel(r.model, cases.filter((c) => saved.cases.includes(c.id)), observations) });
  }
  const checked = { ...saved, results };
  writeFileSync(out, JSON.stringify(checked, null, 2) + '\n');
  const text = regrade(checked, cases, suite, { title }).report;
  if (report) writeFileSync(report, text + '\n'); else console.log(text);
  // The answers that did arrive are saved; running it again on --out asks only for the rest.
  return failed ? 1 : 0;
}

/** `agreement <labels>`: asks about every pair a person labelled, and compares. */
async function agreementMain(argv: ReadonlyArray<string>): Promise<number> {
  const { input, concurrency, models } = parseCheckArgs('agreement', argv, []);
  const byId = new Map(loadCases(join(__dirname, '..', 'cases')).map((c) => [c.id, c]));
  const { pairs } = JSON.parse(readFileSync(input, 'utf8')) as { readonly pairs: ReadonlyArray<HitLabel> };
  const labelled = pairs.map((p, i) => ({ ...p, n: i + 1 })).filter((p) => p.person !== null);
  for (const p of labelled) {
    if (!VERDICTS.includes(p.person as Verdict)) throw new Error(`pair ${p.n}: person must be ${VERDICTS.join(', ')} or null`);
    if (!byId.get(p.caseId)?.bugs.some((b) => b.id === p.bugId)) throw new Error(`pair ${p.n}: no bug ${p.bugId} in case ${p.caseId}`);
  }
  console.log(`${labelled.length} of ${pairs.length} pairs labelled by a person.`);
  if (!labelled.length) return 0;
  let failed = 0;
  // Two entries with the same judge would only ask twice.
  const judges = new Map(models.map(({ decision }) => [`${decision.provider}/${decision.model}`, decision]));
  for (const [name, decision] of judges) {
    const blank = { run: 0, status: 'ok' as const, proposed: [], uncertain: [], ms: 0, llmCalls: 0, tokens: { llmIn: 0, llmOut: 0, decisionIn: 0 } };
    const { observations, errors } = await checkHits(createDecisionClient(decision.provider, config(decision, process.env)), [...byId.values()],
      labelled.map((p) => ({ ...blank, caseId: p.caseId, kept: [p.finding] })), { concurrency });
    for (const e of errors) console.error(`  ${e}`);
    failed += errors.length;
    const answered = labelled.flatMap((p, i) => {
      const model = observations[i].kept[0].verdicts?.[p.bugId];
      return model ? [{ ...p, person: p.person as Verdict, model }] : [];
    });
    const { n, agreed, kappa } = agreement(answered.map((p) => [p.person, p.model] as const));
    console.log(`\n${name}: agrees on ${agreed} of ${n}, Cohen's kappa ${kappa === null ? 'not measurable' : kappa.toFixed(2)}`);
    for (const p of answered) if (p.person !== p.model) console.log(`- pair ${p.n} (${p.caseId}): person ${p.person}, model ${p.model}: ${p.finding.title}`);
  }
  return failed ? 1 : 0;
}

interface ReplayArgs {
  dir: string;
  judge: boolean;
  judgeModel?: string;
  contextRadius?: number;
  concurrency: number;
  title: string;
  report?: string;
  out?: string;
}

export function parseReplayArgs(argv: ReadonlyArray<string>): ReplayArgs {
  const args: ReplayArgs = { dir: '', judge: false, concurrency: 3, title: 'AI review benchmark (replayed)' };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Error(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case '--judge': args.judge = true; break;
      case '--judge-model': args.judgeModel = value(); args.judge = true; break;
      case '--context-radius':
        args.contextRadius = Number(value());
        if (!Number.isInteger(args.contextRadius) || args.contextRadius < 0) throw new Error('--context-radius must be a whole number of lines');
        args.judge = true;
        break;
      case '--concurrency':
        args.concurrency = Number(value());
        if (!Number.isInteger(args.concurrency) || args.concurrency < 1) throw new Error('--concurrency must be a positive integer');
        break;
      case '--title': args.title = value(); break;
      case '--report': args.report = value(); break;
      case '--out': args.out = value(); break;
      default:
        if (flag.startsWith('--')) throw new Error(`unknown option ${flag}`);
        if (args.dir) throw new Error('replay takes one log directory');
        args.dir = flag;
    }
  }
  if (!args.dir) throw new Error('replay needs the log directory of a run');
  return args;
}

/** What `replay` reads from a run's meta.json. */
interface RunMeta {
  readonly startedAt?: string;
  readonly gitCommit?: string;
  readonly args: Pick<Args, 'runs' | 'maxFindings'> & {
    /** Above 1 for the staged runs of older checkouts. */
    readonly stages?: number;
  };
  readonly suite: { readonly version: number; readonly hash: string };
  readonly selection: ReturnType<typeof selectionStamp>;
  readonly config: ConfigStamp;
  readonly cases: ReadonlyArray<string>;
  readonly models: ReadonlyArray<ModelEntry>;
}

/** Runs from before variants were all one-shot. */
const modeOf = (meta: RunMeta): string => (meta.config?.variant ?? ONE_SHOT).mode;

async function replayMain(argv: ReadonlyArray<string>): Promise<number> {
  const args = parseReplayArgs(argv);
  if (args.out && args.report && sameFile(args.out, args.report)) throw new Error('--out and --report name the same file');
  for (const [flag, path] of [['--out', args.out], ['--report', args.report]] as const) {
    if (path && ['meta.json', 'results.json', 'report.md'].some((name) => sameFile(path, join(args.dir, name)))) throw new Error(`${flag} would overwrite the saved run; choose another file`);
  }
  const root = join(__dirname, '..');
  const meta = JSON.parse(readFileSync(join(args.dir, 'meta.json'), 'utf8')) as RunMeta;
  const suite = loadSuite(join(root, 'suite.json'));
  assertSuite(suite, readCaseEntries(join(root, 'cases')));
  if (meta.suite.hash !== suite.hash) throw new Error(`suite hash mismatch: the run used ${meta.suite.hash}, this checkout has ${suite.hash}; replay from a checkout with that suite`);
  if ((meta.args.stages ?? 1) > 1) throw new Error('staged runs cannot be replayed: each review depends on the fixes made after the one before');
  if (modeOf(meta) !== AGENTIC.mode) throw new Error(`${modeOf(meta)} runs can no longer be replayed; use a checkout from before the mode was removed`);
  const byId = new Map(loadCases(join(root, 'cases')).map((c) => [c.id, c]));
  const cases = meta.cases.map((id) => {
    const c = byId.get(id);
    if (!c) throw new Error(`the run names a case this checkout does not have: ${id}`);
    return c;
  });
  // Every file is read before any call, so an incomplete log costs nothing.
  const jobs = meta.models.flatMap((entry) => cases.flatMap((c) => Array.from({ length: meta.args.runs }, (_, run) => {
    const file = join(args.dir, runLogFile(entry.name, c.id, run));
    if (!existsSync(file)) throw new Error(`incomplete run: ${file} is missing`);
    return { entry, c, saved: JSON.parse(readFileSync(file, 'utf8')) as SavedRun };
  })));
  // The default is what the run's judge saw, so it is not a change to record.
  const contextRadius = args.contextRadius === CONTEXT_SLICE_RADIUS ? undefined : args.contextRadius;
  const clients = new Map(meta.models.map((entry) => {
    const stamp = meta.config.models.find((m) => m.name === entry.name);
    if (!stamp) throw new Error(`no config stamp for model ${entry.name}`);
    const judge = args.judgeModel ? { ...entry.decision, model: args.judgeModel } : entry.decision;
    // Built only to read their limits: a placeholder key, and no call is made.
    const placeholder = (side: ProviderEntry) => ({ ...config(side, { [side.apiKeyEnv]: 'replay' }) });
    return [entry.name, {
      prompts: AGENTIC_PROMPTS,
      thresholds: stamp.thresholds,
      maxOutputTokens: stamp.maxOutputTokens ?? undefined,
      maxFindings: meta.args.maxFindings,
      contextRadius,
      capabilities: {
        llm: createLlmClient(entry.llm.provider, placeholder(entry.llm)).capabilities,
        decision: createDecisionClient(judge.provider, placeholder(judge)).capabilities,
      },
      ...(args.judge ? { judge: createDecisionClient(judge.provider, config(judge, process.env)) } : {}),
    }];
  }));
  // A large case stores only the files with bugs, so the rest are read from its repository again.
  const repoRoot = join(root, '..', '..');
  const readers = new Map(cases.filter((c) => c.large).map((c) => [c.id, readFrom(openRepo(c, repoRoot, caseCache(repoRoot)))]));
  const settled = await runPool(jobs, args.concurrency, async ({ entry, c, saved }) => {
    const r = await replayRun(c, saved, { ...(clients.get(entry.name) as NonNullable<ReturnType<typeof clients.get>>), readFile: readers.get(c.id) });
    if (args.judge) console.error(`  ${c.id} run ${saved.observation.run + 1}: ${r.observation.status}, kept ${r.observation.kept.length} (was ${saved.observation.kept.length})`);
    return r;
  });
  const failed = settled.find((s) => !s.ok);
  if (failed && !failed.ok) throw failed.error;
  const replayed = settled.map((s) => (s as { ok: true; value: Awaited<ReturnType<typeof replayRun>> }).value);
  const changedRequests = replayed.reduce((n, r) => n + r.changedRequests, 0);
  const results = meta.models.map((entry) => {
    const observations = replayed.filter((_, i) => jobs[i].entry === entry).map((r) => r.observation);
    return { model: entry.name, score: scoreModel(entry.name, cases, observations), observations };
  });
  const configValue: ConfigStamp = {
    ...meta.config,
    ...(args.judge ? { promptHash: promptHash(contextRadius) } : {}),
    ...(args.judgeModel || contextRadius !== undefined ? { hash: derivedHash(meta.config.hash, { judgeModel: args.judgeModel, contextRadius }) } : {}),
    models: meta.config.models.map((m) => {
      const observations = results.find((r) => r.model === m.name)?.observations ?? [];
      return { ...m, decision: { ...m.decision, model: args.judgeModel ?? m.decision.model, resolved: resolvedFrom(observations).decision } };
    }),
  };
  const replayedFrom = { startedAt: meta.startedAt ?? null, gitCommit: meta.gitCommit ?? null, promptHash: meta.config.promptHash ?? null, judge: args.judge ? 'live' as const : 'recorded' as const, ...(contextRadius === undefined ? {} : { contextRadius }), changedRequests };
  const git = gitState(root);
  const stamp = { schemaVersion: SCHEMA_VERSION, graderVersion: GRADER_VERSION, suite: meta.suite, selection: meta.selection, config: configValue, ...git };
  const notes = [
    `Replayed from the run started ${meta.startedAt ?? 'at an unknown time'} at commit ${meta.gitCommit ?? 'unknown'}. Proposals and triage are the saved ones; the judge ${args.judge ? 'was called again' : 'answers are too, and no provider was called'}. Times are the saved run's.`,
    ...(contextRadius === undefined ? [] : [`The judge saw ${contextRadius} lines either side of each finding, not ${CONTEXT_SLICE_RADIUS}.`]),
    ...(changedRequests ? [`**Warning:** this checkout words ${changedRequests} triage or proposer requests differently. Their saved replies were used, so this does not measure that change.`] : []),
  ];
  const report = renderReport({ title: args.title, runs: meta.args.runs, cases, scores: results.map((r) => r.score), violations: [], gated: false, notes, stamp });
  if (args.report) writeFileSync(args.report, report + '\n'); else console.log(report);
  if (args.out) writeFileSync(args.out, JSON.stringify({ ...stamp, generatedAt: new Date().toISOString(), replayedFrom, runs: meta.args.runs, cases: meta.cases, results, violations: [] }, null, 2) + '\n');
  return 0;
}

interface InspectArgs {
  dirs: string[];
  case?: string;
  run: number;
  model?: string;
  full: boolean;
  out?: string;
}

export function parseInspectArgs(argv: ReadonlyArray<string>): InspectArgs {
  const args: InspectArgs = { dirs: [], run: 1, full: false };
  let trialOnly: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Error(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case '--case': args.case = value(); break;
      case '--run':
        args.run = Number(value());
        if (!Number.isInteger(args.run) || args.run < 1) throw new Error('--run must be a positive integer');
        trialOnly = flag;
        break;
      case '--full': args.full = true; trialOnly = flag; break;
      case '--model': args.model = value(); break;
      case '--out': args.out = value(); break;
      default:
        if (flag.startsWith('--')) throw new Error(`unknown option ${flag}`);
        args.dirs.push(flag);
    }
  }
  if (!args.dirs.length) throw new Error('inspect needs the log directory of a run');
  if (new Set(args.dirs.map((d) => resolve(d))).size !== args.dirs.length) throw new Error('the same log directory is given twice');
  if (args.case && args.dirs.length > 1) throw new Error('--case takes one log directory');
  if (trialOnly && !args.case) throw new Error(`${trialOnly} needs --case`);
  return args;
}

/** Reads logs only: works on unfinished runs too. */
function inspectMain(argv: ReadonlyArray<string>): number {
  const args = parseInspectArgs(argv);
  const root = join(__dirname, '..');
  const metas = args.dirs.map((dir) => ({ dir, meta: JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as RunMeta }));
  const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as SavedRun;
  if (args.out && args.dirs.some((dir) => resolve(args.out as string).startsWith(resolve(dir) + sep))) throw new Error('--out would write into the saved run; choose another file');
  const models = [...new Set(metas.flatMap(({ meta }) => meta.models.map((m) => m.name)))];
  if (args.model && !models.includes(args.model)) throw new Error(`no model ${args.model} in these logs; they have ${models.join(', ')}`);
  const wanted = args.model ? [args.model] : models;
  let text: string;
  if (args.case) {
    const id = args.case;
    const found = wanted.flatMap((model) => {
      const file = join(args.dirs[0], runLogFile(model, id, args.run - 1));
      return existsSync(file) ? [renderTrial({ model, saved: read(file) }, { full: args.full })] : [];
    });
    if (!found.length) throw new Error(`no log of ${id} run ${args.run} in ${args.dirs[0]}`);
    text = found.join('\n\n');
  } else {
    const modes = [...new Set(metas.map(({ meta }) => modeOf(meta)))];
    if (modes.length > 1) throw new Error(`these runs mix review modes (${modes.join(', ')}); inspect them separately`);
    const trials: Trial[] = metas.flatMap(({ dir, meta }) => meta.models.filter((m) => wanted.includes(m.name)).flatMap(({ name: model }) => {
      const at = join(dir, runLogDir(model));
      return existsSync(at) ? readdirSync(at).filter((f) => f.endsWith('.json')).sort().map((f) => ({ model, saved: read(join(at, f)), ...(args.dirs.length > 1 ? { source: basename(resolve(dir)) } : {}) })) : [];
    }));
    if (!trials.length) throw new Error('these logs hold no finished review');
    // Known bugs come from this checkout, so another suite's would be graded wrongly.
    const suite = loadSuite(join(root, 'suite.json'));
    const same = metas.every(({ meta }) => meta.suite.hash === suite.hash) && metas.every(({ meta }) => (meta.args.stages ?? 1) === 1);
    const cases = same ? new Map(loadCases(join(root, 'cases')).map((c) => [c.id, c])) : new Map<string, EvalCase>();
    text = renderSummary(trials, cases) + (same ? '' : '\nNo bug tables: these runs were staged or used another version of the suite.\n');
  }
  if (args.out) writeFileSync(args.out, text + '\n'); else console.log(text);
  return 0;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] === 'regrade') return regradeMain(argv.slice(1));
  if (argv[0] === 'confirm') return confirmMain(argv.slice(1));
  if (argv[0] === 'agreement') return agreementMain(argv.slice(1));
  if (argv[0] === 'replay') return replayMain(argv.slice(1));
  if (argv[0] === 'inspect') return inspectMain(argv.slice(1));
  if (argv[0] === 'compare') return compareMain(argv.slice(1));
  if (argv[0] === 'baseline') return baselineMain(argv.slice(1));
  if (argv[0] === 'metrics') return metricsMain(argv.slice(1));
  const args = parseArgs(argv);
  const matrix = parseMatrix(JSON.parse(readFileSync(args.models, 'utf8')));
  const models = args.only.length ? matrix.models.filter((m) => args.only.includes(m.name)) : matrix.models;
  const unknown = args.only.filter((n) => !matrix.models.some((m) => m.name === n));
  if (unknown.length) throw new Error(`unknown model(s): ${unknown.join(', ')}`);
  const casesDir = join(__dirname, '..', 'cases');
  const suite = loadSuite(join(__dirname, '..', 'suite.json'));
  assertSuite(suite, readCaseEntries(casesDir));
  const cases = selectCases(loadCases(casesDir), { cases: args.cases, kind: args.kind });
  if (cases.length === 0) throw new Error('no cases selected');
  const other = models.find((m) => m.llm.provider !== 'openai');
  if (other) throw new Error(`reviews need the openai provider; ${other.name} uses ${other.llm.provider}`);
  // A missing key fails before anything is fetched.
  for (const entry of models) for (const side of [entry.llm, entry.decision]) config(side, process.env);
  // Opened up front, so a missing commit fails before any provider call.
  const root = join(__dirname, '..', '..', '..');
  const repos = new Map(cases.map((c) => [c.id, openRepo(c, root, caseCache(root))]));
  const results: Array<{ model: string; score: ModelScore; hitCheck: HitCheck; observations: RunObservation[]; }> = [];
  const violations: GateViolation[] = [];
  const startedAt = new Date().toISOString();
  // Where the benchmark code lives, not where it was started from.
  const git = gitState(join(__dirname, '..'));
  const suiteStamp = { version: suite.version, hash: suite.hash };
  const selection = selectionStamp(args, cases.map((c) => c.id));
  const configInput = { label: args.label, models: models as ReadonlyArray<ModelEntry>, runs: args.runs, maxFindings: args.maxFindings };
  const meta = (config: ConfigStamp) => ({
    schemaVersion: SCHEMA_VERSION,
    graderVersion: GRADER_VERSION,
    startedAt,
    args,
    suite: suiteStamp,
    selection,
    config,
    ...git,
    cases: cases.map((c) => c.id),
    models, // holds key env var names, never keys
  });
  const log = createRunLog(args.logDir ?? join(__dirname, '..', 'logs', startedAt.replace(/[:.]/g, '-')), meta(configStamp(configInput)));
  const progress = (m: string) => {
    console.error(m);
    log.line(m);
  };
  console.error(`logging to ${log.dir}`);
  for (const entry of models as ModelEntry[]) {
    progress(`== ${entry.name}: ${cases.length} cases x ${args.runs} runs`);
    const llm = createLlmClient(entry.llm.provider, config(entry.llm, process.env));
    const decisions = createDecisionClient(entry.decision.provider, config(entry.decision, process.env));
    const { apiKey, baseUrl, timeoutMs } = config(entry.llm, process.env);
    const lookup = { apiKey, baseUrl, model: entry.llm.model, timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS, reasoningEffort: entry.llm.options?.reasoningEffort as string | undefined };
    const reviewed = await runCases(cases, (c) => {
      const repo = repos.get(c.id) as RepoView;
      return { ...agenticClients(llm, lookup, repo, decisions.capabilities.maxInputTokens), decisions, readFile: readFrom(repo) };
    }, {
      runs: args.runs,
      concurrency: args.concurrency,
      thresholds: entry.thresholds,
      maxOutputTokens: entry.maxOutputTokens,
      maxFindings: args.maxFindings,
      log: (m) => progress(`  ${m}`),
      onRun: (o, calls) => log.run(entry.name, o, calls),
    });
    // Failed calls only leave hits unchecked: the reviews are paid for by now.
    const { observations, calls, errors } = await checkHits(decisions, cases, reviewed, { concurrency: args.concurrency });
    progress(`hit check: ${calls} calls, ${errors.length} failed`);
    for (const e of errors) progress(`  ${e}`);
    const score = scoreModel(entry.name, cases, observations);
    results.push({ model: entry.name, score, hitCheck: hitCheckStamp(entry.decision.provider, entry.decision.model), observations });
    if (args.gate) violations.push(...checkGate(entry, score));
  }

  // A provider may answer with a concrete model id where the matrix holds a
  // `-latest` alias; record those so two runs are comparable.
  const resolved: ResolvedModels = Object.fromEntries(
    results.map((r) => [r.model, resolvedFrom(r.observations)]),
  );
  const configStampValue = configStamp(configInput, resolved);
  log.file('meta.json', JSON.stringify(meta(configStampValue), null, 2) + '\n');
  const report = renderReport({
    title: args.maxFindings ? `${args.title} (at most ${args.maxFindings} findings per review)` : args.title,
    runs: args.runs,
    cases,
    scores: results.map((r) => r.score),
    violations,
    gated: args.gate,
    stamp: { schemaVersion: SCHEMA_VERSION, graderVersion: GRADER_VERSION, suite: suiteStamp, selection, config: configStampValue, ...git },
  });
  log.file('report.md', report + '\n');
  if (args.report) writeFileSync(args.report, report + '\n'); else console.log(report);
  const json = JSON.stringify({ schemaVersion: SCHEMA_VERSION, graderVersion: GRADER_VERSION, generatedAt: new Date().toISOString(), suite: suiteStamp, selection, config: configStampValue, ...git, runs: args.runs, cases: cases.map((c) => c.id), results, violations }, null, 2) + '\n';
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
