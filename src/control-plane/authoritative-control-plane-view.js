import {
  COLUMN,
  SERVICE_TYPE,
  TABLES,
} from '../constants/index.js';
import {
  LOCAL_SYSTEM_TABLE_QUERY_CONSISTENCY,
} from '../cdc/cdc-integration-service.js';
import {
  CONTROL_PLANE_READ_PURPOSE,
} from './control-plane-readiness-constants.js';
import {
  buildPressureAdmissionFailure,
  PRESSURE_GOVERNOR_ACTION,
  PRESSURE_WORK_CLASS,
  PressureGovernor,
} from './pressure-governor.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
  CONTROL_PLANE_READ_LEADER_MODE,
  resolveControlPlaneSystemTableDeliverySource,
} from './control-plane-system-table-gateway.js';
import {
  buildControlPlaneReadAuthority,
} from './control-plane-system-table-gateway-read-contracts.js';
import {
  buildControlPlaneWorkloadProfile,
  resolveControlPlaneWorkloadClass,
} from './control-plane-workload-profile.js';
import {
  resolveControlPlaneAuthoritativeQueryTimeoutMs,
} from './timeout-budget.js';

const LOCAL_STR_SQL_QUERY_ENGINE = 'sql_query_engine';
const LOCAL_STR_CDCINTEGRATIONSERVICE = 'cdcIntegrationService';
const LOCAL_STR_MESSAGEROUTER = 'messageRouter';
const LOCAL_STR_AUTHORITATIVE_ROW_SOURCE_UNAVAILABLE = 'authoritative_row_source_unavailable';
const LOCAL_STR_AUTHORITATIVE_QUERY_FAILED = 'authoritative_query_failed';

const AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE = Object.freeze({
  LOCAL_PARTITION_REPLICA: 'local_partition_replica',
  OWNER_RPC_LANE: 'owner_rpc_lane',
  SQL_QUERY_ENGINE: 'sql_query_engine',
  LOCAL_CDC_CACHE: 'local_cdc_cache',
  MIXED: 'mixed',
  UNAVAILABLE: 'unavailable',
});

const AUTHORITATIVE_CONTROL_PLANE_LOCAL_READ_CONSISTENCY = 'local_leader';
const AUTHORITATIVE_CONTROL_PLANE_DEFAULT_QUERY_TIMEOUT_MS = 1500; // ends-on: the authoritative control-plane query answers

function normalizeReadSource(source) {
  const normalized = String(source || '');
  if (normalized ===
      AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE.LOCAL_PARTITION_REPLICA) {
    return AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE.LOCAL_PARTITION_REPLICA;
  }
  if (normalized === AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE.OWNER_RPC_LANE) {
    return AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE.OWNER_RPC_LANE;
  }
  if (normalized === LOCAL_STR_SQL_QUERY_ENGINE) {
    return AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE.SQL_QUERY_ENGINE;
  }
  if (normalized === AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE.LOCAL_CDC_CACHE) {
    return AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE.LOCAL_CDC_CACHE;
  }
  return AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE.UNAVAILABLE;
}

function normalizePositiveInteger(value, fallback) {
  return Number.isFinite(value) && value > 0 ?
    Math.floor(value) :
    fallback;
}

function applyAuthoritativeViewDefaultReadMode(options = {}) {
  const suppliedAuthority =
    options?.readAuthority && Object.isFrozen(options.readAuthority) === true ?
      options.readAuthority :
      null;
  return {
    ...options,
    readAuthority: suppliedAuthority || buildControlPlaneReadAuthority({
      localReadConsistency:
        AUTHORITATIVE_CONTROL_PLANE_LOCAL_READ_CONSISTENCY,
      authoritativeReadMode:
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE
          .OWNER_RPC_PREFERRED_SQL_FALLBACK,
    }),
  };
}

function freezeRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return Object.freeze([]);
  }
  return Object.freeze(rows.map((row) => {
    return row && typeof row === 'object' ?
      Object.freeze({...row}) :
      row;
  }));
}

