/**
 * Cluster and WASI component fixture for Q1
 * (`scenario-b-native-nested-call-custody`).
 */

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {componentize} from '@bytecodealliance/componentize-js';
import Database from 'better-sqlite3';

import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {UNIFIED_SERVICE_TYPE} from
  '../../src/constants/unified-service-lifecycle.js';
import {
  bindDeploymentArtifact,
  buildBindingRow,
  canonicalJson,
  normalizeDeploymentBinding,
  projectBinding,
} from '../../src/control-plane/owners/deployment-binding-contract.js';
import {
  buildActivatedRequestBindingServiceDefinition,
  buildRequestBindingServiceDefinition,
  deriveRequestServiceDefinitionId,
} from '../../src/control-plane/owners/request-binding-service-definition-contract.js';
import {handleCallCellInvocation} from
  '../../src/node/runtime-service-call-cell-handler.js';
import {PartitionResolver} from '../../src/query/partition-resolver.js';
import {QueryExecutor} from '../../src/query/query-executor.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {createCallCellReduceCoordinator} from
  '../../src/runtime/call-cell-reduce-coordinator.js';
import {PREPARE_STATUS, START_STATUS} from '../../src/runtime/runtime-driver.js';
import {WasiComponentCellRuntime} from
  '../../src/runtime/wasi-component-cell-runtime.js';
import {WasmComponentDriver} from '../../src/runtime/wasm-component-driver.js';
import {CallBindingRouteResolver} from
  '../../src/service/call-binding-route-resolver.js';
import {createCallCellBatchExecutor} from
  '../../src/service/call-cell-batch-executor.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {CallCellStatementAdapter} from
  '../../src/service/call-cell-statement-adapter.js';
import {createPagedShardProgressTracker} from
  '../../src/service/call-shard-paged-execution.js';
import {createRequestCellCallBridge} from
  '../../src/service/request-cell-call-bridge.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';
import {
  countParentHeld,
  waitFor,
} from '../runtime/wasi-component-cell-slot-pool-admission-fixture.js';

const CANONICAL_WIT_DIRECTORY = new URL('../../wit', import.meta.url);
const WORLD_V2 = 'service-cell-v2';
const DISABLED_ENGINE_FEATURES = [
  'random',
  'stdio',
  'clocks',
  'http',
  'fetch-event',
];

const TENANT_ID = 'tenant-scenario-b';
const OTHER_TENANT_ID = 'tenant-unauthorized';
const PRINCIPAL_ID = 'risk-engine-principal';
const ROLES_APP = Object.freeze(['application']);
const SECURITY_CONTEXT = Object.freeze({
  principal: PRINCIPAL_ID,
  roles: ROLES_APP,
  tenantId: TENANT_ID,
});
const OTHER_SECURITY_CONTEXT = Object.freeze({
  principal: 'other-principal',
  roles: ROLES_APP,
  tenantId: OTHER_TENANT_ID,
});

const NODE_ONE = 'node-sb-1';
const NODE_TWO = 'node-sb-2';
const NODE_THREE = 'node-sb-3';
const ALL_NODES = Object.freeze([NODE_ONE, NODE_TWO, NODE_THREE]);

const SERVICE_NAME = 'risk-service';
const SERVICE_VERSION = '1.0.0';
const PACKAGE_ID =
  'service-package-7777777777777777777777777777777777777777777777777777777777777777';
const ARTIFACT_DIGEST =
  'sha256:8888888888888888888888888888888888888888888888888888888888888888';
const ARTIFACT_REF = 'oci://registry.local/scenario-b/risk-service:1.0.0';

const BINDING_LEAF = 'risk-service--call--evaluate-leaf-baseline';
const BINDING_ACCOUNT = 'risk-service--call--investigate-account';
const BINDING_MERCHANT = 'risk-service--call--evaluate-merchant';
const BINDING_DEVICE = 'risk-service--call--evaluate-device';
const BINDING_SETTLEMENT = 'risk-service--call--evaluate-settlement';
const BINDING_UNDECLARED = 'risk-service--call--undeclared-target';

const HANDLER_LEAF = 'evaluateLeafBaseline';
const HANDLER_ACCOUNT = 'investigateAccountShard';
const HANDLER_MERCHANT = 'evaluateMerchantShard';
const HANDLER_DEVICE = 'evaluateDeviceShard';
const HANDLER_SETTLEMENT = 'evaluateSettlementShard';

const TABLE_ACCOUNT_TX = 'account_transactions';
const TABLE_MERCHANT_EVENTS = 'merchant_events';
const TABLE_DEVICE_EVENTS = 'device_events';
const TABLE_SETTLEMENT_BATCHES = 'settlement_batches';

const COORDINATION_TABLE = 'call_cell_reduce_slots';
const RESULT_TABLE = 'call_cell_results';
const DEFAULT_DEADLINE_MS = 30_000;
const DEFAULT_EMIT_BUDGET = 32;
const DEFAULT_NESTED_BUDGET = 8;
const DEFAULT_BATCH_ROW_BOUND = 256;
const DEFAULT_BATCH_BYTE_BOUND = 1_048_576;
const SHORT_IDLE_TTL_MS = 40;
const POOL_SCALE_DOWN_TIMEOUT_MS = 5_000;

