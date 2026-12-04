/**
 * Regression suite for the 2026-12-04 wall-clock readiness contract supersession
 * (solve/changes/readiness-wall-clock-contract-proposal-20261204.md):
 *  - One shared 240,000 ms wall-clock formation deadline across all arms
 *    (no independent 120-attempt cutoff while wall-clock time remains).
 *  - Substrate-speed invariance (fast 50 ms probes vs slow 2,000 ms probes).
 *  - Bounded wall-clock cadence in Lagrange clusterReady (eliminating deferred
 *    attempt burn and wasted SSH docker-inspect bursts).
 *  - Equivalent stablePolls: 3 stability requirements across Lagrange, TiDB,
 *    and PostgreSQL with unchanged correctness predicates.
 *  - Fail-closed deadline expiration, cancellation, and wall-clock observer
 *    infrastructure attribution.
 */
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  DEFAULT_READINESS,
  DEPLOYMENT_FAILURE,
  READINESS_STATE,
  resolveFormationWindow,
  resolveReadinessBudget,
} from '../real-product-deployment-contract.js';
import {pollReadiness, typedReadiness} from '../real-product-readiness.js';
import {clusterReady} from '../real-product-lagrange-observations.js';
import {waitForTiDbReferenceSqlReady} from '../tidb-reference-lifecycle.js';
import {deployPostgresCluster} from '../real-product-deployer-postgres.js';
import {deployTiDbCluster} from '../real-product-deployer-tidb.js';
import {createScriptedSsh} from './real-product-deployer-scripted-ssh-fixture.js';
import {
  createContainerLedger,
  postgresHealthyRules,
  tidbHealthyRules,
} from './real-product-deployer-product-answers-fixture.js';
import {
  arrayIncludes,
  arrayMap,
  dateNow,
  objectHasOwn,
  stringIncludes,
  stringSlice,
} from '../real-product-captured-intrinsics.js';

const HOSTS = Object.freeze(['10.0.0.1', '10.0.0.2', '10.0.0.3']);
const CLIENT = '10.0.0.9';
const CAMPAIGN = 'camp-wall-clock-contract';
const REQUIRED_SYSTEM_PARTITIONS = Object.freeze([
  'control_plane_publications-p1',
  'replica_operations-p1',
  'schema_operations-p1',
  'sql_transaction_participants-p1',
  'sql_transactions-p1',
  'sql_write_operations-p1',
]);

function createLagrangeSystemQuery(nowFn, isHealthyFn) {
  const nodeIds = arrayMap([1, 2, 3], (n) => `00000000-0000-4000-8000-00000000000${n}`);
  return async (sql) => {
    const nowMs = nowFn();
    if (stringIncludes(sql, 'FROM nodes')) {
      return arrayMap(nodeIds, (id) => ({
        node_id: id,
        status: 'active',
        connection_state: 'ready',
        ready_lease_expires_at: String(nowMs + 3_600_000),
        last_heartbeat: String(nowMs - 500),
      }));
    }
    if (stringIncludes(sql, 'FROM service_endpoints')) {
      return [{
        service_id: 'sys-postgres-wire',
        node_id: nodeIds[0],
        protocol: 'postgresql',
        port: '5432',
        health_status: 'healthy',
      }];
    }
    if (stringIncludes(sql, 'FROM partitions')) {
      return arrayMap(REQUIRED_SYSTEM_PARTITIONS, (partitionId) => ({
        partition_id: partitionId,
        table_name: stringSlice(partitionId, 0, -3),
        replica_count: '3',
        leader_node_id: nodeIds[0],
      }));
    }
    if (stringIncludes(sql, 'FROM services')) {
      const rows = [];
      for (const partitionId of REQUIRED_SYSTEM_PARTITIONS) {
        const limit = isHealthyFn() ? nodeIds.length : 1;
        for (let idx = 0; idx < limit; idx += 1) {
          rows.push({
            partition_id: partitionId,
            node_id: nodeIds[idx],
            status: 'active',
            raft_role: idx === 0 ? 'leader' : 'follower',
          });
        }
      }
      return rows;
    }
    return [];
  };
}

