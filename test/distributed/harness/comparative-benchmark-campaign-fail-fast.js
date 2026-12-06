/**
 * Campaign-level fail-fast dependency owner for comparative benchmarks.
 *
 * When a fresh deployment for a target fails during deployment readiness with a
 * genuine product formation failure (readiness_exhausted, neither observer
 * infrastructure nor watchdog/signal interruption), subsequent dependent runs
 * in the same campaign for that target are not executed and receive an explicit
 * `not-executed` disposition citing the triggering run and failure code.
 */
import {
  arrayFilter,
  arrayMap,
  arraySome,
  objectFreeze,
} from './real-product-captured-intrinsics.js';
import {DEPLOYMENT_FAILURE} from './real-product-deployment-contract.js';

const RUN_STATE = objectFreeze({
  COMPLETED: 'completed',
  FAILED: 'failed',
  INTERRUPTED: 'interrupted',
  BLOCKED: 'blocked',
  PRODUCT_FAILURE: 'product-failure',
  NOT_EXECUTED: 'not-executed',
});

const COMMON_FORMATION_FAILURE_SKIP_CODE = 'not_executed_after_common_formation_failure';
const DEPENDENCY_FORMATION_FAILED_EVENT = 'dependency-formation-failed';
const READINESS_SETUP_FAILURE_CLASS = 'product_error';
const INFRASTRUCTURE_SETUP_FAILURE_CLASS = 'infrastructure_error';
const INTERRUPTED_SETUP_FAILURE_CLASS = 'interrupted';

function isInterruptedFailure(error, signal) {
  return Boolean(
    error?.code === DEPLOYMENT_FAILURE.WATCHDOG_STOPPED ||
    error?.aborted === true ||
    error?.diagnostic?.aborted === true ||
    signal?.aborted === true,
  );
}

function isDeadlineExpiredReadinessExhaustion(error) {
  return error?.code === DEPLOYMENT_FAILURE.READINESS_EXHAUSTED &&
    (error?.deadlineExpired === true || error?.diagnostic?.deadlineExpired === true);
}

function isObserverInfrastructureFailure(error) {
  if (isDeadlineExpiredReadinessExhaustion(error)) return false;
  return Boolean(
    error?.observerInfrastructure === true ||
    error?.diagnostic?.observerInfrastructure === true,
  );
}

function isTimedOutFailure(error) {
  return Boolean(error?.timedOut === true || error?.diagnostic?.timedOut === true);
}

function isTransportFailure(error) {
  return Boolean(error?.transportError === true || error?.diagnostic?.transportError === true);
}

function classifySetupFailureClass({interrupted, observerInfrastructure, isReadiness}) {
  if (interrupted) return INTERRUPTED_SETUP_FAILURE_CLASS;
  if (observerInfrastructure) return INFRASTRUCTURE_SETUP_FAILURE_CLASS;
  if (isReadiness) return READINESS_SETUP_FAILURE_CLASS;
  return null;
}

function isNotExecutedRun(run) {
  return run?.execution?.state === RUN_STATE.NOT_EXECUTED;
}

function partitionNotExecutedEntries(entries) {
  const executed = arrayFilter(entries, (entry) => !isNotExecutedRun(entry?.run));
  const notExecuted = arrayFilter(entries, (entry) => isNotExecutedRun(entry?.run));
  return {
    executed,
    notExecuted,
    notExecutedRunIds: arrayMap(notExecuted, (entry) => entry.run.runId),
  };
}

function admitPartitionedNotExecutedRuns({
  claim,
  executed,
  notExecuted,
  evidence,
  defectIds,
  setReasons,
  checkEntry,
  isNonBlockingReason,
  buildCell,
  admittedCell,
  statuses,
  semanticGateFailedReason,
}) {
  const notExecReasons = [...setReasons];
  for (const entry of notExecuted) notExecReasons.push(...checkEntry(entry));
  if (executed.length === 0) {
    return buildCell(claim, statuses.NOT_MEASURED, {
      reasons: notExecReasons,
      defectIds,
      evidence,
    });
  }
  const execReasons = [];
  for (const entry of executed) execReasons.push(...checkEntry(entry));
  const allReasons = [...notExecReasons, ...execReasons];
  if (arraySome([...setReasons, ...execReasons], (r) => !isNonBlockingReason(r))) {
    return buildCell(claim, statuses.INVALID_MEASUREMENT, {
      reasons: allReasons,
      defectIds,
      evidence,
    });
  }
  const notes = arrayFilter([...new Set(allReasons)].sort(), (r) => r !== semanticGateFailedReason);
  const cell = admittedCell(claim, executed, evidence, defectIds, notes);
  return cell.status === statuses.PRODUCT_FAILURE ? cell :
    buildCell(claim, statuses.INVALID_MEASUREMENT, {
      reasons: allReasons,
      defectIds,
      evidence,
    });
}

