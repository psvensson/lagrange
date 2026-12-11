# Transition Record: Request-Cell ingress colocation and hot-path efficiency

- **Quest:** `request-cell-ingress-colocation-and-hotpath` (`class: fix`, epic `scenario-b-nested-query-scaleout`)
- **Sealed at / source baseline:** `fc4642888459a988766f34e69a93b4c897648fc6` (branch `work/w4-request-cell-hotpath-20261211`)
- **Rule set:** `rule-set/1` revision 6 (`docs/steering/rule-set.json`)
- **Loaded instruction sources:** `AGENTS.md`, `docs/steering/rules.md`, `docs/steering/router.md`, `docs/steering/workflow-guidelines/solver-quests.md`, `solve/epics/scenario-b-nested-query-scaleout.md`, `solve/quests/request-cell-ingress-colocation-and-hotpath/quest.json`.

## 1. Claim, defects, and owner paths

This bounded Core repair eliminates four verified Request-Cell placement and hot-path bottlenecks without introducing any application-level placement API (R28/R29) and without weakening idempotency, staleness fencing, or bounded-memory guarantees (R10/R13/R14):

1. **Request-binding ingress-colocated placement policy (3 -> up to 7 replicas on 7-node clusters):**
   - `resolveRuntimeServiceDefinitionPolicy` (`src/rebalancer/runtime-service-policy.js`) previously returned the static `REBALANCER_DEFAULT_POLICY.RUNTIME_SERVICE.targetReplicaCount` (3) for every binding-derived service definition, capping stateless HTTP `request` bindings at 3 replicas (24 slots) even on 7-node clusters where every node runs `BootstrapAPI` HTTP ingress (`src/lagrange-runtime-startup.js:179, 446`).
   - Core now resolves `request`-binding targets to `clamp(readyNodeCount, defaultTarget=3, maxReplicaCount=7)` when topology node count is supplied by `UnifiedRebalancerPolicySchedulerMethods.getRuntimeServicePolicy()`, while keeping `call` and other binding source kinds at base 3 (plus data-local `call_activation_leases` pins) and keeping topology-agnostic callers and <= 3-node clusters at 3.
   - To prevent spurious eviction of healthy ready incumbents when a member node is transiently deferred (`getTransientlyDeferredProcessAliveMemberNodeIds()`), `resolveRuntimeServiceIngressNodeCount()` counts the distinct union of `getAvailableNodes()` and transiently deferred process-alive members; genuinely failed/departed nodes drop from the count cleanly.

2. **Ingress local-replica preference (85.7% -> 0% forwarding on 7 nodes) and `ingressNodeId` wiring:**
   - `BootstrapAPI` (`src/bootstrap/bootstrap-api.js`) previously constructed `createRequestCellRoutingSurface` without `localNodeIdProvider`, leaving `RequestCellHttpAdapter` unable to prefer a local replica and setting `ingressNodeId: request.server?.nodeId || null` (always `null` on Fastify).
   - `BootstrapAPI` now passes `localNodeIdProvider: () => this.seedNodeId` (set to local `nodeId` on both seed and joiner in `src/lagrange-runtime-startup.js:180, 447`) into `createRequestCellRoutingSurface` -> `RequestCellHttpAdapter`.
   - `RequestCellHttpAdapter._resolveLocalNodeId()` reads solely from `this._localNodeIdProvider?.()` (single canonical authority, returning `null` when unconfigured, with zero `request.server?.nodeId` fallback); it passes `preferredHostNodeId` to `RequestBindingRouteResolver.resolve(...)` and sets `ingressNodeId` on dispatch options.
   - `selectReplicaActual` (`src/service/binding-route-actuals.js`) mirrors `narrowPreferredHostActuals` (`src/service/call-binding-route-resolver.js`): after filtering `excludeReplicaIds`, if a ready non-excluded actual exists on `preferredHostNodeId`, selection narrows to that local set; if local is absent or excluded (e.g., `TARGET_STALE` / `OVERLOADED` / `ROUTE_UNAVAILABLE` failover), selection falls back cleanly to canonical deterministic hashing over the remaining ready actuals.

