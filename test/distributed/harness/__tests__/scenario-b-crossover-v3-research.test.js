import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';
import {scaleByMachineFactor} from '../../../../scripts/test-machine-factor.js';

import {
  COMPARATIVE_PROFILES_BY_ID,
  COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE,
  COMPARATIVE_SCENARIO_B_V3_RESEARCH_PROFILE,
  buildCampaignSpendPreflight,
  buildComparativeCampaignManifest,
  enforceRunnerGcpSpendAdmission,
  researchProfileWithSession,
} from '../comparative-benchmark-campaign-manifest.js';
import {runComparativeCampaign} from '../comparative-benchmark-campaign-runner.js';
import {
  campaignImagesByRole,
  roundTripMeasurer,
} from '../comparative-benchmark-host-preparation.js';
import {provisionComparativeHosts} from '../comparative-benchmark-provisioning.js';
import {createWorkloadRunExecutor} from '../comparative-benchmark-workload-call-site.js';
import {
  DECLARED_HOST_IDENTITY,
  INTER_NODE_PATH,
  PRODUCT_QUIESCENCE_STATUS,
  SUBSTRATE_KIND,
  buildSubstrateDescriptor,
  createProductQuiescenceObserver,
} from '../raw-observation-research-fields.js';
import {
  arrayEvery,
  arrayFilter,
  arrayIncludes,
  arrayJoin,
  arrayMap,
  stringIncludes,
} from '../real-product-captured-intrinsics.js';
import {
  SCENARIO_B_LAYOUT_SETTLE_STATUS,
  awaitSettledScenarioBPartitionLayout,
} from '../scenario-b-call-cell-telemetry.js';
import {
  COMPARATIVE_TARGET,
  PD_IMAGE_DEFAULT,
  TARGET_DATA_HOSTS,
  TIDB_IMAGE_DEFAULT,
  TIKV_IMAGE_DEFAULT,
  deployComparativeTarget,
} from '../real-product-cluster-deployers.js';
import {
  TIDB_SQL_CLIENT_IMAGE,
  deploymentFailure,
} from '../real-product-deployment-contract.js';
import {resolveScenarioBComparatorStrategyForTarget} from '../scenario-b-comparators.js';
import {
  SCENARIO_B_ENGINE_FAMILY,
  SCENARIO_B_TARGET_ID,
  getScenarioBConfiguration,
  isKnownScenarioBTargetId,
} from '../scenario-b-configuration-registry.js';
import {generateScenarioBRiskDataset} from '../scenario-b-risk-dataset.js';
import {createScenarioBTargetAdapter} from '../scenario-b-workload-adapters.js';
import {waitForPhysicalTablePlacement} from '../tidb-reference-physical-placement-proof.js';
import {
  createContainerLedger,
  tidbHealthyRules,
} from './real-product-deployer-product-answers-fixture.js';
import {createScriptedSsh} from './real-product-deployer-scripted-ssh-fixture.js';

const arraySlice = Function.call.bind(Array.prototype.slice);
const arraySort = Function.call.bind(Array.prototype.sort);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const CLI = path.join(REPO_ROOT, 'docs/benchmarks/cloud/run-comparative-benchmarks.mjs');

const SEVEN_HOSTS = Object.freeze([
  '10.10.0.1', '10.10.0.2', '10.10.0.3', '10.10.0.4', '10.10.0.5', '10.10.0.6', '10.10.0.7',
]);

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: scaleByMachineFactor(15_000),
  });
}

function buildFiveStorePlacementProvider({downStoreIdx = -1, badPeerAddress = null} = {}) {
  const expectedAddresses = arrayMap(arraySlice(SEVEN_HOSTS, 2), (ip) => `${ip}:20160`);
  const storeLines = arrayMap(expectedAddresses, (addr, idx) =>
    `${idx + 1}\t${addr}\t${idx === downStoreIdx ? 'Offline' : 'Up'}`);
  const peerLines = [
    `101\t1\t1\t${badPeerAddress ?? expectedAddresses[0]}\t0\t1\tNORMAL\taccount_events`,
    `101\t2\t3\t${expectedAddresses[2]}\t0\t0\tNORMAL\taccount_events`,
    `101\t3\t5\t${expectedAddresses[4]}\t0\t0\tNORMAL\taccount_events`,
    `102\t4\t2\t${expectedAddresses[1]}\t0\t1\tNORMAL\tmerchant_events`,
    `102\t5\t4\t${expectedAddresses[3]}\t0\t0\tNORMAL\tmerchant_events`,
    `102\t6\t5\t${expectedAddresses[4]}\t0\t0\tNORMAL\tmerchant_events`,
  ];
  const provider = {
    execInContainer: async (_cid, argv) => {
      const sqlText = Array.isArray(argv) ? arrayJoin(argv, ' ') : String(argv);
      const isStoreQuery = stringIncludes(sqlText, 'ORDER BY STORE_ID');
      return {
        exitCode: 0,
        stdout: `${arrayJoin(isStoreQuery ? storeLines : peerLines, '\n')}\n`,
        stderr: '',
      };
    },
  };
  return {expectedAddresses, provider};
}

