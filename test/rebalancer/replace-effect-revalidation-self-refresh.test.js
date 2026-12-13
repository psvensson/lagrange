import assert from 'node:assert/strict';
import {test} from 'node:test';
import {WORKFLOW_STEP} from '../../src/constants/index.js';
import {SERVE_ELIGIBILITY_STATE} from '../../src/control-plane/serve-eligibility-owner.js';
import {
  REPLACE_WAIT_REASON,
} from '../../src/rebalancer/operation-workflow-replace-owner.js';
import {
  READINESS_PROFILE,
  WAKE_NODE,
  WAKE_OPERATION_ID,
  createWakeScenario,
  settleWithoutFallback,
} from './replace-remove-safety-wake-harness.js';

const PARTITION_ID = 'sql_write_operations-p1';

async function withScenario(options, body) {
  const scenario = createWakeScenario({partitionId: PARTITION_ID, ...options});
  try {
    return await body(scenario);
  } finally {
    await scenario.coordinator.shutdown();
  }
}

test('Positive control 1a (ACTIVE -> STOPPING): planning freshness refresh ' +
  '(deferred -> admitted) inside evaluateRemoveSafety does not self-invalidate ' +
  'with effect_revalidation_inputs_moved', async () => {
  await withScenario({
    profiles: {[WAKE_NODE.SOURCE]: READINESS_PROFILE.SYSTEM_FLOOR},
  }, async (scenario) => {
    const originalOwnerRead = scenario.readiness
      .getPriorityRecoveryPlanningAnswerForOwnerRead.bind(scenario.readiness);
    scenario.readiness.getPriorityRecoveryPlanningAnswerForOwnerRead =
      async (...args) => {
        scenario.readiness.setProfile(WAKE_NODE.SOURCE, READINESS_PROFILE.READY);
        return originalOwnerRead(...args);
      };

    const result = await scenario.execute();
    assert.notEqual(
      result?.deferReason,
      REPLACE_WAIT_REASON.EFFECT_REVALIDATION_MOVED,
      '1a: self-refresh from deferred -> admitted must not trigger effect_revalidation_inputs_moved',
    );
    assert.equal(await scenario.readStep(), WORKFLOW_STEP.STOPPING, '1a: must persist STOPPING');
    assert.equal(scenario.removals.length, 1, '1a: must dispatch REMOVE_REPLICA on run 1');
  });
});

test('Positive control 1b (ACTIVE -> STOPPING): committed node floor refresh ' +
  '(committed_node_read_unavailable -> ready) inside evaluateRemoveSafety does not ' +
  'self-invalidate with effect_revalidation_inputs_moved', async () => {
  await withScenario({profiles: {}}, async (scenario) => {
    let floorReady = false;
    const baseAnswer = scenario.readiness.answerCommittedNodes.bind(scenario.readiness);
    const baseRead = scenario.readiness.readServeEligibility.bind(scenario.readiness);
    scenario.readiness.answerCommittedNodes = () => (floorReady ?
      baseAnswer() :
      Object.freeze({state: SERVE_ELIGIBILITY_STATE.UNAVAILABLE}));
    scenario.readiness.readServeEligibility = async (...args) => {
      floorReady = true;
      return baseRead(...args);
    };

    const result = await scenario.execute();
    assert.notEqual(
      result?.deferReason,
      REPLACE_WAIT_REASON.EFFECT_REVALIDATION_MOVED,
      '1b: committed-node-floor refresh unavailable -> ready must not self-invalidate',
    );
    assert.equal(await scenario.readStep(), WORKFLOW_STEP.STOPPING, '1b: must persist STOPPING');
    assert.equal(scenario.removals.length, 1, '1b: must dispatch REMOVE_REPLICA on run 1');
  });
});

test('Positive control 2 (STOPPING recovery path): runReplaceStoppingOwner -> ' +
  'executeReplaceSourceRemovalEffect does not self-invalidate when evaluateRemoveSafety ' +
  'refreshes unavailable committed node floor / deferred readiness', async () => {
  await withScenario({
    profiles: {[WAKE_NODE.SOURCE]: READINESS_PROFILE.SYSTEM_FLOOR},
  }, async (scenario) => {
    const op = await scenario.coordinator.getOperation(WAKE_OPERATION_ID);
    const persisted = await scenario.owner.persistReplaceRemovalIntent(op, {
      replaceRemovalIntent: true,
      replaceWitnessReplicaId: op.replicaId,
      replaceWitnessNodeId: op.targetNodeId,
      replaceWitnessCommitIndex: 10,
      replaceSourceUnreachable: false,
    });
    assert.equal(persisted, true, 'precondition: STOPPING intent persisted');

    let floorReady = false;
    const baseAnswer = scenario.readiness.answerCommittedNodes.bind(scenario.readiness);
    const baseRead = scenario.readiness.readServeEligibility.bind(scenario.readiness);
    scenario.readiness.answerCommittedNodes = () => (floorReady ?
      baseAnswer() :
      Object.freeze({state: SERVE_ELIGIBILITY_STATE.UNAVAILABLE}));
    scenario.readiness.readServeEligibility = async (...args) => {
      floorReady = true;
      return baseRead(...args);
    };
    const originalOwnerRead = scenario.readiness
      .getPriorityRecoveryPlanningAnswerForOwnerRead.bind(scenario.readiness);
    scenario.readiness.getPriorityRecoveryPlanningAnswerForOwnerRead =
      async (...args) => {
        scenario.readiness.setProfile(WAKE_NODE.SOURCE, READINESS_PROFILE.READY);
        return originalOwnerRead(...args);
      };

    const stoppingOp = await scenario.coordinator.getOperation(WAKE_OPERATION_ID);
    const result = await scenario.owner.runReplaceStoppingOwner(stoppingOp);
    assert.notEqual(
      result?.deferReason,
      REPLACE_WAIT_REASON.EFFECT_REVALIDATION_MOVED,
      '2: STOPPING re-send must not self-invalidate after evaluateRemoveSafety refresh',
    );
    assert.equal(scenario.removals.length, 1, '2: must send REMOVE_REPLICA from STOPPING owner');
  });
});

