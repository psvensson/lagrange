/**
 * Paginated full-table backfill query delivery for NodeJoiningService.
 *
 * Routes both SQL-engine and direct-replica join backfill scans through the
 * single canonical keyset-paginated system-table reader so join backfill never
 * builds or requests >4 MiB SERVICE_RESPONSE frames.
 */

import {
  classifyThrownDeliveryError,
  deliveryAnswerOf,
  deliveryTransportOf,
} from '../transport/transport-semantic-outcome.js';
import {decodeTypedRowSet, encodeTypedParams} from '../query/sql-value-codec.js';
import {materializeAndPresentRowObjects} from '../query/sql-value-presentation.js';
import {QUERY_RESULT_REQUEST_FIELD} from '../query/query-result-budget.js';
import {
  executePaginatedSystemTableRead,
  executeSqlEngineReadWithPagination,
  parseUnpaginatedSystemTableFullRead,
} from '../control-plane/control-plane-system-table-gateway-paginated-read.js';

const BACKFILL_REDIRECT_LOOP_ERROR_CODE = 'BACKFILL_REDIRECT_LOOP';

function decodeBackfillPageRows(response) {
  const decoded = response.rowSet ? decodeTypedRowSet(response.rowSet) : null;
  if (decoded) {
    return materializeAndPresentRowObjects(decoded.columns, decoded.rows);
  }
  return Array.isArray(response.rows) ? response.rows : [];
}

function buildBackfillPageRequestPayload(sql, params, pageQueryOptions, messageType) {
  const requestPayload = {
    type: messageType,
    sql,
    params,
    typedParams: encodeTypedParams(params),
  };
  if (Number.isSafeInteger(pageQueryOptions?.resultMaxBytes)) {
    requestPayload[QUERY_RESULT_REQUEST_FIELD.MAX_BYTES] =
      pageQueryOptions.resultMaxBytes;
  }
  if (Number.isSafeInteger(pageQueryOptions?.resultMaxRows)) {
    requestPayload[QUERY_RESULT_REQUEST_FIELD.MAX_ROWS] =
      pageQueryOptions.resultMaxRows;
  }
  return requestPayload;
}

function buildBackfillPageFailure(errorMessage, errorCode) {
  return {
    success: false,
    error: errorMessage,
    errorCode,
  };
}

function resolveBackfillRedirectAddress(response, leaderRedirectType) {
  if (response?.redirect === leaderRedirectType && response?.leaderAddress) {
    return response.leaderAddress;
  }
  return null;
}

function buildBackfillDeliveredOutcome(
  transport,
  response,
  isDeliveredTransportDeliveryOutcome,
  queryFailedText,
) {
  if (isDeliveredTransportDeliveryOutcome(transport) && response?.success) {
    return {
      success: true,
      rows: decodeBackfillPageRows(response),
      rowSetComplete: response.rowSetComplete === true,
      partial: response.partial === true,
      readAuthorityWitness: response.readAuthorityWitness ?? null,
    };
  }
  const failure = response ?? transport;
  return buildBackfillPageFailure(
    failure?.error || queryFailedText,
    failure?.errorCode ?? null,
  );
}

async function deliverBackfillReplicaPage(requestContext) {
  const {
    messageRouter,
    address,
    sql,
    params,
    pageQueryOptions,
    options,
    joinBackfillQuery,
    isDeliveredTransportDeliveryOutcome,
    queryFailedText,
    seenAddresses = new Set(),
  } = requestContext;
  if (seenAddresses.has(address)) {
    return buildBackfillPageFailure(
      `redirect loop detected for ${address}`,
      BACKFILL_REDIRECT_LOOP_ERROR_CODE,
    );
  }
  const nextSeenAddresses = new Set(seenAddresses);
  nextSeenAddresses.add(address);
  let deliveryEnvelope;
  try {
    const requestPayload = buildBackfillPageRequestPayload(
      sql, params, pageQueryOptions, joinBackfillQuery.MESSAGE_TYPE,
    );
    deliveryEnvelope = await messageRouter.deliver(
      address,
      requestPayload,
      {deliveryPriority: options.deliveryPriority},
    );
  } catch (error) {
    return buildBackfillPageFailure(
      error.message,
      classifyThrownDeliveryError(error).errorCode,
    );
  }
  const transport = deliveryTransportOf(deliveryEnvelope);
  const response = deliveryAnswerOf(deliveryEnvelope);
  const redirectAddress = resolveBackfillRedirectAddress(
    response,
    joinBackfillQuery.RESPONSE_TYPE.LEADER_REDIRECT,
  );
  if (redirectAddress !== null) {
    return deliverBackfillReplicaPage({
      ...requestContext,
      address: redirectAddress,
      seenAddresses: nextSeenAddresses,
    });
  }
  return buildBackfillDeliveredOutcome(
    transport,
    response,
    isDeliveredTransportDeliveryOutcome,
    queryFailedText,
  );
}

async function executeBackfillRoutedTableRead(sqlQueryEngine, tableName, sql, options = {}) {
  const baseOptions = {
    deliveryPriority: options.deliveryPriority,
    timeoutMs: options.queryTimeoutMs,
    budgets: options.budgets,
    resultMaxBytes: options.resultMaxBytes,
    pageRows: options.pageRows,
  };
  return executeSqlEngineReadWithPagination(
    sqlQueryEngine,
    tableName,
    sql,
    [],
    baseOptions,
  );
}

async function queryBackfillReplicaTable({
  messageRouter,
  address,
  tableName,
  sql,
  options,
  joinBackfillQuery,
  isDeliveredTransportDeliveryOutcome,
  queryFailedText,
}) {
  const fullTablePlan = parseUnpaginatedSystemTableFullRead(tableName, sql, []);
  const sharedContext = {
    messageRouter,
    address,
    options,
    joinBackfillQuery,
    isDeliveredTransportDeliveryOutcome,
    queryFailedText,
  };
  if (!fullTablePlan) {
    return deliverBackfillReplicaPage({
      ...sharedContext,
      sql,
      params: [],
      pageQueryOptions: null,
    });
  }
  return executePaginatedSystemTableRead(
    fullTablePlan,
    (pageSql, pageParams, pageQueryOptions) => deliverBackfillReplicaPage({
      ...sharedContext,
      sql: pageSql,
      params: pageParams,
      pageQueryOptions,
    }),
    {
      pageMaxBytes: options.resultMaxBytes,
      pageRows: options.pageRows,
    },
  );
}

export {
  executeBackfillRoutedTableRead,
  queryBackfillReplicaTable,
};
