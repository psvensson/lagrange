/**
 * Property Test: Canonical Layer 3 Placement Admission Capacity Invariants.
 *
 * Replaces the retired Layer 1 global rebalanceBudget property test.
 * Verifies the single canonical admission owner (`decidePlacementAdmission` at
 * `replica_operations-p1` apply) across randomized operation sequences:
 *   1. Partition copies enforce `kSrc` / `kSrcForClass` / `kTgt`
 *      (`SOURCE_AT_CAPACITY` and `TARGET_AT_CAPACITY`).
 *   2. Runtime-service activations enforce per-target `kTgt`
 *      (`RUNTIME_TARGET_AT_CAPACITY`) independently of source limits.
 *   3. Partition copies and runtime-service activations are mutually isolated
 *      and never starve each other.
 *   4. `KIND.FOUND` and `REMOVE` (partition and runtime-service) are never
 *      blocked by copy or runtime-service capacity saturation.
 */

import Database from 'better-sqlite3';
import fc from 'fast-check';
import {test} from '../../src/test-helpers/tap.js';
import {
  generateCreateIndexSQL,
  generateCreateTableSQL,
} from '../../src/bootstrap/system-table-schema-sql.js';
import {REPLICA_OPERATIONS_SCHEMA} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {UNIFIED_SERVICE_TYPE} from
  '../../src/constants/unified-service-lifecycle.js';
import {WORKFLOW_STEP} from '../../src/constants/workflow.js';
import {
  LEDGER_PARTITION_ID,
  decidePlacementAdmission,
} from '../../src/partition/partition-placement-admission-decision.js';
import {
  OperationType,
  ReplicaStatus,
  WORKFLOW_STEP_TO_STATUS,
} from '../../src/rebalancer/replica-operation-progress.js';
import {
  buildFoundingAdmissionStatement,
  buildPlacementAdmissionStatement,
  buildRuntimeServiceAdmissionStatement,
  canonicalPlacementStatement,
} from '../../src/rebalancer/replica-placement-owner-admission-statement.js';
import {
  PLACEMENT_CLASS,
  PLACEMENT_COPY_CAPACITY,
  PLACEMENT_OUTCOME,
  PLACEMENT_REFUSAL,
  PLACEMENT_RUNTIME_SERVICE_CAPACITY,
  PLACEMENT_TRANSITION_KIND,
} from '../../src/rebalancer/replica-placement-owner-constants.js';

const NODES = Object.freeze(['node-a', 'node-b', 'node-c', 'node-d']);
const FORMATION_LATCH_EPOCH = 5;
const MEMBERSHIP_EPOCH = 9;
const PROPOSED_AT_MS = 1_700_000_000_000;
const NUM_RUNS = 20;

const LEDGER_DB_IMAGE = (() => {
  const db = new Database(':memory:');
  db.exec(generateCreateTableSQL(REPLICA_OPERATIONS_SCHEMA));
  for (const indexSql of generateCreateIndexSQL(REPLICA_OPERATIONS_SCHEMA)) {
    db.exec(indexSql);
  }
  const image = db.serialize();
  db.close();
  return image;
})();

function openLedgerDb() {
  return new Database(LEDGER_DB_IMAGE);
}

function admit(db, statement, index) {
  return decidePlacementAdmission(db, {
    command: {
      entryId: `prop-entry-${index}`,
      partitionId: LEDGER_PARTITION_ID,
      proposedAt: PROPOSED_AT_MS + index,
    },
    statement,
    index,
  });
}

function stepRow(db, operationId, step) {
  const status = step === WORKFLOW_STEP.FAILED ?
    ReplicaStatus.FAILED :
    WORKFLOW_STEP_TO_STATUS[step];
  db.prepare(
    'UPDATE replica_operations SET workflow_step = ?, status = ? ' +
      'WHERE operation_id = ?',
  ).run(step, status, operationId);
}

