#!/usr/bin/env node
import {resolveTestMachineFactor, scaleByMachineFactor} from './test-machine-factor.js';

import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync,
  readFileSync, readSync, renameSync, statSync,
} from 'node:fs';
import {spawn, spawnSync} from 'node:child_process';
import {gitProcessEnvironment} from './checks/git-process-environment.js';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Parser} from 'tap-parser';

import {extractTimeoutDeclarations} from './checks/test-timeout-declarations.js';
import {
  AUTOMATIC_RERUN_MAX_FILES, EXECUTION_SECTIONS_ENV, RETRY_FAILED_ONCE_ENABLED,
  RETRY_FAILED_ONCE_ENV, TAP_ASSERTIONS_FAILED,
} from './test-execution-report.js';
import {
  ATTEMPT_TRIGGER, EXECUTION_CENSUS_FILE_ENV, EXECUTION_CONTEXT_ENV, executionSections,
} from './test-execution-sections.js';
import {flushCoverageBeforeKill} from './checks/census-pre-kill-flush.js';
import {
  DISPATCH_GATE_INTERVAL_MS_ENV, DISPATCH_GATE_REFUSAL_FILE_ENV, DISPATCH_GATE_THERMAL_ENV,
  dispatchGateFromEnv, formatNotRunLine, runContinuousQueue, writeDispatchRefusal,
} from './test-dispatch-gate.js';

const DEFAULT_JOBS = 4;
const DEFAULT_TIMEOUT_MS = 600000;
const FAILURE_EXIT_CODE = 1;
const SUCCESS_EXIT_CODE = 0;
// The retry policy and its switch: scripts/test-execution-continuation.js.
const RETRY_FAILED_ONCE_BANNER_SUFFIX =
  ' failed file(s) standalone (census-classified, never hidden)\n';
const RETRY_FAILED_ONCE_OUTCOME = Object.freeze({
  FAIL: 'fail',
  PASS: 'pass',
});
const FIRST_ATTEMPT = 1;
const RETRY_ATTEMPT = 2;
// A retry keeps the first attempt's output beside its own, never over it.
const FIRST_ATTEMPT_RESULT_SUFFIX = `.attempt-${FIRST_ATTEMPT}`;
const PASSED_ON_RETRY_FINDING_PREFIX = '# finding passed-on-retry ';
const FINDING_SEPARATOR = ': ';
const PROCESS_KILL_SIGNAL = 'SIGKILL';
const TAP_RESULT_SUFFIX = '.tap';
const STDERR_RESULT_SUFFIX = '.stderr';
const TAP_RESULTS_DIRECTORY = '.tap/test-results';
const TOP_LEVEL_TIME_PREFIX = '# time=';
// A test's own output is read in chunks and never held whole. One file of
// 608,651,868 bytes (message-group-multi-join-formation under lane
// contention, 2026-09-17) passed V8's string cap, so readFileSync threw
// ERR_STRING_TOO_LONG inside finalizeTestRun and killed the runner - taking
// 220 of 262 already-green exclusive files with it. The parser is a streaming
// one, so feeding it chunks analyses every byte at constant memory; only a
// bounded excerpt is kept, because the only consumer of the text is the echo
// of a FAILED file, and echoing half a gigabyte helps nobody.
const OUTPUT_CHUNK_BYTES = 1024 * 1024;
const OUTPUT_EXCERPT_EDGE_BYTES = 64 * 1024;
const EXCERPT_ELISION_PREFIX = '\n# ... ';
const EXCERPT_ELISION_MIDDLE = ' byte(s) elided; full output in ';
const EXCERPT_ELISION_SUFFIX = ' ...\n';
const FILE_READ_FLAG = 'r';
const EMPTY_BUFFER = Buffer.alloc(0);
const OUTPUT_LINE_PREFIX_BYTES = 256;
// Measured 2026-09-18 over all 2,577 .tap and .stderr artifacts in this
// repository: the longest single line is 9,886 bytes, so this bound has about
// 106x headroom against what the corpus actually emits. A file that does
// exceed it is failed rather than analysed in part; if that ever bites a
// legitimate test, raise this number - narrowing the rule to "lines that look
// like TAP" would not be safe, because the verdict-changing shape begins
// with `ok `.
const OUTPUT_LINE_ANALYSIS_BYTES = 1024 * 1024;
const LINE_FEED_BYTE = 0x0a;
const CARRIAGE_RETURN_BYTE = 0x0d;
const NOT_FOUND = -1;
const TEXT_ENCODING = 'utf8';
const MISSING_FILE_CODE = 'ENOENT';
const PARENT_DIRECTORY_PREFIX = '..';
const REASON_SEPARATOR = '; ';
const NO_FAILURE_REASONS = Object.freeze([]);
const TEST_PROCESS_NOT_STARTED = 'not_started';
const FAILED_ASSERTION_PREFIX = 'not ok ';
// One per-file result ledger: every attempt of every file the CLI runs
// appends one JSON line here, the durable record of which files are slow,
// which are red and which pass only on retry. It is git-ignored with the rest
// of test-output. A library caller names its own ledger or writes none.
// The runner owns this path whole: the gate executes the runner, so nothing
// it imports may live outside the modules that trip the full corpus.
const TEST_RESULTS_LEDGER_ROOT = 'test-output';
const TEST_RESULTS_LEDGER_DIRECTORY = 'reports';
const TEST_RESULTS_LEDGER_NAME = 'test-results.ndjson';
const TEST_RESULTS_LEDGER_FILE = path.join(TEST_RESULTS_LEDGER_ROOT,
  TEST_RESULTS_LEDGER_DIRECTORY, TEST_RESULTS_LEDGER_NAME);
