#!/usr/bin/env node

// Corpus gates measured on the tree being PUSHED, not the working tree.
//
// Parallel-session architecture epic, item 6: whole-corpus ratchets
// (duplication, file-size) cannot honestly judge a push from a dirty or
// foreign working tree — corpus baselines make subset/staged runs vacuously
// pass, and a concurrent session's in-flight files must not gate this push
// (the 2026-07-29 blocked-push incidents). The honest form materializes the
// pushed tree into a throwaway worktree (session-worktree.js) and runs the
// corpus gates there.
//
// The eslint leg stays in the caller: it is already tracked-only and
// path-scoped, so it correctly measures the committed versions of the files
// a push ships without needing a snapshot.
//
// CLI:
//   node scripts/checks/push-gate-corpus-worktree.js
//     (snapshot the CURRENT working tree state and gate it)
//   node scripts/checks/push-gate-corpus-worktree.js --ref <sha>
//     (gate an exact committed tree, e.g. the pushed local-sha)
//   node scripts/checks/push-gate-corpus-worktree.js --in-place
//     (gate THIS tree where it stands: for a caller that already runs
//     inside an exact-HEAD worktree, such as `npm run publish`, a second
//     materialization would only copy the same bytes again)
//   node scripts/checks/push-gate-corpus-worktree.js --integration-prerequisites
//     (run the file-size report producer and benchmark guards in this exact
//     checkout; the integration decision owns synchronous duplication)
//   node scripts/checks/push-gate-corpus-worktree.js --gate <sha>
//       [--ref-lines <file>] [--run <command> [args...]]
//     (proof-authority-integrity: materialize the pushed sha ONCE into an
//     immutable throwaway checkout with the workspace injections declared
//     and its generated proof material made for it (proof-checkout-
//     preparation.js: the import graph a CI or lab checkout has), then run the WHOLE pre-push hook there - or the given command - with
//     the pushed ref lines on stdin; refuse if the run left the checkout
//     dirty. The pre-push hook calls this for itself when it is not already
//     inside such a checkout, so every stage proves the pushed bytes and the
//     working tree is never a proof input.)
//
// Exit 0 when every corpus gate passes on the snapshot; exit 1 on the first
// failing gate; exit 2 on usage error. The throwaway worktree is always
// removed; a failed --gate run first keeps its diagnostics (publish-head.js).

import process from 'node:process';
import {Buffer} from 'node:buffer';
import {spawn, spawnSync} from 'node:child_process';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createSnapshotWorktree,
  removeWorktree,
} from '../session-worktree.js';
import {
  GATE_WORKSPACE_DIRECTORIES,
  firstPublicationGateEnvironment,
  assertWorkspaceDependencyLinks,
  linkWorkspaceDependencies,
  retainGateDiagnostics,
} from '../publish-head.js';
import {
  WORKSPACE_INJECTION_ENV,
} from './change-selection-constants.js';
import {execGit, spawnGit} from './git-invocation.js';
import {gitProcessEnvironment} from './git-process-environment.js';
import {DUPLICATION_CHECKER} from '../metric-report-constants.js';
import {prepareProofCheckout} from './proof-checkout-preparation.js';
import {
  EXECUTION_SECTIONS_ENV, SECTION_KIND, appendExecutionSection,
} from '../test-execution-report.js';
import {invalidateRetainedUnits} from '../test-execution-retention.js';
import {FLEET_REFUSAL_CODE, isFleetOnlyMode} from '../lab/fleet-policy.js';

