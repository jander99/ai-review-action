/**
 * Benchmark CLI. Runs every model in the matrix over the cases and writes a JSON
 * result and a markdown report. With --gate, exits 1 if any gate fails.
 *
 *   yarn nx run benchmark:benchmark -- --runs 3 --report report.md --out results.json [--gate]
 *
 * Options: --models <file>, --model <name,...>, --tier <name>, --cases <id-substring>,
 * --kind <mined|seeded|clean>, --runs <n>, --concurrency <n>, --title <text>,
 * --staged, --stages <n>, --fix <reported|none>, --max-findings <n>,
 * --mode <one-shot|lookup-pi> (lookup-pi: the action's agentic review).
 *
 * Judge stability runs after each model's reviews: --stability-runs <n> (default 3),
 * --stability-pool <n> (3), --stability-max-retries <n> (10),
 * --no-stability to skip it.
 *
 *   yarn nx run benchmark:benchmark -- regrade <results.json> [--report <file>] [--out <file>]
 *
 * Rescores a saved run without any provider call. Also --title, --allow-unhashed,
 * --thresholds keep=0.6,drop=0.3,severity=0.5 (any of them).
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
 *   yarn nx run benchmark:benchmark -- agreement <labels.json> [--models <file>] [--model <name,...>] [--out <file>]
 *
 * Grades hand-labelled (finding, bug) pairs and prints Cohen's kappa against
 * the person's labels. It calls the grader, so it needs the decision key.
 *
 * Compares two saved runs offline. Exits 1 for a failed gate, 2 for a refusal.
 *
 *   yarn nx run benchmark:benchmark -- baseline write <results.json> --out <file>
 *   yarn nx run benchmark:benchmark -- baseline pool <results.json> <results.json>... --out <file>
 *   yarn nx run benchmark:benchmark -- baseline check [<baseline.json>...] --runs <n>
 *
 * Without a file, checks every baseline a release needs.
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
import { externalReports, loadExternalCases, readExternalManifest } from './external';
import { ledgerKey, ledgerRows, type LedgerRow } from './ledger';
import { AXES, historyReport, historyRuns, paretoChart, paretoProfiles, paretoReport, type AxisName, type Prices } from './pareto';
import { agreementReport, CONFIRM_PROMPT_VERSION, confirmationMetrics, confirmationPairs, gradeHits, hitPair, verdictKey, type ConfirmationResult, type GraderId, type Verdict, type VerdictCache } from './confirm';
import { assertBaselineCurrent, baselineFile, poolResults, RELEASE_SUITES, slimResults, suiteOf } from './baseline';
import { compareRuns, renderComparison } from './compare';
import { checkGate, checkStabilityGate, parseMatrix, type GateViolation, type ModelEntry, type ProviderEntry } from './config';
import { renderSummary, renderTrial, type Trial } from './inspect';
import { regrade, type SavedResults } from './regrade';
import { replayRun, type SavedRun } from './replay';
import { renderReport } from './report';
import { runCases } from './run';
import { agenticClients, type RepoView } from '@jander99/ai-review-agentic-review';
import { openRepo } from './repo-view';
import { MAX_STAGES, runTrajectories, type FixerMode } from './stage';
import { GRADER_VERSION, scoreModel, scoreStaged } from './score';
import { createRunLog, runLogDir, runLogFile } from './log';
import { assertSuite, loadSuite, readCaseEntries, selectCases } from './suite';
import { SCHEMA_VERSION, configStamp, derivedHash, gitState, promptHash, resolvedFrom, selectionStamp, type ConfigStamp, type ResolvedModels, type ReviewMode } from './stamp';
import { judgeCalls, loadStabilityFixtures, measureStability, readStabilityEntries, stabilityFixturesDir, type ModelStability, type StabilityResult } from './stability';
import { DEFAULT_THRESHOLDS, type PolicyThresholds } from '@jander99/ai-review-review-contract';
import { CONTEXT_SLICE_RADIUS, runPool } from '@jander99/ai-review-review-pipeline';
import type { EvalCase, Finding, ModelScore, RunObservation, StagedScore, TrajectoryObservation } from './types';

interface Args {
  models: string;
  only: string[];
  tier?: string;
  cases?: string;
  kind?: string;
  /** Directory of generated external cases (see scripts/import-reviewbench.cjs). */
  external?: string;
  runs: number;
  concurrency: number;
  stages: number;
  fix: FixerMode;
  maxFindings?: number;
  out?: string;
  report?: string;
  gate: boolean;
  title: string;
  label?: string;
  mode: ReviewMode;
  logDir?: string;
  /** Judge repeats per finding; undefined picks the default for the tier. */
  stabilityRuns?: number;
  stability: boolean;
  stabilityPool: number;
  stabilityMaxRetries: number;
  /** Grade each location hit: does the finding describe the bug? */
  confirm: boolean;
}

