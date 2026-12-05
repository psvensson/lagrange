import {test} from '../../src/test-helpers/tap.js';
import {OWNER_CONTRACT_STATE} from '../../src/control-plane/owner-contract-outcome.js';
import {requestPlacementAdmission} from '../../src/partition/partition-placement-admission.js';
import {CancellationToken} from '../../src/query/cancellation-token.js';
import {createTimeoutBudget} from '../../src/control-plane/timeout-budget.js';
import {WORKFLOW_STEP} from '../../src/constants/workflow.js';
import {OPERATION_METADATA_KEY} from '../../src/rebalancer/replica-operation-progress.js';
import {buildRejectedProposedWriteAnswer} from '../../src/partition/partition-write-kernel.js';
import {
  LEDGER_PARTITION_ID, NODE, admitOnLeader, commitLedgerStatement, ledgerRows,
  onLedgerLeader, placementStatement, stepLedgerRow,
} from '../partition/placement-admission-fixture.js';
import {
  attachAutoCommitLoop, createCoordinatorWithLedger, createRemoteLedgerCoordinator,
  ledgerLeaderTransport,
} from '../partition/placement-create-with-ledger-fixture.js';
import {PLACEMENT_OUTCOME, PLACEMENT_REFUSAL} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {FOUNDING_STATE} from '../../src/partition/partition-placement-admission-decision.js';
import {
  createGateway, createService, createSchemaWireClient, createServeRefreshFixture,
} from './schema-provisioning-job-test-support.js';
import {
  GCP_TIMEOUT_ELAPSED_MS, REQUIRED_ROUTABLE_REPLICAS, SPLIT_TARGETS, foundFurtherGeneration,
  heldFounders, liveFounders, probeSplitChild, reapHeldFounders, resubmitFound, resultOfAnswer,
  retrySplitChildProvisioning, withHeldSplitChild,
} from './held-split-child-fixture.js';

// The coordinator is not the ledger leader: it routes PLACEMENT_ADMIT to the
// leader's published endpoint through the canonical delivery port.
function remoteCoordinator(leader, answer) {
  return createRemoteLedgerCoordinator(leader, ledgerLeaderTransport(leader, answer));
}

function recordNativeDispatch(engine, coordinator, initialNodeIds = []) {
  const dispatched = [];
  engine.rebalanceCoordinator = coordinator;
  coordinator.workflowOwner = {
    async executeOperation(operation) {
      dispatched.push(operation);
      return {success: true};
    },
  };
  engine.getRoutablePartitionServiceNodeIds = () => [
    ...initialNodeIds, ...dispatched.map(({targetNodeId}) => targetNodeId),
  ];
  engine.waitForPartitionServiceMetadata = async () => {};
  engine.waitForMinimumRoutableReplicaMetadata = async () => {};
  engine.waitForRoutablePartitionServiceCount = async () => {};
  engine.waitForPartitionLeaderService = async () => {};
  return dispatched;
}

