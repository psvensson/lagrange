// One complete, valid execution report of a fixture checkout, shaped by the
// report owner (scripts/test-execution-report.js), for the tests that record
// receipts through the proof authority. A falsifier breaks one thing in a
// copy of it.
import {describeCandidate} from '../../scripts/proof-authority.js';
import {buildExecutionReport} from '../../scripts/test-execution-report.js';

export const REPORT_FILE_A = 'test/a.test.js';
export const REPORT_FILE_B = 'test/b.test.js';
export const REPORT_FILE_C = 'test/c.test.js';
export const FIRST_FAILURE = 'first attempt failed: expected ready';

export function passingResult(file, assertions = 3) {
  return {file, ok: true, assertions,
    attempts: [{attempt: 1, ok: true, assertions, reasons: []}]};
}

/**
 * @param {{sha: string, tree: string, identity?: Object|null}} candidate
 * @return {Object}
 */
export function validExecutionReport({sha, tree, identity = null}) {
  const files = [REPORT_FILE_A, REPORT_FILE_B];
  return buildExecutionReport({
    candidate: {sha, tree, clean: true, identity},
    producer: {kind: 'test-fixture', id: 'report-run'},
    commands: [{label: 'corpus', argv: ['npm', 'run', 'test:all'], exitStatus: 0}],
    planned: files,
    runs: [{runId: 'run-1', complete: true, checkout: {head: sha, tree, clean: true},
      argv: files, planned: files, results: files.map((file) => passingResult(file)),
      exitStatus: 0}],
  });
}

/**
 * A valid report of the clean checkout at cwd, its candidate described by
 * the authority itself.
 * @param {string} cwd
 * @return {Object}
 */
export function checkoutExecutionReport(cwd) {
  return validExecutionReport(describeCandidate({cwd}));
}

// A failed file: one failed attempt, or with `retried` the runner's in-run
// retry failed too (its one automatic re-run spent).
export function failedResult(file, assertions = 2, {retried = false} = {}) {
  return {file, ok: false, assertions, attempts: [
    {attempt: 1, ok: false, assertions, reasons: [FIRST_FAILURE]},
    ...(retried ? [{attempt: 2, ok: false, assertions, reasons: ['second attempt failed']}] :
      [])]};
}

/**
 * A red whole-corpus report of the corpus files (three by default): the named
 * files failed (`retried`: on both attempts), so the one run and the corpus
 * command, a test execution naming that run, exited 1.
 * @param {{sha: string, tree: string, red?: string[], files?: string[],
 *   retried?: boolean}} input
 * @return {Object}
 */
export function redExecutionReport({sha, tree, red = [REPORT_FILE_B],
  files = [REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C], retried = false}) {
  return buildExecutionReport({
    candidate: {sha, tree, clean: true, identity: null},
    producer: {kind: 'test-fixture', id: 'red-run'},
    commands: [{label: 'full-corpus', argv: ['npm', 'run', 'test:all'],
      exitStatus: red.length > 0 ? 1 : 0, obligation: 'test-execution', runs: ['run-1']}],
    planned: files,
    runs: [{runId: 'run-1', complete: true, checkout: {head: sha, tree, clean: true},
      argv: files, planned: files, exitStatus: red.length > 0 ? 1 : 0,
      results: files.map((file) =>
        (red.includes(file) ? failedResult(file, 2, {retried}) : passingResult(file)))}],
  });
}

/**
 * The retained red report composed with one continuation run of the named
 * files, as the push gate composes it.
 * @param {Object} prior
 * @param {{files?: string[], exitStatus?: number}} [options]
 * @return {Object}
 */
export function continuedExecutionReport(prior, {files = [REPORT_FILE_B], exitStatus = 0} = {}) {
  const {sha, tree} = prior.candidate;
  const run = {runId: 'run-2', complete: true, checkout: {head: sha, tree, clean: true},
    argv: files, planned: files, exitStatus,
    results: files.map((file) => passingResult(file))};
  return {...prior,
    commands: [...prior.commands, {label: 'continuation', argv: ['node'], exitStatus,
      obligation: 'test-execution', runs: [run.runId]}],
    runs: [...prior.runs, run],
    continuation: {files: [...files], rounds: [{runs: [run.runId], trigger: 'automatic'}],
      of: 'e'.repeat(64)}};
}