function freezeWitness(witness) {
  return witness && typeof witness === 'object' && !Array.isArray(witness) ?
    Object.freeze({...witness}) :
    null;
}

function freezeWitnesses(result) {
  if (Array.isArray(result?.readAuthorityWitnesses)) {
    return Object.freeze(
      result.readAuthorityWitnesses
        .map((witness) => freezeWitness(witness))
        .filter((witness) => witness !== null),
    );
  }
  const singleWitness = freezeWitness(result?.readAuthorityWitness);
  return singleWitness ?
    Object.freeze([singleWitness]) :
    Object.freeze([]);
}

function resolveRowSetComplete(result) {
  return result?.rowSetComplete === true;
}

function resolveAuthoritativeReadWorkloadProfile(
  tableName,
  resolvedOptions = {},
  additionalResourceKeys = [],
) {
  return buildControlPlaneWorkloadProfile(
    resolveControlPlaneWorkloadClass(tableName, {
      workloadClass: resolvedOptions.controlPlaneWorkloadClass,
      adminDiagnostic: resolvedOptions.adminDiagnostic === true,
    }),
    {
      workClass: resolvedOptions?.workClass || null,
      additionalResourceKeys,
    },
  );
}

function buildAuthoritativeReadKey(tableName, sql, params, options, queryTimeoutMs) {
  const resolvedOptions = options || {};
  const queryOptions =
    resolvedOptions?.queryOptions &&
      typeof resolvedOptions.queryOptions === 'object' ?
      resolvedOptions.queryOptions :
      {};
  const workloadProfile = resolveAuthoritativeReadWorkloadProfile(
    tableName,
    resolvedOptions,
  );
  const readAuthority = resolvedOptions.readAuthority;
  return JSON.stringify({
    tableName: tableName || null,
    sql: sql || null,
    params: Array.isArray(params) ? params : [],
    workloadClass: workloadProfile.workloadClass,
    workClass:
      queryOptions.workClass ||
      workloadProfile.workClass ||
      PRESSURE_WORK_CLASS.INTERACTIVE,
    readAuthority,
    expectedUniqueKeyCount:
      Number.isInteger(queryOptions.expectedUniqueKeyCount) &&
        queryOptions.expectedUniqueKeyCount > 0 ?
        queryOptions.expectedUniqueKeyCount :
        null,
    timeoutMs: queryTimeoutMs,
  });
}

function extractRowVersion(row) {
  const candidates = [
    row?.[COLUMN.LAST_HEARTBEAT],
    row?.last_heartbeat,
    row?.updated_at,
    row?.updatedAt,
    row?.created_at,
    row?.createdAt,
  ];
  let maxVersion = null;
  for (const candidate of candidates) {
    const numeric = Number(candidate);
    if (!Number.isFinite(numeric)) {
      continue;
    }
    maxVersion = maxVersion === null ?
      numeric :
      Math.max(maxVersion, numeric);
  }
  return maxVersion;
}

function resolveSnapshotVersion(rows) {
  let snapshotVersion = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    const rowVersion = extractRowVersion(row);
    if (!Number.isFinite(rowVersion)) {
      continue;
    }
    snapshotVersion = snapshotVersion === null ?
      rowVersion :
      Math.max(snapshotVersion, rowVersion);
  }
  return snapshotVersion;
}

function resolveCompositeSource(reads) {
  const sources = [...new Set(
    (Array.isArray(reads) ? reads : [])
      .map((entry) => entry?.source)
      .filter((source) => {
        return source &&
          source !== AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE.UNAVAILABLE;
      }),
  )];
  if (sources.length === 0) {
    return AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE.UNAVAILABLE;
  }
  if (sources.length === 1) {
    return sources[0];
  }
  return AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE.MIXED;
}

function readNodeSnapshotServicePartitionId(serviceRow = null) {
  const partitionId =
    serviceRow?.[COLUMN.PARTITION_ID] ??
    serviceRow?.partition_id ??
    serviceRow?.partitionId ??
    null;
  return typeof partitionId === 'string' && partitionId.length > 0 ?
    partitionId :
    null;
}

