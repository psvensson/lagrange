import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {existsSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import {
  allocateEphemeralNodePorts,
  buildLocalNodeConfig,
  startLocalCluster,
  stopLocalNodes,
} from '../../examples/service-data-affinity/cluster-harness.js';
import {
  topnReduce,
  topnRun,
} from '../../examples/service-data-affinity/lagrange.service.js';
import {
  RATINGS_FILE,
  TOP_N,
  rankMovieQuality,
} from '../../examples/service-data-affinity/movie-ranking.js';
import {
  loadMovielensPublicRequestDataset,
} from '../../examples/service-data-affinity/movielens-public-request-workload-dataset.js';
import {
  DEFAULT_ROW_LIMIT,
  NODE_COUNT,
  SYNTHETIC_HOST_IDS,
  assertTopNMatch,
  buildE2eBudgets,
  countInFlightReplicaOperations,
  evaluatePublishedMembership,
  normalizeCallBindingTopN,
  normalizeOracleTopN,
  runMovieLens3NodeE2e,
  selectDeterministicRatingsPrefix,
  stepPgwireAndCallBinding,
  stepVerifyReadiness,
  tailNodeLogs,
} from '../../examples/service-data-affinity/run-movielens-3node-e2e.js';
import {MOVIELENS_CALL_SERVICE_ID} from '../../examples/service-data-affinity/affinity-demo-binding-service.js';

const EXPECTED_NODE_COUNT = 3;
const PORTS_PER_NODE = 3;
const TEST_HOST = '127.0.0.1';
const PROBE_ENV_KEY = 'LAGRANGE_PROBE';
const PROBE_ENV_ACTIVE = '1';
const PGWIRE_TEST_ENV = Object.freeze({
  PGWIRE_AUTH_DATABASE: 'test_db',
  PGWIRE_AUTH_USER: 'test_user',
  PGWIRE_AUTH_PASSWORD: 'test_password',
  LOG_LEVEL: 'warn',
});
const TEMP_DIR_PREFIX = 'lagrange-e2e-unit-';

test('allocateEphemeralNodePorts reserves distinct consecutive port triplets', () => {
  const triplets = allocateEphemeralNodePorts(
    EXPECTED_NODE_COUNT,
    import.meta.url,
  );
  assert.equal(triplets.length, EXPECTED_NODE_COUNT);

  const allPorts = new Set();
  for (const triplet of triplets) {
    assert.equal(triplet.adminPort, triplet.restPort + 1);
    assert.equal(triplet.transportPort, triplet.restPort + 2);
    allPorts.add(triplet.restPort);
    allPorts.add(triplet.adminPort);
    allPorts.add(triplet.transportPort);
  }
  assert.equal(allPorts.size, EXPECTED_NODE_COUNT * PORTS_PER_NODE);

  assert.throws(() => allocateEphemeralNodePorts(0), RangeError);
  assert.throws(() => allocateEphemeralNodePorts(-1), RangeError);
  assert.throws(() => allocateEphemeralNodePorts(1.5), RangeError);
});

test('buildLocalNodeConfig configures seed, joiners, host IDs, and PG-wire env', () => {
  const triplets = allocateEphemeralNodePorts(
    EXPECTED_NODE_COUNT,
    import.meta.url,
  );
  const dataRoot = join(tmpdir(), 'lagrange-config-check');

  const seed = buildLocalNodeConfig({
    index: 0,
    nodeId: 'seed-uuid-0',
    host: TEST_HOST,
    ports: triplets[0],
    seedRestPort: triplets[0].restPort,
    dataRoot,
    extraEnv: {...PGWIRE_TEST_ENV, NODE_ID: 'should-not-override'},
    seedEnv: {FORMATION_DECLARED_HOST_COUNT: '3'},
    nodeHostIds: SYNTHETIC_HOST_IDS,
    baseEnv: {SEED_NODE_ADDRESS: 'ambient-seed:9999'},
  });
  assert.equal(seed.nodeId, 'seed-uuid-0');
  assert.equal(seed.restUrl, `http://${TEST_HOST}:${triplets[0].restPort}`);
  assert.equal(
    seed.adminUrl,
    `ws://${TEST_HOST}:${triplets[0].adminPort}/api/admin/stream`,
  );
  assert.equal(seed.env.NODE_ID, 'seed-uuid-0');
  assert.equal(seed.env.NODE_HOST_ID, SYNTHETIC_HOST_IDS[0]);
  assert.equal(seed.env.NODE_ADDRESS, `${TEST_HOST}:${triplets[0].restPort}`);
  assert.equal(seed.env.TRANSPORT_WS_PORT, String(triplets[0].transportPort));
  assert.equal(seed.env.PGWIRE_AUTH_DATABASE, PGWIRE_TEST_ENV.PGWIRE_AUTH_DATABASE);
  assert.equal(seed.env.PGWIRE_AUTH_USER, PGWIRE_TEST_ENV.PGWIRE_AUTH_USER);
  assert.equal(seed.env.PGWIRE_AUTH_PASSWORD, PGWIRE_TEST_ENV.PGWIRE_AUTH_PASSWORD);
  assert.equal(seed.env.LOG_LEVEL, PGWIRE_TEST_ENV.LOG_LEVEL);
  assert.equal(seed.env.FORMATION_DECLARED_HOST_COUNT, '3');
  assert.equal(seed.env.SEED_NODE_ADDRESS, undefined);
  assert.equal(seed.args.includes('--seed'), false);

  const joiner = buildLocalNodeConfig({
    index: 1,
    nodeId: 'joiner-uuid-1',
    host: TEST_HOST,
    ports: triplets[1],
    seedRestPort: triplets[0].restPort,
    dataRoot,
    extraEnv: PGWIRE_TEST_ENV,
    seedEnv: {FORMATION_DECLARED_HOST_COUNT: '3'},
    nodeHostIds: SYNTHETIC_HOST_IDS,
    baseEnv: {FORMATION_DECLARED_HOST_COUNT: '3'},
  });
  assert.equal(joiner.env.NODE_HOST_ID, SYNTHETIC_HOST_IDS[1]);
  assert.equal(joiner.env.FORMATION_DECLARED_HOST_COUNT, undefined);
  assert.equal(
    joiner.env.SEED_NODE_ADDRESS,
    `${TEST_HOST}:${triplets[0].restPort}`,
  );
  assert.equal(joiner.args.includes('--seed'), true);
});

test('startLocalCluster creates and cleans temp dataRoot in ephemeral options mode', async () => {
  const started = [];
  const signals = [];
  const handle = await startLocalCluster({
    nodeCount: EXPECTED_NODE_COUNT,
    ephemeralPorts: true,
    host: TEST_HOST,
    env: PGWIRE_TEST_ENV,
    nodeHostIds: SYNTHETIC_HOST_IDS,
    allocatorScopeId: import.meta.url,
    dependencies: {
      startNode: async (index, root, nodeOptions) => {
        const fakeChild = {
          exitCode: null,
          signalCode: null,
          kill(signal) {
            signals.push({index, signal});
            this.exitCode = 0;
          },
        };
        const record = {
          index,
          nodeId: `node-uuid-${index}`,
          restPort: nodeOptions.ports.restPort,
          adminPort: nodeOptions.ports.adminPort,
          transportPort: nodeOptions.ports.transportPort,
          restUrl: `http://${TEST_HOST}:${nodeOptions.ports.restPort}`,
          adminUrl: `ws://${TEST_HOST}:${nodeOptions.ports.adminPort}/api/admin/stream`,
          dataDir: join(root, `node-${index}`),
          logPath: join(root, `node-${index}.log`),
          process: fakeChild,
        };
        started.push(record);
        return record;
      },
      waitForAdmin: async () => {},
      waitForClusterSize: async () => 42,
    },
  });

  assert.equal(handle.ownsDataRoot, true);
  assert.equal(existsSync(handle.dataRoot), true);
  assert.equal(handle.nodes.length, EXPECTED_NODE_COUNT);
  assert.equal(handle.target, handle.nodes[0].adminUrl);
  assert.equal(started.length, EXPECTED_NODE_COUNT);

  await handle.stop();
  assert.equal(existsSync(handle.dataRoot), false);
  assert.equal(signals.length, EXPECTED_NODE_COUNT);
  assert.ok(signals.every((entry) => entry.signal === 'SIGTERM'));

  await handle.stop();
  assert.equal(signals.length, EXPECTED_NODE_COUNT);
});

test('startLocalCluster preserves caller-owned dataRoot and rolls back owned temp dir on error',
  async () => {
    const callerDir = await mkdtemp(join(tmpdir(), TEMP_DIR_PREFIX));
    try {
      const handle = await startLocalCluster({
        nodeCount: 1,
        dataRoot: callerDir,
        ephemeralPorts: true,
        allocatorScopeId: import.meta.url,
        dependencies: {
          startNode: async (index, _root, opts) => ({
            index,
            nodeId: 'caller-node-0',
            restPort: opts.ports.restPort,
            adminPort: opts.ports.adminPort,
            transportPort: opts.ports.transportPort,
            restUrl: `http://${TEST_HOST}:${opts.ports.restPort}`,
            adminUrl: `ws://${TEST_HOST}:${opts.ports.adminPort}/api/admin/stream`,
            process: {exitCode: 0, signalCode: null, kill() {}},
          }),
          waitForAdmin: async () => {},
          waitForClusterSize: async () => 5,
        },
      });
      assert.equal(handle.ownsDataRoot, false);
      await handle.stop();
      assert.equal(existsSync(callerDir), true);
    } finally {
      await rm(callerDir, {recursive: true, force: true});
    }

    let createdRoot = null;
    let capturedFailureLogs = null;
    const failure = new Error('injected readiness error');
    await assert.rejects(
      startLocalCluster({
        nodeCount: 2,
        ephemeralPorts: true,
        allocatorScopeId: import.meta.url,
        onStartupFailure: (logs) => {
          capturedFailureLogs = logs;
        },
        dependencies: {
          startNode: async (index, root) => {
            createdRoot = root;
            return {
              index,
              process: {
                exitCode: null,
                signalCode: null,
                kill() {
                  this.exitCode = 0;
                },
              },
            };
          },
          waitForAdmin: async () => {},
          waitForClusterSize: async () => {
            throw failure;
          },
        },
      }),
      (error) => error === failure,
    );
    assert.ok(createdRoot !== null);
    assert.equal(existsSync(createdRoot), false);
    assert.equal(capturedFailureLogs?.length, 2);
  });

test('stopLocalNodes escalates from SIGTERM to SIGKILL and removes temp dataRoot',
  async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), TEMP_DIR_PREFIX));
    const received = [];
    let endedStream = false;
    const stubbornNode = {
      index: 0,
      logStream: {
        end() {
          endedStream = true;
        },
      },
      process: {
        exitCode: null,
        signalCode: null,
        kill(signal) {
          received.push(signal);
          if (signal === 'SIGKILL') {
            this.signalCode = 'SIGKILL';
          }
        },
      },
    };
    await stopLocalNodes([stubbornNode], {
      graceMs: 0,
      dataRoot: tempRoot,
      removeDataRoot: true,
    });
    assert.deepEqual(received, ['SIGTERM', 'SIGKILL']);
    assert.equal(endedStream, true);
    assert.equal(existsSync(tempRoot), false);
  });

