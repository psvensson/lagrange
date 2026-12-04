// The installed worker observes each canonical invocation outside the candidate jail.
// Raw observations remain in its private evidence directory.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {CONFIGS} from '../model-tlc-configs.js';
import {mainResultToExitCode} from '../system-contract-utils.js';
import {verifyAlloyBinary} from '../check-alloy-models.js';
import {renderTlcReport, tlcArguments} from '../model-tlc.js';

const INSTALLATION = fileURLToPath(new URL('../../', import.meta.url));
const PACKAGE = 'package.json';
const STATIC = 'static';
const MODELS = 'models';
const GIT = '/usr/bin/git';
const NODE = '/runtime/node';
const JAVA = '/usr/bin/java';
const ZERO = 0;
const PASS = 'pass';
const FAIL = 'failure';
const INVALID = 'invalid-evidence';
const UNAVAILABLE = 'trusted-observer-unavailable';
const INTERRUPTED = 'execution-interrupted';
const PLAN = 'plan.json';
const OBSERVATIONS = 'checks.ndjson';
const OUTPUT = 'test-output';
const LOG_DIRECTORY = 'checks';
const UTF8 = 'utf8';
const CHECKERS = Object.freeze({
  'model:contract-records': 'system-contract-check', 'model:invariants': 'invariant-registry-check',
  'model:decision-tables': 'model-decision-tables', 'model:statecharts': 'model-statecharts',
  'model:owner-traces': 'model-owner-traces', 'model:alloy': 'model-alloy',
});
const ACTIVE = 'model:active-gate';
const TLC = 'model:tlc';
const MODEL_ROOT = 'model:contracts';
const STATIC_ROOT = 'test:static';
const STOPS = Object.freeze(['worker-thermal', 'worker-unavailable', INTERRUPTED]);
const AUDIT_RUNNER = 'scripts/checks/run-static-audits.js';
const MODEL_SUCCESS = 'Model distinguishes converging route from oscillating stall.';
const ID = /^[a-zA-Z0-9][a-zA-Z0-9:-]*$/u;
const SHA = /^[a-f0-9]{40}$/u;
const STATIC_CHAIN = /^node scripts\/checks\/run-static-audits\.js --chain "([^"]+)"$/u;
const NODE_CHECKER = /^node (scripts\/[a-z-]+\.js)$/u;
const MODEL_VIOLATIONS = new Set([12, 13]);
const PRIVATE = 0o600;
const REGULAR_MODE = /^:(?:100644|100755|000000) (?:100644|100755|000000) /u;
const TLC_JAR = path.join(INSTALLATION, 'tools/tla2tools.jar');
const ALLOY_TOOLS = 'tools/alloy-6.2.0';

const WORDS = Object.freeze({chain: ' && ', npm: 'npm run ', modelCheck: 'model:check',
  slash: '/', newline: '\n', nul: '\0', timeout: 'ETIMEDOUT', alloy: 'model:alloy',
  alloyRuntime: 'alloy-runtime:', trustedModule: 'nightly: independent verifier module unavailable',
  auditSummary: 'static-audits summary:', auditPass: '  PASS  ', auditFail: '  FAIL  ',
  auditComplete: 'static-audits: all 1 audits passed'});
const TOOL = Object.freeze({gitOption: '-c', safeDirectory: 'safe.directory=',
  init: ['init', '--quiet', '--template='], at: '-C',
  eval: '--eval', objects: '.git/objects', alternates: '.git/objects/info/alternates',
  checkout: ['checkout', '--quiet', '--detach'], ln: '/bin/ln', symbolic: '-s',
  deps: 'node_modules', mkdir: '/bin/mkdir', parents: '-p',
  head: 'HEAD^{commit}', changes: ['diff', '--no-renames', '--raw', '-z'], env: '/usr/bin/env',
  source: 'LAGRANGE_NIGHTLY_CHECKOUT=', options: 'NODE_OPTIONS=--import=',
  loader: 'scripts/checks/nightly-verifier-modules.js', serial: '--fast-fail',
  base: 'LAGRANGE_CHECK_BASE=', resolve: 'rev-parse', verify: '--verify', parent: '^1',
  chain: '--chain', json: '--json', alloy: 'bin/alloy', alloyEnv: 'ALLOY_BIN=',
  offline: '--no-download', show: 'show', version: '-version'});
