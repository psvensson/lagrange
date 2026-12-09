#!/usr/bin/env node
// Current-main test hotspot profiler: wall-clock, wait4(2) aggregate CPU-seconds
// (main + worker_threads + waited subprocesses), RSS, TAP verdict, V8 --cpu-prof.

import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';
import {gitProcessEnvironment} from '../checks/git-process-environment.js';
import {extractTimeoutDeclarations} from '../checks/test-timeout-declarations.js';
import {analyzeTapOutput, testNodeArgs} from '../run-test-files.js';
import {
  DISPATCH_GATE_INTERVAL_MS_ENV, DISPATCH_GATE_REFUSAL_FILE_ENV,
  DISPATCH_GATE_THERMAL_ENV, runContinuousQueue,
} from '../test-dispatch-gate.js';
import {EXECUTION_SECTIONS_ENV, describeCheckout} from '../test-execution-report.js';
import {resolveTestMachineFactor, scaleByMachineFactor} from '../test-machine-factor.js';
const CFG = Object.freeze({
  SCHEMA: 'lagrange-hotspot-profile/v1', TIME_BIN: '/usr/bin/time', TIME_OUT: '-o', TIME_F: '-f',
  TIME_FMT: '{"realSec":%e,"userSec":%U,"sysSec":%S,"maxRssKb":%M,"exit":%x}', KILL: 'SIGKILL',
  UTF8: 'utf8', NL: '\n', COMMENT: '#', PARENT: '..', WRITE: 'w', IGNORE: 'ignore',
  TMP: 'lagrange-hotspot-prof-', PROF_EXT: '.cpuprofile', PROF_FLAG: '--cpu-prof',
  PROF_DIR: '--cpu-prof-dir=', ANON_FN: '(anonymous)', SEP: '\u0000', EV_ERR: 'error',
  EV_CLOSE: 'close', BASE_LBL: 'baseline', CURR_LBL: 'current', TEST_DIR: 'test',
  CONV_DIR: 'test/convergence', TEST_EXT: '.test.js', PASS: 'PASS', FAIL: 'FAIL', NA: 'n/a',
  CLEAN: 'clean', DIRTY: 'dirty', UNKNOWN: 'unknown', PLUS: '+', GAP: '  ',
  HEADER: 'OK    WALL(s)  CPU(s)   USER(s)  SYS(s)   CPU/W  RSS(MB)  ASRT  BOTTLENECK',
  CMP_HEADER: 'WALL(b->a)        WALL_D          CPU(b->a)         CPU_D           ASRT      FILE',
  MSG_TIME_STR: 'time metrics payload must be a string', MSG_TIME_EMPTY: 'timeBinary is empty',
  MSG_CPU_PROF: 'invalid V8 .cpuprofile structure', MSG_NO_FILES: 'no test files specified',
  GNU_EXIT: 'Command exited with non-zero status ', GNU_SIG: 'Command terminated by signal ',
});
const NUM = Object.freeze({
  JOBS: 1, BUDGET_MS: 600000, CPU_PROF_TOP: 0, TOP_FNS: 15, TAP_CAP_SEC: 30, MS_PER_SEC: 1000,
  NS_PER_SEC: 1e9, US_PER_MS: 1000, KIB_PER_MIB: 1024, PCT: 100, SEC_DEC: 4, RATIO_DEC: 3,
  MS_DEC: 3, PCT_DEC: 2, JSON_INDENT: 2, SHA_LEN: 9, MAX_TAP_BYTES: 64 * 1024 * 1024, STDIN_FD: 0,
  W_ST: 4, W_NUM: 7, W_RATIO: 5, W_RSS: 7, W_ASRT: 4, W_BOT: 36, W_PAIR: 16, W_DELTA: 14,
  W_ASRT_P: 8, W_DEC: 2,
});
const STRIPPED_ENV = Object.freeze([
  'NODE_TEST_CONTEXT', EXECUTION_SECTIONS_ENV, 'LAGRANGE_EXECUTION_CONTEXT',
  DISPATCH_GATE_INTERVAL_MS_ENV, DISPATCH_GATE_REFUSAL_FILE_ENV, DISPATCH_GATE_THERMAL_ENV,
]);
const TAP_ENV = Object.freeze({
  TAP_ALLOW_INCOMPLETE_COVERAGE: '1', TAP_FAIL_SKIP: '1', TAP_FAIL_TODO: '1',
  _TAPJS_PROCESSINFO_COVERAGE_: '0',
});
const EXCLUDED_FRAMES = Object.freeze(new Set(['(idle)', '(root)']));
const RATIO = Object.freeze({SLEEP: 0.15, SINGLE_LOW: 0.7, SINGLE_HIGH: 1.1, AMPLIFIED: 1.5});
const BOTTLENECK = Object.freeze({
  UNMEASURED: 'unmeasured', SLEEP_BOUND: 'sleep-bound', IO_MIXED: 'io-or-wait-mixed',
  SINGLE_THREAD_CPU: 'single-thread-cpu', MODERATE_PARALLEL: 'moderate-parallel-cpu',
  AMPLIFIED: 'multi-thread-or-subprocess-amplified',
});
const ERR = Object.freeze({
  TIME_UNAVAILABLE: 'TIME_BINARY_UNAVAILABLE', TIME_INVALID: 'TIME_METRICS_INVALID',
  CPU_PROF_INVALID: 'CPU_PROFILE_INVALID', COMPARE_INVALID: 'COMPARE_SCHEMA_INVALID',
  INVALID_OPT: 'INVALID_OPTION', MISSING_FILE: 'MISSING_TEST_FILE', TIMEOUT: 'UNRESOLVED_TIMEOUT',
});
const REG = Object.freeze({OK_FAILED: 'ok-failed', ASSERTIONS_DECREASED: 'assertions-decreased'});
const FLAG = Object.freeze({
  JOBS: '--jobs', OUT: '--out', PRESET: '--preset', CPU_PROF_TOP: '--cpu-prof-top',
  COMPARE: '--compare', TIMEOUT_MS: '--timeout-ms', STDIN: '--stdin', PREFIX: '-', EQ: '=',
});
const PRESET_SPECS = Object.freeze({
  'tooling-top': Object.freeze({dir: CFG.TEST_DIR, stems: Object.freeze([
    'scripts/code-navigability-budget', 'scripts/check-guideline-navigability',
    'scripts/fallback-branch-census', 'scripts/test-placement', 'scripts/push-gate-change-proof',
    'scripts/local-corpus', 'scripts/publish-head', 'scripts/selected-obligation-prerequisites',
    'scripts/proof-receipt-execution-report', 'scripts/run-test-files',
    'scripts/run-classified-test-files', 'scripts/content-bound-review-and-interaction-proof',
    'scripts/test-subsystem-classification', 'scripts/benchmark-artifact-hooks', 'solve/commands',
  ])}),
  'convergence-top': Object.freeze({dir: CFG.CONV_DIR, stems: Object.freeze([
    'dt-placement-owner-formation-drain', 'dt-formation-joint-admission-release-liveness',
    'dt-formation-declared-size-latch', 'dt6-cpu-saturation-missed-budget-spike',
    'dt6-cpu-saturation-frequency-threshold', 'dt6-rebalancer-timeout-detection-network',
    'dt6-rebalancer-timeout-orchestration-network', 'dt6-voter-surplus-promotion-drain-livelock',
    'dt6-priority-recovery-add-dispatch-cadence', 'dt6-learner-promotion-proof-channel-wake',
  ])}),
});
const DEFAULT_RUN_OPTS = Object.freeze({files: [], preset: null, jobs: NUM.JOBS,
  timeoutMs: NUM.BUDGET_MS, cpuProfTop: NUM.CPU_PROF_TOP, timeBinary: CFG.TIME_BIN, env: {},
  outPath: null});