function createLagrangeCadenceCtx({readyAtElapsedMs, probeLatencyMs = 50}) {
  const formationStartedAtMs = 1_000_000;
  let clockMs = formationStartedAtMs + 76_000;
  const sleeps = [];
  let inspectCount = 0;
  let factsCount = 0;
  const budget = resolveReadinessBudget({});
  const deadlineAtMs = formationStartedAtMs + budget.formationDeadlineMs;
  const nodeRoles = arrayMap([1, 2, 3], (n) => ({
    role: 'lagrange-node',
    host: `10.0.0.${n}`,
    address: `10.0.0.${n}`,
    containerId: `c${n}`,
    nodeId: `00000000-0000-4000-8000-00000000000${n}`,
  }));
  const isHealthy = () => (clockMs - formationStartedAtMs) >= readyAtElapsedMs;
  const sshRun = async (_host, _opts, command) => {
    clockMs += probeLatencyMs;
    if (stringIncludes(command, 'docker inspect')) {
      inspectCount += 1;
      return JSON.stringify({Running: true, Status: 'running', ExitCode: 0});
    }
    if (stringIncludes(command, '/management/v1/facts')) {
      factsCount += 1;
      return JSON.stringify({
        facts: {
          topology: {
            state: 'observed',
            underReplicatedPartitionCount: isHealthy() ? 0 : 6,
          },
        },
      }) + '\nhttp_status=200';
    }
    if (stringIncludes(command, '/api/admin/control-snapshot')) {
      const readinessByNodeId = Object.fromEntries(
        arrayMap([1, 2, 3], (n) => [
          `00000000-0000-4000-8000-00000000000${n}`,
          {dimensions: {serveEligible: true}, reasons: []},
        ]),
      );
      return JSON.stringify({
        controlPlaneDiagnostics: {readinessByNodeId},
        replicaOperations: {inFlightCount: 0},
      }) + '\nhttp_status=200';
    }
    return '\nhttp_status=200';
  };
  const ctx = {
    sshRun,
    opts: {},
    clientIp: CLIENT,
    sleep: async (ms) => {
      sleeps.push(ms);
      clockMs += ms;
    },
    now: () => clockMs,
    signal: null,
    deadlineAtMs,
    deadlineMs: budget.formationDeadlineMs,
    formationStartedAtMs,
    formationDeadlineMs: budget.formationDeadlineMs,
    budget,
    watchedRoles: nodeRoles,
  };
  const query = createLagrangeSystemQuery(() => clockMs, isHealthy);
  return {
    ctx,
    nodeRoles,
    query,
    getClockMs: () => clockMs,
    getInspectCount: () => inspectCount,
    getFactsCount: () => factsCount,
    sleeps,
  };
}

