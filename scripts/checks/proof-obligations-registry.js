// Pure proof-obligations registry schema, loader, and range skip-decision owner.
// Performs zero filesystem I/O at module import time so callers that only need
// registry helpers (such as fleet publication admission in minimal fixture repos)
// never fail on import when test/manifests/proof-obligations.json is absent.

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import Ajv from 'ajv';

const arrayEvery = Function.call.bind(Array.prototype.every);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayPush = Function.call.bind(Array.prototype.push);
const arraySome = Function.call.bind(Array.prototype.some);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);

const REPOSITORY_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const UTF_EIGHT_ENCODING = 'utf8';
const PROOF_OBLIGATIONS_PATH = 'test/manifests/proof-obligations.json';
const PROOF_OBLIGATIONS_SCHEMA_ID = 'lagrange.proof-obligations.v1';
const PROOF_OBLIGATIONS_REGISTRY_ID = 'proof-obligations';
const PROOF_OBLIGATIONS_SCHEMA_VERSION = 1;
const JSON_SCHEMA_OBJECT_TYPE = 'object';
const JSON_SCHEMA_ARRAY_TYPE = 'array';
const JSON_SCHEMA_STRING_TYPE = 'string';
const JSON_SCHEMA_BOOLEAN_TYPE = 'boolean';
const JSON_SCHEMA_INTEGER_TYPE = 'integer';
const INVALID_PROOF_OBLIGATIONS_ERROR =
  'Invalid proof-obligations registry schema';
const PATTERN_SUFFIX = '/**';

const NON_EMPTY_STRING_SCHEMA = Object.freeze({
  type: JSON_SCHEMA_STRING_TYPE,
  minLength: 1,
});
const SUBTASK_RECORD_SCHEMA = Object.freeze({
  type: JSON_SCHEMA_OBJECT_TYPE,
  additionalProperties: false,
  required: Object.freeze(['scriptName', 'extraArguments', 'priority']),
  properties: Object.freeze({
    scriptName: NON_EMPTY_STRING_SCHEMA,
    extraArguments: Object.freeze({
      type: JSON_SCHEMA_ARRAY_TYPE,
      items: NON_EMPTY_STRING_SCHEMA,
    }),
    priority: Object.freeze({type: JSON_SCHEMA_BOOLEAN_TYPE}),
  }),
});
const OBLIGATION_RECORD_SCHEMA = Object.freeze({
  type: JSON_SCHEMA_OBJECT_TYPE,
  additionalProperties: false,
  required: Object.freeze(['id', 'command', 'inputs']),
  properties: Object.freeze({
    id: NON_EMPTY_STRING_SCHEMA,
    command: NON_EMPTY_STRING_SCHEMA,
    scriptName: NON_EMPTY_STRING_SCHEMA,
    staticAudit: Object.freeze({type: JSON_SCHEMA_BOOLEAN_TYPE}),
    priority: Object.freeze({type: JSON_SCHEMA_BOOLEAN_TYPE}),
    serialFirst: Object.freeze({type: JSON_SCHEMA_BOOLEAN_TYPE}),
    wholeTree: Object.freeze({type: JSON_SCHEMA_BOOLEAN_TYPE}),
    inputs: Object.freeze({
      type: JSON_SCHEMA_ARRAY_TYPE,
      minItems: 1,
      items: NON_EMPTY_STRING_SCHEMA,
    }),
    subtasks: Object.freeze({
      type: JSON_SCHEMA_ARRAY_TYPE,
      minItems: 1,
      items: SUBTASK_RECORD_SCHEMA,
    }),
  }),
});
const PROOF_OBLIGATIONS_JSON_SCHEMA = Object.freeze({
  $id: PROOF_OBLIGATIONS_SCHEMA_ID,
  type: JSON_SCHEMA_OBJECT_TYPE,
  additionalProperties: false,
  required: Object.freeze(['schemaVersion', 'id', 'contract', 'obligations']),
  properties: Object.freeze({
    schemaVersion: Object.freeze({
      type: JSON_SCHEMA_INTEGER_TYPE,
      const: PROOF_OBLIGATIONS_SCHEMA_VERSION,
    }),
    id: Object.freeze({
      type: JSON_SCHEMA_STRING_TYPE,
      const: PROOF_OBLIGATIONS_REGISTRY_ID,
    }),
    contract: NON_EMPTY_STRING_SCHEMA,
    obligations: Object.freeze({
      type: JSON_SCHEMA_ARRAY_TYPE,
      minItems: 1,
      items: OBLIGATION_RECORD_SCHEMA,
    }),
  }),
});