const NULL_METRICS = Object.freeze({realSec: null, userSec: null, sysSec: null,
  cpuSec: null, maxRssKb: null});
const roundNum = (val, dec) => Number(val.toFixed(dec));
const isNonNeg = (val) => Number.isFinite(val) && val >= 0;
const typedError = (code, message) => Object.assign(new Error(message), {code});
const validTime = (p) => Boolean(p && typeof p === 'object') && isNonNeg(p.realSec) &&
  isNonNeg(p.userSec) && isNonNeg(p.sysSec) && isNonNeg(p.maxRssKb) && Number.isInteger(p.exit);

function parseTimeMetrics(rawText) {
  if (typeof rawText !== 'string') throw typedError(ERR.TIME_INVALID, CFG.MSG_TIME_STR);
  const lines = rawText.split(CFG.NL).map((l) => l.trim()).filter(Boolean);
  const two = lines.length === 2 &&
    (lines[0].startsWith(CFG.GNU_EXIT) || lines[0].startsWith(CFG.GNU_SIG));
  if (lines.length !== 1 && !two) throw typedError(ERR.TIME_INVALID, `bad time: ${rawText}`);
  let p;
  try {
    p = JSON.parse(lines[lines.length - 1]);
  } catch (err) {
    throw typedError(ERR.TIME_INVALID, `invalid time JSON: ${err.message}`);
  }
  if (!validTime(p)) throw typedError(ERR.TIME_INVALID, `malformed time fields: ${rawText}`);
  return {realSec: roundNum(p.realSec, NUM.SEC_DEC), userSec: roundNum(p.userSec, NUM.SEC_DEC),
    sysSec: roundNum(p.sysSec, NUM.SEC_DEC), cpuSec: roundNum(p.userSec + p.sysSec, NUM.SEC_DEC),
    maxRssKb: p.maxRssKb, exit: p.exit};
}
function classifyProfileBottleneck(ratio) {
  if (!isNonNeg(ratio)) return BOTTLENECK.UNMEASURED;
  else if (ratio < RATIO.SLEEP) return BOTTLENECK.SLEEP_BOUND;
  else if (ratio < RATIO.SINGLE_LOW) return BOTTLENECK.IO_MIXED;
  else if (ratio <= RATIO.SINGLE_HIGH) return BOTTLENECK.SINGLE_THREAD_CPU;
  else if (ratio <= RATIO.AMPLIFIED) return BOTTLENECK.MODERATE_PARALLEL;
  else return BOTTLENECK.AMPLIFIED;
}
function recordCpuSample(node, deltaUs, totals) {
  const cf = node?.callFrame;
  const raw = typeof cf?.functionName === 'string' ? cf.functionName : '';
  if (!cf || !isNonNeg(deltaUs) || EXCLUDED_FRAMES.has(raw)) return 0;
  const functionName = raw || CFG.ANON_FN;
  const url = typeof cf.url === 'string' ? cf.url : '';
  const lineNumber = Number.isInteger(cf.lineNumber) && cf.lineNumber >= 0 ? cf.lineNumber + 1 : 0;
  const key = `${functionName}${CFG.SEP}${url}${CFG.SEP}${lineNumber}`;
  const prev = totals.get(key) ?? {functionName, url, lineNumber, selfTimeUs: 0};
  prev.selfTimeUs += deltaUs;
  totals.set(key, prev);
  return deltaUs;
}
function accumulateCpuProfile(profile, totals) {
  const ok = profile && Array.isArray(profile.nodes) && Array.isArray(profile.samples) &&
    Array.isArray(profile.timeDeltas) && profile.samples.length === profile.timeDeltas.length;
  if (!ok) throw typedError(ERR.CPU_PROF_INVALID, CFG.MSG_CPU_PROF);
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  return profile.samples.reduce((s, id, i) =>
    s + recordCpuSample(byId.get(id), profile.timeDeltas[i], totals), 0);
}
const rankCpuFrames = (totals, activeUs, topN) => [...totals.values()]
  .sort((a, b) => b.selfTimeUs - a.selfTimeUs || a.functionName.localeCompare(b.functionName) ||
    a.url.localeCompare(b.url) || a.lineNumber - b.lineNumber).slice(0, topN).map((e) => ({
    functionName: e.functionName, url: e.url, lineNumber: e.lineNumber,
    selfTimeMs: roundNum(e.selfTimeUs / NUM.US_PER_MS, NUM.MS_DEC),
    selfPct: activeUs > 0 ? roundNum((e.selfTimeUs / activeUs) * NUM.PCT, NUM.PCT_DEC) : 0,
  }));
