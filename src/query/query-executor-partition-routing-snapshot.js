import {QUERY_EXECUTOR_SHARED} from './query-executor-shared.js';

const {
  CONTROL_PLANE_READINESS_DIMENSION,
  LOG_MSG,
  QUERY_EXECUTOR_LITERAL,
  QUERY_LOG_MSG,
  QUERY_ROUTING_DIAGNOSTIC_REASON,
  QUERY_ROUTING_REPAIR_REASON,
  READINESS_SNAPSHOT_KEY,
  SERVICE_TYPE,
  TABLES,
  resolveCanonicalLeaderRoutingGapState,
  resolveReadinessObservedAgeMs,
} = QUERY_EXECUTOR_SHARED;

const DEFAULT_MINIMUM_ROUTABLE_COUNT = 1;

function resolveMinimumRoutableCount(options) {
  const value = Number(options?.minimumRoutableCount);
  return Number.isSafeInteger(value) && value > DEFAULT_MINIMUM_ROUTABLE_COUNT ?
    value : DEFAULT_MINIMUM_ROUTABLE_COUNT;
}

// The typed denial reason and the committed serve answer a denial rests on.
function readRoutingDenialAnswer(routing) {
  return {
    reasonCode: routing.reasonCode ?? null,
    serveEligibility: routing.serveEligibility ?? null,
  };
}

function hasCachedPartitionServicesReader(systemCache) {
  return Boolean(systemCache?.servicesForPartition || systemCache?.filter);
}

function collectCachedPartitionServiceRows(systemCache, partitionId) {
  if (!systemCache) {
    return [];
  }
  if (systemCache.servicesForPartition) {
    const indexedRows = systemCache.servicesForPartition(partitionId);
    const matching = [];
    for (const service of indexedRows) {
      if (
        service?.partition_id === partitionId &&
        service?.service_type === SERVICE_TYPE.PARTITION
      ) {
        matching.push(service);
      }
    }
    return matching;
  }
  if (systemCache.filter) {
    return (
      systemCache.filter(
        TABLES.SERVICES,
        (service) =>
          service.partition_id === partitionId &&
          service.service_type === SERVICE_TYPE.PARTITION,
      ) || []
    );
  }
  return [];
}

function readCachedPositiveVersion(value) {
  const version = Number(value);
  return Number.isSafeInteger(version) && version > 0 ? version : null;
}

function readCachedPartitionRowDirect(systemCache, partitionId) {
  return systemCache?.get?.(TABLES.PARTITIONS, partitionId) || null;
}

function readCachedTableActiveVersion(systemCache, partitionRow) {
  const byId = partitionRow.table_id ?
    systemCache?.get?.(TABLES.TABLES, partitionRow.table_id) : null;
  const tableRow = byId ||
    (partitionRow.table_name ?
      systemCache?.get?.(TABLES.TABLES, partitionRow.table_name) : null);
  return readCachedPositiveVersion(tableRow?.active_partition_version);
}

