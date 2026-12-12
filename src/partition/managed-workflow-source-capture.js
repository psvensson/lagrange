/** Pre-cutover recovery decisions for an uncertified source snapshot. */
import {abortChange} from './managed-workflow-record-changes.js';
import {RECORD_CHANGE_REFUSAL, refuseRecordChange} from './managed-workflow-record-store.js';
import {PARTITION_TRANSITION_STATE as STATE} from './partition-constants.js';
import {SOURCE_PIN_REFUSAL} from './partition-committed-statement-outcome-constants.js';
import {workflowHasUncertifiedCatchup} from './partition-source-snapshot-checkpoint.js';

// A retained READY from before source transaction exclusion can be retried
// from the original source only before epoch promotion. Check the same
// attempt and evidence at the serialized TABLES write, including takeover.
export function committedCaptureAbort(workflow, stepResult) {
  return workflow?.status === STATE.FAILED &&
    workflow.metadata.failure?.classification === SOURCE_PIN_REFUSAL.UNCERTIFIED &&
    workflow.metadata.workflowAttempt === stepResult?.abortedCaptureAttempt;
}

export function uncertifiedCaptureAbortStep(workflow, family, states, ownership) {
  if (!states.has(workflow.status) || !workflowHasUncertifiedCatchup(workflow, family)) return null;
  const {workflowId} = workflow;
  const {workflowAttempt, targetPartitionVersion} = workflow.metadata;
  const reason = SOURCE_PIN_REFUSAL.UNCERTIFIED;
  const abort = abortChange(states, {classification: reason, message: reason, retryable: true});
  return {nextStep: STATE.FAILED, reason, fenceToken: ownership.fenceToken,
    ownerId: ownership.ownerId, result: {abortedCaptureAttempt: workflowAttempt},
    change: (record) =>
      record.workflowId === workflowId && record.metadata.workflowAttempt === workflowAttempt &&
      record.metadata.targetPartitionVersion === targetPartitionVersion &&
      workflowHasUncertifiedCatchup(record, family) ? abort(record) :
        refuseRecordChange(RECORD_CHANGE_REFUSAL.STATE_NOT_EXPECTED)};
}
