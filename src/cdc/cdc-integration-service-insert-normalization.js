import {CDC_INTEGRATION_SERVICE_SHARED} from './cdc-integration-service-shared.js';
import {filterDataForTable} from './cdc-integration-service-cache-divergence.js';

const {
  CDC_ERROR_MSG,
  CDC_INTEGRATION_SERVICE_LITERAL,
  COLUMN,
  SERVICE_STATUS,
  STATE,
  SYSTEM_TABLE_NAME,
  canonicalizeSystemTableRow,
  getSchemaByTableName,
  getSystemCachePrimaryKeyFields,
  hasSystemCacheKeyDescriptor,
  materializeNormalizedDefaultValue,
  uuidv4,
} = CDC_INTEGRATION_SERVICE_SHARED;

/**
 * Normalize schema default values (strip quotes, parse numbers).
 * @param {string|number|null} value - Default value.
 * @return {Object} Explicit default-value normalization result.
 */
export function normalizeDefaultValue(value) {
  if (value === undefined || value === null) {
    return Object.freeze({
      state:
        value === undefined ?
          CDC_INTEGRATION_SERVICE_LITERAL.DEFAULT_VALUE_STATE_UNDEFINED :
          CDC_INTEGRATION_SERVICE_LITERAL.DEFAULT_VALUE_STATE_NULL,
    });
  }
  if (typeof value !== 'string') {
    return Object.freeze({
      state: CDC_INTEGRATION_SERVICE_LITERAL.DEFAULT_VALUE_STATE_VALUE,
      value,
    });
  }
  const trimmed = value.trim();
  if (
    (trimmed.startsWith(CDC_INTEGRATION_SERVICE_LITERAL.EMPTY_4) &&
      trimmed.endsWith(CDC_INTEGRATION_SERVICE_LITERAL.EMPTY_4)) ||
    (trimmed.startsWith(CDC_INTEGRATION_SERVICE_LITERAL.EMPTY_5) &&
      trimmed.endsWith(CDC_INTEGRATION_SERVICE_LITERAL.EMPTY_5))
  ) {
    return Object.freeze({
      state: CDC_INTEGRATION_SERVICE_LITERAL.DEFAULT_VALUE_STATE_VALUE,
      value: trimmed.slice(1, -1),
    });
  }
  if (trimmed.toLowerCase() === CDC_INTEGRATION_SERVICE_LITERAL.NULL) {
    return Object.freeze({
      state: CDC_INTEGRATION_SERVICE_LITERAL.DEFAULT_VALUE_STATE_NULL,
    });
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return Object.freeze({
      state: CDC_INTEGRATION_SERVICE_LITERAL.DEFAULT_VALUE_STATE_VALUE,
      value: Number(trimmed),
    });
  }
  return Object.freeze({
    state: CDC_INTEGRATION_SERVICE_LITERAL.DEFAULT_VALUE_STATE_VALUE,
    value: trimmed,
  });
}

/**
 * Apply schema-defined defaults to missing fields.
 * @param {Object} schema - Table schema.
 * @param {Object} rowData - Row data to mutate.
 */
export function applySchemaDefaults(schema, rowData) {
  for (const column of schema.columns) {
    if (rowData[column.name] !== undefined) {
      continue;
    }
    if (column.defaultValue === undefined) {
      continue;
    }
    const normalizedDefault = normalizeDefaultValue(column.defaultValue);
    if (
      normalizedDefault.state ===
      CDC_INTEGRATION_SERVICE_LITERAL.DEFAULT_VALUE_STATE_UNDEFINED
    ) {
      continue;
    }
    rowData[column.name] =
      materializeNormalizedDefaultValue(normalizedDefault);
  }
}

/**
 * Apply generic timestamp defaults for inserts when columns exist.
 * @param {Object} schema - Table schema.
 * @param {Object} rowData - Row data to mutate.
 * @param {number} [nowMs] - The writing node's clock reading.
 */
export function applyTimestampDefaults(schema, rowData, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const columnNames = new Set(schema.columns.map((col) => col.name));
  if (
    columnNames.has(COLUMN.CREATED_AT) &&
    rowData[COLUMN.CREATED_AT] == null
  ) {
    rowData[COLUMN.CREATED_AT] = now;
  }
  if (
    columnNames.has(COLUMN.UPDATED_AT) &&
    rowData[COLUMN.UPDATED_AT] == null
  ) {
    rowData[COLUMN.UPDATED_AT] = now;
  }
}