test('buildE2eBudgets scales work budgets by machine factor', () => {
  const ref = buildE2eBudgets(1);
  const slow = buildE2eBudgets(3);
  assert.equal(NODE_COUNT, EXPECTED_NODE_COUNT);
  assert.equal(slow.clusterFormMs, ref.clusterFormMs * 3);
  assert.equal(slow.readinessMs, ref.readinessMs * 3);
  assert.equal(slow.attributionMs, ref.attributionMs * 3);
  assert.equal(slow.pollIntervalMs, ref.pollIntervalMs);
});

test('evaluatePublishedMembership and countInFlightReplicaOperations reject incomplete states',
  () => {
    const expected = ['n1', 'n2', 'n3'];
    assert.equal(
      evaluatePublishedMembership([
        {
          publication_id: 'pub-open',
          publication_kind: 'cluster_membership',
          publication_epoch: 2,
          status: 'OPEN',
          published_active_node_ids: JSON.stringify(expected),
        },
        {
          publication_id: 'pub-partial',
          publication_kind: 'cluster_membership',
          publication_epoch: 1,
          status: 'PUBLISHED',
          published_active_node_ids: JSON.stringify(['n1', 'n2']),
        },
      ], expected).ready,
      false,
    );

    const readyResult = evaluatePublishedMembership([
      {
        publication_id: 'pub-3',
        publication_kind: 'cluster_membership',
        publication_epoch: 3,
        status: 'PUBLISHED',
        published_active_node_ids: JSON.stringify(expected),
      },
    ], expected);
    assert.equal(readyResult.ready, true);
    assert.equal(readyResult.publicationEpoch, 3);
    assert.equal(readyResult.publishedNodeCount, 3);

    assert.equal(
      countInFlightReplicaOperations([
        {type: 'ADD', status: 'active', workflow_step: 'ACTIVE'},
        {type: 'REMOVE', status: 'removed', workflow_step: 'REMOVED'},
      ]),
      0,
    );
    assert.equal(
      countInFlightReplicaOperations([
        {type: 'ADD', status: 'active', workflow_step: 'ACTIVE'},
        {type: 'ADD', status: 'syncing', workflow_step: 'SYNCING'},
      ]),
      1,
    );
  });