for (const caseName of ['lost', 'refused', 'malformed', 'invalid', 'refused-lost']) {
  test(`schema job settles native FOUND from ledger evidence (${caseName})`, (t) =>
    onLedgerLeader(async (leader, proposed) => {
      const stop = attachAutoCommitLoop(leader, proposed);
      try {
        const gateway = createGateway();
        const {clock, cache, engine, readiness} = createServeRefreshFixture(t, gateway);
        await readiness.readServeEligibility();
        const messages = [];
        const coordinator = await remoteCoordinator(leader, async (_address, message) => {
          if (message.body?.transitionKind !== 'FOUND') {
            return requestPlacementAdmission(leader, message);
          }
          messages.push({entryId: message.entryId, body: message.body});
          if (caseName === 'invalid') {
            return requestPlacementAdmission(leader, {...message,
              body: {...message.body, moves: []}});
          }
          if ((caseName === 'refused' || caseName === 'refused-lost') &&
              messages.length === 1) {
            await requestPlacementAdmission(leader, {entryId: 'other-founder',
              body: {...message.body, foundingIntentId: 'different-job'}});
          }
          const native = await requestPlacementAdmission(leader, message);
          if (caseName === 'malformed' && messages.length === 1) return {};
          return (caseName === 'lost' || caseName === 'refused-lost') &&
            messages.length === 1 ? buildRejectedProposedWriteAnswer(new Error('ambiguous native reply'), {
              partitionId: LEDGER_PARTITION_ID, entryId: message.entryId,
            }) : native;
        });
        const dispatched = recordNativeDispatch(engine, coordinator);
        const service = createService(gateway, [], {
          systemCache: cache, now: () => clock.now,
          schemaProvisioningRetrySetTimeoutFn: clock.setTimeout,
          schemaProvisioningRetryClearTimeoutFn: clock.clearTimeout,
          partitionProvisioner: (context) => engine.provisionInitialTablePartition(context),
        });
        const query = createSchemaWireClient(t, service, gateway, engine);
        const first = await query();
        const key = `schema_operations:${first.outcome.jobId}`;
        t.equal(messages.length, 1);
        t.equal(messages[0]?.body.foundingIntentId,
          `${first.outcome.jobId}:${messages[0]?.body.partitionId}`,
          'SQL CREATE names its actual durable schema job');
        t.equal(dispatched.length, 0);
        if (['lost', 'malformed', 'refused-lost'].includes(caseName)) {
          const firstRows = ledgerRows(leader);
          t.equal(firstRows.length, 3);
          t.equal(gateway.rows.get(key)?.status, 'PENDING');
          t.equal(first.outcome.contractState, OWNER_CONTRACT_STATE.PENDING);
          const second = await query();
          t.equal(second.outcome.jobId, first.outcome.jobId);
          if (caseName === 'refused-lost') {
            // Another job's founders are live: the ledger owner answers founded and this job's
            // intent cannot adopt them, so the retry defers before sending a FOUND the ledger
            // would refuse. The job waits (PENDING, retry), it is not failed.
            t.equal(gateway.rows.get(key)?.status, 'PENDING');
            t.equal(second.outcome.contractState, OWNER_CONTRACT_STATE.DEFERRED);
            t.equal(second.outcome.nextAction, 'retry');
            t.match(JSON.stringify(second.outcome), /ALREADY_FOUNDED/,
              'the probe\'s deferral reached the job executor');
            t.same(messages, [messages[0]], 'no FOUND is sent against another job\'s live founders');
            t.same(dispatched, []);
          } else {
            t.equal(gateway.rows.get(key)?.status, 'SUCCEEDED');
            t.same(messages, [messages[0], messages[0]], 'real router redelivers the same command');
            t.same(dispatched.map(({operationId}) => operationId).sort(),
              firstRows.map(({operation_id: operationId}) => operationId).sort());
          }
        } else if (caseName === 'refused') {
          await expectJobDefersAgainstForeignFounders(t,
            {gateway, key, first, query, messages, dispatched});
        } else {
          t.equal(gateway.rows.get(key)?.status, 'FAILED');
          if (caseName === 'invalid') t.same(ledgerRows(leader), []);
          const second = await query();
          t.equal(second.outcome.jobId, first.outcome.jobId);
          t.equal(gateway.rows.get(key)?.status, 'FAILED');
          t.equal(messages.length, 1, 'committed or malformed refusal starts no new attempt');
        }
      } finally {
        await stop();
      }
    }));
}

// Another job's founders committed just before this job's FOUND: the ledger refuses (founded, not
// adoptable by this intent). The job defers and sends no further FOUND; it is not failed.
async function expectJobDefersAgainstForeignFounders(
  t, {gateway, key, first, query, messages, dispatched},
) {
  t.equal(gateway.rows.get(key)?.status, 'PENDING');
  const second = await query();
  t.equal(second.outcome.jobId, first.outcome.jobId);
  t.equal(gateway.rows.get(key)?.status, 'PENDING');
  t.equal(second.outcome.contractState, OWNER_CONTRACT_STATE.DEFERRED);
  t.equal(second.outcome.nextAction, 'retry');
  t.match(JSON.stringify(second.outcome), /ALREADY_FOUNDED/,
    'the probe\'s deferral reached the job executor');
  t.equal(messages.length, 1, 'no FOUND is sent against another job\'s live founders');
  t.same(dispatched, []);
}

for (const replay of [false, true]) {
  test(`discovered expansion fences a fresh ADD and keeps an exact replay (${replay})`, (t) =>
    onLedgerLeader(async (leader, proposed) => {
      const stop = attachAutoCommitLoop(leader, proposed);
      try {
        const {clock, state, readiness, engine} = createServeRefreshFixture(t, createGateway());
        state.nodes[1].ready_lease_expires_at = 1100;
        await readiness.readServeEligibility();
        const messages = [];
        const coordinator = await remoteCoordinator(leader, async (_address, message) => {
          const answer = await requestPlacementAdmission(leader, message);
          if (message.body?.transitionKind === 'PLACEMENT') {
            messages.push({entryId: message.entryId, body: message.body});
            if (replay && messages.length === 1) {
              return buildRejectedProposedWriteAnswer(new Error('lost native child reply'), {
                partitionId: LEDGER_PARTITION_ID, entryId: message.entryId,
              });
            }
          }
          return answer;
        });
        const dispatched = recordNativeDispatch(engine, coordinator, ['serve-a']);
        const armed = [];
        coordinator.armCoordinatorCreatedOperationProgress = async (operation) => {
          armed.push(operation.operationId);
        };
        const partitionId = 'schema-expand-p1';
        const schemaJobId = 'schema-job-expand';
        let existing;
        if (replay) {
          await t.rejects(engine.provisionInitialTablePartition({
            partitionId, schemaJobId, replicaCount: 2,
          }));
          [existing] = ledgerRows(leader);
          t.ok(existing, 'the ambiguous reply hides a genuinely committed ADD');
          t.same(dispatched, []);
        }
        const result = await engine.provisionInitialTablePartition({
          partitionId, schemaJobId, replicaCount: 2,
          async assertProvisioningOwnership() {
            clock.now = 1200;
          },
        }).then(() => null, (error) => error);
        const rows = ledgerRows(leader);
        if (replay) {
          t.equal(result, null, 'the exact durable child remains available to its own custody');
          t.same(rows.map(({operation_id: operationId}) => operationId), [existing?.operation_id]);
          t.same(armed, [existing?.operation_id], 'exact replay rearms its native operation owner');
          t.same(dispatched, [], 'Query cannot dispatch without its own topology hold');
          t.same(messages, [messages[0], messages[0]], 'an exact retained ADD bypasses the fresh guard');
        } else {
          t.equal(result?.code, 'TABLE_PARTITION_PROVISIONING_RETRYABLE');
          t.same(rows, [], 'no CREATE is submitted for a newly stale target');
          t.same(dispatched, []);
        }
      } finally {
        await stop();
      }
    }));
}