const GUEST_SOURCE = `
import {callBounded, emit} from 'lagrange:cell/call-context';

function colMap(row) {
  const out = {};
  for (const col of row.columns) {
    if (col.val.tag === 'null-value') out[col.name] = null;
    else if (col.val.tag === 'integer') out[col.name] = Number(col.val.val);
    else out[col.name] = col.val.val;
  }
  return out;
}

export function handleRequest(_handler, requestJson) {
  return requestJson;
}

export function run(operation, batch, argumentsJson) {
  const rawParsed = JSON.parse(argumentsJson);
  const pagedStep = rawParsed && rawParsed.__lagrangePagedStep ?
    rawParsed.__lagrangePagedStep : null;
  const args = pagedStep ? (rawParsed.arguments || {}) : rawParsed;
  const rows = batch.map(colMap);

  if (operation === '${HANDLER_LEAF}') {
    let sumCents = 0;
    for (const r of rows) sumCents += Number(r.amount_cents || 0);
    const partial = {count: rows.length, sumCents};
    emit(String(args.accountId || 'all'), JSON.stringify(partial));
    return JSON.stringify(partial);
  }
  if (operation === '${HANDLER_SETTLEMENT}') {
    let holdPoints = 0;
    for (const r of rows) holdPoints += Number(r.hold_points || 0);
    const partial = {holdPoints, rowCount: rows.length};
    emit(String(args.settlementBatchId || 'sb'), JSON.stringify(partial));
    return JSON.stringify(partial);
  }
  if (operation === '${HANDLER_DEVICE}') {
    let anomalyPoints = 0;
    for (const r of rows) anomalyPoints += Number(r.anomaly_points || 0);
    const partial = {anomalyPoints, rowCount: rows.length};
    emit(String(args.deviceId || 'dev'), JSON.stringify(partial));
    return JSON.stringify(partial);
  }
  if (operation === '${HANDLER_MERCHANT}') {
    const mode = String(args.mode || 'depth1');
    if (mode === 'trap') throw new Error('merchant_child_component_trap');
    let chargebackCents = 0;
    let velocityScore = 0;
    const settlementIds = [];
    for (const r of rows) {
      chargebackCents += Number(r.chargeback_cents || 0);
      velocityScore += Number(r.velocity_score || 0);
      if (r.settlement_batch_id && !settlementIds.includes(r.settlement_batch_id)) {
        settlementIds.push(r.settlement_batch_id);
      }
    }
    settlementIds.sort();
    const denials = [];
    if (mode.startsWith('cycle:')) {
      const cycleAccountId = Number(mode.slice('cycle:'.length));
      try {
        callBounded('${BINDING_ACCOUNT}', JSON.stringify({
          accountId: cycleAccountId, mode: 'cycleCall',
        }));
      } catch (err) {
        denials.push({code: err.payload ?? String(err), kind: 'cycle'});
      }
    }
    let settlementRisk = 0;
    if (mode === 'depth2') {
      for (const sbId of settlementIds) {
        try {
          const rawSb = callBounded('${BINDING_SETTLEMENT}', JSON.stringify({
            settlementBatchId: sbId,
          }));
          settlementRisk += Number(JSON.parse(rawSb).settlementRiskScore || 0);
        } catch (err) {
          denials.push({code: err.payload ?? String(err), kind: 'settlement', target: sbId});
        }
      }
    }
    const partial = {
      chargebackCents, denials, rowCount: rows.length, settlementRisk, velocityScore,
    };
    emit(String(args.merchantId || 'mer'), JSON.stringify(partial));
    return JSON.stringify(partial);
  }
  if (operation === '${HANDLER_ACCOUNT}') {
    const mode = String(args.mode || 'depth2');
    const prevState = pagedStep && pagedStep.stateJson ?
      JSON.parse(pagedStep.stateJson) :
      {
        childDenials: [], deviceScore: 0, discoveredDevices: [],
        discoveredMerchants: [], localCents: 0, localTxCount: 0,
        merchantScore: 0, settlementScore: 0, stepCount: 0,
      };
    const pageMerchants = [];
    const pageDevices = [];
    for (const r of rows) {
      prevState.localCents += Number(r.amount_cents || 0);
      prevState.localTxCount += 1;
      if (Number(r.amount_cents || 0) >= 100 || Number(r.risk_flag || 0) === 1) {
        if (r.merchant_id && !prevState.discoveredMerchants.includes(r.merchant_id)) {
          prevState.discoveredMerchants.push(r.merchant_id);
          pageMerchants.push(r.merchant_id);
        }
        if (r.device_id && !prevState.discoveredDevices.includes(r.device_id)) {
          prevState.discoveredDevices.push(r.device_id);
          pageDevices.push(r.device_id);
        }
      }
    }
    pageMerchants.sort();
    pageDevices.sort();
    if (mode === 'undeclaredTarget') {
      try {
        callBounded('${BINDING_UNDECLARED}', JSON.stringify({merchantId: 'm-1', mode: 'depth1'}));
      } catch (err) {
        prevState.childDenials.push({code: err.payload ?? String(err), probe: 'undeclaredTarget'});
      }
    } else if (mode === 'invalidArgument') {
      try {
        callBounded('${BINDING_MERCHANT}', 'not-a-json-object');
      } catch (err) {
        prevState.childDenials.push({code: err.payload ?? String(err), probe: 'invalidArgument'});
      }
    } else if (mode === 'duplicateBranch' && pageMerchants.length > 0) {
      const mId = pageMerchants[0];
      const firstParsed = JSON.parse(callBounded('${BINDING_MERCHANT}', JSON.stringify({
        merchantId: mId, mode: 'depth1',
      })));
      prevState.merchantScore += Number(firstParsed.merchantRiskScore || 0);
      try {
        callBounded('${BINDING_MERCHANT}', JSON.stringify({merchantId: mId, mode: 'depth1'}));
      } catch (err) {
        prevState.childDenials.push({code: err.payload ?? String(err), probe: 'duplicateBranch'});
      }
    } else if (mode === 'cycleCall' && pageMerchants.length > 0) {
      const mId = pageMerchants[0];
      const merParsed = JSON.parse(callBounded('${BINDING_MERCHANT}', JSON.stringify({
        merchantId: mId, mode: 'cycle:' + String(args.accountId),
      })));
      prevState.merchantScore += Number(merParsed.merchantRiskScore || 0);
      for (const d of merParsed.denials || []) prevState.childDenials.push(d);
    } else {
      const merchantChildMode = mode === 'childTrap' ? 'trap' :
        (mode === 'depth2' || mode === 'depth2NoDevice') ? 'depth2' : 'depth1';
      const rethrowChildError = mode === 'childTrap';
      const includeDevice = mode !== 'depth2NoDevice' &&
        mode !== 'reduceModeRefusal' && mode !== 'childTrap';
      for (const mId of pageMerchants) {
        try {
          const merParsed = JSON.parse(callBounded('${BINDING_MERCHANT}', JSON.stringify({
            merchantId: mId, mode: merchantChildMode,
          })));
          prevState.merchantScore += Number(merParsed.merchantRiskScore || 0);
          prevState.settlementScore += Number(merParsed.totalSettlementRisk || 0);
          for (const d of merParsed.denials || []) prevState.childDenials.push(d);
        } catch (err) {
          if (rethrowChildError) throw err;
          prevState.childDenials.push({
            code: err.payload ?? String(err), kind: 'merchant', target: mId,
          });
        }
      }
      if (includeDevice) {
        for (const dId of pageDevices) {
          try {
            const devParsed = JSON.parse(callBounded('${BINDING_DEVICE}', JSON.stringify({
              deviceId: dId,
            })));
            prevState.deviceScore += Number(devParsed.deviceRiskScore || 0);
          } catch (err) {
            if (rethrowChildError) throw err;
            prevState.childDenials.push({
              code: err.payload ?? String(err), kind: 'device', target: dId,
            });
          }
        }
      }
    }
    prevState.stepCount += 1;
    if (pagedStep) {
      if (pagedStep.isFinalPage) {
        emit(String(args.accountId), JSON.stringify(prevState));
        return JSON.stringify({
          __lagrangePagedOutcome: 'finished', stateJson: JSON.stringify(prevState),
        });
      }
      return JSON.stringify({
        __lagrangePagedOutcome: 'stepped', stateJson: JSON.stringify(prevState),
      });
    }
    emit(String(args.accountId), JSON.stringify(prevState));
    return JSON.stringify(prevState);
  }
  throw new Error('Unknown operation: ' + operation);
}

export function reduce(operation, partials, argumentsJson) {
  const args = JSON.parse(argumentsJson);
  if (operation === '${HANDLER_LEAF}') {
    let totalCount = 0;
    let totalCents = 0;
    for (const [, raw] of partials) {
      const p = JSON.parse(raw);
      totalCount += Number(p.count || 0);
      totalCents += Number(p.sumCents || 0);
    }
    return JSON.stringify({
      accountId: args.accountId, mode: 'leaf-baseline', totalCents, totalCount,
    });
  }
  if (operation === '${HANDLER_SETTLEMENT}') {
    let totalHoldPoints = 0;
    for (const [, raw] of partials) totalHoldPoints += Number(JSON.parse(raw).holdPoints || 0);
    return JSON.stringify({
      settlementBatchId: args.settlementBatchId,
      settlementRiskScore: totalHoldPoints * 2,
      totalHoldPoints,
    });
  }
  if (operation === '${HANDLER_DEVICE}') {
    let totalAnomalyPoints = 0;
    for (const [, raw] of partials) {
      totalAnomalyPoints += Number(JSON.parse(raw).anomalyPoints || 0);
    }
    return JSON.stringify({
      deviceId: args.deviceId,
      deviceRiskScore: totalAnomalyPoints * 3,
      shardCount: partials.length,
      totalAnomalyPoints,
    });
  }
  if (operation === '${HANDLER_MERCHANT}') {
    let totalChargebackCents = 0;
    let totalVelocityScore = 0;
    let totalSettlementRisk = 0;
    const denials = [];
    for (const [, raw] of partials) {
      const p = JSON.parse(raw);
      totalChargebackCents += Number(p.chargebackCents || 0);
      totalVelocityScore += Number(p.velocityScore || 0);
      totalSettlementRisk += Number(p.settlementRisk || 0);
      for (const d of p.denials || []) denials.push(d);
    }
    const merchantRiskScore = Math.floor(totalChargebackCents / 10) +
      totalVelocityScore + totalSettlementRisk;
    return JSON.stringify({
      denials, merchantId: args.merchantId, merchantRiskScore,
      shardCount: partials.length, totalChargebackCents,
      totalSettlementRisk, totalVelocityScore,
    });
  }
  if (operation === '${HANDLER_ACCOUNT}') {
    const childDenials = [];
    if (args.mode === 'reduceModeRefusal') {
      try {
        callBounded('${BINDING_MERCHANT}', JSON.stringify({merchantId: 'm-1', mode: 'depth1'}));
      } catch (err) {
        childDenials.push({code: err.payload ?? String(err), probe: 'reduceModeRefusal'});
      }
    }
    let totalLocalCents = 0;
    let totalTxCount = 0;
    let merchantScore = 0;
    let deviceScore = 0;
    let settlementScore = 0;
    let totalSteps = 0;
    const discoveredMerchants = [];
    const discoveredDevices = [];
    for (const [, raw] of partials) {
      const p = JSON.parse(raw);
      totalLocalCents += Number(p.localCents || 0);
      totalTxCount += Number(p.localTxCount || 0);
      merchantScore += Number(p.merchantScore || 0);
      deviceScore += Number(p.deviceScore || 0);
      settlementScore += Number(p.settlementScore || 0);
      totalSteps += Number(p.stepCount || 0);
      for (const m of p.discoveredMerchants || []) {
        if (!discoveredMerchants.includes(m)) discoveredMerchants.push(m);
      }
      for (const d of p.discoveredDevices || []) {
        if (!discoveredDevices.includes(d)) discoveredDevices.push(d);
      }
      for (const denial of p.childDenials || []) childDenials.push(denial);
    }
    discoveredMerchants.sort();
    discoveredDevices.sort();
    const totalRiskScore = Math.floor(totalLocalCents / 100) + merchantScore + deviceScore;
    const decision = totalRiskScore >= 250 ? 'BLOCK' : 'ALLOW';
    return JSON.stringify({
      accountId: args.accountId, childDenials, decision, deviceScore,
      discoveredDevices, discoveredMerchants, merchantScore, settlementScore,
      shardCount: partials.length, totalLocalCents, totalRiskScore,
      totalSteps, totalTxCount,
    });
  }
  throw new Error('Unknown reduce operation: ' + operation);
}
`;

