---
audience: human
---

# Latency Topology Operations

Operator runbook for latency-aware topology: nodes are measured and assigned
into latency groups, and CDC fanout can use that grouping for propagation.
This document covers operating, configuring, and diagnosing that machinery;
the ownership architecture behind it is described in
[../architecture/runtime-lifecycle.md](../architecture/runtime-lifecycle.md)
(Latency Topology Ownership).

## Scope

This runbook covers runtime operation of latency-aware topology:

1. latency-group assignment metadata
2. in-memory latency tree recomputation
3. CDC grouped propagation mode and safe fallback mode

## Ownership Model

The feature is wired through `LatencyTopologySetup` and has single owners:

1. `LatencyMeasurementService` - RTT sampling and inter-group latency writes
2. `LatencyGroupManager` - assignment/reassignment lifecycle writes
3. `GroupSelectionService` - representative/coordinator deterministic selection
4. `LatencyTreeService` - derived in-memory routing order from topology tables
5. `CDCGroupPropagationService` - grouped fanout orchestration

Final CDC apply remains with the message-group owner. The durable propagation
wave submits the ordered event vector through `MessageGroupService.applyCDCBatch`;
single-event forwarding also has an `applyCDCEvent` entry.

## Metadata Tables

Latency topology state is authoritative in system tables:

1. `nodes.latency_group_id`
2. `nodes.last_latency_check_at`
3. `nodes.latency_assignment_state`
4. `latency_groups`
5. `inter_group_latencies`

No secondary topology cache is introduced.

## Configuration

Configured under `latency.*`:

1. `latency.groupThresholdMs` (default `100`)
2. `latency.recalcIntervalMs` (default `60000`)
3. `latency.recalcJitterRatio` (default `0.1`)
4. `latency.pingTimeoutMs` (default `1000`)
5. `latency.pingRetryCount` (default `2`)
6. `latency.smoothingAlpha` (default `0.3`)
7. `latency.propagationMode` (default `safe`, allowed: `safe`, `grouped`)

Invalid values fail validation at startup/config apply time.

## Changing Propagation Mode

1. Verify `latency_groups` and `inter_group_latencies` appear in bootstrap
   snapshots/cache dumps.
2. Keep `latency.propagationMode = safe` while validating assignment and
   measurement behavior.
3. Enable `latency.propagationMode = grouped` after topology metadata is
   stable and coordinators are routable.

Setting `latency.propagationMode = safe` changes the mode observed when the
propagation owner next builds a plan; it does not revoke an already captured
wave or declare its outstanding targets complete.

## Diagnostics

The current local admin service dispatcher exposes `executeQuery` and
`getCacheDump`. The cache dump includes the topology tables. Run the following
ordinary SQL through the admin query surface to inspect their rows:

```sql
SELECT * FROM latency_groups ORDER BY group_id;
SELECT * FROM inter_group_latencies ORDER BY source_group_id, target_group_id;
SELECT node_id, latency_group_id, latency_assignment_state, last_latency_check_at
FROM nodes
ORDER BY node_id;
```

`listLatencyGroups` and `listInterGroupLatencies` exist as internal SQL builders
in `src/admin/admin-meta-command-handlers.js`; they are not registered operations
in the current `ADMIN_SERVICE_ENVELOPE_HANDLER` dispatcher in
`src/admin/admin-websocket-api-base.js`.

Bootstrap diagnostics:

1. `/bootstrap` response includes `latencyTopologyHints.groupCount`
2. `/bootstrap` response includes `latencyTopologyHints.interGroupEdgeCount`
3. `/bootstrap` response includes `latencyTopologyHints.propagationMode`

## Grouped Mode Fallback Behavior

When grouped propagation cannot safely route, the service uses safe mode for
that event and logs/records a fallback reason. Typical reasons:

1. local node has no `latency_group_id`
2. active groups/coordinator metadata missing
3. coordinator address unavailable in `services`
4. message router unavailable

Both modes use the canonical durable CDC apply path. A fallback label does not
prove completion: a missing router/address, failed delivery, or missing required
receipt leaves the target uncovered and returns a typed unknown or backpressure
outcome. The source owner retains that delivery obligation. See
`src/topology/cdc-group-propagation-durable-delivery.js` and
`src/topology/cdc-group-propagation-durable-plan.js`.