async function seedLedgerBlocker(leader, proposed) {
  const entry = await admitOnLeader(leader, proposed, 'found-ledger-blocker',
    placementStatement({partitionId: LEDGER_PARTITION_ID, target: NODE.D}));
  return entry.answer.placementResult.operationIds[0];
}

for (const replyLost of [false, true]) {
  test(`committed transient FOUND needs a newer ledger commit (lost: ${replyLost})`, (t) =>
    onLedgerLeader(async (leader, proposed) => {
      const blocker = await seedLedgerBlocker(leader, proposed);
      const stop = attachAutoCommitLoop(leader, proposed);
      try {
        const gateway = createGateway();
        const {clock, cache, engine, readiness} = createServeRefreshFixture(t, gateway);
        await readiness.readServeEligibility();
        const sent = [];
        const coordinator = await remoteCoordinator(leader, async (_address, message) => {
          const answer = await requestPlacementAdmission(leader, message);
          if (message.body?.transitionKind !== 'FOUND') return answer;
          sent.push(message.entryId);
          if (replyLost && sent.length === 1) {
            return buildRejectedProposedWriteAnswer(new Error('lost transient reply'),
              {partitionId: LEDGER_PARTITION_ID, entryId: message.entryId});
          }
          return answer;
        });
        recordNativeDispatch(engine, coordinator);
        const service = createService(gateway, [], {
          systemCache: cache, now: () => clock.now,
          schemaProvisioningRetrySetTimeoutFn: clock.setTimeout,
          schemaProvisioningRetryClearTimeoutFn: clock.clearTimeout,
          partitionProvisioner: (context) => engine.provisionInitialTablePartition(context),
        });
        const query = createSchemaWireClient(t, service, gateway, engine);
        const first = await query();
        const key = `schema_operations:${first.outcome.jobId}`;
        t.equal(gateway.rows.get(key)?.status, 'PENDING');
        await query();
        t.equal(gateway.rows.get(key)?.status, 'PENDING');
        t.same(sent, [sent[0], sent[0]], 'same bytes may be read back while blocked');
        let retainedEntryId = sent[0];
        if (replyLost) {
          t.equal(stepLedgerRow(leader, blocker, WORKFLOW_STEP.SYNCING), null);
          await query();
          t.equal(gateway.rows.get(key)?.status, 'PENDING', 'a newer commit can still refuse');
          t.equal(sent[2], retainedEntryId);
          t.ok(sent[3] && sent[3] !== retainedEntryId);
          retainedEntryId = sent[3];
          await query();
          t.equal(sent[4], retainedEntryId, 'the new refusal waits without a self-retry loop');
        }
        const beforeClearing = sent.length;
        t.equal(stepLedgerRow(leader, blocker, WORKFLOW_STEP.ACTIVE), null);
        const settled = await query();
        t.equal(settled.outcome.jobId, first.outcome.jobId);
        t.equal(gateway.rows.get(key)?.status, 'SUCCEEDED');
        t.equal(sent[beforeClearing], retainedEntryId, 'the old committed refusal is read first');
        t.ok(sent[beforeClearing + 1] && sent[beforeClearing + 1] !== retainedEntryId,
          'the newer ledger commit permits one fresh entry');
        t.equal(sent.length, beforeClearing + 2);
      } finally {
        await stop();
      }
    }));
}