function summarizeCpuProfile(profile, topN = NUM.TOP_FNS) {
  const totals = new Map();
  return rankCpuFrames(totals, accumulateCpuProfile(profile, totals), topN);
}
function summarizeDelta(b, a) {
  const both = Number.isFinite(b) && Number.isFinite(a);
  const deltaSec = both ? roundNum(a - b, NUM.SEC_DEC) : null;
  const deltaPct = both && b > 0 ? roundNum((deltaSec / b) * NUM.PCT, NUM.PCT_DEC) : null;
  return {beforeSec: b, afterSec: a, deltaSec, deltaPct};
}
function compareFileEntry(before, after, regressions) {
  const b = before ?? {ok: null, assertions: null, wallSec: null, cpuSec: null};
  if (after.ok !== true) {
    regressions.push({file: after.file, reason: REG.OK_FAILED, beforeOk: b.ok, afterOk: after.ok});
  }
  if (before && after.assertions < before.assertions) {
    regressions.push({file: after.file, reason: REG.ASSERTIONS_DECREASED,
      beforeAssertions: before.assertions, afterAssertions: after.assertions});
  }
  return {file: after.file, beforeOk: b.ok, afterOk: after.ok, beforeAssertions: b.assertions,
    afterAssertions: after.assertions,
    assertionsDelta: before ? after.assertions - before.assertions : null,
    wall: summarizeDelta(b.wallSec, after.wallSec), cpu: summarizeDelta(b.cpuSec, after.cpuSec)};
}
function compareProfiles(baseline, current) {
  for (const [rep, lbl] of [[baseline, CFG.BASE_LBL], [current, CFG.CURR_LBL]]) {
    if (!rep || rep.schema !== CFG.SCHEMA || !Array.isArray(rep.files)) {
      throw typedError(ERR.COMPARE_INVALID, `${lbl} profile must match schema ${CFG.SCHEMA}`);
    }
  }
  const byFile = new Map(baseline.files.map((e) => [e.file, e]));
  const regressions = [];
  const files = current.files.map((a) => compareFileEntry(byFile.get(a.file) ?? null, a,
    regressions));
  const matched = files.filter((r) => r.beforeOk !== null);
  const cpuM = matched.filter((r) => Number.isFinite(r.cpu.deltaSec));
  const sum = (arr, fn) => roundNum(arr.reduce((acc, r) => acc + fn(r), 0), NUM.SEC_DEC);
  return {ok: regressions.length === 0, regressions, matchedFiles: matched.length, files,
    aggregate: {
      suiteWall: summarizeDelta(baseline.suiteWallSec, current.suiteWallSec),
      sumFileWall: summarizeDelta(sum(matched, (r) => r.wall.beforeSec),
        sum(matched, (r) => r.wall.afterSec)),
      totalCpu: summarizeDelta(sum(cpuM, (r) => r.cpu.beforeSec), sum(cpuM, (r) => r.cpu.afterSec)),
    }};
}