function sha256Prefixed(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

async function getCompiledScenarioBGuestBytes() {
  const witWorldBytes = await fsp.readFile(
    new URL('../../wit/world.wit', import.meta.url),
  );
  const cacheDigest = createHash('sha256')
    .update(GUEST_SOURCE)
    .update(witWorldBytes)
    .digest('hex')
    .slice(0, 24);
  const cachePath = path.join(
    os.tmpdir(),
    `lagrange-q1-scenario-b-v2-${cacheDigest}.wasm`,
  );
  if (fs.existsSync(cachePath)) {
    return new Uint8Array(await fsp.readFile(cachePath));
  }
  const {component} = await componentize(GUEST_SOURCE, {
    disableFeatures: DISABLED_ENGINE_FEATURES,
    witPath: CANONICAL_WIT_DIRECTORY.pathname,
    worldName: WORLD_V2,
  });
  const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmpPath, Buffer.from(component));
  await fsp.rename(tmpPath, cachePath);
  return new Uint8Array(component);
}

const DEFAULT_FIXTURE_SEED = Object.freeze({
  accountPartitions: Object.freeze({
    account_tx_p0: Object.freeze({
      hostNodeId: NODE_ONE,
      rows: Object.freeze([
        Object.freeze({
          account_id: 101, amount_cents: 12_000, device_id: 'dev-alpha',
          merchant_id: 'mer-north', risk_flag: 1, tx_id: 1,
        }),
        Object.freeze({
          account_id: 101, amount_cents: 40, device_id: 'dev-low',
          merchant_id: 'mer-low', risk_flag: 0, tx_id: 2,
        }),
        Object.freeze({
          account_id: 202, amount_cents: 8_000, device_id: 'dev-beta',
          merchant_id: 'mer-south', risk_flag: 1, tx_id: 3,
        }),
      ]),
    }),
    account_tx_p1: Object.freeze({
      hostNodeId: NODE_TWO,
      rows: Object.freeze([
        Object.freeze({
          account_id: 101, amount_cents: 18_000, device_id: 'dev-beta',
          merchant_id: 'mer-south', risk_flag: 1, tx_id: 4,
        }),
        Object.freeze({
          account_id: 202, amount_cents: 9_000, device_id: 'dev-alpha',
          merchant_id: 'mer-north', risk_flag: 1, tx_id: 5,
        }),
      ]),
    }),
  }),
  devicePartitions: Object.freeze({
    device_ev_p0: Object.freeze({
      hostNodeId: NODE_TWO,
      rows: Object.freeze([
        Object.freeze({anomaly_points: 15, device_id: 'dev-alpha', event_id: 1}),
        Object.freeze({anomaly_points: 5, device_id: 'dev-alpha', event_id: 2}),
      ]),
    }),
    device_ev_p1: Object.freeze({
      hostNodeId: NODE_THREE,
      rows: Object.freeze([
        Object.freeze({anomaly_points: 10, device_id: 'dev-beta', event_id: 3}),
      ]),
    }),
  }),
  merchantPartitions: Object.freeze({
    merchant_ev_p0: Object.freeze({
      hostNodeId: NODE_TWO,
      rows: Object.freeze([
        Object.freeze({
          chargeback_cents: 500, event_id: 10, merchant_id: 'mer-north',
          settlement_batch_id: 'sb-1', velocity_score: 20,
        }),
      ]),
    }),
    merchant_ev_p1: Object.freeze({
      hostNodeId: NODE_THREE,
      rows: Object.freeze([
        Object.freeze({
          chargeback_cents: 300, event_id: 11, merchant_id: 'mer-south',
          settlement_batch_id: 'sb-2', velocity_score: 15,
        }),
      ]),
    }),
  }),
  settlementPartitions: Object.freeze({
    settlement_p0: Object.freeze({
      hostNodeId: NODE_THREE,
      rows: Object.freeze([
        Object.freeze({batch_row_id: 1, hold_points: 12, settlement_batch_id: 'sb-1'}),
        Object.freeze({batch_row_id: 2, hold_points: 8, settlement_batch_id: 'sb-2'}),
      ]),
    }),
  }),
});