for (const stopReason of ['deadline', 'cancel']) {
  test(`fresh FOUND rechecks ${stopReason} after retained refusal resolution`, (t) =>
    onLedgerLeader(async (leader, proposed) => {
      const blocker = await seedLedgerBlocker(leader, proposed);
      const stop = attachAutoCommitLoop(leader, proposed);
      try {
        const {clock, engine, readiness} = createServeRefreshFixture(t, createGateway());
        await readiness.readServeEligibility();
        engine.nowFn = () => clock.now;
        const sent = [];
        const cancellationToken = new CancellationToken();
        const budget = createTimeoutBudget({configuredBudgetMs: 100, now: engine.nowFn});
        const coordinator = await remoteCoordinator(leader, async (_address, message) => {
          const answer = await requestPlacementAdmission(leader, message);
          if (message.body?.transitionKind !== 'FOUND') return answer;
          sent.push(message.entryId);
          if (sent.length === 1) {
            return buildRejectedProposedWriteAnswer(new Error('initial reply lost'),
              {partitionId: LEDGER_PARTITION_ID, entryId: message.entryId});
          }
          if (stopReason === 'deadline') clock.now = budget.deadlineMs;
          else cancellationToken.cancel('founding cancelled during retained resolution');
          return answer;
        });
        const dispatched = recordNativeDispatch(engine, coordinator);
        const context = {partitionId: 'found-expiry-p1', schemaJobId: 'found-expiry-job', replicaCount: 3};
        await t.rejects(engine.provisionInitialTablePartition(context));
        t.equal(stepLedgerRow(leader, blocker, WORKFLOW_STEP.ACTIVE), null);
        await t.rejects(engine.provisionInitialTablePartition({
          ...context, timeoutBudget: budget, cancellationToken,
        }), stopReason === 'deadline' ? {code: 'TIMEOUT'} :
          {message: 'founding cancelled during retained resolution'});
        t.same(sent, [sent[0], sent[0]]);
        t.same(ledgerRows(leader).map(({operation_id: id}) => id), [blocker]);
        t.same(dispatched, []);
      } finally {
        await stop();
      }
    }));
}

function movePlacementProofToLaterStep(leader, rows, t) {
  for (const row of rows) {
    const steps = JSON.parse(row.steps_history);
    const key = OPERATION_METADATA_KEY.PLACEMENT_ADMISSION;
    steps.push({step: WORKFLOW_STEP.CREATING, [key]: steps[0][key]});
    delete steps[0][key];
    t.equal(commitLedgerStatement(leader, `move-proof-${row.operation_id}`,
      'UPDATE replica_operations SET steps_history = ? WHERE operation_id = ?',
      [JSON.stringify(steps), row.operation_id]), null);
  }
}

for (const caseName of [
  'same', 'unproved', 'mixed', 'incomplete', 'late-origin', 'late-materialization',
]) {
  test(`ALREADY_FOUNDED requires a complete exact founder cohort (${caseName})`, (t) =>
    onLedgerLeader(async (leader, proposed) => {
      const stop = attachAutoCommitLoop(leader, proposed);
      try {
        const {engine} = createServeRefreshFixture(t, createGateway());
        engine.rebalanceCoordinator = createCoordinatorWithLedger(leader);
        const input = {partitionId: 'proof-found-p1', targetNodeIds: ['serve-a', 'serve-b', 'serve-c'],
          context: {schemaJobId: 'proof-founder-job'}};
        const first = await engine.tryProvisionFoundingSetViaPlacementAdmission(input);
        const rows = ledgerRows(leader);
        t.equal(rows.length, 3);
        if (caseName === 'unproved' || caseName === 'mixed') {
          for (const row of caseName === 'mixed' ? rows.slice(1, 2) : rows) {
            const steps = JSON.parse(row.steps_history);
            if (caseName === 'unproved') {
              delete steps[0][OPERATION_METADATA_KEY.PLACEMENT_ADMISSION];
            } else {
              steps[0][OPERATION_METADATA_KEY.PLACEMENT_ADMISSION].foundingIntentId =
                'foreign-founder-job:proof-found-p1';
            }
            t.equal(commitLedgerStatement(leader, `record-${row.operation_id}`,
              'UPDATE replica_operations SET steps_history = ? WHERE operation_id = ?',
              [JSON.stringify(steps), row.operation_id]), null);
          }
        }
        if (caseName === 'incomplete') {
          t.equal(stepLedgerRow(leader, rows[2].operation_id, WORKFLOW_STEP.FAILED), null);
        }
        if (caseName === 'late-origin') {
          movePlacementProofToLaterStep(leader, rows, t);
        } else if (caseName === 'late-materialization') {
          const coordinator = engine.rebalanceCoordinator;
          const read = coordinator.materializePlacementAdmittedOperations.bind(coordinator);
          coordinator.materializePlacementAdmittedOperations = (options) => {
            movePlacementProofToLaterStep(leader, rows, t);
            return read(options);
          };
        }
        if (caseName === 'same') {
          engine.rebalanceCoordinator = createCoordinatorWithLedger(leader);
        }
        const adoption = engine.tryProvisionFoundingSetViaPlacementAdmission(input);
        if (caseName === 'same') {
          const result = await adoption;
          t.same(result.operations.map(({operationId}) => operationId),
            first.operations.map(({operationId}) => operationId));
          t.same(result.createdOperations, []);
        } else {
          await t.rejects(adoption, {code: 'ALREADY_FOUNDED'});
        }
        t.equal(ledgerRows(leader).length, 3, 'existing founders always block duplicates');
      } finally {
        await stop();
      }
    }));
}