test('deterministic ratings prefix achieves exact top-10 parity with lagrange.service.js',
  async () => {
    if (!existsSync(RATINGS_FILE)) {
      return;
    }
    const dataset = await loadMovielensPublicRequestDataset(RATINGS_FILE);
    const prefix = selectDeterministicRatingsPrefix(
      dataset.ratings,
      DEFAULT_ROW_LIMIT,
    );
    assert.equal(prefix.length, DEFAULT_ROW_LIMIT);
    assert.equal(prefix[0].ratingId, 1);
    assert.equal(prefix[prefix.length - 1].ratingId, DEFAULT_ROW_LIMIT);

    const byMovie = new Map();
    for (const row of prefix) {
      const entry = byMovie.get(row.movieId) || {
        movie_id: row.movieId,
        rating_sum: 0,
        rating_count: 0,
      };
      entry.rating_sum += row.rating;
      entry.rating_count += 1;
      byMovie.set(row.movieId, entry);
    }
    const groupedRows = [...byMovie.values()].sort(
      (left, right) => left.movie_id - right.movie_id,
    );
    const oracleRows = normalizeOracleTopN(
      rankMovieQuality(
        groupedRows.map((row) => ({
          movie_id: row.movie_id,
          avg_rating: row.rating_sum / row.rating_count,
          rating_count: row.rating_count,
        })),
        TOP_N,
      ),
    );
    const partials = [];
    topnRun(groupedRows, {}, {
      emit: (key, value) => partials.push([key, JSON.stringify(value)]),
    });
    const reducedRows = normalizeCallBindingTopN(topnReduce(partials));
    assert.doesNotThrow(() => assertTopNMatch(oracleRows, reducedRows));

    const tampered = reducedRows.map((row, index) => (
      index === 0 ? {...row, group_key: row.group_key + 1} : row
    ));
    assert.throws(
      () => assertTopNMatch(oracleRows, tampered),
      /diverged from distributed SQL oracle/,
    );
  });