// The private checkout borrows only the two immutable object stores. Persist
// their locations for child Git scanners without copying complete lab history.
const LINK_OBJECTS = 'require("node:fs").writeFileSync(process.argv[1],' +
  'process.argv.slice(2).join("\\n")+"\\n",{flag:"wx"})';
const FILE = Object.freeze({create: 'wx', privateDirectory: 0o700, json: '.json', copy: 'subject',
  manifest: ':package.json'});
const STEP = Object.freeze({prepare: 'prepare-checkout', reference: 'installed-reference',
  base: 'static-comparison-base',
  inputs: 'changed-inputs', manifest: 'subject-manifest', java: 'java-version'});
const OUTCOMES = Object.freeze({[PASS]: 'complete', [FAIL]: FAIL, [UNAVAILABLE]: 'outstanding'});
const REASONS = Object.freeze({[PASS]: {[STATIC]: 'validated-static-evidence',
  [MODELS]: 'validated-model-evidence'}, [FAIL]: {[STATIC]: 'observed-static-failure',
  [MODELS]: 'observed-model-failure'}});
const ERROR = 'error';
const SUMMARY_LINES = 3;
const STATE_FIELD = 'state';
const TERMINAL_STATES = [PASS, FAIL, INVALID, UNAVAILABLE, ...STOPS];
const RAW_OBSERVATION = /^[1-9]\d*\.json$/u;
const MODULE_REFUSAL = 78;
const arrayMap = Function.call.bind(Array.prototype.map);
const flatMap = Function.call.bind(Array.prototype.flatMap);
const arrayEvery = Function.call.bind(Array.prototype.every);
const arraySome = Function.call.bind(Array.prototype.some);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const split = Function.call.bind(String.prototype.split);
const startsWith = Function.call.bind(String.prototype.startsWith);
const endsWith = Function.call.bind(String.prototype.endsWith);
const trimEnd = Function.call.bind(String.prototype.trimEnd);
const replace = Function.call.bind(String.prototype.replace);

function recipe(script) {
  return arrayMap(split(script, WORDS.chain), (term) => {
    const id = term.slice(WORDS.npm.length);
    if (!ID.test(id) || term !== WORDS.npm + id) throw new Error(INVALID);
    return id;
  });
}

// Read the reviewed package manifest, never the subject's instructions. Unknown
// commands or future grammar cannot reduce the roster to an empty green phase.
function obligations(phase, scripts) {
  if (phase === STATIC) {
    const match = STATIC_CHAIN.exec(scripts[STATIC_ROOT]);
    if (!match) throw new Error(INVALID);
    return recipe(match[1]);
  }
  if (phase !== MODELS) throw new Error(INVALID);
  return flatMap(flatMap(recipe(scripts[MODEL_ROOT]), (key) => key === WORDS.modelCheck ?
    recipe(scripts[key]) : [key]), (id) => id === TLC ?
    arrayMap(CONFIGS, (cfg) => TLC + WORDS.slash + cfg.mode) : [id]);
}

function result(state, phase) {
  return {outcome: OUTCOMES[state] ?? ERROR, reason: REASONS[state]?.[phase] ?? state};
}

function transport(run) {
  if (run.signal || run.error?.code === WORDS.timeout) return INTERRUPTED;
  if (run.error || !Number.isInteger(run.status)) return INVALID;
  return null;
}

function readManifest(root) {
  return JSON.parse(fs.readFileSync(path.join(root, PACKAGE), UTF8)).scripts;
}

const STATIC_DIAGNOSTICS = Object.freeze({
  'test:metrics': /^Duplication violations:$/mu,
  'audit:file-size': /^(?:Source|Test) oversized-file count \d+ exceeds baseline \d+\.$/mu,
  'lint': /\d+ problems? \(\d+ errors?, \d+ warnings?\)/u,
  'lint:scripts': /\d+ problems? \(\d+ errors?, \d+ warnings?\)/u,
});