for (const caller of ['split', 'merge', 'missing-owner', 'missing-host']) {
  test(`FOUND uses the durable workflow and hosting owner (${caller})`, (t) =>
    onLedgerLeader(async (leader, proposed) => {
      const stop = attachAutoCommitLoop(leader, proposed);
      try {
        const {engine} = createServeRefreshFixture(t, createGateway());
        const coordinator = createCoordinatorWithLedger(leader);
        engine.rebalanceCoordinator = coordinator;
        const partitionId = 'workflow-child-p2';
        const partitionWorkflowId = `${caller}-tbl-users-v2`;
        if (caller === 'missing-host') coordinator.nodeId = '';
        const execution = engine.tryProvisionFoundingSetViaPlacementAdmission({
          partitionId, targetNodeIds: ['serve-a', 'serve-b'],
          context: caller === 'missing-owner' ? {} : {partitionWorkflowId},
        });
        if (caller.startsWith('missing')) {
          await t.rejects(execution, {code: 'PLACEMENT_FOUND_IDENTITY_REQUIRED'});
          t.same(ledgerRows(leader), []);
        } else {
          const result = await execution;
          t.equal(result.provisioned, true);
          const rows = ledgerRows(leader);
          t.equal(rows.length, 2);
          for (const row of rows) {
            const [created] = JSON.parse(row.steps_history);
            t.equal(created.placementAdmission.foundingIntentId,
              `${partitionWorkflowId}:${partitionId}`);
            t.equal(row.source_node_id, coordinator.nodeId);
          }
        }
      } finally {
        await stop();
      }
    }));
}

test('readProvisioningTargetAdmission re-probes once immediately on ' +
  'readiness_planning_identity_changed and fails closed otherwise', async (t) => {
  const {engine} = createServeRefreshFixture(t, createGateway());
  const nowMs = 10_000;
  engine.nowFn = () => nowMs;
  const responses = [
    {allowed: false, rejection: {blockingReasons: ['readiness_planning_identity_changed']}},
    {allowed: true, rejection: null},
  ];
  let probeCalls = 0;
  engine.probeProvisioningTargetAdmissionOnce = async () => {
    probeCalls += 1;
    return responses[probeCalls - 1];
  };
  const settled = await engine.readProvisioningTargetAdmission({
    partitionId: 'tbl-events-p1',
    targetNodeId: 'serve-a',
    timeoutBudget: createTimeoutBudget({configuredBudgetMs: 100, now: () => nowMs}),
  });
  t.equal(settled.allowed, true, 'succeeds on immediate re-probe after planning identity advances');
  t.equal(probeCalls, 2, 're-probes at most once with zero sleep');

  probeCalls = 0;
  engine.probeProvisioningTargetAdmissionOnce = async () => {
    probeCalls += 1;
    return {allowed: false, rejection: {blockingReasons: ['readiness_planning_identity_changed']}};
  };
  const persistent = await engine.readProvisioningTargetAdmission({
    partitionId: 'tbl-events-p1',
    targetNodeId: 'serve-a',
    timeoutBudget: createTimeoutBudget({configuredBudgetMs: 100, now: () => nowMs}),
  });
  t.equal(persistent.allowed, false);
  t.equal(probeCalls, 2, 'persistent identity change stops after single optimistic re-probe');

  for (const code of ['readiness_planning_identity_unavailable', 'node_storage_pressure_critical']) {
    probeCalls = 0;
    engine.probeProvisioningTargetAdmissionOnce = async () => {
      probeCalls += 1;
      return {allowed: false, rejection: {blockingReasons: [code]}};
    };
    const denied = await engine.readProvisioningTargetAdmission({
      partitionId: 'tbl-events-p1',
      targetNodeId: 'serve-a',
      timeoutBudget: createTimeoutBudget({configuredBudgetMs: 100, now: () => nowMs}),
    });
    t.equal(denied.allowed, false);
    t.equal(probeCalls, 1, `${code} fails closed immediately without re-probe`);
  }
});

test('split workflow retries partial-founding cohort via native FOUND and marks deferred founding ' +
  'retryable even with explicit minimumRoutableReplicaCount', async (t) => {
  const {engine} = createServeRefreshFixture(t, createGateway());
  engine.rebalanceCoordinator = {
    placementAdmissionEnabled: true,
    nodeId: 'serve-a',
    createOperation: async () => {},
    executeOperation: async () => ({success: true}),
  };
  engine.getRoutablePartitionServiceNodeIds = () => ['serve-a'];
  engine.getAvailableStorageNodes = () => ['serve-a', 'serve-b', 'serve-c'];
  engine.readProvisioningTargetAdmission = async () => ({allowed: true, rejection: null});
  const foundingCalls = [];
  engine.tryProvisionFoundingSetViaPlacementAdmission = async (input) => {
    foundingCalls.push(input);
    return {
      provisioned: false,
      deferred: true,
      operations: [],
      plannedOperations: [],
      createdOperations: [],
    };
  };
  const err = await engine.provisionInitialTablePartition({
    partitionId: 'tbl-events-child-p2',
    partitionWorkflowId: 'split-tbl-events-p1-v2',
    replicaCount: 3,
    minimumRoutableReplicaCount: 2,
    targetNodeIds: ['serve-a', 'serve-b', 'serve-c'],
  }).then(() => null, (error) => error);

  t.equal(foundingCalls.length, 1,
    'partially routable split child still retries idempotent native FOUND');
  t.same(foundingCalls[0].targetNodeIds, ['serve-a', 'serve-b', 'serve-c'],
    'founding candidate cohort includes existing routable and remaining admitted nodes');
  t.equal(err?.code, 'TABLE_PARTITION_PROVISIONING_RETRYABLE',
    'deferred native founding produces retryable provisioning deferral');
});

