import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  COMPARATIVE_SMOKE_PROFILE,
  buildComparativeCampaignManifest,
} from '../comparative-benchmark-campaign-manifest.js';
import {
  createRemoteWorkloadRunner,
  createWorkloadRunExecutor,
} from '../comparative-benchmark-workload-call-site.js';
import {
  arrayFilter,
  arraySome,
  jsonParse,
  stringIncludes,
  stringReplace,
  stringSplit,
  stringTrim,
} from '../real-product-captured-intrinsics.js';
import {
  retryOnSshTransportError,
  runDetachedRemoteProcess,
} from '../real-product-remote-detached.js';
import {
  buildDetachedCancelCommand,
  buildDetachedStatusCommand,
  parseCancelOutput,
  parseStatusOutput,
} from '../real-product-remote-detached-commands.js';

const HARNESS_COMMIT = 'a'.repeat(40);
const WORKLOAD_CLI_ABS_PATH = fileURLToPath(
  new URL('../run-benchmark-workload.js', import.meta.url),
);
const DETACHED_COMMANDS_URL = new URL(
  '../real-product-remote-detached-commands.js',
  import.meta.url,
).href;
const SMOKE_MANIFEST = buildComparativeCampaignManifest({
  campaignId: 'bench-detached',
  profile: COMPARATIVE_SMOKE_PROFILE,
  targets: ['lagrange'],
});
const SMOKE_RUN = SMOKE_MANIFEST.runs[0];
const FIXTURE_IMAGE = `sha256:${'b'.repeat(64)}`;

function createScratchRepo(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `lagrange-detached-${label}-`));
  t.after(() => {
    fs.rmSync(dir, {recursive: true, force: true});
  });
  return dir;
}

function createSshDisconnectError(detail = 'Connection closed by remote host') {
  const err = new Error(`ssh: ${detail}`);
  err.code = 255;
  err.exitCode = 255;
  err.stderr = `ssh: ${detail}\n`;
  return err;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function forceKillProcessGroup(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return;
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    // Already exited.
  }
}

function runLocalPosixShell(command, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const execOpts = {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      ...(signal ? {signal} : {}),
    };
    execFile('/bin/sh', ['-c', command], execOpts, (error, stdout = '', stderr = '') => {
      if (error) {
        error.stdout = String(stdout ?? '');
        error.stderr = String(stderr ?? '');
        reject(error);
        return;
      }
      resolve(String(stdout ?? ''));
    });
  });
}

function runNodeCli(scriptPath, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [scriptPath, ...args], {timeout: 15_000},
      (error, stdout = '', stderr = '') => {
        const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolve({exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '')});
      });
  });
}

function createLocalSshHarness({beforeCommand = null, afterCommand = null} = {}) {
  const calls = [];
  const sshRun = async (host, opts, command, timeoutMs) => {
    calls.push({host, opts, command, timeoutMs});
    if (stringIncludes(command, 'git rev-parse HEAD')) return `${HARNESS_COMMIT}\n`;
    if (beforeCommand) {
      const override = await beforeCommand({host, opts, command, timeoutMs, calls});
      if (override !== undefined) return override;
    }
    const signal = opts?.signal ?? null;
    const stdout = await runLocalPosixShell(command, timeoutMs || 30_000, signal);
    if (afterCommand) {
      const override = await afterCommand({host, opts, command, timeoutMs, stdout, calls});
      if (override !== undefined) return override;
    }
    return stdout;
  };
  return {sshRun, calls};
}

function writeMinimalCliScript(repoDir, relPath, bodySource) {
  const fullPath = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), {recursive: true});
  fs.writeFileSync(fullPath, bodySource, 'utf8');
  return fullPath;
}

function buildValidB1Record() {
  return {
    recordKind: 'benchmark-workload-run',
    dispatch: {status: 'executed'},
    identity: {harness: {driverSourceSha256: 'feed', adapterIds: ['lagrange-pgwire']}},
    plan: {
      datasetDigest: SMOKE_MANIFEST.plan.datasetDigest.slice(7),
      profileClass: 'smoke',
      operationSliceDigest: 'slice',
      plannedOperationCounts: {payment: 2},
      workloadProfileId: 'scenario-a-smoke-v1',
    },
    deployment: {
      endpoint: {host: '10.0.0.1', port: 5433},
      dataset: {
        resetMethod: 'created-and-loaded',
        verification: {
          status: 'verified',
          method: 'm',
          observedLogicalChecksum: 'k',
          expectedLogicalChecksum: 'k',
          expectedTableRows: {item: 3},
          observedTableRows: {item: 3},
        },
      },
    },
    observations: {runStatus: 'completed', requests: []},
    correctness: {semanticGate: null, finalState: null},
    loadGenerator: {
      hostname: 'lg',
      nodeVersion: process.version,
      nativeClients: {pg: '8.18.0'},
      checkout: {gitCommit: HARNESS_COMMIT},
    },
  };
}

function buildFixtureDeployment() {
  return {
    roles: [{role: 'n', host: '10.0.0.1', containerId: 'c1'}],
    endpoint: {protocol: 'postgresql', host: '10.0.0.1', port: 5433, containerId: 'c1'},
    access: {connection: {user: 'u', password: 'p', database: 'd'}},
    identity: {products: [{containerId: 'c1', imageId: FIXTURE_IMAGE}]},
    operations: {observePlacement: async () => ({replicasByPartition: []})},
  };
}

function cappedTestSleep(capMs) {
  return (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, capMs)));
}

function buildHeartbeatWorkloadScript(recordJson) {
  return [
    'import fs from \'node:fs\';',
    'const args = {};',
    'for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i]] = process.argv[i + 1];',
    'const writeAtomic = (p, data) => {',
    '  const tmp = `${p}.tmp.${process.pid}`;',
    '  fs.writeFileSync(tmp, data, \'utf8\');',
    '  fs.renameSync(tmp, p);',
    '};',
    'let seq = 0;',
    'const emit = (phase, exitCode = null) => writeAtomic(args[\'--status-file\'],',
    '  `${JSON.stringify({runToken: args[\'--run-token\'], pid: process.pid, phase, heartbeatSeq: seq, exitCode})}\\n`);',
    'emit(\'starting\');',
    'emit(\'executing\');',
    'const timer = setInterval(() => {',
    '  seq += 1;',
    '  emit(\'executing\');',
    '  if (seq >= 5) {',
    '    clearInterval(timer);',
    '    emit(\'writing-output\');',
    `    writeAtomic(args['--out'], ${JSON.stringify(`${recordJson}\n`)});`,
    '    emit(\'completed\', 0);',
    '    process.exit(0);',
    '  }',
    '}, 50);',
  ].join('\n');
}

function buildGrandchildWorkloadScript(grandchildPidFile, childPidFile = null) {
  return [
    'import {spawn} from \'node:child_process\';',
    'import fs from \'node:fs\';',
    ...(childPidFile ?
      [`fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid), 'utf8');`] : []),
    'const child = spawn(process.execPath, [\'-e\', \'setTimeout(() => {}, 30000);\'], {stdio: \'ignore\'});',
    `fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(child.pid), 'utf8');`,
    'setTimeout(() => {}, 30000);',
  ].join('\n');
}

function buildTokenLoggingWorkloadScript(invocationsFile) {
  return [
    'import fs from \'node:fs\';',
    'const args = {};',
    'for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i]] = process.argv[i + 1];',
    `fs.appendFileSync(${JSON.stringify(invocationsFile)}, \`\${process.pid} \${args['--run-token']}\\n\`);`,
    'setTimeout(() => process.exit(0), 60);',
  ].join('\n');
}