// Bounded: past this size the ledger starts over and the full one is kept as
// the single previous generation, about 30 whole-corpus runs each.
const TEST_RESULTS_LEDGER_ROTATE_BYTES = 16 * 1024 * 1024;
const TEST_RESULTS_LEDGER_PREVIOUS_NAME = 'test-results.previous.ndjson';
const LEDGER_LINE_END = '\n';
// The host facts a timeout carries, sampled when the file is killed.
const BYTES_PER_MEBIBYTE = 1024 * 1024;
const LOAD_AVERAGE_ONE_MINUTE = 0;
const LOAD_DECIMALS = 2;
// Hardware-relative budget scaling (hardware-relative-convergence-budget
// epic): CI lanes and placed lab runs export LAGRANGE_TEST_MACHINE_FACTOR; the
// reference machine is 1, and non-numeric, absent or below 1 means 1. This is
// owner is scripts/test-machine-factor.js. The runner records it on a timeout
// and resolves that owner's scaling operation in timeout declarations.

const CLI_OPTION = Object.freeze({
  FILTER: '--filter',
  FILTER_PREFIX: '--filter=',
  JOBS: '--jobs',
  JOBS_PREFIX: '--jobs=',
  PREFIX: '-',
  TIMEOUT_MS: '--timeout-ms',
  TIMEOUT_MS_PREFIX: '--timeout-ms=',
});

const PARSER_EVENT = Object.freeze({
  ASSERT: 'assert',
  CHILD: 'child',
  COMPLETE: 'complete',
});

const PROCESS_EVENT = Object.freeze({
  CLOSE: 'close',
  ERROR: 'error',
});

const FAILURE_REASON = Object.freeze({
  NO_ASSERTIONS: 'no assertions executed',
  NO_FILTER_MATCHES: 'no test files matched --filter',
  NO_STATUS: 'without a status',
  NO_TEST_FILES: 'no test files provided',
  OUTPUT_UNANALYSED: 'output line past the analysis bound: ',
  STREAM_INCOMPLETE: 'TAP stream did not complete',
  INVALID_STREAM: 'TAP parser rejected the stream',
  TIMED_OUT: 'test process timed out',
});

// The loaders every test process starts with. Only the mock plugin serves
// anything (t.mockImport, two files); @tapjs/typescript (+245 ms) and
// @tapjs/processinfo (+135 ms) were loaded into ~1700 processes per corpus
// for no .ts file, no coverage and no reader of .tap/processinfo - measured
// 2026-09-17: 530 ms -> 207 ms idle start-up per process without them.
// --no-compilation-cache stays: it was added for a V8 crash class
// (3bac105f1); NODE_COMPILE_CACHE is evaluated on the canary first.
const TEST_NODE_ARGS = Object.freeze([
  `--import=${import.meta.resolve('@tapjs/mock/import')}`,
  // Both TAP and node:test files reach this one runner. Node's implicit
  // node:test reporter may emit human-readable output, which the TAP parser
  // cannot certify. Pin the output contract for every test process.
  '--test-reporter=tap',
  '--enable-source-maps',
  '--no-compilation-cache',
  '--max-old-space-size=512',
]);
// The fallback-branch census (scripts/checks/fallback-branch-census.js
// collect) raises the heap limit: V8 block coverage parses each coverage
// write into the heap, which takes a 512 MB test process over its limit.
const TEST_HEAP_ENV = 'LAGRANGE_TEST_MAX_OLD_SPACE_MB';
const HEAP_FLAG_PREFIX = '--max-old-space-size=';

/**
 * The node arguments of a test process: TEST_NODE_ARGS, with the heap limit
 * TEST_HEAP_ENV names when it is a positive integer.
 * @param {Object} [env]
 * @return {ReadonlyArray<string>}
 */
function testNodeArgs(env = process.env) {
  const raised = Number(env[TEST_HEAP_ENV]);
  if (!Number.isInteger(raised) || raised < 1) return TEST_NODE_ARGS;
  return TEST_NODE_ARGS.map((argument) => (argument.startsWith(HEAP_FLAG_PREFIX) ?
    `${HEAP_FLAG_PREFIX}${raised}` : argument));
}

function parsePositiveInteger(value, option) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${option} requires a positive integer`);
  }
  return parsed;
}

function requireOptionValue(value, option) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${option} requires a non-empty value`);
  }
  return value;
}

function parseOptions(argv) {
  const options = {
    files: [],
    filter: null,
    jobs: DEFAULT_JOBS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument.startsWith(CLI_OPTION.FILTER_PREFIX)) {
      options.filter = requireOptionValue(
        argument.slice(CLI_OPTION.FILTER_PREFIX.length),
        CLI_OPTION.FILTER,
      );
    } else if (argument === CLI_OPTION.FILTER) {
      options.filter = requireOptionValue(argv[++index], CLI_OPTION.FILTER);
    } else if (argument.startsWith(CLI_OPTION.JOBS_PREFIX)) {
      options.jobs = parsePositiveInteger(
        argument.slice(CLI_OPTION.JOBS_PREFIX.length),
        CLI_OPTION.JOBS,
      );
    } else if (argument === CLI_OPTION.JOBS) {
      options.jobs = parsePositiveInteger(argv[++index], CLI_OPTION.JOBS);
    } else if (argument.startsWith(CLI_OPTION.TIMEOUT_MS_PREFIX)) {
      options.timeoutMs = parsePositiveInteger(
        argument.slice(CLI_OPTION.TIMEOUT_MS_PREFIX.length),
        CLI_OPTION.TIMEOUT_MS,
      );
    } else if (argument === CLI_OPTION.TIMEOUT_MS) {
      options.timeoutMs = parsePositiveInteger(argv[++index], CLI_OPTION.TIMEOUT_MS);
    } else if (argument.startsWith(CLI_OPTION.PREFIX)) {
      throw new Error(`unknown option: ${argument}`);
    } else {
      options.files.push(argument);
    }
  }
  return options;
}