const ajv = new Ajv({allErrors: true, strict: true});
const validateProofObligationsSchema = ajv.compile(PROOF_OBLIGATIONS_JSON_SCHEMA);

function freezeSubtaskRecord(subtask) {
  return Object.freeze({
    extraArguments: Object.freeze([...subtask.extraArguments]),
    priority: subtask.priority === true,
    scriptName: subtask.scriptName,
  });
}

function deriveStaticAuditConfiguration(registry) {
  const staticAuditScripts = [];
  const priorityAuditScripts = [];
  const serialFirstAuditScripts = [];
  const compositeSubtasks = Object.create(null);
  for (const obligation of registry.obligations) {
    const scriptName = obligation.scriptName;
    if (typeof scriptName !== 'string') continue;
    if (obligation.staticAudit === true) {
      arrayPush(staticAuditScripts, scriptName);
    }
    if (obligation.priority === true) {
      arrayPush(priorityAuditScripts, scriptName);
    }
    if (obligation.serialFirst === true) {
      arrayPush(serialFirstAuditScripts, scriptName);
    }
    if (Array.isArray(obligation.subtasks)) {
      compositeSubtasks[scriptName] = Object.freeze(
        arrayMap(obligation.subtasks, freezeSubtaskRecord),
      );
    }
  }
  return Object.freeze({
    compositeSubtasks: Object.freeze(compositeSubtasks),
    priorityAuditScripts: Object.freeze(priorityAuditScripts),
    registry,
    serialFirstAuditScripts: Object.freeze(serialFirstAuditScripts),
    staticAuditScripts: Object.freeze(staticAuditScripts),
  });
}

function loadProofObligationsRegistry(root = REPOSITORY_ROOT) {
  const registryPath = path.join(root, PROOF_OBLIGATIONS_PATH);
  const registry = JSON.parse(fs.readFileSync(registryPath, UTF_EIGHT_ENCODING));
  if (!validateProofObligationsSchema(registry)) {
    throw new Error(INVALID_PROOF_OBLIGATIONS_ERROR);
  }
  return deriveStaticAuditConfiguration(registry);
}

function isValidObligationRecord(obligation) {
  if (typeof obligation.command !== 'string') return false;
  return Array.isArray(obligation.inputs);
}

function obligationInputs(root) {
  try {
    const registry = JSON.parse(
      fs.readFileSync(
        path.join(root, PROOF_OBLIGATIONS_PATH),
        UTF_EIGHT_ENCODING,
      ),
    );
    const byCommand = new Map();
    for (const obligation of registry.obligations || []) {
      if (isValidObligationRecord(obligation)) {
        byCommand.set(obligation.command, {
          inputs: obligation.inputs,
          wholeTree: obligation.wholeTree === true,
        });
      }
    }
    return byCommand;
  } catch {
    return new Map();
  }
}

function inputMatches(pattern, changedPath) {
  return stringEndsWith(pattern, PATTERN_SUFFIX) ?
    stringStartsWith(changedPath,
      stringSlice(pattern, 0, -PATTERN_SUFFIX.length + 1)) :
    changedPath === pattern;
}

function hasMissingAuditContext(obligation, changedPaths) {
  if (changedPaths === null) return true;
  return !obligation;
}

function auditIsOwed(obligation, changedPaths) {
  if (hasMissingAuditContext(obligation, changedPaths)) return true;
  if (obligation.wholeTree === true) return true;
  return arraySome(obligation.inputs, (pattern) =>
    arraySome(changedPaths, (changedPath) => inputMatches(pattern, changedPath)));
}

function hasNoChangedPaths(changedPaths) {
  if (changedPaths === null) return true;
  return changedPaths.length === 0;
}

function appendPattern(patterns, pattern) {
  if (!arrayIncludes(patterns, pattern)) arrayPush(patterns, pattern);
}

function skippingIsAdmissible(changedPaths, inputsByCommand) {
  if (hasNoChangedPaths(changedPaths)) return false;
  const declared = [];
  for (const obligation of inputsByCommand.values()) {
    for (const pattern of obligation.inputs) appendPattern(declared, pattern);
  }
  return arrayEvery(changedPaths, (changedPath) =>
    arraySome(declared, (pattern) => inputMatches(pattern, changedPath)));
}

export {
  PROOF_OBLIGATIONS_JSON_SCHEMA,
  auditIsOwed,
  inputMatches,
  loadProofObligationsRegistry,
  obligationInputs,
  skippingIsAdmissible,
  validateProofObligationsSchema,
};
