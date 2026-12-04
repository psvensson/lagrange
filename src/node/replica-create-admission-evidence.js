import {mintServiceRowCreatedAt} from './service-row-incarnation.js';
import {OperationType} from '../rebalancer/replica-status.js';
import {CREATE_ADMISSION_STATE} from './replica-create-admission-state.js';

const createAdmissionEvidence = new WeakSet();
const INVALID_REPLICA_CREATE_ADMISSION_EVIDENCE = null;
const ATTEMPT_TOKEN_COLUMN = 'create_admission_attempt_token';
const ATTEMPT_SEQ_COLUMN = 'create_admission_attempt_seq';
const PREVIOUS_ATTEMPT_TOKEN_COLUMN = 'create_admission_previous_attempt_token';
const REPLICA_CREATE_INSTALL_AUTHORITY_FIELDS = Object.freeze([
  'operationId', 'operationType', 'entityType', 'entityId', 'partitionId',
  'replicaId', 'targetNodeId', 'admissionToken', 'attemptToken', 'attemptSeq',
  'workflowUpdatedAt', 'replicaCreatedAt',
]);
const REPLICA_CREATE_INSTALL_AUTHORITY_STRING_FIELDS = Object.freeze(
  REPLICA_CREATE_INSTALL_AUTHORITY_FIELDS.slice(0, 9));

function sealReplicaCreateAdmissionEvidence(record) {
  const evidence = Object.freeze({...record});
  createAdmissionEvidence.add(evidence);
  return evidence;
}

function reserveReplicaCreateAdmissionGeneration(record, timestamp) {
  return sealReplicaCreateAdmissionEvidence({
    ...record,
    replicaCreatedAt: mintServiceRowCreatedAt(timestamp),
  });
}

function adoptReplicaCreateAdmissionGeneration(record) {
  if (!Number.isSafeInteger(record?.replicaCreatedAt) ||
      typeof record?.admissionToken !== 'string' ||
      typeof record?.attemptToken !== 'string' ||
      !Number.isSafeInteger(record?.attemptSeq)) {
    return INVALID_REPLICA_CREATE_ADMISSION_EVIDENCE;
  }
  return sealReplicaCreateAdmissionEvidence(record);
}

function isReplicaCreateAdmissionEvidence(value) {
  return value !== null && typeof value === 'object' &&
    createAdmissionEvidence.has(value);
}

function isReplicaCreateInstallAuthority(value) {
  if (value === null || typeof value !== 'object' ||
      Object.keys(value).length !== REPLICA_CREATE_INSTALL_AUTHORITY_FIELDS.length ||
      !REPLICA_CREATE_INSTALL_AUTHORITY_FIELDS.every((field) =>
        Object.hasOwn(value, field))) return false;
  return REPLICA_CREATE_INSTALL_AUTHORITY_STRING_FIELDS.every((field) =>
    typeof value[field] === 'string' &&
      value[field].length > 0) &&
    Number.isSafeInteger(value.attemptSeq) && value.attemptSeq > 0 &&
    Number.isSafeInteger(value.workflowUpdatedAt) &&
    Number.isSafeInteger(value.replicaCreatedAt);
}

function replicaCreateInstallAuthority(evidence) {
  if (!isReplicaCreateAdmissionEvidence(evidence)) return false;
  return Object.freeze(Object.fromEntries(
    REPLICA_CREATE_INSTALL_AUTHORITY_FIELDS.map(
      (field) => [field, evidence[field]]),
  ));
}

function replicaCreateInstallAuthoritiesEqual(left, right) {
  return isReplicaCreateInstallAuthority(left) &&
    isReplicaCreateInstallAuthority(right) &&
    REPLICA_CREATE_INSTALL_AUTHORITY_FIELDS.every((field) =>
      left[field] === right[field]);
}

function nullableSafeInteger(value) {
  if (value === null || value === undefined || value === '') return null;
  const normalized = Number(value);
  return Number.isSafeInteger(normalized) ? normalized : null;
}

function normalizedString(value) {
  return String(value ?? '').trim();
}