const fmtNum = (v, dec, w) => (Number.isFinite(v) ? v.toFixed(dec) : CFG.NA).padStart(w);
const fmtPair = (d) => `${fmtNum(d.beforeSec, NUM.W_DEC, 0)}->${fmtNum(d.afterSec, NUM.W_DEC, 0)}`
  .padStart(NUM.W_PAIR);
const fmtDelta = (d) => {
  if (!Number.isFinite(d.deltaSec)) return CFG.NA.padStart(NUM.W_DELTA);
  const s = d.deltaSec > 0 ? CFG.PLUS : '';
  const pct = Number.isFinite(d.deltaPct) ? ` (${s}${d.deltaPct.toFixed(1)}%)` : '';
  return `${s}${d.deltaSec.toFixed(NUM.W_DEC)}s${pct}`.padStart(NUM.W_DELTA);
};
const formatCpuProfLines = (files) => files.flatMap((e) =>
  e.cpuProfileTopFunctions?.length > 0 ? [`${CFG.NL}# V8 --cpu-prof top self-time: ${e.file}`,
    ...e.cpuProfileTopFunctions.map((fn) => `  ${fn.selfTimeMs.toFixed(1).padStart(NUM.W_NUM)}ms ` +
      `(${fn.selfPct.toFixed(1).padStart(NUM.W_RATIO)}%) ${fn.functionName} ` +
      `[${fn.url ? `${fn.url}:${fn.lineNumber}` : CFG.NA}]`)] : []);