3. **Request-Cell hot-path overhead elimination and bounded memory (R13):**
   - **Attempt-1 deduplication (`src/service/request-cell-http-adapter.js`):** `_invokeKeyedWithWaiters` passes its already-prepared `initialPrepared` into `_executeSingleAttemptLoop`, which reuses it on `attempt === 1` when `excludeReplicaIds.size === 0` instead of running `_prepareAttemptContext` + `_routeResolver.resolve` twice. Retries (`attempt > 1` or non-empty `excludeReplicaIds`) always re-prepare cleanly.
   - **Cache-versioned binding route projection (`src/service/binding-route-projection-cache.js`, `src/service/binding-route-actuals.js`, `src/service/request-binding-route-resolver.js`):** Each `BindingRouteProjectionCache` instance holds three `WeakMap` tables (`_bindingsByCache`, `_definitionMatchByCache`, `_readyActualsByCache`) keyed by `cache` identity and fenced by authoritative table mutation versions (`vBindings` for tenant buckets, `(vBindings, vDefs)` for active definition matches, and `vServices` for ready runtime actuals). Unknown-tenant negative lookups short-circuit to `EMPTY_BINDING_BUCKET` without inserting into `byBucket` (`byBucket.size <= rawRowsByBucket.size`, R13), and empty ready-actual lookups skip `byServiceId` insertion. `projectBindingRows` returns an explicit boolean `corrupt: true/false` outcome field (R07) alongside `corruptCause`. Any mutation to `service_bindings`, `service_definitions`, or `services` synchronously advances its table mutation version inside `SystemTableCache`, immediately invalidating the projection on the very next `resolve()` / `assertSelectedRoute()`. Stub caches lacking `getTableMutationVersion` (or missing either version for `lookupDefinitionMatch`) never cache across calls.
   - **Fast execution-trace deflate (`src/node/runtime-service-request-cell-handler.js`):** `buildRuntimeExecutionTraceHeaderValue` uses `zlib.constants.Z_BEST_SPEED` (level 1) instead of level 9 for the `z1:` raw-deflate header, producing wire-compatible output decoded identically by `inflateRawSync`.
   - **Bounded keyed pin store (`src/service/request-cell-keyed-pin-store.js`, `src/service/request-cell-http-adapter.js`):** `_pinnedRevisionsByKeyScope` and `_primaryKeyScopeByTenantKey` are capped at `DEFAULT_MAX_KEYED_PIN_ENTRIES = 4096` (configurable via `maxKeyedPinEntries`) using oldest-entry FIFO eviction of inactive entries while strictly protecting every entry currently in `_inFlightKeyedWaiters` — including any `tenantKey` matching an active secondary-scope waiter's `(tenantId, rawKey)` — and reusing `existingPin.invocationId` whenever `_pinnedRevisionsByKeyScope` already holds a pin for that `keyScope`, preventing mid-flight or replay `invocationId` drift.

## 2. Contract-first checklist

### 2.1 Producer and consumer symbols
- **Placement policy owner:** `resolveRuntimeServiceDefinitionPolicy` in `src/rebalancer/runtime-service-policy.js`; topology-aware consumer `UnifiedRebalancerPolicySchedulerMethods.getRuntimeServicePolicy` / `resolveRuntimeServiceIngressNodeCount` in `src/rebalancer/unified-rebalancer-policy-scheduler-methods.js`. Unchanged callers (`runtime-service-rebalancer-setup.js`, `admin-runtime-service-views.js`, `service-discovery-catalog.js`, `remote-cache-service-rows.js`, `runtime-service-definition-resolution.js`) keep calling the single-argument form and receive `targetReplicaCount = 3` (`creationEligible = true`).
- **Ingress locality & identity:** `BootstrapAPI` (`src/bootstrap/bootstrap-api.js`) -> `createRequestCellRoutingSurface` (`src/service/request-cell-routing-surface.js`) -> `RequestCellHttpAdapter` (`src/service/request-cell-http-adapter.js`) -> `RequestBindingRouteResolver.resolve` (`src/service/request-binding-route-resolver.js`) -> `selectReplicaActual` / `narrowPreferredHostActuals` (`src/service/binding-route-actuals.js`).
- **Projection memoization:** `binding-route-projection-cache.js` consumed by `request-binding-route-resolver.js` and `binding-route-actuals.js`, reading authoritative `SystemTableCache.getTableMutationVersion` (`src/cache/system-table-cache-observation-methods.js`, exposed through `src/cache/read-only-system-table-cache.js`).
- **Trace header compression:** `buildRuntimeExecutionTraceHeaderValue` in `src/node/runtime-service-request-cell-handler.js`, decoded by `inflateRawSync` across tests and harness adapters.
- **Keyed pin eviction:** `resolveScopedInvocationIdBounded` / `validateOrRecordPinnedKeyBounded` / `trimKeyedPinMapsToCap` / `DEFAULT_MAX_KEYED_PIN_ENTRIES` in `src/service/request-cell-keyed-pin-store.js`, consumed by `RequestCellHttpAdapter`.

### 2.2 Owner-defined shape
- `resolveRuntimeServiceDefinitionPolicy(definition, options)` preserves its frozen `{state, targetReplicaCount, bindingSourceKind, creationEligible}` return shape.
- `RequestBindingRouteResolver.resolve` preserves its exact frozen route object shape; `preferredHostNodeId` is an optional routing input matching `CallBindingRouteResolver.resolve`.
- `x-lagrange-runtime-execution-trace` retains its exact `z1:<base64(raw-deflate(json))>` wire shape.
- No new public or admin APIs, configuration knobs, or application-facing placement fields (R28/R29).

