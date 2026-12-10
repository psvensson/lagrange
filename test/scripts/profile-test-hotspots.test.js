import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  classifyProfileBottleneck,
  compareProfiles,
  formatProfileTable,
  parseTimeMetrics,
  runHotspotProfile,
  summarizeCpuProfile,
} from '../../scripts/execution-census/profile-test-hotspots.js';

const PROFILER_CLI_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../scripts/execution-census/profile-test-hotspots.js',
);

const CPU_AMPLIFIED_SCRIPT = [
  'import assert from "node:assert/strict";',
  'import {spawn} from "node:child_process";',
  'import test from "node:test";',
  'import {Worker} from "node:worker_threads";',
  'const BURN_MS = 700;',
  'const WORKER_COUNT = 3;',
  'function burn(ms) {',
  '  const end = Date.now() + ms;',
  '  let acc = 0;',
  '  while (Date.now() < end) {',
  '    for (let i = 0; i < 20000; i += 1) acc = (acc + i) & 0x7fffffff;',
  '  }',
  '  return acc;',
  '}',
  'const CHILD_CODE = "const end = Date.now() + 700; let a = 0; while (Date.now() < end) { " +',
  '  "for (let i = 0; i < 20000; i += 1) a = (a + i) & 0x7fffffff; } " +',
  '  "if (a < 0) process.exit(2);";',
  'test("workers and child subprocess amplify cpu", async () => {',
  '  const workers = Array.from({length: WORKER_COUNT}, () => {',
  '    const worker = new Worker(CHILD_CODE, {eval: true, execArgv: []});',
  '    return new Promise((res, rej) => {',
  '      worker.on("error", rej);',
  '      worker.on("exit", (code) => res(code));',
  '    });',
  '  });',
  '  const child = spawn(process.execPath, ["-e", CHILD_CODE], {stdio: "ignore"});',
  '  const childDone = new Promise((res, rej) => {',
  '    child.on("error", rej);',
  '    child.on("close", (code) => res(code));',
  '  });',
  '  const mainAcc = burn(BURN_MS);',
  '  const codes = await Promise.all([...workers, childDone]);',
  '  for (const code of codes) assert.equal(code, 0);',
  '  assert.ok(mainAcc >= 0);',
  '});',
].join('\n');

const SLEEP_BOUND_SCRIPT = [
  'import assert from "node:assert/strict";',
  'import test from "node:test";',
  'test("sleep bound scratch test", async () => {',
  '  await new Promise((resolve) => setTimeout(resolve, 260));',
  '  assert.equal(1 + 1, 2);',
  '});',
].join('\n');

const CPU_HOTSPOT_SCRIPT = [
  'import assert from "node:assert/strict";',
  'import test from "node:test";',
  'function burnProfilerHotspot(durationMs) {',
  '  const end = Date.now() + durationMs;',
  '  let acc = 0;',
  '  while (Date.now() < end) {',
  '    for (let i = 0; i < 50000; i += 1) acc = (acc + (i * 31)) & 0x7fffffff;',
  '  }',
  '  return acc;',
  '}',
  'test("cpu hotspot sampling", () => {',
  '  const total = burnProfilerHotspot(90) + burnProfilerHotspot(90);',
  '  assert.ok(total >= 0);',
  '});',
].join('\n');

const FAST_PASS_SCRIPT = [
  'import assert from "node:assert/strict";',
  'import test from "node:test";',
  'test("fast scratch pass", () => {',
  '  assert.equal(2 * 3, 6);',
  '});',
].join('\n');

function sampleReport(overrides = {}) {
  return {
    schema: 'lagrange-hotspot-profile/v1',
    commitSha: '9a272404f4e28e8ec351aa35408d46fa40d2190d',
    treeSha: '1111111111111111111111111111111111111111',
    clean: true,
    host: 'test-host',
    cpus: 8,
    nodeVersion: process.version,
    machineFactor: 1,
    jobs: 1,
    startedAt: '2026-12-09T00:00:00.000Z',
    finishedAt: '2026-12-09T00:00:10.000Z',
    suiteWallSec: 10,
    sumFileWallSec: 10,
    totalUserSec: 8,
    totalSysSec: 2,
    totalCpuSec: 10,
    files: [
      {
        file: 'test/sample.test.js',
        ok: true,
        assertions: 5,
        status: 0,
        wallSec: 10,
        realSec: 10,
        userSec: 8,
        sysSec: 2,
        cpuSec: 10,
        cpuToWallRatio: 1,
        maxRssKb: 65536,
        bottleneck: 'single-thread-cpu',
        reasons: [],
      },
    ],
    ...overrides,
  };
}

