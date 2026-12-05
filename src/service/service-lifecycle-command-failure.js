/**
 * Failure vocabulary and result projection of the service lifecycle command
 * owner (extracted from service-lifecycle-command-owner.js, which re-exports
 * the public names). failureResult is the ONE projection of a command
 * failure onto the lifecycle SQL result that the PostgreSQL wire encodes.
 */

import {ServiceInstallCatalogError} from '../control-plane/owners/index.js';
import {
  RUNTIME_ACCESS_POLICY_ERROR_CODE,
  RuntimeAccessPolicyError,
} from '../control-plane/owners/runtime-access-policy-owner.js';
import {DeploymentBindingError} from
  '../control-plane/owners/deployment-binding-contract.js';
import {deepFreeze} from '../utils/deep-freeze.js';
import {
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ArtifactPayloadStoreError,
} from './artifact-payload-store.js';
import {
  CALL_OUTCOME_CLASS,
  CallCellRoutingError,
  publicCallOutcomeOf,
} from './call-cell-routing-contract.js';
import {SERVICE_LIFECYCLE_COMMAND as SERVICE_LIFECYCLE_SQL_COMMAND} from
  './service-lifecycle-command-contract.js';

const SERVICE_LIFECYCLE_COMMAND_FAILED_MESSAGE =
  'service lifecycle command failed';

const SERVICE_LIFECYCLE_COMMAND_ERROR_CODE = Object.freeze({
  ACCESS_POLICY_REJECTED: 'service_lifecycle_access_policy_rejected',
  ACCESS_POLICY_UNAVAILABLE: 'service_lifecycle_access_policy_unavailable',
  ARTIFACT_NOT_SEALED: 'service_lifecycle_artifact_not_sealed',
  ARTIFACT_REJECTED: 'service_lifecycle_artifact_rejected',
  ARTIFACT_SOURCE_RETIRED: 'service_lifecycle_artifact_source_retired',
  CATALOG_REJECTED: 'service_lifecycle_catalog_rejected',
  BINDING_REJECTED: 'service_lifecycle_binding_rejected',
  CALL_INVOCATION_FAILED: 'service_lifecycle_call_invocation_failed',
  DEPENDENCY_REQUIRED: 'service_lifecycle_dependency_required',
  IDEMPOTENCY_CONFLICT: 'service_lifecycle_idempotency_conflict',
  INVALID_CONFIG: 'service_lifecycle_invalid_config',
  INVALID_IDEMPOTENCY_KEY: 'service_lifecycle_invalid_idempotency_key',
  INVALID_SECURITY_CONTEXT: 'service_lifecycle_invalid_security_context',
  INVALID_SERVICE_NAME: 'service_lifecycle_invalid_service_name',
  LEGACY_ARTIFACT_ABI_UNSUPPORTED: 'LEGACY_ARTIFACT_ABI_UNSUPPORTED',
  MANIFEST_REJECTED: 'service_lifecycle_manifest_rejected',
  PAYLOAD_MISSING: 'service_lifecycle_payload_missing',
  PAYLOAD_RECLAIMING: 'service_lifecycle_payload_reclaiming',
  PENDING_UPLOAD_LIMIT_EXCEEDED:
    'service_lifecycle_pending_upload_limit_exceeded',
  SERVICE_NOT_FOUND: 'service_lifecycle_service_not_found',
  SIGNATURE_POLICY_INVALID: 'service_lifecycle_signature_policy_invalid',
  SOURCE_UNSUPPORTED: 'service_lifecycle_source_unsupported',
  STORE_UNAVAILABLE: 'service_lifecycle_store_unavailable',
  UNSUPPORTED_COMMAND: 'service_lifecycle_unsupported_command',
});

const SERVICE_LIFECYCLE_COMMAND_STAGE = Object.freeze({
  ACCESS_POLICY: 'access_policy_submission',
  ARTIFACT: 'artifact_resolution',
  CATALOG: 'catalog_submission',
  BINDING: 'binding_submission',
  CALL_INVOCATION: 'call_invocation',
  COMMAND: 'command_normalization',
  MANIFEST: 'manifest_normalization',
  SECURITY: 'security_context',
});

