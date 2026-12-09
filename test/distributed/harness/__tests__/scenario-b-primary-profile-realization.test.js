/**
 * Discriminating witness tests for Quest `scenario-b-primary-profile-realization`
 * Wave 1B (B-R2 Real Partitioning, Streaming ~1 GiB B1 & 3-Node Lab Profiles,
 * Incremental Readback Hash, On-Demand Streaming Oracle, and Optimized v2
 * PL/pgSQL & Batched TiDB Comparators).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import Database from 'better-sqlite3';

import {
  measurePartitionLogicalDataSizeBytes,
} from '../../../../src/partition/partition-service-size-cadence.js';
import {AST_TYPE, SQLParser} from '../../../../src/query/sql-parser.js';
import {OLTP_DATASET_VERIFICATION_STATUS} from '../benchmark-oltp-state-reconciliation.js';
import {
  SCENARIO_B_COMPARATOR_STRATEGY_METADATA,
  SCENARIO_B_SQL_COMPARATOR_STRATEGY,
  SCENARIO_B_TIDB_MODE,
  getScenarioBComparatorStrategyMetadata,
  resolveScenarioBComparatorStrategyForTarget,
  runScenarioBPairedComparison,
} from '../scenario-b-comparators.js';
import {
  SCENARIO_B_CONFIGURATIONS,
  SCENARIO_B_REALIZED_PROFILE_TOPOLOGY_BINDINGS,
  SCENARIO_B_TARGET_ID,
  getScenarioBRealizedProfileBinding,
} from '../scenario-b-configuration-registry.js';
import {
  SCENARIO_B_V2_GRAPH_SHAPE_LADDER,
  SCENARIO_B_V3_REALIZED_PROFILE,
  computeV2PayloadChecksumBps,
  createStreamingScenarioBV3Dataset,
  generateScenarioBV2RiskDataset,
  getScenarioBV2ProfileConfig,
  getScenarioBV3ProfileConfig,
  isScenarioBV3ProfileId,
  resolveV2EffectiveConfig,
  streamScenarioBProfileTables,
} from '../scenario-b-dynamic-investigation-dataset.js';
import {
  buildObservedPartitionPlacement,
  evaluateScenarioBDynamicInvestigationOracle,
  evaluateScenarioBV3RequestOracle,
  executeBatchedLevelDynamicInvestigation,
  verifyScenarioBDynamicInvestigationResult,
} from '../scenario-b-dynamic-investigation-oracle.js';
import {
  SCENARIO_B_DATA_PROFILE,
  buildScenarioBWorkloadPlan,
  generateScenarioBRiskDataset,
} from '../scenario-b-risk-dataset.js';
import {
  extractRowsArray,
  populateScenarioBSqlTablesStreaming,
  verifyObservedDatasetSnapshotStreaming,
} from '../scenario-b-risk-oracle.js';
import {
  SCENARIO_B_DDL_STATEMENTS,
  SCENARIO_B_EVENT_COMPOSITE_INDEX_DDL,
  SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL,
  SCENARIO_B_V2_PLPGSQL_INVOKE_SQL,
  buildScenarioBBatchedLevelQueries,
  buildScenarioBBatchedStageRowsQuery,
  buildScenarioBDdlStatements,
} from '../../scenarios/tidb-scenario-b-decision-journey.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayIndexOf = Function.call.bind(Array.prototype.indexOf);
const arraySome = Function.call.bind(Array.prototype.some);
const arraySort = Function.call.bind(Array.prototype.sort);
const numberToFixed = Function.call.bind(Number.prototype.toFixed);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringToUpperCase = Function.call.bind(String.prototype.toUpperCase);
const stringTrim = Function.call.bind(String.prototype.trim);

const V1_SEED = 20261030;
const V2_SEED = 20261130;
const ONE_GIB_BYTES = 1024 * 1024 * 1024;
const ONE_MIB_BYTES = 1024 * 1024;
const EXPECTED_V1_SMOKE_DATASET_SHA256 =
  'bf9048185d14810a9a3451ae72cd13aa5ef08ebb735523492498126f13460869';

function createSqliteExecutor(db) {
  return async (sql, params = []) => {
    const trimmed = stringToUpperCase(stringTrim(sql));
    if (stringStartsWith(trimmed, 'SELECT')) {
      return {rows: db.prepare(sql).all(...params)};
    }
    if (params.length > 0) {
      db.prepare(sql).run(...params);
      return {rows: []};
    }
    db.exec(sql);
    return {rows: []};
  };
}

const EVENT_TABLE_NAMES = new Set([
  'account_events', 'merchant_events', 'device_events', 'related_account_events',
]);
const MIN_SAFE_SINGLE_PARTITION_THRESHOLD_BYTES = 1024 * 1024;

function assertPartitionPoliciesValid(profileCfg, expectedTotalPartitions) {
  assert.ok(profileCfg.partitionPolicies, `Missing partitionPolicies on ${profileCfg.profileId}`);
  const tableNames = Object.keys(profileCfg.partitionPolicies);
  assert.equal(tableNames.length, 8);
  let partitionSum = 0;
  for (const tableName of tableNames) {
    const p = profileCfg.partitionPolicies[tableName];
    if (EVENT_TABLE_NAMES.has(tableName)) {
      assert.ok(p.targetPartitions >= 2, `${tableName} must satisfy MIN_SETTLED_PARTITION_COUNT=2`);
    } else {
      assert.ok(p.targetPartitions >= 1, `${tableName} must have at least 1 partition`);
    }
    assert.ok(
      p.settledLogicalBytesPerPartition < p.splitStorageThresholdBytes,
      `${tableName} settled size must stay below split threshold`,
    );
    if (p.targetPartitions >= 2) {
      assert.ok(
        p.settledLogicalBytesPerPartition > p.mergeHysteresisBytes,
        `${tableName} settled size must exceed merge hysteresis`,
      );
      assert.ok(
        p.settledLogicalBytesPerPartition * 2 > p.splitStorageThresholdBytes,
        `${tableName} half-partition count must exceed split threshold`,
      );
    } else {
      assert.ok(
        p.splitStorageThresholdBytes >= MIN_SAFE_SINGLE_PARTITION_THRESHOLD_BYTES,
        `${tableName} single-partition threshold must sit above SQLite physical floor`,
      );
    }
    partitionSum += p.targetPartitions;
  }
  assert.equal(partitionSum, expectedTotalPartitions);
}

function assertRealV3EventPayloadNoPadding(row) {
  const payload = row.eventPayload;
  assert.equal(typeof payload, 'string');
  assert.ok(stringStartsWith(payload, 'v2|ts='), 'Payload must start with canonical v2 header');
  assert.ok(stringIncludes(payload, '|geo='), 'Payload must carry real geo telemetry');
  assert.ok(stringIncludes(payload, '|asn='), 'Payload must carry real asn telemetry');
  assert.ok(stringIncludes(payload, '|fp='), 'Payload must carry deterministic fingerprint');
  assert.equal(/\s{4,}|0{16,}/u.test(payload), false, 'Payload must contain zero dummy padding');
  assert.equal(row.payloadChecksum, computeV2PayloadChecksumBps(payload));
  assert.ok(row.payloadChecksum >= 0 && row.payloadChecksum < 10007);
}

describe('Quest B-R2: Scenario B Primary Profile Realization (v3 Streaming, Partitioning, Oracle, Comparators)', () => {
  it('profile-math-and-bounded-memory-streaming: realizes ~1 GiB 48-partition b1-primary-v3 and ~45 MiB 16-partition b0-lab-partitioned-v3 with bounded streaming memory and zero padding', () => {
    const b1Cfg = getScenarioBV3ProfileConfig(SCENARIO_B_V3_REALIZED_PROFILE.B1_PRIMARY_V3);
    const labCfg = getScenarioBV3ProfileConfig(
      SCENARIO_B_V3_REALIZED_PROFILE.B0_LAB_PARTITIONED_V3,
    );
    assert.ok(b1Cfg && labCfg);
    assert.equal(isScenarioBV3ProfileId('b1-primary-v3'), true);
    assert.equal(isScenarioBV3ProfileId('b0-lab-partitioned-v3'), true);
    assert.equal(isScenarioBV3ProfileId('b1-primary'), false);

    assert.equal(b1Cfg.targetClusterNodeCount, 7);
    assert.equal(b1Cfg.replicationFactor, 3);
    assert.equal(b1Cfg.applicationPartitions, 48);
    assert.equal(b1Cfg.isPrimaryB1Profile, true);
    assertPartitionPoliciesValid(b1Cfg, 48);

    assert.equal(labCfg.targetClusterNodeCount, 3);
    assert.equal(labCfg.replicationFactor, 3);
    assert.equal(labCfg.applicationPartitions, 16);
    assert.equal(labCfg.isPrimaryB1Profile, false);
    assert.equal(labCfg.profileRole, 'lab-diagnostic-partitioned');
    assertPartitionPoliciesValid(labCfg, 16);

    assert.equal(SCENARIO_B_CONFIGURATIONS.length, 14);
    const b1Bind = getScenarioBRealizedProfileBinding('b1-primary-v3');
    const labBind = getScenarioBRealizedProfileBinding('b0-lab-partitioned-v3');
    assert.equal(b1Bind.defaultLagrangeTargetId, SCENARIO_B_TARGET_ID.LAGRANGE_7NODE_RF3);
    assert.equal(b1Bind.isPrimaryB1Profile, true);
    assert.equal(labBind.defaultLagrangeTargetId, SCENARIO_B_TARGET_ID.LAGRANGE_3NODE);
    assert.equal(labBind.isPrimaryB1Profile, false);
    assert.equal(Object.keys(SCENARIO_B_REALIZED_PROFILE_TOPOLOGY_BINDINGS).length, 2);

    const b1StreamDs = createStreamingScenarioBV3Dataset(b1Cfg);
    assert.equal(b1StreamDs.materialized, false);
    assert.ok(b1StreamDs.tableStats.totalEventLogicalBytes >= ONE_GIB_BYTES);
    assert.ok(b1StreamDs.tableStats.totalLogicalBytes <= Math.round(1.05 * ONE_GIB_BYTES));
    assert.equal(b1StreamDs.expectedTableRowCounts.accounts, 16384);
    assert.equal(b1StreamDs.expectedTableRowCounts.account_events, 16384 * 24);

    const labStreamDs = createStreamingScenarioBV3Dataset({
      profileId: 'b0-lab-partitioned-v3',
      seed: V2_SEED,
    });
    assert.ok(labStreamDs.tableStats.totalLogicalBytes >= 32 * ONE_MIB_BYTES);
    assert.ok(labStreamDs.tableStats.totalLogicalBytes <= 64 * ONE_MIB_BYTES);

    const heapBefore = process.memoryUsage().heapUsed;
    let peakHeapDelta = 0;
    let sampledEventChecks = 0;
    let streamedRows = 0;
    let streamedBytes = 0;
    for (const chunk of streamScenarioBProfileTables({
      chunkRowBound: 256,
      profileConfig: labCfg,
      seed: V2_SEED,
    })) {
      assert.ok(chunk.rowCount > 0 && chunk.rowCount <= 256);
      streamedRows += chunk.rowCount;
      streamedBytes += chunk.logicalBytes;
      if (chunk.isEventTable && sampledEventChecks < 64) {
        assertRealV3EventPayloadNoPadding(chunk.rows[0]);
        sampledEventChecks += 1;
      }
      const delta = process.memoryUsage().heapUsed - heapBefore;
      if (delta > peakHeapDelta) peakHeapDelta = delta;
    }
    assert.equal(streamedRows, labStreamDs.tableStats.totalRows);
    assert.equal(streamedBytes, labStreamDs.tableStats.totalLogicalBytes);
    assert.equal(sampledEventChecks, 64);
    assert.ok(
      peakHeapDelta < 120 * ONE_MIB_BYTES,
      'Expected bounded streaming heap delta, got ' +
        `${numberToFixed(peakHeapDelta / ONE_MIB_BYTES, 1)} MiB`,
    );
  });

  it('streaming-load-and-incremental-readback-hash: matches generator digest bit-for-bit across keyset pages and rejects tampered payload, altered column, and missing row', async () => {
    const scaledLab = createStreamingScenarioBV3Dataset({
      entityCount: 64,
      profileId: 'b0-lab-partitioned-v3',
      seed: V2_SEED,
    });
    const expectedVerification = scaledLab.computeStreamingVerification({chunkRowBound: 64});
    assert.equal(expectedVerification.totalRows, scaledLab.tableStats.totalRows);
    assert.equal(expectedVerification.totalLogicalBytes, scaledLab.tableStats.totalLogicalBytes);
    assert.equal(expectedVerification.datasetDigest.length, 64);

    const db = new Database(':memory:');
    const executeSql = createSqliteExecutor(db);
    try {
      const loadSummary = await populateScenarioBSqlTablesStreaming(
        executeSql,
        scaledLab.streamTables({chunkRowBound: 64}),
        {
          dialect: 'sqlite',
          engine: 'sqlite',
          installDdl: true,
          installV2ServerProcedure: false,
          profileId: scaledLab.profileId,
          seed: V2_SEED,
        },
      );
      assert.equal(loadSummary.totalLoadedRows, expectedVerification.totalRows);
      assert.equal(loadSummary.datasetDigest, expectedVerification.datasetDigest);
      assert.deepEqual(loadSummary.tableDigests, expectedVerification.tableDigests);

      const capturedReadbackSql = [];
      const observedEventIds = [];
      const spyingExecuteSql = async (sql, params) => {
        capturedReadbackSql.push({params, sql});
        const res = await executeSql(sql, params);
        if (stringIncludes(sql, 'FROM account_events')) {
          for (let i = 0; i < res.rows.length; i += 1) {
            observedEventIds.push(res.rows[i].event_id);
          }
        }
        return res;
      };
      const verified = await verifyObservedDatasetSnapshotStreaming(
        spyingExecuteSql,
        expectedVerification,
        {dialect: 'sqlite', pageSize: 128},
      );
      assert.equal(verified.status, OLTP_DATASET_VERIFICATION_STATUS.VERIFIED);
      assert.equal(verified.method, 'scenario-b-streaming-keyset-incremental-sha256');
      assert.equal(verified.checksumSource, 'observed-storage-readback');
      assert.equal(verified.observedDatasetDigest, expectedVerification.datasetDigest);
      assert.deepEqual(verified.observedTableDigests, expectedVerification.tableDigests);
      assert.deepEqual(verified.observedTableRowCounts, expectedVerification.tableRowCounts);
      assert.equal(verified.corruptedRowCount, 0);
      assert.ok(verified.pagesReadByTable.account_events >= 10);

      // Verify composite PK keyset pagination and exact ASCII/'C' ordering
      const compositeEventQueries = arrayFilter(
        capturedReadbackSql,
        (q) => stringIncludes(q.sql, 'FROM account_events WHERE '),
      );
      assert.ok(compositeEventQueries.length >= 9);
      assert.ok(
        stringIncludes(
          compositeEventQueries[0].sql,
          '(account_id > ?) OR (account_id = ? AND event_id > ?) ' +
            'ORDER BY account_id ASC, event_id ASC',
        ),
      );
      const posAe11 = arrayIndexOf(observedEventIds, 'ae-1-1');
      const posAe110 = arrayIndexOf(observedEventIds, 'ae-1-10');
      const posAe12 = arrayIndexOf(observedEventIds, 'ae-1-2');
      const posAe101 = arrayIndexOf(observedEventIds, 'ae-10-1');
      const posAe21 = arrayIndexOf(observedEventIds, 'ae-2-1');
      assert.ok(posAe11 >= 0 && posAe11 < posAe110 && posAe110 < posAe12);
      assert.ok(posAe12 < posAe101 && posAe101 < posAe21);

      // Verify PG COLLATE "C" and Lagrange composite keyset SQL syntax
      const pgCapturedSql = [];
      await verifyObservedDatasetSnapshotStreaming(
        async (sql, params) => {
          pgCapturedSql.push({params, sql});
          if (stringIncludes(sql, 'FROM account_events') && params.length === 0) {
            return {
              rows: [{
                account_id: 'acc-1', amount_cents: 1000, byte_size: 128, cross_entity_alert: 0,
                event_id: 'ae-1-1', event_payload: 'v2|ts=1|links=none|x', flagged: 0,
                payload_checksum: computeV2PayloadChecksumBps('v2|ts=1|links=none|x'),
                risk_points: 10,
              }],
            };
          }
          return {rows: []};
        },
        expectedVerification,
        {dialect: 'pg', pageSize: 1},
      );
      assert.ok(
        arraySome(
          pgCapturedSql,
          (q) => stringIncludes(
            q.sql,
            'WHERE (account_id COLLATE "C", event_id COLLATE "C") > ' +
              '($1 COLLATE "C", $2 COLLATE "C") ' +
              'ORDER BY account_id COLLATE "C" ASC, event_id COLLATE "C" ASC',
          ),
        ),
      );

      const lagrangeCapturedSql = [];
      await verifyObservedDatasetSnapshotStreaming(
        async (sql, params) => {
          lagrangeCapturedSql.push({params, sql});
          if (stringIncludes(sql, 'FROM account_events') && params.length === 0) {
            return {
              rows: [{
                account_id: 'acc-1', amount_cents: 1000, byte_size: 128, cross_entity_alert: 0,
                event_id: 'ae-1-1', event_payload: 'v2|ts=1|links=none|x', flagged: 0,
                payload_checksum: computeV2PayloadChecksumBps('v2|ts=1|links=none|x'),
                risk_points: 10,
              }],
            };
          }
          return {rows: []};
        },
        expectedVerification,
        {dialect: 'lagrange', pageSize: 1},
      );
      const lagrangeCompositeSql = arrayFilter(
        lagrangeCapturedSql,
        (q) => stringIncludes(q.sql, 'FROM account_events WHERE '),
      );
      assert.equal(lagrangeCompositeSql.length, 1);
      const parsedComposite = new SQLParser(
        lagrangeCompositeSql[0].sql, {dialect: 'postgresql'},
      ).parse();
      assert.equal(parsedComposite.type, AST_TYPE.SELECT);

      db.prepare(
        'UPDATE account_events SET event_payload = event_payload || \'Z\' WHERE event_id = ?',
      ).run('ae-1-1');
      const corruptedVer = await verifyObservedDatasetSnapshotStreaming(
        executeSql,
        expectedVerification,
        {dialect: 'mysql', pageSize: 128},
      );
      assert.equal(corruptedVer.status, OLTP_DATASET_VERIFICATION_STATUS.MISMATCH);
      assert.equal(corruptedVer.corruptedRowCount, 1);
      assert.notEqual(corruptedVer.observedDatasetDigest, expectedVerification.datasetDigest);
      assert.ok(arrayIncludes(corruptedVer.mismatchReasons, 'payloadChecksum:corrupted_rows=1'));
      assert.ok(arrayIncludes(corruptedVer.mismatchReasons, 'account_events:sha256_mismatch'));

      const originalRow = db.prepare(
        'SELECT event_payload FROM account_events WHERE event_id = ?',
      ).get('ae-1-1');
      db.prepare(
        'UPDATE account_events SET event_payload = ?, amount_cents = amount_cents + 1 ' +
        'WHERE event_id = ?',
      ).run(stringSlice(originalRow.event_payload, 0, -1), 'ae-1-1');
      const alteredFieldVer = await verifyObservedDatasetSnapshotStreaming(
        executeSql,
        expectedVerification,
        {dialect: 'mysql', pageSize: 128},
      );
      assert.equal(alteredFieldVer.status, OLTP_DATASET_VERIFICATION_STATUS.MISMATCH);
      assert.equal(alteredFieldVer.corruptedRowCount, 0);
      assert.deepEqual(alteredFieldVer.observedTableRowCounts, expectedVerification.tableRowCounts);
      assert.ok(arrayIncludes(alteredFieldVer.mismatchReasons, 'account_events:sha256_mismatch'));

      db.prepare('DELETE FROM device_events WHERE event_id = ?').run('de-1-1');
      const missingRowVer = await verifyObservedDatasetSnapshotStreaming(
        executeSql,
        expectedVerification,
        {dialect: 'mysql', pageSize: 128},
      );
      assert.equal(missingRowVer.status, OLTP_DATASET_VERIFICATION_STATUS.MISMATCH);
      assert.equal(
        missingRowVer.observedTableRowCounts.device_events,
        expectedVerification.tableRowCounts.device_events - 1,
      );
      assert.ok(
        arraySome(missingRowVer.mismatchReasons, (r) => stringStartsWith(r, 'device_events:rowCount')),
      );
    } finally {
      db.close();
    }
  });

  it('on-demand-oracle-and-batched-level-equivalence: matches in-memory oracle bit-for-bit across all 8 graph shapes and separates estimated vs live observed placement', async () => {
    const materializedLab = generateScenarioBV2RiskDataset({
      entityCount: 64,
      profileId: 'b0-lab-partitioned-v3',
      seed: V2_SEED,
    });
    const streamingLab = createStreamingScenarioBV3Dataset({
      entityCount: 64,
      profileId: 'b0-lab-partitioned-v3',
      seed: V2_SEED,
    });
    const plan = buildScenarioBWorkloadPlan({dataset: streamingLab, requestCount: 16});
    const observedShapes = new Set();

    const db = new Database(':memory:');
    const executeSql = createSqliteExecutor(db);
    try {
      await populateScenarioBSqlTablesStreaming(
        executeSql,
        streamingLab.streamTables({chunkRowBound: 128}),
        {
          dialect: 'sqlite',
          engine: 'sqlite',
          installDdl: true,
          installV2ServerProcedure: false,
          seed: V2_SEED,
        },
      );

      for (const req of plan.productRequests) {
        const inMem = evaluateScenarioBDynamicInvestigationOracle(materializedLab, req);
        const onDemand = evaluateScenarioBV3RequestOracle(streamingLab, req);
        assert.equal(JSON.stringify(onDemand), JSON.stringify(inMem));
        assert.equal(verifyScenarioBDynamicInvestigationResult(inMem, onDemand), true);
        observedShapes.add(onDemand.actualGraphShape);

        assert.equal(
          onDemand.investigationTrace.estimatedPartitionPlacement.source,
          'deterministic-oracle-estimate',
        );
        assert.equal(onDemand.investigationTrace.observedPartitionPlacement, null);
        assert.equal(
          onDemand.investigationTrace.placementAuthority,
          'oracle-deterministic-estimate-only',
        );

        const batched = await executeBatchedLevelDynamicInvestigation({
          dialect: 'mysql',
          executeSql,
          extractRowsArray,
          profileConfig: streamingLab.profileConfig,
          request: req,
        });
        assert.equal(batched.strategyId, 'tidb-batched-level-pushdown-v2');
        assert.equal(JSON.stringify(batched.decision), JSON.stringify(onDemand));
        assert.ok(batched.levelRoundTrips <= onDemand.maxObservedDepth);
        if (onDemand.actualGraphShape === 'nested-wide-correlation') {
          assert.ok(
            batched.sqlQueryCount < onDemand.visitedStageCount,
            `Expected batched queries (${batched.sqlQueryCount}) < visited stages (${onDemand.visitedStageCount})`,
          );
        }
      }
      for (const shape of SCENARIO_B_V2_GRAPH_SHAPE_LADDER) {
        assert.equal(observedShapes.has(shape), true, `Missing graph shape ${shape}`);
      }

      // Regression: budget-pruned entity (`maxTotalChildCalls: 3` on `acc-8`) must NEVER be queried
      const prunedBudgetProfile = {
        ...streamingLab.profileConfig,
        maxTotalChildCalls: 3,
      };
      const prunedReq = {
        accountId: 'acc-8',
        amountCents: 2100,
        profileId: 'b0-lab-partitioned-v3',
        requestId: 'req-budget-pruned-acc-8',
        workloadVersion: 'scenario-b-dynamic-investigation-v2',
      };
      const expectedPrunedOracle = evaluateScenarioBV3RequestOracle(
        prunedBudgetProfile, prunedReq, {seed: V2_SEED},
      );
      assert.equal(expectedPrunedOracle.visitedStageCount, 4);
      assert.ok(expectedPrunedOracle.budgetPrunedCount >= 1);
      // Delete unvisited budget-pruned merchant (`mer-9` and depth-3 linked merchants)
      db.prepare('DELETE FROM merchant_events WHERE merchant_id IN (?, ?, ?)').run(
        'mer-9', 'mer-17', 'mer-25',
      );
      const batchedPruned = await executeBatchedLevelDynamicInvestigation({
        dialect: 'mysql',
        executeSql,
        extractRowsArray,
        profileConfig: prunedBudgetProfile,
        request: prunedReq,
      });
      assert.equal(JSON.stringify(batchedPruned.decision), JSON.stringify(expectedPrunedOracle));
      assert.equal(
        batchedPruned.decision.budgetPrunedCount,
        expectedPrunedOracle.budgetPrunedCount,
      );
    } finally {
      db.close();
    }

    const b1Stream = createStreamingScenarioBV3Dataset({
      profileId: 'b1-primary-v3',
      seed: V2_SEED,
    });
    // Full-keyspace strided candidate distribution across all 16 account_events partitions
    const widePlan = buildScenarioBWorkloadPlan({dataset: b1Stream, requestCount: 1024});
    assert.equal(widePlan.productRequests.length, 1024);
    const allLexAccountIds = [];
    for (let idNum = 1; idNum <= 16384; idNum += 1) allLexAccountIds.push(`acc-${idNum}`);
    arraySort(allLexAccountIds);
    const lexRankByAccountId = new Map();
    for (let rank = 0; rank < allLexAccountIds.length; rank += 1) {
      lexRankByAccountId.set(allLexAccountIds[rank], rank);
    }
    const partitionHits = new Array(16).fill(0);
    const uniquePlanAccounts = new Set();
    for (let i = 0; i < widePlan.productRequests.length; i += 1) {
      const aid = widePlan.productRequests[i].accountId;
      uniquePlanAccounts.add(aid);
      const partIdx = Math.floor(lexRankByAccountId.get(aid) / 1024);
      partitionHits[partIdx] += 1;
    }
    assert.equal(uniquePlanAccounts.size, 1024);
    const minPartHits = Math.min(...partitionHits);
    const maxPartHits = Math.max(...partitionHits);
    assert.ok(minPartHits >= 40, `Expected balanced roots across all 16 partitions, got min=${minPartHits}`);
    assert.ok(
      maxPartHits / minPartHits <= 2.0,
      `Expected max/min partition skew <= 2.0, got ${maxPartHits}/${minPartHits}`,
    );
    const highEntityReq = {
      accountId: 'acc-16384',
      amountCents: 2400,
      profileId: 'b1-primary-v3',
      requestId: 'req-b1-high-entity',
      workloadVersion: 'scenario-b-dynamic-investigation-v2',
    };
    const livePlacement = buildObservedPartitionPlacement({
      distinctNodesEngaged: ['node-1', 'node-2', 'node-3', 'node-4', 'node-5'],
      distinctPartitionsTouched: [
        'p-acc-16', 'p-mer-1', 'p-mer-4', 'p-mer-7',
        'p-dev-1', 'p-dev-4', 'p-rel-1', 'p-rel-7',
      ],
    });
    const b1HighOracle = evaluateScenarioBV3RequestOracle(b1Stream, highEntityReq, {
      observedPartitionPlacement: livePlacement,
    });
    assert.equal(b1HighOracle.actualGraphShape, 'nested-wide-correlation');
    assert.equal(b1HighOracle.visitedStageCount, 13);
    assert.equal(b1HighOracle.investigationTrace.placementAuthority, 'observed-live-cluster');
    assert.equal(
      b1HighOracle.investigationTrace.observedPartitionPlacement.source,
      'live-cluster-observation',
    );
    assert.equal(
      b1HighOracle.investigationTrace.observedPartitionPlacement.distinctNodesEngaged.length,
      5,
    );
  });

  it('ddl-builder-and-comparator-strategies: emits Lagrange parser-verified split thresholds, TiDB multi-region + composite indexes, PG v2 PL/pgSQL single-RTT function, and strategy metadata', () => {
    const b1Cfg = getScenarioBV3ProfileConfig('b1-primary-v3');

    const lagrangeDdl = buildScenarioBDdlStatements({
      engine: 'lagrange',
      partitionPolicies: b1Cfg.partitionPolicies,
    });
    assert.equal(lagrangeDdl.length, 16);
    const createStmts = arrayFilter(lagrangeDdl, (s) => stringStartsWith(s, 'CREATE TABLE'));
    assert.equal(createStmts.length, 8);
    for (const ddl of lagrangeDdl) {
      const parser = new SQLParser(ddl);
      const ast = parser.parse();
      if (stringStartsWith(ddl, 'CREATE TABLE')) {
        assert.equal(ast.type, AST_TYPE.CREATE_TABLE);
        const expectedPolicy = b1Cfg.partitionPolicies[ast.tableName];
        assert.equal(
          ast.options?.tablePolicy?.splitStorageThreshold,
          expectedPolicy.splitStorageThresholdBytes,
          `SQLParser splitStorageThreshold mismatch for ${ast.tableName}`,
        );
        assert.equal(
          ast.options?.tablePolicy?.splitTrafficThreshold,
          expectedPolicy.splitTrafficThresholdQpm,
          `SQLParser splitTrafficThreshold mismatch for ${ast.tableName}`,
        );
      } else {
        assert.equal(ast.type, AST_TYPE.DROP_TABLE);
      }
    }

    const tidbDdl = buildScenarioBDdlStatements({
      engine: 'tidb',
      partitionPolicies: b1Cfg.partitionPolicies,
    });
    const tidbCreates = arrayFilter(tidbDdl, (s) => stringStartsWith(s, 'CREATE TABLE'));
    assert.equal(tidbCreates.length, 8);
    for (const stmt of tidbCreates) {
      assert.ok(stringIncludes(stmt, 'NONCLUSTERED'), `Expected NONCLUSTERED PK in ${stmt}`);
      assert.ok(stringIncludes(stmt, 'COLLATE = utf8mb4_bin'), `Expected binary collation in ${stmt}`);
      assert.ok(stringIncludes(stmt, 'SHARD_ROW_ID_BITS = '), `Expected SHARD_ROW_ID_BITS in ${stmt}`);
      assert.ok(stringIncludes(stmt, 'PRE_SPLIT_REGIONS = '), `Expected PRE_SPLIT_REGIONS in ${stmt}`);
    }
    const tidbIndexes = arrayFilter(tidbDdl, (s) => stringStartsWith(s, 'CREATE INDEX'));
    assert.equal(tidbIndexes.length, 4);
    assert.equal(tidbIndexes.length, SCENARIO_B_EVENT_COMPOSITE_INDEX_DDL.tidb.length);

    const batchedQuery = buildScenarioBBatchedStageRowsQuery({
      dialect: 'mysql',
      entityIds: ['mer-9', 'mer-2', 'mer-9'],
      stageName: 'merchant',
    });
    assert.deepEqual(batchedQuery.params, ['mer-2', 'mer-9']);
    assert.ok(stringIncludes(batchedQuery.sql, 'WHERE merchant_id IN (?, ?)'));
    assert.ok(stringIncludes(batchedQuery.sql, 'ORDER BY merchant_id ASC, event_id ASC'));

    const levelQueries = buildScenarioBBatchedLevelQueries({
      dialect: 'mysql',
      frontierNodes: [
        {entityId: 'dev-4', stageName: 'device'},
        {entityId: 'mer-7', stageName: 'merchant'},
        {entityId: 'mer-2', stageName: 'merchant'},
      ],
    });
    assert.equal(levelQueries.length, 2);
    assert.equal(levelQueries[0].stageName, 'merchant');
    assert.deepEqual(levelQueries[0].params, ['mer-2', 'mer-7']);
    assert.equal(levelQueries[1].stageName, 'device');

    const pgDdl = buildScenarioBDdlStatements({
      engine: 'postgresql',
      partitionPolicies: b1Cfg.partitionPolicies,
    });
    const pgCreates = arrayFilter(pgDdl, (s) => stringStartsWith(s, 'CREATE TABLE'));
    for (const stmt of pgCreates) {
      assert.ok(stringIncludes(stmt, 'COLLATE "C"'), `Expected COLLATE "C" in PG DDL: ${stmt}`);
    }
    const pgIndexes = arrayFilter(pgDdl, (s) => stringStartsWith(s, 'CREATE INDEX IF NOT EXISTS'));
    assert.equal(pgIndexes.length, 4);
    assert.equal(pgDdl[pgDdl.length - 1], SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL);
    assert.ok(
      stringIncludes(
        SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL,
        'CREATE OR REPLACE FUNCTION scenario_b_v2_evaluate_risk_decision(',
      ),
    );
    assert.ok(
      stringIncludes(
        SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL,
        'get_byte(v_bytes, v_i)',
      ),
    );
    assert.equal(
      stringIncludes(SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL, 'ascii(substr('),
      false,
    );
    assert.equal(
      stringIncludes(SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL, 'UNION ALL'),
      false,
    );
    assert.ok(
      stringIncludes(SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL, 'ORDER BY ord'),
    );
    assert.ok(
      stringIncludes(SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL, 'eid COLLATE "C" ASC'),
    );
    assert.ok(
      stringIncludes(
        SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL,
        'SCENARIO_B_ROW_CHECKSUM_MISMATCH',
      ),
    );
    assert.ok(
      stringIncludes(
        SCENARIO_B_V2_PLPGSQL_DECISION_FUNCTION_SQL,
        'Scenario B v2 decision payload exceeds 1 KiB limit',
      ),
    );
    assert.ok(stringIncludes(SCENARIO_B_V2_PLPGSQL_INVOKE_SQL, 'scenario_b_v2_evaluate_risk_decision'));

    const pgStrategy = getScenarioBComparatorStrategyMetadata(
      SCENARIO_B_SQL_COMPARATOR_STRATEGY.PG_PLPGSQL_V2_SINGLE_RTT,
    );
    const tidbStrategy = getScenarioBComparatorStrategyMetadata(
      SCENARIO_B_SQL_COMPARATOR_STRATEGY.TIDB_BATCHED_LEVEL_PUSHDOWN_V2,
    );
    assert.equal(pgStrategy.externalRoundTripsModel, 'single-sql-rtt');
    assert.equal(tidbStrategy.externalRoundTripsModel, 'one-batched-wave-per-graph-depth-level');
    assert.equal(
      resolveScenarioBComparatorStrategyForTarget(SCENARIO_B_TARGET_ID.TIDB_TIKV).strategyId,
      SCENARIO_B_SQL_COMPARATOR_STRATEGY.TIDB_BATCHED_LEVEL_PUSHDOWN_V2,
    );
    assert.equal(
      resolveScenarioBComparatorStrategyForTarget(
        SCENARIO_B_TARGET_ID.PG_PLPGSQL_SINGLE_PRIMARY,
      ).strategyId,
      SCENARIO_B_SQL_COMPARATOR_STRATEGY.PG_PLPGSQL_V2_SINGLE_RTT,
    );
    assert.equal(Object.keys(SCENARIO_B_COMPARATOR_STRATEGY_METADATA).length, 3);

    const b1StreamDs = createStreamingScenarioBV3Dataset({
      profileId: 'b1-primary-v3',
      seed: V2_SEED,
    });
    const pairedV3 = runScenarioBPairedComparison({
      dataset: b1StreamDs,
      tidbMode: SCENARIO_B_TIDB_MODE.BATCHED_LEVEL_PUSHDOWN_V2,
    });
    assert.equal(pairedV3.profileId, 'b1-primary-v3');
    assert.equal(pairedV3.lagrange.totalDecisions, pairedV3.tidbTikv.totalDecisions);
    assert.equal(pairedV3.tidbTikv.comparatorMode, 'tidb-batched-level-pushdown-v2');
  });

  it('historical-v1-and-v2-preservation: keeps frozen v1/v2 profiles, digests, and historical DDL untouched', () => {
    const v1Smoke = generateScenarioBRiskDataset({
      profileId: SCENARIO_B_DATA_PROFILE.SMOKE,
      seed: V1_SEED,
    });
    assert.equal(v1Smoke.datasetSha256, EXPECTED_V1_SMOKE_DATASET_SHA256);

    const b0Cfg = getScenarioBV2ProfileConfig('b0-smoke');
    const b1V2Cfg = getScenarioBV2ProfileConfig('b1-primary');
    assert.equal(b0Cfg.entityCount, 16);
    assert.equal(b0Cfg.applicationPartitions, 32);
    assert.equal(b1V2Cfg.entityCount, 16);
    assert.equal(b1V2Cfg.applicationPartitions, 48);
    assert.equal(b1V2Cfg.profileFormat, undefined);

    assert.equal(SCENARIO_B_DDL_STATEMENTS.length, 16);
    for (const stmt of SCENARIO_B_DDL_STATEMENTS) {
      assert.equal(stringIncludes(stmt, 'split_storage_threshold'), false);
    }

    // Fail-closed negative controls: unknown/typo profileId must throw (zero silent fallback)
    assert.throws(
      () => resolveV2EffectiveConfig('b1-primry-typo'),
      /Unsupported Scenario B v2\/v3 profileId/u,
    );
    assert.throws(
      () => generateScenarioBV2RiskDataset({profileId: 'nonexistent-profile-v3'}),
      /Unsupported Scenario B v2\/v3 profileId/u,
    );
    assert.throws(
      () => createStreamingScenarioBV3Dataset({profileId: 'b1-primary-v99'}),
      /Unsupported Scenario B v2\/v3 profileId/u,
    );
    const b0Stream = createStreamingScenarioBV3Dataset({profileId: 'b0-smoke', seed: V2_SEED});
    assert.equal(b0Stream.profileFormat, 'v2');
  });

  it('dbstat-calibration: every b0-lab-partitioned-v3 and b1-primary-v3 table satisfies real SQLite dbstat(main, 1) split and settle thresholds', async (t) => {
    const tableNames = [
      'accounts', 'account_events', 'merchants', 'merchant_events',
      'devices', 'device_events', 'related_accounts', 'related_account_events',
    ];
    const measureTable = (db, tableName) => measurePartitionLogicalDataSizeBytes(
      {db, partitionId: `${tableName}-p1`, tableName, isLeader: true, isSystemTable: false},
      {force: true},
    );
    const loadProfileDb = async (profileId) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `scenario-b-dbstat-${profileId}-`));
      t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
      const db = new Database(path.join(dir, `${profileId}.db`));
      t.after(() => {
        if (db.open) db.close();
      });
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = OFF');
      const dataset = createStreamingScenarioBV3Dataset({profileId, seed: V2_SEED});
      await populateScenarioBSqlTablesStreaming(
        createSqliteExecutor(db),
        dataset.streamTables({chunkRowBound: 2048}),
        {
          dialect: 'sqlite', engine: 'sqlite', installDdl: true,
          installV2ServerProcedure: false, profileId, seed: V2_SEED,
        },
      );
      return db;
    };
    const assertProfileDbstat = (db, profileId) => {
      const cfg = getScenarioBV3ProfileConfig(profileId);
      for (const tableName of tableNames) {
        const policy = cfg.partitionPolicies[tableName];
        const measured = measureTable(db, tableName);
        const {targetPartitions, splitStorageThresholdBytes, mergeHysteresisBytes} = policy;
        assert.ok(measured > 0, `${profileId}.${tableName} dbstat > 0`);
        if (targetPartitions <= 1) {
          assert.ok(measured < splitStorageThresholdBytes,
            `${profileId}.${tableName}: single-partition dbstat (${measured}) < split (${splitStorageThresholdBytes})`);
          continue;
        }
        const prevLevelAvg = measured / (targetPartitions / 2);
        const settledAvg = measured / targetPartitions;
        assert.ok(prevLevelAvg > splitStorageThresholdBytes,
          `${profileId}.${tableName}: pre-final-split avg (${Math.round(prevLevelAvg)}) > split (${splitStorageThresholdBytes})`);
        assert.ok(settledAvg < splitStorageThresholdBytes,
          `${profileId}.${tableName}: settled avg (${Math.round(settledAvg)}) < split (${splitStorageThresholdBytes})`);
        assert.ok(settledAvg > mergeHysteresisBytes,
          `${profileId}.${tableName}: settled avg (${Math.round(settledAvg)}) > merge (${mergeHysteresisBytes})`);
      }
    };

    const labDb = await loadProfileDb(SCENARIO_B_V3_REALIZED_PROFILE.B0_LAB_PARTITIONED_V3);
    assertProfileDbstat(labDb, SCENARIO_B_V3_REALIZED_PROFILE.B0_LAB_PARTITIONED_V3);

    const b1Db = await loadProfileDb(SCENARIO_B_V3_REALIZED_PROFILE.B1_PRIMARY_V3);
    assertProfileDbstat(b1Db, SCENARIO_B_V3_REALIZED_PROFILE.B1_PRIMARY_V3);

    // Tightest B-tree page density (VACUUM) must still keep all 4 dimension tables splittable.
    b1Db.exec('VACUUM');
    const b1Cfg = getScenarioBV3ProfileConfig(SCENARIO_B_V3_REALIZED_PROFILE.B1_PRIMARY_V3);
    for (const dimTable of ['accounts', 'merchants', 'devices', 'related_accounts']) {
      const policy = b1Cfg.partitionPolicies[dimTable];
      const vacuumed = measureTable(b1Db, dimTable);
      assert.ok(vacuumed > policy.splitStorageThresholdBytes,
        `b1-primary-v3.${dimTable}: post-VACUUM dbstat (${vacuumed}) > split (${policy.splitStorageThresholdBytes})`);
    }
  });
});