const formatComparisonLines = (cmp) => [
  `${CFG.NL}# Comparison vs baseline (${cmp.matchedFiles} matched)`, CFG.CMP_HEADER,
  ...cmp.files.map((r) => [fmtPair(r.wall), fmtDelta(r.wall), fmtPair(r.cpu), fmtDelta(r.cpu),
    `${r.beforeAssertions ?? CFG.NA}->${r.afterAssertions}`.padStart(NUM.W_ASRT_P), r.file]
    .join(CFG.GAP)),
  `# Aggregate Wall-Clock Δ: ${fmtDelta(cmp.aggregate.sumFileWall).trim()} | ` +
    `Aggregate CPU-Seconds Δ: ${fmtDelta(cmp.aggregate.totalCpu).trim()}`,
  ...cmp.regressions.map((reg) => `# REGRESSION ${reg.reason}: ${reg.file}`),
];
function formatProfileTable(report, comparison = null) {
  const sha = report.commitSha ? report.commitSha.slice(0, NUM.SHA_LEN) : CFG.UNKNOWN;
  const rows = report.files.map((e) => [
    (e.ok ? CFG.PASS : CFG.FAIL).padEnd(NUM.W_ST), fmtNum(e.wallSec, NUM.W_DEC, NUM.W_NUM),
    fmtNum(e.cpuSec, NUM.W_DEC, NUM.W_NUM), fmtNum(e.userSec, NUM.W_DEC, NUM.W_NUM),
    fmtNum(e.sysSec, NUM.W_DEC, NUM.W_NUM), fmtNum(e.cpuToWallRatio, NUM.W_DEC, NUM.W_RATIO),
    fmtNum(Number.isFinite(e.maxRssKb) ? e.maxRssKb / NUM.KIB_PER_MIB : null, 1, NUM.W_RSS),
    String(e.assertions).padStart(NUM.W_ASRT), e.bottleneck.padEnd(NUM.W_BOT), e.file,
  ].join(CFG.GAP));
  const lines = [`# ${report.schema} commit=${sha} (${report.clean ? CFG.CLEAN : CFG.DIRTY}) ` +
    `host=${report.host} cpus=${report.cpus} jobs=${report.jobs} ` +
    `suiteWall=${report.suiteWallSec.toFixed(2)}s sumWall=${report.sumFileWallSec.toFixed(2)}s ` +
    `totalCpu=${report.totalCpuSec.toFixed(2)}s (user=${report.totalUserSec.toFixed(2)}s ` +
    `sys=${report.totalSysSec.toFixed(2)}s)`, CFG.HEADER, ...rows,
  ...formatCpuProfLines(report.files), ...(comparison ? formatComparisonLines(comparison) : [])];
  return `${lines.join(CFG.NL)}${CFG.NL}`;
}