test('probeInitialTablePartitionProvisioning admits the workflow own proven founding cohort ' +
  'and fails closed for foreign or incomplete cohorts', (t) =>
  onLedgerLeader(async (leader, proposed) => {
    const stop = attachAutoCommitLoop(leader, proposed);
    try {
      const {engine} = createServeRefreshFixture(t, createGateway());
      const coordinator = createCoordinatorWithLedger(leader);
      const addProbes = [];
      coordinator.checkProvisioningAdmission = async (move) => {
        addProbes.push(move);
        return {
          allowed: false,
          decisionType: 'blocked',
          admissionResult: {
            allowed: false,
            decisionType: 'blocked',
            blockingReasons: ['target_node_already_occupied'],
          },
        };
      };
      engine.rebalanceCoordinator = coordinator;
      const partitionId = 'split-resume-child-p2';
      const partitionWorkflowId = 'split-tbl-events-p1-v2';
      const targets = ['serve-a', 'serve-b', 'serve-c'];
      const founded = await engine.tryProvisionFoundingSetViaPlacementAdmission({
        partitionId, targetNodeIds: targets, context: {partitionWorkflowId},
      });
      t.equal(founded.provisioned, true);

      const resumed = await engine.probeInitialTablePartitionProvisioning({
        partitionId,
        partitionWorkflowId,
        targetNodeIds: targets,
      });
      t.same(addProbes, [], 'own proven founding cohort must not probe ADD admission');
      t.same(resumed.admittedTargetNodeIds, targets,
        'own proven founding cohort is already admitted for resume');
      t.equal(resumed.maximumProvisionableReplicaCount, 3);

      const foreign = await engine.probeInitialTablePartitionProvisioning({
        partitionId,
        partitionWorkflowId: 'split-other-workflow-v2',
        targetNodeIds: targets,
      }).then(() => null, (error) => error);
      t.same(addProbes, [], 'a live founder generation of another workflow is the ledger\'s ' +
        'founded answer: the foreign workflow cannot adopt it and no ADD probe can grant a founding');
      t.equal(foreign?.code, PLACEMENT_REFUSAL.ALREADY_FOUNDED,
        'foreign workflow cannot claim another founding cohort: the precheck defers');
      t.equal(foreign?.retryable, true);
      t.equal(foreign?.placementResult?.foundingIntentId, null, 'the refusal names no adoptable intent');
      t.equal(foreign?.operationIds?.length, 3, 'it names the three live founders');

      addProbes.length = 0;
      const rotatedTargets = ['serve-d', 'serve-e', 'serve-f'];
      const rotatedProbe = await engine.probeInitialTablePartitionProvisioning({
        partitionId,
        partitionWorkflowId,
        targetNodeIds: rotatedTargets,
      });
      t.same(addProbes, [], 'rotated candidate targets do not probe ADD when already founded');
      t.same(rotatedProbe.foundingAnswer.liveFounderNodeIds, targets);
      t.equal(rotatedProbe.maximumProvisionableReplicaCount, 3);

      const foundingCalls = [];
      engine.tryProvisionFoundingSetViaPlacementAdmission = async (input) => {
        foundingCalls.push(input.targetNodeIds);
        return {
          provisioned: false,
          deferred: true,
          operations: [],
          plannedOperations: [],
          createdOperations: [],
        };
      };
      const rotatedErr = await engine.provisionInitialTablePartition({
        partitionId,
        partitionWorkflowId,
        replicaCount: 3,
        minimumRoutableReplicaCount: 2,
        targetNodeIds: rotatedTargets,
        admissionConvergence: rotatedProbe,
      }).then(() => null, (error) => error);
      t.same(addProbes, [], 'provisionInitialTablePartition honors proven founders across rotated targets');
      t.same(foundingCalls, [targets],
        'resumed provisioning carries the original proven founding cohort, not rotated non-founders');
      t.equal(rotatedErr?.code, 'TABLE_PARTITION_PROVISIONING_RETRYABLE');

      const rows = ledgerRows(leader);
      for (const failedRow of rows.slice(0, 2)) {
        t.equal(commitLedgerStatement(leader, `fail:${failedRow.operation_id}`,
          'UPDATE replica_operations SET workflow_step = ?, status = ?, completed_at = ?, ' +
          'error_message = ? WHERE operation_id = ?',
          [WORKFLOW_STEP.FAILED, 'failed', 2, 'founder_failed', failedRow.operation_id]), null);
      }
      const degraded = await engine.probeInitialTablePartitionProvisioning({
        partitionId,
        partitionWorkflowId,
        targetNodeIds: targets,
      }).then(() => null, (error) => error);
      t.same(addProbes, [], 'already-founded partition with failed founders still skips non-founder ADD probes');
      t.equal(degraded?.code, PLACEMENT_REFUSAL.ALREADY_FOUNDED,
        'one live founder keeps the partition founded, and a partial live set is not adoptable: it defers');
      t.equal(degraded?.operationIds?.length, 1, 'a founded partition whose live founders are ' +
        'not a complete generation provisions nothing and names the live founder');
    } finally {
      await stop();
    }
  }));