function extractLaunchToken(command) {
  const match = command.match(/--run-token '([0-9a-f]+)'/u);
  assert.ok(match, 'launch command must include quoted --run-token');
  return match[1];
}

function extractSetsidWrapperLine(command) {
  const line = arrayFilter(
    stringSplit(command, '\n'),
    (entry) => stringIncludes(entry, 'setsid sh -c'),
  )[0];
  assert.ok(line, 'launch command must include setsid wrapper invocation');
  return line;
}

async function waitForCondition(predicate, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

function readNonEmptyLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return arrayFilter(
    stringSplit(fs.readFileSync(filePath, 'utf8'), '\n'),
    (line) => stringTrim(line) !== '',
  );
}

function settlePromise(promise) {
  return promise.then(
    (value) => ({ok: true, value}),
    (error) => ({ok: false, error}),
  );
}
function killPidBestEffort(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already exited.
  }
}

async function waitForFileContent(filePath, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = stringTrim(fs.readFileSync(filePath, 'utf8'));
      if (content !== '') return content;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return null;
}

describe('real-product-remote-detached canonical detached execution', () => {
  it('1) survives 3 injected SSH exit-255 disconnects with real setsid + status heartbeats ' +
    'and emits workload-ssh-reattached event', async (t) => {
    const repoDir = createScratchRepo(t, 'reconnect');
    const recordJson = JSON.stringify(buildValidB1Record());
    writeMinimalCliScript(
      repoDir,
      'test/distributed/harness/run-benchmark-workload.js',
      buildHeartbeatWorkloadScript(recordJson),
    );
    let pollDisconnectsLeft = 3;
    let recordReadDisconnectsLeft = 1;
    const {sshRun, calls} = createLocalSshHarness({
      beforeCommand: ({command}) => {
        if (stringIncludes(command, '__detached_status=') && pollDisconnectsLeft > 0) {
          pollDisconnectsLeft -= 1;
          throw createSshDisconnectError('Broken pipe during status poll');
        }
        if (stringIncludes(command, 'tail -n 1') &&
            stringIncludes(command, 'records.ndjson') &&
            recordReadDisconnectsLeft > 0) {
          recordReadDisconnectsLeft -= 1;
          throw createSshDisconnectError('Connection reset during records read');
        }
        return undefined;
      },
    });
    const host = {ip: '10.0.0.9', repoPath: repoDir, nodePath: process.execPath};
    const runWorkload = createRemoteWorkloadRunner({
      sshRun,
      opts: {},
      host,
      harnessCommit: HARNESS_COMMIT,
      campaignId: 'bench-detached',
      pollIntervalMs: 35,
      sleep: cappedTestSleep(25),
    });
    const execute = createWorkloadRunExecutor({
      clientHost: '10.0.0.9',
      runWorkload,
      describeLoadGenerator: async () => ({hostname: 'lg', bootId: 'b1'}),
    });
    const result = await execute({
      run: SMOKE_RUN,
      manifest: SMOKE_MANIFEST,
      deployment: buildFixtureDeployment(),
    });
    assert.equal(result.failure, null);
    assert.equal(result.observations.runStatus, 'completed');
    const runDir = path.join(repoDir, 'test-output/bench/bench-detached', SMOKE_RUN.runId);
    const statusJson = jsonParse(fs.readFileSync(path.join(runDir, 'status.json'), 'utf8'));
    assert.equal(statusJson.phase, 'completed');
    assert.equal(statusJson.exitCode, 0);
    assert.ok(statusJson.heartbeatSeq >= 5, `expected >= 5 heartbeats, got ${statusJson.heartbeatSeq}`);
    const savedRecord = jsonParse(fs.readFileSync(path.join(runDir, 'records.ndjson'), 'utf8'));
    assert.equal(savedRecord.dispatch.status, 'executed');
    const leftoverTmp = arrayFilter(
      fs.readdirSync(runDir),
      (name) => stringIncludes(name, '.tmp'),
    );
    assert.deepEqual(leftoverTmp, []);
    assert.equal(
      arraySome(calls, (c) => stringIncludes(c.command, 'request.json.tmp') &&
        stringIncludes(c.command, 'mv -f')),
      true,
    );
    const reattached = arrayFilter(result.events, (e) => e.kind === 'workload-ssh-reattached');
    assert.equal(reattached.length, 1);
    assert.equal(reattached[0].disconnectCount, 4);
    assert.equal(reattached[0].reconnectCount, 2);
  });

  it('2) launch-disconnect idempotency reattaches to existing pid matching runToken without ' +
    'spawning a duplicate workload', async (t) => {
    const repoDir = createScratchRepo(t, 'idempotent');
    const invocationsFile = path.join(repoDir, 'invocations.log');
    writeMinimalCliScript(repoDir, 'fake-cli.js', [
      'import fs from \'node:fs\';',
      `fs.appendFileSync(${JSON.stringify(invocationsFile)}, \`\${process.pid}\\n\`);`,
      'setTimeout(() => process.exit(0), 120);',
    ].join('\n'));
    let launchCalls = 0;
    let probeCalls = 0;
    const {sshRun} = createLocalSshHarness({
      beforeCommand: ({command}) => {
        if (stringIncludes(command, '__detached_probe=')) probeCalls += 1;
        return undefined;
      },
      afterCommand: ({command}) => {
        if (stringIncludes(command, '__detached_launch=')) {
          launchCalls += 1;
          if (launchCalls === 1) {
            throw createSshDisconnectError('Connection reset right after launch');
          }
        }
        return undefined;
      },
    });
    const host = {ip: '10.0.0.9', repoPath: repoDir, nodePath: process.execPath};
    const res = await runDetachedRemoteProcess({
      sshRun,
      host,
      dir: 'run-idem',
      cliPath: 'fake-cli.js',
      args: [],
      timeoutMs: 10_000,
      pollIntervalMs: 30,
      sleep: cappedTestSleep(25),
    });
    assert.equal(res.exitCode, 0);
    assert.equal(launchCalls, 1);
    assert.equal(probeCalls, 1);
    assert.equal(res.reconnectStats.disconnectCount, 1);
    assert.equal(res.reconnectStats.reconnectCount, 1);
    const lines = arrayFilter(
      stringSplit(fs.readFileSync(invocationsFile, 'utf8'), '\n'),
      (line) => stringTrim(line) !== '',
    );
    assert.equal(lines.length, 1);
  });

  it('3) fails closed with remote_ssh_reconnect_exhausted and retryOnSshTransportError never ' +
    'retries remote exit codes', async (t) => {
    const repoDir = createScratchRepo(t, 'exhausted');
    writeMinimalCliScript(repoDir, 'sleep-cli.js', 'setTimeout(() => {}, 5000);');
    let launchedPgid = null;
    t.after(() => forceKillProcessGroup(launchedPgid));
    const {sshRun} = createLocalSshHarness({
      beforeCommand: ({command}) => {
        if (stringIncludes(command, '__detached_status=')) {
          throw createSshDisconnectError('No route to host');
        }
        return undefined;
      },
      afterCommand: ({command, stdout}) => {
        if (stringIncludes(command, '__detached_launch=')) {
          const match = stdout.match(/pgid:([0-9]+)/u);
          if (match) launchedPgid = Number(match[1]);
        }
        return undefined;
      },
    });
    const host = {ip: '10.0.0.9', repoPath: repoDir, nodePath: process.execPath};
    await assert.rejects(
      runDetachedRemoteProcess({
        sshRun,
        host,
        dir: 'run-exhaust',
        cliPath: 'sleep-cli.js',
        args: [],
        timeoutMs: 60_000,
        maxDisconnectWindowMs: 6_000,
        pollIntervalMs: 10,
        sleep: async () => {},
      }),
      (error) => {
        assert.equal(error.code, 'remote_ssh_reconnect_exhausted');
        assert.equal(error.transportError, true);
        assert.equal(error.observerInfrastructure, true);
        assert.ok(error.diagnostic.disconnectCount >= 2);
        return true;
      },
    );
    let transportAttempts = 0;
    const recovered = await retryOnSshTransportError(async () => {
      transportAttempts += 1;
      if (transportAttempts < 3) throw createSshDisconnectError('transient drop');
      return 'ok-after-retry';
    }, {sleep: async () => {}, maxDisconnectWindowMs: 10_000});
    assert.equal(recovered, 'ok-after-retry');
    assert.equal(transportAttempts, 3);

    let remoteExitAttempts = 0;
    await assert.rejects(
      retryOnSshTransportError(async () => {
        remoteExitAttempts += 1;
        const err = new Error('tail: cannot open file');
        err.code = 1;
        err.exitCode = 1;
        throw err;
      }, {sleep: async () => {}, maxDisconnectWindowMs: 10_000}),
      (error) => error.exitCode === 1,
    );
    assert.equal(remoteExitAttempts, 1);
  });

  it('4) fails closed with remote_process_vanished on SIGKILLed wrapper and ' +
    'remote_exit_token_mismatch on mismatched exit-code token', async (t) => {
    const repoDir = createScratchRepo(t, 'vanished');
    writeMinimalCliScript(repoDir, 'vanish-cli.js', [
      'import fs from \'node:fs\';',
      'const args = {};',
      'for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i]] = process.argv[i + 1];',
      'process.stderr.write(\'vanish diagnostic stderr line\\n\');',
      'fs.writeFileSync(args[\'--status-file\'], JSON.stringify({phase: \'executing\', heartbeatSeq: 1}));',
      'setTimeout(() => {}, 15000);',
    ].join('\n'));
    let launchedPgid = null;
    let pollCount = 0;
    t.after(() => forceKillProcessGroup(launchedPgid));
    const {sshRun} = createLocalSshHarness({
      afterCommand: async ({command, stdout}) => {
        if (stringIncludes(command, '__detached_launch=')) {
          const match = stdout.match(/pgid:([0-9]+)/u);
          if (match) launchedPgid = Number(match[1]);
        }
        if (stringIncludes(command, '__detached_status=')) {
          pollCount += 1;
          if (pollCount === 1 && launchedPgid) {
            forceKillProcessGroup(launchedPgid);
            await new Promise((resolve) => setTimeout(resolve, 80));
          }
        }
        return undefined;
      },
    });
    const host = {ip: '10.0.0.9', repoPath: repoDir, nodePath: process.execPath};
    await assert.rejects(
      runDetachedRemoteProcess({
        sshRun,
        host,
        dir: 'run-vanish',
        cliPath: 'vanish-cli.js',
        args: [],
        timeoutMs: 10_000,
        pollIntervalMs: 30,
        sleep: cappedTestSleep(25),
      }),
      (error) => {
        assert.equal(error.code, 'remote_process_vanished');
        assert.equal(error.observerInfrastructure, true);
        assert.equal(error.diagnostic.pgid, launchedPgid);
        assert.equal(error.diagnostic.lastStatus?.phase, 'executing');
        assert.equal(stringIncludes(error.diagnostic.stderr, 'vanish diagnostic stderr line'), true);
        return true;
      },
    );

    const mismatchSsh = async (_host, _opts, command) => {
      if (stringIncludes(command, '__detached_launch=')) {
        const match = command.match(/--run-token '([0-9a-f]+)'/u);
        return `\n__detached_launch=pgid:4242 token:${match[1]}\n`;
      }
      return `\n__detached_status=${JSON.stringify({
        alive: 0, exitFilePresent: 1, exitCode: 0, exitToken: 'f'.repeat(32), statusB64: '',
      })}\n`;
    };
    await assert.rejects(
      runDetachedRemoteProcess({
        sshRun: mismatchSsh,
        host,
        dir: 'run-mismatch',
        cliPath: 'vanish-cli.js',
        args: [],
        timeoutMs: 10_000,
        pollIntervalMs: 10,
      }),
      (error) => error.code === 'remote_exit_token_mismatch' &&
        error.observerInfrastructure === true,
    );
  });

  it('5) timeout and AbortSignal terminate both detached setsid leader and grandchild ' +
    'with exact attribution', async (t) => {
    const repoDir = createScratchRepo(t, 'cancel');
    const host = {ip: '10.0.0.9', repoPath: repoDir, nodePath: process.execPath};

    const gcTimeoutFile = path.join(repoDir, 'gc-timeout.pid');
    writeMinimalCliScript(repoDir, 'gc-timeout.js', buildGrandchildWorkloadScript(gcTimeoutFile));
    let timeoutPgid = null;
    let timeoutGcPid = null;
    let timeoutClockMs = 10_000;
    t.after(() => {
      forceKillProcessGroup(timeoutPgid);
      if (timeoutGcPid && isPidAlive(timeoutGcPid)) process.kill(timeoutGcPid, 'SIGKILL');
    });
    const timeoutHarness = createLocalSshHarness({
      afterCommand: async ({command, stdout}) => {
        if (stringIncludes(command, '__detached_launch=')) {
          const match = stdout.match(/pgid:([0-9]+)/u);
          if (match) timeoutPgid = Number(match[1]);
          timeoutGcPid = Number(await waitForFileContent(gcTimeoutFile, 5_000));
          assert.equal(isPidAlive(timeoutPgid), true);
          assert.equal(isPidAlive(timeoutGcPid), true);
          timeoutClockMs = 30_000;
        }
        return undefined;
      },
    });
    await assert.rejects(
      runDetachedRemoteProcess({
        sshRun: timeoutHarness.sshRun,
        host,
        dir: 'run-timeout',
        cliPath: 'gc-timeout.js',
        args: [],
        timeoutMs: 15_000,
        now: () => timeoutClockMs,
        pollIntervalMs: 40,
      }),
      (error) => {
        assert.equal(error.code, 'workload_failed');
        assert.equal(error.timedOut, true);
        assert.equal(error.killed, true);
        assert.equal(error.signal, 'SIGTERM');
        assert.equal(error.transportError, true);
        assert.equal(error.observerInfrastructure, true);
        assert.ok(
          error.diagnostic.cleanupStatus === 'terminated' ||
          error.diagnostic.cleanupStatus === 'killed',
          `unexpected cleanupStatus: ${error.diagnostic.cleanupStatus}`,
        );
        return true;
      },
    );
    assert.ok(timeoutPgid > 0);
    assert.ok(timeoutGcPid > 0);
    assert.equal(isPidAlive(timeoutPgid), false, 'detached setsid leader must be dead');
    assert.equal(isPidAlive(timeoutGcPid), false, 'detached grandchild must be dead');

    const gcAbortFile = path.join(repoDir, 'gc-abort.pid');
    writeMinimalCliScript(repoDir, 'gc-abort.js', buildGrandchildWorkloadScript(gcAbortFile));
    let abortPgid = null;
    let abortGcPid = null;
    t.after(() => {
      forceKillProcessGroup(abortPgid);
      if (abortGcPid && isPidAlive(abortGcPid)) process.kill(abortGcPid, 'SIGKILL');
    });
    const controller = new AbortController();
    const abortHarness = createLocalSshHarness({
      afterCommand: async ({command, stdout}) => {
        if (stringIncludes(command, '__detached_launch=')) {
          const match = stdout.match(/pgid:([0-9]+)/u);
          if (match) abortPgid = Number(match[1]);
          const pidText = await waitForFileContent(gcAbortFile, 3_000);
          abortGcPid = Number(pidText);
          assert.equal(isPidAlive(abortGcPid), true);
          controller.abort();
        }
        return undefined;
      },
    });
    await assert.rejects(
      runDetachedRemoteProcess({
        sshRun: abortHarness.sshRun,
        host,
        dir: 'run-abort',
        cliPath: 'gc-abort.js',
        args: [],
        timeoutMs: 15_000,
        pollIntervalMs: 40,
        signal: controller.signal,
      }),
      (error) => {
        assert.equal(error.code, 'watchdog_stopped');
        assert.equal(error.aborted, true);
        assert.equal(error.timedOut, false);
        assert.equal(error.observerInfrastructure, false);
        assert.ok(
          error.diagnostic.cleanupStatus === 'terminated' ||
          error.diagnostic.cleanupStatus === 'killed',
          `unexpected cleanupStatus: ${error.diagnostic.cleanupStatus}`,
        );
        return true;
      },
    );
    assert.equal(isPidAlive(abortPgid), false, 'aborted setsid leader must be dead');
    assert.equal(isPidAlive(abortGcPid), false, 'aborted grandchild must be dead');
  });

  it('6) PID reuse safety refuses to treat as alive or signal an unrelated process ' +
    'whose cmdline lacks runToken', async (t) => {
    const repoDir = createScratchRepo(t, 'pid-reuse');
    const decoy = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000);'], {
      stdio: 'ignore',
    });
    t.after(() => {
      try {
        decoy.kill('SIGKILL');
      } catch {
        // Already exited.
      }
    });
    const decoyPid = decoy.pid;
    assert.equal(isPidAlive(decoyPid), true);
    const host = {ip: '10.0.0.9', repoPath: repoDir, nodePath: process.execPath};

    const pollHarness = createLocalSshHarness({
      beforeCommand: ({command}) => {
        if (stringIncludes(command, '__detached_launch=')) {
          const match = command.match(/--run-token '([0-9a-f]+)'/u);
          fs.mkdirSync(path.join(repoDir, 'run-reuse-poll'), {recursive: true});
          return `\n__detached_launch=pgid:${decoyPid} token:${match[1]}\n`;
        }
        return undefined;
      },
    });
    await assert.rejects(
      runDetachedRemoteProcess({
        sshRun: pollHarness.sshRun,
        host,
        dir: 'run-reuse-poll',
        cliPath: 'unused.js',
        args: [],
        timeoutMs: 10_000,
        pollIntervalMs: 20,
      }),
      (error) => error.code === 'remote_process_vanished',
    );
    assert.equal(isPidAlive(decoyPid), true, 'poll must not affect unrelated PID');

    const controller = new AbortController();
    const cancelHarness = createLocalSshHarness({
      beforeCommand: ({command}) => {
        if (stringIncludes(command, '__detached_launch=')) {
          const match = command.match(/--run-token '([0-9a-f]+)'/u);
          fs.mkdirSync(path.join(repoDir, 'run-reuse-cancel'), {recursive: true});
          controller.abort();
          return `\n__detached_launch=pgid:${decoyPid} token:${match[1]}\n`;
        }
        return undefined;
      },
    });
    await assert.rejects(
      runDetachedRemoteProcess({
        sshRun: cancelHarness.sshRun,
        host,
        dir: 'run-reuse-cancel',
        cliPath: 'unused.js',
        args: [],
        timeoutMs: 10_000,
        pollIntervalMs: 20,
        signal: controller.signal,
      }),
      (error) => {
        assert.equal(error.code, 'watchdog_stopped');
        assert.equal(error.diagnostic.cleanupStatus, 'token_mismatch_before_term');
        return true;
      },
    );
    assert.equal(isPidAlive(decoyPid), true, 'cancel must refuse to signal unrelated PID');
  });

  it('7) run-benchmark-workload.js enforces paired --status-file/--run-token flags and ' +
    'writes --out and --status-file atomically', async (t) => {
    const workDir = createScratchRepo(t, 'cli');
    const token = '0123456789abcdef0123456789abcdef';
    const manifestPath = path.join(workDir, 'request.json');
    const outPath = path.join(workDir, 'records.ndjson');
    const statusPath = path.join(workDir, 'status.json');
    const evidenceDir = path.join(workDir, 'evidence');

    const onlyStatus = await runNodeCli(WORKLOAD_CLI_ABS_PATH, [
      '--manifest', manifestPath, '--out', outPath, '--status-file', statusPath,
    ]);
    assert.equal(onlyStatus.exitCode, 1);
    assert.equal(stringIncludes(onlyStatus.stderr, 'supplied together'), true);

    const onlyToken = await runNodeCli(WORKLOAD_CLI_ABS_PATH, [
      '--manifest', manifestPath, '--out', outPath, '--run-token', token,
    ]);
    assert.equal(onlyToken.exitCode, 1);
    assert.equal(stringIncludes(onlyToken.stderr, 'supplied together'), true);

    const badToken = await runNodeCli(WORKLOAD_CLI_ABS_PATH, [
      '--manifest', manifestPath, '--out', outPath,
      '--status-file', statusPath, '--run-token', 'NOT-HEX!',
    ]);
    assert.equal(badToken.exitCode, 1);
    assert.equal(stringIncludes(badToken.stderr, 'hex'), true);

    fs.writeFileSync(manifestPath, JSON.stringify({
      targetId: 'lagrange',
      system: 'lagrange',
      scenario: 'scenarioA',
      subkind: 'smoke',
      setupFailure: {
        failureClass: 'product_error',
        sqlState: null,
        code: 'readiness_exhausted',
        message: 'unopened cli test',
      },
      plan: {offeredRatePerSec: 100, repetition: 1, orderIndex: 0, sweepPlanSha256: null},
      evidenceDir,
    }), 'utf8');
    const okRun = await runNodeCli(WORKLOAD_CLI_ABS_PATH, [
      '--manifest', manifestPath, '--out', outPath,
      '--status-file', statusPath, '--run-token', token,
    ]);
    assert.equal(okRun.exitCode, 0, okRun.stderr);
    const okRecord = jsonParse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(okRecord.dispatch.status, 'executed');
    assert.equal(okRecord.observations.runStatus, 'setup-failed');
    const okStatus = jsonParse(fs.readFileSync(statusPath, 'utf8'));
    assert.equal(okStatus.runToken, token);
    assert.equal(okStatus.phase, 'completed');
    assert.equal(okStatus.exitCode, 0);
    assert.equal(okStatus.signal, null);
    assert.equal(okStatus.error, null);
    assert.deepEqual(
      arrayFilter(fs.readdirSync(workDir), (name) => stringIncludes(name, '.tmp.')),
      [],
    );

    const refusedManifest = path.join(workDir, 'refused.json');
    const refusedOut = path.join(workDir, 'refused.ndjson');
    const refusedStatus = path.join(workDir, 'refused-status.json');
    fs.writeFileSync(refusedManifest, JSON.stringify({
      targetId: 'lagrange',
      system: 'lagrange',
      scenario: 'unknownScenario',
      subkind: 'smoke',
      plan: {},
      evidenceDir,
    }), 'utf8');
    const refusedRun = await runNodeCli(WORKLOAD_CLI_ABS_PATH, [
      '--manifest', refusedManifest, '--out', refusedOut,
      '--status-file', refusedStatus, '--run-token', token,
    ]);
    assert.equal(refusedRun.exitCode, 2, refusedRun.stderr);
    assert.equal(jsonParse(fs.readFileSync(refusedOut, 'utf8')).recordKind,
      'benchmark-dispatch-refused');
    const refusedStatusObj = jsonParse(fs.readFileSync(refusedStatus, 'utf8'));
    assert.equal(refusedStatusObj.phase, 'refused');
    assert.equal(refusedStatusObj.exitCode, 2);

    const failedStatus = path.join(workDir, 'failed-status.json');
    const failedRun = await runNodeCli(WORKLOAD_CLI_ABS_PATH, [
      '--manifest', path.join(workDir, 'does-not-exist.json'),
      '--out', path.join(workDir, 'failed.ndjson'),
      '--status-file', failedStatus, '--run-token', token,
    ]);
    assert.equal(failedRun.exitCode, 1);
    const failedStatusObj = jsonParse(fs.readFileSync(failedStatus, 'utf8'));
    assert.equal(failedStatusObj.phase, 'failed');
    assert.equal(failedStatusObj.exitCode, 1);
    assert.ok(typeof failedStatusObj.error === 'string' && failedStatusObj.error.length > 0);
  });

  it('8) fails closed on malformed probe/status/cancel markers, leading-zero exit-code, ' +
    'and preserves observerInfrastructure on exit 127', async (t) => {
    const repoDir = createScratchRepo(t, 'fail-closed');
    const host = {ip: '10.0.0.9', repoPath: repoDir, nodePath: process.execPath};

    for (const [probeOut, expectedErr] of [
      ['no-marker-here\n', 'missing_probe_marker'],
      ['\n__detached_probe=corrupt\n', 'malformed_probe_marker'],
    ]) {
      let launches = 0;
      let cancels = 0;
      await assert.rejects(
        runDetachedRemoteProcess({
          sshRun: async (_h, _o, command) => {
            if (stringIncludes(command, '__detached_launch=')) {
              launches += 1;
              throw createSshDisconnectError('drop during launch');
            }
            if (stringIncludes(command, '__detached_probe=')) return probeOut;
            if (stringIncludes(command, '__detached_cancel=')) {
              cancels += 1;
              return '\n__detached_cancel=not_launched\n';
            }
            return '';
          },
          host,
          dir: 'run-bad-probe',
          cliPath: 'unused.js',
          args: [],
          timeoutMs: 10_000,
          sleep: async () => {},
        }),
        (error) => error.code === 'remote_detached_launch_failed' &&
          error.observerInfrastructure === true &&
          error.diagnostic.parseError === expectedErr,
      );
      assert.equal(launches, 1, 'must never spawn duplicate after corrupt probe');
      assert.equal(cancels, 1, 'must attempt cancel before failing closed on corrupt probe');
    }

    for (const badStatus of [
      {alive: 1},
      {alive: 0, exitCode: 0, exitToken: 'a'.repeat(32), status: null},
    ]) {
      let cancels = 0;
      await assert.rejects(
        runDetachedRemoteProcess({
          sshRun: async (_h, _o, command) => {
            if (stringIncludes(command, '__detached_launch=')) {
              const match = command.match(/--run-token '([0-9a-f]+)'/u);
              return `\n__detached_launch=pgid:4242 token:${match[1]}\n`;
            }
            if (stringIncludes(command, '__detached_status=')) {
              return `\n__detached_status=${JSON.stringify(badStatus)}\n`;
            }
            if (stringIncludes(command, '__detached_cancel=')) {
              cancels += 1;
              return '\n__detached_cancel=already_exited\n';
            }
            return '';
          },
          host,
          dir: 'run-bad-status',
          cliPath: 'unused.js',
          args: [],
          timeoutMs: 10_000,
          pollIntervalMs: 10,
        }),
        (error) => error.code === 'workload_failed' &&
          error.observerInfrastructure === true &&
          error.diagnostic.parseError === 'invalid_status_schema',
      );
      assert.equal(cancels, 1, 'must cancel on invalid status schema');
    }

    const abortController = new AbortController();
    await assert.rejects(
      runDetachedRemoteProcess({
        sshRun: async (_h, _o, command) => {
          if (stringIncludes(command, '__detached_launch=')) {
            const match = command.match(/--run-token '([0-9a-f]+)'/u);
            abortController.abort();
            return `\n__detached_launch=pgid:4242 token:${match[1]}\n`;
          }
          if (stringIncludes(command, '__detached_cancel=')) return 'ok\n';
          return '';
        },
        host,
        dir: 'run-missing-cancel-marker',
        cliPath: 'unused.js',
        args: [],
        timeoutMs: 10_000,
        signal: abortController.signal,
      }),
      (error) => error.code === 'watchdog_stopped' &&
        error.diagnostic.cleanupStatus === 'missing_cancel_marker' &&
        error.diagnostic.cleanupError === 'cancel command returned no marker',
    );

    const leadingZeroDir = path.join(repoDir, 'run-leading-zero');
    fs.mkdirSync(leadingZeroDir, {recursive: true});
    const leadingZeroHarness = createLocalSshHarness({
      beforeCommand: ({command}) => {
        if (stringIncludes(command, '__detached_launch=')) {
          const match = command.match(/--run-token '([0-9a-f]+)'/u);
          fs.writeFileSync(path.join(leadingZeroDir, 'exit-code'), `01 ${match[1]}\n`, 'utf8');
          return `\n__detached_launch=pgid:4242 token:${match[1]}\n`;
        }
        return undefined;
      },
    });
    await assert.rejects(
      runDetachedRemoteProcess({
        sshRun: leadingZeroHarness.sshRun,
        host,
        dir: 'run-leading-zero',
        cliPath: 'unused.js',
        args: [],
        timeoutMs: 10_000,
        pollIntervalMs: 10,
      }),
      (error) => error.code === 'remote_exit_token_mismatch' &&
        error.observerInfrastructure === true &&
        error.diagnostic.observedExitCode === null,
    );

    const runner127 = createRemoteWorkloadRunner({
      sshRun: async (_h, _o, command) => {
        if (stringIncludes(command, 'git rev-parse HEAD')) return `${HARNESS_COMMIT}\n`;
        if (stringIncludes(command, '__detached_launch=')) {
          const match = command.match(/--run-token '([0-9a-f]+)'/u);
          return `\n__detached_launch=pgid:4242 token:${match[1]}\n`;
        }
        if (stringIncludes(command, '__detached_status=')) {
          const match = command.match(/grep -Fq -- '([0-9a-f]+)'/u);
          return `\n__detached_status=${JSON.stringify({
            alive: 0, exitFilePresent: 1, exitCode: 127, exitToken: match[1], statusB64: '',
          })}\n`;
        }
        if (stringIncludes(command, 'tail -n ')) return 'sh: /missing/node: not found\n';
        return '';
      },
      opts: {},
      host,
      harnessCommit: HARNESS_COMMIT,
      campaignId: 'bench-detached',
    });
    await assert.rejects(
      runner127({system: 'lagrange'}, SMOKE_RUN),
      (error) => error.code === 'workload_failed' &&
        error.exitCode === 127 &&
        error.observerInfrastructure === true &&
        error.diagnostic.observerInfrastructure === true,
    );
  });

  it('9a) atomic symlink launch fence cancels delayed Attempt 1 wrapper and retries once with ' +
    'a fresh runToken without duplicate execution', async (t) => {
    const repoDir = createScratchRepo(t, 'fence-probe-wins');
    const invocationsFile = path.join(repoDir, 'invocations-a.log');
    writeMinimalCliScript(repoDir, 'fence-cli.js',
      buildTokenLoggingWorkloadScript(invocationsFile));
    const launchTokens = [];
    let delayedWrapperLine = null;
    let delayedFullCommand = null;
    let delayedTriggered = false;
    const delayedRuns = [];
    const {sshRun} = createLocalSshHarness({
      beforeCommand: ({command}) => {
        if (!stringIncludes(command, '__detached_launch=')) return undefined;
        const token = extractLaunchToken(command);
        launchTokens.push(token);
        if (launchTokens.length === 1) {
          delayedFullCommand = command;
          delayedWrapperLine = extractSetsidWrapperLine(command);
          throw createSshDisconnectError('SSH dropped before Attempt 1 wrapper ran');
        }
        return undefined;
      },
      afterCommand: ({command}) => {
        if (stringIncludes(command, '__detached_launch=') &&
            launchTokens.length === 2 && !delayedTriggered) {
          delayedTriggered = true;
          // Fire both the delayed raw setsid wrapper AND the delayed outer launch
          // command AFTER Attempt 2 has launched to prove Attempt 1 exits 0 on
          // EEXIST without running the workload or deleting Attempt 2 control files.
          delayedRuns.push(settlePromise(runLocalPosixShell(delayedWrapperLine, 5_000)));
          delayedRuns.push(settlePromise(runLocalPosixShell(delayedFullCommand, 5_000)));
        }
        return undefined;
      },
    });
    const host = {ip: '10.0.0.9', repoPath: repoDir, nodePath: process.execPath};
    const res = await runDetachedRemoteProcess({
      sshRun,
      host,
      dir: 'run-fence-a',
      cliPath: 'fence-cli.js',
      args: [],
      timeoutMs: 10_000,
      pollIntervalMs: 25,
      launchWaitPolls: 20,
      sleep: cappedTestSleep(25),
    });
    const delayedOutcomes = await Promise.all(delayedRuns);
    assert.equal(delayedOutcomes.length, 2);
    assert.equal(delayedOutcomes[0].ok, true, 'delayed setsid wrapper exits 0 on EEXIST');
    assert.equal(delayedOutcomes[1].ok, false, 'delayed full launch command aborts on cancelled fence');
    assert.equal(res.exitCode, 0);
    assert.equal(launchTokens.length, 2);
    assert.notEqual(launchTokens[0], launchTokens[1], 'fenced retry must mint a fresh runToken');
    assert.equal(res.runToken, launchTokens[1]);
    const lines = readNonEmptyLines(invocationsFile);
    assert.equal(lines.length, 1, `expected strictly 1 workload invocation, got ${lines.length}`);
    assert.equal(stringIncludes(lines[0], launchTokens[1]), true);
    assert.equal(
      fs.readlinkSync(path.join(repoDir, 'run-fence-a', `launch.fence.${launchTokens[0]}`)),
      `cancelled:${launchTokens[0]}`,
    );
  });

  it('9b) atomic symlink launch fence waits for delayed pid when wrapper acquires started ' +
    'and reattaches without starting Attempt 2', async (t) => {
    const repoDir = createScratchRepo(t, 'fence-wrapper-wins');
    const invocationsFile = path.join(repoDir, 'invocations-b.log');
    writeMinimalCliScript(repoDir, 'fence-cli.js',
      buildTokenLoggingWorkloadScript(invocationsFile));
    const runDir = path.join(repoDir, 'run-fence-b');
    let launchCalls = 0;
    let probeCalls = 0;
    let attempt1Token = null;
    const backgroundRuns = [];
    const {sshRun} = createLocalSshHarness({
      beforeCommand: async ({command}) => {
        if (stringIncludes(command, '__detached_probe=')) {
          probeCalls += 1;
          return undefined;
        }
        if (!stringIncludes(command, '__detached_launch=')) return undefined;
        launchCalls += 1;
        if (launchCalls === 1) {
          attempt1Token = extractLaunchToken(command);
          const delayedCommand = stringReplace(
            command,
            'export LAGRANGE_DETACHED_RUN_TOKEN="$token"',
            'sleep 0.25; export LAGRANGE_DETACHED_RUN_TOKEN="$token"',
          );
          assert.notEqual(delayedCommand, command, 'wrapper delay injection must match');
          backgroundRuns.push(settlePromise(runLocalPosixShell(delayedCommand, 10_000)));
          const fencePath = path.join(runDir, `launch.fence.${attempt1Token}`);
          const acquired = await waitForCondition(() => fs.lstatSync(fencePath,
            {throwIfNoEntry: false}) !== undefined, 3_000);
          assert.equal(acquired, true, 'wrapper must acquire started fence before disconnect');
          assert.equal(fs.readlinkSync(fencePath), `started:${attempt1Token}`);
          assert.equal(fs.existsSync(path.join(runDir, 'pid')), false,
            'pid must not be published yet when SSH disconnects');
          throw createSshDisconnectError('SSH dropped between started fence and pid publication');
        }
        return undefined;
      },
    });
    const host = {ip: '10.0.0.9', repoPath: repoDir, nodePath: process.execPath};
    const res = await runDetachedRemoteProcess({
      sshRun,
      host,
      dir: 'run-fence-b',
      cliPath: 'fence-cli.js',
      args: [],
      timeoutMs: 10_000,
      pollIntervalMs: 25,
      launchWaitPolls: 40,
      sleep: cappedTestSleep(25),
    });
    await Promise.all(backgroundRuns);
    assert.equal(res.exitCode, 0);
    assert.equal(launchCalls, 1, 'must reattach to Attempt 1 and never spawn Attempt 2');
    assert.equal(probeCalls, 1);
    assert.equal(res.runToken, attempt1Token);
    const lines = readNonEmptyLines(invocationsFile);
    assert.equal(lines.length, 1, 'workload must execute strictly once');
    assert.equal(stringIncludes(lines[0], attempt1Token), true);
  });

  it('9c) wrapper acquiring started fence without ever publishing pid fails closed without ' +
    'spawning a duplicate and sweeps any env-token orphan on pgid === null cancel', async (t) => {
    const repoDir = createScratchRepo(t, 'fence-started-no-pid');
    const host = {ip: '10.0.0.9', repoPath: repoDir, nodePath: process.execPath};

    // Case 1: wrapper crashes immediately after acquiring started:<token> (no orphan alive).
    const crashedDir = path.join(repoDir, 'run-fence-c-dead');
    let deadLaunchCalls = 0;
    const deadHarness = createLocalSshHarness({
      beforeCommand: ({command}) => {
        if (!stringIncludes(command, '__detached_launch=')) return undefined;
        deadLaunchCalls += 1;
        const token = extractLaunchToken(command);
        fs.mkdirSync(crashedDir, {recursive: true});
        fs.symlinkSync(`started:${token}`, path.join(crashedDir, `launch.fence.${token}`));
        throw createSshDisconnectError('SSH dropped after wrapper crashed pre-pid');
      },
    });
    await assert.rejects(
      runDetachedRemoteProcess({
        sshRun: deadHarness.sshRun,
        host,
        dir: 'run-fence-c-dead',
        cliPath: 'unused.js',
        args: [],
        timeoutMs: 10_000,
        launchWaitPolls: 6,
        sleep: cappedTestSleep(15),
      }),
      (error) => {
        assert.equal(error.code, 'remote_detached_launch_failed');
        assert.equal(error.observerInfrastructure, true);
        assert.equal(error.diagnostic.fenceState, 'started_no_pid');
        assert.equal(error.diagnostic.failReason, 'started_no_pid');
        assert.equal(error.diagnostic.cleanupStatus, 'started_no_pid_already_exited');
        return true;
      },
    );
    assert.equal(deadLaunchCalls, 1, 'must fail closed without spawning Attempt 2');

    // Case 2: wrapper acquires started:<token>, spawns an env-tagged detached orphan without
    // writing pid -> probe fails closed and pgid===null cancel sweeps the orphan by env token.
    const orphanDir = path.join(repoDir, 'run-fence-c-orphan');
    const orphanPidFile = path.join(repoDir, 'no-pid-orphan.pid');
    let orphanPid = null;
    let orphanLaunchCalls = 0;
    t.after(() => {
      forceKillProcessGroup(orphanPid);
      killPidBestEffort(orphanPid);
    });
    const orphanHarness = createLocalSshHarness({
      beforeCommand: async ({command}) => {
        if (!stringIncludes(command, '__detached_launch=')) return undefined;
        orphanLaunchCalls += 1;
        const token = extractLaunchToken(command);
        fs.mkdirSync(orphanDir, {recursive: true});
        fs.symlinkSync(`started:${token}`, path.join(orphanDir, `launch.fence.${token}`));
        const orphan = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000);'], {
          detached: true,
          stdio: 'ignore',
          env: {...process.env, LAGRANGE_DETACHED_RUN_TOKEN: token},
        });
        orphan.unref();
        orphanPid = orphan.pid;
        fs.writeFileSync(orphanPidFile, String(orphanPid), 'utf8');
        assert.equal(isPidAlive(orphanPid), true);
        throw createSshDisconnectError('SSH dropped after detached orphan started without pid');
      },
    });
    await assert.rejects(
      runDetachedRemoteProcess({
        sshRun: orphanHarness.sshRun,
        host,
        dir: 'run-fence-c-orphan',
        cliPath: 'unused.js',
        args: [],
        timeoutMs: 10_000,
        launchWaitPolls: 6,
        sleep: cappedTestSleep(15),
      }),
      (error) => {
        assert.equal(error.code, 'remote_detached_launch_failed');
        assert.equal(error.diagnostic.fenceState, 'started_no_pid');
        assert.ok(
          error.diagnostic.cleanupStatus === 'swept_terminated' ||
          error.diagnostic.cleanupStatus === 'swept_killed',
          `unexpected cleanupStatus: ${error.diagnostic.cleanupStatus}`,
        );
        return true;
      },
    );
    assert.equal(orphanLaunchCalls, 1, 'must never spawn Attempt 2 on started_no_pid');
    assert.equal(isPidAlive(orphanPid), false,
      'pgid === null cancel must sweep env-token orphan when pid was never published');
  });

  it('10) wrapper SIGKILL with surviving unrelated-argv grandchild triggers PGID env-token ' +
    'cleanup on PROCESS_VANISHED and EXIT_TOKEN_MISMATCH', async (t) => {
    const repoDir = createScratchRepo(t, 'orphan-pgid-cleanup');
    const host = {ip: '10.0.0.9', repoPath: repoDir, nodePath: process.execPath};

    // Part A: PROCESS_VANISHED after SIGKILL of wrapper + direct child leaves ONLY the
    // unrelated-argv grandchild (`node -e setTimeout(...)`) alive in PGID.
    const childPidFileA = path.join(repoDir, 'child-a.pid');
    const gcPidFileA = path.join(repoDir, 'gc-a.pid');
    writeMinimalCliScript(repoDir, 'orphan-a.js',
      buildGrandchildWorkloadScript(gcPidFileA, childPidFileA));
    let pgidA = null;
    let childPidA = null;
    let gcPidA = null;
    let pollCountA = 0;
    t.after(() => {
      forceKillProcessGroup(pgidA);
      killPidBestEffort(childPidA);
      killPidBestEffort(gcPidA);
    });
    const vanishHarness = createLocalSshHarness({
      afterCommand: async ({command, stdout}) => {
        if (stringIncludes(command, '__detached_launch=')) {
          const match = stdout.match(/pgid:([0-9]+)/u);
          if (match) pgidA = Number(match[1]);
          childPidA = Number(await waitForFileContent(childPidFileA, 5_000));
          gcPidA = Number(await waitForFileContent(gcPidFileA, 5_000));
          assert.equal(isPidAlive(pgidA), true);
          assert.equal(isPidAlive(childPidA), true);
          assert.equal(isPidAlive(gcPidA), true);
        }
        if (stringIncludes(command, '__detached_status=')) {
          pollCountA += 1;
          if (pollCountA === 1) {
            killPidBestEffort(pgidA);
            killPidBestEffort(childPidA);
            const leaderDead = await waitForCondition(
              () => !isPidAlive(pgidA) && !isPidAlive(childPidA), 2_000,
            );
            assert.equal(leaderDead, true, 'wrapper and direct child must die before next poll');
            assert.equal(isPidAlive(gcPidA), true,
              'unrelated-argv grandchild must still be alive before cancel');
          }
        }
        return undefined;
      },
    });
    await assert.rejects(
      runDetachedRemoteProcess({
        sshRun: vanishHarness.sshRun,
        host,
        dir: 'run-vanish-orphan',
        cliPath: 'orphan-a.js',
        args: [],
        timeoutMs: 10_000,
        pollIntervalMs: 25,
        sleep: cappedTestSleep(25),
      }),
      (error) => {
        assert.equal(error.code, 'remote_process_vanished');
        assert.equal(error.observerInfrastructure, true);
        assert.ok(
          error.diagnostic.cleanupStatus === 'terminated' ||
          error.diagnostic.cleanupStatus === 'killed',
          `unexpected PROCESS_VANISHED cleanupStatus: ${error.diagnostic.cleanupStatus}`,
        );
        return true;
      },
    );
    assert.equal(isPidAlive(gcPidA), false,
      'surviving unrelated-argv grandchild must be dead after PROCESS_VANISHED cleanup');

    // Part B: EXIT_TOKEN_MISMATCH with wrapper dead (poll.alive === 0) must still clean up
    // surviving unrelated-argv grandchild in PGID.
    const childPidFileB = path.join(repoDir, 'child-b.pid');
    const gcPidFileB = path.join(repoDir, 'gc-b.pid');
    writeMinimalCliScript(repoDir, 'orphan-b.js',
      buildGrandchildWorkloadScript(gcPidFileB, childPidFileB));
    let pgidB = null;
    let childPidB = null;
    let gcPidB = null;
    let pollCountB = 0;
    t.after(() => {
      forceKillProcessGroup(pgidB);
      killPidBestEffort(childPidB);
      killPidBestEffort(gcPidB);
    });
    const mismatchHarness = createLocalSshHarness({
      afterCommand: async ({command, stdout}) => {
        if (stringIncludes(command, '__detached_launch=')) {
          const match = stdout.match(/pgid:([0-9]+)/u);
          if (match) pgidB = Number(match[1]);
          childPidB = Number(await waitForFileContent(childPidFileB, 5_000));
          gcPidB = Number(await waitForFileContent(gcPidFileB, 5_000));
          assert.equal(isPidAlive(gcPidB), true);
        }
        if (stringIncludes(command, '__detached_status=')) {
          pollCountB += 1;
          if (pollCountB === 1) {
            killPidBestEffort(pgidB);
            killPidBestEffort(childPidB);
            await waitForCondition(() => !isPidAlive(pgidB) && !isPidAlive(childPidB), 2_000);
            fs.writeFileSync(
              path.join(repoDir, 'run-mismatch-orphan', 'exit-code'),
              `0 ${'f'.repeat(32)}\n`,
              'utf8',
            );
            assert.equal(isPidAlive(gcPidB), true);
          }
        }
        return undefined;
      },
    });
    await assert.rejects(
      runDetachedRemoteProcess({
        sshRun: mismatchHarness.sshRun,
        host,
        dir: 'run-mismatch-orphan',
        cliPath: 'orphan-b.js',
        args: [],
        timeoutMs: 10_000,
        pollIntervalMs: 25,
        sleep: cappedTestSleep(25),
      }),
      (error) => {
        assert.equal(error.code, 'remote_exit_token_mismatch');
        assert.equal(error.observerInfrastructure, true);
        assert.ok(
          error.diagnostic.cleanupStatus === 'terminated' ||
          error.diagnostic.cleanupStatus === 'killed',
          `unexpected EXIT_TOKEN_MISMATCH cleanupStatus: ${error.diagnostic.cleanupStatus}`,
        );
        return true;
      },
    );
    assert.equal(isPidAlive(gcPidB), false,
      'surviving unrelated-argv grandchild must be dead after EXIT_TOKEN_MISMATCH cleanup');
  });

  it('11) cancel never self-kills on own PGID reuse, ignores sibling SSH control shells, and ' +
    'status/cancel reject invalid pgid fail-closed', async (t) => {
    const repoDir = createScratchRepo(t, 'self-pgid-safety');
    const token = '0123456789abcdef0123456789abcdef';
    for (const badPgid of [0, -1, '1; id', Number.NaN]) {
      assert.throws(() => buildDetachedStatusCommand({
        repoPath: repoDir, dir: 'run-bad', pgid: badPgid, token,
      }), /positive integer pgid/u);
      assert.throws(() => buildDetachedCancelCommand({
        repoPath: repoDir, dir: 'run-bad', pgid: badPgid, token,
      }), /positive integer pgid/u);
    }

    // Run buildDetachedCancelCommand inside a setsid leader whose PGID === pgid.
    const selfPgidResult = await new Promise((resolve) => {
      const script = [
        'import {execFileSync} from \'node:child_process\';',
        `import {buildDetachedCancelCommand} from ${JSON.stringify(DETACHED_COMMANDS_URL)};`,
        `const cmd = buildDetachedCancelCommand({repoPath: ${JSON.stringify(repoDir)}, ` +
          `dir: 'run-self', pgid: process.pid, token: ${JSON.stringify(token)}});`,
        'const out = execFileSync(\'/bin/sh\', [\'-c\', cmd], {encoding: \'utf8\'});',
        'process.stdout.write(out);',
      ].join('\n');
      execFile('setsid', ['--wait', process.execPath, '--input-type=module', '-e', script],
        {timeout: 10_000}, (error, stdout = '', stderr = '') => {
          resolve({
            exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
            signal: error?.signal ?? null,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
          });
        });
    });
    assert.equal(selfPgidResult.exitCode, 0, selfPgidResult.stderr);
    assert.equal(selfPgidResult.signal, null);
    assert.equal(parseCancelOutput(selfPgidResult.stdout), 'token_mismatch_before_term');

    // Sibling SSH control shell in its own PGID carrying quoted token='...' in argv.
    const sibling = spawn('/bin/sh', ['-c', `token='${token}'; sleep 30`], {
      detached: true,
      stdio: 'ignore',
    });
    t.after(() => {
      forceKillProcessGroup(sibling.pid);
      killPidBestEffort(sibling.pid);
    });
    assert.equal(isPidAlive(sibling.pid), true);
    const cancelOut = await runLocalPosixShell(
      buildDetachedCancelCommand({repoPath: repoDir, dir: 'run-sib', pgid: sibling.pid, token}),
      5_000,
    );
    assert.equal(parseCancelOutput(cancelOut), 'token_mismatch_before_term');
    assert.equal(isPidAlive(sibling.pid), true, 'cancel must not kill sibling control shell');
    fs.mkdirSync(path.join(repoDir, 'run-sib'), {recursive: true});
    const statusOut = await runLocalPosixShell(
      buildDetachedStatusCommand({repoPath: repoDir, dir: 'run-sib', pgid: sibling.pid, token}),
      5_000,
    );
    assert.equal(parseStatusOutput(statusOut)?.alive, 0,
      'status must not treat sibling control shell as live workload');
  });

  it('12) pgid === null cancel escalates to SIGKILL against a SIGTERM-ignoring orphan ' +
    'with single-check wait_limit=1 after STARTED_NO_PID', async (t) => {
    const repoDir = createScratchRepo(t, 'sigterm-ignoring-sweep');
    const host = {ip: '10.0.0.9', repoPath: repoDir, nodePath: process.execPath};
    const orphanDir = path.join(repoDir, 'run-sigterm-ignore');
    let orphanPid = null;
    let capturedCancelCommand = '';
    t.after(() => {
      forceKillProcessGroup(orphanPid);
      killPidBestEffort(orphanPid);
    });
    const harness = createLocalSshHarness({
      beforeCommand: ({command}) => {
        if (stringIncludes(command, '__detached_cancel=')) {
          capturedCancelCommand = command;
          return undefined;
        }
        if (!stringIncludes(command, '__detached_launch=')) return undefined;
        const token = extractLaunchToken(command);
        fs.mkdirSync(orphanDir, {recursive: true});
        fs.symlinkSync(`started:${token}`, path.join(orphanDir, `launch.fence.${token}`));
        const orphan = spawn(
          process.execPath,
          ['-e', 'process.on(\'SIGTERM\', () => {}); setTimeout(() => {}, 30000);'],
          {
            detached: true,
            stdio: 'ignore',
            env: {...process.env, LAGRANGE_DETACHED_RUN_TOKEN: token},
          },
        );
        orphan.unref();
        orphanPid = orphan.pid;
        assert.equal(isPidAlive(orphanPid), true);
        throw createSshDisconnectError('SSH dropped after SIGTERM-ignoring orphan acquired fence');
      },
    });
    const startedAtMs = Date.now();
    await assert.rejects(
      runDetachedRemoteProcess({
        sshRun: harness.sshRun,
        host,
        dir: 'run-sigterm-ignore',
        cliPath: 'unused.js',
        args: [],
        timeoutMs: 25_000,
        launchWaitPolls: 8,
        sleep: cappedTestSleep(15),
      }),
      (error) => {
        assert.equal(error.code, 'remote_detached_launch_failed');
        assert.equal(error.diagnostic.fenceState, 'started_no_pid');
        assert.equal(error.diagnostic.cleanupStatus, 'swept_killed');
        return true;
      },
    );
    const elapsedMs = Date.now() - startedAtMs;
    assert.equal(stringIncludes(capturedCancelCommand, 'wait_limit=1'), true,
      'STARTED_NO_PID cancel must reuse wait_limit=1 instead of a second full launchWaitPolls');
    assert.equal(isPidAlive(orphanPid), false, 'SIGTERM-ignoring orphan must be SIGKILLed');
    assert.ok(elapsedMs < 10_000,
      `expected fast bounded sweep (< 10000ms), observed ${elapsedMs}ms`);
  });
});
