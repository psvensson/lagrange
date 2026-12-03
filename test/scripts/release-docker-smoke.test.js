import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {WebSocketServer} from 'ws';

import {
  DockerSmokeError,
  EXPECTED_DATA_DIR_ENV,
  EXPECTED_USER,
  MODE,
  OUTCOME,
  buildContainerRunArgs,
  parseDockerSmokeArgs,
  qualifyDockerImage,
  verifyOciMetadata,
} from '../../scripts/release-docker-smoke.js';

const VERSION = '0.4.2';
const REVISION = '496fdb7af032e6186cfb660b1ab9e0439dbf15d4';
const IMAGE_ID = `sha256:${'1'.repeat(64)}`;
const MANIFEST_DIGEST = `sha256:${'2'.repeat(64)}`;
const LAYER_DIGEST = `sha256:${'3'.repeat(64)}`;
const LOCAL_IMAGE = `docker.io/psvensson/lagrange:${VERSION}`;
const REGISTRY_IMAGE = `docker.io/psvensson/lagrange@${MANIFEST_DIGEST}`;
const PERSISTED_NODE_ID = '550e8400-e29b-41d4-a716-446655440099';
const EXPECTED_SQL_TIMEOUT_MS = 60000;
const EXPECTED_MIN_QUERY_FRAMES = 9;

function makeInspectedImage(overrides = {}) {
  return {
    Id: IMAGE_ID,
    Os: 'linux',
    Architecture: 'amd64',
    RepoDigests: [REGISTRY_IMAGE],
    RootFS: {Type: 'layers', Layers: [LAYER_DIGEST]},
    Config: {
      User: EXPECTED_USER,
      Env: ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin', EXPECTED_DATA_DIR_ENV],
      Cmd: ['--max-old-space-size=1536', 'src/index.js'],
      Labels: {
        'org.opencontainers.image.version': VERSION,
        'org.opencontainers.image.revision': REVISION,
      },
    },
    ...overrides,
  };
}

function handleNegativeControlRun(args, config) {
  if (!args.includes('NODE_HOST_ID=docker-consumer-smoke-host-1')) {
    if (config.missingHostResult) return config.missingHostResult;
    const code = config.missingHostExit ?? 1;
    return {
      exitCode: code, status: code, signal: null, timedOut: false,
      stdout: '', stderr: config.missingHostStderr ?? 'set NODE_HOST_ID',
    };
  }
  if (args.includes('ADMIN_WS_HOST=0.0.0.0')) {
    if (config.unoptedAdminResult) return config.unoptedAdminResult;
    const code = config.unoptedAdminExit ?? 1;
    return {
      exitCode: code, status: code, signal: null, timedOut: false, stdout: '',
      stderr: config.unoptedAdminStderr ?? 'External admin bind requires allowInsecureExternalBind=true',
    };
  }
  return {exitCode: 1, stdout: '', stderr: `unexpected run: ${args.join(' ')}`};
}

function handleDockerRun(args, state, config) {
  if (args.includes('--version')) {
    return {exitCode: 0, stdout: config.versionOutput ?? `lagrange v${VERSION}\n`, stderr: ''};
  }
  const name = args.includes('--name') ? args[args.indexOf('--name') + 1] : null;
  if (args[1] === '-d') {
    const volumeArg = args[args.indexOf('-v') + 1];
    state.containers.set(name, volumeArg.split(':')[0]);
    state.containerRuns += 1;
    return {exitCode: 0, stdout: `cid-${state.containerRuns}\n`, stderr: ''};
  }
  if (name) state.containers.set(name, 'neg-control');
  return handleNegativeControlRun(args, config);
}

function handleDockerResource(set, args, leakFlag) {
  const [, sub, name] = args;
  if (sub === 'create') {
    set.add(name);
    return {exitCode: 0, stdout: `${name}\n`, stderr: ''};
  }
  if (sub === 'rm') {
    if (!leakFlag) set.delete(name);
    return {exitCode: 0, stdout: `${name}\n`, stderr: ''};
  }
  if (sub === 'inspect') {
    return {exitCode: set.has(name) ? 0 : 1, stdout: '[]', stderr: ''};
  }
  return {exitCode: 1, stdout: '', stderr: `unexpected resource op: ${args.join(' ')}`};
}