function staticResult(run, id) {
  const refused = (stream) => arrayIncludes(split(String(stream), WORDS.newline),
    WORDS.trustedModule);
  if (run.status !== ZERO && (refused(run.stderr) || refused(run.stdout))) return UNAVAILABLE;
  const lines = split(trimEnd(String(run.stdout)), WORDS.newline);
  if (run.status === ZERO && lines.at(-SUMMARY_LINES) === WORDS.auditSummary &&
      lines.at(-2) === WORDS.auditPass + id && lines.at(-1) === WORDS.auditComplete) {
    return PASS;
  }
  const failed = lines.at(-2) === WORDS.auditFail + id;
  if (failed && run.status === 1 && STATIC_DIAGNOSTICS[id]?.test(run.stdout)) return FAIL;
  // A nonzero child can be a missing tool. Retain the diagnostic for attribution.
  return INVALID;
}

function modelRecord(data, id) {
  const files = data?.checkedFiles;
  return data?.label === CHECKERS[id] && Array.isArray(files) && files.length > 0 &&
    arrayEvery(files, (f) => typeof f === 'string') && new Set(files).size === files.length &&
    Array.isArray(data.errors);
}

function modelResult(run, id) {
  let data;
  try {
    data = JSON.parse(run.stdout);
  } catch {
    return INVALID;
  }
  if (!modelRecord(data, id)) return INVALID;
  const missingTool = (error) => startsWith(String(error), WORDS.alloyRuntime);
  if (id === WORDS.alloy && arraySome(data.errors, missingTool)) {
    return UNAVAILABLE;
  }
  if (run.status !== mainResultToExitCode(data)) return INVALID;
  if (data.errors.length) return FAIL;
  if (id === WORDS.alloy && data.reports?.length !== data.checkedFiles.length) return INVALID;
  return PASS;
}

function solverResult(config, run) {
  const executed = {exitCode: run.status, output: String(run.stdout) + String(run.stderr)};
  const {verdict} = renderTlcReport(config, executed);
  if (run.status !== ZERO && !MODEL_VIOLATIONS.has(run.status)) return INVALID;
  if (verdict.converged !== (run.status === ZERO)) return INVALID;
  return verdict.expectationMet ? PASS : FAIL;
}

function setupCopy(ctx) {
  const {sourceRoot, sha, cwd, run} = ctx;
  const setup = [
    [GIT, [...TOOL.init, cwd]],
    [NODE, [TOOL.eval, LINK_OBJECTS, path.join(cwd, TOOL.alternates),
      path.join(sourceRoot, TOOL.objects), path.join(INSTALLATION, TOOL.objects)]],
    [GIT, [TOOL.at, cwd, ...TOOL.checkout, sha]],
    [TOOL.ln, [TOOL.symbolic, path.join(INSTALLATION, TOOL.deps), path.join(cwd, TOOL.deps)]],
    [TOOL.mkdir, [TOOL.parents, path.join(cwd, OUTPUT)]],
  ];
  for (const [command, args] of setup) {
    const observed = run(STEP.prepare, command, args, sourceRoot);
    if (transport(observed)) throw new Error(transport(observed));
    if (observed.status !== ZERO) throw new Error(UNAVAILABLE);
  }
  return verifiedInputs(ctx);
}

function verifiedInputs({sha, cwd, run}) {
  // Observe the difference from the immutable installed program before any
  // subject-owned CLI, repository configuration or dependency can run.
  const allowed = [TOOL.gitOption, TOOL.safeDirectory + replace(INSTALLATION, /\/$/u, '')];
  const installed = run(STEP.reference, GIT, [...allowed, TOOL.at, INSTALLATION,
    TOOL.resolve, TOOL.verify, TOOL.head], cwd);
  if (installed.status !== ZERO || transport(installed)) return false;
  const reference = trimEnd(String(installed.stdout));
  if (!SHA.test(reference)) return false;
  const changed = run(STEP.inputs, GIT, [...TOOL.changes, reference, sha], cwd);
  if (changed.status !== ZERO || transport(changed)) return false;
  const fields = split(String(changed.stdout), WORDS.nul);
  if (fields.pop() !== '' || fields.length % 2 !== 0) return false;
  for (let i = 0; i < fields.length; i += 2) {
    if (!REGULAR_MODE.test(fields[i]) || !safeInput(fields[i + 1])) return false;
  }
  return true;
}

