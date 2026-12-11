/**
 * cell-slot-pool-overload-admission (phase 1) call Cell witnesses.
 *
 * REAL: RuntimeServiceHandler.handleCallCellInvocation (admission, failure
 * finalization, translateDrainFailureError), ServiceRuntimeLifecycle,
 * WasmComponentDriver call-cell invoke, WasiComponentCellRuntime slot pool and
 * its pressure tracker, real worker threads, and the production mapping from a
 * call outcome to the host-call code the calling (parent) guest observes
 * (mapCallErrorCodeToHostCode).
 * SUBSTITUTED: the guest is the drain-witness worker in the call-cell world (one
 * blocking host call per invocation); the host call reaches a per-invocation
 * gate standing in for a slow nested child; envelopes are dispatched to the
 * handler in-process (no CallCellInvoker retry loop). Hierarchical invocation
 * ids are built with the production call-cell-routing-contract helpers.
 * Evidence ceiling: pool admission and refusal typing are production code; the
 * guest is a stub; the parent's retry policy is not exercised here.
 *
 *   W5a a call-pool refusal before guest entry is pre-execution at the handler
 *       and TARGET_UNAVAILABLE (not TARGET_FAILED) at the parent.
 *   W5b a queued call arrival whose deadline passes is DEADLINE_EXHAUSTED with
 *       invoked:false.
 *   W6a a descendant of a parent-held invocation is not starved by an
 *       unrelated arrival that took (or is starting) the parent-hold reserve.
 *   W6a-burst an unrelated burst filling maxQueueDepth cannot starve a
 *       descendant; the pool evicts a lower-priority waiter pre-execution and
 *       stays within maxQueueDepth while the descendant commits.
 *   W6b (control) the zero-reserve self-nesting cycle breaker still refuses a
 *       descendant promptly instead of deadlocking until its deadline.
 *   W6c cross-pool NESTED_EXTERNAL mutual cycle (zero reserve) breaks promptly
 *       with a typed pre-execution refusal instead of deadlocking.
 *   W6d an idle reserve slot wakes a queued unrelated waiter immediately when
 *       a base slot faults (handlePoolSlotFault -> wakeEligibleWaiters).
 *   W4a an unrelated arrival during memory pressure is not refused as
 *       "parent-hold reserve exhausted"; it waits for the held slot.
 *   W4b a descendant refused during memory pressure is refused pre-execution
 *       for memory pressure, not for reserve exhaustion.
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {HOST_CALL_ERROR_CODE} from '../../src/runtime/cell-host-call-protocol.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_STALE_KIND,
  createCallSlotInvocationId,
  createNestedCallChildInvocationId,
} from '../../src/service/call-cell-routing-contract.js';
import {mapCallErrorCodeToHostCode} from
  '../../src/service/request-cell-fanout-contract.js';
import {buildBindingDeployment} from '../service/call-binding-fixture-helper.js';
import {
  ADMISSION_BUDGETS,
  CELL_KIND,
  PENDING_PROBE_MS,
  SECURITY_CONTEXT,
  STILL_PENDING,
  countParentHeld,
  createSlotPoolAdmissionHarness,
  settledWithin,
  waitFor,
} from './wasi-component-cell-slot-pool-admission-fixture.js';
import {STARTUP_WITNESS_COMPONENT_BYTES} from
  './wasi-component-startup-witness-fixture.js';

const CALL_BINDING_NAME = 'slot-admission-call';
const ONE_PLUS_ONE = Object.freeze({
  maxParentHoldExpansionSlots: 1,
  maxSlotsPerService: 1,
  minWarmSlots: 1,
});
const RESERVE_EXHAUSTED_MESSAGE = /parent-hold reserve exhausted/iu;
const MEMORY_PRESSURE_MESSAGE = /memory pressure|emit buffer/iu;
// Aggregate emit-buffer budget for the memory-pressure witnesses: one holder
// with a 60 000-byte emit buffer crosses the 0.85 pressure ratio (55 705 B),
// while a 1 024-byte arrival still fits under the 65 536-byte ceiling.
const PRESSURE_AGGREGATE_BYTES = 64 * 1024;
const PRESSURE_HOLDER_EMIT_BYTES = 60_000;
const SMALL_EMIT_BYTES = 1_024;
const PROMPT_REFUSAL_MS = 2_000;

function rootWireId(label) {
  return createCallSlotInvocationId(label, 1);
}

// The wire id a nested child call of `parentWireId` is dispatched under
// (call-nested-invocation-custody -> createNestedCallChildInvocationId, then
// the shard slot suffix of the child's own run).
function descendantWireId(parentWireId) {
  return createCallSlotInvocationId(createNestedCallChildInvocationId(parentWireId, 1), 1);
}

function createCallHarness(poolOptions, replicaSuffixes = ['r1']) {
  return createSlotPoolAdmissionHarness({
    callBindingName: CALL_BINDING_NAME,
    cellKind: CELL_KIND.CALL,
    poolOptions,
    replicaSuffixes,
    rows: buildBindingDeployment({
      artifactDigest: `sha256:${'c'.repeat(64)}`,
      budgets: ADMISSION_BUDGETS,
      bytes: STARTUP_WITNESS_COMPONENT_BYTES,
      name: CALL_BINDING_NAME,
      packageId: `service-package-${'d'.repeat(64)}`,
      securityContext: SECURITY_CONTEXT,
      statement: 'SELECT id FROM items',
    }),
  });
}

function callOutcomeOf(response) {
  if (response === STILL_PENDING) return 'still-pending';
  if (response?.processed === true) return 'committed';
  const outcome = response?.invocationOutcome || {};
  return {
    claimsReserveExhausted: RESERVE_EXHAUSTED_MESSAGE.test(outcome.message || ''),
    classification: outcome.classification,
    code: outcome.code,
    invoked: outcome.invoked,
    parentHostCode: mapCallErrorCodeToHostCode(outcome.code),
    staleKind: outcome.staleKind ?? null,
  };
}

const PRE_EXECUTION_POOL_REFUSAL = Object.freeze({
  claimsReserveExhausted: false,
  classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
  code: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
  invoked: false,
  parentHostCode: HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE,
  staleKind: CALL_CELL_STALE_KIND.REPLICA,
});

describe('cell-slot-pool-overload-admission: call Cell pool admission', () => {
  it('W5a a call-pool refusal before guest entry is typed pre-execution ' +
    '(retryable TARGET_STALE/replica, invoked:false) and reaches the parent ' +
    'as TARGET_UNAVAILABLE, not TARGET_FAILED', async () => {
    const h = await createCallHarness({...ONE_PLUS_ONE, maxQueueDepth: 1});
    try {
      const heldIds = [rootWireId('w5a-holder')];
      const holders = await h.startHolders('r1', heldIds);
      // Add unrelated arrivals until the pool refuses one: today the second
      // arrival hits "parent-hold reserve exhausted"; with a bounded queue of
      // one, a repaired pool refuses the arrival after the queued one.
      const pending = [];
      let refused = null;
      for (let index = 1; index <= 3 && !refused; index += 1) {
        const id = rootWireId(`w5a-arrival-${index}`);
        heldIds.push(id);
        h.hold(id);
        const promise = h.invoke('r1', id);
        const early = await settledWithin(promise, PENDING_PROBE_MS * 2);
        if (early === STILL_PENDING) {
          pending.push(promise);
        } else {
          refused = {id, outcome: callOutcomeOf(early)};
        }
      }
      assert.ok(refused, 'precondition: the saturated call pool refuses an arrival');
      const refusedGuestEntered = h.guestEntries.includes(refused.id);
      for (const id of heldIds) h.release(id);
      await Promise.all([...holders, ...pending]);

      assert.deepEqual(
        {outcome: refused.outcome, refusedGuestEntered},
        {outcome: PRE_EXECUTION_POOL_REFUSAL, refusedGuestEntered: false},
      );
    } finally {
      await h.close();
    }
  });

  it('W5b a queued call arrival whose deadline passes before a slot frees ' +
    'is DEADLINE_EXHAUSTED with invoked:false and never enters the guest', async () => {
    const h = await createCallHarness({...ONE_PLUS_ONE, maxQueueDepth: 4});
    try {
      const holders = await h.startHolders('r1', [rootWireId('w5b-holder')]);
      // Keep the reserve slot starting so the arrival is queued today too.
      h.closeStartupGate();
      const id = rootWireId('w5b-deadline');
      const queued = h.invoke('r1', id, {deadlineMs: Date.now() + 600});
      await waitFor(() => h.pool('r1').waiters.length === 1, 'arrival queued');
      const outcome = callOutcomeOf(await settledWithin(queued, 3_000));
      const waitersAfterDeadline = h.pool('r1').waiters.length;
      h.openStartupGate();
      await waitFor(() => h.pool('r1').startingSlots.size === 0, 'reserve slot started');
      h.release(rootWireId('w5b-holder'));
      await Promise.all(holders);

      assert.deepEqual(
        {
          code: outcome.code,
          guestEntered: h.guestEntries.includes(id),
          invoked: outcome.invoked,
          parentHostCode: outcome.parentHostCode,
          waitersAfterDeadline,
        },
        {
          code: CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
          guestEntered: false,
          invoked: false,
          parentHostCode: HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED,
          waitersAfterDeadline: 0,
        },
      );
    } finally {
      await h.close();
    }
  });

  // Two arrival orders, both deterministic:
  //  - reserveTaken: the unrelated arrival is parent-held on the reserve slot
  //    (today) or queued with nothing starting (repaired) before the
  //    descendant arrives;
  //  - reserveStarting: the descendant arrives while the reserve slot the
  //    unrelated arrival triggered is still starting (startup gate closed).
  for (const variant of [
    {label: 'reserve already taken', name: 'reserveTaken', startupGated: false},
    {label: 'reserve slot still starting', name: 'reserveStarting', startupGated: true},
  ]) {
    it(`W6a (${variant.label}) a descendant of a parent-held call invocation ` +
      'makes progress although an unrelated arrival came first', async () => {
      const h = await createCallHarness({...ONE_PLUS_ONE, maxQueueDepth: 4});
      try {
        const ancestor = rootWireId(`w6a-${variant.name}-root-a`);
        const unrelated = rootWireId(`w6a-${variant.name}-root-u`);
        const descendant = descendantWireId(ancestor);
        const holders = await h.startHolders('r1', [ancestor]);
        if (variant.startupGated) h.closeStartupGate();
        h.hold(unrelated);
        const unrelatedPromise = h.invoke('r1', unrelated);
        await waitFor(() => {
          const pool = h.pool('r1');
          if (variant.startupGated) return pool.waiters.length >= 1;
          return countParentHeld(pool) >= 2 ||
            (pool.waiters.length >= 1 && pool.startingSlots.size === 0);
        }, 'unrelated arrival admitted or queued');
        const descendantPromise = h.invoke('r1', descendant);
        if (variant.startupGated) {
          await settledWithin(descendantPromise, PENDING_PROBE_MS);
          h.openStartupGate();
        }
        const descendantEarly = await settledWithin(descendantPromise, PROMPT_REFUSAL_MS);
        const descendantEnteredWhileAncestorHeld = h.guestEntries.includes(descendant);
        h.release(ancestor);
        h.release(unrelated);
        const unrelatedFinal = callOutcomeOf(await unrelatedPromise);
        await Promise.all([...holders, descendantPromise]);

        assert.deepEqual(
          {
            descendantEnteredWhileAncestorHeld,
            descendantWhileAncestorHeld: callOutcomeOf(descendantEarly),
            unrelatedFinal,
            workerBudgetRespected: h.maxObservedSlots <= 2,
          },
          {
            descendantEnteredWhileAncestorHeld: true,
            descendantWhileAncestorHeld: 'committed',
            unrelatedFinal: 'committed',
            workerBudgetRespected: true,
          },
        );
      } finally {
        await h.close();
      }
    });
  }

  it('W6a-burst unrelated arrivals filling maxQueueDepth cannot starve a ' +
    'descendant; the pool evicts a lower-priority waiter pre-execution and ' +
    'keeps waiters bounded by maxQueueDepth', async () => {
    const h = await createCallHarness({...ONE_PLUS_ONE, maxQueueDepth: 2});
    try {
      const ancestor = rootWireId('w6ab-root-a');
      const unrelated1 = rootWireId('w6ab-root-u1');
      const unrelated2 = rootWireId('w6ab-root-u2');
      const descendant = descendantWireId(ancestor);
      const holders = await h.startHolders('r1', [ancestor]);

      const u1Promise = h.invoke('r1', unrelated1);
      await waitFor(() => h.pool('r1').waiters.length === 1, 'u1 queued');
      const u2Promise = h.invoke('r1', unrelated2);
      await waitFor(() => h.pool('r1').waiters.length === 2, 'u2 filled maxQueueDepth');

      let maxWaitersObserved = h.pool('r1').waiters.length;
      const descendantPromise = h.invoke('r1', descendant);
      maxWaitersObserved = Math.max(maxWaitersObserved, h.pool('r1').waiters.length);
      const descendantEarly = await settledWithin(descendantPromise, PROMPT_REFUSAL_MS);
      const descendantEnteredWhileAncestorHeld = h.guestEntries.includes(descendant);
      const u2Outcome = callOutcomeOf(await settledWithin(u2Promise, PROMPT_REFUSAL_MS));

      h.release(ancestor);
      const u1Final = callOutcomeOf(await u1Promise);
      await Promise.all([...holders, descendantPromise]);

      assert.deepEqual(
        {
          descendantEnteredWhileAncestorHeld,
          descendantWhileAncestorHeld: callOutcomeOf(descendantEarly),
          evictedOutcome: u2Outcome,
          evictedRanGuest: h.guestEntries.includes(unrelated2),
          queueBoundRespected: maxWaitersObserved <= 2,
          survivingUnrelatedFinal: u1Final,
          workerBudgetRespected: h.maxObservedSlots <= 2,
        },
        {
          descendantEnteredWhileAncestorHeld: true,
          descendantWhileAncestorHeld: 'committed',
          evictedOutcome: PRE_EXECUTION_POOL_REFUSAL,
          evictedRanGuest: false,
          queueBoundRespected: true,
          survivingUnrelatedFinal: 'committed',
          workerBudgetRespected: true,
        },
      );
    } finally {
      await h.close();
    }
  });

  it('W6b (control) a zero-reserve call pool still refuses a descendant of ' +
    'its only, parent-held slot promptly instead of deadlocking', async () => {
    const h = await createCallHarness({
      maxParentHoldExpansionSlots: 0,
      maxQueueDepth: 4,
      maxSlotsPerService: 1,
      minWarmSlots: 1,
    });
    try {
      const ancestor = rootWireId('w6b-root-a');
      const descendant = descendantWireId(ancestor);
      const holders = await h.startHolders('r1', [ancestor]);
      const startedAt = Date.now();
      const early = await settledWithin(h.invoke('r1', descendant), PROMPT_REFUSAL_MS);
      const settledPromptly = early !== STILL_PENDING && Date.now() - startedAt < PROMPT_REFUSAL_MS;
      const descendantEntered = h.guestEntries.includes(descendant);
      h.release(ancestor);
      await Promise.all(holders);

      assert.deepEqual(
        {
          committed: callOutcomeOf(early) === 'committed',
          descendantEntered,
          settledPromptly,
        },
        {committed: false, descendantEntered: false, settledPromptly: true},
      );
    } finally {
      await h.close();
    }
  });

  it('W6c cross-pool NESTED_EXTERNAL mutual cycle on zero-reserve pools ' +
    'breaks promptly with typed pre-execution refusal instead of deadlocking', async () => {
    const h = await createCallHarness({
      maxParentHoldExpansionSlots: 0,
      maxQueueDepth: 4,
      maxSlotsPerService: 1,
      minWarmSlots: 1,
    }, ['r1', 'r2']);
    try {
      const rootA = rootWireId('w6c-pool-a-root');
      const rootB = rootWireId('w6c-pool-b-root');
      const holdersA = await h.startHolders('r1', [rootA]);
      const holdersB = await h.startHolders('r2', [rootB]);

      const childFromBToA = descendantWireId(rootB);
      const childFromAToB = descendantWireId(rootA);
      const startedAt = Date.now();
      const [earlyA, earlyB] = await Promise.all([
        settledWithin(h.invoke('r1', childFromBToA), PROMPT_REFUSAL_MS),
        settledWithin(h.invoke('r2', childFromAToB), PROMPT_REFUSAL_MS),
      ]);
      const elapsedMs = Date.now() - startedAt;
      const enteredAnyChild = h.guestEntries.includes(childFromBToA) ||
        h.guestEntries.includes(childFromAToB);
      h.release(rootA);
      h.release(rootB);
      await Promise.all([...holdersA, ...holdersB]);

      assert.deepEqual(
        {
          enteredAnyChild,
          outcomeA: callOutcomeOf(earlyA),
          outcomeB: callOutcomeOf(earlyB),
          settledPromptly:
            earlyA !== STILL_PENDING &&
            earlyB !== STILL_PENDING &&
            elapsedMs < PROMPT_REFUSAL_MS,
        },
        {
          enteredAnyChild: false,
          outcomeA: {...PRE_EXECUTION_POOL_REFUSAL, claimsReserveExhausted: true},
          outcomeB: {...PRE_EXECUTION_POOL_REFUSAL, claimsReserveExhausted: true},
          settledPromptly: true,
        },
      );
    } finally {
      await h.close();
    }
  });

  it('W6d when a base slot faults while a reserve slot sits idle, ' +
    'wakeEligibleWaiters immediately wakes a queued unrelated waiter onto the ' +
    'idle reserve slot', async () => {
    const h = await createCallHarness({...ONE_PLUS_ONE, maxQueueDepth: 4});
    try {
      const ancestor = rootWireId('w6d-root-a');
      const unrelated = rootWireId('w6d-root-u');
      const descendant = descendantWireId(ancestor);
      const ancestorController = new AbortController();

      h.hold(ancestor);
      const ancestorPromise = h.invoke('r1', ancestor, {signal: ancestorController.signal});
      await h.waitForParentHeld('r1', 1);

      const unrelatedPromise = h.invoke('r1', unrelated);
      await waitFor(() => h.pool('r1').waiters.length === 1, 'unrelated queued');

      const descendantOutcome = callOutcomeOf(await h.invoke('r1', descendant));
      await waitFor(() => {
        const pool = h.pool('r1');
        return pool.slots.length === 2 &&
          pool.slots.some((slot) => slot.ready && !slot.busy) &&
          pool.waiters.length === 1;
      }, 'reserve slot idle while ancestor busy and unrelated still queued');

      ancestorController.abort(new Error('w6d base slot abort'));
      const unrelatedFinal = callOutcomeOf(
        await settledWithin(unrelatedPromise, PROMPT_REFUSAL_MS),
      );
      await ancestorPromise;

      assert.deepEqual(
        {
          descendantOutcome,
          unrelatedFinal,
          unownedLiveWorkers: await h.settledUnownedLiveWorkers(),
          waitersRemaining: h.pool('r1').waiters.length,
        },
        {
          descendantOutcome: 'committed',
          unrelatedFinal: 'committed',
          unownedLiveWorkers: 0,
          waitersRemaining: 0,
        },
      );
    } finally {
      await h.close();
    }
  });

  it('W4a an unrelated call arrival during memory pressure is not refused as ' +
    '"parent-hold reserve exhausted"; it waits for the held slot and commits', async () => {
    const h = await createCallHarness({
      ...ONE_PLUS_ONE,
      maxAggregateEmitBufferBytes: PRESSURE_AGGREGATE_BYTES,
      maxQueueDepth: 4,
    });
    try {
      const ancestor = rootWireId('w4a-root-a');
      const holders = await h.startHolders('r1', [ancestor], {
        callCell: {emitBufferBytes: PRESSURE_HOLDER_EMIT_BYTES},
      });
      const pressured = h.cellRuntime.pressureTracker.isMemoryPressured();
      const unrelated = rootWireId('w4a-root-b');
      const unrelatedPromise = h.invoke('r1', unrelated, {
        callCell: {emitBufferBytes: SMALL_EMIT_BYTES},
      });
      const early = await settledWithin(unrelatedPromise, PENDING_PROBE_MS * 2);
      h.release(ancestor);
      const final = early === STILL_PENDING ? await unrelatedPromise : early;
      await Promise.all(holders);

      assert.deepEqual(
        {
          pressuredWhileHolderRan: pressured,
          unrelatedFinal: callOutcomeOf(final),
          unrelatedWhilePressured: callOutcomeOf(early),
        },
        {
          pressuredWhileHolderRan: true,
          unrelatedFinal: 'committed',
          unrelatedWhilePressured: 'still-pending',
        },
      );
    } finally {
      await h.close();
    }
  });

  it('W4b a descendant refused because memory pressure blocks reserve ' +
    'expansion is refused pre-execution for memory pressure, not for ' +
    'reserve exhaustion', async () => {
    const h = await createCallHarness({
      ...ONE_PLUS_ONE,
      maxAggregateEmitBufferBytes: PRESSURE_AGGREGATE_BYTES,
      maxQueueDepth: 4,
    });
    try {
      const ancestor = rootWireId('w4b-root-a');
      const holders = await h.startHolders('r1', [ancestor], {
        callCell: {emitBufferBytes: PRESSURE_HOLDER_EMIT_BYTES},
      });
      const pressured = h.cellRuntime.pressureTracker.isMemoryPressured();
      const descendant = descendantWireId(ancestor);
      const early = await settledWithin(
        h.invoke('r1', descendant, {callCell: {emitBufferBytes: SMALL_EMIT_BYTES}}),
        PROMPT_REFUSAL_MS,
      );
      const message = early?.invocationOutcome?.message || '';
      const descendantEntered = h.guestEntries.includes(descendant);
      h.release(ancestor);
      await Promise.all(holders);

      assert.deepEqual(
        {
          descendantEntered,
          namesMemoryPressure: MEMORY_PRESSURE_MESSAGE.test(message),
          outcome: callOutcomeOf(early),
          pressuredWhileHolderRan: pressured,
        },
        {
          descendantEntered: false,
          namesMemoryPressure: true,
          outcome: PRE_EXECUTION_POOL_REFUSAL,
          pressuredWhileHolderRan: true,
        },
      );
    } finally {
      await h.close();
    }
  });
});