function createSqlitePartitionTables(dbDir, seed = DEFAULT_FIXTURE_SEED) {
  const databases = new Map();
  const partitionServicesByNode = new Map(ALL_NODES.map((n) => [n, new Map()]));
  const partitionRows = [];
  const tableRows = new Map();

  function registerTable(tableName, primaryKey, partitionsObj, ddl, insertFn) {
    tableRows.set(tableName, Object.freeze({
      active_partition_version: 1, partition_key: primaryKey,
      partition_key_type: 'INTEGER', primary_key: primaryKey,
      table_id: tableName, table_name: tableName,
    }));
    const entries = Object.entries(partitionsObj);
    entries.forEach(([partitionId, spec], idx) => {
      const dbPath = path.join(
        dbDir,
        `${partitionId}-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`,
      );
      const db = new Database(dbPath);
      db.pragma('journal_mode = WAL');
      db.exec(ddl);
      db.transaction((items) => {
        for (const item of items) insertFn(db, item);
      })(spec.rows);
      databases.set(partitionId, db);
      partitionRows.push({
        leader_node_id: spec.hostNodeId,
        max_value: idx < entries.length - 1 ? (idx + 1) * 1000 : null,
        min_value: idx === 0 ? null : idx * 1000,
        partition_id: partitionId,
        partition_key_end: idx < entries.length - 1 ? String((idx + 1) * 1000) : null,
        partition_key_start: idx === 0 ? null : String(idx * 1000),
        partition_version: 1, state: 'NORMAL',
        table_id: tableName, table_name: tableName,
      });
      const runQuery = (renderedSql, boundParams = []) => {
        const matched = db.prepare(renderedSql).all(...boundParams);
        return {count: matched.length, partitionId, rows: matched, success: true};
      };
      partitionServicesByNode.get(spec.hostNodeId).set(partitionId, {
        dbPath, executeLocalQuery: runQuery,
        executeQuery: async (s, p = []) => runQuery(s, p),
        getRole: () => 'leader', initialized: true, isLeader: true,
        partitionId, raftRole: 'leader', status: 'active',
        storageBackend: {db, dbPath},
      });
    });
  }

  registerTable(
    TABLE_ACCOUNT_TX, 'tx_id', seed.accountPartitions,
    'CREATE TABLE account_transactions (tx_id INTEGER PRIMARY KEY, ' +
      'account_id INTEGER NOT NULL, merchant_id TEXT NOT NULL, ' +
      'device_id TEXT NOT NULL, amount_cents INTEGER NOT NULL, ' +
      'risk_flag INTEGER NOT NULL)',
    (db, r) => db.prepare(
      'INSERT INTO account_transactions ' +
        '(tx_id, account_id, merchant_id, device_id, amount_cents, risk_flag) ' +
        'VALUES (?, ?, ?, ?, ?, ?)',
    ).run(r.tx_id, r.account_id, r.merchant_id, r.device_id, r.amount_cents, r.risk_flag),
  );
  registerTable(
    TABLE_MERCHANT_EVENTS, 'event_id', seed.merchantPartitions,
    'CREATE TABLE merchant_events (event_id INTEGER PRIMARY KEY, ' +
      'merchant_id TEXT NOT NULL, settlement_batch_id TEXT NOT NULL, ' +
      'chargeback_cents INTEGER NOT NULL, velocity_score INTEGER NOT NULL)',
    (db, r) => db.prepare(
      'INSERT INTO merchant_events ' +
        '(event_id, merchant_id, settlement_batch_id, chargeback_cents, velocity_score) ' +
        'VALUES (?, ?, ?, ?, ?)',
    ).run(r.event_id, r.merchant_id, r.settlement_batch_id, r.chargeback_cents, r.velocity_score),
  );
  registerTable(
    TABLE_DEVICE_EVENTS, 'event_id', seed.devicePartitions,
    'CREATE TABLE device_events (event_id INTEGER PRIMARY KEY, ' +
      'device_id TEXT NOT NULL, anomaly_points INTEGER NOT NULL)',
    (db, r) => db.prepare(
      'INSERT INTO device_events (event_id, device_id, anomaly_points) VALUES (?, ?, ?)',
    ).run(r.event_id, r.device_id, r.anomaly_points),
  );
  registerTable(
    TABLE_SETTLEMENT_BATCHES, 'batch_row_id', seed.settlementPartitions,
    'CREATE TABLE settlement_batches (batch_row_id INTEGER PRIMARY KEY, ' +
      'settlement_batch_id TEXT NOT NULL, hold_points INTEGER NOT NULL)',
    (db, r) => db.prepare(
      'INSERT INTO settlement_batches ' +
        '(batch_row_id, settlement_batch_id, hold_points) VALUES (?, ?, ?)',
    ).run(r.batch_row_id, r.settlement_batch_id, r.hold_points),
  );

  return {
    close() {
      for (const db of databases.values()) {
        if (db.open) db.close();
      }
    },
    databases, partitionRows, partitionServicesByNode, tableRows,
  };
}