function collectNodeSnapshotPartitionIds(serviceRows = []) {
  return [...new Set(
    (Array.isArray(serviceRows) ? serviceRows : [])
      .filter((serviceRow) => {
        return String(
          serviceRow?.[COLUMN.SERVICE_TYPE] ??
          serviceRow?.service_type ??
          serviceRow?.serviceType ??
          '',
        ).toLowerCase() === String(SERVICE_TYPE.PARTITION).toLowerCase();
      })
      .map((serviceRow) => readNodeSnapshotServicePartitionId(serviceRow))
      .filter((partitionId) => partitionId !== null),
  )];
}

function buildNodeSnapshotPartitionReadQuery(partitionIds = []) {
  const normalizedPartitionIds = [...new Set(
    (Array.isArray(partitionIds) ? partitionIds : [])
      .map((partitionId) => String(partitionId || '').trim())
      .filter((partitionId) => partitionId.length > 0),
  )];
  if (normalizedPartitionIds.length === 0) {
    return null;
  }
  const placeholders = normalizedPartitionIds.map(() => '?').join(', ');
  return Object.freeze({
    sql:
      `SELECT * FROM ${TABLES.PARTITIONS} ` +
      `WHERE ${COLUMN.PARTITION_ID} IN (${placeholders})`,
    params: normalizedPartitionIds,
  });
}

class AuthoritativeControlPlaneView {
  /**
   * @param {Object} options
   */
  constructor(options = {}) {
    this.nodeId = options.nodeId || null;
    this.cdcIntegrationService = options.cdcIntegrationService || null;
    this.messageRouter = options.messageRouter || null;
    this.pressureGovernor = options.pressureGovernor || null;
    this.now = typeof options.now === 'function' ?
      options.now :
      () => Date.now();
    this.queryTimeoutMs = normalizePositiveInteger(
      options.queryTimeoutMs,
      resolveControlPlaneAuthoritativeQueryTimeoutMs(
        AUTHORITATIVE_CONTROL_PLANE_DEFAULT_QUERY_TIMEOUT_MS,
      ),
    );
    this.inFlightReadsByKey = new Map();
  }

  /**
   * Synchronize mutable runtime dependencies after construction.
   * @param {Object} [options={}]
   */
  syncOwnerDependencies(options = {}) {
    if (Object.hasOwn(options, LOCAL_STR_CDCINTEGRATIONSERVICE)) {
      this.cdcIntegrationService = options.cdcIntegrationService || null;
    }
    if (Object.hasOwn(options, LOCAL_STR_MESSAGEROUTER)) {
      this.messageRouter = options.messageRouter || null;
    }
  }

  /**
   * Return true when authoritative reads are available.
   * @return {boolean}
   */
  canRead() {
    return Boolean(
      this.cdcIntegrationService &&
      typeof this.cdcIntegrationService.executeAuthoritativeSystemTableRead ===
        'function',
    );
  }

  /**
   * @return {PressureGovernor}
   * @private
   */
  getPressureGovernor() {
    if (this.pressureGovernor) {
      this.pressureGovernor.configure({
        nodeId: this.nodeId,
        messageRouter: this.messageRouter,
      });
      return this.pressureGovernor;
    }
    this.pressureGovernor = PressureGovernor.getShared({
      nodeId: this.nodeId,
      messageRouter: this.messageRouter,
    });
    return this.pressureGovernor;
  }

