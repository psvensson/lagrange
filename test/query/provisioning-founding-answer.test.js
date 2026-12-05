import {test} from '../../src/test-helpers/tap.js';
import {WORKFLOW_STEP} from '../../src/constants/workflow.js';
import {FOUNDING_STATE} from '../../src/partition/partition-placement-admission-decision.js';
import {PLACEMENT_OUTCOME, PLACEMENT_REFUSAL} from
  '../../src/rebalancer/replica-placement-owner-constants.js';
import {ManagedMergeWorkflow} from '../../src/partition/managed-merge-workflow.js';
import {ManagedSplitWorkflow} from '../../src/partition/managed-split-workflow.js';
import {isRetryableManagedSplitExecutionFailure} from
  '../../src/partition/managed-split-retry-policy.js';
import {isTransientProvisioningError} from '../../src/query/schema-provisioning-job-owner.js';
import {
  assignReplicaHandlerCommittedMembershipMethods,
} from '../../src/node/replica-handler-committed-membership-methods.js';
import {COMMITTED_MEMBERSHIP_REFUSAL} from '../../src/raft/raft-committed-membership-constants.js';
import {readOriginalCreateBootstrapMembership} from '../../src/rebalancer/replica-status.js';
import {SQL_QUERY_ENGINE_SHARED} from '../../src/query/sql-query-engine-shared.js';
import {stepLedgerRow} from '../partition/placement-admission-fixture.js';
import {
  REQUIRED_ROUTABLE_REPLICAS, SPLIT_CHILD, SPLIT_IDENTITY, SPLIT_TARGETS,
  foundFurtherGeneration, heldFounders, liveFounders, probeSplitChild, reapHeldFounders,
  resubmitFound, resultOfAnswer, retrySplitChildProvisioning, withHeldSplitChild,
} from './held-split-child-fixture.js';

// The provisioning precheck and the provisioning attempt decide founded, unfounded and the
// adoptable generation only from the placement ledger owner's founding answer. Real: the engine's
// provisioning methods, the ledger leader and its committed FOUND apply, the rebalancer timeout
// owner on a controlled clock. Substituted (named, not under test): per-target ADD admission, the
// executor dispatch and the routable-metadata waits (held-split-child-fixture.js).
const FOREIGN_WORKFLOW_ID = 'split-other-workflow-v2';
const SEED_PARTITION_ID = 'tables-p1';

const stepEveryFounder = (scenario, step) => {
  for (const row of heldFounders(scenario.ledger)) {
    if (stepLedgerRow(scenario.ledger.leader, row.operation_id, step) !== null) {
      throw new Error(`could not step ${row.operation_id} to ${step}`);
    }
  }
};

const foundingIntentOf = (partitionId, workflowId) => `${workflowId}:${partitionId}`;
const {QUERY_ERROR_CODE} = SQL_QUERY_ENGINE_SHARED;
const FOREIGN_INTENT = foundingIntentOf(SPLIT_CHILD.partitionId, FOREIGN_WORKFLOW_ID);
const sorted = (ids) => [...ids].sort();
const settle = (promise) => promise.then((value) => ({value, error: null}),
  (error) => ({value: null, error}));

// A deferral every caller honours: the managed split and merge retry policy and the schema job's
// transient classification (their real classifiers; the workflows themselves are not composed).
const isDeferredForEveryCaller = (error) => isRetryableManagedSplitExecutionFailure(error) &&
  isTransientProvisioningError(error);

// The real managed split and merge workflow methods, bound to the scenario's real engine probe.
// Named substitution: the instance holds only the probe, the clock and the node id (no workflow
// coordinator, no admission service).
function workflowOf(Workflow, {engine}) {
  const workflow = Object.create(Workflow.prototype);
  return Object.assign(workflow, {
    probeInitialTablePartitionProvisioning: (request) =>
      engine.probeInitialTablePartitionProvisioning(request),
    now: () => 1_000_000, nodeId: SPLIT_TARGETS[0],
  });
}

// The real split precheck entry (probeChildProvisioningAdmissions) of the held child.
async function splitEntry(scenario, targets = SPLIT_TARGETS,
  workflowId = SPLIT_CHILD.workflowId) {
  const entries = await workflowOf(ManagedSplitWorkflow, scenario)
    .probeChildProvisioningAdmissions({partitionWorkflowId: workflowId,
      minimumRoutableReplicaCount: REQUIRED_ROUTABLE_REPLICAS,
      childProvisioningTargetNodeIdsByPartitionId: {[SPLIT_CHILD.partitionId]: targets}});
  return entries[SPLIT_CHILD.partitionId];
}

// The real merge target planning (planMergeTargetProvisioning) of the held child.
function planMergeTarget(scenario, workflowId, merge = workflowOf(ManagedMergeWorkflow, scenario)) {
  return merge.planMergeTargetProvisioning({
    mergedPartitionId: SPLIT_CHILD.partitionId, workflowId,
    candidateTargetNodeIds: SPLIT_TARGETS, sourceRoutableNodeIds: SPLIT_TARGETS,
    replicaCount: SPLIT_TARGETS.length, leftInfo: {leader_node_id: SPLIT_TARGETS[0]},
    mergeBootstrapReplicaCount: REQUIRED_ROUTABLE_REPLICAS,
  }, {eligibleNodeIds: SPLIT_TARGETS});
}