/** Decision adapters that read `options.maxRetries`; the others keep their own policy. */
const RETRY_PROVIDERS = ['systemone', 'google'];

/** Repeats per finding when --stability-runs is not given. */
export const stabilityRunsFor = (args: Pick<Args, 'stabilityRuns'>): number => args.stabilityRuns ?? 3;

export function parseArgs(argv: ReadonlyArray<string>): Args {
  const root = join(__dirname, '..');
  const args: Args = { models: join(root, 'models.json'), only: [], runs: 3, concurrency: 3, stages: 1, fix: 'reported', gate: false, title: 'AI review benchmark', stability: true, stabilityPool: 3, stabilityMaxRetries: 10, confirm: false, mode: 'one-shot' };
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
      case '--tier': args.tier = value(); break;
      case '--cases': args.cases = value(); break;
      case '--kind': args.kind = value(); break;
      case '--external': args.external = value(); break;
      case '--runs': args.runs = int(); break;
      case '--concurrency': args.concurrency = int(); break;
      case '--staged': args.stages = MAX_STAGES; break;
      case '--stages':
        args.stages = int();
        if (args.stages > MAX_STAGES) throw new Error(`--stages is capped at ${MAX_STAGES}`);
        break;
      case '--max-findings': args.maxFindings = int(); break;
      case '--stability-runs': args.stabilityRuns = int(); break;
      case '--stability-pool': args.stabilityPool = int(); break;
      case '--stability-max-retries': args.stabilityMaxRetries = int(); break;
      case '--no-stability': args.stability = false; break;
      case '--confirm': args.confirm = true; break;
      case '--label': args.label = value(); break;
      case '--mode': {
        const v = value();
        if (v !== 'one-shot' && v !== 'lookup-pi') throw new Error('--mode must be one-shot or lookup-pi');
        args.mode = v;
        break;
      }
      case '--fix': {
        const v = value();
        if (v !== 'reported' && v !== 'none') throw new Error('--fix must be reported or none');
        args.fix = v;
        break;
      }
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
  assertSuite(suite, readCaseEntries(casesDir), readStabilityEntries(stabilityFixturesDir(join(__dirname, '..'))));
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
 * `baseline pool <results>... --out <file>` trims several runs of one config into one;
 * `baseline check <file> --runs <n>` makes no calls and refuses a baseline
 * `compare` would not accept for a release run in this checkout.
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
  if (!(sub === 'check' || (pool ? inputs.length > 1 : sub === 'write' && inputs.length === 1))) {
    throw new Error('usage: baseline write <results.json> --out <file> | baseline pool <results.json> <results.json>... --out <file> | baseline check [<baseline.json>...] --runs <n>');
  }
  const allowed = sub === 'check' ? ['--runs'] : ['--out'];
  for (const flag of flags.keys()) if (!allowed.includes(flag)) throw new Error(`unknown option ${flag}`);
  const read = (path: string): SavedResults => {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as SavedResults;
    } catch (err) {
      throw Object.assign(new Error(`cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`), { cause: err });
    }
  };
  if (sub !== 'check') {
    const out = flags.get('--out');
    if (!out) throw new Error(`baseline ${sub} needs --out`);
    if (inputs.some((input) => sameFile(out, input))) throw new Error('--out would overwrite the input; choose another file');
    const saved = inputs.map(read);
    writeFileSync(out, JSON.stringify(pool ? poolResults(saved) : slimResults(saved[0])) + '\n');
    return 0;
  }
  const runs = flags.get('--runs');
  if (!runs || !/^[1-9][0-9]*$/.test(runs)) throw new Error('baseline check needs --runs <positive integer>');
  const root = join(__dirname, '..');
  const suite = loadSuite(join(root, 'suite.json'));
  assertSuite(suite, readCaseEntries(join(root, 'cases')), readStabilityEntries(stabilityFixturesDir(root)));
  const { models } = parseMatrix(JSON.parse(readFileSync(join(root, 'models.json'), 'utf8')));
  const names = RELEASE_SUITES.map((s) => `${s.mode} ${s.tier}`);
  const jobs = inputs.length
    ? inputs.map((path) => ({ path, wanted: undefined }))
    : RELEASE_SUITES.map((wanted) => ({ path: join(root, baselineFile(wanted)), wanted }));
  // Every file is checked, so one attempt names all that must be replaced.
  const problems = jobs.flatMap(({ path, wanted }) => {
    try {
      const saved = read(path);
      const of = suiteOf(saved);
      const target = wanted ?? RELEASE_SUITES.find((s) => s.mode === of.mode && s.tier === of.tier);
      if (!target) throw new Error(`a release has no ${of.mode} ${of.tier ?? 'untiered'} suite; it runs ${names.join(', ')}`);
      assertBaselineCurrent(saved, suite, Number(runs), models.map((m) => m.name), target);
      console.log(`${path}: ok, ${target.mode} ${target.tier}, ${saved.runs} runs per case`);
      return [];
    } catch (err) {
      return [`${path}: ${err instanceof Error ? err.message : String(err)}`];
    }
  });
  if (problems.length) throw new Error(problems.join('\n'));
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
  assertSuite(suite, readCaseEntries(casesDir), readStabilityEntries(stabilityFixturesDir(join(__dirname, '..'))));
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
  assertSuite(suite, readCaseEntries(casesDir), readStabilityEntries(stabilityFixturesDir(join(__dirname, '..'))));
  const read = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as SavedResults;
  const result = compareRuns(read(inputs[0]), read(inputs[1]), loadCases(casesDir), suite, seed);
  if (out) writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  // Wait for the full report to flush even when stdout is piped.
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(renderComparison(result) + '\n', (err) => err ? reject(err) : resolve());
  });
  return result.gateFailed ? 1 : 0;
}

