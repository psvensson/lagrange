/**
 * Exact SQL ingress contract for service lifecycle control.
 *
 * Lifecycle statements are classified before authorization. Parsing remains
 * deliberately narrow: the statement carries one JSON bind parameter while
 * the authenticated session supplies all security identity.
 */

import {SERVICE_LIFECYCLE_COMMAND as SERVICE_LIFECYCLE_SQL_COMMAND} from
  '../service/service-lifecycle-command-contract.js';
import {leadingSqlExecutableOffset} from './sql-comment-scanner.js';

const SERVICE_LIFECYCLE_SQL_CLASSIFICATION = Object.freeze({
  LIFECYCLE: 'service_lifecycle',
  ORDINARY: 'ordinary_sql',
});

const SERVICE_LIFECYCLE_EXECUTION_DISPOSITION = Object.freeze({
  HANDLED: 'handled',
  ORDINARY_SQL: 'ordinary_sql',
});

const SERVICE_LIFECYCLE_SQL_ERROR_CODE = Object.freeze({
  ARTIFACT_SOURCE_RETIRED: 'service_lifecycle_artifact_source_retired',
  INVALID_GRAMMAR: 'service_lifecycle_invalid_grammar',
  INVALID_PARAMETER: 'service_lifecycle_invalid_parameter',
  INVALID_PAYLOAD: 'service_lifecycle_invalid_payload',
  PAYLOAD_TOO_LARGE: 'service_lifecycle_payload_too_large',
  SOURCE_UNSUPPORTED: 'service_lifecycle_source_unsupported',
});

const SERVICE_LIFECYCLE_SQL_ERROR_PATH = Object.freeze({
  ACTION: '/payload/action',
  PARAMETERS: '/parameters',
  PAYLOAD: '/payload',
  STATEMENT: '/statement',
});

const SERVICE_LIFECYCLE_SQL_MESSAGE = Object.freeze({
  ARTIFACT_SOURCE_RETIRED:
    'artifact_source has been retired; deployment consumes registered immutable identities and sealed payloads only',
  GRAMMAR_UNSUPPORTED:
    'service lifecycle SQL does not match the supported parameterized grammar',
  JSON_PARAMETER_REQUIRED:
    'service lifecycle SQL requires exactly one JSON string parameter',
  PAYLOAD_INVALID: 'service lifecycle payload must be a JSON object',
  PAYLOAD_TOO_LARGE: 'service lifecycle payload exceeds its size bound',
  PUBLISH_ACTION_INVALID:
    'PUBLISH SERVICE ARTIFACT requires action in begin, chunk, seal, check, or reclaim',
  PUBLISH_FIELD_UNSUPPORTED:
    'single-blob bytes and inline chunks fields are unsupported; use bounded chunked begin/chunk/seal actions',
  SHOW_ALL_PARAMETERS_FORBIDDEN: 'SHOW SERVICES does not accept parameters',
});

const SERVICE_LIFECYCLE_SQL_LITERAL = Object.freeze({
  ERROR_NAME: 'ServiceLifecycleSqlError',
  STRING_TYPE: 'string',
  UTF8: 'utf8',
});

const PUBLISH_ARTIFACT_ACTION = Object.freeze({
  BEGIN: 'begin',
  CHECK: 'check',
  CHUNK: 'chunk',
  RECLAIM: 'reclaim',
  SEAL: 'seal',
});

const DISALLOWED_PUBLISH_FIELDS = Object.freeze([
  'bytes',
  'chunks',
]);

const PUBLISH_ACTION_ALLOWED_FIELDS = Object.freeze({
  [PUBLISH_ARTIFACT_ACTION.BEGIN]: Object.freeze([
    'action',
    'artifact_digest',
    'chunk_count',
    'descriptor',
    'manifest',
    'media_type',
    'payload_digest',
    'total_size',
  ]),
  [PUBLISH_ARTIFACT_ACTION.CHECK]: Object.freeze([
    'action',
    'artifact_digest',
    'manifest',
  ]),
  [PUBLISH_ARTIFACT_ACTION.CHUNK]: Object.freeze([
    'action',
    'artifact_digest',
    'chunk_bytes',
    'chunk_digest',
    'chunk_number',
    'chunk_size',
    'payload_digest',
  ]),
  [PUBLISH_ARTIFACT_ACTION.RECLAIM]: Object.freeze([
    'action',
    'max_reclaim_count',
    'min_age_ms',
    'payload_digest',
  ]),
  [PUBLISH_ARTIFACT_ACTION.SEAL]: Object.freeze([
    'action',
    'artifact_digest',
    'chunk_count',
    'manifest',
    'media_type',
    'payload_digest',
    'total_size',
  ]),
});