// Each case: the committed rows the real ledger holds, and who asks (the precheck's overrides and
// the FOUND statement of the same asker).
const LIVE_STEPS = [WORKFLOW_STEP.PENDING, WORKFLOW_STEP.CREATING, WORKFLOW_STEP.SYNCING,
  WORKFLOW_STEP.STOPPING, WORKFLOW_STEP.ACTIVE];
const OWN_ASKER = Object.freeze({probe: {}, statement: {}});
const CENSUS_CASES = [
  {name: 'all founders FAILED', state: FOUNDING_STATE.UNFOUNDED, asker: OWN_ASKER,
    build: reapHeldFounders},
  ...LIVE_STEPS.map((step) => ({name: `every founder ${step}`, state: FOUNDING_STATE.FOUNDED,
    adoptable: true, asker: OWN_ASKER,
    build: async (scenario) => (step === WORKFLOW_STEP.PENDING ? null :
      stepEveryFounder(scenario, step))})),
  {name: 'partial live set (one ACTIVE, two FAILED)', state: FOUNDING_STATE.FOUNDED,
    adoptable: false, asker: OWN_ASKER,
    build: async (scenario) => {
      const [active] = heldFounders(scenario.ledger);
      stepLedgerRow(scenario.ledger.leader, active.operation_id, WORKFLOW_STEP.ACTIVE);
      await reapHeldFounders(scenario);
    }},
  {name: 'live founders of a foreign intent', state: FOUNDING_STATE.FOUNDED,
    adoptable: false,
    asker: {probe: {partitionWorkflowId: FOREIGN_WORKFLOW_ID},
      statement: {foundingIntentId: foundingIntentOf(SPLIT_CHILD.partitionId,
        FOREIGN_WORKFLOW_ID)}},
    build: async () => null},
  {name: 'six rows: dead first generation, live second', state: FOUNDING_STATE.FOUNDED,
    adoptable: true, asker: OWN_ASKER,
    build: async (scenario) => {
      await reapHeldFounders(scenario);
      await foundFurtherGeneration(scenario, 'found-second');
    }},
  {name: 'six rows, every founder dead', state: FOUNDING_STATE.UNFOUNDED, asker: OWN_ASKER,
    build: async (scenario) => {
      await reapHeldFounders(scenario);
      await foundFurtherGeneration(scenario, 'found-second');
      await reapHeldFounders(scenario);
    }},
  {name: 'a seed system partition', state: FOUNDING_STATE.SEED_FOUNDED,
    asker: {probe: {partitionId: SEED_PARTITION_ID},
      statement: {partitionId: SEED_PARTITION_ID, entityId: SEED_PARTITION_ID,
        foundingIntentId: foundingIntentOf(SEED_PARTITION_ID, SPLIT_CHILD.workflowId)}},
    build: async () => null},
];

// W1: the precheck's state equals the real ledger's decision on the same committed rows.
for (const censusCase of CENSUS_CASES) {
  test(`W1 owner/consumer parity: ${censusCase.name}`, (t) =>
    withHeldSplitChild(t, async (scenario) => {
      await censusCase.build(scenario);
      const rowsBefore = heldFounders(scenario.ledger).length;
      const probed = await settle(probeSplitChild(scenario, censusCase.asker.probe));
      const decision = resultOfAnswer(await resubmitFound(scenario, 'found-parity',
        censusCase.asker.statement));
      if (censusCase.state === FOUNDING_STATE.UNFOUNDED) {
        t.equal(probed.value.foundingAnswer.state, FOUNDING_STATE.UNFOUNDED,
          'the precheck names the owner\'s state');
        t.equal(decision.outcome, PLACEMENT_OUTCOME.ADMITTED,
          'a FOUND is admitted if and only if the answer is unfounded');
        t.equal(heldFounders(scenario.ledger).length, rowsBefore + SPLIT_TARGETS.length);
        return;
      }
      t.equal(decision.outcome, PLACEMENT_OUTCOME.REFUSED);
      if (censusCase.state === FOUNDING_STATE.SEED_FOUNDED) {
        t.equal(probed.value.foundingAnswer.state, FOUNDING_STATE.SEED_FOUNDED);
        t.equal(decision.reason, PLACEMENT_REFUSAL.SYSTEM_PARTITION_SEED_FOUNDED);
        t.equal(probed.value.foundingAnswer.adoptable, false,
          'a seed-founded partition has no founder generation to adopt');
        return;
      }
      t.equal(decision.reason, PLACEMENT_REFUSAL.ALREADY_FOUNDED);
      t.equal(heldFounders(scenario.ledger).length, rowsBefore, 'a refused FOUND writes no row');
      t.same(scenario.candidateProbes, [], 'a founded partition on the FOUND path probes no candidate');
      if (!censusCase.adoptable) {
        t.equal(probed.error?.code, PLACEMENT_REFUSAL.ALREADY_FOUNDED,
          'the precheck throws the deferral the FOUND refusal would be');
        t.same(probed.error?.placementResult, decision,
          'the thrown refusal is the ledger\'s own refusal of a FOUND on the same rows');
        t.same(probed.error?.operationIds, decision.operationIds, 'it names the live operations');
        t.equal(isDeferredForEveryCaller(probed.error), true);
        return;
      }
      const probe = probed.value;
      const answer = probe.foundingAnswer;
      t.equal(answer.state, FOUNDING_STATE.FOUNDED, 'the precheck names the owner\'s state');
      t.equal(probe.maximumProvisionableReplicaCount, probe.existingRoutableNodeIds.length +
        answer.liveFounderNodeIds.length);
      t.same(answer.liveOperationIds, decision.operationIds,
        'the same live operations as the ledger refusal');
      t.equal(answer.adoptable, true);
      t.equal(decision.foundingIntentId !== null, true,
        'the refusal carries the adoptable identity if and only if the answer is adoptable');
      t.equal(decision.foundingEntryId, answer.foundingEntryId);
    }));
}