function assertTimeBinaryExecutable(timeBinary) {
  if (typeof timeBinary !== 'string' || !timeBinary) {
    throw typedError(ERR.TIME_UNAVAILABLE, CFG.MSG_TIME_EMPTY);
  }
  try {
    fs.accessSync(timeBinary, fs.constants.X_OK);
  } catch (err) {
    throw typedError(ERR.TIME_UNAVAILABLE, `missing time binary ${timeBinary}: ${err.message}`);
  }
}
function buildTestEnvironment(absFile, cwd, extraEnv) {
  const env = {...gitProcessEnvironment({...process.env, ...extraEnv}), ...TAP_ENV};
  for (const key of STRIPPED_ENV) delete env[key];
  if (env.TAP_TIMEOUT !== undefined) return env;
  const {milliseconds, hasDeclaration, problems} =
    extractTimeoutDeclarations(fs.readFileSync(absFile, CFG.UTF8), absFile, {cwd, env});
  if (problems.length > 0) throw typedError(ERR.TIMEOUT, problems.join(CFG.NL));
  const sec = Math.ceil(milliseconds / NUM.MS_PER_SEC);
  const defSec = Math.ceil(scaleByMachineFactor(
    NUM.TAP_CAP_SEC * NUM.MS_PER_SEC, resolveTestMachineFactor(env)) / NUM.MS_PER_SEC);
  const declared = hasDeclaration ? (sec > NUM.TAP_CAP_SEC ? sec : null) : defSec;
  const floor = Number.parseInt(env.TAP_TIMEOUT_FLOOR ?? '', 10);
  const resolved = Math.max(declared ?? 0, Number.isInteger(floor) && floor > 0 ? floor : 0);
  if (resolved > 0) env.TAP_TIMEOUT = String(resolved);
  return env;
}
const spawnWithBudget = (cmd, args, opts, budgetMs, errCode = null) =>
  new Promise((resolve, reject) => {
    let timedOut = false;
    const child = spawn(cmd, args, opts);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill(CFG.KILL);
    }, budgetMs).unref();
    child.on(CFG.EV_ERR, (err) => reject(clearTimeout(timer) ||
      (errCode ? typedError(errCode, err.message) : err)));
    child.on(CFG.EV_CLOSE, (exitStatus, signal) => resolve(clearTimeout(timer) ||
      {exitStatus, signal, timedOut}));
  });