function createCoordinationStore(dbDir, nowProvider = () => Date.now()) {
  const coordPath = path.join(
    dbDir,
    `coord-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`,
  );
  const db = new Database(coordPath);
  db.pragma('journal_mode = WAL');
  db.exec(
    `CREATE TABLE ${COORDINATION_TABLE} (` +
      'invocation_id TEXT NOT NULL, slot_id INTEGER NOT NULL, ' +
      'replica_id TEXT NOT NULL, lease_expires_at INTEGER NOT NULL, ' +
      'partial_json TEXT NOT NULL, computed_at INTEGER NOT NULL, ' +
      'PRIMARY KEY (invocation_id, slot_id))',
  );
  db.exec(
    `CREATE TABLE ${RESULT_TABLE} (` +
      'result_id TEXT PRIMARY KEY, result_json TEXT NOT NULL, ' +
      'computed_at INTEGER NOT NULL, source_snapshot_json TEXT NOT NULL)',
  );
  const executeInternal = async (sqlText) => {
    const trimmed = sqlText.trim();
    if (trimmed.startsWith('SELECT ')) {
      return {results: db.prepare(trimmed).all(), success: true};
    }
    const info = db.prepare(trimmed).run();
    return {changes: info.changes, success: true};
  };
  const baseCoordinator = createCallCellReduceCoordinator({
    coordinationTable: COORDINATION_TABLE, executeInternal,
    leaseMs: DEFAULT_DEADLINE_MS, nowProvider,
    resultTable: RESULT_TABLE, slotCount: 32,
  });
  const coordinator = Object.freeze({
    ...baseCoordinator,
    async readResultRow(invocationId) {
      return db.prepare(
        `SELECT * FROM ${RESULT_TABLE} WHERE result_id = ?`,
      ).get(invocationId) || null;
    },
    async updateResultWitness(invocationId, witness) {
      const json = JSON.stringify(witness);
      const existing = db.prepare(
        `SELECT result_id FROM ${RESULT_TABLE} WHERE result_id = ?`,
      ).get(invocationId);
      if (existing) {
        db.prepare(
          `UPDATE ${RESULT_TABLE} SET source_snapshot_json = ? WHERE result_id = ?`,
        ).run(json, invocationId);
      } else {
        db.prepare(
          `INSERT INTO ${RESULT_TABLE} ` +
            '(result_id, result_json, computed_at, source_snapshot_json) ' +
            'VALUES (?, ?, ?, ?)',
        ).run(invocationId, '', nowProvider(), json);
      }
    },
  });
  return {
    close() {
      if (db.open) db.close();
    },
    coordinator, db, executeInternal,
  };
}

function buildScenarioBBindingSpecs(options) {
  const accountPaging = options.pagedAccount === true ?
    {pageKey: ['tx_id'], pageRowBound: options.accountPageRowBound || 1} :
    {};
  return [
    {
      handlerId: HANDLER_LEAF, name: BINDING_LEAF,
      parameters: [{name: 'accountId', nullable: false, type: 'integer'}],
      statement: 'SELECT tx_id, account_id, amount_cents ' +
        'FROM account_transactions WHERE account_id = $1 ORDER BY tx_id ASC',
    },
    {
      handlerId: HANDLER_ACCOUNT, name: BINDING_ACCOUNT,
      ...accountPaging,
      parameters: [
        {name: 'accountId', nullable: false, type: 'integer'},
        {name: 'mode', nullable: false, type: 'text'},
      ],
      statement: 'SELECT tx_id, account_id, merchant_id, device_id, amount_cents, risk_flag ' +
        'FROM account_transactions WHERE account_id = $1 AND merchant_id != $2 ' +
        'ORDER BY tx_id ASC',
    },
    {
      handlerId: HANDLER_MERCHANT, name: BINDING_MERCHANT,
      parameters: [
        {name: 'merchantId', nullable: false, type: 'text'},
        {name: 'mode', nullable: false, type: 'text'},
      ],
      statement: 'SELECT event_id, merchant_id, settlement_batch_id, chargeback_cents, ' +
        'velocity_score FROM merchant_events WHERE merchant_id = $1 ' +
        'AND settlement_batch_id != $2 ORDER BY event_id ASC',
    },
    {
      handlerId: HANDLER_DEVICE, name: BINDING_DEVICE,
      parameters: [{name: 'deviceId', nullable: false, type: 'text'}],
      statement: 'SELECT event_id, device_id, anomaly_points ' +
        'FROM device_events WHERE device_id = $1 ORDER BY event_id ASC',
    },
    {
      handlerId: HANDLER_SETTLEMENT, name: BINDING_SETTLEMENT,
      parameters: [{name: 'settlementBatchId', nullable: false, type: 'text'}],
      statement: 'SELECT batch_row_id, settlement_batch_id, hold_points ' +
        'FROM settlement_batches WHERE settlement_batch_id = $1 ORDER BY batch_row_id ASC',
    },
  ];
}

function registerScenarioBBindings(bindingSpecs, manifest, manifestDigest, options) {
  const bindingRows = [];
  const serviceDefinitions = new Map();
  const serviceInstances = [];
  const replicasByNode = new Map(ALL_NODES.map((n) => [n, new Map()]));
  const wallTimeMs = options.wallTimeMs || DEFAULT_DEADLINE_MS;
  const generation = options.generation || 1;

  for (const spec of bindingSpecs) {
    const normalized = normalizeDeploymentBinding({
      budgets: {
        context_bytes: 65_536, cpu_time_ms: 10_000, input_bytes: 1_048_576,
        memory_bytes: 536_870_912, output_bytes: 262_144, wall_time_ms: wallTimeMs,
      },
      name: spec.name, schema_version: 3,
      source: {
        kind: 'call', name: spec.name,
        parameters: spec.parameters, statement: spec.statement,
      },
      target: {
        handler_id: spec.handlerId, interface: 'call_v2',
        manifest_digest: manifestDigest, package_id: PACKAGE_ID,
      },
    });
    const bound = bindDeploymentArtifact(normalized, {
      manifest, manifestDigest, packageId: PACKAGE_ID,
    });
    const row = buildBindingRow({
      createdAt: 1_700_000_000_000, declaration: bound,
      generation, securityContext: SECURITY_CONTEXT,
    });
    const projected = projectBinding(row);
    const compiled = buildRequestBindingServiceDefinition(row, {
      artifactDigest: ARTIFACT_DIGEST, manifest, manifestDigest, packageId: PACKAGE_ID,
    });
    const activated = buildActivatedRequestBindingServiceDefinition(compiled, projected);
    const serviceId = deriveRequestServiceDefinitionId(projected.bindingVersionId);
    const finalDef = Object.freeze({
      ...activated, serviceId,
      ...(spec.pageKey ? {
        pageKey: spec.pageKey, pageRowBound: spec.pageRowBound, stateSchema: spec.stateSchema,
      } : {}),
    });
    bindingRows.push(row);
    serviceDefinitions.set(serviceId, finalDef);
    ALL_NODES.forEach((nodeId, nodeIdx) => {
      const replicaId = `${serviceId}-r${nodeIdx + 1}`;
      serviceInstances.push({
        node_id: nodeId, service_id: replicaId,
        service_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE, status: ReplicaStatus.ACTIVE,
      });
      replicasByNode.get(nodeId).set(replicaId, {
        entityId: serviceId, replicaHandle: {serviceId, tenantId: TENANT_ID},
        status: ReplicaStatus.ACTIVE,
      });
    });
  }
  return {bindingRows, replicasByNode, serviceDefinitions, serviceInstances};
}