// W2: the first generation is reaped, the retry founds a second, and a later precheck and
// provisioning adopt that second generation.
test('W2 a dead generation is founded again and the live second generation is adopted, never duplicated',
  (t) => withHeldSplitChild(t, async (scenario) => {
    const firstIds = heldFounders(scenario.ledger).map((row) => row.operation_id);
    await reapHeldFounders(scenario);
    t.equal(await retrySplitChildProvisioning(scenario), null, 'the retry founds a second generation');
    t.equal(scenario.foundPayloads.length, 2);
    const rowsAfterRetry = heldFounders(scenario.ledger);
    t.equal(rowsAfterRetry.length, 2 * SPLIT_TARGETS.length);
    const secondIds = liveFounders(scenario.ledger).map((row) => row.operation_id);
    t.equal(secondIds.length, SPLIT_TARGETS.length);
    t.ok(secondIds.every((id) => !firstIds.includes(id)), 'the live founders are new rows');
    // The second generation is live but not yet routable; the retry's own probes are history.
    scenario.dispatched.length = 0;
    scenario.candidateProbes.length = 0;
    const probe = await probeSplitChild(scenario);
    t.equal(probe.foundingAnswer.state, FOUNDING_STATE.FOUNDED);
    t.equal(probe.foundingAnswer.adoptable, true);
    t.same(probe.foundingAnswer.liveOperationIds.slice().sort(), secondIds.slice().sort());
    t.same(scenario.candidateProbes, [], 'the second generation is adopted, never probed');
    t.equal(await retrySplitChildProvisioning(scenario), null,
      'provisioning adopts the second generation');
    t.equal(heldFounders(scenario.ledger).length, rowsAfterRetry.length, 'no new rows');
    t.same(liveFounders(scenario.ledger).map((row) => row.operation_id).sort(),
      secondIds.slice().sort(),
      'the live founders are still the second generation: no third generation');
  }));

// W5: the founders die after the precheck answered founded; the FOUND is admitted fresh.
test('W5 founders reaped after a founded precheck: the FOUND is admitted fresh on the same targets',
  (t) => withHeldSplitChild(t, async (scenario) => {
    const entry = await splitEntry(scenario);
    t.equal(entry.foundingAnswer.state, FOUNDING_STATE.FOUNDED);
    t.equal(entry.foundingAnswer.adoptable, true);
    await reapHeldFounders(scenario);
    t.equal(liveFounders(scenario.ledger).length, 0, 'the founders died after the precheck');
    const error = await retrySplitChildProvisioning(scenario, {admissionConvergence: entry});
    t.equal(error, null, `the stale founded view costs no failure: ${error?.message}`);
    const rows = heldFounders(scenario.ledger);
    t.equal(rows.length, 2 * SPLIT_TARGETS.length, 'exactly one new generation');
    t.same(liveFounders(scenario.ledger).map((row) => row.target_node_id).sort(), SPLIT_TARGETS,
      'founded on the same targets');
  }));

// W7: one mechanism for managed workflows, schema jobs and merge targets.
const SCHEMA_JOB = Object.freeze({schemaJobId: 'schema-job-1'});

test('W7 a schema-job partition whose held founders were all reaped is founded again by the job',
  (t) => withHeldSplitChild(t, async (scenario) => {
    await reapHeldFounders(scenario);
    const probe = await probeSplitChild(scenario);
    t.equal(probe.foundingAnswer.state, FOUNDING_STATE.UNFOUNDED);
    t.ok(probe.maximumProvisionableReplicaCount >= REQUIRED_ROUTABLE_REPLICAS);
    const error = await retrySplitChildProvisioning(scenario);
    t.equal(error, null, `the job's next provisioning attempt founds again: ${error?.message}`);
    t.equal(liveFounders(scenario.ledger).length, SPLIT_TARGETS.length, 'three new live founders');
    t.equal(scenario.foundPayloads.length, 2);
  }, SCHEMA_JOB));