function safeInput(file) {
  // Executable module imports are checked by the installed loader before evaluation.
  // Limit source drift to ordinary data inputs. Configuration, commands, tool and
  // dependency changes require reviewed commissioning of their new definitions.
  if (/\/(?:node_modules|[^/]*config[^/]*|package\.json)(?:\/|$)/iu.test(file)) return false;
  return /^solve\/(quests|specs|epics)\/.+\.(?:json|ndjson|md)$/u.test(file) ||
    /^(src|test)\/.+\.(?:js|mjs|md)$/u.test(file) || /^docs\/.+\.md$/u.test(file) ||
    /^models\/.+\.(?:tla|cfg)$/u.test(file) || /^architecture\/.+\.(?:md|json|als)$/u.test(file) ||
    /^test\/shards\/(impact-graph-seal|subsystem-classes|primary-classes|resource-classes)\.json$/u
      .test(file);
}

function checkedNode(ctx, id, args) {
  return ctx.run(id, TOOL.env, [
    ...(ctx.base ? [TOOL.base + ctx.base] : []), TOOL.source + ctx.cwd,
    TOOL.options + path.join(INSTALLATION, TOOL.loader),
    NODE, ...args,
  ], ctx.cwd);
}

function staticCheck(ctx, id) {
  if (!ctx.verifiedInputs || !ctx.base) return UNAVAILABLE;
  const run = checkedNode(ctx, id, [path.join(INSTALLATION, AUDIT_RUNNER),
    TOOL.serial, TOOL.chain, WORDS.npm + id]);
  return transport(run) || staticResult(run, id);
}

function tlcCheck(ctx, id) {
  if (!ctx.java || !ctx.verifiedInputs) return UNAVAILABLE;
  const config = arrayFind(CONFIGS, (cfg) => TLC + WORDS.slash + cfg.mode === id);
  const paths = {...config, module: path.join(ctx.cwd, path.relative(process.cwd(), config.module)),
    cfg: path.join(ctx.cwd, path.relative(process.cwd(), config.cfg))};
  const run = ctx.run(id, JAVA, tlcArguments(paths, TLC_JAR,
    path.join(ctx.cwd, OUTPUT, config.mode)), ctx.cwd);
  return transport(run) || solverResult(config, run);
}

function passiveModel(ctx, id, script) {
  const args = [path.join(INSTALLATION, script), TOOL.json];
  let run;
  if (id === WORDS.alloy) {
    const binary = path.join(INSTALLATION, ALLOY_TOOLS, TOOL.alloy);
    if (!fs.existsSync(binary)) return UNAVAILABLE;
    verifyAlloyBinary(binary);
    run = ctx.run(id, TOOL.env, [TOOL.alloyEnv + binary, NODE, ...args, TOOL.offline], ctx.cwd);
  } else {
    run = ctx.run(id, NODE, args, ctx.cwd);
  }
  return transport(run) || modelResult(run, id);
}

function modelCheck(ctx, id) {
  if (startsWith(id, TLC + WORDS.slash)) return tlcCheck(ctx, id);
  const match = NODE_CHECKER.exec(ctx.scripts[id]);
  if (!match) return UNAVAILABLE;
  if (Object.hasOwn(CHECKERS, id)) return passiveModel(ctx, id, match[1]);
  if (id !== ACTIVE || !ctx.verifiedInputs) return UNAVAILABLE;
  const run = checkedNode(ctx, id, [path.join(ctx.cwd, match[1])]);
  if (run.status === MODULE_REFUSAL) return UNAVAILABLE;
  if (transport(run)) return transport(run);
  const completed = endsWith(trimEnd(String(run.stdout)), MODEL_SUCCESS);
  return run.status === ZERO && completed ? PASS : INVALID;
}