test('split child whose held founders all timed out: the reaper fails them and the ledger ' +
  'owner still considers the child unfounded (control)', (t) =>
  withHeldSplitChild(t, async (scenario) => {
    t.equal(heldFounders(scenario.ledger).length, 3);
    t.ok(heldFounders(scenario.ledger).every((row) =>
      JSON.parse(row.steps_history)[0].bootstrapTopologyDispatchDeferred === true),
    'founders are held');
    await reapHeldFounders(scenario);
    const rows = heldFounders(scenario.ledger);
    t.same(rows.map((row) => row.status), ['failed', 'failed', 'failed']);
    t.ok(rows.every((row) =>
      row.error_message === `Timeout in PENDING step after ${GCP_TIMEOUT_ELAPSED_MS}ms`),
    'the GCP failure message, written by the real reaper');
    t.ok(rows.every((row) => JSON.parse(row.steps_history)[0]
      .bootstrapTopologyDispatchDeferred === true), 'the hold was never released');
    const again = resultOfAnswer(await resubmitFound(scenario, 'found-again'));
    t.equal(again.outcome, PLACEMENT_OUTCOME.ADMITTED,
      'the canonical ledger admits a fresh FOUND once every founder FAILED');
    t.equal(heldFounders(scenario.ledger).length, 6);
  }));

test('split child whose held founders all timed out: the precheck finds enough provisionable ' +
  'targets among the admissible candidates', (t) =>
  withHeldSplitChild(t, async (scenario) => {
    await reapHeldFounders(scenario);
    const probe = await probeSplitChild(scenario);
    t.same(scenario.candidateProbes.slice().sort(), SPLIT_TARGETS,
      'every admissible candidate target is probed');
    t.same(probe.rejectedTargetNodePlans, []);
    t.ok(probe.maximumProvisionableReplicaCount >= REQUIRED_ROUTABLE_REPLICAS,
      `provisionable ${probe.maximumProvisionableReplicaCount} of required ${REQUIRED_ROUTABLE_REPLICAS} ` +
      `(founding answer ${probe.foundingAnswer?.state}, ${scenario.candidateProbes.length} admission probes)`);
    t.equal(probe.foundingAnswer.state, FOUNDING_STATE.UNFOUNDED,
      'the ledger owner answers unfounded once every founder reached a terminal step');
  }));

test('split child whose held founders all timed out: a provisioning retry of the same workflow ' +
  'founds the child again', (t) =>
  withHeldSplitChild(t, async (scenario) => {
    await reapHeldFounders(scenario);
    const error = await retrySplitChildProvisioning(scenario);
    t.equal(error, null, `retry settles instead of refusing: ${error?.message}`);
    t.equal(liveFounders(scenario.ledger).length, SPLIT_TARGETS.length,
      'three new live founders on the ledger');
  }));

const routableCountOf = (probe) => probe.existingRoutableNodeIds.length;

// A founded child whose live founders are not one complete generation of this workflow's intent:
// the ledger refuses a FOUND, so the precheck probes nothing and provisions only what is routable,
// and the retry neither founds again nor dispatches.
async function assertFoundedNotAdoptable(t, scenario, expectedRows) {
  const refused = resultOfAnswer(await resubmitFound(scenario, `found-${expectedRows.length}`));
  t.equal(refused.reason, PLACEMENT_REFUSAL.ALREADY_FOUNDED, 'the ledger treats the live set as founded');
  t.ok(scenario.engine.getRoutablePartitionServiceNodeIds(scenario.target.partitionId).length <
    REQUIRED_ROUTABLE_REPLICAS, 'the case is routable-short: a partition that already serves ' +
    'its minimum is not deferred (provisioning-founding-answer U1 to U4)');
  const probed = await probeSplitChild(scenario).then(() => null, (error) => error);
  t.equal(probed?.code, PLACEMENT_REFUSAL.ALREADY_FOUNDED,
    'the precheck defers: the live founders are not a complete generation');
  t.same(probed?.operationIds, refused.operationIds, 'it names the ledger\'s live operations');
  t.same(scenario.candidateProbes, [], 'a founded child probes no candidate');
  const error = await retrySplitChildProvisioning(scenario);
  t.equal(error?.code, PLACEMENT_REFUSAL.ALREADY_FOUNDED,
    'the retry waits: it is refused, not provisioned');
  t.same(error?.operationIds, refused.operationIds);
  t.equal(scenario.foundPayloads.length, 1, 'only the original FOUND was ever submitted');
  t.same(scenario.dispatched, [], 'nothing dispatched');
  t.equal(heldFounders(scenario.ledger).length, expectedRows.length, 'no second founding set');
}

