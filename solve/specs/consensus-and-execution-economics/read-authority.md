---
audience: development
documentClass: planning
---

# Read authority, replica-local computation and freshness

Status: proposed investigation; current contracts remain in [readiness and owner contracts](../../../architecture/readiness-and-owner-contracts.md), [execution semantics](../../../docs/execution-semantics.md), [runtime contracts](../../../architecture/runtime-contracts.md) and the existing [pilot specification](../pilot-readiness-and-public-proof/requirements.md).

## Current gap and intended value

The current raft-rs integration does not expose ReadIndex (see [ingress constants](../../../src/raft/raft-rs-ingress-constants.js)). Current leader-local committed reads with role/ready-lease evidence do not establish linearizability. A watch/cache projection is likewise not current read authority. The upstream raft-rs RawNode read_index / ReadState mechanism and follower forwarding are useful feasibility references; verify the exact binding version, feature/configuration, message admission and Ready semantics before implementation. This is not a claim that the current binding supports them.

Scenario B already has pooled WASI Cell slots, warm execution, SQLite read views, ingress colocation, single-shard reduce fusion and native descendant parallelism. The remaining opportunity is to exploit more eligible replica-local resources without increasing data movement or silently weakening read semantics.

## Separate read contracts

| Contract | Meaning / prerequisite |
| --- | --- |
| Local committed | Observe locally applied committed state; may be stale, explicitly declared |
| Certified bounded freshness | Proven lower bound on data freshness under a declared clock/authority model |
| Linearizable per partition | Quorum-backed read barrier and a compatible applied state/view |
| Cross-partition consistent snapshot | Separate common visibility/cut, transaction, schema and topology protocol; not implied by per-shard ReadIndex |

Read-only in this proposal means transitively no durable mutation or externally visible effect through nested calls/foreign operations, not just a read-only entry function. Existing invocation identity, budget, cancellation, placement and effect contracts remain. No automatic weaker consistency fallback.

## Candidate sequence

1. Expose a bounded canonical quorum-backed read barrier through the existing Raft owner. Match request context and response to current group/replica incarnation, configuration and term; respect current-term commit requirements, cancellation and unavailable quorum. Complete only after the actual applied position covers the certified index. Stale/lost authority must not authorize later work.
2. Evaluate follower-local ReadIndex. A follower can request a quorum-confirmed read index via the leader, then wait for its own applied position before reading. This can offload SQLite and WASM without replicating the query itself. It still has network/quorum cost and may wait for replication. Test supported follower/learner roles explicitly, no assumed eligibility.
3. Bind the actual SQLite view consumed by a read or Cell invocation to the certified barrier, replica generation and topology/descriptor epoch. A pooled pre-barrier view is not sufficient. Preserve exact attempt custody and release; a multi-stage call must state its actual visibility guarantee rather than conflate individually safe reads with a global snapshot.
4. Evaluate follower-local read-only Call Cells under the declared consistency/effect contract. RF3 offers at most roughly threefold replica-local execution capacity in an ideal balanced case, not a predicted speedup. Compare leaders and followers at equal semantics and resource accounting.
5. Evaluate certified bounded-staleness/freshness watermarks to avoid a per-invocation leader round trip. A valid bound must survive leadership changes, partitions, clock uncertainty, stalled apply and transaction effects; fail closed when evidence expires. An applied index alone gives no wall-clock freshness guarantee.
6. Only if a demonstrated historical-read requirement demands it, investigate true closed timestamps/MVCC. CockroachDB-style closed timestamps require a guarantee that future writes cannot invalidate the promised boundary plus compatible historical versions, transaction-intent handling and retention. Current SQLite state machines do not automatically provide historical MVCC reads. Do not introduce a watermark with a stronger advertised guarantee than the storage can deliver.

## Cheapest discriminators and falsifiers

Use a three-replica deterministic and physical local witness. Delay a leader's knowledge of deposing election; compare local committed observation to quorum-backed read refusal/result. Delay follower application, re-use an older pooled SQLite view, change term/configuration/route mid-request and drop/duplicate read responses. Check applied index and actual row value, not just an RPC status. Exercise cancellation, unavailable quorum, restart and late response to a reused identity. A positive control proves progress with a fresh view and valid barrier.

For Cells, include a nested call that tries to write, a foreign effect attempt, stale descriptor/replica replacement, bounded waits and mixed read contracts. Measure read-barrier time, queueing, CPU, bytes and throughput under leader-only versus eligible-follower routing, retaining exact oracle semantics and the existing Call Cell workload. Distinguish stale-friendly analytics from financial/decision workloads requiring stronger freshness. Explicitly refuse unsupported combinations.

ReadIndex is a promising prerequisite for follower-side computation and authority simplification, not a proof of global SQL isolation or quiescence. Coordinate with [Multi-Raft economics](multi-raft-economics.md), [Scenario B](../../epics/scenario-b-nested-query-scaleout.md) and the existing pilot/read owners. No independent scheduler or execution engine.