// The analysis, as a sink: the parser is a streaming one, so a caller with a
// 600 MB file feeds it chunk by chunk instead of one string it cannot hold.
function createTapAnalysis() {
  let assertions = 0;
  let failedAssertion = false;
  let skips = 0;
  let todos = 0;
  let finalResults = null;

  const observeParser = (parser) => {
    parser.on(PARSER_EVENT.ASSERT, (result) => {
      assertions += 1;
      const skipped = result.skip || result.diag?.failedSkip;
      const todo = result.todo || result.diag?.failedTodo;
      if (skipped) skips += 1;
      if (todo) todos += 1;
      if (result.ok === false && !skipped && !todo && !result.tapError) failedAssertion = true;
    });
    parser.on(PARSER_EVENT.CHILD, observeParser);
  };

  const parser = new Parser();
  observeParser(parser);
  parser.on(PARSER_EVENT.COMPLETE, (results) => {
    finalResults = results;
  });

  return {
    end: () => {
      parser.end();
      return summarizeAnalysis({assertions, failedAssertion, finalResults, skips, todos});
    },
    write: (chunk) => parser.write(chunk),
  };
}

function summarizeAnalysis({assertions, failedAssertion, finalResults, skips, todos}) {
  const reasonSet = new Set();
  if (!finalResults) reasonSet.add(FAILURE_REASON.STREAM_INCOMPLETE);
  if (finalResults && !finalResults.ok) {
    reasonSet.add(failedAssertion ? TAP_ASSERTIONS_FAILED : FAILURE_REASON.INVALID_STREAM);
  }
  if (assertions === 0) reasonSet.add(FAILURE_REASON.NO_ASSERTIONS);
  if (skips > 0) reasonSet.add(`${skips} skipped assertion(s)`);
  if (todos > 0) reasonSet.add(`${todos} todo assertion(s)`);

  return {
    assertions,
    skips,
    todos,
    parserOk: finalResults?.ok === true,
    reasons: [...reasonSet],
  };
}

function analyzeTapOutput(output) {
  const analysis = createTapAnalysis();
  analysis.write(output);
  return analysis.end();
}

function normalizeTestFile(cwd, file) {
  const absoluteFile = path.resolve(cwd, file);
  const relativeFile = path.relative(cwd, absoluteFile);
  if (relativeFile.startsWith(PARENT_DIRECTORY_PREFIX) || path.isAbsolute(relativeFile)) {
    throw new Error(`test file is outside the working directory: ${file}`);
  }
  if (!existsSync(absoluteFile) || !statSync(absoluteFile).isFile()) {
    throw new Error(`test file does not exist: ${file}`);
  }
  return {absoluteFile, relativeFile};
}

function prepareTestRun(file, options) {
  const cwd = options.cwd ?? process.cwd();
  const resultsDirectory = path.resolve(cwd, options.resultsDirectory ?? TAP_RESULTS_DIRECTORY);
  const {absoluteFile, relativeFile} = normalizeTestFile(cwd, file);
  const outputFile = path.join(resultsDirectory, `${relativeFile}${TAP_RESULT_SUFFIX}`);
  const stderrFile = `${outputFile}${STDERR_RESULT_SUFFIX}`;
  // No test process inherits a git repository pointer: a push from a linked
  // worktree runs the gate with git's GIT_DIR exported, and a fixture that
  // commits, configures or resets would reach the pusher's repository
  // (2026-09-13) - while a test that reads the repository must read the
  // checkout it runs in. One owner here, for every test file.
  const env = {
    ...gitProcessEnvironment({...process.env, ...options.env}),
    TAP_ALLOW_INCOMPLETE_COVERAGE: '1',
    TAP_FAIL_SKIP: '1',
    TAP_FAIL_TODO: '1',
    _TAPJS_PROCESSINFO_COVERAGE_: '0',
  };
  // A node:test parent sets NODE_TEST_CONTEXT=child-v8. A separately spawned
  // file inheriting it emits binary test events even with the TAP reporter
  // selected. Each file belongs to this runner's TAP capture, not its caller's
  // internal test stream; establish that boundary for both launch methods.
  delete env.NODE_TEST_CONTEXT;
  // A test file is never part of the run that reports it: a runner it spawns
  // drives the test's own fixtures (deliberately failing files, throwaway
  // repositories), and its sections would be read as this proof's
  // (proof-receipt-bound-to-validated-execution).
  delete env[EXECUTION_SECTIONS_ENV];
  delete env[EXECUTION_CONTEXT_ENV];
  delete env[EXECUTION_CENSUS_FILE_ENV];
  delete env[DISPATCH_GATE_INTERVAL_MS_ENV];
  delete env[DISPATCH_GATE_REFUSAL_FILE_ENV];
  delete env[DISPATCH_GATE_THERMAL_ENV];
  // Honor per-test {timeout: N} options written in the file: this tap
  // version silently CAPS every test at the 30s default - neither the
  // test option nor t.setTimeout() can extend past it (verified
  // empirically 2026-08-04; ten test files carried inert 45s-360s
  // options and passed only while faster than 30s, then flaked on the
  // slower CI runner). Only the TAP_TIMEOUT env genuinely extends the
  // cap, so lift it to the LARGEST option declared in the file. An
  // explicit caller TAP_TIMEOUT still wins outright; a caller that only
  // wants a minimum (for example the classified exclusive lane) passes
  // TAP_TIMEOUT_FLOOR instead, which raises undeclared files without
  // cutting a file below its own declaration — clobbering declarations
  // is exactly how a 480s formation test came to die at 120s while its
  // declared budget said otherwise. The per-file kill (--timeout-ms,
  // default 600s) still bounds the whole process.
  if (env.TAP_TIMEOUT === undefined) {
    const declaredTimeoutSeconds = resolveFileTapTimeoutSeconds(absoluteFile, env, cwd);
    const resolvedTimeoutSeconds = Math.max(
      declaredTimeoutSeconds ?? 0,
      parsedTimeoutFloorSeconds(env.TAP_TIMEOUT_FLOOR),
    );
    if (resolvedTimeoutSeconds > 0) {
      env.TAP_TIMEOUT = String(resolvedTimeoutSeconds);
    }
  }
  mkdirSync(path.dirname(outputFile), {recursive: true});
  const stdoutFd = openSync(outputFile, 'w');
  try {
    const stderrFd = openSync(stderrFile, 'w');
    return {absoluteFile, budgetMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      cwd, env, file, outputFile, relativeFile, stderrFd, stderrFile, stdoutFd};
  } catch (error) {
    closeSync(stdoutFd);
    throw error;
  }
}