function normalizeCreateAdmissionRequest(request, nodeId) {
  const src = request ?? {};
  return {
    operationId: normalizedString(src.operationId),
    operationType: src.operationType ?? null,
    entityType: src.entityType ?? null,
    entityId: normalizedString(src.entityId),
    partitionId: normalizedString(src.partitionId),
    replicaId: normalizedString(src.replicaId),
    targetNodeId: nodeId,
    admissionToken: normalizedString(src.admissionToken),
    attemptToken: normalizedString(src.attemptToken),
    attemptSeq: nullableSafeInteger(src.attemptSeq),
    workflowUpdatedAt: nullableSafeInteger(src.workflowUpdatedAt),
  };
}

function isValidCreateAdmissionRequest(request) {
  const isCreateOp = request.operationType === OperationType.ADD ||
    request.operationType === OperationType.REPLACE;
  const requiredFields = [
    request.operationId, request.entityType, request.entityId,
    request.partitionId, request.replicaId, request.targetNodeId,
    request.admissionToken, request.attemptToken,
  ];
  return isCreateOp && requiredFields.every(Boolean) &&
    Number.isSafeInteger(request.attemptSeq) && request.attemptSeq > 0 &&
    Number.isSafeInteger(request.workflowUpdatedAt);
}

function prioritizeExpectedStates(currentState, states) {
  if (!currentState || !states.includes(currentState) || states[0] === currentState) {
    return states;
  }
  return [currentState, ...states.filter((state) => state !== currentState)];
}

function buildAppliedClaimEvidence(request, reserved, ownerIncarnation) {
  return adoptReplicaCreateAdmissionGeneration({
    operationId: request.operationId,
    operationType: request.operationType,
    entityType: request.entityType,
    entityId: request.entityId,
    partitionId: request.partitionId,
    replicaId: request.replicaId,
    targetNodeId: request.targetNodeId,
    admissionState: CREATE_ADMISSION_STATE.ADMITTED,
    admissionToken: request.admissionToken,
    attemptToken: request.attemptToken,
    previousAttemptToken: null,
    attemptSeq: request.attemptSeq,
    workflowUpdatedAt: request.workflowUpdatedAt,
    ownerIncarnation,
    replicaCreatedAt: reserved.replicaCreatedAt,
    operationTerminal: false,
  });
}

function buildAppliedAdvanceEvidence(evidence, nextState, data, ownerIncarnation) {
  const attemptToken = Object.hasOwn(data, ATTEMPT_TOKEN_COLUMN) ?
    data.create_admission_attempt_token :
    evidence.attemptToken;
  const previousAttemptToken = Object.hasOwn(data, PREVIOUS_ATTEMPT_TOKEN_COLUMN) ?
    (data.create_admission_previous_attempt_token || null) :
    (evidence.previousAttemptToken || null);
  const attemptSeq = Object.hasOwn(data, ATTEMPT_SEQ_COLUMN) ?
    data.create_admission_attempt_seq :
    evidence.attemptSeq;
  return adoptReplicaCreateAdmissionGeneration({
    operationId: evidence.operationId,
    operationType: evidence.operationType,
    entityType: evidence.entityType,
    entityId: evidence.entityId,
    partitionId: evidence.partitionId,
    replicaId: evidence.replicaId,
    targetNodeId: evidence.targetNodeId,
    admissionState: nextState,
    admissionToken: evidence.admissionToken,
    attemptToken,
    previousAttemptToken,
    attemptSeq,
    workflowUpdatedAt: evidence.workflowUpdatedAt,
    ownerIncarnation,
    replicaCreatedAt: evidence.replicaCreatedAt,
    operationTerminal: evidence.operationTerminal === true,
  });
}

export {
  adoptReplicaCreateAdmissionGeneration,
  buildAppliedAdvanceEvidence,
  buildAppliedClaimEvidence,
  isReplicaCreateAdmissionEvidence,
  isReplicaCreateInstallAuthority,
  isValidCreateAdmissionRequest,
  normalizeCreateAdmissionRequest,
  nullableSafeInteger,
  prioritizeExpectedStates,
  replicaCreateInstallAuthority,
  replicaCreateInstallAuthoritiesEqual,
  reserveReplicaCreateAdmissionGeneration,
};