test('tailNodeLogs bounds output and runMovieLens3NodeE2e refuses under LAGRANGE_PROBE=1',
  async () => {
    const tails = tailNodeLogs([
      {nodeId: 'node-0', text: 'line1\nline2\nline3\nline4'},
      {nodeId: 'node-1', text: '', readError: 'ENOENT'},
    ], 2);
    assert.deepEqual(tails, [
      {nodeId: 'node-0', readError: null, tailLines: ['line3', 'line4']},
      {nodeId: 'node-1', readError: 'ENOENT', tailLines: []},
    ]);

    const priorProbe = process.env[PROBE_ENV_KEY];
    process.env[PROBE_ENV_KEY] = PROBE_ENV_ACTIVE;
    try {
      await assert.rejects(
        () => runMovieLens3NodeE2e(),
        /refused under LAGRANGE_PROBE=1/,
      );
    } finally {
      if (priorProbe === undefined) {
        delete process.env[PROBE_ENV_KEY];
      } else {
        process.env[PROBE_ENV_KEY] = priorProbe;
      }
    }
  });

test('stopLocalNodes wakes immediately on process exit events across nodes in parallel',
  async () => {
    const makeEmitterNode = (index) => {
      const proc = new EventEmitter();
      proc.exitCode = null;
      proc.signalCode = null;
      proc.kill = (signal) => {
        if (signal === 'SIGTERM') {
          setTimeout(() => {
            proc.exitCode = 0;
            proc.emit('exit', 0, null);
          }, 10);
        }
      };
      return {index, process: proc};
    };
    const startedAt = Date.now();
    await stopLocalNodes([makeEmitterNode(0), makeEmitterNode(1), makeEmitterNode(2)], {
      graceMs: 2000,
    });
    assert.ok(Date.now() - startedAt < 200,
      'event-driven exit wait finishes promptly without 250ms serial polling');
  });