describe('2026-12-04 wall-clock readiness contract supersession', () => {
  it('fails closed when pollReadiness is called without a finite deadline or attempt cap',
    async () => {
      await assert.rejects(
        pollReadiness({
          component: 'unbounded-stage',
          intervalMs: 1000,
          sleep: async () => {},
          probe: async () => ({ready: false, diagnostic: {}}),
        }),
        /needs a finite deadline or a positive attempt budget/u,
      );
      for (const badAttempts of [0, -1, 1.5, '120']) {
        await assert.rejects(
          pollReadiness({
            component: 'bad-attempts',
            attempts: badAttempts,
            deadlineMs: 5000,
            intervalMs: 1000,
            sleep: async () => {},
            probe: async () => ({ready: false, diagnostic: {}}),
          }),
          /needs a positive attempt budget/u,
        );
      }
      for (const badStablePolls of [0, -1, 1.5, '3', null]) {
        await assert.rejects(
          pollReadiness({
            component: 'bad-stable-polls',
            stablePolls: badStablePolls,
            deadlineMs: 5000,
            intervalMs: 1000,
            sleep: async () => {},
            probe: async () => ({ready: false, diagnostic: {}}),
          }),
          /needs a positive integer stablePolls/u,
        );
        await assert.rejects(
          waitForTiDbReferenceSqlReady(
            {execInContainer: async () => ({exitCode: 0, stdout: '1', stderr: ''})},
            'c-client',
            {host: '10.0.0.1', port: 4000},
            {timeoutMs: 5000, pollIntervalMs: 1000, stablePolls: badStablePolls},
          ),
          /requires stablePolls to be a positive integer/u,
        );
      }
    });

  it('gives fast (50ms) and slow (2000ms) substrates the same 240,000ms wall-clock window',
    async () => {
      for (const probeRttMs of [50, 2000]) {
        const startMs = 1_000_000;
        let clockMs = startMs;
        const win = resolveFormationWindow({
          clock: () => clockMs,
          budget: resolveReadinessBudget({}),
        });
        const ready = await pollReadiness({
          component: `substrate-${probeRttMs}ms`,
          attempts: DEFAULT_READINESS.attempts,
          stablePolls: DEFAULT_READINESS.stablePolls,
          intervalMs: DEFAULT_READINESS.intervalMs,
          deadlineAtMs: win.deadlineAtMs,
          deadlineMs: win.deadlineMs,
          formationStartedAtMs: win.startedAtMs,
          formationDeadlineMs: win.deadlineMs,
          now: () => clockMs,
          sleep: async (ms) => {
            clockMs += ms;
          },
          probe: async () => {
            clockMs += probeRttMs;
            return {
              ready: (clockMs - startMs) >= 230_000,
              diagnostic: {elapsed: clockMs - startMs},
            };
          },
        });
        assert.equal(ready.state, READINESS_STATE.READY);
        assert.equal(ready.stablePolls, 3);
        assert.equal(ready.formationDeadlineMs, 240_000);
        assert.ok(ready.formationElapsedMs >= 230_000 && ready.formationElapsedMs < 240_000);
        assert.ok(ready.formationRemainingMs > 0);
        if (probeRttMs === 50) {
          assert.ok(ready.attempts > 120,
            `fast substrate must not cut off at 120 attempts (got ${ready.attempts})`);
        }
      }

      // Negative twin: both substrates fail closed promptly at 240,000 ms.
      for (const probeRttMs of [50, 2000]) {
        const startMs = 2_000_000;
        let clockMs = startMs;
        await assert.rejects(
          pollReadiness({
            component: `exhaust-${probeRttMs}ms`,
            attempts: DEFAULT_READINESS.attempts,
            stablePolls: DEFAULT_READINESS.stablePolls,
            intervalMs: DEFAULT_READINESS.intervalMs,
            deadlineAtMs: startMs + 240_000,
            deadlineMs: 240_000,
            formationStartedAtMs: startMs,
            formationDeadlineMs: 240_000,
            now: () => clockMs,
            sleep: async (ms) => {
              clockMs += ms;
            },
            probe: async () => {
              clockMs += probeRttMs;
              return {ready: false, diagnostic: {reason: 'still-replicating'}};
            },
          }),
          (error) => {
            assert.equal(error.code, DEPLOYMENT_FAILURE.READINESS_EXHAUSTED);
            assert.equal(error.deadlineExpired, true);
            assert.equal(error.diagnostic.maxAttempts, null);
            assert.equal(error.diagnostic.formationDeadlineMs, 240_000);
            assert.equal(error.diagnostic.formationRemainingMs, 0);
            assert.ok(error.diagnostic.formationElapsedMs >= 240_000);
            return true;
          },
        );
      }
    });

  it('Lagrange clusterReady runs past 151.65s using 4s cadence sleeps without deferred SSH bursts',
    async () => {
      const harness = createLagrangeCadenceCtx({readyAtElapsedMs: 230_000});
      const ready = await clusterReady(
        harness.ctx,
        'lagrange-system-tables',
        harness.query,
        harness.nodeRoles,
      );
      assert.equal(ready.state, READINESS_STATE.READY);
      assert.equal(ready.stablePolls, 3);
      assert.equal(ready.formationDeadlineMs, 240_000);
      assert.ok(ready.stageElapsedMs > 154_000,
        `stage must exceed old 151.65s cutoff (got ${ready.stageElapsedMs}ms)`);
      assert.ok(ready.formationElapsedMs >= 230_000 && ready.formationElapsedMs < 240_000);
      assert.ok(ready.formationRemainingMs > 0);
      assert.equal(ready.evidence.sampling.factsCadenceMs, 4000);
      assert.equal(objectHasOwn(ready.evidence.sampling, 'factsDeferred'), false);
      // Every poll inspects 3 nodes once; zero wasted deferred-tick inspections!
      assert.equal(harness.getInspectCount(), ready.attempts * 3);
      assert.ok(ready.attempts < 55,
        `4s cadence should keep total polls compact, got ${ready.attempts}`);
      assert.ok(arrayIncludes(harness.sleeps, 4000));

      // Negative twin: never-ready cluster fails closed at 240,000 ms formation deadline.
      const stuck = createLagrangeCadenceCtx({readyAtElapsedMs: 999_000});
      await assert.rejects(
        clusterReady(stuck.ctx, 'lagrange-system-tables', stuck.query, stuck.nodeRoles),
        (error) => {
          assert.equal(error.code, DEPLOYMENT_FAILURE.READINESS_EXHAUSTED);
          assert.equal(error.deadlineExpired, true);
          assert.equal(error.diagnostic.formationDeadlineMs, 240_000);
          assert.equal(error.diagnostic.formationRemainingMs, 0);
          assert.equal(error.diagnostic.maxAttempts, null);
          return true;
        },
      );
    });

  it('wall-clock observerInfrastructure attribution requires enough deadline window for stablePolls',
    async () => {
      // Case W1: product recovers with 9s left (>= 2s quiet window), then SSH errors expire clock.
      let clock1 = 0;
      let n1 = 0;
      await assert.rejects(
        pollReadiness({
          component: 'lagrange-system-tables',
          attempts: null,
          stablePolls: 3,
          intervalMs: 1000,
          deadlineAtMs: 240_000,
          now: () => clock1,
          sleep: async (ms) => {
            clock1 += ms;
          },
          probe: async () => {
            n1 += 1;
            if (n1 === 1) {
              clock1 = 230_000;
              return {ready: false, diagnostic: {denials: ['warming']}};
            }
            if (n1 === 2) {
              clock1 = 231_000;
              return {ready: true, diagnostic: {denials: []}};
            }
            clock1 = 240_500;
            throw new Error('ssh: connect to host 10.0.0.1 port 22: Connection timed out');
          },
        }),
        (error) => {
          assert.equal(error.deadlineExpired, true);
          assert.equal(error.observerInfrastructure, true);
          return true;
        },
      );

      // Case W2: product recovers with 2000ms left (exact boundary; 2x1s sleeps hit deadline
      // before 3rd poll can execute) or 500ms left -> product failure.
      for (const firstReadyAt of [238_000, 239_500]) {
        let clock2 = 0;
        let n2 = 0;
        await assert.rejects(
          pollReadiness({
            component: 'lagrange-system-tables',
            attempts: null,
            stablePolls: 3,
            intervalMs: 1000,
            deadlineAtMs: 240_000,
            now: () => clock2,
            sleep: async (ms) => {
              clock2 += ms;
            },
            probe: async () => {
              n2 += 1;
              if (n2 === 1) {
                clock2 = 237_000;
                return {ready: false, diagnostic: {denials: ['warming']}};
              }
              if (n2 === 2) {
                clock2 = firstReadyAt;
                return {ready: true, diagnostic: {denials: []}};
              }
              clock2 = 240_500;
              throw new Error('ssh: connect to host 10.0.0.1 port 22: Connection timed out');
            },
          }),
          (error) => {
            assert.equal(error.deadlineExpired, true);
            assert.equal(error.observerInfrastructure, false);
            return true;
          },
        );
      }
    });

  it('enforces symmetric stablePolls: 3 and 240,000ms wall-clock bound on TiDB and PostgreSQL',
    async () => {
      // 1. TiDB SQL readiness requires 3 consecutive ready polls and resets on a dip.
      let tidbClock = 1_000_000;
      let sqlPolls = 0;
      const tidbLedger = createContainerLedger();
      const {sshRun: tidbSsh} = createScriptedSsh([
        [/INFORMATION_SCHEMA\.TIKV_STORE_STATUS/u, (command) => {
          if (stringIncludes(command, 'COUNT(*)')) {
            sqlPolls += 1;
            return `${sqlPolls === 3 ? '0' : '1'}\n__exit_code=0`;
          }
          return '1\t10.0.0.1:20160\tUp\n2\t10.0.0.2:20160\tUp\n' +
            '3\t10.0.0.3:20160\tUp\n__exit_code=0';
        }],
        ...tidbHealthyRules(tidbLedger, {hosts: HOSTS}),
      ]);
      const tidbDeployed = await deployTiDbCluster({
        hosts: HOSTS,
        clientIp: CLIENT,
        sshRun: tidbSsh,
        campaignId: CAMPAIGN,
        nowFn: () => tidbClock,
        sleep: async (ms) => {
          tidbClock += ms;
        },
        opts: {},
      });
      assert.equal(sqlPolls, 6, 'TiDB must require 3 consecutive ready polls after a dip on poll 3');
      assert.equal(tidbDeployed.readiness.evidence.sql.stablePolls, 3);
      assert.equal(tidbDeployed.readiness.evidence.sql.attempts, 6);
      assert.equal(tidbDeployed.readiness.evidence.sql.readyAttempts, 5);
      assert.equal(tidbDeployed.readiness.evidence.sql.deniedAttempts, 1);
      assert.equal(tidbDeployed.readiness.evidence.sql.formationDeadlineMs, 240_000);

      // 1b. Direct waitForTiDbReferenceSqlReady fails closed when 2/3 ready polls hit deadline.
      let directClock = 0;
      let directPolls = 0;
      const provider = {
        inspectContainer: async () => ({State: {Running: true, Status: 'running'}}),
        execInContainer: async () => {
          directPolls += 1;
          directClock += 100_000;
          return {exitCode: 0, stdout: '1\n', stderr: ''};
        },
      };
      await assert.rejects(
        waitForTiDbReferenceSqlReady(provider, 'cid-1', {host: '10.0.0.1', port: 4000}, {
          timeoutMs: 240_000,
          pollIntervalMs: 1000,
          stablePolls: 3,
          deadlineAtMs: 240_000,
          formationStartedAtMs: 0,
          formationDeadlineMs: 240_000,
          now: () => directClock,
          sleep: async (ms) => {
            directClock += ms;
          },
        }),
        (error) => {
          assert.equal(error.deadlineExpired, true);
          assert.equal(error.stablePolls, 3);
          assert.equal(error.readyAttempts, 3);
          assert.equal(directPolls, 3);
          assert.equal(error.formationDeadlineMs, 240_000);
          assert.equal(error.formationRemainingMs, 0);
          return true;
        },
      );

      // 2. PostgreSQL single-primary requires 3 consecutive pg_isready passes (resets on dip).
      let pgSingleClock = 2_000_000;
      let pgSinglePolls = 0;
      const pgSingleLedger = createContainerLedger();
      const {sshRun: pgSingleSsh} = createScriptedSsh([
        [/pg_isready/u, () => {
          pgSinglePolls += 1;
          if (pgSinglePolls === 3) throw new Error('127.0.0.1:5432 - rejecting connections');
          return '127.0.0.1:5432 - accepting connections\n';
        }],
        ...postgresHealthyRules(pgSingleLedger, {hosts: HOSTS}),
      ]);
      const pgSingle = await deployPostgresCluster({
        targetId: 'pg-single-primary',
        hosts: HOSTS,
        clientIp: CLIENT,
        sshRun: pgSingleSsh,
        campaignId: CAMPAIGN,
        nowFn: () => pgSingleClock,
        sleep: async (ms) => {
          pgSingleClock += ms;
        },
        opts: {},
      });
      assert.equal(pgSinglePolls, 6);
      assert.equal(pgSingle.readiness.evidence.servers[0].stablePolls, 3);
      assert.equal(pgSingle.readiness.evidence.servers[0].attempts, 6);
      assert.equal(pgSingle.readiness.evidence.servers[0].formationDeadlineMs, 240_000);

      // 3. PostgreSQL sync HA requires 3 consecutive synchronous-standby passes (resets on dip).
      let pgHaClock = 3_000_000;
      let syncPolls = 0;
      let seenShowSync = false;
      const pgHaLedger = createContainerLedger();
      const {sshRun: pgHaSsh} = createScriptedSsh([
        [/SHOW synchronous_standby_names/u, () => {
          seenShowSync = true;
          return 'FIRST 1 (s1, s2)\n';
        }],
        [/FROM pg_stat_replication/u, () => {
          if (seenShowSync) {
            syncPolls += 1;
            if (syncPolls === 3) return 's1|streaming|async\ns2|streaming|async\n';
          }
          return 's1|streaming|sync\ns2|streaming|potential\n';
        }],
        ...postgresHealthyRules(pgHaLedger, {hosts: HOSTS}),
      ]);
      const pgHa = await deployPostgresCluster({
        targetId: 'pg-patroni-sync-ha-rf3',
        hosts: HOSTS,
        clientIp: CLIENT,
        sshRun: pgHaSsh,
        campaignId: CAMPAIGN,
        nowFn: () => pgHaClock,
        sleep: async (ms) => {
          pgHaClock += ms;
        },
        opts: {},
      });
      assert.equal(pgHa.readiness.evidence.servers[0].stablePolls, 1);
      assert.equal(pgHa.readiness.evidence.streaming.stablePolls, 1);
      assert.equal(pgHa.readiness.evidence.synchronous.stablePolls, 3);
      assert.equal(pgHa.readiness.evidence.synchronous.attempts, 6);
      assert.equal(pgHa.readiness.evidence.synchronous.formationDeadlineMs, 240_000);
    });

  it('W1: aborts promptly mid-sleep with non-signal-aware sleeper in TiDB and forwards signal in ' +
    'pollReadiness', async () => {
    const activeTimers = [];
    const plainSleep = (ms) => new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
      activeTimers.push(timer);
    });
    const tidbAbort = new AbortController();
    const tidbStart = dateNow();
    let tidbCalls = 0;
    const abortTimer = setTimeout(() => tidbAbort.abort(new Error('watchdog')), 40);
    try {
      await assert.rejects(
        waitForTiDbReferenceSqlReady(
          {
            inspectContainer: async () => ({State: {Running: true, Status: 'running'}}),
            execInContainer: async () => {
              tidbCalls += 1;
              return {exitCode: 0, stdout: '0\n', stderr: ''};
            },
          },
          'cid-1',
          {host: '10.0.0.1', port: 4000},
          {
            timeoutMs: 10_000,
            pollIntervalMs: 2500,
            stablePolls: 3,
            sleep: plainSleep,
            signal: tidbAbort.signal,
          },
        ),
        (error) => {
          assert.equal(error.aborted, true);
          assert.equal(error.observerInfrastructure, false);
          return true;
        },
      );
    } finally {
      clearTimeout(abortTimer);
    }
    const tidbElapsedMs = dateNow() - tidbStart;
    assert.equal(tidbCalls, 1);
    assert.ok(tidbElapsedMs < 500,
      `TiDB mid-sleep abort must wake promptly (took ${tidbElapsedMs}ms, not 2500ms)`);

    // pollReadiness forwards signal to abort-aware sleepers during 4000ms cadence sleep.
    const pollAbort = new AbortController();
    const receivedSignals = [];
    const receivedDelays = [];
    const pollAbortTimer = setTimeout(() => pollAbort.abort(new Error('watchdog')), 35);
    const pollStart = dateNow();
    try {
      await assert.rejects(
        pollReadiness({
          component: 'lagrange-system-tables',
          attempts: null,
          stablePolls: 3,
          intervalMs: 1000,
          deadlineMs: 240_000,
          signal: pollAbort.signal,
          sleep: (ms, sig) => {
            receivedDelays.push(ms);
            receivedSignals.push(sig);
            return plainSleep(ms);
          },
          probe: async () => ({
            ready: false,
            diagnostic: {underReplicated: 6},
            nextPollDelayMs: 4000,
          }),
        }),
        (error) => {
          assert.equal(error.aborted, true);
          return true;
        },
      );
    } finally {
      clearTimeout(pollAbortTimer);
      for (const timer of activeTimers) clearTimeout(timer);
    }
    assert.deepEqual(receivedDelays, [4000]);
    assert.equal(receivedSignals[0], pollAbort.signal);
    assert.ok((dateNow() - pollStart) < 500, 'pollReadiness mid-sleep abort must wake promptly');
  });

  it('W2: intersects entry/hybrid wall-clock reachability and aligns TiDB post-recovery ' +
    'observerInfrastructure attribution', async () => {
    // 1. Entry-window exhaustion without negative product -> observerInfrastructure: false.
    let entryClock = 238_500;
    await assert.rejects(
      pollReadiness({
        component: 'lagrange-system-tables',
        attempts: null,
        stablePolls: 3,
        intervalMs: 1000,
        deadlineAtMs: 240_000,
        now: () => entryClock,
        sleep: async (ms) => {
          entryClock += ms;
        },
        probe: async () => {
          entryClock = 240_500;
          throw new Error('ssh: connect to host 10.0.0.1 port 22: Connection timed out');
        },
      }),
      (error) => {
        assert.equal(error.deadlineExpired, true);
        assert.equal(error.observerInfrastructure, false);
        return true;
      },
    );

    // 1b. Positive control: ample entry window (3000ms > 2000ms) -> observerInfrastructure: true.
    let ampleClock = 237_000;
    await assert.rejects(
      pollReadiness({
        component: 'lagrange-system-tables',
        attempts: null,
        stablePolls: 3,
        intervalMs: 1000,
        deadlineAtMs: 240_000,
        now: () => ampleClock,
        sleep: async (ms) => {
          ampleClock += ms;
        },
        probe: async () => {
          ampleClock = 240_500;
          throw new Error('ssh: connect to host 10.0.0.1 port 22: Connection timed out');
        },
      }),
      (error) => {
        assert.equal(error.deadlineExpired, true);
        assert.equal(error.observerInfrastructure, true);
        return true;
      },
    );

    // 2. Hybrid attempts + deadlineAtMs: enough attempts (9 >= 3) but insufficient remaining clock
    // (1500ms <= 2000ms) -> observerInfrastructure: false.
    let hybridClock = 237_000;
    let hybridCalls = 0;
    await assert.rejects(
      pollReadiness({
        component: 'hybrid-stage',
        attempts: 10,
        stablePolls: 3,
        intervalMs: 1000,
        deadlineAtMs: 240_000,
        now: () => hybridClock,
        sleep: async (ms) => {
          hybridClock += ms;
        },
        probe: async () => {
          hybridCalls += 1;
          if (hybridCalls === 1) return {ready: false, diagnostic: {denials: ['warming']}};
          if (hybridCalls === 2) {
            hybridClock = 238_500;
            return {ready: true, diagnostic: {denials: []}};
          }
          hybridClock = 240_500;
          throw new Error('ssh: connect to host 10.0.0.1 port 22: Connection timed out');
        },
      }),
      (error) => {
        assert.equal(error.deadlineExpired, true);
        assert.equal(error.observerInfrastructure, false);
        return true;
      },
    );

    // 2b. Hybrid reverse: ample clock (230s remaining) but insufficient attempts (4 - 3 + 1 < 3)
    // -> observerInfrastructure: false.
    let hybridRevClock = 10_000;
    let hybridRevCalls = 0;
    await assert.rejects(
      pollReadiness({
        component: 'hybrid-reverse',
        attempts: 4,
        stablePolls: 3,
        intervalMs: 1000,
        deadlineAtMs: 240_000,
        now: () => hybridRevClock,
        sleep: async (ms) => {
          hybridRevClock += ms;
        },
        probe: async () => {
          hybridRevCalls += 1;
          if (hybridRevCalls <= 2) return {ready: false, diagnostic: {denials: ['warming']}};
          if (hybridRevCalls === 3) return {ready: true, diagnostic: {denials: []}};
          throw new Error('ssh: connect to host 10.0.0.1 port 22: Connection timed out');
        },
      }),
      (error) => {
        assert.equal(error.observerInfrastructure, false);
        return true;
      },
    );

    // 3. TiDB post-denial recovery with ample remaining window + SSH outage -> true (including
    // through typedReadiness!).
    let tidbRecClock = 0;
    let tidbRecCalls = 0;
    const tidbRecProvider = {
      inspectContainer: async () => ({State: {Running: true, Status: 'running'}}),
      execInContainer: async () => {
        tidbRecCalls += 1;
        if (tidbRecCalls === 1) {
          tidbRecClock = 1000;
          return {exitCode: 0, stdout: '0\n', stderr: ''};
        }
        if (tidbRecCalls === 2) {
          tidbRecClock = 2000;
          return {exitCode: 0, stdout: '1\n', stderr: ''};
        }
        tidbRecClock = 240_500;
        const err = new Error('ssh: connect to host 10.0.0.1 port 22: Connection timed out');
        err.exitCode = 255;
        throw err;
      },
    };
    await assert.rejects(
      typedReadiness('tidb-sql-3-up-stores', () =>
        waitForTiDbReferenceSqlReady(tidbRecProvider, 'cid-1', {host: '10.0.0.1', port: 4000}, {
          timeoutMs: 240_000,
          pollIntervalMs: 1000,
          stablePolls: 3,
          deadlineAtMs: 240_000,
          now: () => tidbRecClock,
          sleep: async (ms) => {
            tidbRecClock += ms;
          },
        })),
      (error) => {
        assert.equal(error.code, DEPLOYMENT_FAILURE.READINESS_EXHAUSTED);
        assert.equal(error.deadlineExpired, true);
        assert.equal(error.observerInfrastructure, true);
        return true;
      },
    );

    // 3b. TiDB post-denial recovery too close to deadline (1500ms <= 2000ms) -> false.
    let tidbLateClock = 237_000;
    let tidbLateCalls = 0;
    const tidbLateProvider = {
      inspectContainer: async () => ({State: {Running: true, Status: 'running'}}),
      execInContainer: async () => {
        tidbLateCalls += 1;
        if (tidbLateCalls === 1) return {exitCode: 0, stdout: '0\n', stderr: ''};
        if (tidbLateCalls === 2) {
          tidbLateClock = 238_500;
          return {exitCode: 0, stdout: '1\n', stderr: ''};
        }
        tidbLateClock = 240_500;
        const err = new Error('ssh: connect to host 10.0.0.1 port 22: Connection timed out');
        err.exitCode = 255;
        throw err;
      },
    };
    await assert.rejects(
      typedReadiness('tidb-sql-3-up-stores', () =>
        waitForTiDbReferenceSqlReady(tidbLateProvider, 'cid-1', {host: '10.0.0.1', port: 4000}, {
          timeoutMs: 240_000,
          pollIntervalMs: 1000,
          stablePolls: 3,
          deadlineAtMs: 240_000,
          now: () => tidbLateClock,
          sleep: async (ms) => {
            tidbLateClock += ms;
          },
        })),
      (error) => {
        assert.equal(error.deadlineExpired, true);
        assert.equal(error.observerInfrastructure, false);
        return true;
      },
    );

    // 3c. TiDB entry-window exhaustion (entered with 1500ms <= 2000ms) -> false.
    let tidbEntryClock = 238_500;
    const tidbEntryProvider = {
      inspectContainer: async () => ({State: {Running: true, Status: 'running'}}),
      execInContainer: async () => {
        tidbEntryClock = 240_500;
        const err = new Error('ssh: connect to host 10.0.0.1 port 22: Connection timed out');
        err.exitCode = 255;
        throw err;
      },
    };
    await assert.rejects(
      typedReadiness('tidb-sql-3-up-stores', () =>
        waitForTiDbReferenceSqlReady(tidbEntryProvider, 'cid-1', {host: '10.0.0.1', port: 4000}, {
          timeoutMs: 240_000,
          pollIntervalMs: 1000,
          stablePolls: 3,
          deadlineAtMs: 240_000,
          now: () => tidbEntryClock,
          sleep: async (ms) => {
            tidbEntryClock += ms;
          },
        })),
      (error) => {
        assert.equal(error.deadlineExpired, true);
        assert.equal(error.observerInfrastructure, false);
        return true;
      },
    );
  });

  it('W3: fails closed on invalid intervalMs, pollIntervalMs, and nextPollDelayMs without ' +
    'silent fallback', async () => {
    for (const badInterval of [-1, Number.NaN, Number.POSITIVE_INFINITY, '1000', undefined, null]) {
      await assert.rejects(
        pollReadiness({
          component: 'bad-interval',
          deadlineMs: 5000,
          intervalMs: badInterval,
          sleep: async () => {},
          probe: async () => ({ready: true, diagnostic: {}}),
        }),
        /needs a finite non-negative intervalMs/u,
      );
      await assert.rejects(
        waitForTiDbReferenceSqlReady(
          {execInContainer: async () => ({exitCode: 0, stdout: '1', stderr: ''})},
          'cid-1',
          {host: '10.0.0.1', port: 4000},
          {timeoutMs: 5000, pollIntervalMs: badInterval},
        ),
        /requires pollIntervalMs to be a finite non-negative number/u,
      );
    }

    for (const badDelay of [-1, Number.NaN, Number.POSITIVE_INFINITY, '4000', {}]) {
      for (const readyFlag of [false, true]) {
        await assert.rejects(
          pollReadiness({
            component: 'bad-next-delay',
            deadlineMs: 5000,
            intervalMs: 1000,
            sleep: async () => {},
            probe: async () => ({ready: readyFlag, diagnostic: {}, nextPollDelayMs: badDelay}),
          }),
          /returned invalid nextPollDelayMs/u,
        );
      }
    }
  });
});