/**
 * Apply table-specific defaults for inserts.
 * @param {string} tableName - System table name.
 * @param {Object} schema - Table schema.
 * @param {Object} rowData - Row data to mutate.
 * @param {number} [nowMs] - The writing node's clock reading.
 */
export function applyTableInsertDefaults(tableName, _schema, rowData, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (tableName !== SYSTEM_TABLE_NAME.NODES) {
    return;
  }
  if (!rowData[COLUMN.NODE_ADDRESS]) {
    rowData[COLUMN.NODE_ADDRESS] = CDC_INTEGRATION_SERVICE_LITERAL.UNKNOWN;
  }
  if (rowData.cpu_cores == null) {
    rowData.cpu_cores = 0;
  }
  if (rowData.memory_mb == null) {
    rowData.memory_mb = 0;
  }
  if (rowData.disk_gb == null) {
    rowData.disk_gb = 0;
  }
  if (rowData.memory_usage_percent == null) {
    rowData.memory_usage_percent = 0;
  }
  if (rowData.disk_usage_percent == null) {
    rowData.disk_usage_percent = 0;
  }
  if (!rowData.status) {
    rowData.status = SERVICE_STATUS.ACTIVE;
  }
  if (!rowData.connection_state) {
    rowData.connection_state = STATE.DISCONNECTED;
  }
  if (rowData.capabilities == null) {
    rowData.capabilities = CDC_INTEGRATION_SERVICE_LITERAL.EMPTY_3;
  }
  if (rowData.last_heartbeat == null) {
    rowData.last_heartbeat = now;
  }
}

/**
 * Normalize INSERT/UPSERT row data using schema defaults and table-specific defaults.
 * @param {Object} context - Service context providing getPrimaryKeyField method.
 * @param {string} tableName - System table name.
 * @param {Object} data - Input row data.
 * @param {Object} options - Options.
 * @return {Object} Normalized row data.
 */
const COMPOSITE_PK_FIELD_SEPARATOR = ', ';

function ensurePrimaryKeyOnInsertRow(context, tableName, rowData, generatePrimaryKey) {
  const pkFields = hasSystemCacheKeyDescriptor(tableName) ?
    getSystemCachePrimaryKeyFields(tableName) :
    null;
  if (pkFields && pkFields.length > 1) {
    const missingPkField = pkFields.find(
      (field) =>
        rowData[field] === undefined ||
        rowData[field] === null ||
        rowData[field] === '',
    );
    if (missingPkField) {
      throw new Error(
        `${CDC_ERROR_MSG.COMPOSITE_PRIMARY_KEY_UNSUPPORTED_PREFIX}` +
        `${tableName} (${pkFields.join(COMPOSITE_PK_FIELD_SEPARATOR)})`,
      );
    }
    return;
  }
  const idField = context.getPrimaryKeyField(tableName);
  if (!rowData[idField] && generatePrimaryKey) {
    rowData[idField] = uuidv4();
  }
}

export function prepareInsertData(context, tableName, data, options = {}) {
  const schema = getSchemaByTableName(tableName);
  if (!schema || !schema.columns) {
    throw new Error(`${CDC_ERROR_MSG.SCHEMA_MISSING_PREFIX}${tableName}`);
  }
  const canonicalData = canonicalizeSystemTableRow(tableName, data);
  const rowData = filterDataForTable(tableName, {
    ...canonicalData,
  });
  if (Object.keys(rowData).length === 0) {
    throw new Error(
      `${CDC_ERROR_MSG.INSERT_VALID_COLUMNS_PREFIX}${tableName}`,
    );
  }
  const {generatePrimaryKey = true} = options;
  ensurePrimaryKeyOnInsertRow(context, tableName, rowData, generatePrimaryKey);
  applySchemaDefaults(schema, rowData);
  // Row stamps are the WRITING NODE's, so they come from that node's clock.
  const nowMs = context.timeSource ? context.timeSource.now() : undefined;
  applyTableInsertDefaults(tableName, schema, rowData, nowMs);
  applyTimestampDefaults(schema, rowData, nowMs);
  return rowData;
}