/**
 * Grade every location hit with the entry's decision model. Failures are kept
 * and reported; a missing verdict never counts as a confirmed or denied hit.
 */
async function confirmHits(
  decisions: ReturnType<typeof createDecisionClient>,
  entry: ModelEntry,
  cases: ReadonlyArray<EvalCase>,
  observations: ReadonlyArray<RunObservation>,
  args: Pick<Args, 'concurrency'>,
  progress: (m: string) => void,
): Promise<ConfirmationResult> {
  const grader: GraderId = { provider: entry.decision.provider, model: entry.decision.model, promptVersion: CONFIRM_PROMPT_VERSION };
  const pairs = confirmationPairs(cases, observations);
  const outcome = await gradeHits(decisions, grader, pairs, {}, {
    concurrency: args.concurrency,
    log: (m) => progress(`  ${m}`),
  });
  for (const f of outcome.failures) progress(`  warning: grader failed for ${f.caseId}/${f.bugId}: ${f.message}`);
  return { grader, verdicts: outcome.verdicts, failures: outcome.failures, metrics: confirmationMetrics(cases, observations, grader, outcome.verdicts) };
}

interface LabelsFile {
  readonly pairs: ReadonlyArray<{ readonly caseId: string; readonly bugId: string; readonly finding: Finding; readonly person?: Verdict | null }>;
  readonly verdicts?: VerdictCache;
}

/**
 * Grade the hand-labelled pairs and compare with the person's labels. The
 * verdicts are written back with --out, so a later run makes no calls.
 */