function finalizeTimedRun({target, stdoutFile, metricsFile, exitStatus, signal, timedOut,
  wallSec}) {
  const analysis = fs.statSync(stdoutFile).size <= NUM.MAX_TAP_BYTES ?
    analyzeTapOutput(fs.readFileSync(stdoutFile, CFG.UTF8)) :
    {assertions: 0, reasons: [`TAP output exceeded ${NUM.MAX_TAP_BYTES} bytes`]};
  const reasons = [...analysis.reasons];
  if (timedOut) reasons.push(`test process timed out after ${wallSec}s`);
  if (signal) reasons.push(`test process received ${signal}`);
  if (exitStatus !== 0) reasons.push(`test process exited ${exitStatus}`);
  const hasMetrics = fs.existsSync(metricsFile);
  if (!hasMetrics && !timedOut) {
    throw typedError(ERR.TIME_INVALID, `missing time metrics: ${target.relativeFile}`);
  }
  const m = hasMetrics ? parseTimeMetrics(fs.readFileSync(metricsFile, CFG.UTF8)) : NULL_METRICS;
  const ratio = m.cpuSec !== null && wallSec > 0 ?
    roundNum(m.cpuSec / wallSec, NUM.RATIO_DEC) : null;
  return {file: target.relativeFile, ok: reasons.length === 0, assertions: analysis.assertions,
    status: exitStatus, wallSec, realSec: m.realSec, userSec: m.userSec, sysSec: m.sysSec,
    cpuSec: m.cpuSec, cpuToWallRatio: ratio, maxRssKb: m.maxRssKb,
    bottleneck: classifyProfileBottleneck(ratio), reasons};
}
async function runTimedTestFile({target, cwd, env, timeBinary, budgetMs, workDir, index}) {
  const stdoutFile = path.join(workDir, `run-${index}.tap`);
  const metricsFile = path.join(workDir, `run-${index}.time`);
  const stdoutFd = fs.openSync(stdoutFile, CFG.WRITE);
  let stderrFd = -1;
  let run;
  try {
    stderrFd = fs.openSync(path.join(workDir, `run-${index}.stderr`), CFG.WRITE);
    const args = [CFG.TIME_OUT, metricsFile, CFG.TIME_F, CFG.TIME_FMT,
      process.execPath, ...testNodeArgs(env), target.absoluteFile];
    const startedNs = process.hrtime.bigint();
    const res = await spawnWithBudget(timeBinary, args, {cwd, env, stdio: [CFG.IGNORE, stdoutFd,
      stderrFd]}, budgetMs, ERR.TIME_UNAVAILABLE);
    const wallSec = roundNum(Number(process.hrtime.bigint() - startedNs) / NUM.NS_PER_SEC,
      NUM.SEC_DEC);
    run = {target, stdoutFile, metricsFile, ...res, wallSec};
  } finally {
    fs.closeSync(stdoutFd);
    if (stderrFd >= 0) fs.closeSync(stderrFd);
  }
  return finalizeTimedRun(run);
}
async function collectCpuProfile({target, cwd, env, budgetMs, workDir, index}) {
  const profDir = path.join(workDir, `cpuprof-${index}`);
  fs.mkdirSync(profDir, {recursive: true});
  await spawnWithBudget(process.execPath, [...testNodeArgs(env), CFG.PROF_FLAG,
    `${CFG.PROF_DIR}${profDir}`, target.absoluteFile], {cwd, env, stdio: CFG.IGNORE}, budgetMs);
  const files = fs.readdirSync(profDir).filter((name) => name.endsWith(CFG.PROF_EXT));
  if (files.length === 0) throw typedError(ERR.CPU_PROF_INVALID, `no prof: ${target.relativeFile}`);
  const totals = new Map();
  const activeUs = files.reduce((sum, name) => sum + accumulateCpuProfile(
    JSON.parse(fs.readFileSync(path.join(profDir, name), CFG.UTF8)), totals), 0);
  return rankCpuFrames(totals, activeUs, NUM.TOP_FNS);
}
function resolveTargets(files, preset, cwd) {
  const spec = preset ? PRESET_SPECS[preset] : null;
  if (preset && !spec) throw typedError(ERR.INVALID_OPT, `bad preset: ${preset}`);
  const unique = [...new Set([
    ...(spec ? spec.stems.map((s) => `${spec.dir}/${s}${CFG.TEST_EXT}`) : []), ...files])];
  if (unique.length === 0) throw typedError(ERR.INVALID_OPT, CFG.MSG_NO_FILES);
  return unique.map((file) => {
    const absoluteFile = path.resolve(cwd, file);
    const relativeFile = path.relative(cwd, absoluteFile);
    const bad = relativeFile.startsWith(CFG.PARENT) || path.isAbsolute(relativeFile) ||
      !fs.existsSync(absoluteFile) || !fs.statSync(absoluteFile).isFile();
    if (bad) throw typedError(ERR.MISSING_FILE, `invalid test file: ${file}`);
    return {absoluteFile, relativeFile};
  });
}
async function runHotspotProfile(options = {}) {
  const cfg = {...DEFAULT_RUN_OPTS, cwd: process.cwd()};
  for (const [k, v] of Object.entries(options)) if (v !== undefined) cfg[k] = v;
  assertTimeBinaryExecutable(cfg.timeBinary);
  const targets = resolveTargets(cfg.files, cfg.preset, cfg.cwd);
  const byFile = new Map(targets.map((t) => [t.relativeFile, t]));
  const envFor = (t) => buildTestEnvironment(t.absoluteFile, cfg.cwd, cfg.env);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), CFG.TMP));
  const startedAt = new Date().toISOString();
  const suiteStartNs = process.hrtime.bigint();
  try {
    const {results} = await runContinuousQueue(targets.map((target, index) => ({target, index})), {
      jobs: cfg.jobs,
      runFile: ({target, index}) => runTimedTestFile({target, cwd: cfg.cwd, env: envFor(target),
        timeBinary: cfg.timeBinary, budgetMs: cfg.timeoutMs, workDir, index}),
    });
    results.sort((a, b) => (b.cpuSec ?? -1) - (a.cpuSec ?? -1) ||
      b.wallSec - a.wallSec || a.file.localeCompare(b.file));
    for (let i = 0; i < Math.min(cfg.cpuProfTop, results.length); i += 1) {
      if (!Number.isFinite(results[i].cpuSec)) continue;
      const target = byFile.get(results[i].file);
      results[i].cpuProfileTopFunctions = await collectCpuProfile({target, cwd: cfg.cwd,
        env: envFor(target), budgetMs: cfg.timeoutMs, workDir, index: i});
    }
    const co = describeCheckout(cfg.cwd);
    const sum = (pick) => roundNum(results.reduce((a, x) => a + pick(x), 0), NUM.SEC_DEC);
    const report = {schema: CFG.SCHEMA, commitSha: co.head, treeSha: co.tree, clean: co.clean,
      host: os.hostname(), cpus: os.availableParallelism(), nodeVersion: process.version,
      machineFactor: resolveTestMachineFactor({...process.env, ...cfg.env}), jobs: cfg.jobs,
      startedAt, finishedAt: new Date().toISOString(),
      suiteWallSec: roundNum(Number(process.hrtime.bigint() - suiteStartNs) / NUM.NS_PER_SEC,
        NUM.SEC_DEC),
      sumFileWallSec: sum((i) => i.wallSec), totalUserSec: sum((i) => i.userSec ?? 0),
      totalSysSec: sum((i) => i.sysSec ?? 0), totalCpuSec: sum((i) => i.cpuSec ?? 0),
      files: results};
    if (cfg.outPath) {
      const out = path.resolve(cfg.cwd, cfg.outPath);
      fs.mkdirSync(path.dirname(out), {recursive: true});
      fs.writeFileSync(out, `${JSON.stringify(report, null, NUM.JSON_INDENT)}${CFG.NL}`, CFG.UTF8);
    }
    return report;
  } finally {
    fs.rmSync(workDir, {recursive: true, force: true});
  }
}