function handleDockerInspect(args, state, config) {
  if (args[1] === '--format') {
    if (args[2].includes('State.Running')) {
      const running = config.earlyExitOnRun === state.containerRuns ? 'false 137' : 'true 0';
      return {exitCode: 0, stdout: `${running}\n`, stderr: ''};
    }
    return {exitCode: 0, stdout: `${config.stopExitCode ?? 0}\n`, stderr: ''};
  }
  const name = args[1];
  if (!state.containers.has(name)) return {exitCode: 1, stdout: '', stderr: 'not found'};
  const volName = state.containers.get(name);
  const mounts = config.injectBindMount ?
    [{Type: 'bind', Source: '/repo', Destination: '/app'}] :
    [{Type: 'volume', Name: volName, Destination: '/data'}];
  return {
    exitCode: 0,
    stdout: JSON.stringify([{Config: {User: EXPECTED_USER}, Mounts: mounts}]),
    stderr: '',
  };
}

function dispatchMockDocker(args, state, config) {
  const [cmd] = args;
  const handlers = {
    image: () => ({
      exitCode: 0,
      stdout: JSON.stringify([config.inspectedImage || makeInspectedImage()]),
      stderr: '',
    }),
    run: () => handleDockerRun(args, state, config),
    network: () => handleDockerResource(state.networks, args, config.leakNetwork),
    volume: () => handleDockerResource(state.volumes, args, config.leakVolume),
    inspect: () => handleDockerInspect(args, state, config),
    port: () => {
      if (args[2] === '8081/tcp' && config.adminWsPort) {
        return {exitCode: 0, stdout: `127.0.0.1:${config.adminWsPort}\n`, stderr: ''};
      }
      const base = args[2] === '8080/tcp' ? 18080 : 18090;
      return {exitCode: 0, stdout: `127.0.0.1:${base + state.containerRuns}\n`, stderr: ''};
    },
    stop: () => ({exitCode: 0, stdout: `${args[args.length - 1]}\n`, stderr: ''}),
    rm: () => {
      const target = args[args.length - 1];
      state.containers.delete(target);
      return {exitCode: 0, stdout: `${target}\n`, stderr: ''};
    },
    logs: () => ({exitCode: 0, stdout: 'mock container log', stderr: ''}),
  };
  return handlers[cmd] ?
    handlers[cmd]() :
    {exitCode: 1, stdout: '', stderr: `unexpected docker call: ${args.join(' ')}`};
}

function handleMockSqlTx(sql, queryId, state, config) {
  if (sql === 'BEGIN') {
    state.txBuffers.set(queryId, []);
    return {type: 'query_result', success: true};
  }
  if (sql === 'COMMIT') {
    state.tableRows.push(...(state.txBuffers.get(queryId) || []));
    state.txBuffers.delete(queryId);
    return {type: 'query_result', success: true};
  }
  if (sql === 'ROLLBACK') {
    if (config.leakRollbackRow) state.tableRows.push(...(state.txBuffers.get(queryId) || []));
    state.txBuffers.delete(queryId);
    return {type: 'query_result', success: true};
  }
  return null;
}

function handleMockSqlQuery(sql, queryId, state, config) {
  const txResult = handleMockSqlTx(sql, queryId, state, config);
  if (txResult) return txResult;
  if (sql.includes('nonexistent_docker_smoke_table')) {
    return config.allowInvalidSql ?
      {type: 'query_result', results: []} :
      {type: 'error', errorCode: 'TABLE_NOT_FOUND', error: 'no such table'};
  }
  if (sql.startsWith('CREATE TABLE')) return {type: 'query_result', success: true};
  if (sql.startsWith('INSERT INTO docker_smoke')) {
    const match = /VALUES \((\d+), '([^']+)'\)/u.exec(sql);
    state.txBuffers.get(queryId).push({id: Number(match[1]), label: match[2]});
    return {type: 'query_result', affectedRows: 1};
  }
  return handleMockSqlSelect(sql, state, config);
}

function handleMockSqlSelect(sql, state, config) {
  if (!sql.startsWith('SELECT id, label FROM docker_smoke')) {
    throw new Error(`unexpected SQL: ${sql}`);
  }
  if (config.loseStateOnRestart && state.containerRuns >= 4) {
    return {type: 'query_result', results: []};
  }
  return {type: 'query_result', results: [...state.tableRows]};
}