const MILLISECONDS_PER_SECOND = 1000;
const TAP_DEFAULT_TIMEOUT_SECONDS = 30;
const PROBLEM_INDENT = '\n  ';
const UNRESOLVED_TIMEOUT_ERROR =
  'run-test-files: unresolved timeout declaration — refusing to fall back to ' +
  `tap's ${TAP_DEFAULT_TIMEOUT_SECONDS}s default, which would silently cap ` +
  'the test:';

// Declarations are parsed, not pattern-matched, and an unresolvable one is a
// hard error. Falling back to the default cap is exactly how 18 files came to
// declare 45s-300s and run at 30s anyway; a refactor to
// `const T = BASE * MULTIPLIER;` must fail loudly instead of re-creating that.
// A floor is advice, not authority: it raises files with no usable
// declaration and never lowers one that declares more.
function parsedTimeoutFloorSeconds(value) {
  const seconds = Number.parseInt(value ?? '', 10);
  return Number.isInteger(seconds) && seconds > 0 ? seconds : 0;
}

function resolveFileTapTimeoutSeconds(absoluteFile, env, cwd) {
  let source;
  try {
    source = readFileSync(absoluteFile, TEXT_ENCODING);
  } catch {
    return null;
  }
  const {milliseconds, hasDeclaration, problems} =
    extractTimeoutDeclarations(source, absoluteFile, {cwd, env});
  if (problems.length > 0) {
    throw new Error(
      `${UNRESOLVED_TIMEOUT_ERROR}${PROBLEM_INDENT}` +
      `${problems.join(PROBLEM_INDENT)}`);
  }
  // The implicit TAP root is a reference-machine work budget too. Scale it
  // through the same child-env owner, only when the parser saw no declaration.
  // Small/zero declarations retain their existing root behavior; positive
  // declarations were already resolved and must never be scaled twice.
  if (!hasDeclaration) {
    return Math.ceil(scaleByMachineFactor(
      TAP_DEFAULT_TIMEOUT_SECONDS * MILLISECONDS_PER_SECOND,
      resolveTestMachineFactor(env),
    ) / MILLISECONDS_PER_SECOND);
  }
  const seconds = Math.ceil(milliseconds / MILLISECONDS_PER_SECOND);
  return seconds > TAP_DEFAULT_TIMEOUT_SECONDS ? seconds : null;
}

/**
 * Read one test's output file without ever holding it whole, in BYTES: every
 * line's bytes go to `consume` up to OUTPUT_LINE_ANALYSIS_BYTES, each line's
 * first OUTPUT_LINE_PREFIX_BYTES go to `onLinePrefix`, and only the first and
 * last OUTPUT_EXCERPT_EDGE_BYTES of the file are retained. A file no larger
 * than the two edges is returned verbatim.
 *
 * The cap is per LINE, not per file, because the consumer is a TAP parser
 * that accumulates until it sees a line end (`this.buffer += chunk`): a
 * newline-free 520 MiB output overflows inside the parser however carefully
 * the file itself is streamed. TAP semantics live at the start of a line -
 * `ok`, `not ok`, `1..N`, `#` - so a line's head is forwarded intact and only
 * the runaway tail of that same line is dropped, counted in `dropped`. Two
 * earlier shapes of this reader died on exactly this input: readFileSync
 * (2026-09-17, one 608,651,868-byte file killed a 262-file lane) and a
 * whole-line accumulator (verifier round 1).
 * @param {string} file
 * @param {{consume?: Function, onLinePrefix?: Function}} [handlers]
 * @return {{bytes: number, dropped: number, excerpt: string, truncated: boolean}}
 */