const MERGE_WORKFLOW_ID = 'merge-tbl-events-p1-p2-v3';
const MERGE_IDENTITY = Object.freeze({partitionWorkflowId: MERGE_WORKFLOW_ID});

test('W7 the merge target probe reports provisionable after its founders are reaped',
  (t) => withHeldSplitChild(t, async (scenario) => {
    const live = await planMergeTarget(scenario, MERGE_WORKFLOW_ID);
    t.equal(live.targetProvisioningAdmission.allowed, true);
    t.equal(live.targetProvisioningAdmission.foundingAnswer.adoptable, true,
      'the merge workflow adopts its own live founders');
    t.same(scenario.candidateProbes, []);
    await reapHeldFounders(scenario);
    const reaped = await planMergeTarget(scenario, MERGE_WORKFLOW_ID);
    t.equal(reaped.targetProvisioningAdmission.foundingAnswer.state, FOUNDING_STATE.UNFOUNDED);
    t.equal(reaped.targetProvisioningAdmission.allowed, true,
      'a merge target whose founders were all reaped is provisionable again');
    t.ok(reaped.targetProvisioningAdmission.maximumProvisionableReplicaCount >=
      REQUIRED_ROUTABLE_REPLICAS);
  }, MERGE_IDENTITY));

test('W7 an ordinary-ADD reconciliation (routable replicas, no partition workflow) still probes ' +
  'under foreign live founders', (t) => withHeldSplitChild(t, async (scenario) => {
  const [routable, ...others] = SPLIT_TARGETS;
  scenario.engine.getRoutablePartitionServiceNodeIds = () => [routable];
  const probe = await probeSplitChild(scenario, {partitionWorkflowId: null,
    ...SCHEMA_JOB, requiredReplicaCount: SPLIT_TARGETS.length});
  t.equal(probe.foundingAnswer, null, 'the founding answer governs the FOUND path only');
  t.same(scenario.candidateProbes.slice().sort(), others, 'the unrouted candidates are probed');
  t.equal(probe.maximumProvisionableReplicaCount, SPLIT_TARGETS.length);
  const onFoundPath = await probeSplitChild(scenario, {...SCHEMA_JOB, partitionWorkflowId:
    SPLIT_CHILD.workflowId});
  t.equal(onFoundPath.foundingAnswer, null,
    'an identity naming both a schema job and a workflow is on no FOUND path');
}));

// Edit 3: a founding the ledger refuses because another generation is live is a retryable
// deferral, never a terminal failure.
// W3: the precheck said unfounded, then a competing generation of another workflow committed.
test('W3 stale unfounded view, then a foreign live generation: the FOUND refusal defers and clears',
  (t) => withHeldSplitChild(t, async (scenario) => {
    await reapHeldFounders(scenario);
    const stale = await splitEntry(scenario);
    t.equal(stale.foundingAnswer.state, FOUNDING_STATE.UNFOUNDED);
    const foreign = await foundFurtherGeneration(scenario, 'found-foreign',
      {foundingIntentId: FOREIGN_INTENT});
    t.equal(foreign.outcome, PLACEMENT_OUTCOME.ADMITTED);
    const rows = heldFounders(scenario.ledger).length;
    const error = await retrySplitChildProvisioning(scenario, {admissionConvergence: stale});
    t.equal(error?.code, PLACEMENT_REFUSAL.ALREADY_FOUNDED, 'the ledger refusal keeps its code');
    t.equal(error?.retryable, true, 'and is retryable');
    t.same(sorted(error?.operationIds ?? []), sorted(foreign.operationIds),
      'it names the live operations');
    t.equal(isDeferredForEveryCaller(error), true, 'split, merge and schema job all defer it');
    t.same(scenario.dispatched, [], 'nothing dispatched, no teardown');
    t.equal(heldFounders(scenario.ledger).length, rows, 'no row written');
    // The clearing event is the ledger commit of the foreign founders' terminal step.
    await reapHeldFounders(scenario);
    t.equal(await retrySplitChildProvisioning(scenario), null,
      'the existing retry founds again once the foreign generation is dead');
    t.equal(heldFounders(scenario.ledger).length, rows + SPLIT_TARGETS.length);
    t.same(sorted(liveFounders(scenario.ledger).map((row) => row.target_node_id)), SPLIT_TARGETS);
  }));

// W3 (precheck form): the precheck itself sees the foreign live generation (founded, not adoptable).
test('W3 a foreign live generation seen by the precheck defers the attempt with the live ids',
  (t) => withHeldSplitChild(t, async (scenario) => {
    await reapHeldFounders(scenario);
    const foreign = await foundFurtherGeneration(scenario, 'found-foreign',
      {foundingIntentId: FOREIGN_INTENT});
    const rows = heldFounders(scenario.ledger).length;
    const error = await retrySplitChildProvisioning(scenario);
    t.equal(error?.code, PLACEMENT_REFUSAL.ALREADY_FOUNDED, `deferred, not failed: ${error?.message}`);
    t.equal(error?.retryable, true);
    t.same(sorted(error?.operationIds ?? []), sorted(foreign.operationIds));
    t.equal(isDeferredForEveryCaller(error), true);
    t.same(scenario.dispatched, []);
    t.equal(heldFounders(scenario.ledger).length, rows, 'no row written');
  }));