test('Negative control 1 (R-2 waiter preserved on DEFER): readiness improving during ' +
  'deferring evaluateRemoveSafety still wakes immediately against pre-evaluation ' +
  'readinessEntryLevel', async () => {
  await withScenario({
    profiles: {[WAKE_NODE.PEER]: READINESS_PROFILE.SYSTEM_FLOOR},
  }, async (scenario) => {
    const baseEvaluate = scenario.owner.evaluateRemoveSafety.bind(scenario.owner);
    let flipped = false;
    scenario.owner.evaluateRemoveSafety = async (operation) => {
      const evaluation = await baseEvaluate(operation);
      if (!flipped) {
        flipped = true;
        scenario.readiness.setProfile(WAKE_NODE.PEER, READINESS_PROFILE.READY);
      }
      return evaluation;
    };

    const first = await scenario.execute();
    assert.equal(first?.skipped, true, 'N1: first deferring evaluation still skips');
    await settleWithoutFallback();
    assert.equal(await scenario.readStep(), WORKFLOW_STEP.STOPPING,
      'N1: R-2 waiter saw pre-eval readinessEntryLevel !== current and woke immediately');
    assert.equal(scenario.removals.length, 1, 'N1: woken run dispatches REMOVE_REPLICA');
    assert.equal(scenario.clock.now(), scenario.startMs, 'N1: zero fallback clock advance');
  });
});

test('Negative control 2 (genuine post-SAFE movement still fails closed): after ' +
  'evaluateRemoveSafety refreshes deferred/unavailable -> admitted/ready and returns ' +
  'SAFE, a peer degradation during persistReplaceRemovalIntent still triggers ' +
  'effect_revalidation_inputs_moved', async () => {
  await withScenario({
    profiles: {[WAKE_NODE.SOURCE]: READINESS_PROFILE.SYSTEM_FLOOR},
  }, async (scenario) => {
    let floorReady = false;
    const baseAnswer = scenario.readiness.answerCommittedNodes.bind(scenario.readiness);
    const baseRead = scenario.readiness.readServeEligibility.bind(scenario.readiness);
    scenario.readiness.answerCommittedNodes = () => (floorReady ?
      baseAnswer() :
      Object.freeze({state: SERVE_ELIGIBILITY_STATE.UNAVAILABLE}));
    scenario.readiness.readServeEligibility = async (...args) => {
      floorReady = true;
      return baseRead(...args);
    };
    const originalOwnerRead = scenario.readiness
      .getPriorityRecoveryPlanningAnswerForOwnerRead.bind(scenario.readiness);
    scenario.readiness.getPriorityRecoveryPlanningAnswerForOwnerRead =
      async (...args) => {
        scenario.readiness.setProfile(WAKE_NODE.SOURCE, READINESS_PROFILE.READY);
        return originalOwnerRead(...args);
      };

    // Genuine post-SAFE degradation during persistReplaceRemovalIntent
    let persistCalled = false;
    const basePersist = scenario.owner.persistReplaceRemovalIntent.bind(scenario.owner);
    scenario.owner.persistReplaceRemovalIntent = async (...args) => {
      persistCalled = true;
      const ok = await basePersist(...args);
      scenario.readiness.setProfile(WAKE_NODE.PEER, READINESS_PROFILE.UNSAFE);
      return ok;
    };

    const result = await scenario.execute();
    assert.equal(persistCalled, true,
      'N2: preIntent must accept the self-refreshed SAFE level and reach persistReplaceRemovalIntent');
    assert.equal(Boolean(result?.skipped), true,
      'N2: post-SAFE peer degradation must withhold REMOVE_REPLICA');
    assert.equal(
      result?.deferReason,
      REPLACE_WAIT_REASON.EFFECT_REVALIDATION_MOVED,
      'N2: postIntent must fail closed with effect_revalidation_inputs_moved',
    );
    assert.equal(scenario.removals.length, 0, 'N2: zero REMOVE_REPLICA sent after degradation');
  });
});

test('Negative control 3 (concurrent op / adverse degradation during evaluation): ' +
  'external movement or peer degradation during evaluateRemoveSafety still fails closed ' +
  'with effect_revalidation_inputs_moved', async () => {
  await withScenario({profiles: {}}, async (scenario) => {
    const originalOwnerRead = scenario.readiness
      .getPriorityRecoveryPlanningAnswerForOwnerRead.bind(scenario.readiness);
    scenario.readiness.getPriorityRecoveryPlanningAnswerForOwnerRead =
      async (...args) => {
        const answer = await originalOwnerRead(...args);
        scenario.readiness.setProfile(WAKE_NODE.PEER, READINESS_PROFILE.UNSAFE);
        return answer;
      };

    const result = await scenario.execute();
    assert.equal(Boolean(result?.skipped), true,
      'N3: adverse peer degradation during SAFE evaluation must withhold send');
    assert.equal(
      result?.deferReason,
      REPLACE_WAIT_REASON.EFFECT_REVALIDATION_MOVED,
      'N3: must fail closed with effect_revalidation_inputs_moved',
    );
    assert.equal(await scenario.readStep(), WORKFLOW_STEP.ACTIVE,
      'N3: STOPPING intent must not be persisted');
    assert.equal(scenario.removals.length, 0, 'N3: zero REMOVE_REPLICA sent');
  });
});