function createFakeDockerHarness(config = {}) {
  const calls = [];
  const state = {
    containers: new Map(),
    networks: new Set(),
    volumes: new Set(),
    containerRuns: 0,
    tableRows: [],
    txBuffers: new Map(),
  };

  function runDocker(args) {
    calls.push(args);
    return dispatchMockDocker(args, state, config);
  }

  async function fetchFn(url) {
    if (url.endsWith('/readyz')) {
      return {status: 200, ok: true, json: async () => ({ready: true})};
    }
    if (url.endsWith('/health')) {
      if (config.healthMissingNodeId) {
        return {status: 200, ok: true, json: async () => ({ready: true})};
      }
      const isRestartRun = state.containerRuns >= 4;
      const nodeId = config.changeNodeIdOnRestart && isRestartRun ?
        '550e8400-e29b-41d4-a716-446655440000' :
        PERSISTED_NODE_ID;
      return {status: 200, ok: true, json: async () => ({ready: true, nodeId})};
    }
    throw new Error(`unexpected fetch url: ${url}`);
  }

  function sqlSessionFactory() {
    return {
      async waitReady() {},
      async query(sql, queryId) {
        return handleMockSqlQuery(sql, queryId, state, config);
      },
      close() {},
    };
  }

  return {calls, state, runDocker, fetchFn, sqlSessionFactory, sleepFn: async () => {}};
}

describe('release-docker-smoke argument parsing and OCI metadata checks', () => {
  it('parses valid local, registry, and dry-run arguments and rejects invalid forms', () => {
    const local = parseDockerSmokeArgs([
      '--image', LOCAL_IMAGE, '--version', VERSION, '--revision', REVISION, '--json',
    ]);
    assert.equal(local.mode, MODE.LOCAL);
    assert.equal(local.platform, 'linux/amd64');
    assert.equal(local.json, true);

    const reg = parseDockerSmokeArgs([
      '--image', REGISTRY_IMAGE, '--version', VERSION, '--mode', 'registry', '--dry-run',
    ]);
    assert.equal(reg.mode, MODE.REGISTRY);
    assert.equal(reg.dryRun, true);

    assert.throws(() => parseDockerSmokeArgs(['--version', VERSION]), /--image is required/u);
    assert.throws(() => parseDockerSmokeArgs(['--image', LOCAL_IMAGE]), /--version is required/u);
    assert.throws(
      () => parseDockerSmokeArgs(['--image', LOCAL_IMAGE, '--version', VERSION, '--mode', 'registry']),
      /digest-pinned image/u,
    );
    assert.throws(
      () => parseDockerSmokeArgs(['--image', LOCAL_IMAGE, '--version', VERSION, '--revision', 'short']),
      /40-character commit SHA/u,
    );
  });

  it('verifies UID 10001, DATA_DIR=/data, platform, labels, and distinct imageId vs manifest digest', () => {
    const valid = verifyOciMetadata(makeInspectedImage(), {
      image: REGISTRY_IMAGE, version: VERSION, revision: REVISION,
      mode: MODE.REGISTRY, platform: 'linux/amd64',
    });
    assert.equal(valid.user, EXPECTED_USER);
    assert.equal(valid.imageId, IMAGE_ID);
    assert.equal(valid.registryManifestDigest, MANIFEST_DIGEST);
    assert.equal(valid.imageIdDistinctFromManifestDigest, true);

    assert.throws(
      () => verifyOciMetadata(makeInspectedImage({
        Config: {...makeInspectedImage().Config, User: '0:0'},
      }), {image: LOCAL_IMAGE, version: VERSION, mode: MODE.LOCAL, platform: 'linux/amd64'}),
      /non-root Config\.User/u,
    );
    assert.throws(
      () => verifyOciMetadata(makeInspectedImage({
        Config: {...makeInspectedImage().Config, Env: ['PATH=/usr/bin']},
      }), {image: LOCAL_IMAGE, version: VERSION, mode: MODE.LOCAL, platform: 'linux/amd64'}),
      /DATA_DIR=\/data/u,
    );
    const containerdMatch = verifyOciMetadata(makeInspectedImage({Id: MANIFEST_DIGEST}), {
      image: REGISTRY_IMAGE, version: VERSION, mode: MODE.REGISTRY, platform: 'linux/amd64',
    });
    assert.equal(containerdMatch.registryManifestDigest, MANIFEST_DIGEST);
    assert.equal(containerdMatch.imageIdDistinctFromManifestDigest, false);
  });

  it('builds safe default-CMD container run args with loopback-only ports and named /data volume', () => {
    const args = buildContainerRunArgs({
      containerName: 'c1', networkName: 'n1', volumeName: 'v1', imageRef: LOCAL_IMAGE,
    });
    assert.equal(args[args.length - 1], LOCAL_IMAGE, 'default CMD must not be overridden');
    assert.ok(args.includes('v1:/data'));
    assert.ok(args.includes('127.0.0.1::8080'));
    assert.ok(args.includes('127.0.0.1::8081'));
    assert.equal(args.some((token) => token.includes('docker.sock')), false);
  });
});