// W4: the precheck said unfounded, then this workflow's own complete generation committed.
test('W4 stale unfounded view, then the own complete generation: it is adopted, no new row',
  (t) => withHeldSplitChild(t, async (scenario) => {
    await reapHeldFounders(scenario);
    const stale = await splitEntry(scenario);
    t.equal(stale.foundingAnswer.state, FOUNDING_STATE.UNFOUNDED);
    const own = await foundFurtherGeneration(scenario, 'found-own');
    t.equal(own.outcome, PLACEMENT_OUTCOME.ADMITTED);
    const rows = heldFounders(scenario.ledger).length;
    const error = await retrySplitChildProvisioning(scenario, {admissionConvergence: stale});
    t.equal(error, null, `adopted: ${error?.message}`);
    t.equal(heldFounders(scenario.ledger).length, rows, 'zero new rows');
    t.same(sorted(liveFounders(scenario.ledger).map((row) => row.operation_id)),
      sorted(own.operationIds), 'the adopted generation is the committed one');
  }));

// W6: a lost FOUND reply, then the founders die, then the retry replays the recorded answer.
test('W6 retained attempt whose generation was reaped: retryable deferral, then founded again',
  (t) => withHeldSplitChild(t, async (scenario) => {
    t.equal(scenario.founded instanceof Error, true, 'the first reply was lost');
    const firstIds = heldFounders(scenario.ledger).map((row) => row.operation_id);
    t.equal(firstIds.length, SPLIT_TARGETS.length, 'the ledger committed the generation');
    await reapHeldFounders(scenario);
    const error = await retrySplitChildProvisioning(scenario);
    t.not(error?.code, 'REPLICA_CREATION_FAILED', 'a reaped generation is not a creation failure');
    t.equal(error?.code, QUERY_ERROR_CODE.TABLE_PARTITION_PROVISIONING_RETRYABLE);
    t.equal(isDeferredForEveryCaller(error), true);
    t.same(sorted(error?.operationIds ?? []), sorted(firstIds), 'it names the dead generation');
    t.equal(heldFounders(scenario.ledger).length, SPLIT_TARGETS.length, 'no new row yet');
    t.equal(await retrySplitChildProvisioning(scenario), null, 'the next attempt founds again');
    t.equal(heldFounders(scenario.ledger).length, 2 * SPLIT_TARGETS.length);
    t.equal(liveFounders(scenario.ledger).length, SPLIT_TARGETS.length);
  }, SPLIT_IDENTITY, {lostFirstFoundReply: true}));

// W8 (characterization): what the node does with a re-found over a generation that was dispatched.
// Driven: the real ReplicaHandler GENESIS bootstrap resolution over the real second-generation
// stamp. Not driven: failed-create cleanup of a pre-cutover child (planner), unverified.
class BootstrapResolver {}
assignReplicaHandlerCommittedMembershipMethods(BootstrapResolver);

test('W8 characterization: a re-found over a dispatched dead generation is refused by the node ' +
  'while its services rows are not REMOVED', (t) => withHeldSplitChild(t, async (scenario) => {
  const firstGeneration = heldFounders(scenario.ledger);
  await reapHeldFounders(scenario);
  const second = await foundFurtherGeneration(scenario, 'found-second');
  const [founder] = heldFounders(scenario.ledger).filter((row) =>
    second.operationIds.includes(row.operation_id));
  const context = (services) => ({partitionId: SPLIT_CHILD.partitionId,
    replicaId: founder.replica_id,
    bootstrapMembership: readOriginalCreateBootstrapMembership(JSON.parse(founder.steps_history)),
    observedServices: services});
  const servicesOf = (status) => firstGeneration.map((row) =>
    ({service_id: row.replica_id, status}));
  const resolver = new BootstrapResolver();
  t.ok(resolver.resolveStampedBootstrapMembership(context([])),
    'never dispatched (no services rows, the GCP case): the re-found creates');
  t.ok(resolver.resolveStampedBootstrapMembership(context(servicesOf('removed'))),
    'dispatched and removed: the re-found creates');
  for (const status of ['active', 'failed']) {
    t.throws(() => resolver.resolveStampedBootstrapMembership(context(servicesOf(status))),
      {code: COMMITTED_MEMBERSHIP_REFUSAL.GENESIS_REFUSED_GROUP_EXISTS},
      `dispatched, services rows ${status}: the node refuses the re-found`);
  }
}));

// Corrective stage: the probe's one reading point throws the deferral for every caller, the seed
// keeps its definite refusal, the split and merge entry hands over the answer, and the
// materialization deferral names its generation.
async function reapThenFoundForeign(scenario) {
  await reapHeldFounders(scenario);
  const foreign = await foundFurtherGeneration(scenario, 'found-foreign',
    {foundingIntentId: FOREIGN_INTENT});
  const ledgerRefusal = resultOfAnswer(await resubmitFound(scenario, 'found-parity'));
  return {foreign, ledgerRefusal};
}