export function readBoundedOutput(file, handlers = {}) {
  const {consume = null, onLinePrefix = null} = handlers;
  const buffer = Buffer.alloc(OUTPUT_CHUNK_BYTES);
  const descriptor = openSync(file, FILE_READ_FLAG);
  const prefix = Buffer.alloc(OUTPUT_LINE_PREFIX_BYTES);
  let bytes = 0;
  let dropped = 0;
  let head = EMPTY_BUFFER;
  let tail = EMPTY_BUFFER;
  let prefixLength = 0;
  let lineBytes = 0;
  let lineOpen = false;
  const endLine = () => {
    if (onLinePrefix && lineOpen) {
      onLinePrefix(prefix.subarray(0, prefixLength).toString(TEXT_ENCODING),
        lineBytes <= OUTPUT_LINE_PREFIX_BYTES);
    }
    prefixLength = 0;
    lineBytes = 0;
    lineOpen = false;
  };
  const takeSegment = (chunk, from, to) => {
    if (to > from) {
      lineOpen = true;
      const room = OUTPUT_LINE_PREFIX_BYTES - prefixLength;
      if (onLinePrefix && room > 0) {
        const take = to - from < room ? to - from : room;
        chunk.copy(prefix, prefixLength, from, from + take);
        prefixLength += take;
      }
      // The parser sees this line's head and nothing past the cap, so its
      // buffer can never grow without bound.
      const analysable = OUTPUT_LINE_ANALYSIS_BYTES - lineBytes;
      if (consume && analysable > 0) {
        const end = to - from < analysable ? to : from + analysable;
        consume(chunk.subarray(from, end));
        dropped += to - end;
      } else if (consume) {
        dropped += to - from;
      }
      lineBytes += to - from;
    }
  };
  const scanLines = (chunk) => {
    let index = 0;
    while (index < chunk.length) {
      const end = lineEndIndex(chunk, index);
      if (end === NOT_FOUND) {
        takeSegment(chunk, index, chunk.length);
        return;
      }
      takeSegment(chunk, index, end);
      // The line terminator always reaches the parser: it is what flushes it.
      lineOpen = true;
      if (consume) consume(chunk.subarray(end, end + 1));
      endLine();
      index = end + 1;
    }
  };
  try {
    let read = readSync(descriptor, buffer, 0, OUTPUT_CHUNK_BYTES, null);
    while (read > 0) {
      const chunk = buffer.subarray(0, read);
      bytes += read;
      scanLines(chunk);
      if (head.length < OUTPUT_EXCERPT_EDGE_BYTES) {
        head = Buffer.concat([head,
          chunk.subarray(0, OUTPUT_EXCERPT_EDGE_BYTES - head.length)]);
      }
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > OUTPUT_EXCERPT_EDGE_BYTES) {
        tail = Buffer.from(tail.subarray(tail.length - OUTPUT_EXCERPT_EDGE_BYTES));
      }
      read = readSync(descriptor, buffer, 0, OUTPUT_CHUNK_BYTES, null);
    }
  } finally {
    closeSync(descriptor);
  }
  endLine();
  const elided = bytes - head.length - tail.length;
  if (elided <= 0) {
    // The edges overlap or meet: the bytes after the head are exactly the
    // last (bytes - head) of the tail.
    return {
      bytes,
      dropped,
      excerpt: Buffer.concat([head,
        tail.subarray(tail.length - (bytes - head.length))]).toString(TEXT_ENCODING),
      truncated: false,
    };
  }
  return {
    bytes,
    dropped,
    excerpt: `${head.toString(TEXT_ENCODING)}${EXCERPT_ELISION_PREFIX}` +
      `${elided}${EXCERPT_ELISION_MIDDLE}${displayPath(file)}` +
      `${EXCERPT_ELISION_SUFFIX}${tail.toString(TEXT_ENCODING)}`,
    truncated: true,
  };
}

// A line ends at the first LF or CR: the pattern this replaced was /^# time=/m,
// and JavaScript anchors a multiline ^ after either.
function lineEndIndex(chunk, from) {
  const lf = chunk.indexOf(LINE_FEED_BYTE, from);
  const cr = chunk.indexOf(CARRIAGE_RETURN_BYTE, from);
  if (lf === NOT_FOUND) return cr;
  if (cr === NOT_FOUND) return lf;
  return lf < cr ? lf : cr;
}

// A report that embeds an excerpt should not carry this machine's paths.
function displayPath(file) {
  const relative = path.relative(process.cwd(), file);
  return relative.length > 0 && !relative.startsWith(PARENT_DIRECTORY_PREFIX) ?
    relative : file;
}

function closeCapture(run) {
  closeSync(run.stdoutFd);
  closeSync(run.stderrFd);
}

function launchFile(run, launch, limits) {
  try {
    return launch(process.execPath, [...testNodeArgs(), run.absoluteFile], {
      cwd: run.cwd, env: run.env, stdio: ['ignore', run.stdoutFd, run.stderrFd], ...limits});
  } catch (error) {
    closeCapture(run);
    throw error;
  }
}