test('stepVerifyReadiness tracks slow staged transitions and retains lastState on timeout',
  async () => {
    const nodes = [
      {nodeId: 'n1', restUrl: 'http://127.0.0.1:18080'},
      {nodeId: 'n2', restUrl: 'http://127.0.0.1:18084'},
      {nodeId: 'n3', restUrl: 'http://127.0.0.1:18088'},
    ];
    const cluster = {target: 'ws://127.0.0.1:18081/api/admin/stream', nodes};
    const budgets = {...buildE2eBudgets(1), readinessMs: 5000, pollIntervalMs: 1};
    let poll = 0;
    const result = await stepVerifyReadiness(cluster, budgets, {
      sleep: async () => {},
      probeNodeHttpHealth: async (node) => ({
        nodeId: node.nodeId, liveOk: true, readyOk: poll >= 2,
        livezStatus: 200, readyzStatus: poll >= 2 ? 200 : 503,
        readyzReasons: poll >= 2 ? [] : ['booting'],
      }),
      queryRows: async (_target, sql) => {
        if (sql.includes('FROM nodes')) {
          poll += 1;
          return nodes.map((n) => ({node_id: n.nodeId, status: 'active'}));
        }
        if (sql.includes('control_plane_publications')) {
          return poll >= 3 ? [{
            publication_id: 'pub-3', publication_kind: 'cluster_membership',
            publication_epoch: 3, status: 'PUBLISHED',
            published_active_node_ids: JSON.stringify(nodes.map((n) => n.nodeId)),
          }] : [];
        }
        return poll >= 4 ? [{type: 'ADD', status: 'active', workflow_step: 'ACTIVE'}] :
          [{type: 'ADD', status: 'syncing', workflow_step: 'SYNCING'}];
      },
    });
    assert.equal(result.substeps.pollCount, 4);
    assert.equal(typeof result.substeps.activeNodesMs, 'number');
    assert.equal(typeof result.substeps.httpHealthMs, 'number');
    assert.equal(typeof result.substeps.publishedMembershipMs, 'number');
    assert.equal(typeof result.substeps.replicaOpsSettledMs, 'number');

    await assert.rejects(
      () => stepVerifyReadiness(cluster, {...budgets, readinessMs: 15, pollIntervalMs: 5}, {
        probeNodeHttpHealth: async (node) => ({
          nodeId: node.nodeId, liveOk: true, readyOk: false,
          livezStatus: 200, readyzStatus: 503, readyzReasons: ['stuck-readyz'],
        }),
        queryRows: async () => [],
      }),
      /Timed out waiting for cluster health[\s\S]*stuck-readyz/u,
    );
  });