const SERVICE_LIFECYCLE_COMMAND_PATH = Object.freeze({
  ACCESS_POLICY: '/access_policy',
  ARTIFACT_SOURCE: '/payload/artifact_source',
  CATALOG: '/catalog',
  CATALOG_PACKAGE: '/catalog/package',
  CATALOG_REVISION: '/catalog/revision',
  BINDING: '/binding',
  CALL_INVOCATION: '/call',
  COMMAND: '/command',
  CONFIG: '/payload/config',
  DEPENDENCIES: '/dependencies',
  IDEMPOTENCY_KEY: '/payload/idempotency_key',
  MANIFEST: '/payload/manifest',
  SECURITY_CONTEXT: '/securityContext',
  SERVICE_NAME: '/payload/service_name',
  SIGNATURE_POLICY: '/signaturePolicy',
});

const SERVICE_LIFECYCLE_COMMAND_LITERAL = Object.freeze({
  ERROR_NAME: 'ServiceLifecycleCommandError',
});

const RUNTIME_ACCESS_POLICY_PROJECTION_UNAVAILABLE =
  RUNTIME_ACCESS_POLICY_ERROR_CODE.PROJECTION_UNAVAILABLE;

class ServiceLifecycleCommandError extends Error {
  constructor(code, stage, path, message, detail = {}) {
    super(message);
    this.name = SERVICE_LIFECYCLE_COMMAND_LITERAL.ERROR_NAME;
    this.code = code;
    this.stage = stage;
    this.path = path;
    this.detail = detail;
  }
}

function commandFailure(code, stage, path, message, detail = {}) {
  throw new ServiceLifecycleCommandError(code, stage, path, message, detail);
}

const ARTIFACT_PAYLOAD_FAILURE_CLASS = Object.freeze({
  [ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE]: Object.freeze({
    code: SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.STORE_UNAVAILABLE,
    known: true,
    stage: SERVICE_LIFECYCLE_COMMAND_STAGE.COMMAND,
  }),
  [ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_MISSING]: Object.freeze({
    code: SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.PAYLOAD_MISSING,
    known: true,
    stage: SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
  }),
  [ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_RECLAIMING]: Object.freeze({
    code: SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.PAYLOAD_RECLAIMING,
    known: true,
    stage: SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
  }),
  [ARTIFACT_PAYLOAD_ERROR_CODE.PENDING_UPLOAD_LIMIT_EXCEEDED]: Object.freeze({
    code: SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.PENDING_UPLOAD_LIMIT_EXCEEDED,
    known: true,
    stage: SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
  }),
});

function classifyArtifactPayloadFailure(error) {
  if (Object.hasOwn(ARTIFACT_PAYLOAD_FAILURE_CLASS, error.code)) {
    return ARTIFACT_PAYLOAD_FAILURE_CLASS[error.code];
  }
  return {
    code: SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
    known: true,
    stage: SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
  };
}

function classifyDelegatedFailure(error, command) {
  if (error instanceof RuntimeAccessPolicyError) {
    return {
      // A committed policy this node cannot yet answer visible is typed
      // unavailable, never a rejection of the request.
      code: error.code === RUNTIME_ACCESS_POLICY_PROJECTION_UNAVAILABLE ?
        SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ACCESS_POLICY_UNAVAILABLE :
        SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ACCESS_POLICY_REJECTED,
      stage: SERVICE_LIFECYCLE_COMMAND_STAGE.ACCESS_POLICY,
      known: true,
    };
  }
  if (error instanceof DeploymentBindingError) {
    return {
      code: SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.BINDING_REJECTED,
      stage: SERVICE_LIFECYCLE_COMMAND_STAGE.BINDING,
      known: true,
    };
  }
  if (error instanceof ServiceInstallCatalogError) {
    return {
      code: SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.CATALOG_REJECTED,
      stage: SERVICE_LIFECYCLE_COMMAND_STAGE.CATALOG,
      known: true,
    };
  }
  if (error instanceof CallCellRoutingError) {
    return {
      code: error.code,
      stage: SERVICE_LIFECYCLE_COMMAND_STAGE.CALL_INVOCATION,
      known: true,
    };
  }
  if (error instanceof ArtifactPayloadStoreError) {
    return classifyArtifactPayloadFailure(error);
  }
  return unclassifiedFailure(command);
}