const TEXT_ENCODING = 'utf8';
const REF_FLAG = '--ref';
const IN_PLACE_FLAG = '--in-place';
const INTEGRATION_PREREQUISITES_FLAG = '--integration-prerequisites';
const GATE_FLAG = '--gate';
const REF_LINES_FLAG = '--ref-lines';
const RUN_FLAG = '--run';
const GATE_HOOK_COMMAND = Object.freeze(['bash', '.githooks/pre-push']);
const GATE_PUSHED_SHA_ENV = 'LAGRANGE_GATE_PUSHED_SHA';
const GATE_ALREADY_PROVED_SHA_ENV = 'LAGRANGE_GATE_ALREADY_PROVED_SHA';
const GATE_RED_MAIN_CHECKED_ENV = 'LAGRANGE_GATE_RED_MAIN_CHECKED';
const ENABLED_ENV_VALUE = '1';
const INJECTION_SEPARATOR = ',';
const GIT_STATUS_ARGUMENTS = Object.freeze(['status', '--porcelain']);
const GIT_PEEL_ARGUMENTS = Object.freeze(['rev-parse', '--verify', '--quiet']);
const COMMIT_PEEL_SUFFIX = '^{commit}';
const GIT_WORKTREE_ADD_ARGUMENTS = Object.freeze(
  ['worktree', 'add', '--detach', '--quiet']);
const GIT_WORKTREE_REMOVE_ARGUMENTS = Object.freeze(
  ['worktree', 'remove', '--force']);
const GIT_WORKTREE_PRUNE_ARGUMENTS = Object.freeze(['worktree', 'prune']);
const CLEANUP_SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP']);
const SIGNAL_EXIT_BASE = 128;
// The gate checkout lives under the repository (gitignored), as the
// publisher's does: a checkout under the system temp dir fails the tests that
// resolve their fixtures against os.tmpdir(). The parent keeps the session
// worktree prefix so its cleanup removes it.
const GATE_WORKTREE_PARENT = Object.freeze(['test-output', 'push-gate-worktrees']);
const GATE_WORKTREE_PREFIX = 'session-worktree-';
const GATE_WORKTREE_LEAF = 'tree';
const EMPTY_INPUT = '';
const EXIT_USAGE = 2;
const EXIT_GATE_FAILURE = 1;
// The gate's own obligations around the command it runs, each recorded with
// how it ended (recordGateOutcome), so a failure of one is never read as the
// command's: preparing the exact checkout, starting the command in it, its
// workspace injection links surviving the command, and the command leaving
// the checkout unmodified.
const GATE_OBLIGATION = Object.freeze({
  PREPARATION: 'checkout-preparation', COMMAND: 'gate-command',
  LINKS: 'injection-links', INTEGRITY: 'checkout-integrity',
});
const GIT_WORKING_TREE_FLAG = '-C';
const GIT_ROOT_ARGUMENTS = Object.freeze(['rev-parse', '--show-toplevel']);
const GIT_RESET_ARGUMENTS = Object.freeze(
  ['reset', '--hard', '--quiet']);
const GIT_CLEAN_ARGUMENTS = Object.freeze(
  ['clean', '-fdq', '-e', 'node_modules']);
const LOCAL_TEXT = Object.freeze({
  ARGUMENT_SEPARATOR: ' ',
  CORPUS_PASSED:
    '[push-gate-corpus] corpus gates passed on the pushed tree\n',
  USAGE: 'usage: push-gate-corpus-worktree.js [--ref <sha> | --in-place | --integration-prerequisites | ' +
    '--gate <sha> [--ref-lines <file>] [--run <command> [args...]]]\n',
  GATE_MATERIALIZED: '[push-gate] proving ',
  GATE_IN: ' in ',
  GATE_DIRTY: '[push-gate] the gate mutated the exact checkout of the pushed sha:\n',
  GATE_LINKS_BROKEN: '[push-gate] a workspace injection link was replaced during the gate\n',
  GATE_RETAINED: '[push-gate] gate diagnostics retained in ',
  GATE_NOTHING_RETAINED: '[push-gate] no acceptance receipt to retain from the gate checkout\n',
  MISSING_RAW_OBSERVATIONS_PREFIX: '[push-gate-corpus] missing required ',
  MISSING_RAW_OBSERVATIONS_IN: ' in ',
  AMBIENT_PROVED_SHA_REFUSED:
    `[push-gate] ${FLEET_REFUSAL_CODE.ACCOUNTING_INVALID}: refusing ambient ` +
    `${GATE_ALREADY_PROVED_SHA_ENV} under fleet placement\n`,
  WORKTREE_CLEANUP_FAILED: '[push-gate] worktree cleanup failed: ',
});
const stringTrim = Function.call.bind(String.prototype.trim);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const EVENT_DATA = 'data';
const EVENT_ERROR = 'error';
const EVENT_CLOSE = 'close';
const STDIO_PIPE = 'pipe';
const STDIO_IGNORE = 'ignore';
const OUTPUT_HEADER_PREFIX = '[push-gate-corpus] ';
const OUTPUT_HEADER_IN = ' (in ';
const OUTPUT_HEADER_SUFFIX = ')\n';
const ERROR_PREFIX = '[push-gate-corpus] could not run ';
const ERROR_COLON = ': ';
const FAILED_PREFIX = '[push-gate-corpus] ';
const FAILED_MID = ' failed (';
const EXIT_STATUS_LABEL = 'exit ';
const FAILED_SUFFIX = ') on the pushed tree\n';
const NEWLINE = '\n';