function createScenarioBSystemCache(storage, bindingRows, serviceDefinitions, serviceInstances) {
  const allByTable = new Map([
    [SYSTEM_TABLE_NAME.PARTITIONS, () => [...storage.partitionRows]],
    [SYSTEM_TABLE_NAME.SERVICE_BINDINGS, () => [...bindingRows]],
    [SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS, () => [...serviceDefinitions.values()]],
    [SYSTEM_TABLE_NAME.SERVICES, () => [...serviceInstances]],
  ]);
  const getByTable = new Map([
    [SYSTEM_TABLE_NAME.TABLES, (key) => storage.tableRows.get(key) || null],
    [
      SYSTEM_TABLE_NAME.PARTITIONS,
      (key) => storage.partitionRows.find((p) => p.partition_id === key) || null,
    ],
    [SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS, (key) => serviceDefinitions.get(key) || null],
  ]);
  return {
    get(tableName, key) {
      const getter = getByTable.get(tableName);
      return getter ? getter(key) : null;
    },
    getAll(tableName) {
      const getter = allByTable.get(tableName);
      return getter ? getter() : [];
    },
  };
}

async function prepareAndStartAllScenarioBServices(driver, serviceDefinitions) {
  for (const [serviceId, def] of serviceDefinitions.entries()) {
    const prep = await driver.prepare(def);
    assert.equal(prep.status, PREPARE_STATUS.READY, prep.error);
    const start = await driver.start({serviceId, tenantId: TENANT_ID});
    assert.equal(start.status, START_STATUS.RUNNING, start.error);
  }
}

function createScenarioBNodeHandlers({
  driver,
  queryExecutor,
  replicasByNode,
  routeResolver,
  storage,
  systemCache,
}) {
  const nodeHandlers = new Map();
  for (const nodeId of ALL_NODES) {
    nodeHandlers.set(nodeId, {
      callBindingRouteResolver: routeResolver,
      cdcIntegrationService: {
        sqlQueryEngine: {
          getTableInfo: (name) =>
            systemCache.get(SYSTEM_TABLE_NAME.TABLES, name) ||
            {active_partition_version: 1, table_name: name},
          parse: (s) => new SQLParser(s).parse(),
          queryExecutor,
          resolveActivePartitionVersion: (info) => info?.active_partition_version ?? null,
        },
      },
      localReplicas: replicasByNode.get(nodeId), nodeId,
      partitionServicesProvider: () => storage.partitionServicesByNode.get(nodeId),
      serviceRuntimeLifecycle: {
        health: (handle) => driver.health(handle),
        invoke: (handle, req) => driver.invoke(handle, req),
      },
      systemTableCache: systemCache,
    });
  }
  return nodeHandlers;
}

function createScenarioBCellRuntime(options) {
  return new WasiComponentCellRuntime({
    maxParentHoldExpansionSlots: options.maxParentHoldExpansionSlots,
    maxQueueDepth: options.maxQueueDepth ?? 16,
    maxSlotsPerService: options.maxSlotsPerService ?? 2,
    minWarmSlots: options.minWarmSlots ?? 1,
    slotIdleTtlMs: options.slotIdleTtlMs ?? SHORT_IDLE_TTL_MS,
  });
}

function createScenarioBStatementAdapter(
  options,
  routeResolver,
  nodeHandlers,
  dispatchedEnvelopes,
) {
  return new CallCellStatementAdapter({
    deadlineMs: options.deadlineMs || DEFAULT_DEADLINE_MS,
    routeResolver,
    serviceDispatcher: {
      dispatch: async (envelope) => {
        dispatchedEnvelopes.push(envelope);
        if (typeof options.beforeEnvelopeDispatch === 'function') {
          await options.beforeEnvelopeDispatch(envelope);
        }
        const targetNodeId = envelope.payload?.route?.targetNodeId ?? NODE_ONE;
        const answer = await handleCallCellInvocation(nodeHandlers.get(targetNodeId), envelope);
        return {answer};
      },
    },
  });
}

function createScenarioBInvoker({
  batchExecutor,
  coordStore,
  nowProvider,
  options,
  progressTracker,
  routeResolver,
  statementAdapter,
  storage,
}) {
  return new CallCellInvoker({
    batchByteBound: DEFAULT_BATCH_BYTE_BOUND, batchExecutor,
    batchRowBound: DEFAULT_BATCH_ROW_BOUND,
    emitBudget: options.emitBudget ?? DEFAULT_EMIT_BUDGET,
    maxConcurrentShardRuns: options.maxConcurrentShardRuns ?? 4,
    maxConcurrentShardRunsPerHost: options.maxConcurrentShardRunsPerHost ?? 2,
    nestedCallBudget: options.nestedCallBudget ?? DEFAULT_NESTED_BUDGET,
    nowProvider, pageRowBound: options.accountPageRowBound,
    partialByteLimit: options.partialByteLimit,
    partialLimit: options.partialLimit ?? 64,
    partitionTopology: {
      resolveShardHost(_tableName, partitionId) {
        const row = storage.partitionRows.find((p) => p.partition_id === partitionId);
        if (!row) return null;
        return Object.freeze({
          activePartitionVersion: 1, hostNodeId: row.leader_node_id,
          partitionId, partitionVersion: row.partition_version,
        });
      },
    },
    progressTracker, reduceCoordinator: coordStore.coordinator,
    retentionWindowMs: options.retentionWindowMs, routeResolver, statementAdapter,
  });
}

