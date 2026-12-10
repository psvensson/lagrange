import {EventEmitter} from 'node:events';
import Database from 'better-sqlite3';
import {
  REPLICA_OPERATIONS_SCHEMA,
} from '../../../src/bootstrap/system-table-schemas-constants.js';
import {
  generateCreateIndexSQL,
  generateCreateTableSQL,
} from '../../../src/bootstrap/system-table-schema-sql.js';
import {
  CDC_OPERATION,
  TABLES,
} from '../../../src/constants/index.js';
import {
  PARTITION_CDC_EVENT_BUILD_STATE,
} from '../../../src/partition/partition-cdc-generator.js';
import {
  ensureCdcObligationLedger,
} from '../../../src/partition/partition-cdc-obligation-ledger.js';
import {
  committedStatementEntryKey,
  createCommittedStatementOutcomeTable,
} from '../../../src/partition/partition-committed-statement-outcome.js';
import {
  openParticipantTransactionStore,
} from '../../../src/partition/partition-participant-transaction-store.js';
import {
  buildPlacementCommand,
} from '../../../src/partition/partition-placement-admission-command.js';
import {
  PLACEMENT_ADMIT_TYPE,
  PLACEMENT_RELEASE_HOLD_TYPE,
} from '../../../src/partition/partition-placement-admission-constants.js';
import {
  LEDGER_PARTITION_ID,
} from '../../../src/partition/partition-placement-admission-decision.js';
import {
  applyPlacementCommand,
} from '../../../src/partition/partition-placement-admission.js';
import {
  PARTITION_SERVICE_OPERATION,
} from '../../../src/partition/partition-service-constants.js';
import {
  leadingLedgerStubFields,
} from '../../test-helpers/controllable-consensus-port.js';

function createPlacementOwnerSystemCache(
  initialPartitions = [],
  initialServices = [],
  {includeTables = false} = {},
) {
  const listeners = new Set();
  const services = [...initialServices];
  const entries = [
    [TABLES.PARTITIONS, [...initialPartitions]],
    [TABLES.SERVICES, services],
    [TABLES.REPLICA_OPERATIONS, []],
  ];
  if (includeTables) {
    entries.push([TABLES.TABLES, []]);
  }
  const rowsByTable = new Map(entries);
  return {
    services,
    getAll(tableName) {
      return [...(rowsByTable.get(tableName) || [])];
    },
    onCacheApplyChange(fn) {
      listeners.add(fn);
    },
    offCacheApplyChange(fn) {
      listeners.delete(fn);
    },
    applySystemTableChange(tableName, operation, row) {
      const list = rowsByTable.get(tableName) || [];
      if (tableName === TABLES.REPLICA_OPERATIONS) {
        const idx = list.findIndex((r) => r.operation_id === row.operation_id);
        if (operation === CDC_OPERATION.DELETE) {
          if (idx >= 0) list.splice(idx, 1);
        } else if (idx >= 0) {
          list[idx] = {...row};
        } else {
          list.push({...row});
        }
        rowsByTable.set(tableName, list);
      }
      for (const fn of listeners) fn(tableName, operation, row);
    },
  };
}

function createPlacementOwnerSqlLedgerHarness(cache, {nodeId = 'n1', nowMs = 1_000_000} = {}) {
  const db = new Database(':memory:');
  db.exec(generateCreateTableSQL(REPLICA_OPERATIONS_SCHEMA));
  for (const indexSql of generateCreateIndexSQL(REPLICA_OPERATIONS_SCHEMA)) {
    db.exec(indexSql);
  }
  createCommittedStatementOutcomeTable(db);
  openParticipantTransactionStore(db);
  ensureCdcObligationLedger(db);
  let logIndex = 0;
  const resolvedWrites = new Map();
  const entryIdsSeen = [];
  const emitter = new EventEmitter();
  const service = Object.assign(emitter, {
    ...leadingLedgerStubFields(),
    partitionId: LEDGER_PARTITION_ID,
    tableName: REPLICA_OPERATIONS_SCHEMA.tableName,
    replicaId: `${LEDGER_PARTITION_ID}-r1`,
    nodeId,
    db,
    systemTableCache: cache,
    timeSource: {now: () => nowMs},
    hlcClock: {now: () => `${nowMs}:0:${nodeId}`},
    logger: {debug() {}, info() {}, warn() {}, error() {}},
    cdcPipelineMetrics: {increment() {}},
    isLeader: true,
    isShutdown: false,
    trackPendingCDCEvent() {},
    cdcDelivery: {driveCdcObligations: async () => {}},
    getCommittedEntryKey: (command) => committedStatementEntryKey(command),
    syncCDCGeneratorDependencies: () => ({
      buildEvent: ({type, tableName, data, whereClause, entryId, timestamp}) => ({
        state: PARTITION_CDC_EVENT_BUILD_STATE.BUILT,
        cdcEvent: {
          type,
          tableName,
          operation: type === PARTITION_SERVICE_OPERATION.INSERT ?
            CDC_OPERATION.INSERT :
            CDC_OPERATION.UPDATE,
          data,
          whereClause,
          entryId,
          timestamp,
        },
      }),
    }),
    resolveCommittedWrite: (entryId, answer) => {
      resolvedWrites.set(entryId, answer);
    },
    rejectCommittedWrite: (_entryId, error) => {
      throw error;
    },
  });

  const executeCommand = (type, {entryId, body}) => {
    entryIdsSeen.push(entryId);
    const command = buildPlacementCommand(service, {type, entryId, body});
    logIndex += 1;
    const afterCommit = [];
    const afterRollback = [];
    db.transaction(() => {
      applyPlacementCommand(service, {
        command,
        index: logIndex,
        term: 1,
        afterCommit: (fn) => afterCommit.push(fn),
        afterRollback: (fn) => afterRollback.push(fn),
      });
    })();
    for (const fn of afterCommit) fn();
    const answer = resolvedWrites.get(command.entryId);
    resolvedWrites.delete(command.entryId);
    return answer;
  };

  return {
    db,
    service,
    entryIdsSeen,
    admitPlacement: (payload) => executeCommand(PLACEMENT_ADMIT_TYPE, payload),
    releasePlacementHold: (payload) => executeCommand(PLACEMENT_RELEASE_HOLD_TYPE, payload),
  };
}

export {
  createPlacementOwnerSqlLedgerHarness,
  createPlacementOwnerSystemCache,
};