// S1: the split precheck over a live generation it cannot adopt defers (it does not return an
// allowed=false entry that the split would turn into a FAILED child).
test('S1 split precheck over a foreign live generation rejects with the retryable deferral',
  (t) => withHeldSplitChild(t, async (scenario) => {
    const {foreign, ledgerRefusal} = await reapThenFoundForeign(scenario);
    const entry = await settle(splitEntry(scenario));
    t.equal(entry.error?.code, PLACEMENT_REFUSAL.ALREADY_FOUNDED, 'the precheck rejects');
    t.same(sorted(entry.error?.operationIds ?? []), sorted(foreign.operationIds));
    t.same(entry.error?.placementResult, ledgerRefusal,
      'it is the ledger\'s own refusal of a FOUND on the same rows');
    t.equal(isDeferredForEveryCaller(entry.error), true);
    t.same(scenario.dispatched, []);
  }));

// S2: the merge target planning over the same rows defers; it does not end the merge FAILED.
test('S2 merge target planning over a foreign live generation rejects with a merge-retryable deferral',
  (t) => withHeldSplitChild(t, async (scenario) => {
    const {foreign} = await reapThenFoundForeign(scenario);
    const merge = workflowOf(ManagedMergeWorkflow, scenario);
    const plan = await settle(planMergeTarget(scenario, MERGE_WORKFLOW_ID, merge));
    t.equal(plan.error?.code, PLACEMENT_REFUSAL.ALREADY_FOUNDED, `deferred: ${plan.error?.message}`);
    t.same(sorted(plan.error?.operationIds ?? []), sorted(foreign.operationIds));
    t.equal(merge.isRetryablePostAdmissionExecutionError(plan.error), true,
      'the merge workflow\'s own classifier retries it');
  }, MERGE_IDENTITY));

// S3: the schema job's provisioning over the same rows defers with the live ids, on the job path.
test('S3 schema job provisioning over a foreign live generation defers with the live ids',
  (t) => withHeldSplitChild(t, async (scenario) => {
    const {foreign} = await reapThenFoundForeign(scenario);
    const error = await retrySplitChildProvisioning(scenario,
      {partitionWorkflowId: undefined, ...SCHEMA_JOB});
    t.equal(error?.code, PLACEMENT_REFUSAL.ALREADY_FOUNDED, `deferred: ${error?.message}`);
    t.same(sorted(error?.operationIds ?? []), sorted(foreign.operationIds));
    t.equal(isTransientProvisioningError(error), true, 'the job owner retries it');
    t.same(scenario.dispatched, []);
  }));

// S4: SYSTEM_PARTITION_SEED_FOUNDED is permanent by partition kind on every path: the FOUND is
// sent and the ledger's definite refusal is neither a split nor a job deferral.
test('S4 a seed system partition keeps its definite refusal and is not deferred',
  (t) => withHeldSplitChild(t, async (scenario) => {
    const foundsBefore = scenario.foundPayloads.length;
    const error = await retrySplitChildProvisioning(scenario, {partitionId: SEED_PARTITION_ID});
    t.equal(error?.code, PLACEMENT_REFUSAL.SYSTEM_PARTITION_SEED_FOUNDED, error?.message);
    t.equal(isRetryableManagedSplitExecutionFailure(error), false);
    t.equal(isTransientProvisioningError(error), false);
    t.equal(scenario.foundPayloads.length, foundsBefore + 1, 'the FOUND was sent');
  }));

// S5: founders outside the planned targets: the entry hands the answer over and provisioning
// adopts the founders without probing the planned candidates.
test('S5 the split entry carries the founding answer; provisioning adopts without re-probing',
  (t) => withHeldSplitChild(t, async (scenario) => {
    const targets = ['serve-a', 'serve-d', 'serve-e'];
    const entry = await splitEntry(scenario, targets);
    t.equal(entry.foundingAnswer?.adoptable, true, 'the entry carries the owner\'s answer');
    scenario.candidateProbes.length = 0;
    const error = await retrySplitChildProvisioning(scenario,
      {admissionConvergence: entry, targetNodeIds: targets});
    t.equal(error, null, `adopted: ${error?.message}`);
    t.same(scenario.candidateProbes, [], 'no planned candidate is re-probed');
    t.equal(heldFounders(scenario.ledger).length, SPLIT_TARGETS.length, 'no new row');
    t.equal(scenario.dispatched.length, SPLIT_TARGETS.length, 'the founders are dispatched');
  }));

function wrapMaterialization(scenario, beforeRead) {
  const {coordinator} = scenario;
  const read = coordinator.materializePlacementAdmittedOperations.bind(coordinator);
  const seen = {operations: null};
  coordinator.materializePlacementAdmittedOperations = async (options) => {
    beforeRead(options);
    seen.operations = await read(options);
    return seen.operations;
  };
  return seen;
}