test('stepPgwireAndCallBinding deduplicates scale, reuses session, and closes on binding failure',
  async () => {
    const cluster = {target: 'ws://127.0.0.1:18081/api/admin/stream', dataRoot: '/tmp/e2e-fake'};
    const budgets = {
      ...buildE2eBudgets(1), callBindingMs: 200, attributionMs: 200, pollIntervalMs: 1,
    };
    const oracleTopN = Array.from({length: TOP_N}, (_, i) => ({
      rank: i + 1, group_key: i + 1, agg_value: 5 - i * 0.1,
    }));
    const rawTopN = oracleTopN.map((r) => ({movie_id: r.group_key, score: r.agg_value}));
    let scaleCalls = 0;
    let sessionOpens = 0;
    let sessionCloses = 0;
    const makeSession = () => {
      sessionOpens += 1;
      let closed = false;
      return {
        nodeId: 'n1', host: '127.0.0.1', port: 5432,
        client: {query: async () => ({rows: [{row_count: '4800'}]})},
        close: async () => {
          if (!closed) {
            closed = true;
            sessionCloses += 1;
          }
        },
      };
    };
    let invokeAttempts = 0;
    let receivedSkipScale = false;
    let receivedPreparedDir = null;
    const ok = await stepPgwireAndCallBinding(cluster, oracleTopN, 4800, budgets, {
      sleep: async () => {},
      scaleListener: async () => {
        scaleCalls += 1;
      },
      openSession: async () => makeSession(),
      prebuiltArtifactsPromise: Promise.resolve({projectDirectory: '/tmp/e2e-fake/prebuilt'}),
      deployBinding: async (opts) => {
        receivedSkipScale = opts.skipScale === true;
        receivedPreparedDir = opts.preparedProjectDirectory;
        return {bindingName: 'movielens--call--topn', packageId: 'pkg-1', serviceId: MOVIELENS_CALL_SERVICE_ID};
      },
      invokeBinding: async () => {
        invokeAttempts += 1;
        if (invokeAttempts === 1) throw new Error('transient call cell warmup');
        return rawTopN;
      },
      queryRows: async () => [{
        node_id: 'n1', service_id: MOVIELENS_CALL_SERVICE_ID, access_json: '{"p1":{"read":1}}',
      }],
    });
    assert.equal(scaleCalls, 1, 'scales sys-postgres-wire exactly once');
    assert.equal(receivedSkipScale, true, 'deploy skips redundant second scale');
    assert.equal(receivedPreparedDir, '/tmp/e2e-fake/prebuilt', 'uses overlapped prebuilt dir');
    assert.equal(sessionOpens, 2, 'reuses initial session then reopens once after invoke error');
    assert.equal(sessionCloses, 2, 'closes every opened session cleanly');
    assert.equal(ok.attribution.rowCount, 1);

    // Failed binding deployment must surface the failure and still close the PG session.
    const closesBeforeFail = sessionCloses;
    await assert.rejects(
      () => stepPgwireAndCallBinding(cluster, oracleTopN, 4800, budgets, {
        sleep: async () => {},
        scaleListener: async () => {},
        openSession: async () => makeSession(),
        deployBinding: async () => {
          throw new Error('binding deploy refused');
        },
      }),
      /binding deploy refused/u,
    );
    assert.equal(sessionCloses, closesBeforeFail + 1, 'deploy failure still closes session');

    // Rejecting overlapped artifact build must surface its error and still close session.
    const closesBeforeBuildFail = sessionCloses;
    await assert.rejects(
      () => stepPgwireAndCallBinding(cluster, oracleTopN, 4800, budgets, {
        sleep: async () => {},
        scaleListener: async () => {},
        openSession: async () => makeSession(),
        prebuiltArtifactsPromise: Promise.reject(new Error('wasi build failed')),
      }),
      /wasi build failed/u,
    );
    assert.equal(sessionCloses, closesBeforeBuildFail + 1, 'artifact build failure closes session');

    // Idle unhealthy session (e.g. socket error event) is discarded and reopened before invoke.
    let unhealthyCount = 0;
    const opensBeforeUnhealthy = sessionOpens;
    const closesBeforeUnhealthy = sessionCloses;
    let firstSession = null;
    await stepPgwireAndCallBinding(cluster, oracleTopN, 4800, budgets, {
      sleep: async () => {},
      scaleListener: async () => {},
      openSession: async () => {
        const s = makeSession();
        let healthy = true;
        s.isHealthy = () => healthy;
        s.markUnhealthy = () => {
          healthy = false;
        };
        if (!firstSession) firstSession = s;
        return s;
      },
      deployBinding: async () => {
        firstSession.markUnhealthy();
        unhealthyCount += 1;
        return {
          bindingName: 'movielens--call--topn',
          packageId: 'pkg-2',
          serviceId: MOVIELENS_CALL_SERVICE_ID,
        };
      },
      invokeBinding: async ({session}) => {
        assert.notEqual(session, firstSession, 'invoke must not reuse unhealthy idle session');
        return rawTopN;
      },
      queryRows: async () => [{
        node_id: 'n1', service_id: MOVIELENS_CALL_SERVICE_ID, access_json: '{"p1":{"read":1}}',
      }],
    });
    assert.equal(unhealthyCount, 1);
    assert.equal(sessionOpens, opensBeforeUnhealthy + 2, 'reopened after idle socket error');
    assert.equal(sessionCloses, closesBeforeUnhealthy + 2, 'closed both unhealthy and replacement');
  });
