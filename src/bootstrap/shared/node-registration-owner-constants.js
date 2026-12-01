import {
  CONTROL_PLANE_PHASE_SCOPE,
} from '../../control-plane/control-plane-system-table-gateway.js';
import {
  NUM,
  STATE,
  TIME_MS,
} from '../../constants/index.js';
import {META_SERVICE_ID} from '../../constants/wasm-meta.js';

const LOCAL_STR_RNTKK = 'Registering node in cluster';
const LOCAL_STR_1PE7K = 'Node registered in cluster';
const LOCAL_STR_VWYJO = 'Failed to register node in cluster';
const LOCAL_STR_1S6CG = 'node_state_reporter';
const LOCAL_STR_V0KZD = 'retryable join admission write failure';
const LOCAL_STR_UPSERT = 'UPSERT';

const LOG_CLUSTER_INCARNATION_FENCE_UNAVAILABLE =
  'Cluster incarnation fence unavailable; durable rejoin stays blocked';
const LOG_META_ENDPOINT_REGISTER_FAILED =
  'Failed to register built-in meta service endpoints';
const LOG_NODE_REGISTER_ERROR_PREFIX =
  'Failed to register node: ';
const LOG_ENDPOINT_REGISTER_ERROR_PREFIX =
  'Failed to register endpoint: ';
const LOG_META_ENDPOINT_REGISTER_ERROR_PREFIX =
  'Failed to register meta endpoint: ';
const LOG_JOIN_ADMISSION_WRITE_RETRY =
  'Retrying join admission system-table write after retryable failure';
const LOG_REUSING_DURABLE_REJOIN_MEMBERSHIP =
  'Reusing existing canonical membership for durable rejoin';
const LOG_RESUMING_JOIN_ADMISSION_PROGRESS =
  'Resuming join admission from canonical membership progress';
const LOG_AUTHORITATIVE_ROW_SOURCE_UNAVAILABLE =
  'Authoritative row source unavailable; join admission defers for retry';
const AUTHORITATIVE_ROW_SOURCE_UNAVAILABLE_MESSAGE =
  'Authoritative control-plane row source unavailable; join admission ' +
  'defers until the authority can answer reads';
const AUTHORITATIVE_ROW_UNAVAILABLE_RETRY_AFTER_MS = TIME_MS.SECOND;
const JOIN_ADMISSION_DELIVERY_PRIORITY = 'critical';
const JOIN_ADMISSION_WRITE_RETRY_TIMEOUT_MS = TIME_MS.SECOND * NUM.THIRTY; // ends-on: the join-admission system-table write is accepted
const JOIN_ADMISSION_PUBLICATION = Object.freeze({
  META_SERVICE_ENDPOINT:
    'built-in meta service endpoint publication',
  NODE_ENDPOINT: 'node websocket endpoint publication',
  NODE_MEMBERSHIP: 'node membership publication',
});
const NODE_REGISTRATION_ERROR = Object.freeze({
  JOIN_ADMISSION_GATEWAY_REQUIRED:
    'Join admission control-plane gateway required for join service registration',
  SYSTEM_TABLE_CACHE_GETTER_REQUIRED:
    'NodeRegistrationOwner requires a getSystemTableCache delegate function',
  SYSTEM_TABLE_CACHE_REQUIRED:
    'SystemTableCache is required to seed join-time registration rows',
  UNSUPPORTED_PUBLICATION_TABLE:
    'Unsupported join publication table for node registration',
  REGISTRATION_UNRESOLVED:
    'Node registration at this boot incarnation was not confirmed',
});
const JOIN_ADMISSION_RESOLUTION_SOURCE = Object.freeze({
  DURABLE_REJOIN_EXISTING_MEMBERSHIP:
    'durable_rejoin_existing_membership',
  EXISTING_PROGRESS:
    'existing_join_admission_progress',
});
const DURABLE_REJOIN_REQUIRED_SERVICE_IDS = Object.freeze([
  META_SERVICE_ID.WASM_META,
  META_SERVICE_ID.ADMIN_META,
]);
const REUSABLE_JOIN_ADMISSION_CONNECTION_STATES = Object.freeze([
  STATE.CONNECTED,
  STATE.READY,
]);
const JOIN_ADMISSION_PHASE_SCOPE = CONTROL_PLANE_PHASE_SCOPE.JOIN;