  /**
   * Execute one authoritative control-plane table read.
   * @param {string} tableName
   * @param {string} sql
   * @param {Array<*>} params
  * @param {Object} [options]
  * @return {Promise<Object>}
  */
  async readRows(tableName, sql, params = [], options = {}) {
    const resolvedOptions = applyAuthoritativeViewDefaultReadMode(options || {});
    const queryTimeoutMs = normalizePositiveInteger(
      resolvedOptions.queryTimeoutMs,
      this.queryTimeoutMs,
    );
    const readKey = buildAuthoritativeReadKey(
      tableName,
      sql,
      params,
      resolvedOptions,
      queryTimeoutMs,
    );
    if (this.inFlightReadsByKey.has(readKey)) {
      return this.inFlightReadsByKey.get(readKey);
    }

    let inFlightRead = null;
    inFlightRead = (async () => {
      const observedAtMs = this.now();
      const observedAt = new Date(observedAtMs).toISOString();
      const workloadProfile = resolveAuthoritativeReadWorkloadProfile(
        tableName,
        resolvedOptions,
        [
          'control-plane:read',
          `control-plane:table:${tableName || 'unknown'}`,
        ],
      );
      const readAuthority = resolvedOptions.readAuthority;
      const pressureDecision = await this.getPressureGovernor().admit({
        workClass:
          workloadProfile.workClass || PRESSURE_WORK_CLASS.INTERACTIVE,
        resourceKeys: workloadProfile.resourceKeys,
      });
      const queryOptions = {
        ...(resolvedOptions.queryOptions &&
          typeof resolvedOptions.queryOptions === 'object' ?
          resolvedOptions.queryOptions :
          {}),
        timeoutMs: queryTimeoutMs,
        sessionId:
          typeof resolvedOptions?.queryOptions?.sessionId === 'string' &&
            resolvedOptions.queryOptions.sessionId.length > 0 ?
            resolvedOptions.queryOptions.sessionId :
            `authoritative-control-plane-read:${this.nodeId || 'unknown'}:` +
              `${tableName}:${observedAtMs}`,
        routingReadinessDimension:
          readAuthority.routingReadinessDimension,
        workloadClass: workloadProfile.workloadClass,
        workClass:
          resolvedOptions?.queryOptions?.workClass ||
          workloadProfile.workClass ||
          PRESSURE_WORK_CLASS.INTERACTIVE,
        deliveryPriority:
          resolvedOptions?.queryOptions?.deliveryPriority ||
          resolvedOptions?.deliveryPriority ||
          null,
        // Authoritative repair reads must not recurse back into readiness
        // refresh through routed owner-RPC fallback.
        allowReadinessAuthoritativeRefresh: false,
        readAuthority,
      };
      const deliverySource = resolveControlPlaneSystemTableDeliverySource({
        deliverySource: queryOptions.deliverySource || null,
        tableName,
        sql,
      });
      if (typeof deliverySource === 'string' && deliverySource.length > 0) {
        queryOptions.deliverySource = deliverySource;
      }
      if (!this.canRead()) {
        return Object.freeze({
          success: false,
          tableName,
          rows: Object.freeze([]),
          count: 0,
          rowCount: 0,
          rowSetComplete: false,
          readAuthorityWitness: null,
          readAuthorityWitnesses: Object.freeze([]),
          authoritativeObservation: null,
          source: AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE.UNAVAILABLE,
          usedSqlFallback: false,
          snapshotVersion: null,
          observedAt,
          observedAtMs,
          error: LOCAL_STR_AUTHORITATIVE_ROW_SOURCE_UNAVAILABLE,
        });
      }

      if (pressureDecision.action === PRESSURE_GOVERNOR_ACTION.DEFER ||
          pressureDecision.action === PRESSURE_GOVERNOR_ACTION.REJECT) {
        const failure = buildPressureAdmissionFailure(pressureDecision, {
          tableName,
        });
        return Object.freeze({
          ...failure,
          rows: freezeRows(failure.rows),
          count: 0,
          rowCount: 0,
          rowSetComplete: false,
          readAuthorityWitness: null,
          readAuthorityWitnesses: Object.freeze([]),
          authoritativeObservation: null,
          source: AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE.UNAVAILABLE,
          usedSqlFallback: false,
          snapshotVersion: null,
          observedAt,
          observedAtMs,
        });
      }

      const result =
        await this.cdcIntegrationService.executeAuthoritativeSystemTableRead(
          tableName,
          sql,
          params,
          {
            cacheFallbackPredicate: resolvedOptions?.cacheFallbackPredicate,
            readAuthority,
            queryOptions,
          },
        );
      const rows = freezeRows(result?.rows);
      const source = normalizeReadSource(result?.source);
      const readAuthorityWitnesses = freezeWitnesses(result);
      const readAuthorityWitness =
        readAuthorityWitnesses[0] || freezeWitness(result?.readAuthorityWitness);
      const rowSetComplete = resolveRowSetComplete(result);
      const authoritativeObservation =
        result?.authoritativeObservation &&
          typeof result.authoritativeObservation === 'object' ?
          Object.freeze({...result.authoritativeObservation}) :
          null;

      return Object.freeze({
        success: result?.success === true,
        tableName,
        rows,
        count: rows.length,
        rowCount: rows.length,
        rowSetComplete,
        readAuthorityWitness,
        readAuthorityWitnesses,
        authoritativeObservation,
        source,
        localReadHit: result?.localReadHit === true,
        localReplicaFallbackHit: result?.localReplicaFallbackHit === true,
        usedSqlFallback:
          result?.usedSqlFallback === true ||
          source === AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE.SQL_QUERY_ENGINE,
        queryTimeoutMs:
          Number.isFinite(result?.queryTimeoutMs) ?
            result.queryTimeoutMs :
            queryTimeoutMs,
        systemTableDiagnostics:
          result?.systemTableDiagnostics &&
            typeof result.systemTableDiagnostics === 'object' ?
            Object.freeze({...result.systemTableDiagnostics}) :
            null,
        snapshotVersion: resolveSnapshotVersion(rows),
        observedAt,
        observedAtMs,
        error: result?.success === true ?
          null :
          (result?.error || LOCAL_STR_AUTHORITATIVE_QUERY_FAILED),
      });
    })().finally(() => {
      if (this.inFlightReadsByKey.get(readKey) === inFlightRead) {
        this.inFlightReadsByKey.delete(readKey);
      }
    });

    this.inFlightReadsByKey.set(readKey, inFlightRead);
    return inFlightRead;
  }