const queryExecutorPartitionRoutingSnapshotMethods = {
  /**
   * Build one owner-style snapshot for partition routing diagnostics.
   * @param {string} partitionId
   * @param {string} [routingReadinessDimension]
   * @return {Object}
   */
  getPartitionRoutingSnapshot(
    partitionId,
    routingReadinessDimension = this.defaultRoutingReadinessDimension,
    routingOptions = {},
  ) {
    const serviceRows = this.getPartitionServiceRows(partitionId);
    const canonicalLeaderRoutingState =
      this.getCanonicalPartitionLeaderRoutingState(partitionId, serviceRows);
    const canonicalLeaderIdentity =
      canonicalLeaderRoutingState.canonicalLeaderIdentity;
    const canonicalLeaderObservation =
      canonicalLeaderRoutingState.canonicalLeaderObservation;
    const canonicalLeaderNodeId =
      canonicalLeaderRoutingState.canonicalLeaderNodeId;
    const evaluatedServices = serviceRows.map((service) => ({
      service,
      routing: this.evaluatePartitionServiceRoutability(
        service,
        routingReadinessDimension,
        routingOptions,
      ),
    }));
    const activeAddressedServices = evaluatedServices
      .filter((entry) => {
        return (
          entry.routing.reasonCode !==
            QUERY_ROUTING_DIAGNOSTIC_REASON.SERVICE_INACTIVE &&
          entry.routing.reasonCode !==
            QUERY_ROUTING_DIAGNOSTIC_REASON.SERVICE_ADDRESS_MISSING
        );
      })
      .map((entry) => entry.service);
    const routableServices = evaluatedServices
      .filter((entry) => entry.routing.routable === true)
      .map((entry) => entry.service);
    const canonicalLeaderServiceCount = canonicalLeaderNodeId ?
      serviceRows.filter(
        (service) => service?.node_id === canonicalLeaderNodeId,
      ).length :
      0;
    const canonicalLeaderRoutingGapState =
      resolveCanonicalLeaderRoutingGapState({
        canonicalLeaderNodeId,
        canonicalLeaderServiceCount,
        serviceRowCount: serviceRows.length,
        activeAddressedServiceCount: activeAddressedServices.length,
      });
    return Object.freeze({
      partitionId,
      routingReadinessDimension,
      reasonCode: this.resolvePartitionRoutingReasonCode(
        serviceRows,
        activeAddressedServices,
        routableServices,
      ),
      canonicalLeaderIdentityState:
        canonicalLeaderIdentity?.state || null,
      canonicalLeaderIdentitySource:
        canonicalLeaderIdentity?.source || null,
      bootstrapLeaderStabilizationState:
        canonicalLeaderIdentity?.bootstrapLeaderStabilizationState || null,
      canonicalLeaderObservationState:
        canonicalLeaderObservation?.state || null,
      canonicalLeaderObservationReasonCode:
        canonicalLeaderObservation?.reasonCode || null,
      canonicalLeaderNodeId,
      canonicalLeaderRoutingGapState,
      leaderKnown: canonicalLeaderNodeId !== null,
      serviceRowCount: serviceRows.length,
      activeAddressedServiceCount: activeAddressedServices.length,
      routableServiceCount: routableServices.length,
      canonicalLeaderServiceCount,
      serviceRows: Object.freeze([...serviceRows]),
      activeAddressedServices: Object.freeze([...activeAddressedServices]),
      routableServices: Object.freeze([...routableServices]),
      deniedByNodeId: this.buildRoutingDeniedNodeSummary(
        evaluatedServices,
        routingReadinessDimension,
      ),
    });
  },

  /**
   * Resolve partition service rows from cache and overlay metadata.
   * @param {string} partitionId - Partition ID.
   * @return {Array<Object>} Partition service rows.
   * @private
   */
  getPartitionServiceRows(partitionId) {
    const overlayServices = this.getOverlayPartitionServices(partitionId);
    const hasOverlayServices = overlayServices.length > 0;
    const overlayMasksCacheServices =
      this.shouldOverlayMaskCacheServices(partitionId);
    if (!this.systemCache && !hasOverlayServices) {
      this.logger.warn(LOG_MSG.SYSTEM_CACHE_PARTITION_LOOKUP_UNAVAILABLE, {
        partitionId,
      });
      return [];
    }
    if (
      !hasOverlayServices &&
      !hasCachedPartitionServicesReader(this.systemCache)
    ) {
      this.logger.warn(QUERY_LOG_MSG.SYSTEM_CACHE_FILTER_UNSUPPORTED, {
        partitionId,
      });
      return [];
    }
    const services = [];

    // Overlay metadata is authoritative during runtime repair and must
    // override stale cache rows for the same replica/service identity.
    const overlayRows = this.getOverlayPartitionServices(partitionId).filter(
      (service) =>
        service.partition_id === partitionId &&
        service.service_type === SERVICE_TYPE.PARTITION,
    );
    services.push(...overlayRows);
    if (!overlayMasksCacheServices) {
      services.push(
        ...collectCachedPartitionServiceRows(this.systemCache, partitionId),
      );
    }
    if (services.length === 0) {
      return [];
    }
    const deduped = [];
    const seen = new Set();
    for (const service of services) {
      const dedupeKey =
        service.service_id || service.replica_id || service.address;
      if (!dedupeKey || seen.has(dedupeKey)) {
        continue;
      }
      seen.add(dedupeKey);
      deduped.push(service);
    }
    return deduped;
  },

  /**
   * Resolve one typed routing reason from the partition service snapshot.
   * @param {Object[]} serviceRows
   * @param {Object[]} activeAddressedServices
   * @param {Object[]} routableServices
   * @return {string}
   * @private
   */
  resolvePartitionRoutingReasonCode(
    serviceRows,
    activeAddressedServices,
    routableServices,
  ) {
    if (serviceRows.length === 0) {
      return QUERY_ROUTING_DIAGNOSTIC_REASON.NO_SERVICE_ROWS;
    }
    if (activeAddressedServices.length === 0) {
      return QUERY_ROUTING_DIAGNOSTIC_REASON.NO_ACTIVE_ADDRESSED_SERVICES;
    }
    if (routableServices.length === 0) {
      return QUERY_ROUTING_DIAGNOSTIC_REASON.ALL_SERVICES_FILTERED_BY_READINESS;
    }
    return QUERY_ROUTING_DIAGNOSTIC_REASON.OK;
  },

  /**
   * The executing node's own clock, for diagnostics only. An executor that
   * was given no time source states no age rather than reading an ambient
   * clock the node does not own.
   * @return {number|null}
   * @private
   */
  readRoutingDecisionNowMs() {
    return typeof this.nowFn === QUERY_EXECUTOR_LITERAL.STRING_FUNCTION ?
      this.nowFn() :
      null;
  },

  /**
   * Build per-node denial summaries for one routing snapshot.
   * @param {Array<Object>} evaluatedServices
   * @param {string} routingReadinessDimension
   * @return {Object}
   * @private
   */
  buildRoutingDeniedNodeSummary(evaluatedServices, routingReadinessDimension) {
    const deniedByNodeId = {};
    for (const entry of Array.isArray(evaluatedServices) ?
      evaluatedServices :
      []) {
      const service = entry?.service || null;
      const routing = entry?.routing || null;
      const nodeId = String(service?.node_id || service?.nodeId || '');
      if (
        !nodeId ||
        !routing ||
        routing.routable === true ||
        !routing.readinessSummary
      ) {
        continue;
      }
      const existing = deniedByNodeId[nodeId] || {
        decisionDimension: routingReadinessDimension,
        observedAt: routing.readinessSummary.observedAt || null,
        // Whether the record this denial was made on was the planning
        // owner's deferred contract: an inherited verdict looked exactly
        // like a current one. Its AGE is added where the line is built, so
        // no clock is read per denied node per snapshot.
        deferred: routing.readinessSummary.deferred === true,
        lifecycleState: routing.readinessSummary.lifecycleState || null,
        reasonCodes: [],
        failedDimensions: [],
        ...readRoutingDenialAnswer(routing),
      };
      const runtimeAuthority =
        routing.readinessSummary[READINESS_SNAPSHOT_KEY.RUNTIME_AUTHORITY] ||
        null;
      if (
        runtimeAuthority &&
        typeof runtimeAuthority === QUERY_EXECUTOR_LITERAL.STRING_OBJECT
      ) {
        existing[READINESS_SNAPSHOT_KEY.RUNTIME_AUTHORITY] = runtimeAuthority;
      }
      const projectionReadinessContract =
        routing.readinessSummary[
          READINESS_SNAPSHOT_KEY.PROJECTION_READINESS_CONTRACT
        ] || null;
      if (
        projectionReadinessContract &&
        typeof projectionReadinessContract ===
          QUERY_EXECUTOR_LITERAL.STRING_OBJECT
      ) {
        existing[READINESS_SNAPSHOT_KEY.PROJECTION_READINESS_CONTRACT] =
          projectionReadinessContract;
      }
      for (const reasonCode of routing.readinessSummary.reasonCodes) {
        if (!existing.reasonCodes.includes(reasonCode)) {
          existing.reasonCodes.push(reasonCode);
        }
      }
      for (const failedDimension of routing.readinessSummary.failedDimensions) {
        if (!existing.failedDimensions.includes(failedDimension)) {
          existing.failedDimensions.push(failedDimension);
        }
      }
      deniedByNodeId[nodeId] = existing;
    }
    return Object.freeze(deniedByNodeId);
  },

  /**
   * Build a compact routing snapshot summary suitable for logs.
   * @param {Object|null} routingSnapshot
   * @return {Object|null}
   * @private
   */
  /**
   * Add the age of each denied candidate's readiness record. Reached only
   * from a line that is actually being emitted, so exactly one clock read
   * happens per line rather than one per denied node per routing snapshot.
   * @param {Object} deniedByNodeId
   * @return {Object}
   * @private
   */
  buildDeniedNodeSummaryWithAges(deniedByNodeId) {
    const nowMs = this.readRoutingDecisionNowMs();
    const aged = {};
    for (const nodeId of Object.keys(deniedByNodeId)) {
      const entry = deniedByNodeId[nodeId];
      aged[nodeId] = {
        ...entry,
        observedAgeMs: resolveReadinessObservedAgeMs(
          entry?.observedAt ?? null,
          nowMs,
        ),
      };
    }
    return aged;
  },

  summarizePartitionRoutingSnapshot(routingSnapshot) {
    if (
      !routingSnapshot ||
      typeof routingSnapshot !== QUERY_EXECUTOR_LITERAL.STRING_OBJECT
    ) {
      return null;
    }
    return {
      reasonCode: routingSnapshot.reasonCode || null,
      routingReadinessDimension:
        routingSnapshot.routingReadinessDimension || null,
      serviceRowCount: Number(routingSnapshot.serviceRowCount || 0),
      activeAddressedServiceCount: Number(
        routingSnapshot.activeAddressedServiceCount || 0,
      ),
      routableServiceCount: Number(
        routingSnapshot.routableServiceCount || 0,
      ),
      canonicalLeaderServiceCount: Number(
        routingSnapshot.canonicalLeaderServiceCount || 0,
      ),
      leaderKnown: routingSnapshot.leaderKnown === true,
      canonicalLeaderNodeId: routingSnapshot.canonicalLeaderNodeId || null,
      deniedByNodeId: this.buildDeniedNodeSummaryWithAges(
        routingSnapshot.deniedByNodeId || {},
      ),
    };
  },

  /**
   * Emit typed diagnostics when partition routing has no usable candidates.
   * @param {Object|null} routingSnapshot
   * @private
   */
  logPartitionRoutingDenial(routingSnapshot) {
    const reasonCode = String(
      routingSnapshot?.reasonCode ||
        QUERY_ROUTING_DIAGNOSTIC_REASON.NO_SERVICE_ROWS,
    );
    const warnKey =
      String(routingSnapshot?.partitionId || '') + ':' + reasonCode;
    const now = Date.now();
    const lastWarnAt = this.noServiceWarnLastAt.get(warnKey);
    if (
      Number.isFinite(lastWarnAt) &&
      now - lastWarnAt < this.noServiceWarnThrottleMs
    ) {
      return;
    }
    this.noServiceWarnLastAt.set(warnKey, now);
    const message =
      reasonCode ===
      QUERY_ROUTING_DIAGNOSTIC_REASON.ALL_SERVICES_FILTERED_BY_READINESS ?
        QUERY_LOG_MSG.PARTITION_ROUTING_CANDIDATES_FILTERED :
        QUERY_LOG_MSG.NO_ACTIVE_SERVICE_FOR_PARTITION;
    this.logger.warn(message, {
      partitionId: routingSnapshot?.partitionId || null,
      routingSnapshot: this.summarizePartitionRoutingSnapshot(routingSnapshot),
    });
  },

  /**
   * Await one authoritative readiness repair when routing denial indicates the
   * local cache filtered all active candidates based on stale node evidence.
   * @param {Object|null} routingSnapshot
   * @return {Promise<boolean>}
   * @private
   */
  async maybeAwaitDeniedPartitionRoutingRepair(routingSnapshot, options = {}) {
    if (!routingSnapshot) {
      return false;
    }
    const allowReadinessAuthoritativeRefresh =
      this.shouldAllowRoutingAuthoritativeRefresh(options);
    const deniedNodeIds =
      this.collectAllFilteredRoutingRepairNodeIds(routingSnapshot, options);
    const shouldRepairServiceGap =
      this.shouldRepairCanonicalLeaderServiceGap(routingSnapshot, options);
    const repairNodeIds = new Set(deniedNodeIds);
    if (
      shouldRepairServiceGap &&
      typeof routingSnapshot.canonicalLeaderNodeId ===
        QUERY_EXECUTOR_LITERAL.STRING_STRING &&
      routingSnapshot.canonicalLeaderNodeId.length > 0
    ) {
      repairNodeIds.add(routingSnapshot.canonicalLeaderNodeId);
    }
    // A serve denial waits on the committed answer and never runs the
    // projection-readiness evaluator. A missing canonical-leader service row
    // is row maintenance: the routing-metadata overlay below re-fetches the
    // partition's rows; it never grants serving.
    const attemptedRepair =
      routingSnapshot.routingReadinessDimension ===
        CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE ?
        await this.awaitServeEligibilityRefreshForDenial(
          deniedNodeIds,
          allowReadinessAuthoritativeRefresh,
          options,
        ) :
        await this.awaitProjectionRoutingRepair(
          routingSnapshot,
          repairNodeIds,
          allowReadinessAuthoritativeRefresh,
        );
    if (!shouldRepairServiceGap) {
      return attemptedRepair;
    }
    const overlayRepaired = await this.refreshRoutingMetadataOverlay(
      routingSnapshot,
      {
        partitionId: routingSnapshot.partitionId || null,
        routingReadinessDimension:
          routingSnapshot.routingReadinessDimension ||
          this.defaultRoutingReadinessDimension,
        requireAuthoritativeOwnerRpc: options.requireAuthoritativeOwnerRpc === true,
        queryTimeoutMs: options.timeoutMs,
        refreshReason: QUERY_ROUTING_REPAIR_REASON.NO_HANDLER_STALE_SERVICE,
      },
    );
    if (overlayRepaired && !attemptedRepair && routingSnapshot.partitionId) {
      await this.awaitPostOverlayRoutingRepair(
        routingSnapshot,
        allowReadinessAuthoritativeRefresh,
        options,
      );
    }
    return attemptedRepair || overlayRepaired;
  },

  async awaitPostOverlayRoutingRepair(
    routingSnapshot,
    allowReadinessAuthoritativeRefresh,
    options = {},
  ) {
    const routingReadinessDimension =
      routingSnapshot.routingReadinessDimension ||
      this.defaultRoutingReadinessDimension;
    const postOverlaySnapshot = this.getPartitionRoutingSnapshot(
      routingSnapshot.partitionId,
      routingReadinessDimension,
    );
    const postOverlayDeniedNodeIds =
      this.collectAllFilteredRoutingRepairNodeIds(postOverlaySnapshot, options);
    if (postOverlayDeniedNodeIds.length === 0) {
      return;
    }
    if (
      routingReadinessDimension ===
      CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE
    ) {
      await this.awaitServeEligibilityRefreshForDenial(
        postOverlayDeniedNodeIds,
        allowReadinessAuthoritativeRefresh,
        options,
      );
      return;
    }
    await this.awaitProjectionRoutingRepair(
      postOverlaySnapshot,
      new Set(postOverlayDeniedNodeIds),
      allowReadinessAuthoritativeRefresh,
    );
  },

  /**
   * Non-serve denials refresh the projected readiness of the denied nodes
   * through the readiness owner's authoritative evidence repair.
   * @param {Object} routingSnapshot
   * @param {Set<string>} repairNodeIds
   * @param {boolean} allowRefresh
   * @return {Promise<boolean>} whether a repair was attempted.
   * @private
   */
  async awaitProjectionRoutingRepair(routingSnapshot, repairNodeIds,
    allowRefresh) {
    if (
      !allowRefresh ||
      typeof this.controlPlaneReadinessService?.getNodeReadiness !==
        'function' ||
      repairNodeIds.size === 0
    ) {
      return false;
    }
    await Promise.all(
      [...repairNodeIds].map(async (nodeId) => {
        try {
          await this.controlPlaneReadinessService.getNodeReadiness(nodeId, {
            allowAuthoritativeRefresh: true,
            requireFreshOnIneligible: true,
            decisionDimension: routingSnapshot.routingReadinessDimension,
          });
        } catch (_error) {
          return null;
        }
        return null;
      }),
    );
    return true;
  },

  /**
   * Serve denials wait on the readiness owner's committed refresh (the
   * owner's completion, bounded by the read's own deadline), then the caller
   * re-decides once on the new answer; no per-node projection repair.
   * @param {Array<string>} deniedNodeIds
   * @param {boolean} allowRefresh
   * @param {Object} [options]
   * @return {Promise<boolean>} whether a refresh was awaited.
   * @private
   */
  async awaitServeEligibilityRefreshForDenial(
    deniedNodeIds,
    allowRefresh,
    options = {},
  ) {
    if (
      !allowRefresh ||
      deniedNodeIds.length === 0 ||
      typeof this.controlPlaneReadinessService?.readServeEligibility !==
        'function'
    ) {
      return false;
    }
    await this.controlPlaneReadinessService.readServeEligibility(options);
    return true;
  },

  /**
   * Collect nodes to refresh when every active service row was filtered by
   * readiness.
   * @param {Object|null} routingSnapshot
   * @return {Array<string>}
   * @private
   */
  collectAllFilteredRoutingRepairNodeIds(routingSnapshot, options = {}) {
    const minimumRoutableCount = resolveMinimumRoutableCount(options);
    const belowMinimumRoutable =
      minimumRoutableCount > DEFAULT_MINIMUM_ROUTABLE_COUNT &&
      Number(routingSnapshot?.routableServiceCount) < minimumRoutableCount;
    if (
      (!belowMinimumRoutable &&
        routingSnapshot?.reasonCode !==
          QUERY_ROUTING_DIAGNOSTIC_REASON.ALL_SERVICES_FILTERED_BY_READINESS) ||
      Number(routingSnapshot?.activeAddressedServiceCount) <= 0
    ) {
      return [];
    }
    return Object.keys(routingSnapshot.deniedByNodeId || {});
  },

  /**
   * Return true when authoritative node/service repair should refresh the
   * canonical leader node because its service rows are missing locally, either
   * while peer replicas remain visible, when local cache has fewer active
   * addressed services than minimumRoutableCount, or when the local cache has
   * no service rows for the partition at all.
   * @param {Object|null} routingSnapshot
   * @param {Object} [options]
   * @return {boolean}
   * @private
   */
  shouldRepairCanonicalLeaderServiceGap(routingSnapshot, options = {}) {
    if (!routingSnapshot) {
      return false;
    }
    const minimumRoutableCount = resolveMinimumRoutableCount(options);
    if (
      routingSnapshot.reasonCode ===
        QUERY_ROUTING_DIAGNOSTIC_REASON.NO_SERVICE_ROWS ||
      routingSnapshot.reasonCode ===
        QUERY_ROUTING_DIAGNOSTIC_REASON.NO_ACTIVE_ADDRESSED_SERVICES ||
      Number(routingSnapshot.activeAddressedServiceCount) < minimumRoutableCount
    ) {
      return true;
    }
    const hasCanonicalLeader =
      routingSnapshot.leaderKnown === true &&
      typeof routingSnapshot.canonicalLeaderNodeId ===
        QUERY_EXECUTOR_LITERAL.STRING_STRING &&
      routingSnapshot.canonicalLeaderNodeId.length > 0;
    if (!hasCanonicalLeader) {
      return false;
    }
    const activeLeaderServiceCount = Array.isArray(
      routingSnapshot.activeAddressedServices,
    ) ?
      routingSnapshot.activeAddressedServices.filter(
        (service) =>
          service?.node_id === routingSnapshot.canonicalLeaderNodeId,
      ).length :
      Number(routingSnapshot.canonicalLeaderServiceCount);
    return (
      activeLeaderServiceCount === 0 &&
      (Number(routingSnapshot.activeAddressedServiceCount) > 0 ||
        Number(routingSnapshot.serviceRowCount) === 0)
    );
  },

  /**
   * Emit the generic no-service warning only when typed routing diagnostics did
   * not already capture a more specific readiness-filtered denial.
   * @param {string} partitionId
   * @param {Object|null} routingSnapshot
   * @private
   */
  logNoServiceForPartition(partitionId, routingSnapshot = null) {
    if (
      routingSnapshot?.reasonCode ===
      QUERY_ROUTING_DIAGNOSTIC_REASON.ALL_SERVICES_FILTERED_BY_READINESS
    ) {
      return;
    }
    const now = Date.now();
    const lastAt = this.noServiceWarnLastAt.get(partitionId);
    if (
      Number.isFinite(lastAt) &&
      now - lastAt < this.noServiceWarnThrottleMs
    ) {
      return;
    }
    this.noServiceWarnLastAt.set(partitionId, now);
    this.logger.warn(QUERY_LOG_MSG.NO_SERVICE_FOR_PARTITION, {
      partitionId,
    });
  },

  /**
   * Get write-routable partition services from system cache.
   * @param {string} partitionId - Partition ID.
   * @return {Array<Object>} Routable services for the partition.
   * @private
   */
  getRoutablePartitionServices(
    partitionId,
    routingReadinessDimension = this.defaultRoutingReadinessDimension,
  ) {
    return this.getPartitionRoutingSnapshot(
      partitionId,
      routingReadinessDimension,
    ).routableServices;
  },

  /**
   * Check whether a partition has write-routable services in the system cache.
   * @param {string} partitionId - Partition ID.
   * @return {boolean} True when routable services exist.
   * @private
   */
  hasRoutablePartitionService(
    partitionId,
    routingReadinessDimension = this.defaultRoutingReadinessDimension,
  ) {
    return (
      this.getPartitionRoutingSnapshot(partitionId, routingReadinessDimension)
        .routableServiceCount > 0
    );
  },

  /**
   * Check whether partition metadata exists in the cache.
   * @param {string} partitionId - Partition ID.
   * @return {boolean} True when partition metadata exists.
   * @private
   */
  hasPartitionRecord(partitionId) {
    if (this.systemCache) {
      if (
        typeof this.systemCache.has === QUERY_EXECUTOR_LITERAL.STRING_FUNCTION
      ) {
        if (this.systemCache.has(TABLES.PARTITIONS, partitionId)) {
          return true;
        }
      } else if (
        typeof this.systemCache.get === QUERY_EXECUTOR_LITERAL.STRING_FUNCTION
      ) {
        if (this.systemCache.get(TABLES.PARTITIONS, partitionId)) {
          return true;
        }
      } else if (
        typeof this.systemCache.filter ===
        QUERY_EXECUTOR_LITERAL.STRING_FUNCTION
      ) {
        if (
          this.systemCache.filter(
            TABLES.PARTITIONS,
            (partition) => partition.partition_id === partitionId,
          ).length > 0
        ) {
          return true;
        }
      }
    }
    return this.getOverlayPartitionRecord(partitionId) !== null;
  },

  isPartitionVisibleInCachedActiveVersion(partitionId) {
    if (!this.hasPartitionRecord(partitionId)) return false;
    const row = readCachedPartitionRowDirect(this.systemCache, partitionId);
    const partVer = readCachedPositiveVersion(row?.partition_version);
    if (partVer === null) return true;
    const activeVer = readCachedTableActiveVersion(this.systemCache, row);
    return activeVer === null || partVer === activeVer;
  },
};

function installQueryExecutorPartitionRoutingSnapshotMethods(target) {
  for (const [name, value] of Object.entries(
    queryExecutorPartitionRoutingSnapshotMethods,
  )) {
    Object.defineProperty(target.prototype, name, {
      value,
      configurable: true,
      writable: true,
    });
  }
}

export {installQueryExecutorPartitionRoutingSnapshotMethods};