function finalizeTestRun(run, processResult, elapsedMs, timing = null) {
  closeCapture(run);
  const parse = createTapAnalysis();
  let sawTopLevelTime = false;
  let firstFailedAssertion = null;
  const read = readBoundedOutput(run.outputFile, {
    consume: (chunk) => parse.write(chunk),
    onLinePrefix: (line) => {
      if (line.startsWith(TOP_LEVEL_TIME_PREFIX)) sawTopLevelTime = true;
      const assertion = line.trimStart();
      if (firstFailedAssertion === null &&
          assertion.startsWith(FAILED_ASSERTION_PREFIX)) {
        firstFailedAssertion = assertion;
      }
    },
  });
  const analysis = parse.end();
  const stderrRead = readBoundedOutput(run.stderrFile);
  const stderr = stderrRead.excerpt;
  let output = read.excerpt;
  if (!sawTopLevelTime) {
    const timingComment = `# time=${elapsedMs}ms\n`;
    appendFileSync(run.outputFile, timingComment);
    output += timingComment;
  }
  const reasons = [...analysis.reasons];
  // A capped line is a line the parser did not see whole, and a cut can move
  // the verdict: `ok 1 - <runaway> # SKIP reason` loses its skip and reads as
  // a plain pass (verifier round 2). So an incomplete analysis fails the file
  // by construction - whatever the cut happened to remove - rather than
  // reporting a verdict it cannot stand behind.
  if (read.dropped > 0) {
    reasons.push(`${FAILURE_REASON.OUTPUT_UNANALYSED}` +
      `${read.dropped} byte(s) of ${read.bytes} were not analysed`);
  }
  const timeout = processResult.timedOut ?
    sampleTimeout(run.budgetMs, elapsedMs, run.env) : null;
  if (timeout) reasons.push(describeTimeout(timeout));
  if (processResult.error) reasons.push(processResult.error.message);
  if (processResult.signal) reasons.push(`test process received ${processResult.signal}`);
  if (processResult.status !== SUCCESS_EXIT_CODE) {
    reasons.push(`test process exited ${processResult.status ?? FAILURE_REASON.NO_STATUS}`);
  }
  return {
    ...analysis,
    elapsedMs,
    startedAt: timing?.startedAt ?? null,
    finishedAt: timing?.finishedAt ?? null,
    trigger: timing?.trigger ?? null,
    file: run.relativeFile,
    firstFailureLine: reasons.length === 0 ? null :
      firstFailedAssertion ?? reasons[0],
    ok: reasons.length === 0,
    output,
    outputBytes: read.bytes,
    outputDropped: read.dropped,
    outputFile: run.outputFile,
    outputTruncated: read.truncated,
    reasons,
    status: processResult.status,
    stderr,
    stderrBytes: stderrRead.bytes,
    stderrFile: run.stderrFile,
    timeout,
  };
}

// What the host was doing when a file ran out of budget, so a timeout on a
// loaded or slow machine reads as a budget question rather than a regression.
function sampleTimeout(budgetMs, elapsedMs, env) {
  return {
    budgetMs,
    elapsedMs,
    load1: Number(os.loadavg()[LOAD_AVERAGE_ONE_MINUTE].toFixed(LOAD_DECIMALS)),
    cores: os.availableParallelism(),
    freeMemMb: Math.round(os.freemem() / BYTES_PER_MEBIBYTE),
    machineFactor: resolveTestMachineFactor(env),
  };
}

function describeTimeout(timeout) {
  return `${FAILURE_REASON.TIMED_OUT} after ${timeout.elapsedMs}ms of a ` +
    `${timeout.budgetMs}ms budget; at the kill load1=${timeout.load1} ` +
    `cores=${timeout.cores} freeMemMb=${timeout.freeMemMb} ` +
    `machineFactor=${timeout.machineFactor}`;
}

// A ledger past its bound becomes the previous generation, replacing the one
// before it; an absent ledger has nothing to rotate.
function rotateLedger(ledgerFile) {
  let size;
  try {
    size = statSync(ledgerFile).size;
  } catch (error) {
    if (error.code === MISSING_FILE_CODE) return;
    throw error;
  }
  if (size <= TEST_RESULTS_LEDGER_ROTATE_BYTES) return;
  renameSync(ledgerFile,
    path.join(path.dirname(ledgerFile), TEST_RESULTS_LEDGER_PREVIOUS_NAME));
}

function recordAttempt(result, options) {
  if (!options.ledgerFile) return;
  const attempt = options.attempt ?? FIRST_ATTEMPT;
  const line = {
    file: result.file,
    attempt,
    ok: result.ok,
    assertions: result.assertions,
    durationMs: result.elapsedMs,
    retriedOnce: attempt === RETRY_ATTEMPT,
    firstFailureLine: result.firstFailureLine,
  };
  if (result.timeout) line.timeout = result.timeout;
  mkdirSync(path.dirname(options.ledgerFile), {recursive: true});
  appendFileSync(options.ledgerFile, JSON.stringify(line) + LEDGER_LINE_END);
}

function settleResult(result, options) {
  recordAttempt(result, options);
  if (options.print !== false) printTestResult(result);
  return result;
}

function preparationFailure(file, error) {
  return {
    assertions: 0, elapsedMs: 0, startedAt: null, finishedAt: null, trigger: null, file,
    firstFailureLine: error.message, ok: false, output: '', reasons: [error.message],
    status: TEST_PROCESS_NOT_STARTED, stderr: '',
  };
}

function attemptTiming(startedAt, finishedAt, options) {
  return {
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    trigger: options.trigger ??
      (options.attempt === RETRY_ATTEMPT ? ATTEMPT_TRIGGER.IN_RUN_RETRY : null),
  };
}

function printTestResult(result) {
  const summary = result.ok ? 'ok' : 'not ok';
  process.stdout.write(
    `${summary} ${result.file} (${result.assertions} assertions, ${result.elapsedMs}ms)\n`,
  );
  if (result.ok) return;
  process.stdout.write(`# ${result.reasons.join(REASON_SEPARATOR)}\n`);
  if (result.output) process.stdout.write(result.output);
  if (result.stderr) process.stderr.write(result.stderr);
}