// The corpus gates whose verdicts are only meaningful over the WHOLE tree at
// one commit: both compare whole-corpus counts against baselines anchored on
// clean measurements, so running them on a dirty tree either vacuously passes
// (foreign files dilute the corpus) or false-fails (in-flight work counted).
const FILE_SIZE_COMMAND = Object.freeze([process.execPath, ['scripts/check-file-size-thresholds.js']]);
const BENCHMARK_RAW_OBSERVATIONS_PATH = 'data/tidb-comparison/raw-observations.ndjson';
const BENCHMARK_GATE_COMMANDS = Object.freeze([
  [process.execPath, ['scripts/checks/check-benchmark-history-append-only.js']],
  [process.execPath, ['scripts/checks/comparative-benchmark-recompute.js']],
]);

const INTEGRATION_PREREQUISITES = Object.freeze([FILE_SIZE_COMMAND, ...BENCHMARK_GATE_COMMANDS]);
const WHOLE_TREE_COMMANDS = Object.freeze([
  [process.execPath, [DUPLICATION_CHECKER]], ...INTEGRATION_PREREQUISITES,
]);

function usage() {
  process.stderr.write(LOCAL_TEXT.USAGE);
  process.exit(EXIT_USAGE);
}

function repoRoot() {
  const output = execGit(
    GIT_ROOT_ARGUMENTS,
    {encoding: TEXT_ENCODING},
  );
  return stringTrim(output);
}

// Materialize the tree under test. With --ref, reset the snapshot to the
// exact pushed tree; otherwise gate the live working-tree state (committed
// HEAD plus uncommitted tracked and untracked-non-ignored files), which is
// what a pre-push hook is about to ship.
function gateWorktreePath(root) {
  const parent = path.join(root, ...GATE_WORKTREE_PARENT);
  fs.mkdirSync(parent, {recursive: true});
  return path.join(fs.mkdtempSync(path.join(parent, GATE_WORKTREE_PREFIX)),
    GATE_WORKTREE_LEAF);
}

function materializeTreeUnderTest(root, ref, worktreePath = undefined) {
  const snapshot = createSnapshotWorktree(root, worktreePath);
  if (!ref) {
    return snapshot;
  }
  try {
    execGit(
      [GIT_WORKING_TREE_FLAG, snapshot, ...GIT_RESET_ARGUMENTS, ref],
      {encoding: TEXT_ENCODING});
    // reset --hard restores tracked files to the ref but leaves the
    // untracked files createSnapshotWorktree copied from the live session -
    // exactly the concurrent-session in-flight files this --ref mode exists
    // to exclude ("must neither dilute nor false-fail this push"). Clean
    // them, keeping the shared node_modules symlink the runners need.
    execGit(
      [GIT_WORKING_TREE_FLAG, snapshot, ...GIT_CLEAN_ARGUMENTS],
      {encoding: TEXT_ENCODING});
  } catch (error) {
    removeWorktree(root, snapshot);
    throw error;
  }
  return snapshot;
}

