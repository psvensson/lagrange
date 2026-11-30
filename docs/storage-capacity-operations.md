---
audience: human
---

# Storage Capacity Operations Guide

Operator reference for node storage budgets, capacity diagnostics,
and admission mode management.

The budgets configured here feed storage-capacity-aware placement in the
rebalancer (see [../architecture/rebalance.md](../architecture/rebalance.md));
the diagnostics are served through the admin ingress described in
[admin-api-reference.md](admin-api-reference.md).

## Configuring Node Storage Budgets

Each node declares a storage budget at startup. The budget determines
how much data (partition replicas, message groups, service replicas)
the node is willing to host.

### Startup Configuration

Set one of the following in node configuration:

- `node.storageBudgetBytes` - absolute byte budget (e.g., `107374182400`
  for 100 GiB)
- `node.storageBudgetRatio` - fraction of physical disk capacity
  (e.g., `0.8` for 80%)

If both are provided, `storageBudgetBytes` takes precedence.

Configuration validation rejects malformed, non-positive, or out-of-range
values. Budget resolution additionally checks the one-MiB minimum and physical
disk size. A resolution failure is logged and produces a `JOINING` node row
with a null budget; it does not itself throw a startup exception. Nodes without
a resolved budget are not eligible for replica placement.

When neither setting is supplied and disk capacity is known, the startup
resolver uses the full reported disk capacity with source `backfill`.

### Budget Persistence

On startup, `NodeStorageBudgetService` resolves the budget and writes
it to the `nodes` system table:

- `storage_budget_bytes` - resolved value in bytes
- `storage_budget_source` - `absolute`, `ratio`, or `backfill`
- `storage_budget_updated_at` - resolution timestamp

## Capacity Diagnostics

### Viewing Capacity Snapshots

Capacity snapshots are derived per-node projections showing current
storage utilization. Query via admin SQL:

```sql
SELECT node_id, storage_budget_bytes, storage_budget_source
FROM nodes
WHERE storage_budget_bytes IS NOT NULL;
```

### Viewing Active Reservations

In-flight storage reservations are tracked in the
`storage_reservations` system table:

```sql
SELECT reservation_id, operation_id, target_node_id,
       estimated_bytes, status, created_at, expires_at
FROM storage_reservations
WHERE status = 'active';
```

### Metrics

The internal `StorageCapacityMetrics` helper builds per-node snapshots with
these keys:

- `storage.budget_bytes` - configured budget
- `storage.used_bytes` - estimated bytes consumed by hosted replicas
- `storage.reserved_bytes` - bytes reserved by in-flight operations
- `storage.available_bytes` - remaining allocatable bytes
- `storage.utilization_percent` - accounted utilization
- `storage.pressure_state` - current pressure classification

Its separate `getAdmissionMetrics()` result uses
`storage.admission.allow_count` and `storage.admission.deny_count`. Those counts
belong to the collector instance, not to individual nodes. These helper keys
do not imply a published Prometheus endpoint or automatic runtime collection.
The source owner is `src/rebalancer/storage-capacity-metrics.js`.

### Structured Logs

The storage owners emit messages such as:

- `Storage admission allowed` / `Storage admission denied`
- `Storage reservation created` / `Storage reservation released`
- `Storage pressure state transition`

Inspect the structured decision reason as well as the message. Reasons include
`capacity_available`, `budget_exceeded`, `hard_pressure_exceeded`,
`insufficient_headroom`, and `no_budget_registered`; their canonical vocabulary
is in `src/rebalancer/storage-capacity-constants.js`.

## Admission Mode Management

Storage admission supports two operational modes controlled by
`rebalancer.storageAdmissionMode`:

### Observe Mode

In observe mode, admission checks run and log decisions but do not
block operations. This is an explicit diagnostic mode; it is not the default.
Use it when:

- Validating budget values against real workloads
- Auditing admission decisions before enforcement

Admission logs in observe mode include the decision that would have
been enforced, allowing operators to verify correctness.

### Enforce Mode

In enforce mode, admission denials block storage-increasing
operations. This is the default. Before retaining or restoring enforce mode,
confirm:

1. All nodes have valid `storage_budget_bytes` values
2. Observe-mode logs show expected admission behavior
3. Reservation reconciliation has run at least once

Set `rebalancer.storageAdmissionMode` to `observe` or `enforce` in the cluster
configuration. Treat observe mode as a temporary operator choice because it
does not enforce storage safety decisions.

## Troubleshooting Low-Space Conditions

### Symptoms

- Replica ADD operations rejected with `insufficient_capacity`
- Split operations deferred with capacity reason codes
- Node pressure state at `hard` or `exhausted`

### Diagnosis

1. Check per-node utilization via capacity snapshot queries
2. Review `storage_reservations` for stale or orphaned entries
3. Check admission deny logs for reason codes and projected usage

### Resolution

- **Increase budget**: Update `node.storageBudgetBytes` and restart
  the affected node
- **Add nodes**: Scale the cluster to distribute storage load
- **Inspect stale reservations**: Reconciliation runs periodically. An elapsed
  `expires_at` does not release a reservation whose operation is live or whose
  absence is unconfirmed. The owner retains it until authoritative operation
  evidence permits release or expiry; do not delete it merely because its TTL
  elapsed.
- **Review pressure thresholds**: Adjust
  `rebalancer.storageSoftPressurePercent` and
  `rebalancer.storageHardPressurePercent` if defaults are too
  aggressive for the workload

### Pressure State Reference

| State | Utilization | Effect |
|-------|-------------|--------|
| normal | < 70% | Pressure policy allows moves; admission and placement constraints still apply |
| soft | 70–85% | Non-critical moves deprioritized |
| hard | 85–100% | Only critical operations with headroom |
| exhausted | >= 100% | Only critical operations with headroom |

The pressure policy permits critical moves at `hard`/`exhausted`; the separate
storage admission owner still checks projected usage and emergency headroom.

## Configuration Reference

All storage capacity configuration keys and their defaults:

### Node Startup Keys

| Key | Type | Description |
|-----|------|-------------|
| `node.storageBudgetBytes` | number | Absolute bytes, floored by the resolver; minimum resolved budget is 1 MiB |
| `node.storageBudgetRatio` | number | Fraction of physical disk from 0.01 through 1 |

If both are set, `storageBudgetBytes` takes precedence.

### Rebalancer/Storage Keys

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `rebalancer.storageSoftPressurePercent` | integer | 70 | Soft pressure threshold |
| `rebalancer.storageHardPressurePercent` | integer | 85 | Hard pressure threshold |
| `rebalancer.storageReservationTtlMs` | integer | 300000 | Reservation expiry TTL (ms) |
| `rebalancer.storageEmergencyHeadroomPercent` | integer | 5 | Critical-only headroom |
| `rebalancer.minimumReplicaBytes` | integer | 1 MiB | Floor for size estimation |
| `rebalancer.splitAmplificationFactor` | integer | 2 | Split write-amplification multiplier |
| `rebalancer.partitionReplicaOverheadBytes` | integer | 10 MiB | Per-partition overhead |
| `rebalancer.messageGroupReplicaOverheadBytes` | integer | 1 MiB | Per-message-group overhead |
| `rebalancer.serviceReplicaOverheadBytes` | integer | 5 MiB | Per-service overhead |
| `rebalancer.storageAdmissionMode` | string | `enforce` | `observe` or `enforce` |
