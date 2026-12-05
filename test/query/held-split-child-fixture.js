import {requestPlacementAdmission} from '../../src/partition/partition-placement-admission.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {buildRejectedProposedWriteAnswer} from '../../src/partition/partition-write-kernel.js';
import {LEDGER_PARTITION_ID, ledgerRows} from '../partition/placement-admission-fixture.js';
import {
  createPlacementBoundTimeoutTestCoordinator, startPlacementLedger,
} from '../rebalancer/placement-bound-coordinator-fixture.js';
import {createGateway, createServeRefreshFixture} from './schema-provisioning-job-test-support.js';

// The GCP signature of a managed split child: its founders are admitted by the
// real ledger as held PENDING rows, the provisioner never releases the hold,
// and the real timeout owner fails them on a controlled clock. Real: engine
// provisioning methods, ledger leader, FOUND admission, checkTimeouts. Stubbed
// (not under test): per-target ADD admission and the executor dispatch.
const SPLIT_CHILD = {partitionId: 'tbl-events-child-p2', workflowId: 'split-tbl-events-p1-v2'};
const SPLIT_TARGETS = ['serve-a', 'serve-b', 'serve-c'];
const FOUNDER_STEP_TIMEOUT_MS = 30_000;
const GCP_TIMEOUT_ELAPSED_MS = 30_853;
const REQUIRED_ROUTABLE_REPLICAS = 2;
const SPLIT_IDENTITY = Object.freeze({partitionWorkflowId: SPLIT_CHILD.workflowId});

// identity is the founding workflow of the held child: a managed workflow
// ({partitionWorkflowId}) or a schema job ({schemaJobId}). With lostFirstFoundReply the ledger
// commits the first FOUND but its reply is lost: the coordinator retains the attempt.
async function withHeldSplitChild(t, run, identity = SPLIT_IDENTITY, options = {}) {
  const timeSource = new VirtualTimeSource({startMs: 1_000_000});
  const ledger = await startPlacementLedger({timeSource});
  const fixture = await createPlacementBoundTimeoutTestCoordinator({timeSource,
    pendingTimeoutMs: FOUNDER_STEP_TIMEOUT_MS, placementLedger: ledger}).catch(
    async (error) => {
      await ledger.stop();
      throw error;
    });
  const {coordinator} = fixture;
  try {
    const {engine} = createServeRefreshFixture(t, createGateway());
    const foundPayloads = [];
    const submit = coordinator.submitPlacementPayload.bind(coordinator);
    let replyLost = options.lostFirstFoundReply === true;
    coordinator.submitPlacementPayload = async (payload, ...rest) => {
      const isFound = payload.body?.transitionKind === 'FOUND';
      if (isFound) foundPayloads.push(payload);
      const answer = await submit(payload, ...rest);
      if (!isFound || !replyLost) return answer;
      replyLost = false;
      return buildRejectedProposedWriteAnswer(new Error('ambiguous native reply'),
        {partitionId: LEDGER_PARTITION_ID, entryId: payload.entryId});
    };
    const dispatched = [];
    coordinator.workflowOwner.executeOperation = async (operation) => {
      dispatched.push(operation);
      return {success: true};
    };
    engine.rebalanceCoordinator = coordinator;
    engine.getRoutablePartitionServiceNodeIds = () => dispatched.map(
      ({targetNodeId}) => targetNodeId);
    for (const wait of ['waitForPartitionServiceMetadata', 'waitForMinimumRoutableReplicaMetadata',
      'waitForRoutablePartitionServiceCount', 'waitForPartitionLeaderService']) {
      engine[wait] = async () => {};
    }
    const candidateProbes = [];
    engine.readProvisioningTargetAdmission = async (probe) => {
      candidateProbes.push(probe.targetNodeId);
      return {allowed: true, rejection: null};
    };
    engine.getAvailableStorageNodes = () => SPLIT_TARGETS;
    const target = {partitionId: SPLIT_CHILD.partitionId, ...identity,
      targetNodeIds: SPLIT_TARGETS};
    const founded = await engine.tryProvisionFoundingSetViaPlacementAdmission({
      partitionId: target.partitionId, targetNodeIds: SPLIT_TARGETS, context: identity}).catch(
      (error) => (options.lostFirstFoundReply === true ? error : Promise.reject(error)));
    await run({engine, coordinator, timeSource, ledger, target, founded,
      foundPayloads, dispatched, candidateProbes});
  } finally {
    await coordinator.shutdown();
    await ledger.stop();
  }
}

const heldFounders = (ledger) => ledgerRows(ledger.leader);
const liveFounders = (ledger) => heldFounders(ledger).filter(
  (row) => row.status !== 'failed');

// The real reaper, once the held founders are older than the PENDING timeout.
async function reapHeldFounders({timeSource, coordinator}) {
  timeSource.advance(GCP_TIMEOUT_ELAPSED_MS);
  await coordinator.checkTimeouts();
}

function probeSplitChild({engine, target}, overrides = {}) {
  return engine.probeInitialTablePartitionProvisioning({...target, ...overrides});
}

function retrySplitChildProvisioning({engine, target}, overrides = {}) {
  return engine.provisionInitialTablePartition({...target, replicaCount: SPLIT_TARGETS.length,
    minimumRoutableReplicaCount: REQUIRED_ROUTABLE_REPLICAS, ...overrides}).then(
    () => null, (error) => error);
}

// A fresh attempt at the same FOUND statement, sent to the ledger owner itself.
// overrides replace statement fields (another partition or founding intent).
function resubmitFound({ledger, foundPayloads}, entryId, overrides = {}) {
  const [{body}] = foundPayloads;
  return requestPlacementAdmission(ledger.leader, {entryId, body: {...body, ...overrides}});
}

const resultOfAnswer = (answer) => answer.placementResult ?? answer.result ?? answer;

// The ledger admits a further founding generation for the child (the previous one is dead) and
// the real coordinator materializes its held founder operations.
async function foundFurtherGeneration(scenario, entryId, overrides = {}) {
  const admitted = resultOfAnswer(await resubmitFound(scenario, entryId, overrides));
  await scenario.coordinator.materializePlacementAdmittedOperations({
    operationIds: admitted.operationIds, partitionId: scenario.target.partitionId,
    entityType: 'PARTITION', entityId: scenario.target.partitionId,
    targetNodeIds: SPLIT_TARGETS, sourceNodeId: scenario.coordinator.nodeId,
    deferredBootstrap: true});
  return admitted;
}

export {
  GCP_TIMEOUT_ELAPSED_MS, REQUIRED_ROUTABLE_REPLICAS, SPLIT_CHILD, SPLIT_IDENTITY, SPLIT_TARGETS,
  foundFurtherGeneration, heldFounders, liveFounders, probeSplitChild, reapHeldFounders,
  resubmitFound, resultOfAnswer, retrySplitChildProvisioning, withHeldSplitChild,
};