function buildSevenNodeSubstrateInput(hostIds) {
  return {
    kind: SUBSTRATE_KIND.GCP,
    interNodePath: INTER_NODE_PATH.VPC,
    hosts: arrayMap(hostIds, (hostId, idx) => ({
      hostId, ip: `10.10.0.${idx + 1}`, bootId: `boot-${idx + 1}`,
      cpus: 4, memGb: 16, primaryIface: 'ens4', linkType: 'wired',
    })),
    loadGeneratorHostId: 'gcp-client',
    nodeHostMap: arrayMap(hostIds, (hostId, nodeIndex) => ({
      nodeIndex, hostId, declaredHostId: hostId, machineHostName: hostId,
      declaredHostIdentity: DECLARED_HOST_IDENTITY.OBSERVED,
    })),
    declaredHostCount: hostIds.length,
    storage: {root: null, kind: 'container-layer'},
  };
}

function writeJsonFile(dir, name, value) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
  return filePath;
}

describe('TiDB physical placement proof generalized to 5 TiKV stores (RF=3)', () => {
  it('verifies 5 Up TiKV stores and RF=3 distinct peers per region across the 5-store set', async () => {
    const {expectedAddresses, provider} = buildFiveStorePlacementProvider();
    const res = await waitForPhysicalTablePlacement({
      provider, clientContainerId: 'cid-mysql', endpoint: {host: '10.10.0.1', port: 4000},
      databaseName: 'lagrange_tidb_oltp', tableNames: ['account_events', 'merchant_events'],
      expectedAddresses, replicaTarget: 3, timeoutMs: 100, pollIntervalMs: 10,
    });
    assert.equal(res.ready, true);
    assert.equal(res.storesReady, true);
    assert.equal(res.upStores.length, 5);
    assert.equal(res.regions.length, 2);
  });

  it('fails closed when any of the 5 stores is Offline, a peer is unexpected, or < RF stores', async () => {
    const down = buildFiveStorePlacementProvider({downStoreIdx: 4});
    await assert.rejects(() => waitForPhysicalTablePlacement({
      provider: down.provider, clientContainerId: 'cid-mysql',
      endpoint: {host: '10.10.0.1', port: 4000}, databaseName: 'lagrange_tidb_oltp',
      tableNames: ['account_events', 'merchant_events'], expectedAddresses: down.expectedAddresses,
      replicaTarget: 3, timeoutMs: 25, pollIntervalMs: 10,
    }), (err) => {
      assert.equal(err.lastEvaluation?.storesReady, false);
      return true;
    });

    const rogue = buildFiveStorePlacementProvider({badPeerAddress: '10.99.0.1:20160'});
    await assert.rejects(() => waitForPhysicalTablePlacement({
      provider: rogue.provider, clientContainerId: 'cid-mysql',
      endpoint: {host: '10.10.0.1', port: 4000}, databaseName: 'lagrange_tidb_oltp',
      tableNames: ['account_events', 'merchant_events'], expectedAddresses: rogue.expectedAddresses,
      replicaTarget: 3, timeoutMs: 25, pollIntervalMs: 10,
    }), (err) => {
      assert.equal(err.lastEvaluation?.storesReady, true);
      assert.equal(err.lastEvaluation?.ready, false);
      return true;
    });

    await assert.rejects(() => waitForPhysicalTablePlacement({
      provider: down.provider, clientContainerId: 'cid-mysql',
      endpoint: {host: '10.10.0.1', port: 4000}, databaseName: 'lagrange_tidb_oltp',
      tableNames: ['account_events'], expectedAddresses: ['10.0.0.1:20160', '10.0.0.2:20160'],
      replicaTarget: 3, timeoutMs: 25, pollIntervalMs: 10,
    }), /at least 3/u);
  });
});