test('split child with one ACTIVE founder and two timed-out founders is founded: the precheck ' +
  'answers founded but not adoptable, probes no candidate and nothing founds again', (t) =>
  withHeldSplitChild(t, async (scenario) => {
    const [active] = heldFounders(scenario.ledger);
    t.equal(stepLedgerRow(scenario.ledger.leader, active.operation_id, WORKFLOW_STEP.ACTIVE), null);
    await reapHeldFounders(scenario);
    t.same(heldFounders(scenario.ledger).map((row) => row.status).sort(),
      ['active', 'failed', 'failed']);
    await assertFoundedNotAdoptable(t, scenario, heldFounders(scenario.ledger));
  }));

test('split child with one SYNCING (incomplete) founder and two timed-out founders is founded: ' +
  'the precheck answers founded but not adoptable, probes no candidate and nothing founds again', (t) =>
  withHeldSplitChild(t, async (scenario) => {
    const [syncing] = heldFounders(scenario.ledger);
    // A founder that progressed after the others stalled: SYNCING, stamped at the reap instant.
    t.equal(commitLedgerStatement(scenario.ledger.leader, `sync:${syncing.operation_id}`,
      'UPDATE replica_operations SET workflow_step = ?, status = ?, updated_at = ? ' +
      'WHERE operation_id = ?', [WORKFLOW_STEP.SYNCING, 'syncing',
        scenario.timeSource.now() + GCP_TIMEOUT_ELAPSED_MS, syncing.operation_id]), null);
    await reapHeldFounders(scenario);
    t.same(heldFounders(scenario.ledger).map((row) => row.status).sort(),
      ['failed', 'failed', 'syncing']);
    await assertFoundedNotAdoptable(t, scenario, heldFounders(scenario.ledger));
  }));

test('split child whose founders are all ACTIVE is founded, adoptable and untouched by the reaper', (t) =>
  withHeldSplitChild(t, async (scenario) => {
    for (const row of heldFounders(scenario.ledger)) {
      t.equal(stepLedgerRow(scenario.ledger.leader, row.operation_id, WORKFLOW_STEP.ACTIVE), null);
    }
    await reapHeldFounders(scenario);
    t.same(heldFounders(scenario.ledger).map((row) => row.status), ['active', 'active', 'active']);
    const refused = resultOfAnswer(await resubmitFound(scenario, 'found-active'));
    t.equal(refused.reason, PLACEMENT_REFUSAL.ALREADY_FOUNDED);
    const probe = await probeSplitChild(scenario);
    t.equal(probe.foundingAnswer.state, FOUNDING_STATE.FOUNDED);
    t.equal(probe.foundingAnswer.adoptable, true, 'the live founders are this workflow\'s generation');
    t.equal(probe.foundingAnswer.foundingEntryId, refused.foundingEntryId);
    t.same(probe.foundingAnswer.liveFounderNodeIds.slice().sort(), SPLIT_TARGETS);
    t.same(scenario.candidateProbes, [], 'an adoptable generation is adopted, never probed');
    t.same(probe.admittedTargetNodeIds.slice().sort(), SPLIT_TARGETS);
    t.equal(probe.maximumProvisionableReplicaCount,
      routableCountOf(probe) + probe.foundingAnswer.liveFounderNodeIds.length);
    t.equal(heldFounders(scenario.ledger).length, 3);
  }));

test('a later founding generation under one intent: the ledger answers unfounded over six dead ' +
  'rows, founds a third time, and the precheck then adopts the live third generation', (t) =>
  withHeldSplitChild(t, async (scenario) => {
    await reapHeldFounders(scenario);
    const second = await foundFurtherGeneration(scenario, 'found-second');
    t.equal(second.outcome, PLACEMENT_OUTCOME.ADMITTED);
    await reapHeldFounders(scenario);
    t.equal(heldFounders(scenario.ledger).length, 6);
    t.ok(heldFounders(scenario.ledger).every((row) => row.status === 'failed'), 'six failed founders');
    const dead = await probeSplitChild(scenario);
    t.equal(dead.foundingAnswer.state, FOUNDING_STATE.UNFOUNDED,
      'six terminal founder rows under one intent are unfounded');
    t.same(scenario.candidateProbes.slice().sort(), SPLIT_TARGETS, 'an unfounded child probes its candidates');
    scenario.candidateProbes.length = 0;
    const third = resultOfAnswer(await resubmitFound(scenario, 'found-third'));
    t.equal(third.outcome, PLACEMENT_OUTCOME.ADMITTED, 'the ledger admits a third FOUND');
    const live = await probeSplitChild(scenario);
    t.equal(live.foundingAnswer.state, FOUNDING_STATE.FOUNDED);
    t.equal(live.foundingAnswer.adoptable, true, 'the live third generation is adoptable');
    t.same(live.foundingAnswer.liveOperationIds, third.operationIds,
      'the precheck selects the live generation, not the dead ones');
    t.same(scenario.candidateProbes, [], 'a live generation is never probed');
    const error = await retrySplitChildProvisioning(scenario);
    t.equal(error, null, `provisioning adopts the live generation: ${error?.message}`);
    t.equal(heldFounders(scenario.ledger).length, 9, 'no fourth generation was founded');
    t.same(liveFounders(scenario.ledger).map((row) => row.operation_id).sort(),
      third.operationIds.slice().sort(), 'the live founders are the third generation');
  }));