const PUBLISH_ACTION_REQUIRED_FIELDS = Object.freeze({
  [PUBLISH_ARTIFACT_ACTION.BEGIN]: Object.freeze([
    'action',
    'artifact_digest',
    'chunk_count',
    'media_type',
    'payload_digest',
    'total_size',
  ]),
  [PUBLISH_ARTIFACT_ACTION.CHECK]: Object.freeze([
    'action',
    'artifact_digest',
  ]),
  [PUBLISH_ARTIFACT_ACTION.CHUNK]: Object.freeze([
    'action',
    'artifact_digest',
    'chunk_bytes',
    'chunk_digest',
    'chunk_number',
    'chunk_size',
    'payload_digest',
  ]),
  [PUBLISH_ARTIFACT_ACTION.RECLAIM]: Object.freeze([
    'action',
  ]),
  [PUBLISH_ARTIFACT_ACTION.SEAL]: Object.freeze([
    'action',
    'artifact_digest',
    'payload_digest',
  ]),
});

const MUTATION_PAYLOAD_FIELDS = Object.freeze({
  [SERVICE_LIFECYCLE_SQL_COMMAND.CALL_BINDING]: Object.freeze([
    'schema_version',
    'name',
    'arguments',
    'invocation_key',
    'idempotency_key',
    'binding_version_id',
    'generation',
  ]),
  [SERVICE_LIFECYCLE_SQL_COMMAND.CONFIGURE_ACCESS]: Object.freeze([
    'schema_version', 'binding_name', 'tables', 'calls',
  ]),
  [SERVICE_LIFECYCLE_SQL_COMMAND.CREATE_BINDING]: Object.freeze([
    'schema_version', 'name', 'target', 'source', 'budgets',
  ]),
  [SERVICE_LIFECYCLE_SQL_COMMAND.INSTALL]: Object.freeze([
    'artifact_source', 'config', 'idempotency_key', 'manifest',
  ]),
  [SERVICE_LIFECYCLE_SQL_COMMAND.UPGRADE]: Object.freeze([
    'artifact_source', 'config', 'idempotency_key', 'manifest',
  ]),
  [SERVICE_LIFECYCLE_SQL_COMMAND.REMOVE]: Object.freeze([
    'idempotency_key', 'service_name',
  ]),
  [SERVICE_LIFECYCLE_SQL_COMMAND.SHOW_ONE]: Object.freeze([
    'service_name',
  ]),
});

const REQUIRED_PAYLOAD_FIELDS = Object.freeze({
  [SERVICE_LIFECYCLE_SQL_COMMAND.CALL_BINDING]: Object.freeze([
    'schema_version', 'name',
  ]),
  [SERVICE_LIFECYCLE_SQL_COMMAND.CONFIGURE_ACCESS]: Object.freeze([
    'schema_version', 'binding_name', 'tables',
  ]),
  [SERVICE_LIFECYCLE_SQL_COMMAND.CREATE_BINDING]: Object.freeze([
    'schema_version', 'name', 'target', 'source', 'budgets',
  ]),
  [SERVICE_LIFECYCLE_SQL_COMMAND.INSTALL]: Object.freeze([
    'idempotency_key', 'manifest',
  ]),
  [SERVICE_LIFECYCLE_SQL_COMMAND.UPGRADE]: Object.freeze([
    'idempotency_key', 'manifest',
  ]),
  [SERVICE_LIFECYCLE_SQL_COMMAND.REMOVE]: Object.freeze([
    'idempotency_key', 'service_name',
  ]),
  [SERVICE_LIFECYCLE_SQL_COMMAND.SHOW_ONE]: Object.freeze([
    'service_name',
  ]),
});

const MAX_LIFECYCLE_PAYLOAD_BYTES = 2 * 1024 * 1024;