// S6: one founder of the adopted generation dies between the refusal and the materialization:
// the whole generation is not live, the attempt defers and names the generation.
test('S6 one founder dead at materialization defers and names the generation',
  (t) => withHeldSplitChild(t, async (scenario) => {
    const ids = heldFounders(scenario.ledger).map((row) => row.operation_id);
    wrapMaterialization(scenario, () => stepLedgerRow(scenario.ledger.leader, ids[0],
      WORKFLOW_STEP.FAILED));
    const error = await retrySplitChildProvisioning(scenario);
    t.equal(error?.code, QUERY_ERROR_CODE.TABLE_PARTITION_PROVISIONING_RETRYABLE, error?.message);
    t.same(sorted(error?.operationIds ?? []), sorted(ids), 'it names the generation');
    t.same(scenario.dispatched, [], 'nothing is dispatched');
  }));

// S7: an ACTIVE generation is live: it is materialized and adopted, never deferred.
test('S7 an all-ACTIVE own generation is adopted through materialization',
  (t) => withHeldSplitChild(t, async (scenario) => {
    stepEveryFounder(scenario, WORKFLOW_STEP.ACTIVE);
    const seen = wrapMaterialization(scenario, () => null);
    const error = await retrySplitChildProvisioning(scenario);
    t.equal(error, null, `adopted: ${error?.message}`);
    t.equal(seen.operations?.length, SPLIT_TARGETS.length, 'the generation was materialized');
    t.equal(heldFounders(scenario.ledger).length, SPLIT_TARGETS.length, 'no new row');
  }));

// S8: a shortfall with no founded answer under an explicit minimum keeps its meaning: not a
// deferral for the job.
test('S8 an explicit-minimum capacity shortfall on an unfounded partition is not retryable',
  (t) => withHeldSplitChild(t, async (scenario) => {
    await reapHeldFounders(scenario);
    scenario.engine.readProvisioningTargetAdmission = async (probe) => ({allowed: false,
      rejection: {targetNodeId: probe.targetNodeId, decisionType: 'BLOCKED',
        blockingReasons: ['capacity'], reasonCodes: ['capacity']}});
    const error = await retrySplitChildProvisioning(scenario,
      {partitionWorkflowId: undefined, ...SCHEMA_JOB});
    t.ok(error, 'the attempt fails');
    t.equal(error?.code, undefined, `no retryable code: ${error?.message}`);
    t.equal(isTransientProvisioningError(error), false);
  }));

// S9: the founders of another partition are not this partition's generation.
test('S9 live founders of another partition do not block this partition\'s FOUND',
  (t) => withHeldSplitChild(t, async (scenario) => {
    await reapHeldFounders(scenario);
    const other = 'tbl-events-child-p3';
    const otherFound = resultOfAnswer(await resubmitFound(scenario, 'found-other', {
      partitionId: other, entityId: other,
      foundingIntentId: foundingIntentOf(other, SPLIT_CHILD.workflowId)}));
    t.equal(otherFound.outcome, PLACEMENT_OUTCOME.ADMITTED);
    const ours = resultOfAnswer(await resubmitFound(scenario, 'found-ours'));
    t.equal(ours.outcome, PLACEMENT_OUTCOME.ADMITTED, ours.reason);
  }));

// Corrective stage 4: a partition whose existing routable replicas already meet the minimum needs
// no FOUND, so an unadoptable live generation must not defer it. Own generation of three founders:
// two ACTIVE (they serve), the third reaped to FAILED.
async function servePartialGeneration(scenario, routableCount = REQUIRED_ROUTABLE_REPLICAS) {
  const serving = heldFounders(scenario.ledger).slice(0, REQUIRED_ROUTABLE_REPLICAS);
  for (const row of serving) {
    stepLedgerRow(scenario.ledger.leader, row.operation_id, WORKFLOW_STEP.ACTIVE);
  }
  await reapHeldFounders(scenario);
  assertOnlyServingFoundersLive(scenario, serving);
  const routable = serving.slice(0, routableCount).map((row) => row.target_node_id);
  scenario.engine.getRoutablePartitionServiceNodeIds = () => routable;
  return routable;
}

function assertOnlyServingFoundersLive(scenario, serving) {
  const live = liveFounders(scenario.ledger).map((row) => row.operation_id);
  if (sorted(live).join() !== sorted(serving.map((row) => row.operation_id)).join()) {
    throw new Error(`unexpected live founders ${live}`);
  }
}

// U1: the split entry proceeds when the routable replicas already meet the minimum.
test('U1 split entry proceeds over a partly reaped own generation that already serves',
  (t) => withHeldSplitChild(t, async (scenario) => {
    await servePartialGeneration(scenario);
    const foundsBefore = scenario.foundPayloads.length;
    const entry = await settle(splitEntry(scenario));
    t.equal(entry.error, null, `no deferral: ${entry.error?.message}`);
    t.equal(entry.value?.allowed, true, 'the split proceeds');
    t.equal(entry.value?.foundingAnswer?.state, FOUNDING_STATE.FOUNDED,
      'the entry still carries the owner\'s answer');
    t.equal(entry.value?.foundingAnswer?.adoptable, false, 'it names the set as not adoptable');
    t.equal(await retrySplitChildProvisioning(scenario), null, 'provisioning needs nothing');
    t.equal(scenario.foundPayloads.length, foundsBefore, 'no FOUND is sent');
  }));