### 2.3 Identity and generation
- Routing target identity remains `(tenantId, bindingId, bindingVersionId, generation, serviceId, replicaId, nodeId)`.
- Receiver-side `assertSelectedRoute` passes `expectedReplicaId` and `expectedNodeId`, which match `pinnedActual` directly regardless of `preferredHostNodeId`; any change to binding version, definition, or replica readiness fails `TARGET_STALE`.
- Projection cache entries are bound to `(cacheInstance, vBindings)`, `(cacheInstance, vBindings, vDefs)`, and `(cacheInstance, vServices)`, where versions come solely from `SystemTableCache.getTableMutationVersion(tableName)` (never wall-clock timestamps or TTL guesses).
- `Idempotency-Key` durable identity remains `(tenantId, durableKey)` -> deterministic `request-cell-operation-${sha256([tenantId, durableKey])}` in `wasm_operations`.

### 2.4 Ordering
- `SystemTableCache.applySystemTableChange`, `reconcileAgainstAuthoritativeTruth`, and `clear()` synchronously bump `mutationVersionByTableName` before returning. Therefore any cache mutation applied prior to a `resolve()` or `assertSelectedRoute()` call is guaranteed to observe a strictly greater version and recompute before making a routing or staleness decision.
- In `selectReplicaActual`, exclusion filtering (`filterExcludedReplicaActuals`) strictly precedes `narrowPreferredHostActuals`, which strictly precedes deterministic hash selection. Thus an excluded local replica never traps retries locally.

### 2.5 Absent versus unavailable
- Absent `definition`, inactive definition, or invalid binding lineage still yields explicit `UNAVAILABLE` / `INACTIVE` / `INVALID` states and throws `RuntimeServicePolicyUnavailableError` (`deferRetry: true`) in `getRuntimeServicePolicy()`.
- When `localNodeIdProvider` is absent or returns `null`/empty (even if `request.server.nodeId` is populated), `_resolveLocalNodeId()` returns `null` with zero fallback, and routing cleanly uses canonical hash selection over ready actuals; when zero non-excluded ready actuals exist, `ROUTE_UNAVAILABLE` (`RETRYABLE`) is thrown explicitly.
- When a `SERVICE_BINDINGS` row for a tenant is corrupt, the per-tenant bucket records explicit `corrupt: true` (R07) with `corruptCause` and throws the exact `CORRUPT_BINDING` `ROUTE_UNAVAILABLE` error without poisoning other tenants; unknown-tenant lookups return frozen `EMPTY_BINDING_BUCKET` (`corrupt: false`) without allocating a `byBucket` entry.
- When `cache.getTableMutationVersion` is absent (stub cache), memoization is bypassed completely (zero stale-cache guesses).

### 2.6 Durable commit
- No new durable state store or persistence boundary is introduced (R10).
- Durable idempotency authority stays solely in `wasm_operations` via `RequestCellInvocationOwner`:
  - Same-node concurrent duplicates coalesce in `_inFlightKeyedWaiters` and `_inFlightInvocations`.
  - Sequential retries on any ingress node replay identically from durable `wasm_operations`.
  - Cross-node concurrent duplicates on distinct ingress nodes serialize at the atomic `wasm_operations` primary-key `INSERT`, admitting at most one execution.
- Eviction of an inactive key from `RequestCellHttpAdapter._pinnedRevisionsByKeyScope` never drops durability: `RequestCellInvocationOwner` remains the durable authority for replay, conflict, and retention expiry.

### 2.7 Retained obligations
- `_inFlightKeyedWaiters` entries retain their `pinnedRecord` reference and `tenantKey`, and are strictly protected from eviction in both `_pinnedRevisionsByKeyScope` (by `keyScope`) and `_primaryKeyScopeByTenantKey` (by `primaryScope` or matching active `tenantKey`, including secondary scopes) for the entire lifetime of the in-flight entry; `_prepareAttemptContext` and `resolveScopedInvocationIdBounded` also preserve `existingPin.invocationId` whenever a pin is already retained for `keyScope`.
- `MovePlanner` deferred-member retention (`resolveDeferredMemberRetentionForPlacement`) remains balanced because `resolveRuntimeServiceIngressNodeCount()` retains transiently deferred process-alive members in the `request`-binding ingress count.

### 2.8 Canonical wake and cleanup
- Projection cache entries live in instance-held `WeakMap` tables (`_bindingsByCache`, `_definitionMatchByCache`, `_readyActualsByCache`) keyed by `cache`, releasing automatically when a cache instance is garbage-collected (zero manual teardown, zero module-scope state, and zero negative-lookup map growth).
- Keyed pin maps evict oldest inactive entries synchronously on insert (and trim excess inactive entries on keyed-entry settlement in `.finally()`), maintaining bounded steady-state occupancy `<= maxKeyedPinEntries`.
- All existing shutdown/abort/cancellation paths (`CellIngressAdapterBase.shutdown`, `_abortKeyedEntry`, `cancelInvocation`) remain unchanged.