const COMMAND_PREFIX = Object.freeze([
  Object.freeze({
    pattern: /^\s*CALL\s+BINDING\b/iu,
    command: SERVICE_LIFECYCLE_SQL_COMMAND.CALL_BINDING,
  }),
  Object.freeze({
    pattern: /^\s*CONFIGURE\s+SERVICE\s+ACCESS\b/iu,
    command: SERVICE_LIFECYCLE_SQL_COMMAND.CONFIGURE_ACCESS,
  }),
  Object.freeze({
    pattern: /^\s*CREATE\s+BINDING\b/iu,
    command: SERVICE_LIFECYCLE_SQL_COMMAND.CREATE_BINDING,
  }),
  Object.freeze({
    pattern: /^\s*INSTALL\b/iu,
    command: SERVICE_LIFECYCLE_SQL_COMMAND.INSTALL,
  }),
  Object.freeze({
    pattern: /^\s*PUBLISH\s+(?:SERVICE\s+)?ARTIFACT\b/iu,
    command: SERVICE_LIFECYCLE_SQL_COMMAND.PUBLISH_ARTIFACT,
  }),
  Object.freeze({
    pattern: /^\s*UPGRADE\b/iu,
    command: SERVICE_LIFECYCLE_SQL_COMMAND.UPGRADE,
  }),
  Object.freeze({
    pattern: /^\s*REMOVE\b/iu,
    command: SERVICE_LIFECYCLE_SQL_COMMAND.REMOVE,
  }),
  Object.freeze({
    pattern: /^\s*SHOW\s+SERVICES?\b/iu,
    command: SERVICE_LIFECYCLE_SQL_COMMAND.SHOW_ONE,
  }),
]);

const EXACT_STATEMENT = Object.freeze({
  [SERVICE_LIFECYCLE_SQL_COMMAND.CALL_BINDING]:
    /^\s*CALL\s+BINDING\s+\$1\s*;?\s*$/iu,
  [SERVICE_LIFECYCLE_SQL_COMMAND.CONFIGURE_ACCESS]:
    /^\s*CONFIGURE\s+SERVICE\s+ACCESS\s+\$1\s*;?\s*$/iu,
  [SERVICE_LIFECYCLE_SQL_COMMAND.CREATE_BINDING]:
    /^\s*CREATE\s+BINDING\s+\$1\s*;?\s*$/iu,
  [SERVICE_LIFECYCLE_SQL_COMMAND.INSTALL]:
    /^\s*INSTALL\s+SERVICE\s+\$1\s*;?\s*$/iu,
  [SERVICE_LIFECYCLE_SQL_COMMAND.PUBLISH_ARTIFACT]:
    /^\s*PUBLISH\s+(?:SERVICE\s+)?ARTIFACT\s+\$1\s*;?\s*$/iu,
  [SERVICE_LIFECYCLE_SQL_COMMAND.UPGRADE]:
    /^\s*UPGRADE\s+SERVICE\s+\$1\s*;?\s*$/iu,
  [SERVICE_LIFECYCLE_SQL_COMMAND.REMOVE]:
    /^\s*REMOVE\s+SERVICE\s+\$1\s*;?\s*$/iu,
  [SERVICE_LIFECYCLE_SQL_COMMAND.SHOW_ONE]:
    /^\s*SHOW\s+SERVICE\s+\$1\s*;?\s*$/iu,
  [SERVICE_LIFECYCLE_SQL_COMMAND.SHOW_ALL]:
    /^\s*SHOW\s+SERVICES\s*;?\s*$/iu,
});

class ServiceLifecycleSqlError extends Error {
  constructor(code, path, message) {
    super(message);
    this.name = SERVICE_LIFECYCLE_SQL_LITERAL.ERROR_NAME;
    this.code = code;
    this.path = path;
  }
}