function journalObservers(evidenceDirectory, runCommand) {
  const logDirectory = path.join(evidenceDirectory, LOG_DIRECTORY);
  fs.mkdirSync(logDirectory, {mode: FILE.privateDirectory});
  const journal = path.join(evidenceDirectory, OBSERVATIONS);
  const write = (value) => fs.appendFileSync(journal,
    JSON.stringify(value) + WORDS.newline, {mode: PRIVATE});
  let number = 0;
  const run = (id, command, args, cwd) => {
    const file = String(++number) + FILE.json;
    write({id, command, args, cwd, file});
    let observed;
    let interrupted;
    try {
      observed = runCommand(command, args, {cwd});
    } catch (error) {
      interrupted = error;
      observed = {status: error.status ?? null, signal: error.signal ?? null, error,
        stdout: error.stdout, stderr: error.stderr};
    }
    fs.writeFileSync(path.join(logDirectory, file), JSON.stringify({status: observed.status,
      signal: observed.signal, error: observed.error?.message, stdout: observed.stdout,
      stderr: observed.stderr}), {flag: FILE.create, mode: PRIVATE});
    if (interrupted) throw interrupted;
    return observed;
  };
  return {run, write};
}

function verifyManifest(ctx, phase, ids) {
  const {run, sha, scripts} = ctx;
  const manifest = run(STEP.manifest, GIT, [TOOL.show, sha + FILE.manifest], ctx.cwd);
  if (transport(manifest)) throw new Error(transport(manifest));
  if (manifest.status !== ZERO) throw new Error(INVALID);
  try {
    const targetScripts = JSON.parse(manifest.stdout).scripts;
    const changedModelTool = (key) => scripts[key] !== targetScripts[key];
    if (JSON.stringify(ids) !== JSON.stringify(obligations(phase, targetScripts)) ||
        (phase === MODELS && arraySome(Object.keys(CHECKERS), changedModelTool))) {
      throw new Error(UNAVAILABLE);
    }
  } catch {
    throw new Error(UNAVAILABLE);
  }
}

function capability(ctx, phase) {
  const {run, sha} = ctx;
  if (phase === STATIC) {
    // The nightly checkout has no published tracking ref. Edge-based static
    // audits must observe the frozen integration edge even on a clean checkout.
    const parent = run(STEP.base, GIT, [TOOL.resolve, TOOL.verify, sha + TOOL.parent], ctx.cwd);
    if (transport(parent)) throw new Error(transport(parent));
    const base = trimEnd(String(parent.stdout));
    if (parent.status === ZERO && SHA.test(base)) ctx.base = base;
  }
  if (phase === MODELS && fs.existsSync(TLC_JAR)) {
    const java = run(STEP.java, JAVA, [TOOL.version], ctx.cwd);
    if (transport(java) === INTERRUPTED) throw new Error(INTERRUPTED);
    ctx.java = java.status === ZERO;
  }
}

function stopReason(error) {
  return arrayIncludes([...STOPS, INVALID, UNAVAILABLE], error.message) ? error.message : INVALID;
}

function runNightlyChecks({phase, sha, sourceRoot, evidenceDirectory, runCommand}) {
  if (!SHA.test(sha) || !path.isAbsolute(sourceRoot)) throw new Error(INVALID);
  const scripts = readManifest(INSTALLATION);
  const ids = obligations(phase, scripts);
  if (!ids.length || new Set(ids).size !== ids.length) throw new Error(INVALID);
  const plan = JSON.stringify({phase, sha, obligations: ids});
  fs.writeFileSync(path.join(evidenceDirectory, PLAN), plan, {flag: FILE.create, mode: PRIVATE});
  const {run, write} = journalObservers(evidenceDirectory, runCommand);
  const ctx = {sha, scripts, sourceRoot, cwd: path.join(sourceRoot, OUTPUT, FILE.copy), run};
  try {
    ctx.verifiedInputs = setupCopy(ctx);
    verifyManifest(ctx, phase, ids);
    capability(ctx, phase);
  } catch (error) {
    write({setup: String(error.message)});
    return result(stopReason(error), phase);
  }
  const states = new Set();
  for (const id of ids) {
    let state;
    try {
      state = phase === STATIC ? staticCheck(ctx, id) : modelCheck(ctx, id);
    } catch (error) {
      state = stopReason(error);
      write({id, state, diagnostic: String(error.message)});
      states.add(state);
      break;
    }
    write({id, state});
    states.add(state);
    if (state === INTERRUPTED) break;
  }
  const problem = arrayFind([FAIL, ...STOPS, INVALID, UNAVAILABLE],
    (state) => states.has(state));
  return result(problem || PASS, phase);
}

