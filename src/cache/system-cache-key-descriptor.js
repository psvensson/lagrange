/**
 * Canonical primary-key descriptor for system-table cache operations.
 *
 * This module is the single owner for resolving the primary-key field
 * used by cache implementations and CDC system-table helpers.
 */

import {
  SYSTEM_TABLE_SCHEMAS,
} from '../bootstrap/system-table-schemas-constants.js';


const SYSTEM_CACHE_KEY_DESCRIPTOR_ERROR_MSG = Object.freeze({
  missingDescriptor: (tableName) =>
    `System cache key descriptor missing for table: ${tableName}`,
});
const SINGLE_PRIMARY_KEY_FIELD_COUNT = 1;

/**
 * Resolve the full declared primary-key column tuple for a table schema.
 * Uses explicit composite primaryKey metadata first, then column-level flags.
 *
 * @param {Object} schema - System table schema descriptor.
 * @return {readonly string[]|undefined} Canonical key fields, if present.
 */
function resolveSchemaPrimaryKeyFields(schema) {
  if (schema?.primaryKey && Array.isArray(schema.primaryKey) &&
      schema.primaryKey.length > 0) {
    return Object.freeze([...schema.primaryKey]);
  }

  if (!Array.isArray(schema?.columns)) {
    return undefined;
  }

  const keyColumns = schema.columns
    .filter((column) => column.primaryKey === true)
    .map((column) => column.name)
    .filter(Boolean);
  return keyColumns.length > 0 ? Object.freeze(keyColumns) : undefined;
}

const descriptor = {};
const primaryKeyFieldsDescriptor = {};
for (const schema of SYSTEM_TABLE_SCHEMAS) {
  const keyFields = resolveSchemaPrimaryKeyFields(schema);
  if (!schema?.tableName || !keyFields) {
    continue;
  }
  descriptor[schema.tableName] = keyFields[0];
  primaryKeyFieldsDescriptor[schema.tableName] = keyFields;
}

const SYSTEM_CACHE_KEY_DESCRIPTOR = Object.freeze({...descriptor});
const SYSTEM_CACHE_PRIMARY_KEY_FIELDS = Object.freeze({
  ...primaryKeyFieldsDescriptor,
});

/**
 * Check whether a table name has a canonical system-table cache key descriptor.
 *
 * @param {string} tableName - Candidate table name.
 * @return {boolean} True when tableName is a known system table with a descriptor.
 */
function hasSystemCacheKeyDescriptor(tableName) {
  return typeof tableName === 'string' &&
    Object.prototype.hasOwnProperty.call(SYSTEM_CACHE_KEY_DESCRIPTOR, tableName);
}

/**
 * Get canonical key field for a system table.
 * Fails fast when descriptor is missing.
 *
 * @param {string} tableName - System table name.
 * @return {string} Canonical key field.
 */
function getSystemCachePrimaryKeyField(tableName) {
  if (!hasSystemCacheKeyDescriptor(tableName)) {
    throw new Error(
      SYSTEM_CACHE_KEY_DESCRIPTOR_ERROR_MSG.missingDescriptor(tableName),
    );
  }
  return SYSTEM_CACHE_KEY_DESCRIPTOR[tableName];
}

/**
 * Get the full canonical primary-key column tuple for a system table.
 * Fails fast when descriptor is missing.
 *
 * @param {string} tableName - System table name.
 * @return {readonly string[]} Canonical primary-key column names.
 */
function getSystemCachePrimaryKeyFields(tableName) {
  if (!hasSystemCacheKeyDescriptor(tableName)) {
    throw new Error(
      SYSTEM_CACHE_KEY_DESCRIPTOR_ERROR_MSG.missingDescriptor(tableName),
    );
  }
  return SYSTEM_CACHE_PRIMARY_KEY_FIELDS[tableName];
}

/**
 * Resolve the canonical primary-key value for a known system-table row.
 * Requires the table's declared primary-key field; never falls back to generic `id`.
 *
 * @param {string} tableName - System table name.
 * @param {Object} row - Row record.
 * @return {*} Declared primary-key value, or undefined when missing/empty.
 */
function resolveSystemCacheRowKey(tableName, row) {
  const keyField = getSystemCachePrimaryKeyField(tableName);
  const value = row?.[keyField];
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  return value;
}

/**
 * Resolve the full primary-key merge identity for a known system-table row.
 * Supports both single-column and composite primary keys without falling back
 * to a generic `id` column. Returns undefined if any key column is absent.
 *
 * @param {string} tableName - System table name.
 * @param {Object} row - Row record.
 * @return {*|undefined} Merge key, or undefined when any PK column is absent.
 */
function resolveSystemCacheRowMergeKey(tableName, row) {
  const keyFields = getSystemCachePrimaryKeyFields(tableName);
  if (keyFields.length === SINGLE_PRIMARY_KEY_FIELD_COUNT) {
    const value = row?.[keyFields[0]];
    return value === undefined || value === null || value === '' ? undefined : value;
  }
  const values = [];
  for (const field of keyFields) {
    const value = row?.[field];
    if (value === undefined || value === null || value === '') {
      return undefined;
    }
    values.push(value);
  }
  return JSON.stringify(values);
}

function resolveSystemTablePkEntries(tableName, row) {
  const pkFields = getSystemCachePrimaryKeyFields(tableName);
  const entries = [];
  for (const field of pkFields) {
    const value = row[field];
    if (value === null || value === undefined) {
      return pkFields.length > SINGLE_PRIMARY_KEY_FIELD_COUNT ? [] : null;
    }
    entries.push([field, value]);
  }
  return entries;
}

/**
 * Resolve full primary-key lookup predicates `[column, value][]` for a row.
 * For composite-PK system tables, requires EVERY declared PK column to be
 * present and non-null/non-undefined (never truncating to `pkFields[0]`).
 *
 * @param {string} tableName - Target table name.
 * @param {Array<string>} columns - Candidate column list for non-system tables.
 * @param {Object} row - Candidate row data.
 * @return {Array<[string, *]>} Ordered `[column, value]` lookup entries.
 */
function resolvePrimaryKeyLookupEntries(tableName, columns, row) {
  if (!row || typeof row !== 'object') {
    return [];
  }
  if (hasSystemCacheKeyDescriptor(tableName)) {
    const systemEntries = resolveSystemTablePkEntries(tableName, row);
    if (systemEntries !== null) {
      return systemEntries;
    }
  }
  const firstColumn = Array.isArray(columns) ? columns[0] : null;
  if (!firstColumn) {
    return [];
  }
  const value = row[firstColumn];
  return value !== null && value !== undefined ? [[firstColumn, value]] : [];
}

function isUsableSystemCacheKey(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export {
  SYSTEM_CACHE_KEY_DESCRIPTOR,
  SYSTEM_CACHE_PRIMARY_KEY_FIELDS,
  getSystemCachePrimaryKeyField,
  getSystemCachePrimaryKeyFields,
  hasSystemCacheKeyDescriptor,
  isUsableSystemCacheKey,
  resolvePrimaryKeyLookupEntries,
  resolveSystemCacheRowKey,
  resolveSystemCacheRowMergeKey,
};