function executeCorpusCommand(command, args, worktreePath) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: worktreePath,
      env: gitProcessEnvironment(),
      stdio: [STDIO_IGNORE, STDIO_PIPE, STDIO_PIPE],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on(EVENT_DATA, (chunk) => stdoutChunks.push(chunk));
    child.stderr.on(EVENT_DATA, (chunk) => stderrChunks.push(chunk));
    child.on(EVENT_ERROR, (error) => {
      resolve({
        command,
        args,
        error,
        status: EXIT_GATE_FAILURE,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    });
    child.on(EVENT_CLOSE, (status, signal) => {
      resolve({
        command,
        args,
        error: null,
        signal,
        status: signal ? SIGNAL_EXIT_BASE + (os.constants.signals[signal] || 0) :
          status ?? EXIT_GATE_FAILURE,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    });
  });
}

function reportCorpusGateResult(result, worktreePath) {
  process.stdout.write(
    `${OUTPUT_HEADER_PREFIX}${result.command} ` +
    `${result.args.join(LOCAL_TEXT.ARGUMENT_SEPARATOR)}` +
    `${OUTPUT_HEADER_IN}${worktreePath}${OUTPUT_HEADER_SUFFIX}`,
  );
  if (result.stdout.length > 0) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr.length > 0) {
    process.stderr.write(result.stderr);
  }
  if (result.error) {
    process.stderr.write(
      `${ERROR_PREFIX}${result.command}${ERROR_COLON}` +
      `${result.error.message}${NEWLINE}`,
    );
    return EXIT_GATE_FAILURE;
  }
  if (result.status !== 0) {
    process.stderr.write(
      `${FAILED_PREFIX}${result.command} ` +
      `${result.args.join(LOCAL_TEXT.ARGUMENT_SEPARATOR)}` +
      `${FAILED_MID}${result.signal || EXIT_STATUS_LABEL + result.status}${FAILED_SUFFIX}`,
    );
    return result.status ?? EXIT_GATE_FAILURE;
  }
  return 0;
}

// Run corpus gates one at a time inside the snapshot, buffering output
// per command and flushing in deterministic order, returning the first failing
// exit code (0 when all pass).
async function runCorpusGates(worktreePath, commands = WHOLE_TREE_COMMANDS) {
  const rawObservationsPath = path.join(worktreePath, BENCHMARK_RAW_OBSERVATIONS_PATH);
  if (!fs.existsSync(rawObservationsPath)) {
    process.stderr.write(
      `${LOCAL_TEXT.MISSING_RAW_OBSERVATIONS_PREFIX}${BENCHMARK_RAW_OBSERVATIONS_PATH}` +
      `${LOCAL_TEXT.MISSING_RAW_OBSERVATIONS_IN}${worktreePath}${NEWLINE}`,
    );
    return EXIT_GATE_FAILURE;
  }
  const results = [];
  for (const [command, args] of commands) {
    results.push(await executeCorpusCommand(command, args, worktreePath));
  }
  let firstFailure = 0;

  for (let index = 0; index < results.length; index += 1) {
    const failure = reportCorpusGateResult(results[index], worktreePath);
    if (firstFailure === 0) {
      firstFailure = failure;
    }
  }

  return firstFailure;
}

// proof-authority-integrity: the pushed sha, materialized once, is the only
// tree the whole gate reads. The injections (node_modules, data) are declared
// to the inner run through the same variable the publisher uses, so the inner
// hook runs its stages in place; the run's stdin carries the pushed ref lines
// so the inner hook sees the same push. Any tracked mutation left behind, or
// a replaced injection link, refuses the push.
// The commit a pushed sha names: an annotated tag peels to the commit it
// points at, and a symbolic name (HEAD) resolves to its sha, so the exported
// identity is always the checkout's HEAD.
function peelToCommit(root, sha) {
  return stringTrim(execGit(
    [GIT_WORKING_TREE_FLAG, root, ...GIT_PEEL_ARGUMENTS,
      `${sha}${COMMIT_PEEL_SUFFIX}`],
    {encoding: TEXT_ENCODING}));
}

