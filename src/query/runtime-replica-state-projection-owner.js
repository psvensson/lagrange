import {readStateField} from '../utils/state-field-read.js';
import {EventEmitter} from 'node:events';
import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {
  getControlPlaneErrorCode,
  getControlPlaneRetryAfterMs,
  isRetryableControlPlaneError,
} from '../control-plane/control-plane-error-classification.js';
import {OwnerKeyReconcileQueue} from
  '../workflow/owner-key-reconcile-queue.js';
import {
  isValidServicesOwner,
  projectRuntimeReplicaServicesRow,
} from './runtime-replica-state-projection.js';
import {RUNTIME_REPLICA_STATE_PROJECTION_STATE} from
  '../runtime/service-runtime-state-projection-handoff.js';

const RUNTIME_REPLICA_STATE_PROJECTION_EVENT = Object.freeze({
  ACCEPTED: 'runtime_replica_state_projection_accepted',
  APPLIED: 'runtime_replica_state_projection_applied',
  RETRYING: 'runtime_replica_state_projection_retrying',
  FAILED: 'runtime_replica_state_projection_failed',
  SHUTDOWN: 'runtime_replica_state_projection_shutdown',
});

const PROJECTION_OWNER_NAME = 'runtime-replica-state-projection-owner';
const PROJECTION_RECONCILE_REASON = 'runtime_replica_state_projection';
const PROJECTION_FAILURE_REASON = 'runtime_replica_state_projection_failed';
const PROJECTION_OWNER_REQUIRED_ERROR =
  'RuntimeReplicaStateProjectionOwner requires ServicesOwner';
const PROJECTION_MAX_CONCURRENCY = 4;
const LOCAL_STR_FUNCTION = 'function';
// ends-on: REMOVING services row update commits on services-p1 before worker drain
const DEFAULT_REMOVING_PROJECTION_WAIT_BOUND_MS = 5_000;
const REMOVING_PROJECTION_WAIT = Object.freeze({
  awaited: 'REMOVING services row update commits on services-p1 before worker drain',
  wait: 'REMOVING_PROJECTION_WAIT_BOUND_MS',
});
const REMOVING_PROJECTION_WAIT_EXPIRED_ERROR =
  'Runtime replica REMOVING state projection wait bound expired';

function resolvePositiveWaitBoundMs(candidate, defaultMs) {
  return typeof candidate === 'number' &&
    Number.isFinite(candidate) &&
    candidate > 0 ?
    candidate :
    defaultMs;
}