async function agreementMain(argv: ReadonlyArray<string>): Promise<number> {
  let input = '';
  let out: string | undefined;
  let modelsFile = join(__dirname, '..', 'models.json');
  const only: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (!v) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === '--out') out = value();
    else if (arg === '--models') modelsFile = value();
    else if (arg === '--model') only.push(...value().split(',').map((s) => s.trim()).filter(Boolean));
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (input) throw new Error('agreement takes one labels file');
    else input = arg;
  }
  if (!input) throw new Error('agreement needs a labels file');
  // Unlike regrade and compare, --out may name the input: the write keeps
  // every pair and person label and only adds the grader verdicts.
  const labels = JSON.parse(readFileSync(input, 'utf8')) as LabelsFile;
  if (!Array.isArray(labels.pairs) || labels.pairs.length === 0) throw new Error('labels file needs a nonempty "pairs" array');
  const cases = loadCases(join(__dirname, '..', 'cases'));
  const byId = new Map(cases.map((c) => [c.id, c]));
  const pairs = labels.pairs.map((p, i) => {
    const c = byId.get(p.caseId);
    if (!c) throw new Error(`pairs[${i}]: unknown case ${p.caseId}`);
    const bug = c.bugs.find((b) => b.id === p.bugId);
    if (!bug) throw new Error(`pairs[${i}]: case ${p.caseId} has no bug ${p.bugId}`);
    if (p.finding?.file !== bug.file) throw new Error(`pairs[${i}]: the finding is in ${p.finding?.file}, the bug in ${bug.file}`);
    return hitPair(c, bug, p.finding);
  });
  const matrix = parseMatrix(JSON.parse(readFileSync(modelsFile, 'utf8')));
  const models = only.length ? matrix.models.filter((m) => only.includes(m.name)) : matrix.models;
  const unknown = only.filter((n) => !matrix.models.some((m) => m.name === n));
  if (unknown.length) throw new Error(`unknown model(s): ${unknown.join(', ')}`);

  const verdicts: Record<string, Verdict> = { ...labels.verdicts };
  const rows: string[] = [];
  for (const entry of models as ModelEntry[]) {
    const grader: GraderId = { provider: entry.decision.provider, model: entry.decision.model, promptVersion: CONFIRM_PROMPT_VERSION };
    const decisions = createDecisionClient(entry.decision.provider, config(entry.decision, process.env));
    const outcome = await gradeHits(decisions, grader, pairs, verdicts, { concurrency: 3, log: (m) => console.error(`  ${m}`) });
    Object.assign(verdicts, outcome.verdicts);
    const report = agreementReport(pairs.map((pair, i) => ({ person: labels.pairs[i].person ?? null, grader: verdicts[verdictKey(grader, pair)] })));
    const pct = (v: number | null) => (v === null ? '–' : `${Math.round(v * 100)}%`);
    rows.push(`| ${entry.name} | ${report.n} | ${report.unlabelled} | ${report.ungraded} | ${pct(report.agreement)} | ${report.kappa === null ? '–' : (Math.round(report.kappa * 100) / 100).toString()} | ${outcome.failures.length} |`);
  }
  console.log([
    '| Model | Labelled | Unlabelled | Ungraded | Agreement | Kappa | Grader errors |',
    '|---|---|---|---|---|---|---|',
    ...rows,
    '',
    'Kappa needs pairs labelled by both a person and the grader. Fill `person` in the labels file with describes, other or unsure.',
  ].join('\n'));
  if (out) writeFileSync(out, JSON.stringify({ ...labels, verdicts }, null, 2) + '\n');
  return 0;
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
  readonly args: Pick<Args, 'runs' | 'stages' | 'maxFindings' | 'mode'>;
  readonly suite: { readonly version: number; readonly hash: string };
  readonly selection: ReturnType<typeof selectionStamp>;
  readonly config: ConfigStamp;
  readonly cases: ReadonlyArray<string>;
  readonly models: ReadonlyArray<ModelEntry>;
}