// A fresh detached checkout of exactly the commit: nothing from the working
// tree is copied, so a file the pushed .gitignore ignores cannot leak in.
function checkoutExactCommit(root, commit) {
  const worktreePath = gateWorktreePath(root);
  execGit(
    [GIT_WORKING_TREE_FLAG, root, ...GIT_WORKTREE_ADD_ARGUMENTS,
      worktreePath, commit],
    {encoding: TEXT_ENCODING});
  return worktreePath;
}

// An interrupted gate must not strand its checkout: the signal removes the
// worktree, then re-raises through the conventional exit code.
function removeWorktreeOnSignal(root, worktreePath) {
  const handlers = [];
  for (const signal of CLEANUP_SIGNALS) {
    const handler = () => {
      removeWorktree(root, worktreePath);
      process.exit(SIGNAL_EXIT_BASE + (os.constants.signals[signal] || 0));
    };
    process.on(signal, handler);
    handlers.push([signal, handler]);
  }
  return () => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  };
}

// What the gate executed, for a caller recording an execution report through
// the sections file its environment names (execution-obligation-continuation):
// each of its own obligations and whether it held, and the status of the
// command it ran (null when that never ran). Without a sections file, nothing.
function recordGateOutcome(commandStatus, held) {
  const sections = process.env[EXECUTION_SECTIONS_ENV];
  if (!sections) return;
  appendExecutionSection(sections, {kind: SECTION_KIND.GATE, commandStatus,
    checks: Array.from(Object.entries(held), ([obligation, ok]) => ({obligation, ok}))});
}

function hasForbiddenAmbientFleetProof(env = process.env) {
  if (!isFleetOnlyMode(env)) return false;
  const ambient = stringTrim(String(env[GATE_ALREADY_PROVED_SHA_ENV] ?? EMPTY_INPUT));
  if (ambient.length === 0) return false;
  process.stderr.write(LOCAL_TEXT.AMBIENT_PROVED_SHA_REFUSED);
  return true;
}

function worktreeRemovalProblem(result, worktreePath) {
  if (result.error || result.status !== 0) {
    return result.error?.message ||
      stringTrim(String(result.stderr || EMPTY_INPUT)) ||
      `${EXIT_STATUS_LABEL}${result.status}`;
  }
  if (fs.existsSync(worktreePath)) {
    return `worktree path still exists: ${worktreePath}`;
  }
  return null;
}

function removeGateWorktreeStrict(root, worktreePath) {
  const result = spawnGit(
    [GIT_WORKING_TREE_FLAG, root, ...GIT_WORKTREE_REMOVE_ARGUMENTS, worktreePath],
    {encoding: TEXT_ENCODING, env: gitProcessEnvironment()},
  );
  let problem = worktreeRemovalProblem(result, worktreePath);
  if (problem !== null) {
    try {
      fs.rmSync(worktreePath, {recursive: true, force: true});
    } catch {
      // Handled by the post-prune existence check below.
    }
    const prune = spawnGit(
      [GIT_WORKING_TREE_FLAG, root, ...GIT_WORKTREE_PRUNE_ARGUMENTS],
      {encoding: TEXT_ENCODING, env: gitProcessEnvironment()},
    );
    problem = worktreeRemovalProblem(prune, worktreePath);
  }
  if (problem !== null) return {ok: false, problem};
  const parentDir = path.dirname(worktreePath);
  if (stringStartsWith(path.basename(parentDir), GATE_WORKTREE_PREFIX)) {
    fs.rmSync(parentDir, {recursive: true, force: true});
  }
  return {ok: true};
}