function awaitWithProjectionWaitBound(promise, waitBoundMs, scope) {
  const startedAtMs = Date.now();
  let timer = null;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (handler, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      handler(value);
    };
    timer = setTimeout(() => {
      reportWaitBoundSpent(null, {
        ...REMOVING_PROJECTION_WAIT,
        boundMs: waitBoundMs,
        startedAtMs,
        lastObserved: {status: scope.status},
        scope: {serviceId: scope.serviceId},
      });
      finish(reject, new Error(REMOVING_PROJECTION_WAIT_EXPIRED_ERROR));
    }, waitBoundMs);
    Promise.resolve(promise).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

function cloneProjectionContext(serviceId, stateRow, context = {}) {
  return Object.freeze({
    serviceId,
    stateRow: Object.freeze({...stateRow}),
    causeId:
      typeof context?.causeId === 'string' ? context.causeId : null,
  });
}

function buildProjectionFailureEvent(serviceId, context, error) {
  const retryable = isRetryableControlPlaneError(error);
  return {
    eventName: retryable ?
      RUNTIME_REPLICA_STATE_PROJECTION_EVENT.RETRYING :
      RUNTIME_REPLICA_STATE_PROJECTION_EVENT.FAILED,
    payload: {
      serviceId,
      status: readStateField(context?.stateRow?.status),
      causeId: context?.causeId || null,
      retryable,
      retryAfterMs: retryable ?
        getControlPlaneRetryAfterMs(error) :
        null,
      error,
    },
  };
}

class RuntimeReplicaStateProjectionOwner extends EventEmitter {
  constructor(options = {}) {
    super();
    if (!isValidServicesOwner(options.servicesOwner)) {
      throw new Error(PROJECTION_OWNER_REQUIRED_ERROR);
    }
    this.hostNodeId = options.hostNodeId || null;
    this.servicesOwner = options.servicesOwner;
    this.removingProjectionWaitBoundMs = resolvePositiveWaitBoundMs(
      options.removingProjectionWaitBoundMs,
      DEFAULT_REMOVING_PROJECTION_WAIT_BOUND_MS,
    );
    this.stopped = false;
    this.reconcileQueue =
      options.reconcileQueue ||
      new OwnerKeyReconcileQueue({
        name: PROJECTION_OWNER_NAME,
        maxConcurrency: PROJECTION_MAX_CONCURRENCY,
        reconcileFn: (serviceId, _reasons, context) =>
          this.reconcile(serviceId, context),
        retryPolicy: {
          isRetryableError: isRetryableControlPlaneError,
          getRetryAfterMs: getControlPlaneRetryAfterMs,
          getFailureReason: (error) =>
            getControlPlaneErrorCode(error) || PROJECTION_FAILURE_REASON,
          // A pending projection carrying a different replica status is a
          // newer lifecycle submission: the older failed projection is
          // superseded and must not retry over it (a retained CREATED
          // retry can never overwrite a later ACTIVE).
          shouldResetAttempts: (retryContext, pendingContext) =>
            retryContext?.stateRow?.status !== undefined &&
            pendingContext?.stateRow?.status !== undefined &&
            retryContext.stateRow.status !== pendingContext.stateRow.status,
        },
      });
  }

  submit(serviceId, stateRow, context = {}) {
    const projectionContext = cloneProjectionContext(
      serviceId,
      stateRow,
      context,
    );
    if (this.stopped) {
      return Object.freeze({
        retained: false,
        state: RUNTIME_REPLICA_STATE_PROJECTION_STATE.STOPPED,
        serviceId,
        status: readStateField(stateRow?.status),
      });
    }
    this.reconcileQueue.enqueue(
      serviceId,
      PROJECTION_RECONCILE_REASON,
      projectionContext,
    );
    const accepted = Object.freeze({
      retained: true,
      state: RUNTIME_REPLICA_STATE_PROJECTION_STATE.RETAINED,
      serviceId,
      status: readStateField(stateRow?.status),
      causeId: projectionContext.causeId,
    });
    this.emit(
      RUNTIME_REPLICA_STATE_PROJECTION_EVENT.ACCEPTED,
      accepted,
    );
    return accepted;
  }

  async submitAndWait(serviceId, stateRow, context = {}) {
    const projectionContext = cloneProjectionContext(
      serviceId,
      stateRow,
      context,
    );
    const status = readStateField(stateRow?.status);
    if (this.stopped) {
      return Object.freeze({
        retained: false,
        state: RUNTIME_REPLICA_STATE_PROJECTION_STATE.STOPPED,
        serviceId,
        status,
      });
    }
    const waitBoundMs = resolvePositiveWaitBoundMs(
      context?.waitBoundMs,
      this.removingProjectionWaitBoundMs,
    );
    const accepted = Object.freeze({
      retained: true,
      state: RUNTIME_REPLICA_STATE_PROJECTION_STATE.RETAINED,
      serviceId,
      status,
      causeId: projectionContext.causeId,
    });
    const completion = this.reconcileQueue.enqueueAndWait(
      serviceId,
      PROJECTION_RECONCILE_REASON,
      projectionContext,
    );
    this.emit(
      RUNTIME_REPLICA_STATE_PROJECTION_EVENT.ACCEPTED,
      accepted,
    );
    await awaitWithProjectionWaitBound(
      completion,
      waitBoundMs,
      {serviceId, status},
    );
    return Object.freeze({
      applied: true,
      causeId: projectionContext.causeId,
      retained: false,
      serviceId,
      status,
    });
  }

  async reconcile(serviceId, context = {}) {
    const stateRow = context?.stateRow || {};
    try {
      await projectRuntimeReplicaServicesRow(
        this.servicesOwner,
        this.hostNodeId,
        serviceId,
        stateRow,
      );
      if (this.stopped) {
        return;
      }
      this.emit(RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED, {
        serviceId,
        status: readStateField(stateRow.status),
        causeId: context?.causeId || null,
      });
    } catch (error) {
      const failureEvent = buildProjectionFailureEvent(
        serviceId,
        context,
        error,
      );
      if (!this.stopped) {
        this.emit(failureEvent.eventName, failureEvent.payload);
      }
      throw error;
    }
  }

  getDiagnostics() {
    return {
      owner: PROJECTION_OWNER_NAME,
      ...this.reconcileQueue.getDiagnostics(),
    };
  }

  shutdown() {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    if (
      this.reconcileQueue &&
      typeof this.reconcileQueue.shutdown === LOCAL_STR_FUNCTION
    ) {
      this.reconcileQueue.shutdown();
    }
    this.emit(RUNTIME_REPLICA_STATE_PROJECTION_EVENT.SHUTDOWN, {
      owner: PROJECTION_OWNER_NAME,
    });
  }
}

export {
  RUNTIME_REPLICA_STATE_PROJECTION_EVENT,
  RuntimeReplicaStateProjectionOwner,
};