function createScenarioBBridge(options, invoker, nowProvider, childTraces) {
  const allowedOutboundBindings = options.allowedOutboundBindings ?? [
    BINDING_MERCHANT, BINDING_DEVICE, BINDING_SETTLEMENT, BINDING_ACCOUNT,
  ];
  return createRequestCellCallBridge({
    callCellInvoker: invoker,
    deadlineDefaultMs: options.deadlineMs || DEFAULT_DEADLINE_MS,
    maxConcurrentCalls: options.maxConcurrentCalls ?? 4,
    maxFanOutConcurrency: options.maxFanOutConcurrency ?? 4,
    maxNestedCalls: options.maxNestedCalls ?? DEFAULT_NESTED_BUDGET,
    maxNestedDepth: options.maxNestedDepth ?? 4,
    maxTotalPartialBytes: options.maxTotalPartialBytes,
    nowProvider, onChildCallTrace: (trace) => childTraces.push(trace),
    runtimeAccessPolicyOwner: {
      getOutboundCallPolicy: async () => Object.freeze({
        calls: Object.freeze([...allowedOutboundBindings]), status: 'resolved',
      }),
    },
  });
}

async function createScenarioBClusterHarness(options = {}) {
  const dbDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lagrange-q1-scenario-b-'));
  const componentBytes = await getCompiledScenarioBGuestBytes();
  const nowProvider = options.nowProvider || (() => Date.now());
  const storage = createSqlitePartitionTables(dbDir, options.seed);
  const coordStore = createCoordinationStore(dbDir, nowProvider);

  const manifest = {
    artifact: {
      digest: ARTIFACT_DIGEST, media_type: 'application/wasm',
      ref: ARTIFACT_REF, size_bytes: componentBytes.byteLength, type: 'oci',
    },
    exports: [
      {interface: 'request_v2', name: 'handle-request'},
      {interface: 'call_v2', name: 'run'},
    ],
    name: SERVICE_NAME, runtime: {kind: 'wasm_component'},
    schema_version: 3, version: SERVICE_VERSION,
  };
  const manifestDigest = sha256Prefixed(canonicalJson(manifest));
  const artifact = {
    artifactDigest: ARTIFACT_DIGEST, bytes: componentBytes,
    manifest, manifestDigest, packageId: PACKAGE_ID,
    payloadDigest: sha256Prefixed(Buffer.from(componentBytes)),
  };

  const bindingSpecs = buildScenarioBBindingSpecs(options);
  const {bindingRows, replicasByNode, serviceDefinitions, serviceInstances} =
    registerScenarioBBindings(bindingSpecs, manifest, manifestDigest, options);
  const systemCache = createScenarioBSystemCache(
    storage,
    bindingRows,
    serviceDefinitions,
    serviceInstances,
  );

  const partitionResolver = new PartitionResolver({systemCache});
  const queryExecutor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: {send: async () => ({success: true})},
    nodeId: NODE_ONE, partitionResolver, systemCache,
  });

  const cellRuntime = createScenarioBCellRuntime(options);
  const driver = new WasmComponentDriver({
    artifactLoader: async () => artifact, componentRuntime: cellRuntime,
  });
  await prepareAndStartAllScenarioBServices(driver, serviceDefinitions);

  const routeResolver = new CallBindingRouteResolver({
    systemTableCacheProvider: () => systemCache,
  });
  const nodeHandlers = createScenarioBNodeHandlers({
    driver, queryExecutor, replicasByNode, routeResolver, storage, systemCache,
  });

  const dispatchedEnvelopes = [];
  const statementAdapter = createScenarioBStatementAdapter(
    options,
    routeResolver,
    nodeHandlers,
    dispatchedEnvelopes,
  );

  const batchExecutor = createCallCellBatchExecutor({
    partitionResolver,
    partitionsProvider: (tableName) =>
      storage.partitionRows
        .filter((p) => p.table_name === tableName)
        .map((p) => ({partitionId: p.partition_id})),
    queryExecutor,
    sqlParser: {parse: (s) => new SQLParser(s).parse()},
  });
  const progressTracker = createPagedShardProgressTracker({
    coordinationTable: COORDINATION_TABLE,
    executeInternal: coordStore.executeInternal, nowProvider,
  });
  const invoker = createScenarioBInvoker({
    batchExecutor, coordStore, nowProvider, options,
    progressTracker, routeResolver, statementAdapter, storage,
  });

  const childTraces = [];
  const bridge = createScenarioBBridge(options, invoker, nowProvider, childTraces);
  driver.setRequestCallBridge((call) => bridge.invoke(call), bridge);

  return {
    bridge, cellRuntime, childTraces,
    async close() {
      await cellRuntime.shutdown();
      coordStore.close();
      storage.close();
      await fsp.rm(dbDir, {force: true, recursive: true});
    },
    coordStore, dispatchedEnvelopes, driver, invoker,
    nodeHandlers, progressTracker, routeResolver,
    serviceDefinitions, statementAdapter, storage,
  };
}

async function assertHealthyLeafControl(harness, accountId = 101) {
  const raw = await harness.invoker.invoke({
    argumentsJson: JSON.stringify({accountId}),
    name: BINDING_LEAF,
    securityContext: SECURITY_CONTEXT,
  });
  const parsed = JSON.parse(raw);
  assert.equal(parsed.mode, 'leaf-baseline');
  assert.equal(parsed.accountId, accountId);
  if (accountId === 101) {
    assert.equal(parsed.totalCount, 3);
    assert.equal(parsed.totalCents, 30_040);
  }
  return parsed;
}

function captureExpectedSlotPools(cellRuntime, serviceIds) {
  const expectedPools = new Map();
  for (const svcId of serviceIds) {
    const pool = cellRuntime.cells.get(svcId);
    assert.ok(pool?.isSlotPool === true, `expected slot pool for ${svcId}`);
    expectedPools.set(svcId, Object.freeze({
      generation: pool.generation,
      minWarmSlots: pool.minWarmSlots,
      serviceGeneration: pool.serviceGeneration,
    }));
  }
  return expectedPools;
}

function trackStartingSlotFailures(svcId, pool, trackedStarts, startupFailures) {
  if (!pool?.startingSlots) return;
  for (const slot of pool.startingSlots) {
    if (!slot?.readyPromise || trackedStarts.has(slot)) continue;
    trackedStarts.add(slot);
    void Promise.resolve(slot.readyPromise).then(
      () => {},
      (error) => {
        startupFailures.push({
          error: error?.message || String(error),
          generation: slot.generation ?? null,
          svcId,
        });
      },
    );
  }
}