// The public view contains only installed obligation IDs and the same typed
// outcomes. A partially written journal cannot invent a terminal observation.
function installedRoster({phase, sha}) {
  if (!SHA.test(sha) || !arrayIncludes([STATIC, MODELS], phase)) throw new Error(INVALID);
  const ids = obligations(phase, readManifest(INSTALLATION));
  if (!ids.length || new Set(ids).size !== ids.length) throw new Error(INVALID);
  return ids;
}

function progressFromRows({phase, sha}, roster, rows) {
  let decisive = 0;
  const checks = arrayMap(rows, ({id, state}, index) => {
    if (id !== roster[index] || !arrayIncludes(TERMINAL_STATES, state)) throw new Error(INVALID);
    if (state === PASS || state === FAIL) decisive += 1;
    return {id, ...result(state, phase)};
  });
  return {phase, sha, planned: roster.length, outstanding: roster.length - decisive, checks};
}

function journalRows(directory) {
  const logged = trimEnd(fs.readFileSync(path.join(directory, OBSERVATIONS), UTF8));
  if (!logged) return [];
  const observed = new Set();
  const results = [];
  for (const line of split(logged, WORDS.newline)) {
    const row = JSON.parse(line);
    if (RAW_OBSERVATION.test(row.file) &&
        fs.statSync(path.join(directory, LOG_DIRECTORY, row.file), {throwIfNoEntry: false})?.size) {
      observed.add(row.id);
    }
    if (!Object.hasOwn(row, STATE_FIELD)) continue;
    const decisive = row.state === PASS || row.state === FAIL;
    if (decisive && !observed.has(row.id)) throw new Error(INVALID);
    results.push(row);
  }
  return results;
}

function readNightlyCheckProgress(evidenceDirectory, scope) {
  const roster = installedRoster(scope);
  const plan = JSON.parse(fs.readFileSync(path.join(evidenceDirectory, PLAN), UTF8));
  if (!isDeepStrictEqual(plan, {phase: scope.phase, sha: scope.sha, obligations: roster})) {
    throw new Error(INVALID);
  }
  return progressFromRows(scope, roster, journalRows(evidenceDirectory));
}

function validNightlyCheckProgress(progress, scope, verdict) {
  try {
    const roster = installedRoster(scope);
    const typed = (state) => isDeepStrictEqual(verdict, result(state, scope.phase));
    if (!arraySome(TERMINAL_STATES, typed)) return false;
    if (!Array.isArray(progress?.checks) || progress.checks.length > roster.length) return false;
    const rows = arrayMap(progress.checks, ({id, outcome, reason}) => ({id, state:
      arrayFind(TERMINAL_STATES, (state) => isDeepStrictEqual(result(state, scope.phase),
        {outcome, reason}))}));
    if (!isDeepStrictEqual(progress, progressFromRows(scope, roster, rows))) return false;
    const failed = arraySome(rows, (row) => row.state === FAIL);
    if (failed || verdict.outcome === FAIL) return failed && verdict.outcome === FAIL;
    return (progress.outstanding === ZERO) === (verdict.outcome === OUTCOMES[PASS]);
  } catch {
    return false;
  }
}

export {installedRoster as nightlyCheckRoster, readNightlyCheckProgress, runNightlyChecks,
  validNightlyCheckProgress};