const hasFunction = (value) => typeof value === 'function';
const normalizeString = (value) =>
  typeof value === 'string' ? value.trim() : '';

const REGISTRATION_FAILURE_TEXT_FIELDS = Object.freeze([
  'failureCode',
  'outcome',
  'entryId',
]);
const REGISTRATION_FAILURE_BOOL_FIELDS = Object.freeze([
  'retryable',
  'deferRetry',
]);

function assignRegistrationFailureCode(target, source) {
  if (typeof source?.code === 'string' && source.code.length > 0) {
    target.code = source.code;
    return;
  }
  if (typeof source?.errorCode === 'string' && source.errorCode.length > 0) {
    target.code = source.errorCode;
  }
}

function copyStructuredRegistrationFailureFields(target, source) {
  if (!source || typeof source !== 'object') {
    return target;
  }
  assignRegistrationFailureCode(target, source);
  for (const field of REGISTRATION_FAILURE_TEXT_FIELDS) {
    if (typeof source[field] === 'string' && source[field].length > 0) {
      target[field] = source[field];
    }
  }
  for (const field of REGISTRATION_FAILURE_BOOL_FIELDS) {
    if (typeof source[field] === 'boolean') {
      target[field] = source[field];
    }
  }
  if (Number.isFinite(source.retryAfterMs)) {
    target.retryAfterMs = Math.floor(source.retryAfterMs);
  }
  if (source.publicationDiagnostics &&
    typeof source.publicationDiagnostics === 'object') {
    target.publicationDiagnostics = source.publicationDiagnostics;
  }
  return target;
}

function resolveRegistrationFailureDetail(result) {
  if (typeof result?.error === 'string' && result.error.length > 0) {
    return result.error;
  }
  if (typeof result?.outcome === 'string' && result.outcome.length > 0) {
    return result.outcome;
  }
  return String(result?.error);
}

function buildRegistrationFailureError(prefix, result) {
  const error = new Error(`${prefix}${resolveRegistrationFailureDetail(result)}`);
  copyStructuredRegistrationFailureFields(error, result);
  if (result?.cause !== undefined) {
    error.cause = result.cause;
  } else if (result && typeof result === 'object') {
    error.cause = result;
  }
  return error;
}

export {
  AUTHORITATIVE_ROW_SOURCE_UNAVAILABLE_MESSAGE,
  AUTHORITATIVE_ROW_UNAVAILABLE_RETRY_AFTER_MS,
  DURABLE_REJOIN_REQUIRED_SERVICE_IDS,
  JOIN_ADMISSION_DELIVERY_PRIORITY,
  JOIN_ADMISSION_PHASE_SCOPE,
  JOIN_ADMISSION_PUBLICATION,
  JOIN_ADMISSION_RESOLUTION_SOURCE,
  JOIN_ADMISSION_WRITE_RETRY_TIMEOUT_MS,
  LOCAL_STR_1PE7K,
  LOCAL_STR_1S6CG,
  LOCAL_STR_RNTKK,
  LOCAL_STR_UPSERT,
  LOCAL_STR_V0KZD,
  LOCAL_STR_VWYJO,
  LOG_AUTHORITATIVE_ROW_SOURCE_UNAVAILABLE,
  LOG_CLUSTER_INCARNATION_FENCE_UNAVAILABLE,
  LOG_ENDPOINT_REGISTER_ERROR_PREFIX,
  LOG_JOIN_ADMISSION_WRITE_RETRY,
  LOG_META_ENDPOINT_REGISTER_ERROR_PREFIX,
  LOG_META_ENDPOINT_REGISTER_FAILED,
  LOG_NODE_REGISTER_ERROR_PREFIX,
  LOG_RESUMING_JOIN_ADMISSION_PROGRESS,
  LOG_REUSING_DURABLE_REJOIN_MEMBERSHIP,
  NODE_REGISTRATION_ERROR,
  REUSABLE_JOIN_ADMISSION_CONNECTION_STATES,
  assignRegistrationFailureCode,
  buildRegistrationFailureError,
  copyStructuredRegistrationFailureFields,
  hasFunction,
  normalizeString,
};