describe('profile-test-hotspots', () => {
  const tempDirs = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, {recursive: true, force: true})));
  });

  async function createScratchDir() {
    const dir = await mkdtemp(path.join(tmpdir(), 'profile-test-hotspots-'));
    tempDirs.push(dir);
    return dir;
  }

  it('parseTimeMetrics parses zero and non-zero GNU time outputs and rejects invalid text', () => {
    const ok = parseTimeMetrics(
      '{"realSec":1.25,"userSec":1.40,"sysSec":0.15,"maxRssKb":42000,"exit":0}\n',
    );
    assert.deepEqual(ok, {
      realSec: 1.25,
      userSec: 1.4,
      sysSec: 0.15,
      cpuSec: 1.55,
      maxRssKb: 42000,
      exit: 0,
    });

    const failed = parseTimeMetrics(
      'Command exited with non-zero status 1\n' +
      '{"realSec":0.50,"userSec":0.30,"sysSec":0.05,"maxRssKb":30000,"exit":1}\n',
    );
    assert.equal(failed.cpuSec, 0.35);
    assert.equal(failed.exit, 1);

    assert.throws(() => parseTimeMetrics(''), (err) => err.code === 'TIME_METRICS_INVALID');
    assert.throws(() => parseTimeMetrics('not-json'), (err) => err.code === 'TIME_METRICS_INVALID');
    assert.throws(
      () => parseTimeMetrics('{"realSec":-1,"userSec":0,"sysSec":0,"maxRssKb":0,"exit":0}'),
      (err) => err.code === 'TIME_METRICS_INVALID',
    );
  });

  it('classifyProfileBottleneck maps ratios across all named bottleneck regimes', () => {
    assert.equal(classifyProfileBottleneck(null), 'unmeasured');
    assert.equal(classifyProfileBottleneck(-0.1), 'unmeasured');
    assert.equal(classifyProfileBottleneck(0.08), 'sleep-bound');
    assert.equal(classifyProfileBottleneck(0.45), 'io-or-wait-mixed');
    assert.equal(classifyProfileBottleneck(0.95), 'single-thread-cpu');
    assert.equal(classifyProfileBottleneck(1.3), 'moderate-parallel-cpu');
    assert.equal(classifyProfileBottleneck(2.4), 'multi-thread-or-subprocess-amplified');
  });

  it('summarizeCpuProfile excludes idle/root frames, aggregates nodes, and ranks self-time', () => {
    const profile = {
      nodes: [
        {id: 1, callFrame: {functionName: '(root)', url: '', lineNumber: -1}},
        {id: 2, callFrame: {functionName: '(idle)', url: '', lineNumber: -1}},
        {id: 3, callFrame: {functionName: 'hotFn', url: 'file:///a.js', lineNumber: 9}},
        {id: 4, callFrame: {functionName: 'hotFn', url: 'file:///a.js', lineNumber: 9}},
        {id: 5, callFrame: {functionName: '', url: 'file:///b.js', lineNumber: 1}},
      ],
      samples: [2, 3, 4, 5, 1],
      timeDeltas: [50000, 3000, 5000, 2000, 1000],
    };
    const top = summarizeCpuProfile(profile, 15);
    assert.deepEqual(top, [
      {functionName: 'hotFn', url: 'file:///a.js', lineNumber: 10, selfTimeMs: 8, selfPct: 80},
      {functionName: '(anonymous)', url: 'file:///b.js', lineNumber: 2, selfTimeMs: 2, selfPct: 20},
    ]);
    assert.throws(() => summarizeCpuProfile({nodes: []}),
      (err) => err.code === 'CPU_PROFILE_INVALID');
  });

  it('measures real multi-thread and waited-subprocess CPU amplification without TAP pollution',
    async () => {
      const dir = await createScratchDir();
      await writeFile(path.join(dir, 'cpu-amplified.test.mjs'), CPU_AMPLIFIED_SCRIPT, 'utf8');
      const outPath = 'out/cpu-amplified.json';
      const report = await runHotspotProfile({
        cwd: dir,
        files: ['cpu-amplified.test.mjs'],
        jobs: 1,
        outPath,
      });
      assert.equal(report.schema, 'lagrange-hotspot-profile/v1');
      assert.equal(report.files.length, 1);
      const [entry] = report.files;
      assert.equal(entry.ok, true, JSON.stringify(entry.reasons));
      assert.equal(entry.status, 0);
      assert.ok(entry.assertions >= 1, `expected >= 1 assertion, got ${entry.assertions}`);
      assert.ok(entry.cpuSec > entry.wallSec,
        `expected cpuSec (${entry.cpuSec}) > wallSec (${entry.wallSec})`);
      assert.ok(entry.cpuToWallRatio > 1.2,
        `expected cpuToWallRatio > 1.2, got ${entry.cpuToWallRatio}`);
      assert.ok(entry.maxRssKb > 0);
      const written = JSON.parse(fs.readFileSync(path.join(dir, outPath), 'utf8'));
      assert.equal(written.totalCpuSec, entry.cpuSec);
    });

  it('measures real sleep-bound scratch test with low cpuToWallRatio', async () => {
    const dir = await createScratchDir();
    await writeFile(path.join(dir, 'sleep-bound.test.mjs'), SLEEP_BOUND_SCRIPT, 'utf8');
    const report = await runHotspotProfile({
      cwd: dir,
      files: ['sleep-bound.test.mjs'],
      jobs: 1,
    });
    const [entry] = report.files;
    assert.equal(entry.ok, true, JSON.stringify(entry.reasons));
    assert.ok(entry.assertions >= 1);
    assert.ok(entry.wallSec >= 0.18, `expected wallSec >= 0.18, got ${entry.wallSec}`);
    assert.ok(entry.cpuToWallRatio < 0.5,
      `expected cpuToWallRatio < 0.5, got ${entry.cpuToWallRatio}`);
  });

  it('collects and ranks real Node --cpu-prof top functions when cpuProfTop=1', async () => {
    const dir = await createScratchDir();
    await writeFile(path.join(dir, 'cpu-hotspot.test.mjs'), CPU_HOTSPOT_SCRIPT, 'utf8');
    const report = await runHotspotProfile({
      cwd: dir,
      files: ['cpu-hotspot.test.mjs'],
      jobs: 1,
      cpuProfTop: 1,
    });
    const [entry] = report.files;
    assert.equal(entry.ok, true, JSON.stringify(entry.reasons));
    assert.ok(Array.isArray(entry.cpuProfileTopFunctions));
    assert.ok(entry.cpuProfileTopFunctions.length >= 1);
    assert.ok(entry.cpuProfileTopFunctions.length <= 15);
    assert.ok(entry.cpuProfileTopFunctions[0].selfTimeMs > 0);
    for (let i = 1; i < entry.cpuProfileTopFunctions.length; i += 1) {
      assert.ok(
        entry.cpuProfileTopFunctions[i - 1].selfTimeMs >=
        entry.cpuProfileTopFunctions[i].selfTimeMs,
      );
    }
    const table = formatProfileTable(report);
    assert.match(table, /V8 --cpu-prof top self-time: cpu-hotspot\.test\.mjs/);
  });

  it('compareProfiles computes exact wall/CPU deltas and fails closed on regressions', () => {
    const baseline = sampleReport();
    const faster = sampleReport({
      suiteWallSec: 6,
      sumFileWallSec: 6,
      totalCpuSec: 7.5,
      files: [{...baseline.files[0], wallSec: 6, cpuSec: 7.5, assertions: 6}],
    });
    const okCmp = compareProfiles(baseline, faster);
    assert.equal(okCmp.ok, true);
    assert.deepEqual(okCmp.regressions, []);
    assert.equal(okCmp.files[0].wall.deltaSec, -4);
    assert.equal(okCmp.files[0].wall.deltaPct, -40);
    assert.equal(okCmp.files[0].cpu.deltaSec, -2.5);
    assert.equal(okCmp.files[0].cpu.deltaPct, -25);
    assert.equal(okCmp.aggregate.sumFileWall.deltaSec, -4);
    assert.equal(okCmp.aggregate.totalCpu.deltaSec, -2.5);

    const table = formatProfileTable(faster, okCmp);
    assert.match(table, /Aggregate Wall-Clock Δ: -4\.00s \(-40\.0%\)/);
    assert.match(table, /Aggregate CPU-Seconds Δ: -2\.50s \(-25\.0%\)/);

    const redCandidate = sampleReport({
      files: [{...baseline.files[0], ok: false, status: 1}],
    });
    const redCmp = compareProfiles(baseline, redCandidate);
    assert.equal(redCmp.ok, false);
    assert.equal(redCmp.regressions[0].reason, 'ok-failed');

    const weakened = sampleReport({
      files: [{...baseline.files[0], ok: true, assertions: 4}],
    });
    const weakCmp = compareProfiles(baseline, weakened);
    assert.equal(weakCmp.ok, false);
    assert.equal(weakCmp.regressions[0].reason, 'assertions-decreased');

    assert.throws(() => compareProfiles({schema: 'wrong', files: []}, faster),
      (err) => err.code === 'COMPARE_SCHEMA_INVALID');
  });

  it('fails closed when /usr/bin/time binary is missing and when CLI --compare regresses',
    async () => {
      const dir = await createScratchDir();
      await writeFile(path.join(dir, 'fast-pass.test.mjs'), FAST_PASS_SCRIPT, 'utf8');
      await assert.rejects(
        () => runHotspotProfile({
          cwd: dir,
          files: ['fast-pass.test.mjs'],
          timeBinary: path.join(dir, 'missing-time-binary'),
        }),
        (err) => err.code === 'TIME_BINARY_UNAVAILABLE',
      );

      const baselineFile = path.join(dir, 'baseline.json');
      await writeFile(baselineFile, JSON.stringify(sampleReport({
        files: [{...sampleReport().files[0], file: 'fast-pass.test.mjs', assertions: 99}],
      })), 'utf8');
      const cli = spawnSync(
        process.execPath,
        [PROFILER_CLI_PATH, '--compare', baselineFile, 'fast-pass.test.mjs'],
        {cwd: dir, encoding: 'utf8'},
      );
      assert.equal(cli.status, 1);
      assert.match(cli.stderr, /regression \(assertions-decreased\): fast-pass\.test\.mjs/);
    });
});