const parseIntFlag = (raw, flag, minVal) => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < minVal) throw typedError(ERR.INVALID_OPT, `bad ${flag}: ${raw}`);
  return n;
};
function applyCliFlag(opts, flag, val) {
  if (flag === FLAG.JOBS) opts.jobs = parseIntFlag(val, flag, 1);
  else if (flag === FLAG.OUT) opts.outPath = val;
  else if (flag === FLAG.PRESET) opts.preset = val;
  else if (flag === FLAG.CPU_PROF_TOP) opts.cpuProfTop = parseIntFlag(val, flag, 0);
  else if (flag === FLAG.COMPARE) opts.comparePath = val;
  else if (flag === FLAG.TIMEOUT_MS) opts.timeoutMs = parseIntFlag(val, flag, 1);
  else throw typedError(ERR.INVALID_OPT, `unknown option: ${flag}`);
}
function parseCliArgs(argv) {
  const opts = {...DEFAULT_RUN_OPTS, files: [], comparePath: null, stdin: false};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === FLAG.STDIN) opts.stdin = true;
    else if (!arg.startsWith(FLAG.PREFIX)) opts.files.push(arg);
    else {
      const eq = arg.indexOf(FLAG.EQ);
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      const val = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
      if (!val) throw typedError(ERR.INVALID_OPT, `${flag} requires a value`);
      applyCliFlag(opts, flag, val);
    }
  }
  return opts;
}
async function main(argv) {
  const opts = parseCliArgs(argv);
  if (opts.stdin) {
    opts.files.push(...fs.readFileSync(NUM.STDIN_FD, CFG.UTF8).split(CFG.NL).map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith(CFG.COMMENT)));
  }
  const report = await runHotspotProfile(opts);
  const cmp = opts.comparePath ? compareProfiles(
    JSON.parse(fs.readFileSync(path.resolve(opts.comparePath), CFG.UTF8)), report) : null;
  process.stdout.write(formatProfileTable(report, cmp));
  const cmpFail = cmp !== null && !cmp.ok;
  if (cmpFail) {
    for (const r of cmp.regressions) process.stderr.write(`regression (${r.reason}): ${r.file}\n`);
  }
  return report.files.some((e) => !e.ok) || cmpFail ? 1 : 0;
}
if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}${CFG.NL}`);
    process.exitCode = 1;
  }
}
export {classifyProfileBottleneck, compareProfiles, formatProfileTable, parseTimeMetrics,
  runHotspotProfile, summarizeCpuProfile};