describe('release-docker-smoke qualification journey and negative controls', () => {
  it('supports --dry-run without invoking Docker', async () => {
    const plan = await qualifyDockerImage(parseDockerSmokeArgs([
      '--image', LOCAL_IMAGE, '--version', VERSION, '--dry-run',
    ]));
    assert.equal(plan.outcome, OUTCOME.DRY_RUN_PLANNED);
    assert.ok(plan.plannedSteps.length >= 6);
  });

  it('qualifies local and registry images through tx commit/rollback, fresh client, restart, and cleanup', async () => {
    const harness = createFakeDockerHarness();
    const receipt = await qualifyDockerImage(parseDockerSmokeArgs([
      '--image', REGISTRY_IMAGE, '--version', VERSION, '--revision', REVISION, '--mode', 'registry',
    ]), harness);
    assert.equal(receipt.outcome, OUTCOME.QUALIFIED);
    assert.equal(receipt.nodeId, PERSISTED_NODE_ID);
    assert.equal(receipt.artifactIdentity.imageId, IMAGE_ID);
    assert.equal(receipt.artifactIdentity.registryManifestDigest, MANIFEST_DIGEST);
    assert.equal(receipt.journeySteps.sqlCommitAndRollbackVerified, true);
    assert.equal(receipt.journeySteps.run2RestartReadbackVerified, true);
    assert.equal(receipt.journeySteps.resourcesCleaned, true);
    assert.equal(harness.state.containers.size, 0);
    assert.equal(harness.state.networks.size, 0);
    assert.equal(harness.state.volumes.size, 0);
    const negHostRuns = harness.calls.filter(
      (c) => c[0] === 'run' && c.some((tok) => tok.includes('-neg-host-')),
    );
    const negAdminRuns = harness.calls.filter(
      (c) => c[0] === 'run' && c.some((tok) => tok.includes('-neg-admin-')),
    );
    assert.equal(negHostRuns.length, 1, 'missing-host negative control container is named');
    assert.equal(negAdminRuns.length, 1, 'unopted-admin negative control container is named');
    const rmCalls = harness.calls.filter((c) => c[0] === 'rm' && c[1] === '-f');
    assert.ok(rmCalls.some((c) => c[2].includes('-neg-host-')), 'neg-host container cleaned');
    assert.ok(rmCalls.some((c) => c[2].includes('-neg-admin-')), 'neg-admin container cleaned');
  });

  it('rejects negative controls and cleans up resources on mid-journey failures', async () => {
    const cases = [
      {label: 'missing NODE_HOST_ID accepted', cfg: {missingHostExit: 0}, code: OUTCOME.NEGATIVE_CONTROL_FAILED},
      {
        label: 'missing NODE_HOST_ID timed out (exitCode -1)',
        cfg: {missingHostResult: {exitCode: -1, status: null, signal: 'SIGTERM', timedOut: true, stdout: '', stderr: 'NODE_HOST_ID'}},
        code: OUTCOME.NEGATIVE_CONTROL_FAILED,
      },
      {
        label: 'missing NODE_HOST_ID signal killed',
        cfg: {missingHostResult: {exitCode: 137, status: null, signal: 'SIGKILL', timedOut: false, stdout: '', stderr: 'NODE_HOST_ID'}},
        code: OUTCOME.NEGATIVE_CONTROL_FAILED,
      },
      {
        label: 'missing NODE_HOST_ID unrelated stderr',
        cfg: {missingHostStderr: 'unrelated crash'},
        code: OUTCOME.NEGATIVE_CONTROL_FAILED,
      },
      {label: 'unopted external admin bind accepted', cfg: {unoptedAdminExit: 0}, code: OUTCOME.NEGATIVE_CONTROL_FAILED},
      {
        label: 'unopted external admin bind timed out',
        cfg: {unoptedAdminResult: {exitCode: -1, status: null, signal: 'SIGTERM', timedOut: true, stdout: '', stderr: 'allowInsecureExternalBind'}},
        code: OUTCOME.NEGATIVE_CONTROL_FAILED,
      },
      {
        label: 'unopted external admin bind unrelated stderr',
        cfg: {unoptedAdminStderr: 'unrelated error'},
        code: OUTCOME.NEGATIVE_CONTROL_FAILED,
      },
      {label: 'host bind mount present', cfg: {injectBindMount: true}, code: OUTCOME.RUNTIME_FAILED},
      {label: 'early container exit', cfg: {earlyExitOnRun: 1}, code: OUTCOME.RUNTIME_FAILED},
      {label: 'health missing nodeId', cfg: {healthMissingNodeId: true}, code: OUTCOME.RUNTIME_FAILED},
      {label: 'rolled-back row leaked', cfg: {leakRollbackRow: true}, code: OUTCOME.SQL_FAILED},
      {label: 'invalid SQL succeeded', cfg: {allowInvalidSql: true}, code: OUTCOME.NEGATIVE_CONTROL_FAILED},
      {label: 'restart state lost', cfg: {loseStateOnRestart: true}, code: OUTCOME.RESTART_FAILED},
      {label: 'restart nodeId changed', cfg: {changeNodeIdOnRestart: true}, code: OUTCOME.RESTART_FAILED},
      {label: 'leaked volume after cleanup', cfg: {leakVolume: true}, code: OUTCOME.CLEANUP_FAILED},
    ];
    for (const entry of cases) {
      const harness = createFakeDockerHarness(entry.cfg);
      await assert.rejects(
        () => qualifyDockerImage(parseDockerSmokeArgs([
          '--image', LOCAL_IMAGE, '--version', VERSION,
        ]), harness),
        (error) => error instanceof DockerSmokeError && error.code === entry.code,
        entry.label,
      );
      if (!entry.cfg.leakVolume) {
        assert.equal(harness.state.containers.size, 0, `${entry.label}: containers cleaned`);
        assert.equal(harness.state.networks.size, 0, `${entry.label}: networks cleaned`);
        assert.equal(harness.state.volumes.size, 0, `${entry.label}: volumes cleaned`);
      }
    }
  });

  it('sends timeoutMs matching SQL_TIMEOUT_MS on default admin WS query frames', async (t) => {
    const receivedFrames = [];
    const wss = new WebSocketServer({host: '127.0.0.1', port: 0});
    t.after(() => new Promise((resolve) => {
      for (const client of wss.clients) client.terminate();
      wss.close(resolve);
    }));
    await new Promise((resolve) => wss.once('listening', resolve));
    const harness = createFakeDockerHarness({adminWsPort: wss.address().port});
    wss.on('connection', (ws) => {
      ws.send(JSON.stringify({type: 'cache_dump', nodeId: PERSISTED_NODE_ID}));
      ws.on('message', (raw) => {
        const frame = JSON.parse(String(raw));
        receivedFrames.push(frame);
        const reply = handleMockSqlQuery(frame.sql, frame.queryId, harness.state, {});
        ws.send(JSON.stringify({...reply, queryId: frame.queryId}));
      });
    });
    const receipt = await qualifyDockerImage(
      parseDockerSmokeArgs(['--image', LOCAL_IMAGE, '--version', VERSION]),
      {runDocker: harness.runDocker, fetchFn: harness.fetchFn, sleepFn: harness.sleepFn},
    );
    assert.equal(receipt.outcome, OUTCOME.QUALIFIED);
    assert.ok(receivedFrames.length >= EXPECTED_MIN_QUERY_FRAMES);
    for (const frame of receivedFrames) {
      assert.equal(frame.type, 'query');
      assert.equal(frame.timeoutMs, EXPECTED_SQL_TIMEOUT_MS);
    }
  });

  it('refuses real Docker execution under LAGRANGE_PROBE=1', async () => {
    const previous = process.env.LAGRANGE_PROBE;
    process.env.LAGRANGE_PROBE = '1';
    try {
      await assert.rejects(
        () => qualifyDockerImage(parseDockerSmokeArgs([
          '--image', LOCAL_IMAGE, '--version', VERSION,
        ])),
        /refused under LAGRANGE_PROBE=1/u,
      );
    } finally {
      if (previous === undefined) delete process.env.LAGRANGE_PROBE;
      else process.env.LAGRANGE_PROBE = previous;
    }
  });
});