function summarizePoolSlotCounts(pool) {
  const slots = pool.slots;
  let busySlots = 0;
  let waitingOnHostCallSlots = 0;
  let unreadySlots = 0;
  let terminatedSlots = 0;
  let armedIdleTimers = 0;
  for (const slot of slots) {
    if (slot.busy === true) busySlots += 1;
    if (slot.waitingOnHostCall === true) waitingOnHostCallSlots += 1;
    if (slot.ready !== true) unreadySlots += 1;
    if (slot.terminated === true) terminatedSlots += 1;
    if (slot.idleTimer != null) armedIdleTimers += 1;
  }
  return {
    armedIdleTimers,
    busySlots,
    parentHeldSlots: countParentHeld(pool),
    slots: slots.length,
    startingSlots: pool.startingSlots?.size ?? 0,
    terminatedSlots,
    unreadySlots,
    waiters: Array.isArray(pool.waiters) ? pool.waiters.length : 0,
    waitingOnHostCallSlots,
  };
}

function collectPoolFatalReasons(svcId, pool, expected, counts, sameGeneration) {
  const reasons = [];
  if (!pool || pool.isSlotPool !== true) {
    reasons.push(`${svcId}:pool-missing`);
    return reasons;
  }
  if (pool.stopped === true) reasons.push(`${svcId}:pool-stopped`);
  if (pool.draining === true) reasons.push(`${svcId}:pool-draining`);
  if (!sameGeneration) reasons.push(`${svcId}:pool-generation-changed`);
  if (counts.slots < expected.minWarmSlots && counts.startingSlots === 0) {
    reasons.push(`${svcId}:below-min-warm-slots(${counts.slots}<${expected.minWarmSlots})`);
  }
  return reasons;
}

function isPoolSettledAtMinimum(pool, expected, counts, sameGeneration) {
  return sameGeneration &&
    pool.stopped !== true &&
    pool.draining !== true &&
    counts.startingSlots === 0 &&
    counts.waiters === 0 &&
    counts.busySlots === 0 &&
    counts.parentHeldSlots === 0 &&
    counts.waitingOnHostCallSlots === 0 &&
    counts.unreadySlots === 0 &&
    counts.terminatedSlots === 0 &&
    counts.armedIdleTimers === 0 &&
    counts.slots === expected.minWarmSlots;
}

function inspectSinglePoolScaleDown(
  svcId,
  expected,
  cellRuntime,
  trackedStarts,
  startupFailures,
) {
  const pool = cellRuntime.cells.get(svcId);
  if (!pool || pool.isSlotPool !== true) {
    return {
      fatalReasons: [`${svcId}:pool-missing`],
      settled: false,
      snapshot: {expected, present: false, svcId},
    };
  }
  trackStartingSlotFailures(svcId, pool, trackedStarts, startupFailures);
  const counts = summarizePoolSlotCounts(pool);
  const currentServiceGeneration = cellRuntime.isCurrentServiceGeneration(
    svcId,
    expected.serviceGeneration,
  );
  const sameGeneration = pool.serviceGeneration === expected.serviceGeneration &&
    pool.generation === expected.generation &&
    currentServiceGeneration;
  const fatalReasons = collectPoolFatalReasons(
    svcId, pool, expected, counts, sameGeneration,
  );
  const settled = isPoolSettledAtMinimum(pool, expected, counts, sameGeneration);
  return {
    fatalReasons,
    settled,
    snapshot: {
      ...counts,
      currentServiceGeneration,
      draining: pool.draining === true,
      expectedGeneration: expected.generation,
      expectedMinWarmSlots: expected.minWarmSlots,
      expectedServiceGeneration: expected.serviceGeneration,
      generation: pool.generation,
      present: true,
      serviceGeneration: pool.serviceGeneration,
      settled,
      stopped: pool.stopped === true,
      svcId,
    },
  };
}

function inspectPoolScaleDownState(
  cellRuntime,
  expectedPools,
  trackedStarts,
  startupFailures,
) {
  const pools = [];
  const fatalReasons = [];
  let allPoolsSettled = true;
  for (const [svcId, expected] of expectedPools.entries()) {
    const result = inspectSinglePoolScaleDown(
      svcId, expected, cellRuntime, trackedStarts, startupFailures,
    );
    pools.push(result.snapshot);
    fatalReasons.push(...result.fatalReasons);
    if (!result.settled) allPoolsSettled = false;
  }
  for (const failure of startupFailures) {
    fatalReasons.push(`${failure.svcId}:scale-up-start-failed(${failure.error})`);
  }
  const pressure = cellRuntime.getRuntimePressureTelemetry();
  const pressureSettled = pressure.busyCellCount === 0 &&
    pressure.activeEmitBufferBytes === 0 &&
    pressure.activeEmitBufferCount === 0;
  return {
    allSettled: allPoolsSettled && pressureSettled && fatalReasons.length === 0,
    fatalReasons,
    pools,
    pressure,
    startupFailures: [...startupFailures],
  };
}

function formatPoolScaleDownFailure(headline, report, elapsedMs, timeoutMs) {
  return `${headline} (elapsedMs=${elapsedMs}, timeoutMs=${timeoutMs}): ${JSON.stringify(report)}`;
}

async function waitForSlotPoolsToScaleDownToMinimum(
  cellRuntime,
  expectedPools,
  options = {},
) {
  const timeoutMs = options.timeoutMs ?? POOL_SCALE_DOWN_TIMEOUT_MS;
  const startedAtMs = Date.now();
  const trackedStarts = new WeakSet();
  const startupFailures = [];
  const waitLabel = 'scenario-b-slot-pools-scale-down-to-minimum';
  let lastReport = null;

  const evaluate = () => {
    lastReport = inspectPoolScaleDownState(
      cellRuntime,
      expectedPools,
      trackedStarts,
      startupFailures,
    );
    if (lastReport.fatalReasons.length > 0) {
      assert.fail(formatPoolScaleDownFailure(
        'slot pool invariant violated while waiting for idle scale-down',
        lastReport,
        Date.now() - startedAtMs,
        timeoutMs,
      ));
    }
    return lastReport.allSettled;
  };

  try {
    await waitFor(evaluate, waitLabel, timeoutMs);
  } catch (error) {
    if (error?.message === `Timed out waiting for: ${waitLabel}`) {
      if (evaluate()) return lastReport;
      assert.fail(formatPoolScaleDownFailure(
        'timed out waiting for slot pools to scale back down to minWarmSlots',
        lastReport,
        Date.now() - startedAtMs,
        timeoutMs,
      ));
    }
    throw error;
  }
  return lastReport;
}

export {
  ALL_NODES,
  BINDING_ACCOUNT,
  BINDING_DEVICE,
  BINDING_MERCHANT,
  BINDING_SETTLEMENT,
  HANDLER_ACCOUNT,
  HANDLER_MERCHANT,
  OTHER_SECURITY_CONTEXT,
  SECURITY_CONTEXT,
  SHORT_IDLE_TTL_MS,
  assertHealthyLeafControl,
  captureExpectedSlotPools,
  createScenarioBClusterHarness,
  getCompiledScenarioBGuestBytes,
  waitForSlotPoolsToScaleDownToMinimum,
};