function sqlFailure(code, path, message) {
  throw new ServiceLifecycleSqlError(code, path, message);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function classifyServiceLifecycleSql(statement) {
  if (typeof statement !== 'string') {
    return Object.freeze({
      kind: SERVICE_LIFECYCLE_SQL_CLASSIFICATION.ORDINARY,
    });
  }
  const executableStatement = statement.slice(
    leadingSqlExecutableOffset(statement),
  );
  for (const candidate of COMMAND_PREFIX) {
    if (!candidate.pattern.test(executableStatement)) continue;
    const showAll = candidate.command === SERVICE_LIFECYCLE_SQL_COMMAND.SHOW_ONE &&
      EXACT_STATEMENT[SERVICE_LIFECYCLE_SQL_COMMAND.SHOW_ALL]
        .test(executableStatement);
    return Object.freeze({
      kind: SERVICE_LIFECYCLE_SQL_CLASSIFICATION.LIFECYCLE,
      command: showAll ?
        SERVICE_LIFECYCLE_SQL_COMMAND.SHOW_ALL :
        candidate.command,
    });
  }
  return Object.freeze({kind: SERVICE_LIFECYCLE_SQL_CLASSIFICATION.ORDINARY});
}

function parsePayloadParameter(parameters) {
  if (!Array.isArray(parameters) || parameters.length !== 1 ||
      typeof parameters[0] !== 'string') {
    sqlFailure(
      SERVICE_LIFECYCLE_SQL_ERROR_CODE.INVALID_PARAMETER,
      SERVICE_LIFECYCLE_SQL_ERROR_PATH.PARAMETERS,
      SERVICE_LIFECYCLE_SQL_MESSAGE.JSON_PARAMETER_REQUIRED,
    );
  }
  if (Buffer.byteLength(
    parameters[0], SERVICE_LIFECYCLE_SQL_LITERAL.UTF8,
  ) > MAX_LIFECYCLE_PAYLOAD_BYTES) {
    sqlFailure(
      SERVICE_LIFECYCLE_SQL_ERROR_CODE.PAYLOAD_TOO_LARGE,
      SERVICE_LIFECYCLE_SQL_ERROR_PATH.PAYLOAD,
      SERVICE_LIFECYCLE_SQL_MESSAGE.PAYLOAD_TOO_LARGE,
    );
  }
  let payload;
  try {
    payload = JSON.parse(parameters[0]);
  } catch (_error) {
    sqlFailure(
      SERVICE_LIFECYCLE_SQL_ERROR_CODE.INVALID_PAYLOAD,
      SERVICE_LIFECYCLE_SQL_ERROR_PATH.PAYLOAD,
      SERVICE_LIFECYCLE_SQL_MESSAGE.PAYLOAD_INVALID,
    );
  }
  if (!isPlainObject(payload)) {
    sqlFailure(
      SERVICE_LIFECYCLE_SQL_ERROR_CODE.INVALID_PAYLOAD,
      SERVICE_LIFECYCLE_SQL_ERROR_PATH.PAYLOAD,
      SERVICE_LIFECYCLE_SQL_MESSAGE.PAYLOAD_INVALID,
    );
  }
  return payload;
}

function validateAllowedAndRequiredFields(payload, allowed, required) {
  for (const field of Object.keys(payload)) {
    if (!allowed.includes(field)) {
      sqlFailure(
        SERVICE_LIFECYCLE_SQL_ERROR_CODE.INVALID_PAYLOAD,
        `${SERVICE_LIFECYCLE_SQL_ERROR_PATH.PAYLOAD}/${field}`,
        `unsupported service lifecycle payload field: ${field}`,
      );
    }
  }
  for (const field of required) {
    if (!Object.hasOwn(payload, field)) {
      sqlFailure(
        SERVICE_LIFECYCLE_SQL_ERROR_CODE.INVALID_PAYLOAD,
        `${SERVICE_LIFECYCLE_SQL_ERROR_PATH.PAYLOAD}/${field}`,
        `service lifecycle payload requires ${field}`,
      );
    }
  }
}

function validatePublishArtifactPayload(payload) {
  for (const disallowedField of DISALLOWED_PUBLISH_FIELDS) {
    if (Object.hasOwn(payload, disallowedField)) {
      sqlFailure(
        SERVICE_LIFECYCLE_SQL_ERROR_CODE.INVALID_PAYLOAD,
        `${SERVICE_LIFECYCLE_SQL_ERROR_PATH.PAYLOAD}/${disallowedField}`,
        SERVICE_LIFECYCLE_SQL_MESSAGE.PUBLISH_FIELD_UNSUPPORTED,
      );
    }
  }
  if (typeof payload.action !== SERVICE_LIFECYCLE_SQL_LITERAL.STRING_TYPE ||
      !Object.hasOwn(PUBLISH_ACTION_ALLOWED_FIELDS, payload.action)) {
    sqlFailure(
      SERVICE_LIFECYCLE_SQL_ERROR_CODE.INVALID_PAYLOAD,
      SERVICE_LIFECYCLE_SQL_ERROR_PATH.ACTION,
      SERVICE_LIFECYCLE_SQL_MESSAGE.PUBLISH_ACTION_INVALID,
    );
  }
  validateAllowedAndRequiredFields(
    payload,
    PUBLISH_ACTION_ALLOWED_FIELDS[payload.action],
    PUBLISH_ACTION_REQUIRED_FIELDS[payload.action],
  );
}

function validatePayloadShape(command, payload) {
  if ((command === SERVICE_LIFECYCLE_SQL_COMMAND.INSTALL ||
       command === SERVICE_LIFECYCLE_SQL_COMMAND.UPGRADE) &&
      payload.artifact_source !== undefined) {
    sqlFailure(
      SERVICE_LIFECYCLE_SQL_ERROR_CODE.ARTIFACT_SOURCE_RETIRED,
      `${SERVICE_LIFECYCLE_SQL_ERROR_PATH.PAYLOAD}/artifact_source`,
      SERVICE_LIFECYCLE_SQL_MESSAGE.ARTIFACT_SOURCE_RETIRED,
    );
  }
  if (command === SERVICE_LIFECYCLE_SQL_COMMAND.PUBLISH_ARTIFACT) {
    validatePublishArtifactPayload(payload);
    return;
  }
  validateAllowedAndRequiredFields(
    payload,
    MUTATION_PAYLOAD_FIELDS[command],
    REQUIRED_PAYLOAD_FIELDS[command],
  );
}

function validateServiceLifecycleSqlGrammar(statement) {
  const classification = classifyServiceLifecycleSql(statement);
  if (classification.kind !== SERVICE_LIFECYCLE_SQL_CLASSIFICATION.LIFECYCLE) {
    return classification;
  }
  const command = classification.command;
  if (!EXACT_STATEMENT[command].test(statement)) {
    sqlFailure(
      SERVICE_LIFECYCLE_SQL_ERROR_CODE.INVALID_GRAMMAR,
      SERVICE_LIFECYCLE_SQL_ERROR_PATH.STATEMENT,
      SERVICE_LIFECYCLE_SQL_MESSAGE.GRAMMAR_UNSUPPORTED,
    );
  }
  return classification;
}

function parseServiceLifecycleSql(statement, parameters = []) {
  const classification = validateServiceLifecycleSqlGrammar(statement);
  if (classification.kind !== SERVICE_LIFECYCLE_SQL_CLASSIFICATION.LIFECYCLE) {
    return classification;
  }
  const command = classification.command;
  if (command === SERVICE_LIFECYCLE_SQL_COMMAND.SHOW_ALL) {
    if (!Array.isArray(parameters) || parameters.length !== 0) {
      sqlFailure(
        SERVICE_LIFECYCLE_SQL_ERROR_CODE.INVALID_PARAMETER,
        SERVICE_LIFECYCLE_SQL_ERROR_PATH.PARAMETERS,
        SERVICE_LIFECYCLE_SQL_MESSAGE.SHOW_ALL_PARAMETERS_FORBIDDEN,
      );
    }
    return Object.freeze({...classification, payload: Object.freeze({})});
  }
  const payload = parsePayloadParameter(parameters);
  validatePayloadShape(command, payload);
  return Object.freeze({...classification, payload: Object.freeze(payload)});
}

export {
  MAX_LIFECYCLE_PAYLOAD_BYTES,
  PUBLISH_ARTIFACT_ACTION,
  SERVICE_LIFECYCLE_SQL_CLASSIFICATION,
  SERVICE_LIFECYCLE_EXECUTION_DISPOSITION,
  SERVICE_LIFECYCLE_SQL_COMMAND,
  SERVICE_LIFECYCLE_SQL_ERROR_CODE,
  ServiceLifecycleSqlError,
  classifyServiceLifecycleSql,
  parseServiceLifecycleSql,
  validateServiceLifecycleSqlGrammar,
};