  /**
   * Read canonical owner rows needed to make a readiness decision.
   *
   * This named interaction owns the whole cross-subsystem contract. Callers
   * cannot accidentally route readiness evidence through ordinary readiness,
   * fall back to a stale SQL projection, or accept a non-leader owner replica.
   * Optional workload/timeout fields remain caller-owned; authority fields do
   * not.
   *
   * @param {string} tableName
   * @param {string} sql
   * @param {Array<*>} params
   * @param {Object} [options]
   * @return {Promise<Object>}
   */
  async readReadinessOwnerRows(tableName, sql, params = [], options = {}) {
    const readAuthority = buildControlPlaneReadAuthority({
      authoritativeReadMode:
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED,
      leaderMode: CONTROL_PLANE_READ_LEADER_MODE.REQUIRED,
      purpose: CONTROL_PLANE_READ_PURPOSE.READINESS_INTERNAL,
    });
    return this.readRows(tableName, sql, params, {
      ...options,
      readAuthority,
    });
  }

  /**
   * Read node, service, and partition evidence for one node through the
   * canonical authoritative owner path.
   * @param {string} nodeId
   * @param {Object} [options]
   * @return {Promise<Object>}
   */
  async readNodeSnapshot(nodeId, options = {}) {
    const normalizedNodeId = String(nodeId || '');
    const matchesNodeId = (row) =>
      row?.[COLUMN.NODE_ID] === normalizedNodeId ||
      row?.node_id === normalizedNodeId;
    const resolvedBaseReadOptions = applyAuthoritativeViewDefaultReadMode(options);
    const baseReadOptions = {
      ...resolvedBaseReadOptions,
      readAuthority: buildControlPlaneReadAuthority({
        ...resolvedBaseReadOptions.readAuthority,
        replicaFallbackConsistency:
          resolvedBaseReadOptions.readAuthority.replicaFallbackConsistency ||
          LOCAL_SYSTEM_TABLE_QUERY_CONSISTENCY.ANY_REPLICA,
      }),
    };
    // Node-scoped reads are eventually-consistent readiness snapshots; opt them
    // into the central local-CDC-cache fallback (gated/default-off) so a joiner
    // with no local replica reads from the existing cache instead of routing to
    // the overloaded owner. The predicate mirrors the SQL WHERE node_id = ?.
    const nodeScopedReadOptions = {
      ...baseReadOptions,
      cacheFallbackPredicate: matchesNodeId,
    };
    const [nodeRead, serviceRead] = await Promise.all([
      this.readRows(
        TABLES.NODES,
        `SELECT * FROM ${TABLES.NODES} WHERE ${COLUMN.NODE_ID} = ?`,
        [normalizedNodeId],
        nodeScopedReadOptions,
      ),
      this.readRows(
        TABLES.SERVICES,
        `SELECT * FROM ${TABLES.SERVICES} WHERE ${COLUMN.NODE_ID} = ?`,
        [normalizedNodeId],
        nodeScopedReadOptions,
      ),
    ]);
    const nodeRows = nodeRead.rows;
    const serviceRows = serviceRead.rows;
    const snapshotPartitionIds = collectNodeSnapshotPartitionIds(serviceRows);
    const partitionReadQuery = buildNodeSnapshotPartitionReadQuery(
      snapshotPartitionIds,
    );
    const snapshotPartitionIdSet = new Set(snapshotPartitionIds);
    const partitionRead = partitionReadQuery ?
      await this.readRows(
        TABLES.PARTITIONS,
        partitionReadQuery.sql,
        partitionReadQuery.params,
        {
          ...baseReadOptions,
          cacheFallbackPredicate: (row) => snapshotPartitionIdSet.has(
            row?.[COLUMN.PARTITION_ID] ?? row?.partition_id,
          ),
        },
      ) :
      Object.freeze({
        success: true,
        rows: freezeRows([]),
        source: resolveCompositeSource([nodeRead, serviceRead]),
        observedAtMs:
          Number.isFinite(serviceRead?.observedAtMs) ?
            serviceRead.observedAtMs :
            nodeRead?.observedAtMs,
      });
    const partitionRows = partitionRead.rows;
    const nodeRow = nodeRows.find((row) => {
      return row?.[COLUMN.NODE_ID] === normalizedNodeId ||
        row?.node_id === normalizedNodeId;
    }) || nodeRows[0] || null;
    const lastHeartbeat = Number(
      nodeRow?.[COLUMN.LAST_HEARTBEAT] ??
        nodeRow?.last_heartbeat,
    );
    const snapshotObservedAtMs =
      Number.isFinite(nodeRead?.observedAtMs) ?
        nodeRead.observedAtMs :
        (
          Number.isFinite(serviceRead?.observedAtMs) ?
            serviceRead.observedAtMs :
            (
              Number.isFinite(partitionRead?.observedAtMs) ?
                partitionRead.observedAtMs :
                this.now()
            )
        );

    return Object.freeze({
      nodeId: normalizedNodeId,
      nodeRow,
      nodeRows,
      serviceRows,
      partitionRows,
      source: resolveCompositeSource([nodeRead, serviceRead, partitionRead]),
      snapshotVersion:
        resolveSnapshotVersion(nodeRows) ??
        resolveSnapshotVersion(serviceRows) ??
        resolveSnapshotVersion(partitionRows),
      freshness: Object.freeze({
        lastHeartbeat:
          Number.isFinite(lastHeartbeat) ? lastHeartbeat : null,
        heartbeatAgeMs:
          Number.isFinite(lastHeartbeat) ?
            Math.max(0, snapshotObservedAtMs - lastHeartbeat) :
            null,
      }),
      tables: Object.freeze({
        nodes: nodeRead,
        services: serviceRead,
        partitions: partitionRead,
      }),
    });
  }
}

export {
  AUTHORITATIVE_CONTROL_PLANE_VIEW_SOURCE,
  AuthoritativeControlPlaneView,
};