function buildRuntimeStatementWithLimit({
  serviceId,
  targetNodeId,
  replicaId,
  type = OperationType.ADD,
  sourceReplicaId = null,
  kTgt = PLACEMENT_RUNTIME_SERVICE_CAPACITY.K_TGT,
}) {
  const base = buildRuntimeServiceAdmissionStatement({
    serviceId,
    sourceNodeId: NODES[0],
    formationLatchEpoch: FORMATION_LATCH_EPOCH,
    membershipPublicationEpoch: null,
    positions: {ledgerAppliedIndex: 1},
    move: {
      type,
      targetNodeId,
      replicaId,
      sourceReplicaId,
      copySourceNodeId: null,
      targetNodeBootIncarnation: null,
      targetNodeStorageIncarnation: null,
    },
  });
  if (kTgt === base.kTgt) {
    return base;
  }
  const customized = canonicalPlacementStatement({...base, kTgt});
  return customized.statement;
}

test('Canonical Layer 3 placement admission capacity invariants', async (t) => {
  await t.test(
    'partition copy admission strictly enforces kSrcForClass and kTgt',
    async (t) => {
      fc.assert(
        fc.property(
          fc.integer({min: 2, max: 6}),
          fc.integer({min: 1, max: 4}),
          fc.boolean(),
          fc.array(
            fc.record({
              sourceIdx: fc.integer({min: 0, max: NODES.length - 1}),
              targetIdx: fc.integer({min: 0, max: NODES.length - 1}),
              isReplace: fc.boolean(),
              isRepair: fc.boolean(),
            }),
            {minLength: 4, maxLength: 20},
          ),
          (kSrc, kTgt, repairWaiting, requests) => {
            const db = openLedgerDb();
            try {
              const sourceCounts = new Map(NODES.map((n) => [n, 0]));
              const targetCounts = new Map(NODES.map((n) => [n, 0]));
              let logIndex = 1;

              for (const [idx, req] of requests.entries()) {
                const source = NODES[req.sourceIdx];
                const target = NODES[(req.targetIdx === req.sourceIdx ?
                  (req.targetIdx + 1) % NODES.length :
                  req.targetIdx)];
                const partitionId = `user-p${idx + 1}`;
                const moveType = req.isReplace ?
                  OperationType.REPLACE :
                  OperationType.ADD;
                const statement = buildPlacementAdmissionStatement(
                  {
                    partitionId,
                    placementClass: PLACEMENT_CLASS.USER,
                    repair: req.isRepair,
                    move: {
                      type: moveType,
                      targetNodeId: target,
                      copySourceNodeId: source,
                      sourceReplicaId: req.isReplace ? `${partitionId}-r0` : null,
                    },
                  },
                  {
                    sourceNodeId: source,
                    repairWaitingSourceNodeIds: repairWaiting ?
                      new Set([source]) :
                      new Set(),
                    formationLatchEpoch: FORMATION_LATCH_EPOCH,
                    membershipPublicationEpoch: MEMBERSHIP_EPOCH,
                    positions: {ledgerAppliedIndex: logIndex},
                    kSrc,
                    kTgt,
                  },
                );

                const expectedSrcLimit =
                  !req.isRepair && repairWaiting ? kSrc - 1 : kSrc;
                const srcOcc = sourceCounts.get(source);
                const tgtOcc = targetCounts.get(target);
                const {result} = admit(db, statement, logIndex++);

                if (srcOcc >= expectedSrcLimit) {
                  if (
                    result.outcome !== PLACEMENT_OUTCOME.REFUSED ||
                    result.reason !== PLACEMENT_REFUSAL.SOURCE_AT_CAPACITY ||
                    result.occupancy.sourceOccupancy !== srcOcc ||
                    result.occupancy.sourceLimit !== expectedSrcLimit
                  ) {
                    return false;
                  }
                } else if (tgtOcc >= kTgt) {
                  if (
                    result.outcome !== PLACEMENT_OUTCOME.REFUSED ||
                    result.reason !== PLACEMENT_REFUSAL.TARGET_AT_CAPACITY ||
                    result.occupancy.targetOccupancy !== tgtOcc ||
                    result.occupancy.targetLimit !== kTgt
                  ) {
                    return false;
                  }
                } else {
                  if (result.outcome !== PLACEMENT_OUTCOME.ADMITTED) {
                    return false;
                  }
                  sourceCounts.set(source, srcOcc + 1);
                  targetCounts.set(target, tgtOcc + 1);
                }
              }
              return true;
            } finally {
              db.close();
            }
          },
        ),
        {numRuns: NUM_RUNS},
      );
      t.pass('kSrc / kSrcForClass / kTgt invariants hold across all trials');
    },
  );

  await t.test(
    'runtime-service activations enforce per-target RUNTIME_TARGET_AT_CAPACITY ' +
      'and release capacity on terminal completion',
    async (t) => {
      fc.assert(
        fc.property(
          fc.integer({min: 1, max: 4}),
          fc.array(
            fc.record({
              targetIdx: fc.integer({min: 0, max: NODES.length - 1}),
              isReplace: fc.boolean(),
            }),
            {minLength: 4, maxLength: 20},
          ),
          (kRuntimeTgt, requests) => {
            const db = openLedgerDb();
            try {
              const targetActiveOps = new Map(NODES.map((n) => [n, []]));
              let logIndex = 1;

              for (const [idx, req] of requests.entries()) {
                const target = NODES[req.targetIdx];
                const serviceId = `rt-svc-${idx + 1}`;
                const type = req.isReplace ?
                  OperationType.REPLACE :
                  OperationType.ADD;
                const statement = buildRuntimeStatementWithLimit({
                  serviceId,
                  targetNodeId: target,
                  replicaId: `${serviceId}-r1`,
                  type,
                  sourceReplicaId: req.isReplace ? `${serviceId}-r0` : null,
                  kTgt: kRuntimeTgt,
                });
                const activeOnTarget = targetActiveOps.get(target);
                const {result} = admit(db, statement, logIndex++);

                if (activeOnTarget.length >= kRuntimeTgt) {
                  if (
                    result.outcome !== PLACEMENT_OUTCOME.REFUSED ||
                    result.reason !==
                      PLACEMENT_REFUSAL.RUNTIME_TARGET_AT_CAPACITY ||
                    result.occupancy.targetOccupancy !== activeOnTarget.length ||
                    result.occupancy.targetLimit !== kRuntimeTgt
                  ) {
                    return false;
                  }
                  // Completing the oldest activation on this target frees a slot.
                  const freed = activeOnTarget.shift();
                  stepRow(
                    db,
                    freed.operationId,
                    freed.type === OperationType.REPLACE ?
                      WORKFLOW_STEP.REMOVED :
                      WORKFLOW_STEP.ACTIVE,
                  );
                  const retry = admit(db, statement, logIndex++);
                  if (retry.result.outcome !== PLACEMENT_OUTCOME.ADMITTED) {
                    return false;
                  }
                  activeOnTarget.push({
                    operationId: retry.result.operationIds[0],
                    type,
                  });
                } else {
                  if (result.outcome !== PLACEMENT_OUTCOME.ADMITTED) {
                    return false;
                  }
                  activeOnTarget.push({
                    operationId: result.operationIds[0],
                    type,
                  });
                }
              }
              return true;
            } finally {
              db.close();
            }
          },
        ),
        {numRuns: NUM_RUNS},
      );
      t.pass('per-target runtime-service activation bounds hold across all trials');
    },
  );

  await t.test(
    'partition copies and runtime-service activations are mutually isolated; ' +
      'FOUND and REMOVE are never blocked',
    async (t) => {
      fc.assert(
        fc.property(
          fc.integer({min: 1, max: PLACEMENT_COPY_CAPACITY.K_TGT}),
          fc.integer({min: 1, max: PLACEMENT_RUNTIME_SERVICE_CAPACITY.K_TGT}),
          fc.integer({min: 0, max: NODES.length - 1}),
          (partitionCopyCount, runtimeCount, targetIdx) => {
            const db = openLedgerDb();
            try {
              const target = NODES[targetIdx];
              const source = NODES[(targetIdx + 1) % NODES.length];
              const altSource = NODES[(targetIdx + 2) % NODES.length];
              let logIndex = 1;

              // Fill up to K_TGT partition copies on target + extra copies on other nodes.
              for (let i = 0; i < partitionCopyCount; i += 1) {
                const stmt = buildPlacementAdmissionStatement(
                  {
                    partitionId: `copy-t-${i}`,
                    placementClass: PLACEMENT_CLASS.USER,
                    repair: false,
                    move: {
                      type: OperationType.ADD,
                      targetNodeId: target,
                      copySourceNodeId: source,
                    },
                  },
                  {
                    sourceNodeId: source,
                    repairWaitingSourceNodeIds: new Set(),
                    formationLatchEpoch: FORMATION_LATCH_EPOCH,
                    membershipPublicationEpoch: MEMBERSHIP_EPOCH,
                    positions: {ledgerAppliedIndex: logIndex},
                    kSrc: PLACEMENT_COPY_CAPACITY.K_SRC,
                    kTgt: PLACEMENT_COPY_CAPACITY.K_TGT,
                  },
                );
                if (admit(db, stmt, logIndex++).result.outcome !== PLACEMENT_OUTCOME.ADMITTED) {
                  return false;
                }
              }

              // Add 12 more partition copies on other targets (total > 10) to prove no global cap.
              for (let i = 0; i < 12; i += 1) {
                const otherSource = NODES[i % NODES.length];
                const otherTarget = NODES[(i + 1) % NODES.length];
                if (otherSource === source || otherTarget === target) continue;
                const stmt = buildPlacementAdmissionStatement(
                  {
                    partitionId: `copy-other-${i}`,
                    placementClass: PLACEMENT_CLASS.USER,
                    repair: false,
                    move: {
                      type: OperationType.ADD,
                      targetNodeId: otherTarget,
                      copySourceNodeId: otherSource,
                    },
                  },
                  {
                    sourceNodeId: otherSource,
                    repairWaitingSourceNodeIds: new Set(),
                    formationLatchEpoch: FORMATION_LATCH_EPOCH,
                    membershipPublicationEpoch: MEMBERSHIP_EPOCH,
                    positions: {ledgerAppliedIndex: logIndex},
                    kSrc: PLACEMENT_COPY_CAPACITY.K_SRC,
                    kTgt: PLACEMENT_COPY_CAPACITY.K_TGT,
                  },
                );
                admit(db, stmt, logIndex++);
              }

              // Runtime activations on the same target still get their full independent K_TGT.
              for (let i = 0; i < runtimeCount; i += 1) {
                const rtStmt = buildRuntimeStatementWithLimit({
                  serviceId: `iso-rt-${i}`,
                  targetNodeId: target,
                  replicaId: `iso-rt-${i}-r1`,
                });
                if (admit(db, rtStmt, logIndex++).result.outcome !== PLACEMENT_OUTCOME.ADMITTED) {
                  return false;
                }
              }

              // Remaining partition copy slots on target are completely unaffected by runtimeCount.
              const remainingCopySlots =
                PLACEMENT_COPY_CAPACITY.K_TGT - partitionCopyCount;
              for (let i = 0; i < remainingCopySlots; i += 1) {
                const extraCopy = buildPlacementAdmissionStatement(
                  {
                    partitionId: `copy-rem-${i}`,
                    placementClass: PLACEMENT_CLASS.USER,
                    repair: false,
                    move: {
                      type: OperationType.ADD,
                      targetNodeId: target,
                      copySourceNodeId: altSource,
                    },
                  },
                  {
                    sourceNodeId: altSource,
                    repairWaitingSourceNodeIds: new Set(),
                    formationLatchEpoch: FORMATION_LATCH_EPOCH,
                    membershipPublicationEpoch: MEMBERSHIP_EPOCH,
                    positions: {ledgerAppliedIndex: logIndex},
                    kSrc: PLACEMENT_COPY_CAPACITY.K_SRC,
                    kTgt: PLACEMENT_COPY_CAPACITY.K_TGT,
                  },
                );
                const extraAdmit = admit(db, extraCopy, logIndex++);
                if (extraAdmit.result.outcome !== PLACEMENT_OUTCOME.ADMITTED) {
                  return false;
                }
              }

              // Saturate runtime activations on target as well.
              for (let i = runtimeCount; i < PLACEMENT_RUNTIME_SERVICE_CAPACITY.K_TGT; i += 1) {
                const rtFill = buildRuntimeStatementWithLimit({
                  serviceId: `iso-rt-fill-${i}`,
                  targetNodeId: target,
                  replicaId: `iso-rt-fill-${i}-r1`,
                });
                if (admit(db, rtFill, logIndex++).result.outcome !== PLACEMENT_OUTCOME.ADMITTED) {
                  return false;
                }
              }

              // Even with BOTH partition copy K_TGT and runtime K_TGT saturated on target:
              // 1) KIND.FOUND is admitted.
              const foundStmt = buildFoundingAdmissionStatement({
                partitionId: 'found-saturated-p1',
                placementClass: PLACEMENT_CLASS.USER,
                foundingIntentId: 'intent-found-saturated',
                targetNodeIds: [target, source, altSource],
                sourceNodeId: source,
                formationLatchEpoch: FORMATION_LATCH_EPOCH,
                positions: {ledgerAppliedIndex: logIndex},
              });
              if (admit(db, foundStmt, logIndex++).result.outcome !== PLACEMENT_OUTCOME.ADMITTED) {
                return false;
              }

              // 2) Partition REMOVE targeting saturated target is admitted.
              const partRemove = buildPlacementAdmissionStatement(
                {
                  partitionId: 'remove-part-p1',
                  placementClass: PLACEMENT_CLASS.USER,
                  repair: false,
                  move: {
                    type: OperationType.REMOVE,
                    targetNodeId: target,
                    replicaId: 'remove-part-p1-r1',
                    voterRetirement: {nodeBootIncarnation: 1, replicaCreatedAt: 100},
                  },
                },
                {
                  sourceNodeId: source,
                  repairWaitingSourceNodeIds: new Set(),
                  formationLatchEpoch: FORMATION_LATCH_EPOCH,
                  membershipPublicationEpoch: MEMBERSHIP_EPOCH,
                  positions: {ledgerAppliedIndex: logIndex},
                  kSrc: PLACEMENT_COPY_CAPACITY.K_SRC,
                  kTgt: PLACEMENT_COPY_CAPACITY.K_TGT,
                },
              );
              if (admit(db, partRemove, logIndex++).result.outcome !== PLACEMENT_OUTCOME.ADMITTED) {
                return false;
              }

              // 3) Runtime-service REMOVE targeting saturated target is admitted.
              const rtRemove = canonicalPlacementStatement({
                transitionKind: PLACEMENT_TRANSITION_KIND.RUNTIME_SERVICE,
                entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
                entityId: 'remove-rt-svc',
                partitionId: 'remove-rt-svc',
                placementClass: PLACEMENT_CLASS.SYSTEM,
                repair: false,
                kSrc: PLACEMENT_COPY_CAPACITY.K_SRC,
                kTgt: PLACEMENT_RUNTIME_SERVICE_CAPACITY.K_TGT,
                kSrcForClass: PLACEMENT_COPY_CAPACITY.K_SRC,
                dispatchHold: null,
                formationLatchEpoch: FORMATION_LATCH_EPOCH,
                foundingIntentId: null,
                sourceNodeId: source,
                membershipPublicationEpoch: null,
                positions: {ledgerAppliedIndex: logIndex},
                moves: [{
                  type: OperationType.REMOVE,
                  targetNodeId: target,
                  replicaId: 'remove-rt-svc-r1',
                  sourceReplicaId: null,
                  copySourceNodeId: null,
                  targetNodeBootIncarnation: null,
                  targetNodeStorageIncarnation: null,
                }],
              }).statement;
              return admit(db, rtRemove, logIndex++).result.outcome ===
                PLACEMENT_OUTCOME.ADMITTED;
            } finally {
              db.close();
            }
          },
        ),
        {numRuns: NUM_RUNS},
      );
      t.pass('isolation, FOUND exemption, and REMOVE exemption hold across all trials');
    },
  );
});