function gateExactSha(root, {sha: requestedSha, refLinesFile, command}) {
  if (hasForbiddenAmbientFleetProof(process.env)) return EXIT_GATE_FAILURE;
  const sha = peelToCommit(root, requestedSha);
  const worktreePath = checkoutExactCommit(root, sha);
  const releaseSignals = removeWorktreeOnSignal(root, worktreePath);
  // Every end but a pass - a throw included - keeps the publisher's
  // diagnostics: the checkout is the only copy of what a failed gate wrote.
  let passed = false;
  let exitCode = EXIT_GATE_FAILURE;
  const held = {};
  try {
    const links = linkWorkspaceDependencies(root, worktreePath);
    // A push from a linked worktree exports that worktree's GIT_DIR into the
    // hook; inherited, it would make the gate's own git reads - HEAD, status,
    // the lint range - answer for the pusher's checkout, not this one.
    const env = {
      ...firstPublicationGateEnvironment(),
      [WORKSPACE_INJECTION_ENV]:
        GATE_WORKSPACE_DIRECTORIES.join(INJECTION_SEPARATOR),
      [GATE_PUSHED_SHA_ENV]: sha,
      [GATE_RED_MAIN_CHECKED_ENV]: ENABLED_ENV_VALUE,
    };
    // The generated state a CI or lab-placed proof checkout has, made here
    // for this commit before anything runs: a fresh checkout has none of it,
    // and a commit whose generated metadata is stale is refused
    // (clean-worktree-generated-import-graph).
    const preparation = prepareProofCheckout(worktreePath, {env});
    held[GATE_OBLIGATION.PREPARATION] = preparation.ok;
    if (!preparation.ok) {
      process.stderr.write(`${preparation.problem}\n`);
      recordGateOutcome(null, held);
      return EXIT_GATE_FAILURE;
    }
    const input = refLinesFile ?
      fs.readFileSync(refLinesFile, TEXT_ENCODING) : EMPTY_INPUT;
    process.stdout.write(
      `${LOCAL_TEXT.GATE_MATERIALIZED}${sha}${LOCAL_TEXT.GATE_IN}` +
      `${worktreePath}: ${command.join(LOCAL_TEXT.ARGUMENT_SEPARATOR)}\n`);
    const result = spawnSync(command[0], command.slice(1), {
      cwd: worktreePath,
      env,
      input,
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    held[GATE_OBLIGATION.COMMAND] = !result.error;
    if (result.error) {
      process.stderr.write(`[push-gate] could not run ${command[0]}: ` +
        `${result.error.message}\n`);
      recordGateOutcome(null, held);
      return EXIT_GATE_FAILURE;
    }
    const commandStatus = result.status ?? EXIT_GATE_FAILURE;
    try {
      assertWorkspaceDependencyLinks(links);
      held[GATE_OBLIGATION.LINKS] = true;
    } catch {
      process.stderr.write(LOCAL_TEXT.GATE_LINKS_BROKEN);
      held[GATE_OBLIGATION.LINKS] = false;
      recordGateOutcome(commandStatus, held);
      invalidateRetainedUnits(root, sha, {excludePath: process.env[EXECUTION_SECTIONS_ENV]});
      return EXIT_GATE_FAILURE;
    }
    for (const link of links) fs.unlinkSync(link.link);
    const status = stringTrim(execGit(
      [GIT_WORKING_TREE_FLAG, worktreePath, ...GIT_STATUS_ARGUMENTS],
      {encoding: TEXT_ENCODING}));
    held[GATE_OBLIGATION.INTEGRITY] = status.length === 0;
    recordGateOutcome(commandStatus, held);
    if (status.length > 0) {
      process.stderr.write(`${LOCAL_TEXT.GATE_DIRTY}${status}\n`);
      invalidateRetainedUnits(root, sha, {excludePath: process.env[EXECUTION_SECTIONS_ENV]});
      return EXIT_GATE_FAILURE;
    }
    passed = result.status === 0;
    exitCode = commandStatus;
  } finally {
    releaseSignals();
    if (!passed) {
      const retained = retainGateDiagnostics(root, worktreePath, sha);
      process.stderr.write(retained ? `${LOCAL_TEXT.GATE_RETAINED}${retained}\n` :
        LOCAL_TEXT.GATE_NOTHING_RETAINED);
    }
    const cleanup = removeGateWorktreeStrict(root, worktreePath);
    if (!cleanup.ok) {
      process.stderr.write(`${LOCAL_TEXT.WORKTREE_CLEANUP_FAILED}${cleanup.problem}${NEWLINE}`);
      exitCode = EXIT_GATE_FAILURE;
    }
  }
  return exitCode;
}

async function gateMaterializedTree(root, ref) {
  const worktreePath = materializeTreeUnderTest(root, ref);
  let status = EXIT_GATE_FAILURE;
  try {
    status = await runCorpusGates(worktreePath);
  } finally {
    const cleanup = removeGateWorktreeStrict(root, worktreePath);
    if (!cleanup.ok) {
      process.stderr.write(`${LOCAL_TEXT.WORKTREE_CLEANUP_FAILED}${cleanup.problem}${NEWLINE}`);
      status = EXIT_GATE_FAILURE;
    }
  }
  return status;
}

// The command line, read once: each flag names what it selects, and an
// unknown argument is the usage refusal.
function parseGateArguments(args) {
  const parsed = {ref: null, inPlace: false, gateSha: null, refLinesFile: null, command: null};
  for (let index = 0; index < args.length; index += 1) {
    const hasValue = index + 1 < args.length;
    if (args[index] === REF_FLAG && hasValue) {
      parsed.ref = args[index + 1];
      index += 1;
    } else if (args[index] === IN_PLACE_FLAG) {
      parsed.inPlace = true;
    } else if (args[index] === GATE_FLAG && hasValue) {
      parsed.gateSha = args[index + 1];
      index += 1;
    } else if (args[index] === REF_LINES_FLAG && hasValue) {
      parsed.refLinesFile = args[index + 1];
      index += 1;
    } else if (args[index] === RUN_FLAG && hasValue) {
      parsed.command = args.slice(index + 1);
      break;
    } else {
      usage();
    }
  }
  return parsed;
}

// The three modes exclude each other, and the exact-sha extras belong to
// the exact-sha mode only.
function validateGateArguments({ref, inPlace, gateSha, refLinesFile, command}) {
  if (inPlace && ref !== null) usage();
  if (gateSha !== null && (inPlace || ref !== null)) usage();
  if (gateSha === null && (refLinesFile !== null || command !== null)) usage();
}

async function main(argv) {
  if (hasForbiddenAmbientFleetProof(process.env)) return EXIT_GATE_FAILURE;
  const args = argv.slice(2);
  if (args.length === 1 && args[0] === INTEGRATION_PREREQUISITES_FLAG) {
    return runCorpusGates(repoRoot(), INTEGRATION_PREREQUISITES);
  }
  const parsed = parseGateArguments(args);
  validateGateArguments(parsed);
  const {ref, inPlace, gateSha, refLinesFile, command} = parsed;

  const root = repoRoot();
  if (gateSha !== null) {
    return gateExactSha(root, {
      sha: gateSha,
      refLinesFile,
      command: command || [...GATE_HOOK_COMMAND],
    });
  }
  const gateStatus = inPlace ?
    await runCorpusGates(root) :
    await gateMaterializedTree(root, ref);
  if (gateStatus !== 0) {
    return gateStatus;
  }
  process.stdout.write(LOCAL_TEXT.CORPUS_PASSED);
  return 0;
}

try {
  process.exitCode = await main(process.argv);
} catch (error) {
  process.stderr.write(
    `[push-gate-corpus] error: ${error?.message ?? String(error)}\n`);
  process.exitCode = EXIT_GATE_FAILURE;
}