function runTestFileSync(file, {runProcess = spawnSync, ...options} = {}) {
  let run;
  try {
    run = prepareTestRun(file, options);
  } catch (error) {
    return settleResult(preparationFailure(file, error), options);
  }
  const startedAt = Date.now();
  const processResult = launchFile(run, runProcess, {
    timeout: run.budgetMs, killSignal: PROCESS_KILL_SIGNAL});
  const finishedAt = Date.now();
  const result = finalizeTestRun(run, {
    error: processResult.error, signal: processResult.signal,
    status: processResult.status, timedOut: processResult.error?.code === 'ETIMEDOUT',
  }, finishedAt - startedAt, attemptTiming(startedAt, finishedAt, options));
  return settleResult(result, options);
}

function runTestFile(file, options = {}) {
  let run;
  try {
    run = prepareTestRun(file, options);
  } catch (error) {
    return Promise.resolve(settleResult(preparationFailure(file, error), options));
  }
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = launchFile(run, spawn);
    let timedOut = false;
    let spawnError = null;
    const timeout = setTimeout(() => {
      timedOut = true;
      flushCoverageBeforeKill(child.pid, PROCESS_KILL_SIGNAL, {env: run.env});
      child.kill(PROCESS_KILL_SIGNAL);
    }, run.budgetMs);
    timeout.unref();
    child.on(PROCESS_EVENT.ERROR, (error) => {
      spawnError = error;
    });
    child.on(PROCESS_EVENT.CLOSE, (status, signal) => {
      clearTimeout(timeout);
      const finishedAt = Date.now();
      const result = finalizeTestRun(run, {error: spawnError, signal, status, timedOut},
        finishedAt - startedAt, attemptTiming(startedAt, finishedAt, options));
      resolve(settleResult(result, options));
    });
  });
}

async function runTestFiles(files, options = {}) {
  if (files.length === 0) {
    return {assertions: 0, failed: 1, notRun: [], ok: false, passed: 0,
      reasons: [FAILURE_REASON.NO_TEST_FILES], refusal: null, results: [], total: 0};
  }
  if (options.ledgerFile) rotateLedger(options.ledgerFile);
  const runFile = options.runFile ?? ((file) => runTestFile(file, options));
  const {results, notRun, refusal} = await runContinuousQueue(files, {
    jobs: options.jobs ?? DEFAULT_JOBS, runFile,
    onSettled: options.onSettled, dispatchGate: options.dispatchGate ?? null,
  });
  const failed = results.filter((result) => !result.ok).length;
  const assertions = results.reduce((total, result) => total + result.assertions, 0);
  return {assertions, failed, notRun, ok: failed === 0 && refusal === null,
    passed: results.length - failed, reasons: NO_FAILURE_REASONS, refusal, results,
    total: results.length};
}

// Substring filter over the provided test file paths (`--filter <substring>`).
// Filtering an explicit non-empty file list down to nothing fails closed —
// a typo in the filter must never look like a passing empty run.
function filterTestFiles(files, filter) {
  if (!filter) return files;
  return files.filter((file) => file.includes(filter));
}

async function main() {
  let options;
  let dispatchGate;
  try {
    options = parseOptions(process.argv.slice(2));
    dispatchGate = dispatchGateFromEnv(process.env);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return FAILURE_EXIT_CODE;
  }
  const files = filterTestFiles(options.files, options.filter);
  if (options.filter && options.files.length > 0 && files.length === 0) {
    process.stderr.write(`${FAILURE_REASON.NO_FILTER_MATCHES}\n`);
    return FAILURE_EXIT_CODE;
  }
  const report = executionSections(files, process.env, {jobs: options.jobs});
  const runOptions = {
    ...options, dispatchGate,
    ledgerFile: path.resolve(process.cwd(), TEST_RESULTS_LEDGER_FILE),
    onSettled: report.settled,
  };
  const summary = await runTestFiles(files, runOptions);
  if (summary.reasons.length > 0) {
    process.stderr.write(`${summary.reasons.join(REASON_SEPARATOR)}\n`);
  }
  if (summary.refusal) writeDispatchRefusal(summary.refusal);
  if (summary.refusal && summary.notRun.length > 0) {
    process.stdout.write(formatNotRunLine(summary.refusal.refusal, summary.notRun));
  }
  process.stdout.write(`${formatTestFilesSummary(summary)}\n`);
  const firstByFile = new Map(summary.results.map((result) => [result.file, result]));
  const retried = new Map();
  const status = summary.refusal ? summary.refusal.status :
    summary.ok ? SUCCESS_EXIT_CODE : await retryFailedOnce(summary, runOptions,
      {runFile: async (file, fileOptions) => {
        const result = await runTestFile(file, fileOptions);
        retried.set(file, result);
        const first = firstByFile.get(file);
        if (first) report.settled(first, result);
        return result;
      }});
  report.end(summary, retried, status);
  return status;
}

// The first attempt's output moves aside before the retry reopens its path,
// so both attempts stay on disk. A file that never started left none.
function retainFirstAttempt(result) {
  if (!result.outputFile) return;
  const retained = `${result.outputFile.slice(0, -TAP_RESULT_SUFFIX.length)}` +
    `${FIRST_ATTEMPT_RESULT_SUFFIX}${TAP_RESULT_SUFFIX}`;
  renameSync(result.outputFile, retained);
  renameSync(result.stderrFile, `${retained}${STDERR_RESULT_SUFFIX}`);
}

/**
 * The one summary line a run of test files ends with. A lab run that merges
 * several machines' verdicts prints the same line, from this owner.
 * @param {{total: number, passed: number, failed: number, assertions: number}} summary
 * @return {string}
 */
function formatTestFilesSummary(summary) {
  return `# test-files total=${summary.total} pass=${summary.passed} ` +
    `fail=${summary.failed} assertions=${summary.assertions}`;
}

