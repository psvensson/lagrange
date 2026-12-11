/**
 * cell-slot-pool-overload-admission (phase 1) request Cell witnesses.
 *
 * REAL: RuntimeServiceHandler.handleRequestCellInvocation, ServiceRuntimeLifecycle
 * (durable invocation fence, request-cell-invocation-owner), WasmComponentDriver,
 * WasiComponentCellRuntime slot pool, real worker threads, RequestCellHttpAdapter
 * and its CellDispatchAttemptOwner (W1b).
 * SUBSTITUTED: the guest is the drain-witness worker (one blocking host call per
 * invocation, then a 200 response); the request-call bridge is a per-invocation
 * gate standing in for a slow call-cell child; the wasm_operations journal is
 * the shared MemoryInvocationJournal; the Service_Message transport is an
 * in-process dispatch to the handler. The startup gate (W3, C1) delays only the
 * runtime's observation of a ready worker, standing in for a slow cold start.
 * Evidence ceiling: pool admission, typing, durable settlement and ingress
 * retry are the production code; guest execution is a stub.
 *
 *   W1  pre-execution pool refusal is typed invoked:false / retry-safe / OVERLOADED,
 *       journal CANCELLED+safeToRetry, replay executes (4 base + 4 reserve).
 *   W1b the typed refusal lets the HTTP ingress fail over to the second replica.
 *   W1c all replicas overloaded surfaces HTTP 429 OVERLOADED (never 503
 *       ROUTE_UNAVAILABLE), never retries invoked:true OVERLOADED, and keyed
 *       retry commits once capacity frees.
 *   W2  a request Cell pool whose slots are all parent-held queues (1+1 and the
 *       production 4+4), bounded by queue depth and by the invocation deadline.
 *   W3  admission does not depend on whether a reserve slot was still starting.
 *   W4g an idempotent start reconcile must not leave the pool on a stale
 *       generation (expansion silently declined, slots removed on release),
 *       and concurrent traffic during its async health probe stays green.
 *   C1  cancellation while queued behind a starting worker settles pre-execution
 *       and never runs the guest; the started worker is not leaked.
 *   C1b caller AbortSignal disconnect while queued returns CANCELLED/invoked:false
 *       matching the durable journal CANCELLED+safeToRetry.
 *   C2  (control) cancellation after guest entry stays invoked:true / AMBIGUOUS,
 *       journal CANCELLED with safeToRetry:false, and replay stays AMBIGUOUS.
 *   D1  saturation while draining stays a typed pre-execution refusal
 *       (D1a control: already true for a waiter queued behind a starting slot).
 *   R1  repeated overload/recovery cycles leak no waiters, slots or journal rows.
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {WASM_OPERATION_STATE} from '../../src/constants/index.js';
import {HEALTH_STATUS} from '../../src/runtime/runtime-driver.js';
import {RequestCellHttpAdapter} from
  '../../src/service/request-cell-http-adapter.js';
import {
  REQUEST_CELL_ROUTE_CLASSIFICATION,
  REQUEST_CELL_ROUTE_ERROR_CODE,
  createInvocationIdentity,
} from '../../src/service/request-cell-routing-contract.js';
import {createDeploymentRows} from
  '../service/minimal-deployment-request-cell-routing-fixture.js';
import {
  ADMISSION_BUDGETS,
  PENDING_PROBE_MS,
  SECURITY_CONTEXT,
  STILL_PENDING,
  TENANT_ID,
  createSlotPoolAdmissionHarness,
  outcomeOf,
  settledWithin,
  sleep,
  waitFor,
} from './wasi-component-cell-slot-pool-admission-fixture.js';

const SHORT_IDLE_TTL_MS = 60;
const PRODUCTION_BASE_SLOTS = 4;
const PRODUCTION_RESERVE_SLOTS = 4;
const ONE_PLUS_ONE = Object.freeze({
  maxParentHoldExpansionSlots: 1,
  maxSlotsPerService: 1,
  minWarmSlots: 1,
});

function createAdmissionHarness(options = {}) {
  return createSlotPoolAdmissionHarness({
    rows: createDeploymentRows({budgets: ADMISSION_BUDGETS}),
    ...options,
  });
}

const TYPED_OVERLOAD_REFUSAL = Object.freeze({
  journal: {safeToRetry: true, state: WASM_OPERATION_STATE.CANCELLED},
  outcome: {
    classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
    code: REQUEST_CELL_ROUTE_ERROR_CODE.OVERLOADED,
    invoked: false,
  },
});

describe('cell-slot-pool-overload-admission: request Cell pool admission', () => {
  it('W1 slot-pool refusal before guest entry is typed invoked:false, ' +
    'retryable OVERLOADED, journal CANCELLED+safeToRetry and replayable ' +
    '(production 4 base + 4 parent-hold reserve slots)', async () => {
    // Only the queue depth is lowered (to 1) so the bounded-queue refusal
    // is reachable; base and reserve are the production defaults.
    const h = await createAdmissionHarness({poolOptions: {maxQueueDepth: 1}});
    try {
      const holderIds = Array.from(
        {length: PRODUCTION_BASE_SLOTS + PRODUCTION_RESERVE_SLOTS},
        (_, index) => `w1-holder-${index + 1}`,
      );
      const holders = await h.startHolders('r1', holderIds);
      assert.equal(
        h.pool('r1').slots.length,
        PRODUCTION_BASE_SLOTS + PRODUCTION_RESERVE_SLOTS,
        'precondition: production defaults admit 4 base + 4 parent-hold reserve slots',
      );

      const arrivalIds = ['w1-arrival-1', 'w1-arrival-2'];
      const arrivals = arrivalIds.map((id) => h.invoke('r1', id));
      const early = await Promise.all(
        arrivals.map((promise) => settledWithin(promise, PENDING_PROBE_MS * 2)),
      );
      const refusedIds = arrivalIds.filter((_, index) => early[index] !== STILL_PENDING);
      assert.ok(refusedIds.length > 0, 'precondition: a saturated pool refuses an arrival');
      const refusals = refusedIds.map((id) => ({
        id,
        journal: h.journalFor(id),
        outcome: outcomeOf(early[arrivalIds.indexOf(id)]),
      }));
      const refusedGuestEntries = h.guestEntries.filter((id) => refusedIds.includes(id));

      for (const id of holderIds) h.release(id);
      await Promise.all([...holders, ...arrivals]);
      const replays = [];
      for (const id of refusedIds) {
        const replay = await h.invoke('r1', id);
        replays.push({id, outcome: outcomeOf(replay)});
      }
      const health = await h.lifecycle.health(h.handles.get('r1'));

      assert.deepEqual(
        {
          failedProjections: h.projectedStatuses.filter((s) => s.endsWith(':failed')),
          healthy: health?.status === HEALTH_STATUS.HEALTHY,
          refusals,
          refusedGuestEntries,
          replays,
        },
        {
          failedProjections: [],
          healthy: true,
          refusals: refusedIds.map((id) => ({id, ...TYPED_OVERLOAD_REFUSAL})),
          refusedGuestEntries: [],
          replays: refusedIds.map((id) => ({id, outcome: 'committed'})),
        },
      );
    } finally {
      await h.close();
    }
  });

  it('W1b a typed pre-execution pool refusal lets RequestCellHttpAdapter ' +
    'fail over to the second ready replica (CellDispatchAttemptOwner exclusion)', async () => {
    const h = await createAdmissionHarness({
      poolOptions: {...ONE_PLUS_ONE, maxQueueDepth: 1},
      replicaSuffixes: ['r1', 'r2'],
    });
    try {
      const idempotencyKey = 'w1b-failover-key';
      const adapterInvocationId = createInvocationIdentity(TENANT_ID, idempotencyKey);
      const firstChoice = h.handler.requestBindingRouteResolver.resolve({
        invocationId: adapterInvocationId,
        method: 'POST',
        path: '/cell',
        securityContext: SECURITY_CONTEXT,
      }).replicaId;
      const saturated = firstChoice === h.replicaIdOf('r1') ? 'r1' : 'r2';
      const holderIds = ['w1b-holder-1', 'w1b-holder-2'];
      const holders = await h.startHolders(saturated, holderIds);
      // Occupy the single queue position so the adapter's attempt is refused
      // by the bounded queue in the repaired design as well as today.
      h.hold('w1b-queued');
      let queuedSettled = false;
      const queued = h.invoke(saturated, 'w1b-queued').finally(() => {
        queuedSettled = true;
      });
      await waitFor(
        () => queuedSettled || h.pool(saturated).waiters.length >= 1,
        'w1b-queued enqueued or refused',
      );

      const attemptedReplicas = [];
      const attemptOutcomes = [];
      const adapter = new RequestCellHttpAdapter({
        authenticateRequest: async () => SECURITY_CONTEXT,
        deadlineMs: 20_000,
        routeResolver: h.handler.requestBindingRouteResolver,
        serviceDispatcher: {
          dispatch: async (envelope) => {
            attemptedReplicas.push(envelope.payload.route.replicaId);
            const answer = await h.handler.handleRequestCellInvocation(envelope);
            attemptOutcomes.push(outcomeOf(answer));
            return {answer};
          },
        },
      });
      let response = null;
      let failure = null;
      try {
        response = await adapter.invoke({
          body: {item: 'w1b'},
          headers: {'idempotency-key': idempotencyKey},
          method: 'POST',
          url: 'http://localhost/cell',
        });
      } catch (error) {
        failure = {code: error.code, httpStatus: error.httpStatus, invoked: error.invoked};
      }
      for (const id of [...holderIds, 'w1b-queued']) h.release(id);
      await Promise.all([...holders, queued]);

      assert.deepEqual(
        {
          attemptOutcomes,
          attemptedReplicas,
          failure,
          journal: h.journalFor(adapterInvocationId),
          status: response?.status ?? null,
        },
        {
          attemptOutcomes: [TYPED_OVERLOAD_REFUSAL.outcome, 'committed'],
          attemptedReplicas: [
            firstChoice,
            firstChoice === h.replicaIdOf('r1') ? h.replicaIdOf('r2') : h.replicaIdOf('r1'),
          ],
          failure: null,
          journal: {safeToRetry: false, state: WASM_OPERATION_STATE.COMPLETED},
          status: 200,
        },
      );
    } finally {
      await h.close();
    }
  });

  it('W1c all replicas overloaded surfaces HTTP 429 OVERLOADED (never 503 ' +
    'ROUTE_UNAVAILABLE), never retries invoked:true OVERLOADED, and keyed ' +
    'retry commits once capacity frees', async () => {
    const h = await createAdmissionHarness({
      poolOptions: {...ONE_PLUS_ONE, maxQueueDepth: 1},
      replicaSuffixes: ['r1', 'r2'],
    });
    try {
      const holdAll = [];
      const releaseIds = [];
      for (const suffix of ['r1', 'r2']) {
        const ids = [`w1c-${suffix}-h1`, `w1c-${suffix}-h2`];
        releaseIds.push(...ids);
        holdAll.push(...await h.startHolders(suffix, ids));
        const qId = `w1c-${suffix}-queued`;
        releaseIds.push(qId);
        h.hold(qId);
        let qSettled = false;
        const qPromise = h.invoke(suffix, qId).finally(() => {
          qSettled = true;
        });
        holdAll.push(qPromise);
        await waitFor(
          () => qSettled || h.pool(suffix).waiters.length >= 1,
          `queued waiter on ${suffix}`,
        );
      }

      const key = 'w1c-all-overloaded-key';
      const adapterInvocationId = createInvocationIdentity(TENANT_ID, key);
      const attemptedReplicas = [];
      const adapter = new RequestCellHttpAdapter({
        authenticateRequest: async () => SECURITY_CONTEXT,
        deadlineMs: 20_000,
        routeResolver: h.handler.requestBindingRouteResolver,
        serviceDispatcher: {
          dispatch: async (envelope) => {
            attemptedReplicas.push(envelope.payload.route.replicaId);
            const answer = await h.handler.handleRequestCellInvocation(envelope);
            return {answer};
          },
        },
      });
      let firstFailure = null;
      try {
        await adapter.invoke({
          body: {item: 'w1c'},
          headers: {'idempotency-key': key},
          method: 'POST',
          url: 'http://localhost/cell',
        });
      } catch (error) {
        firstFailure = {
          classification: error.classification,
          code: error.code,
          httpStatus: error.httpStatus,
          invoked: error.invoked,
        };
      }

      // Guard: an invoked:true OVERLOADED failure must NEVER retry/fail over.
      const startedOverloadAttempts = [];
      const noRetryAdapter = new RequestCellHttpAdapter({
        authenticateRequest: async () => SECURITY_CONTEXT,
        deadlineMs: 20_000,
        routeResolver: h.handler.requestBindingRouteResolver,
        serviceDispatcher: {
          dispatch: async (envelope) => {
            startedOverloadAttempts.push(envelope.payload.route.replicaId);
            return {
              answer: {
                handlerProcessed: true,
                invocationOutcome: {
                  classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
                  code: REQUEST_CELL_ROUTE_ERROR_CODE.OVERLOADED,
                  invoked: true,
                  message: 'started invocation must never retry',
                },
                processed: false,
              },
            };
          },
        },
      });
      let startedFailure = null;
      try {
        await noRetryAdapter.invoke({
          body: {item: 'w1c-started'},
          headers: {'idempotency-key': 'w1c-started-no-retry'},
          method: 'POST',
          url: 'http://localhost/cell',
        });
      } catch (error) {
        startedFailure = {code: error.code, invoked: error.invoked};
      }

      // Free capacity and replay the same Idempotency-Key -> commits 200.
      for (const id of releaseIds) h.release(id);
      await Promise.all(holdAll);
      const replayResponse = await adapter.invoke({
        body: {item: 'w1c'},
        headers: {'idempotency-key': key},
        method: 'POST',
        url: 'http://localhost/cell',
      });

      assert.deepEqual(
        {
          attemptedBothReplicas: new Set(attemptedReplicas).size === 2,
          firstFailure,
          journalAfterReplay: h.journalFor(adapterInvocationId),
          replayStatus: replayResponse?.status ?? null,
          startedFailure,
          startedOverloadAttemptCount: startedOverloadAttempts.length,
        },
        {
          attemptedBothReplicas: true,
          firstFailure: {
            classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
            code: REQUEST_CELL_ROUTE_ERROR_CODE.OVERLOADED,
            httpStatus: 429,
            invoked: false,
          },
          journalAfterReplay: {
            safeToRetry: false,
            state: WASM_OPERATION_STATE.COMPLETED,
          },
          replayStatus: 200,
          startedFailure: {
            code: REQUEST_CELL_ROUTE_ERROR_CODE.OVERLOADED,
            invoked: true,
          },
          startedOverloadAttemptCount: 1,
        },
      );
    } finally {
      await h.close();
    }
  });

  for (const scenario of [
    {
      base: 1,
      label: 'base 1 + reserve 1',
      poolOptions: {...ONE_PLUS_ONE, maxQueueDepth: 4},
      reserve: 1,
    },
    {
      base: PRODUCTION_BASE_SLOTS,
      label: 'production defaults 4 + 4, queue 64',
      poolOptions: {},
      reserve: PRODUCTION_RESERVE_SLOTS,
    },
  ]) {
    it('W2 request Cell pool with every slot parent-held queues the next ' +
      `arrival and commits it after a holder releases (${scenario.label})`, async () => {
      const h = await createAdmissionHarness({poolOptions: scenario.poolOptions});
      try {
        const holderIds = Array.from(
          {length: scenario.base + scenario.reserve},
          (_, index) => `w2-holder-${index + 1}`,
        );
        const holders = await h.startHolders('r1', holderIds);

        const arrival = h.invoke('r1', 'w2-arrival');
        const early = await settledWithin(arrival, PENDING_PROBE_MS);
        const queuedWhileSaturated = h.pool('r1').waiters.length;
        const enteredBeforeRelease = h.guestEntries.includes('w2-arrival');
        h.release(holderIds[0]);
        const final = early === STILL_PENDING ? await arrival : early;
        for (const id of holderIds) h.release(id);
        await Promise.all(holders);

        assert.deepEqual(
          {
            arrivalWhileSaturated: outcomeOf(early),
            enteredBeforeRelease,
            finalOutcome: outcomeOf(final),
            journal: h.journalFor('w2-arrival'),
            queuedWhileSaturated,
            workerBudgetRespected:
              h.maxObservedSlots <= scenario.base + scenario.reserve,
          },
          {
            arrivalWhileSaturated: 'still-pending',
            enteredBeforeRelease: false,
            finalOutcome: 'committed',
            journal: {safeToRetry: false, state: WASM_OPERATION_STATE.COMPLETED},
            queuedWhileSaturated: 1,
            workerBudgetRespected: true,
          },
        );
      } finally {
        await h.close();
      }
    });
  }

  it('W2 queue bound and deadline: a queue-full arrival is refused OVERLOADED ' +
    'and a queued arrival whose deadline passes is refused DEADLINE_EXHAUSTED, ' +
    'both invoked:false with the journal CANCELLED+safeToRetry and no leaked waiter',
  async () => {
    const h = await createAdmissionHarness({
      poolOptions: {...ONE_PLUS_ONE, maxQueueDepth: 1},
    });
    try {
      const holderIds = ['w2b-holder-1', 'w2b-holder-2'];
      const holders = await h.startHolders('r1', holderIds);

      let deadlineSettled = false;
      const deadlineArrival = h.invoke('r1', 'w2b-deadline', {
        deadlineMs: Date.now() + 600,
      }).finally(() => {
        deadlineSettled = true;
      });
      await waitFor(
        () => deadlineSettled || h.pool('r1').waiters.length >= 1,
        'w2b-deadline enqueued or refused',
      );
      const queueFull = await settledWithin(
        h.invoke('r1', 'w2b-queue-full'),
        PENDING_PROBE_MS,
      );
      const deadlineOutcome = await settledWithin(deadlineArrival, 3_000);
      const waitersAfterDeadline = h.pool('r1').waiters.length;
      const refusedEntries = h.guestEntries.filter(
        (id) => id === 'w2b-deadline' || id === 'w2b-queue-full',
      );
      for (const id of holderIds) h.release(id);
      await Promise.all(holders);

      assert.deepEqual(
        {
          deadline: {
            journal: h.journalFor('w2b-deadline'),
            outcome: outcomeOf(deadlineOutcome),
          },
          queueFull: {
            journal: h.journalFor('w2b-queue-full'),
            outcome: outcomeOf(queueFull),
          },
          refusedEntries,
          waitersAfterDeadline,
        },
        {
          deadline: {
            journal: {safeToRetry: true, state: WASM_OPERATION_STATE.CANCELLED},
            outcome: {
              classification: REQUEST_CELL_ROUTE_CLASSIFICATION.TERMINAL,
              code: REQUEST_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
              invoked: false,
            },
          },
          queueFull: TYPED_OVERLOAD_REFUSAL,
          refusedEntries: [],
          waitersAfterDeadline: 0,
        },
      );
    } finally {
      await h.close();
    }
  });

  it('W3 admission outcome does not depend on whether a parent-hold reserve ' +
    'slot was still starting when the arrival came', async () => {
    const h = await createAdmissionHarness({
      poolOptions: {...ONE_PLUS_ONE, maxQueueDepth: 4},
    });
    try {
      h.hold('w3-holder-1');
      const holder1 = h.invoke('r1', 'w3-holder-1');
      await h.waitForParentHeld('r1', 1);

      h.closeStartupGate();
      h.hold('w3-holder-2');
      const holder2 = h.invoke('r1', 'w3-holder-2');
      await waitFor(
        () => h.pool('r1').startingSlots.size === 1 && h.pool('r1').waiters.length === 1,
        'reserve slot starting with holder 2 queued for it',
      );
      const duringStartup = h.invoke('r1', 'w3-during-startup');
      const duringEarly = await settledWithin(duringStartup, PENDING_PROBE_MS);

      h.openStartupGate();
      await h.entered('w3-holder-2');
      await h.waitForParentHeld('r1', 2);
      const afterHeld = h.invoke('r1', 'w3-after-held');
      const afterEarly = await settledWithin(afterHeld, PENDING_PROBE_MS);

      h.release('w3-holder-1');
      h.release('w3-holder-2');
      const duringFinal = duringEarly === STILL_PENDING ? await duringStartup : duringEarly;
      const afterFinal = afterEarly === STILL_PENDING ? await afterHeld : afterEarly;
      await Promise.all([holder1, holder2]);

      assert.deepEqual(
        {
          arrivalAfterReserveSlotHeld: {
            early: outcomeOf(afterEarly),
            final: outcomeOf(afterFinal),
          },
          arrivalWhileReserveSlotStarting: {
            early: outcomeOf(duringEarly),
            final: outcomeOf(duringFinal),
          },
        },
        {
          arrivalAfterReserveSlotHeld: {early: 'still-pending', final: 'committed'},
          arrivalWhileReserveSlotStarting: {early: 'still-pending', final: 'committed'},
        },
      );
    } finally {
      await h.close();
    }
  });

  it('W4g an idempotent lifecycle.start reconcile on a running request Cell ' +
    'keeps the pool able to use its parent-hold reserve and its warm slot ' +
    '(no stale-generation expansion decline mislabelled as reserve exhaustion)', async () => {
    const h = await createAdmissionHarness({
      poolOptions: {...ONE_PLUS_ONE, maxQueueDepth: 4},
    });
    try {
      // The production reconcile path: an idempotent START for a request Cell
      // re-runs driver.start -> WasiComponentCellRuntime.start on a healthy pool.
      await h.lifecycle.start(h.handles.get('r1'));
      const replicaId = h.replicaIdOf('r1');
      const generation = {
        pool: h.pool('r1').serviceGeneration,
        runtime: h.cellRuntime.serviceGenerations.get(replicaId),
      };

      const holders = await h.startHolders('r1', ['w4g-holder-1']);
      h.hold('w4g-holder-2');
      const holder2 = h.invoke('r1', 'w4g-holder-2');
      await Promise.race([
        h.entered('w4g-holder-2'),
        holder2,
        sleep(2_000),
      ]);
      const holder2EnteredWhileHolder1Held = h.guestEntries.includes('w4g-holder-2');
      h.release('w4g-holder-1');
      h.release('w4g-holder-2');
      const [, holder2Result] = await Promise.all([Promise.all(holders), holder2]);
      const sequential = outcomeOf(await h.invoke('r1', 'w4g-after'));
      const unownedLiveWorkers = await h.settledUnownedLiveWorkers();

      assert.deepEqual(
        {
          generationsAgree: generation.pool === generation.runtime,
          holder2EnteredWhileHolder1Held,
          holder2Outcome: outcomeOf(holder2Result),
          sequentialAfterRelease: sequential,
          unownedLiveWorkers,
        },
        {
          generationsAgree: true,
          holder2EnteredWhileHolder1Held: true,
          holder2Outcome: 'committed',
          sequentialAfterRelease: 'committed',
          unownedLiveWorkers: 0,
        },
      );
    } finally {
      await h.close();
    }
  });

  it('W4g-concurrent traffic during an idempotent lifecycle.start async ' +
    'health probe sees zero GENERATION_STALE refusals and zero leaked workers', async () => {
    const h = await createAdmissionHarness({
      poolOptions: {...ONE_PLUS_ONE, maxQueueDepth: 4},
    });
    try {
      const replicaId = h.replicaIdOf('r1');
      const genBefore = h.pool('r1').serviceGeneration;
      const realHealth = h.cellRuntime.health.bind(h.cellRuntime);
      let releaseHealth = null;
      let healthEnteredResolve = null;
      const healthEntered = new Promise((resolve) => {
        healthEnteredResolve = resolve;
      });
      const healthGate = new Promise((resolve) => {
        releaseHealth = resolve;
      });
      let gatedOnce = false;
      h.cellRuntime.health = async (id) => {
        if (!gatedOnce && id === replicaId) {
          gatedOnce = true;
          healthEnteredResolve();
          await healthGate;
        }
        return realHealth(id);
      };

      const reconcile = h.lifecycle.start(h.handles.get('r1'));
      await healthEntered;
      const generationDuringProbe = {
        pool: h.pool('r1').serviceGeneration,
        runtime: h.cellRuntime.serviceGenerations.get(replicaId),
      };
      // Exercise concurrent traffic (including reserve scale-up and slot release)
      // while the idempotent start's async health probe is still pending.
      const holders = await h.startHolders('r1', ['w4gc-h1']);
      const concurrent = h.invoke('r1', 'w4gc-concurrent');
      const concurrentOutcome = outcomeOf(await concurrent);
      h.release('w4gc-h1');
      const holderOutcomes = (await Promise.all(holders)).map(outcomeOf);
      releaseHealth();
      await reconcile;

      assert.deepEqual(
        {
          concurrentOutcome,
          generationUnchangedDuringProbe:
            generationDuringProbe.pool === genBefore &&
            generationDuringProbe.runtime === genBefore,
          holderOutcomes,
          slotsAlive: h.pool('r1').slots.length >= 1,
          unownedLiveWorkers: await h.settledUnownedLiveWorkers(),
        },
        {
          concurrentOutcome: 'committed',
          generationUnchangedDuringProbe: true,
          holderOutcomes: ['committed'],
          slotsAlive: true,
          unownedLiveWorkers: 0,
        },
      );
    } finally {
      await h.close();
    }
  });

  it('W4g-drain full lifecycle.stop (unpublishAndStopDriver) racing mid-probe ' +
    'and post-beginDrain idempotent lifecycle.start preserves draining work ' +
    'without force-killing, resurrecting ACTIVE, or projecting FAILED', async () => {
    const h = await createAdmissionHarness({
      poolOptions: {...ONE_PLUS_ONE, maxQueueDepth: 4},
    });
    try {
      const handle = h.handles.get('r1');
      const replicaId = h.replicaIdOf('r1');
      const poolBefore = h.pool('r1');
      const holders = await h.startHolders('r1', ['w4gd-in-flight']);

      const realHealth = h.cellRuntime.health.bind(h.cellRuntime);
      let releaseHealth = null;
      let healthEnteredResolve = null;
      const healthEntered = new Promise((resolve) => {
        healthEnteredResolve = resolve;
      });
      const healthGate = new Promise((resolve) => {
        releaseHealth = resolve;
      });
      let gatedOnce = false;
      h.cellRuntime.health = async (id) => {
        if (!gatedOnce && id === replicaId) {
          gatedOnce = true;
          healthEnteredResolve();
          await healthGate;
        }
        return realHealth(id);
      };

      const reconcileMidProbe = h.lifecycle.start(handle);
      await healthEntered;
      // Full REMOVE_REPLICA stop path through unpublishAndStopDriver while
      // the idempotent start's async health probe is still pending.
      const stopPromise = h.lifecycle.stop(handle, {drainTimeoutMs: 5_000});
      await waitFor(
        () => poolBefore.draining === true &&
          h.projectedStatuses.includes(`${replicaId}:removing`),
        'lifecycle.stop entered drain and projected REMOVING',
      );
      releaseHealth();

      let midProbeRejected = false;
      try {
        await reconcileMidProbe;
      } catch {
        midProbeRejected = true;
      }

      // A second reconcile arriving AFTER beginDrain while graceful stop is
      // still waiting on the in-flight invocation must also never force-kill
      // or resurrect ACTIVE.
      let postBeginDrainRejected = false;
      try {
        await h.lifecycle.start(handle);
      } catch {
        postBeginDrainRejected = true;
      }

      const samePoolPreserved = h.pool('r1') === poolBefore;
      const drainingStillActive = poolBefore.draining === true && poolBefore.stopped === false;
      const inFlightStillPending =
        await settledWithin(holders[0], PENDING_PROBE_MS) === STILL_PENDING;
      const stopStillDraining =
        await settledWithin(stopPromise, PENDING_PROBE_MS) === STILL_PENDING;
      const lateArrival = outcomeOf(await h.invoke('r1', 'w4gd-late'));

      h.release('w4gd-in-flight');
      const [inFlightRaw] = await Promise.all([holders[0], stopPromise]);
      const inFlightOutcome = outcomeOf(inFlightRaw);
      const removingIndex = h.projectedStatuses.indexOf(`${replicaId}:removing`);
      const failedProjections = h.projectedStatuses.filter((entry) => entry.endsWith(':failed'));
      const activeAfterRemoving = removingIndex === -1 ?
        [] :
        h.projectedStatuses.slice(removingIndex + 1).filter((entry) => entry.endsWith(':active'));

      assert.deepEqual(
        {
          activeAfterRemoving,
          drainingStillActive,
          failedProjections,
          inFlightOutcome,
          inFlightStillPending,
          lateArrival,
          midProbeRejected,
          postBeginDrainRejected,
          removingProjected: removingIndex !== -1,
          samePoolPreserved,
          stopStillDraining,
          unownedLiveWorkers: await h.settledUnownedLiveWorkers(),
        },
        {
          activeAfterRemoving: [],
          drainingStillActive: true,
          failedProjections: [],
          inFlightOutcome: 'committed',
          inFlightStillPending: true,
          lateArrival: {
            classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
            code: REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
            invoked: false,
          },
          midProbeRejected: true,
          postBeginDrainRejected: true,
          removingProjected: true,
          samePoolPreserved: true,
          stopStillDraining: true,
          unownedLiveWorkers: 0,
        },
      );
    } finally {
      await h.close();
    }
  });

  it('C1 cancellation (lifecycle.cancelInvocation) of an invocation queued ' +
    'behind a starting worker settles pre-execution, removes the waiter, ' +
    'never runs the guest and leaks no worker', async () => {
    const h = await createAdmissionHarness({
      poolOptions: {...ONE_PLUS_ONE, maxQueueDepth: 4, slotIdleTtlMs: SHORT_IDLE_TTL_MS},
    });
    try {
      h.hold('c1-holder');
      const holder = h.invoke('r1', 'c1-holder');
      await h.waitForParentHeld('r1', 1);

      h.closeStartupGate();
      const cancelled = h.invoke('r1', 'c1-cancelled');
      await waitFor(
        () => h.pool('r1').startingSlots.size === 1 && h.pool('r1').waiters.length === 1,
        'reserve slot starting with the arrival queued for it',
      );
      const cancelAccepted = h.lifecycle.cancelInvocation(TENANT_ID, 'c1-cancelled');
      const cancelledOutcome = await settledWithin(cancelled, 2_000);
      const waitersAfterCancel = h.pool('r1').waiters.length;

      h.openStartupGate();
      await waitFor(() => h.pool('r1').startingSlots.size === 0, 'reserve slot started');
      await sleep(PENDING_PROBE_MS);
      const guestRanAfterCancel = h.guestEntries.includes('c1-cancelled');

      h.release('c1-holder');
      await holder;
      await waitFor(
        () => h.pool('r1').slots.length === 1,
        'pool scales back to minWarmSlots after the cancelled waiter',
        2_000,
      ).catch(() => {});

      assert.deepEqual(
        {
          cancelAccepted,
          guestRanAfterCancel,
          journal: h.journalFor('c1-cancelled'),
          outcome: outcomeOf(cancelledOutcome),
          slotsAfterIdle: h.pool('r1').slots.length,
          unownedLiveWorkers: await h.settledUnownedLiveWorkers(),
          waitersAfterCancel,
        },
        {
          cancelAccepted: true,
          guestRanAfterCancel: false,
          journal: {safeToRetry: true, state: WASM_OPERATION_STATE.CANCELLED},
          outcome: {
            classification: REQUEST_CELL_ROUTE_CLASSIFICATION.TERMINAL,
            code: REQUEST_CELL_ROUTE_ERROR_CODE.CANCELLED,
            invoked: false,
          },
          slotsAfterIdle: 1,
          unownedLiveWorkers: 0,
          waitersAfterCancel: 0,
        },
      );
    } finally {
      await h.close();
    }
  });

  it('C1b caller AbortSignal disconnect while queued returns CANCELLED with ' +
    'invoked:false matching the durable journal CANCELLED+safeToRetry', async () => {
    const h = await createAdmissionHarness({
      poolOptions: {...ONE_PLUS_ONE, maxQueueDepth: 4, slotIdleTtlMs: SHORT_IDLE_TTL_MS},
    });
    try {
      h.hold('c1b-holder');
      const holder = h.invoke('r1', 'c1b-holder');
      await h.waitForParentHeld('r1', 1);

      h.closeStartupGate();
      const callerController = new AbortController();
      const disconnected = h.invoke('r1', 'c1b-signal', {
        signal: callerController.signal,
      });
      await waitFor(
        () => h.pool('r1').startingSlots.size === 1 && h.pool('r1').waiters.length === 1,
        'caller-signal arrival queued behind starting reserve slot',
      );
      callerController.abort();
      const outcome = await settledWithin(disconnected, 2_000);
      const waitersAfterCancel = h.pool('r1').waiters.length;

      h.openStartupGate();
      await waitFor(() => h.pool('r1').startingSlots.size === 0, 'reserve slot started');
      await sleep(PENDING_PROBE_MS);
      const guestRanAfterCancel = h.guestEntries.includes('c1b-signal');

      h.release('c1b-holder');
      await holder;
      await waitFor(
        () => h.journalFor('c1b-signal').state === WASM_OPERATION_STATE.CANCELLED,
        'durable journal settled cancelled',
      );

      assert.deepEqual(
        {
          guestRanAfterCancel,
          journal: h.journalFor('c1b-signal'),
          outcome: outcomeOf(outcome),
          unownedLiveWorkers: await h.settledUnownedLiveWorkers(),
          waitersAfterCancel,
        },
        {
          guestRanAfterCancel: false,
          journal: {safeToRetry: true, state: WASM_OPERATION_STATE.CANCELLED},
          outcome: {
            classification: REQUEST_CELL_ROUTE_CLASSIFICATION.TERMINAL,
            code: REQUEST_CELL_ROUTE_ERROR_CODE.CANCELLED,
            invoked: false,
          },
          unownedLiveWorkers: 0,
          waitersAfterCancel: 0,
        },
      );
    } finally {
      await h.close();
    }
  });

  it('C2 (control) cancellation after guest entry stays invoked:true and ' +
    'AMBIGUOUS with safeToRetry:false so replay never re-runs the guest', async () => {
    const h = await createAdmissionHarness({
      poolOptions: {...ONE_PLUS_ONE, maxQueueDepth: 4},
    });
    try {
      h.hold('c2-started');
      const started = h.invoke('r1', 'c2-started');
      await h.entered('c2-started');
      const cancelAccepted = h.lifecycle.cancelInvocation(TENANT_ID, 'c2-started');
      const cancelledOutcome = await settledWithin(started, 2_000);
      h.release('c2-started');
      const replayOutcome = await h.invoke('r1', 'c2-started');
      const entriesForKey = h.guestEntries.filter((id) => id === 'c2-started').length;

      assert.deepEqual(
        {
          cancelAccepted,
          entriesForKey,
          journal: h.journalFor('c2-started'),
          outcome: outcomeOf(cancelledOutcome),
          replayOutcome: outcomeOf(replayOutcome),
        },
        {
          cancelAccepted: true,
          entriesForKey: 1,
          journal: {safeToRetry: false, state: WASM_OPERATION_STATE.CANCELLED},
          outcome: {
            classification: REQUEST_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS,
            code: REQUEST_CELL_ROUTE_ERROR_CODE.CANCELLED,
            invoked: true,
          },
          replayOutcome: {
            classification: REQUEST_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS,
            code: REQUEST_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS,
            invoked: true,
          },
        },
      );
    } finally {
      await h.close();
    }
  });

  // D1a is a control: today an arrival that reaches the waiter queue (here
  // because a reserve worker is still starting) is already settled by the
  // drain as the typed pre-execution refusal. D1b is the saturated case.
  for (const variant of [
    {holders: ['d1a-holder-1'], label: 'D1a (control) queued behind a starting reserve slot', startupGated: true},
    {holders: ['d1b-holder-1', 'd1b-holder-2'], label: 'D1b queued behind parent-held slots', startupGated: false},
  ]) {
    it(`${variant.label}: saturation while draining settles the queued arrival ` +
      'as the typed pre-execution drain refusal while in-flight holders finish', async () => {
      const h = await createAdmissionHarness({
        poolOptions: {...ONE_PLUS_ONE, maxQueueDepth: 4},
      });
      try {
        const holders = await h.startHolders('r1', variant.holders);
        if (variant.startupGated) h.closeStartupGate();
        const queued = h.invoke('r1', 'd1-queued');
        const early = await settledWithin(queued, PENDING_PROBE_MS);

        const stopping = h.lifecycle.stop(h.handles.get('r1'), {drainTimeoutMs: 5_000});
        const drained = early === STILL_PENDING ? await settledWithin(queued, 2_000) : early;
        h.openStartupGate();
        for (const id of variant.holders) h.release(id);
        const holderOutcomes = (await Promise.all(holders)).map(outcomeOf);
        await stopping;

        assert.deepEqual(
          {
            holderOutcomes,
            queuedEarly: outcomeOf(early),
            queuedGuestEntered: h.guestEntries.includes('d1-queued'),
            queuedJournal: h.journalFor('d1-queued'),
            queuedOnDrain: outcomeOf(drained),
          },
          {
            holderOutcomes: variant.holders.map(() => 'committed'),
            queuedEarly: 'still-pending',
            queuedGuestEntered: false,
            queuedJournal: {safeToRetry: true, state: WASM_OPERATION_STATE.CANCELLED},
            queuedOnDrain: {
              classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
              code: REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
              invoked: false,
            },
          },
        );
      } finally {
        await h.close();
      }
    });
  }

  it('R1 repeated overload/recovery cycles commit every queued arrival and ' +
    'leak no waiters, starting slots, workers or non-terminal journal rows', async () => {
    const h = await createAdmissionHarness({
      poolOptions: {...ONE_PLUS_ONE, maxQueueDepth: 4, slotIdleTtlMs: SHORT_IDLE_TTL_MS},
    });
    const CYCLES = 3;
    try {
      const cycleSummaries = [];
      for (let cycle = 1; cycle <= CYCLES; cycle += 1) {
        const holderIds = [`r1-c${cycle}-holder-1`, `r1-c${cycle}-holder-2`];
        const holders = await h.startHolders('r1', holderIds);
        const arrivals = [`r1-c${cycle}-arrival-1`, `r1-c${cycle}-arrival-2`]
          .map((id) => h.invoke('r1', id));
        await sleep(PENDING_PROBE_MS);
        for (const id of holderIds) h.release(id);
        const outcomes = (await Promise.all([...holders, ...arrivals])).map(outcomeOf);
        const pool = h.pool('r1');
        cycleSummaries.push({
          cycle,
          outcomes,
          startingSlots: pool.startingSlots.size,
          waiters: pool.waiters.length,
        });
      }
      await waitFor(
        () => h.pool('r1').slots.length === 1,
        'pool returns to minWarmSlots after the last cycle',
        2_000,
      ).catch(() => {});
      const nonCompletedRows = [...h.journal.rows.values()]
        .filter((row) => row.state !== WASM_OPERATION_STATE.COMPLETED)
        .map((row) => `${row.idempotency_key}:${row.state}`);

      assert.deepEqual(
        {
          cycleSummaries,
          maxObservedSlotsWithinBudget: h.maxObservedSlots <= 2,
          nonCompletedRows,
          slotsAfterIdle: h.pool('r1').slots.length,
          unownedLiveWorkers: await h.settledUnownedLiveWorkers(),
        },
        {
          cycleSummaries: Array.from({length: CYCLES}, (_, index) => ({
            cycle: index + 1,
            outcomes: ['committed', 'committed', 'committed', 'committed'],
            startingSlots: 0,
            waiters: 0,
          })),
          maxObservedSlotsWithinBudget: true,
          nonCompletedRows: [],
          slotsAfterIdle: 1,
          unownedLiveWorkers: 0,
        },
      );
    } finally {
      await h.close();
    }
  });
});