function commonFormationDependencyKeyOf(run) {
  if (!run || typeof run !== 'object') return null;
  return typeof run.targetId === 'string' && run.targetId !== '' ? run.targetId : null;
}

function isReadinessExhaustedCode(error, failure) {
  if (error?.code !== DEPLOYMENT_FAILURE.READINESS_EXHAUSTED) return false;
  return !failure || failure.code === DEPLOYMENT_FAILURE.READINESS_EXHAUSTED;
}

function isNonProductFormationCause(error, failure, signal) {
  if (isInterruptedFailure(error, signal) || failure?.aborted === true) return true;
  return isObserverInfrastructureFailure(error) || failure?.observerInfrastructure === true;
}

function isGenuineFormationReadinessFailure({
  run,
  error,
  failure,
  signal = null,
  formationDeployFailed = false,
}) {
  if (!formationDeployFailed || run?.freshDeployment === false) return false;
  if (!isReadinessExhaustedCode(error, failure)) return false;
  return !isNonProductFormationCause(error, failure, signal);
}

function createCampaignFormationFailFastTracker() {
  const failuresByKey = new Map();
  return {
    getFailureForRun(run) {
      const key = commonFormationDependencyKeyOf(run);
      return key === null ? null : (failuresByKey.get(key) ?? null);
    },
    recordIfCommonFormationFailure({
      run,
      error,
      failure,
      signal = null,
      formationDeployFailed = false,
    }) {
      if (!isGenuineFormationReadinessFailure({
        run,
        error,
        failure,
        signal,
        formationDeployFailed,
      })) {
        return null;
      }
      const key = commonFormationDependencyKeyOf(run);
      if (key === null) return null;
      const existing = failuresByKey.get(key);
      if (existing) return existing;
      const cause = objectFreeze({
        dependencyKey: key,
        targetId: run.targetId,
        runId: run.runId,
        failureCode: failure?.code ?? error.code,
        message: failure?.message ?? String(error?.message ?? error),
      });
      failuresByKey.set(key, cause);
      return cause;
    },
  };
}

function buildNotExecutedAfterFormationFailure({run, cause, startedAt}) {
  const message = `run ${run.runId} was not executed because common formation for target ` +
    `${cause.targetId} failed in ${cause.runId} (${cause.failureCode})`;
  return {
    state: RUN_STATE.NOT_EXECUTED,
    failure: {
      code: COMMON_FORMATION_FAILURE_SKIP_CODE,
      reason: cause.failureCode,
      dependencyRunId: cause.runId,
      dependencyTargetId: cause.targetId,
      message,
      diagnostic: {
        triggeredByRunId: cause.runId,
        triggeredByFailureCode: cause.failureCode,
        targetId: cause.targetId,
      },
    },
    events: [{
      kind: DEPENDENCY_FORMATION_FAILED_EVENT,
      triggeredByRunId: cause.runId,
      failureCode: cause.failureCode,
      observedAt: startedAt,
    }],
  };
}

export {
  COMMON_FORMATION_FAILURE_SKIP_CODE,
  DEPENDENCY_FORMATION_FAILED_EVENT,
  INFRASTRUCTURE_SETUP_FAILURE_CLASS,
  INTERRUPTED_SETUP_FAILURE_CLASS,
  READINESS_SETUP_FAILURE_CLASS,
  RUN_STATE,
  admitPartitionedNotExecutedRuns,
  buildNotExecutedAfterFormationFailure,
  classifySetupFailureClass,
  createCampaignFormationFailFastTracker,
  isInterruptedFailure,
  isNotExecutedRun,
  isObserverInfrastructureFailure,
  isTimedOutFailure,
  isTransportFailure,
  partitionNotExecutedEntries,
};