// The runner's own stdout lines, as a reader of a finished run matches them -
// verdict (printTestResult), retried-once outcome (retryFailedOnce), summary
// (formatTestFilesSummary) - and the classified runner's plan and signalled
// batch lines and a placed run's relay prefix, formatted below.
const TEST_FILE_LINE = Object.freeze({
  VERDICT: /^(ok|not ok) (\S+) \((\d+) assertions, \d+ms\)$/u,
  VERDICT_HEAD: /^(?:ok|not ok) [^\s\d]/u,
  RETRIED_PASS: /^# retried-once pass (\S+)$/u,
  SUMMARY: /^# test-files total=(\d+) pass=\d+ fail=\d+ assertions=\d+$/u,
  PLANNED: /^# test-files planned=(\d+)$/u,
  BATCH_SIGNAL: /^# test-files batch ended by (\S+):/u,
  RELAYED_PREFIX: /^\[[^\]]+\] /u,
});
const RED_VERDICT = 'not ok';
const READER_SHAPES = Object.freeze(['VERDICT', 'SUMMARY', 'PLANNED', 'BATCH_SIGNAL']);
const formatPlannedLine = (files) => `# test-files planned=${files}`;
const formatBatchSignalLine = (signal, files) =>
  `# test-files batch ended by ${signal}: ${files} file(s) may have no verdict`;
const relayedLine = (name, line) => `[${name}] ${line}`;

/**
 * What a run's stdout says about its files, fed one line at a time, relayed
 * lines read as the controller's own. A file's last verdict line decides it
 * (a placed run's controller decides a lab red again later in the stream; a
 * retry prints its own verdict). Memory is one entry per file, never output.
 * @return {{read: Function, result: Function}}
 */
function testFileVerdictReader() {
  const red = new Map();
  const seen = {summaries: 0, summarised: 0, planned: 0, unread: 0, signal: null};
  return {
    read(text, whole = true) {
      const line = text.replace(TEST_FILE_LINE.RELAYED_PREFIX, '');
      const [verdict, summary, planned, signal] =
        READER_SHAPES.map((shape) => TEST_FILE_LINE[shape].exec(line));
      if (!whole) {
        seen.unread += TEST_FILE_LINE.VERDICT_HEAD.test(line) ? 1 : 0;
      } else if (verdict) {
        red.set(verdict[2], verdict[1] === RED_VERDICT);
      } else if (summary) {
        seen.summaries += 1;
        seen.summarised += Number(summary[1]);
      } else if (planned) {
        seen.planned += Number(planned[1]);
      } else if (signal) {
        seen.signal ??= signal[1];
      }
    },
    result: () => ({...seen,
      runner: red.size + seen.summaries + seen.planned + seen.unread > 0 || Boolean(seen.signal),
      failing: [...red].filter(([, isRed]) => isRed).map(([file]) => file)}),
  };
}

function shouldRetryFailedOnce(summary, env) {
  return env[RETRY_FAILED_ONCE_ENV] === RETRY_FAILED_ONCE_ENABLED &&
    summary.failed > 0 &&
    summary.failed <= AUTOMATIC_RERUN_MAX_FILES &&
    summary.results.length > 0;
}

// The policy above, as one exported unit so a witness can hold it: the
// rerun happens only under the declared environment and the cap, every
// rerun is written to `write`, and a standalone failure stays red.
async function retryFailedOnce(summary, options = {}, {
  env = process.env,
  runFile = runTestFile,
  write = (line) => process.stdout.write(line),
} = {}) {
  if (summary.refusal) return summary.refusal.status;
  if (!shouldRetryFailedOnce(summary, env)) return FAILURE_EXIT_CODE;
  const failedResults = summary.results.filter((result) => !result.ok);
  write(
    `# retry-failed-once: rerunning ${failedResults.length}` +
    RETRY_FAILED_ONCE_BANNER_SUFFIX,
  );
  let retriedAllGreen = true;
  const findings = [];
  for (const failed of failedResults) {
    const {file} = failed;
    retainFirstAttempt(failed);
    const retried = await runFile(file, {...options, attempt: RETRY_ATTEMPT});
    const retriedOutcome = retried.ok ?
      RETRY_FAILED_ONCE_OUTCOME.PASS :
      RETRY_FAILED_ONCE_OUTCOME.FAIL;
    // This line's shape is read by the placement controller (lab/probe.js).
    write(`# retried-once ${retriedOutcome} ${file}\n`);
    if (!retried.ok) retriedAllGreen = false;
    if (retried.ok) {
      findings.push(`${PASSED_ON_RETRY_FINDING_PREFIX}${file}` +
        `${FINDING_SEPARATOR}${failed.firstFailureLine}\n`);
    }
  }
  // A pass on retry is green and still a finding: the run ends by naming
  // each one with the line its first attempt failed on.
  for (const finding of findings) write(finding);
  return retriedAllGreen ? SUCCESS_EXIT_CODE : FAILURE_EXIT_CODE;
}

const IS_MAIN = path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url);
if (IS_MAIN) process.exitCode = await main();

export {
  RETRY_FAILED_ONCE_ENABLED, RETRY_FAILED_ONCE_ENV, TEST_FILE_LINE, TEST_HEAP_ENV,
  TEST_NODE_ARGS, TEST_RESULTS_LEDGER_ROTATE_BYTES, analyzeTapOutput, filterTestFiles,
  formatBatchSignalLine, formatPlannedLine, formatTestFilesSummary, parseOptions, relayedLine,
  retryFailedOnce, runTestFile, runTestFileSync, runTestFiles, testFileVerdictReader, testNodeArgs,
};