describe('7-VM matched-budget TiDB arm (tidb-tikv-7vm-rf3)', () => {
  it('registers exact 7-VM matched-budget topology without polluting engine families', () => {
    assert.equal(SCENARIO_B_TARGET_ID.TIDB_TIKV_7VM_RF3, 'tidb-tikv-7vm-rf3');
    assert.equal(COMPARATIVE_TARGET.TIDB_TIKV_7VM_RF3, 'tidb-tikv-7vm-rf3');
    assert.equal(isKnownScenarioBTargetId('tidb-tikv-7vm-rf3'), true);
    assert.equal(arrayIncludes(Object.values(SCENARIO_B_ENGINE_FAMILY), 'tidb-tikv-7vm-rf3'), false);
    assert.equal(TARGET_DATA_HOSTS['tidb-tikv-7vm-rf3'], 7);

    const cfg = getScenarioBConfiguration('tidb-tikv-7vm-rf3');
    assert.equal(cfg.systemId, 'tidb-tikv');
    assert.equal(cfg.engineFamily, SCENARIO_B_ENGINE_FAMILY.TIDB_TIKV);
    assert.equal(cfg.dataHostCount, 7);
    const roleCounts = Object.fromEntries(
      arrayMap(cfg.resourceAccounting.mandatoryRoles, (r) => [r.role, r.count]),
    );
    assert.deepEqual(roleCounts, {
      'pd': 1, 'tikv': 5, 'tidb': 2, 'app-risk-coordinator': 1,
    });
    assert.equal(
      resolveScenarioBComparatorStrategyForTarget('tidb-tikv-7vm-rf3')?.strategyId,
      'tidb-batched-level-pushdown-v2',
    );

    const imgs = campaignImagesByRole({
      targets: ['tidb-tikv-7vm-rf3'],
      lagrangeImage: 'lagrange:should-not-appear',
    });
    for (const expected of [PD_IMAGE_DEFAULT, TIKV_IMAGE_DEFAULT, TIDB_IMAGE_DEFAULT,
      TIDB_SQL_CLIENT_IMAGE]) {
      assert.ok(arrayIncludes(imgs.data, expected), `missing ${expected}`);
    }
    assert.equal(arrayIncludes(imgs.data, 'lagrange:should-not-appear'), false);
  });

  it('deploys 1 PD + 2 TiDB + 5 TiKV across 7 VMs, proves both bindings and both readiness stages', async () => {
    const ledger = createContainerLedger();
    const versionHosts = [];
    const {sshRun} = createScriptedSsh([
      [
        /tidb_version\(\)/u,
        (command) => {
          const match = /--host=([^\s']+)/u.exec(command);
          if (match) versionHosts.push(match[1]);
          return 'Release Version: v8.5.8\\nEdition: Community\n__exit_code=0';
        },
      ],
      ...tidbHealthyRules(ledger),
    ]);
    const deployed = await deployComparativeTarget('tidb-tikv-7vm-rf3', {
      hosts: SEVEN_HOSTS, clientIp: '10.10.0.99', sshRun, opts: {},
      campaignId: 'bench-tidb7-unit', sleep: async () => {},
    });
    assert.equal(deployed.targetId, 'tidb-tikv-7vm-rf3');
    const roleCounts = {};
    for (const r of deployed.roles) roleCounts[r.role] = (roleCounts[r.role] || 0) + 1;
    assert.equal(roleCounts.pd, 1);
    assert.equal(roleCounts.tidb, 2);
    assert.equal(roleCounts.tikv, 5);
    assert.deepEqual(arraySort(versionHosts), ['10.10.0.1', '10.10.0.2']);
    assert.equal(deployed.endpoint.binding.host, '10.10.0.1');
    assert.equal(deployed.endpoint.additionalBindings?.length, 1);
    assert.equal(deployed.endpoint.additionalBindings[0].host, '10.10.0.2');
    assert.equal(Array.isArray(deployed.readiness.evidence.sql), true);
    assert.deepEqual(
      arrayMap(deployed.readiness.evidence.sql, (s) => s.endpoint),
      ['10.10.0.1:4000', '10.10.0.2:4000'],
    );

    await assert.rejects(
      () => deployComparativeTarget('tidb-tikv-7vm-rf3', {
        hosts: arraySlice(SEVEN_HOSTS, 0, 3), clientIp: '10.10.0.99', sshRun, opts: {},
        campaignId: 'bench-tidb7-short', sleep: async () => {},
      }),
      /needs 7 data hosts/u,
    );
  });

  it('forwards both TiDB SQL endpoints to the workload driver and balances workers 50/50', async () => {
    let capturedRequest = null;
    const executor = createWorkloadRunExecutor({
      clientHost: '10.10.0.99',
      describeLoadGenerator: async () => ({host: '10.10.0.99'}),
      runWorkload: async (request) => {
        capturedRequest = request;
        return {
          recordKind: 'benchmark-workload-run',
          dispatch: {status: 'executed'},
          identity: {harness: {adapterIds: ['tidb-sql-pushdown-app-coordinator-adapter']}},
          plan: {offeredRatePerSec: 10, workload: request.plan.workload},
          deployment: {
            endpoint: request.connection.endpoint,
            dataset: {verification: {status: 'verified'}},
          },
          observations: {runStatus: 'completed', accounting: {offered: 1, completed: 1}},
          correctness: {finalState: {status: 'reconciled'}},
          loadGenerator: {
            hostname: 'lg', nodeVersion: process.version, checkout: {}, nativeClients: {},
          },
          cleanup: {closed: true},
        };
      },
    });
    const manifest = buildComparativeCampaignManifest({
      campaignId: 'bench-tidb7-ep',
      profile: COMPARATIVE_SCENARIO_B_V3_RESEARCH_PROFILE,
      targets: ['tidb-tikv-7vm-rf3'],
    });
    await executor({
      run: manifest.runs[0],
      manifest,
      deployment: {
        endpoint: {host: '10.10.0.1', port: 4000, protocol: 'mysql'},
        access: {connection: {user: 'root', database: 'lagrange_tidb_oltp'}},
        roles: [
          {role: 'pd', host: '10.10.0.1'},
          {role: 'tidb', host: '10.10.0.1'},
          {role: 'tidb', host: '10.10.0.2'},
        ],
      },
    });
    assert.deepEqual(capturedRequest.connection.sqlEndpoints, [
      {host: '10.10.0.1', port: 4000},
      {host: '10.10.0.2', port: 4000},
    ]);

    const openedHosts = [];
    const dataset = generateScenarioBRiskDataset({profileId: 'smoke', seed: 42});
    const adapter = await createScenarioBTargetAdapter({
      targetId: 'tidb-tikv-7vm-rf3', dataset,
      endpoint: {host: '10.10.0.1', port: 4000},
      sqlEndpoints: [{host: '10.10.0.1', port: 4000}, {host: '10.10.0.2', port: 4000}],
      databaseName: 'lagrange_tidb_oltp',
      createMysqlConnection: async (params) => {
        openedHosts.push(params.host);
        return {
          beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {},
          execute: async () => {
            throw new Error('stop-after-pool-connect');
          },
          end: async () => {},
        };
      },
    });
    const baseReq = dataset.tables.accounts[0];
    for (const workerId of [1, 2, 3, 4]) {
      await assert.rejects(() => adapter.executeDecision({
        requestId: `req-${workerId}`, invocationId: `inv-${workerId}`,
        idempotencyKey: `idem-${workerId}`, accountId: baseReq.accountId,
        merchantId: dataset.tables.merchants[0].merchantId,
        deviceId: dataset.tables.devices[0].deviceId,
        relatedAccountId: dataset.tables.relatedAccounts[0].relatedAccountId,
        amountCents: 1000, workerId,
      }), /stop-after-pool-connect/u);
    }
    await adapter.close();
    const host1Count = arrayFilter(openedHosts, (h) => h === '10.10.0.1').length;
    const host2Count = arrayFilter(openedHosts, (h) => h === '10.10.0.2').length;
    assert.equal(host1Count, host2Count);
    assert.ok(host1Count >= 6);
  });

  it('forwards all discovered Lagrange sys-postgres-wire sqlEndpoints and round-robins across them', async () => {
    let capturedRequest = null;
    const executor = createWorkloadRunExecutor({
      clientHost: '10.10.0.99',
      describeLoadGenerator: async () => ({hostname: 'lg', bootId: 'b'}),
      runWorkload: async (request) => {
        capturedRequest = request;
        return {
          recordKind: 'benchmark-workload-run',
          dispatch: {status: 'executed'},
          identity: {harness: {adapterIds: ['lagrange-colocated-compute-adapter']}},
          plan: {offeredRatePerSec: 10, workload: request.plan.workload},
          deployment: {
            endpoint: request.connection.endpoint,
            dataset: {verification: {status: 'verified'}},
          },
          observations: {runStatus: 'completed', accounting: {offered: 1, completed: 1}},
          correctness: {finalState: {status: 'reconciled'}},
          loadGenerator: {
            hostname: 'lg', nodeVersion: process.version, checkout: {}, nativeClients: {},
          },
          cleanup: {closed: true},
        };
      },
    });
    const manifest = buildComparativeCampaignManifest({
      campaignId: 'bench-lag7-ep',
      profile: COMPARATIVE_SCENARIO_B_V3_RESEARCH_PROFILE,
      targets: ['lagrange-7node-rf3'],
    });
    const hosts = ['10.20.0.1', '10.20.0.2', '10.20.0.3'];
    await executor({
      run: manifest.runs[0],
      manifest,
      deployment: {
        endpoint: {host: hosts[0], port: 5433, protocol: 'postgresql'},
        access: {connection: {user: 'lagrange', password: 'pw', database: 'lagrange'}},
        roles: [
          ...arrayMap(hosts, (host, idx) => ({
            role: 'lagrange-node', host, address: host, containerId: `c${idx + 1}`, nodeId: `n${idx + 1}`,
          })),
          ...arrayMap(hosts, (host, idx) => ({
            role: 'sys-postgres-wire', host, address: host, containerId: `c${idx + 1}`, nodeId: `n${idx + 1}`, port: 5433,
          })),
        ],
      },
    });
    assert.deepEqual(capturedRequest.connection.sqlEndpoints, [
      {host: '10.20.0.1', port: 5433},
      {host: '10.20.0.2', port: 5433},
      {host: '10.20.0.3', port: 5433},
    ]);

    const openedHosts = [];
    const dataset = generateScenarioBRiskDataset({profileId: 'smoke', seed: 42});
    const adapter = await createScenarioBTargetAdapter({
      targetId: 'lagrange-7node-rf3',
      dataset,
      endpoint: {host: hosts[0], port: 5433},
      sqlEndpoints: capturedRequest.connection.sqlEndpoints,
      credentials: {user: 'lagrange', password: 'pw', database: 'lagrange'},
      serviceInvoker: async () => ({decision: 'approve'}),
      createPgClient: (params) => {
        openedHosts.push(params.host);
        return {
          connect: async () => {},
          query: async () => ({rows: [{row_count: 1}]}),
          end: async () => {},
        };
      },
    });
    await adapter.prepareDataset();
    await adapter.close();
    const counts = arrayMap(hosts, (host) => arrayFilter(openedHosts, (h) => h === host).length);
    for (const count of counts) {
      assert.ok(count >= 1, `expected every Lagrange sqlEndpoint to receive connections, got ${JSON.stringify(counts)}`);
    }
  });
});

describe('scenario-b-v3-research profile, spend admission, provisioning, and CLI dry-run', () => {
  it('supports --dataset-profile, --slo-p99-ms, --sweep-points, and truthful TiDB spend admission', () => {
    assert.equal(
      COMPARATIVE_PROFILES_BY_ID['scenario-b-v3-research'],
      COMPARATIVE_SCENARIO_B_V3_RESEARCH_PROFILE,
    );
    const customized = researchProfileWithSession(COMPARATIVE_SCENARIO_B_V3_RESEARCH_PROFILE, {
      datasetProfileId: 'b1-primary-v3',
      sloP99Ms: 2000,
      sweepPoints: [
        {workers: 4, offeredRatePerSec: 5, scheduledDecisions: 32},
        {workers: 8, offeredRatePerSec: 10, scheduledDecisions: 64},
      ],
    });
    const lagManifest = buildComparativeCampaignManifest({
      campaignId: 'bench-v3-lag7', profile: customized, targets: ['lagrange-7node-rf3'],
    });
    const tidbManifest = buildComparativeCampaignManifest({
      campaignId: 'bench-v3-tidb7', profile: customized, targets: ['tidb-tikv-7vm-rf3'],
    });
    assert.equal(lagManifest.plan.slo.p99Ms, 2000);
    assert.equal(tidbManifest.plan.slo.p99Ms, 2000);
    assert.ok(arrayEvery(lagManifest.runs, (r) => r.workload.profileId === 'b1-primary-v3'));
    assert.ok(arrayEvery(tidbManifest.runs, (r) => r.workload.profileId === 'b1-primary-v3'));

    const gitCommit = 'a'.repeat(40);
    const lagPreflight = buildCampaignSpendPreflight({manifest: lagManifest});
    const tidbPreflight = buildCampaignSpendPreflight({
      manifest: tidbManifest, project: 'proj-1', zone: 'europe-north1-a',
      clusterPrefix: 'lagrange-bench',
      candidate: {
        productCommitSha: gitCommit, harnessCommitSha: gitCommit,
        artifactIdentity: TIDB_IMAGE_DEFAULT,
      },
    });
    assert.equal(lagPreflight.topology.totalClusterVmCount, 8);
    assert.equal(tidbPreflight.topology.totalClusterVmCount, 8);
    assert.equal(lagPreflight.topology.dataNodeVmCount, 7);
    assert.equal(tidbPreflight.topology.dataNodeVmCount, 7);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidb7-spend-'));
    try {
      const planFile = writeJsonFile(tmpDir, 'plan.json', tidbPreflight);
      const manifestFile = writeJsonFile(tmpDir, 'manifest.json', tidbManifest);
      const quotaFile = writeJsonFile(tmpDir, 'quota.json', {
        availableCpus: 128, availableInstances: 32, availableSsdGb: 4096,
      });
      const approvalFile = writeJsonFile(tmpDir, 'approval.json', {
        approvalId: 'appr-tidb7-test', approved: true, approvedBy: 'operator',
        approvedAt: new Date(Date.now() - 60000).toISOString(),
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        approvedPlanDigest: tidbPreflight.planDigest,
        manifestDigest: tidbManifest.manifestDigest, project: 'proj-1', account: 'op@example.com',
        zone: 'europe-north1-a', stageId: tidbPreflight.stageId,
        campaignAllocationId: tidbPreflight.campaignAllocationId,
        clusterPrefix: 'lagrange-bench', candidate: tidbPreflight.candidate,
        approvedMaxUsd: tidbPreflight.costEstimate.conservativeUpperBoundTotalUsd + 5,
        approvedMaxVmHours: tidbPreflight.vmHourAccounting.totalClusterVmHours + 5,
        approvedMaxLifetimeSeconds: tidbPreflight.providerLifetimeContract.vmMaxRunDurationSeconds,
        approvedMaxAttempts: 1, allowAutomaticBillableRetries: false,
      });
      const decision = enforceRunnerGcpSpendAdmission({
        opts: {
          spendApprovalFile: approvalFile, spendPlanFile: planFile,
          spendManifestFile: manifestFile, spendQuotaFile: quotaFile,
          gcpProject: 'proj-1', gcpAccount: 'op@example.com', gcpZone: 'europe-north1-a',
          clusterPrefix: 'lagrange-bench', lagrangeImage: 'ghcr.io/lagrangedb/lagrange:0.1.0',
        },
        manifest: tidbManifest, gitCommit, deploymentFailure,
      });
      assert.equal(decision.admitted, true);
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }

    assert.throws(() => researchProfileWithSession(COMPARATIVE_SCENARIO_B_V3_RESEARCH_PROFILE, {
      datasetProfileId: 'invalid-profile',
    }), /datasetProfileId must be one of/u);
    assert.throws(() => researchProfileWithSession(COMPARATIVE_SCENARIO_B_RESEARCH_PROFILE, {
      sloP99Ms: 0,
    }), /sloP99Ms must be a positive number/u);
  });

  it('skips Lagrange pinned-image resolution when provisioning a TiDB-only plan', async () => {
    const commands = [];
    const sshRun = async (host, _opts, command) => {
      commands.push({host, command});
      if (stringIncludes(command, 'docker info')) return '26.1.0\n__exit_code=0';
      if (stringIncludes(command, 'docker pull')) return 'pulled\n__exit_code=0';
      if (stringIncludes(command, 'docker image inspect')) {
        return `sha256:${'b'.repeat(64)}\n__exit_code=0`;
      }
      if (stringIncludes(command, '--version')) return 'v22.23.2\n__exit_code=0';
      if (stringIncludes(command, 'git rev-parse')) return `${'a'.repeat(40)}\n__exit_code=0`;
      return 'ok\n__exit_code=0';
    };
    const res = await provisionComparativeHosts({
      hosts: [
        {ip: '10.10.0.1', role: 'data', sshTarget: 'u@10.10.0.1'},
        {ip: '10.10.0.99', role: 'client', sshTarget: 'u@10.10.0.99', repoPath: '/repo', nodePath: 'node'},
      ],
      plan: {
        images: {data: [TIDB_IMAGE_DEFAULT], client: []},
        harnessCommit: 'a'.repeat(40), tarballs: [],
        vm: {
          imageFamily: 'ubuntu-2404', imageProject: 'ubuntu-os-cloud',
          bootDiskSize: '100GB', bootDiskType: 'pd-ssd', firewallAllow: 'tcp:22',
        },
        nodeMinimum: '22.0.0',
      },
      sshRun,
      opts: {lagrangeImage: 'lagrange:absent', lagrangeImageContent: `sha256:${'f'.repeat(64)}`},
      pushHarnessCommit: async () => {},
    });
    assert.equal(res.pinnedImage ?? null, null);
    assert.equal(
      arrayFilter(commands, (c) => stringIncludes(c.command, 'lagrange:absent')).length,
      0,
    );
  });

  it('validates 7-node GCP substrate descriptor and still rejects host colocation', () => {
    const valid = buildSubstrateDescriptor(buildSevenNodeSubstrateInput([
      'gcp-1', 'gcp-2', 'gcp-3', 'gcp-4', 'gcp-5', 'gcp-6', 'gcp-7',
    ]));
    assert.equal(valid.declaredHostCount, 7);
    assert.equal(valid.nodeHostMap.length, 7);

    assert.throws(() => buildSubstrateDescriptor(buildSevenNodeSubstrateInput([
      'gcp-1', 'gcp-2', 'gcp-3', 'gcp-4', 'gcp-5', 'gcp-6', 'gcp-6',
    ])), /distinct host/u);
  });

  it('skips Lagrange pg quiescence & transaction telemetry for TiDB and deduplicates RTT hosts', async () => {
    let readerCalls = 0;
    const observeQuiescence = createProductQuiescenceObserver({
      createQueryReader: () => {
        readerCalls += 1;
        return async () => [];
      },
    });
    const q = await observeQuiescence({
      deployment: {
        targetId: 'tidb-tikv',
        endpoint: {host: '10.10.0.1', port: 4000, protocol: 'mysql'},
        access: {connection: {}},
      },
    });
    assert.equal(q.status, PRODUCT_QUIESCENCE_STATUS.UNAVAILABLE);
    assert.equal(readerCalls, 0);

    const measurer = roundTripMeasurer({
      opts: {substrate: SUBSTRATE_KIND.MULTI_HOST},
      manifest: {campaignId: 'bench-tidb-rtt'},
      client: {ip: '10.10.0.99'},
      sshRun: async () => '3 packets transmitted, 3 received, 0% packet loss, time 200ms\n' +
        'rtt min/avg/max/mdev = 0.2/0.3/0.4/0.05 ms',
    });
    const matrix = await measurer({
      deployment: {
        endpoint: {host: '10.10.0.1', port: 4000, protocol: 'mysql'},
        roles: [
          {role: 'pd', host: '10.10.0.1'},
          {role: 'tidb', host: '10.10.0.1'},
          {role: 'tikv', host: '10.10.0.1'},
          {role: 'tikv', host: '10.10.0.2'},
          {role: 'tikv', host: '10.10.0.3'},
          {role: 'tidb-readiness-client', host: '10.10.0.1', measured: false},
        ],
      },
    });
    assert.equal(matrix.entries.length, 7);

    let telemetryCursorCalls = 0;
    let telemetryCollectCalls = 0;
    let deployCount = 0;
    const sweepProfile = researchProfileWithSession(COMPARATIVE_SCENARIO_B_V3_RESEARCH_PROFILE, {
      sweepPoints: [
        {workers: 4, offeredRatePerSec: 5, scheduledDecisions: 16},
        {workers: 8, offeredRatePerSec: 10, scheduledDecisions: 32},
      ],
    });
    const manifest = buildComparativeCampaignManifest({
      campaignId: 'bench-tidb-warm-unit', profile: sweepProfile, targets: ['tidb-tikv'],
    });
    const summary = await runComparativeCampaign({
      manifest,
      header: {executionTarget: 'lab', physicalHosts: [], harness: {gitCommit: '0'.repeat(40)}},
      deps: {
        now: () => 1700000000000, deadlineAt: 1700000000000 + 600000,
        captureTransactionTelemetryCursor: async () => {
          telemetryCursorCalls += 1;
          return {};
        },
        collectTransactionTelemetryWindow: async () => {
          telemetryCollectCalls += 1;
          return {};
        },
        deployRun: async () => {
          deployCount += 1;
          return {
            targetId: 'tidb-tikv',
            endpoint: {
              host: '10.10.0.1', port: 4000, protocol: 'mysql', containerId: 'cid-tidb',
              binding: {verified: true},
            },
            identity: {
              products: [{role: 'tidb', host: '10.10.0.1', containerId: 'cid-tidb', imageId: 'sha256:1'}],
            },
            roles: [{role: 'tidb', host: '10.10.0.1', containerId: 'cid-tidb'}],
            access: {connection: {user: 'root', database: 'lagrange_tidb_oltp'}},
            storage: [], readiness: {state: 'ready'},
            operations: {observeRoles: async () => ({stores: '1'})},
          };
        },
        executeWorkloadRun: async ({run}) => ({
          observations: {
            runStatus: 'completed',
            accounting: {offered: run.scheduledDecisions, completed: run.scheduledDecisions},
            requests: [],
          },
          correctness: {finalState: {status: 'reconciled'}},
          plan: {offeredRatePerSec: run.offeredRatePerSec, workload: run.workload},
          endpoint: {host: '10.10.0.1', port: 4000},
          harness: {adapterIds: ['tidb-sql-pushdown-app-coordinator-adapter']},
          dataset: {verification: {status: 'verified'}},
          placement: {ready: true}, loadGenerator: {host: '10.10.0.99'},
          cleanup: {closed: true}, events: [], failure: null, productFailure: null,
        }),
        inspectProducts: async (d) => d.identity.products,
        teardownRun: async () => ({complete: true, removed: [], unclosed: []}),
        appendRecords: () => {},
        recordOwner: {
          validateCampaignHeader: () => {},
          validateRunRecord: () => {},
          computeRunObservationsDigest: () => `sha256:${'a'.repeat(64)}`,
        },
      },
    });
    assert.equal(summary.exitCode, 0);
    assert.equal(deployCount, 1);
    assert.equal(telemetryCursorCalls, 0);
    assert.equal(telemetryCollectCalls, 0);
  });

  it('enforces CLI dry-run validation and refusals for scenario-b-v3-research', () => {
    const okGcp = runCli([
      '--execution-target', 'gcp', '--hosts', arrayJoin([...SEVEN_HOSTS, '10.10.0.99'], ','),
      '--profile', 'scenario-b-v3-research', '--dataset-profile', 'b1-primary-v3',
      '--slo-p99-ms', '2000', '--targets', 'tidb-tikv-7vm-rf3',
      '--sweep-points', 'w4@5x32,w8@10x64', '--dry-run',
    ]);
    assert.equal(okGcp.status, 0, okGcp.stderr);
    const parsed = JSON.parse(okGcp.stdout);
    assert.equal(parsed.manifest.plan.workload.profileId, 'b1-primary-v3');
    assert.equal(parsed.manifest.plan.slo.p99Ms, 2000);
    assert.equal(parsed.budgetPreflight.topology.totalClusterVmCount, 8);

    const badDataset = runCli([
      '--profile', 'scenario-b-research', '--dataset-profile', 'b0-lab-partitioned-v3',
      '--dry-run', '--from-recorded-facts',
    ]);
    assert.notEqual(badDataset.status, 0);
    assert.match(badDataset.stderr, /--dataset-profile is only supported with --profile scenario-b-v3-research/u);

    const badCommit = runCli([
      '--profile', 'scenario-b-v3-research', '--targets', 'tidb-tikv',
      '--product-commit', 'a'.repeat(40), '--dry-run', '--from-recorded-facts',
    ]);
    assert.notEqual(badCommit.status, 0);
    assert.match(badCommit.stderr, /--product-commit is only valid with a Lagrange target/u);

    const badSingle = runCli([
      '--profile', 'scenario-b-v3-research', '--targets', 'tidb-tikv',
      '--substrate', 'lab-single-host', '--single-host', 'adam-laptop',
      '--dry-run', '--from-recorded-facts',
    ]);
    assert.notEqual(badSingle.status, 0);
    assert.match(badSingle.stderr, /--substrate lab-single-host is only supported with --targets lagrange/u);

    const badSmallTarget = runCli([
      '--profile', 'scenario-b-v3-research', '--targets', 'pg-single-primary',
      '--dry-run', '--from-recorded-facts',
    ]);
    assert.notEqual(badSmallTarget.status, 0);
    assert.match(badSmallTarget.stderr, /at least 3 data hosts/u);

    const badMulti = runCli([
      '--profile', 'scenario-b-v3-research', '--targets', 'lagrange,tidb-tikv',
      '--dry-run', '--from-recorded-facts',
    ]);
    assert.notEqual(badMulti.status, 0);
    assert.match(badMulti.stderr, /measures one registered Scenario B target/u);
  });

  it('scales default partition settle timeout by target partitions up to the 30-minute cap', async () => {
    const runWithPolicies = async (partitionPolicies, explicitTimeoutMs) => {
      let nowMs = 0;
      return awaitSettledScenarioBPartitionLayout(
        [{nodeId: 'node-1', address: '10.0.0.1'}],
        {
          partitionPolicies,
          observeTableTransitions: async () => [],
          runtime: {
            telemetryNow: () => nowMs,
            sleepMs: async (ms) => {
              nowMs += Math.max(1, ms);
            },
            partitionSettlePollMs: 60000,
            ...(explicitTimeoutMs !== undefined ?
              {partitionSettleTimeoutMs: explicitTimeoutMs} : {}),
            fetchTelemetryHttpJson: async () => ({
              status: 200,
              json: {nodeId: 'node-1', partitionsById: {}},
            }),
          },
        },
      );
    };

    const b0Policies = {
      accounts: {targetPartitions: 1}, account_events: {targetPartitions: 4},
      merchants: {targetPartitions: 1}, merchant_events: {targetPartitions: 4},
      devices: {targetPartitions: 1}, device_events: {targetPartitions: 2},
      related_accounts: {targetPartitions: 1}, related_account_events: {targetPartitions: 2},
    };
    const b0Res = await runWithPolicies(b0Policies);
    assert.equal(b0Res.status, SCENARIO_B_LAYOUT_SETTLE_STATUS.UNSETTLED);
    assert.equal(b0Res.elapsedMs, 720000, 'b0 (16 target partitions) scales default settle timeout to 720 s');

    const b1Policies = {
      accounts: {targetPartitions: 1}, account_events: {targetPartitions: 16},
      merchants: {targetPartitions: 1}, merchant_events: {targetPartitions: 16},
      devices: {targetPartitions: 1}, device_events: {targetPartitions: 8},
      related_accounts: {targetPartitions: 1}, related_account_events: {targetPartitions: 8},
    };
    const b1Res = await runWithPolicies(b1Policies);
    assert.equal(b1Res.status, SCENARIO_B_LAYOUT_SETTLE_STATUS.UNSETTLED);
    assert.equal(b1Res.elapsedMs, 1800000, 'b1 (52 target partitions) caps default settle timeout at 1800 s');

    const explicitRes = await runWithPolicies(b1Policies, 120000);
    assert.equal(explicitRes.elapsedMs, 120000, 'explicit runtime.partitionSettleTimeoutMs overrides scaled default');
  });
});