async function replayMain(argv: ReadonlyArray<string>): Promise<number> {
  const args = parseReplayArgs(argv);
  if (args.out && args.report && sameFile(args.out, args.report)) throw new Error('--out and --report name the same file');
  for (const [flag, path] of [['--out', args.out], ['--report', args.report]] as const) {
    if (path && ['meta.json', 'results.json', 'report.md'].some((name) => sameFile(path, join(args.dir, name)))) throw new Error(`${flag} would overwrite the saved run; choose another file`);
  }
  const root = join(__dirname, '..');
  const meta = JSON.parse(readFileSync(join(args.dir, 'meta.json'), 'utf8')) as RunMeta;
  const suite = loadSuite(join(root, 'suite.json'));
  assertSuite(suite, readCaseEntries(join(root, 'cases')), readStabilityEntries(stabilityFixturesDir(root)));
  if (meta.suite.hash !== suite.hash) throw new Error(`suite hash mismatch: the run used ${meta.suite.hash}, this checkout has ${suite.hash}; replay from a checkout with that suite`);
  if (meta.args.stages > 1) throw new Error('staged runs cannot be replayed: each review depends on the fixes made after the one before');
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
  const settled = await runPool(jobs, args.concurrency, async ({ entry, c, saved }) => {
    const r = await replayRun(c, saved, clients.get(entry.name) as NonNullable<ReturnType<typeof clients.get>>);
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
    ...(args.judge ? { promptHash: promptHash(meta.args.mode, contextRadius) } : {}),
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
    const modes = [...new Set(metas.map(({ meta }) => meta.args.mode))];
    if (modes.length > 1) throw new Error(`these runs mix review modes (${modes.join(', ')}); inspect them separately`);
    const trials: Trial[] = metas.flatMap(({ dir, meta }) => meta.models.filter((m) => wanted.includes(m.name)).flatMap(({ name: model }) => {
      const at = join(dir, runLogDir(model));
      return existsSync(at) ? readdirSync(at).filter((f) => f.endsWith('.json')).sort().map((f) => ({ model, saved: read(join(at, f)), ...(args.dirs.length > 1 ? { source: basename(resolve(dir)) } : {}) })) : [];
    }));
    if (!trials.length) throw new Error('these logs hold no finished review');
    // Known bugs come from this checkout, so another suite's would be graded wrongly.
    const suite = loadSuite(join(root, 'suite.json'));
    const same = metas.every(({ meta }) => meta.suite.hash === suite.hash) && metas.every(({ meta }) => !(meta.args.stages > 1));
    const cases = same ? new Map(loadCases(join(root, 'cases')).map((c) => [c.id, c])) : new Map<string, EvalCase>();
    text = renderSummary(trials, cases) + (same ? '' : '\nNo bug tables: these runs were staged or used another version of the suite.\n');
  }
  if (args.out) writeFileSync(args.out, text + '\n'); else console.log(text);
  return 0;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] === 'regrade') return regradeMain(argv.slice(1));
  if (argv[0] === 'replay') return replayMain(argv.slice(1));
  if (argv[0] === 'inspect') return inspectMain(argv.slice(1));
  if (argv[0] === 'compare') return compareMain(argv.slice(1));
  if (argv[0] === 'baseline') return baselineMain(argv.slice(1));
  if (argv[0] === 'metrics') return metricsMain(argv.slice(1));
  if (argv[0] === 'agreement') return agreementMain(argv.slice(1));
  const args = parseArgs(argv);
  const staged = args.stages > 1;
  if (staged && args.gate) throw new Error('--gate is not supported with --stages > 1');
  if (staged && args.confirm) throw new Error('--confirm is not supported with --stages > 1');
  const matrix = parseMatrix(JSON.parse(readFileSync(args.models, 'utf8')));
  const models = args.only.length ? matrix.models.filter((m) => args.only.includes(m.name)) : matrix.models;
  const unknown = args.only.filter((n) => !matrix.models.some((m) => m.name === n));
  if (unknown.length) throw new Error(`unknown model(s): ${unknown.join(', ')}`);
  const casesDir = join(__dirname, '..', 'cases');
  const suite = loadSuite(join(__dirname, '..', 'suite.json'));
  assertSuite(suite, readCaseEntries(casesDir), readStabilityEntries(stabilityFixturesDir(join(__dirname, '..'))));
  const internalCases = selectCases(loadCases(casesDir), suite, { tier: args.tier, cases: args.cases, kind: args.kind });
  let externalCases = args.external && (!args.kind || args.kind === 'external') ? loadExternalCases(args.external, args.cases) : [];
  if (externalCases.length && staged) {
    console.error(`note: ${externalCases.length} external cases have no fixes and are skipped when --stages is above 1`);
    externalCases = [];
  }
  const cases = [...internalCases, ...externalCases];
  if (cases.length === 0) throw new Error('no cases selected');
  const externalIds = new Set(externalCases.map((c) => c.id));
  const agentic = args.mode !== 'one-shot';
  if (agentic) {
    if (staged) throw new Error('--mode lookup-pi does not run staged');
    if (externalCases.length) throw new Error('--mode lookup-pi cannot run external cases: they name no commit to read');
    const other = models.find((m) => m.llm.provider !== 'openai');
    if (other) throw new Error(`--mode lookup-pi needs the openai provider; ${other.name} uses ${other.llm.provider}`);
  }
  // Opened up front, so a missing commit fails before any provider call.
  const root = join(__dirname, '..', '..', '..');
  const repos = agentic ? new Map(cases.map((c) => [c.id, openRepo(c, root, process.env.CASE_REPO_CACHE || join(root, '.cache', 'case-repos'))])) : undefined;
  const externalManifests = args.external && externalCases.length ? readExternalManifest(args.external) : {};
  if (externalCases.length) console.error(`external: ${externalCases.length} cases, never gated; ${args.gate ? 'the gate sees only the internal cases' : ''}`.trim());

  const stabilityRuns = args.stability ? stabilityRunsFor(args) : undefined;
  const fixtures = stabilityRuns ? loadStabilityFixtures(stabilityFixturesDir(join(__dirname, '..'))) : [];
  const results: Array<{ model: string; score: ModelScore; observations: RunObservation[]; staged?: StagedScore; trajectories?: TrajectoryObservation[]; stability?: StabilityResult; confirmation?: ConfirmationResult; externalObservations?: RunObservation[]; externalConfirmation?: Record<string, { grader: GraderId; metrics: ConfirmationResult['metrics'] }> }> = [];
  const stabilityReports: ModelStability[] = [];
  const confirmationReports: Array<{ model: string; grader: GraderId; metrics: ConfirmationResult['metrics'] }> = [];
  const stagedScores: StagedScore[] = [];
  const violations: GateViolation[] = [];
  const startedAt = new Date().toISOString();
  // Where the benchmark code lives, not where it was started from.
  const git = gitState(join(__dirname, '..'));
  const suiteStamp = { version: suite.version, hash: suite.hash };
  const selection = selectionStamp(args, internalCases.map((c) => c.id));
  const configInput = { mode: args.mode, label: args.label, models: models as ReadonlyArray<ModelEntry>, runs: args.runs, stages: args.stages, fix: args.fix, maxFindings: args.maxFindings, stabilityRuns };
  const meta = (config: ConfigStamp) => ({
    externalManifests,
    schemaVersion: SCHEMA_VERSION,
    graderVersion: GRADER_VERSION,
    startedAt,
    args,
    suite: suiteStamp,
    selection,
    config,
    ...git,
    cases: internalCases.map((c) => c.id),
    externalCases: externalCases.map((c) => c.id),
    models, // holds key env var names, never keys
  });
  const log = createRunLog(args.logDir ?? join(__dirname, '..', 'logs', startedAt.replace(/[:.]/g, '-')), meta(configStamp(configInput)));
  const progress = (m: string) => {
    console.error(m);
    log.line(m);
  };
  console.error(`logging to ${log.dir}`);
  if (stabilityRuns) {
    const per = judgeCalls(fixtures, stabilityRuns);
    const findings = fixtures.reduce((n, f) => n + f.findings.length, 0);
    progress(`judge stability: ${per} judge calls per model (${findings} findings x ${stabilityRuns} repeats), ${per * models.length} in all, after the reviews; --no-stability skips it`);
  }
  for (const entry of models as ModelEntry[]) {
    progress(`== ${entry.name}: ${cases.length} cases x ${args.runs} runs${staged ? ` x up to ${args.stages} stages (fix ${args.fix})` : ''}`);
    const llm = createLlmClient(entry.llm.provider, config(entry.llm, process.env));
    const decisions = createDecisionClient(entry.decision.provider, config(entry.decision, process.env));
    if (staged) {
      const trajectories = await runTrajectories(cases, { llm, decisions }, {
        runs: args.runs,
        concurrency: args.concurrency,
        maxStages: args.stages,
        fix: args.fix,
        thresholds: entry.thresholds,
        maxOutputTokens: entry.maxOutputTokens,
        maxFindings: args.maxFindings,
        log: (m) => progress(`  ${m}`),
        onStage: (caseId, s, calls) => log.run(entry.name, { ...s.observation, caseId: `${caseId}@${s.stage}` }, calls),
      });
      const score = scoreStaged(entry.name, internalCases, trajectories);
      stagedScores.push(score);
      const stage0 = trajectories.flatMap((t) => (t.stages[0] ? [t.stages[0].observation] : []));
      results.push({ model: entry.name, score: scoreModel(entry.name, internalCases, stage0), observations: stage0, staged: score, trajectories });
      continue;
    }
    const { apiKey, baseUrl, timeoutMs } = config(entry.llm, process.env);
    const lookup = { apiKey, baseUrl, model: entry.llm.model, timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS, reasoningEffort: entry.llm.options?.reasoningEffort as string | undefined };
    const observations = await runCases(cases, { llm, decisions }, {
      ...(repos ? { clientsFor: (c: EvalCase) => ({ ...agenticClients(llm, lookup, repos.get(c.id) as RepoView, decisions.capabilities.maxInputTokens), decisions }) } : {}),
      runs: args.runs,
      concurrency: args.concurrency,
      thresholds: entry.thresholds,
      maxOutputTokens: entry.maxOutputTokens,
      maxFindings: args.maxFindings,
      log: (m) => progress(`  ${m}`),
      onRun: (o, calls) => log.run(entry.name, o, calls),
    });
    // The score and the gate see only the internal cases.
    const score = scoreModel(entry.name, internalCases, observations.filter((o) => !externalIds.has(o.caseId)));
    const confirmation = args.confirm ? await confirmHits(decisions, entry, internalCases, observations.filter((o) => !externalIds.has(o.caseId)), args, progress) : undefined;
    // The same hit confirmation, per external dataset.
    const externalConfirmation: Record<string, { grader: GraderId; metrics: ConfirmationResult['metrics'] }> = {};
    if (args.confirm) {
      for (const dataset of new Set(externalCases.map((c) => c.dataset ?? 'unknown'))) {
        const mine = externalCases.filter((c) => (c.dataset ?? 'unknown') === dataset);
        const ids = new Set(mine.map((c) => c.id));
        const r = await confirmHits(decisions, entry, mine, observations.filter((o) => ids.has(o.caseId)), args, progress);
        externalConfirmation[dataset] = { grader: r.grader, metrics: r.metrics };
      }
    }
    // Saved results keep the internal observations where compare, regrade and
    // the baseline read them; external ones go under their own key.
    results.push({ model: entry.name, score, observations: observations.filter((o) => !externalIds.has(o.caseId)), ...(externalIds.size ? { externalObservations: observations.filter((o) => externalIds.has(o.caseId)) } : {}), ...(confirmation ? { confirmation } : {}), ...(Object.keys(externalConfirmation).length ? { externalConfirmation } : {}) });
    if (args.gate) violations.push(...checkGate(entry, score));
  }

  // A provider may answer with a concrete model id where the matrix holds a
  // `-latest` alias; record those so two runs are comparable.
  // Staged runs keep later reviews in the trajectories, not in observations.
  const stabilityErrors: string[] = [];
  const emit = (final: boolean): void => {
    const resolved: ResolvedModels = Object.fromEntries(
      results.map((r) => [r.model, resolvedFrom(r.trajectories?.flatMap((t) => t.stages.map((s) => s.observation)) ?? [...r.observations, ...(r.externalObservations ?? [])])]),
    );
    const configStampValue = configStamp(configInput, resolved);
    log.file('meta.json', JSON.stringify(meta(configStampValue), null, 2) + '\n');

    for (const r of results) {
      if (r.confirmation && !confirmationReports.some((x) => x.model === r.model)) confirmationReports.push({ model: r.model, grader: r.confirmation.grader, metrics: r.confirmation.metrics });
    }
    const report = renderReport({ title: args.maxFindings ? `${args.title} (at most ${args.maxFindings} findings per review)` : args.title, runs: args.runs, cases: internalCases, scores: results.map((r) => r.score), violations, ...(externalCases.length ? { external: externalReports(externalCases, externalManifests, results) } : {}), gated: args.gate && (final || !stabilityRuns), notes: [...(final ? [] : ['Partial report: judge stability had not finished, so the gate is not decided.']), ...stabilityErrors.map((e) => `**Warning:** ${e}`)], ...(stabilityReports.length ? { stability: stabilityReports } : {}), ...(confirmationReports.length ? { confirmation: confirmationReports } : {}), stamp: { schemaVersion: SCHEMA_VERSION, graderVersion: GRADER_VERSION, suite: suiteStamp, selection, config: configStampValue, ...git }, ...(staged ? { staged: stagedScores } : {}) });
    log.file('report.md', report + '\n');
    if (args.report) writeFileSync(args.report, report + '\n'); else if (final) console.log(report);
    const json = JSON.stringify({ schemaVersion: SCHEMA_VERSION, graderVersion: GRADER_VERSION, generatedAt: new Date().toISOString(), suite: suiteStamp, selection, config: configStampValue, ...git, runs: args.runs, cases: internalCases.map((c) => c.id), ...(externalCases.length ? { external: { manifests: externalManifests, cases: externalCases.map((c) => c.id) } } : {}), results, violations }, null, 2) + '\n';
    log.file('results.json', json);
    if (args.out) writeFileSync(args.out, json);
  };
  // Write what the reviews found before the long stability step, so a crash
  // or timeout there cannot lose it; the final write adds stability.
  emit(false);
  if (stabilityRuns) {
    for (const entry of models as ModelEntry[]) {
      progress(`== ${entry.name}: judge stability, ${judgeCalls(fixtures, stabilityRuns)} judge calls`);
      // Outside the try: a missing key stops the run here, as in the review loop,
      // and its message is never copied into the report.
      const base = config(entry.decision, process.env);
      try {
        const honored = RETRY_PROVIDERS.includes(entry.decision.provider);
        if (!honored) progress(`  warning: the ${entry.decision.provider} decision adapter ignores --stability-max-retries; its own retry policy applies`);
        const decisions = createDecisionClient(entry.decision.provider, honored ? { ...base, options: { ...base.options, maxRetries: args.stabilityMaxRetries } } : base);
        const stability = await measureStability(decisions, fixtures, {
          runs: stabilityRuns,
          pool: args.stabilityPool,
          thresholds: entry.thresholds ?? DEFAULT_THRESHOLDS,
          log: (m) => progress(`  ${m}`),
        });
        const saved = results.find((r) => r.model === entry.name);
        if (saved) saved.stability = stability;
        stabilityReports.push({ model: entry.name, report: stability.report });
        log.file(`stability/${entry.name.replace(/[^A-Za-z0-9.-]+/g, '_')}.json`, JSON.stringify(stability, null, 2) + '\n');
        progress(`  ${stability.report.calls} judge calls, ${stability.report.failed} failed`);
      } catch (err) {
        const message = `judge stability failed for ${entry.name}: ${err instanceof Error ? err.message : String(err)}`;
        stabilityErrors.push(message);
        progress(`  ${message}`);
      }
      // Keep what the finished models measured if a later one dies.
      emit(false);
    }
  }
  if (args.gate) {
    for (const entry of models as ModelEntry[]) {
      const s = results.find((r) => r.model === entry.name)?.stability;
      violations.push(...checkStabilityGate(entry, s && { runs: s.runsPerFinding, keepDropFlipRate: s.report.keepDropFlipRate, calls: s.report.calls, failed: s.report.failed }));
    }
  }
  emit(true);
  if (stabilityErrors.length > 0) return 2;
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