// U2: the merge target planning proceeds over the same rows.
test('U2 merge target planning proceeds over a partly reaped own generation that already serves',
  (t) => withHeldSplitChild(t, async (scenario) => {
    await servePartialGeneration(scenario);
    const plan = await settle(planMergeTarget(scenario, MERGE_WORKFLOW_ID));
    t.equal(plan.error, null, `no deferral: ${plan.error?.message}`);
    t.equal(plan.value?.targetProvisioningAdmission.allowed, true, 'the merge proceeds');
  }, MERGE_IDENTITY));

// U3 (boundary): one routable replica fewer than the minimum, the same rows still defer.
test('U3 one routable replica short of the minimum still defers on the same rows',
  (t) => withHeldSplitChild(t, async (scenario) => {
    await servePartialGeneration(scenario, REQUIRED_ROUTABLE_REPLICAS - 1);
    const entry = await settle(splitEntry(scenario));
    t.equal(entry.error?.code, PLACEMENT_REFUSAL.ALREADY_FOUNDED, 'the split entry defers');
    t.equal(isDeferredForEveryCaller(entry.error), true);
    t.equal(entry.error?.operationIds?.length, REQUIRED_ROUTABLE_REPLICAS, 'it names the live set');
  }));

test('U3 merge target planning one routable replica short of the minimum still defers',
  (t) => withHeldSplitChild(t, async (scenario) => {
    await servePartialGeneration(scenario, REQUIRED_ROUTABLE_REPLICAS - 1);
    const merge = workflowOf(ManagedMergeWorkflow, scenario);
    const plan = await settle(planMergeTarget(scenario, MERGE_WORKFLOW_ID, merge));
    t.equal(plan.error?.code, PLACEMENT_REFUSAL.ALREADY_FOUNDED);
    t.equal(merge.isRetryablePostAdmissionExecutionError(plan.error), true);
  }, MERGE_IDENTITY));

// U4: serving does not depend on whose founders are live (the base precheck allowed whenever the
// routable replicas met the minimum): a foreign live set is no reason to defer a partition that
// serves, and nothing is founded.
test('U4 a foreign live generation does not defer a partition that already serves',
  (t) => withHeldSplitChild(t, async (scenario) => {
    await reapThenFoundForeign(scenario);
    scenario.engine.getRoutablePartitionServiceNodeIds = () =>
      SPLIT_TARGETS.slice(0, REQUIRED_ROUTABLE_REPLICAS);
    const foundsBefore = scenario.foundPayloads.length;
    const entry = await settle(splitEntry(scenario));
    t.equal(entry.error, null, `no deferral: ${entry.error?.message}`);
    t.equal(entry.value?.allowed, true);
    t.equal(entry.value?.foundingAnswer?.adoptable, false);
    t.equal(scenario.foundPayloads.length, foundsBefore, 'no FOUND is sent');
  }));

// U5: the two provisioning-site throws are reached only below the minimum. Discovering targets
// raises it at the target wait (provision-target-methods), explicit targets at the provisioning
// read; neither is reached at the minimum (provisioning returns before both).
test('U5 target discovery and explicit targets each raise the deferral below the minimum',
  (t) => withHeldSplitChild(t, async (scenario) => {
    await reapThenFoundForeign(scenario);
    const {engine} = scenario;
    const probe = engine.probeProvisioningTargetAdmission.bind(engine);
    const probeOutcomes = [];
    engine.probeProvisioningTargetAdmission = (options) => probe(options).then(
      (value) => (probeOutcomes.push('answered'), value),
      (error) => (probeOutcomes.push(error.code), Promise.reject(error)));
    const job = {partitionWorkflowId: undefined, ...SCHEMA_JOB};
    const explicit = await retrySplitChildProvisioning(scenario, job);
    t.equal(explicit?.code, PLACEMENT_REFUSAL.ALREADY_FOUNDED, 'explicit targets defer');
    t.same(probeOutcomes, [], 'explicit targets are read by provisioning, not by the target wait');
    const discovered = await retrySplitChildProvisioning(scenario, {...job, targetNodeIds: []});
    t.equal(discovered?.code, PLACEMENT_REFUSAL.ALREADY_FOUNDED, 'discovered targets defer');
    t.same(probeOutcomes, [PLACEMENT_REFUSAL.ALREADY_FOUNDED],
      'the target wait\'s probe raised it');
    scenario.engine.getRoutablePartitionServiceNodeIds = () =>
      SPLIT_TARGETS.slice(0, REQUIRED_ROUTABLE_REPLICAS);
    probeOutcomes.length = 0;
    t.equal(await retrySplitChildProvisioning(scenario, {...job, targetNodeIds: []}), null,
      'at the minimum neither site is reached');
    t.same(probeOutcomes, []);
  }));