// An untyped throw is attributed to the command that raised it: during a
// CALL it is a call invocation failure, never a catalog rejection.
function unclassifiedFailure(command) {
  if (command === SERVICE_LIFECYCLE_SQL_COMMAND.CALL_BINDING) {
    return {
      code: SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.CALL_INVOCATION_FAILED,
      known: false,
      path: SERVICE_LIFECYCLE_COMMAND_PATH.CALL_INVOCATION,
      stage: SERVICE_LIFECYCLE_COMMAND_STAGE.CALL_INVOCATION,
    };
  }
  return {
    code: SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.CATALOG_REJECTED,
    known: false,
    path: SERVICE_LIFECYCLE_COMMAND_PATH.CATALOG,
    stage: SERVICE_LIFECYCLE_COMMAND_STAGE.CATALOG,
  };
}

// The keys of a store error's detail a wire client may see, and only for the
// typed retryable store-unavailable outcome: what the publish client needs to
// recognise and pace its retry. Every other store error code carries no
// detail on the wire (an in-process caller keeps the whole detail on the
// error), so no table name, cluster-wide counter or driver text reaches it.
const STORE_UNAVAILABLE_WIRE_DETAIL_KEYS = Object.freeze([
  'reason', 'retryAfterMs',
]);

function storeErrorWireDetail(error) {
  const detail = {};
  if (error.code !== ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE) {
    return detail;
  }
  for (const key of STORE_UNAVAILABLE_WIRE_DETAIL_KEYS) {
    if (Object.hasOwn(error.detail, key)) detail[key] = error.detail[key];
  }
  return detail;
}

function wireDetailOf(error, known) {
  if (error instanceof ArtifactPayloadStoreError) {
    return storeErrorWireDetail(error);
  }
  return known ? error.detail : {};
}

function describeFailure(error, command) {
  const delegated = classifyDelegatedFailure(error, command);
  const lifecycle = error instanceof ServiceLifecycleCommandError;
  const known = lifecycle || delegated.known;
  return {
    code: lifecycle ? error.code : delegated.code,
    detail: {
      ...wireDetailOf(error, known),
      ...(delegated.known ? {ownerCode: error.code} : {}),
      path: known ? error.path : delegated.path,
      stage: lifecycle ? error.stage : delegated.stage,
    },
    lifecycle,
    message: known ? error.message : SERVICE_LIFECYCLE_COMMAND_FAILED_MESSAGE,
  };
}

// A CALL BINDING failure additionally carries its public outcome class
// and retry safety, derived by the call routing contract; the command
// owner's own refusals happen before any invocation.
function callFailureOutcome(error, described) {
  if (described.lifecycle) {
    return Object.freeze({
      message: described.message,
      outcomeClass: CALL_OUTCOME_CLASS.DEFINITELY_NOT_EXECUTED,
      retrySafe: false,
    });
  }
  return publicCallOutcomeOf(error);
}

function failureResult(error, command) {
  const described = describeFailure(error, command);
  if (command !== SERVICE_LIFECYCLE_SQL_COMMAND.CALL_BINDING) {
    return deepFreeze({
      success: false,
      error: described.message,
      errorCode: described.code,
      detail: described.detail,
    });
  }
  const call = callFailureOutcome(error, described);
  return deepFreeze({
    success: false,
    error: call.message,
    errorCode: described.code,
    detail: {
      ...described.detail,
      outcomeClass: call.outcomeClass,
      retrySafe: call.retrySafe,
    },
  });
}

export {
  SERVICE_LIFECYCLE_COMMAND_ERROR_CODE,
  SERVICE_LIFECYCLE_COMMAND_PATH,
  SERVICE_LIFECYCLE_COMMAND_STAGE,
  ServiceLifecycleCommandError,
  commandFailure,
  failureResult,
};
