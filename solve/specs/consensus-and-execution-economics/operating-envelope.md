---
audience: development
documentClass: planning
---

# Operating envelope and roadmap decision proposal

Status: proposal for operator decision, not an adopted release sequence. The approved [roadmap](../../../roadmap.md), [AGPL feature map](../../../docs/development/agpl-feature-map.md), [visibility roadmap](../../../docs/development/product-roadmap.md), [edition matrix](../../../edition-matrix.md) and [roadmap policy](../../../docs/development/roadmap-policy.md) retain authority. Stable row identities and historical evidence are not rewritten.

## Product rationale

Lagrange should be competitive where large volumes of data require dynamic, complex execution near the data. Reliable distributed state, secure operation, deployable services, bounded resource usage and customer recovery are enabling fundamentals. OCI, NATS-only and Veilid-only may be valuable for particular adoption/network requirements, but do not inherently establish correctness, useful throughput, latency, recovery or a viable customer product.

The existing 0.5 milestone already assigns a secure recoverable pilot envelope, including authenticated/encrypted node transport; the original external review overstated that deferral. Full user backup/restore/PITR is currently allocated to 1.0, and 0.6 OCI, 0.7 NATS, 0.8 Veilid and 0.9 installable products are chronological predecessors. This is the sequence under review, not an instruction to bypass it.

### Proposed sequencing for explicit approval

- Complete the bounded v0.4.4 correctness and exact-candidate release qualification; no optional architectural expansion.
- Investigate distributed substrate efficiency, ordered metadata, Multi-Raft CPU and persistence, transaction custody and read authority in the existing performance/formation/transaction owners. Assign any selected implementation to an approved version before sealing.
- Secure, recoverable pilot: keep existing 0.5 obligations and consider bringing a usable backup/restore journey and quorum-backed reads forward, alongside practical HTTP authoring, immutable version activation and operational diagnostics. Security and recovery work need not wait for all performance studies.
- Establish a named supported production operating envelope with measured correctness, durability, capacity, upgrades, security, and recovery. Decide whether advanced PITR/global uniqueness/other stronger guarantees are essential for the first named profile or a separate later extension; do not silently narrow existing promises.
- Treat OCI, alternate transport implementations, additional deployment products and cross-region features as customer-justified extensions rather than automatic prerequisites for every supported profile.

No version allocations are changed here. A formal decision must reconcile all three roadmap views and edition ownership together, following existing authority, retaining row identities and already sealed predicates. Existing security/correctness obligations cannot be deferred to escape an earlier claim.

## Concrete design questions

**Transport and security.** Reuse [node transport security](../pilot-readiness-and-public-proof/node-transport-security.md) and the existing authenticated-encryption Quest; do not invent another security owner. Make peer authentication and encryption, identity lifecycle, key rotation, join/reconnect, bulk transfer/control isolation, bounded framing and admin authentication explicit. Current PostgreSQL password authentication is cleartext at protocol level and must be protected by verified TLS; SCRAM is a distinct interoperability/security option. Keep the current private-network/loopback limitations until qualification. Transport independence means a coherent contract, not mandatory rewrites of the transport twice. Compare existing WebSocket improvements with alternative transports under the same correctness and performance envelope.

**Recovery.** Snapshot/checkpoint repair of a replica is not a user backup. Evaluate a bounded supported backup and restore to a fresh deployment with transaction/schema/topology visibility, integrity checking, failure recovery, named RPO/RTO observations and exact-source proof. PITR and historical MVCC are separate decisions. Retain the existing pilot cutover/rollback and supported-upgrade owners; distinguish automated replica replacement/reseed from user data recovery.

**Binding lifecycle.** Preserve immutable Artifact/Binding versions; introduce a stable service identity and authoritative version activation/traffic policy only through existing deployment owners. In-flight invocations remain pinned to their starting version; rollback, draining and retirement are fenced. A service-scoped authorized path prefix with Hono routing inside the service is an alternative to reproducing dynamic routing centrally; compare route conflict/tenant authorization and version changes. Unimplemented Binding source kinds may be declarations, but must not be reported invocable. The [current deployment architecture](../../../architecture/minimal-deployment-surface.md) remains create-only and exact-path; do not describe the proposed lifecycle as available.

**SQL and cleanup.** Retain typed key and composite routing already present; prove remaining public parity and conflicting predicates. Pre-partitioning is a candidate for known ingestion profiles; hash-prefix layouts trade write balance against range locality and cross-shard compute. Do not make them defaults without workload evidence. Prefer projection/aggregation/top-k pushdown and bounded streaming before replacing the bounded SQLite coordinator merge pool. Census unused or overlapping SqlRequest, legacy replicated service and KeyRangeManager paths before removing them; verify no independent responsibility or durable recovery obligation. Preserve application independence.

First discriminator: list the first real customer/pilot profile, required guarantees and observable deployment/recovery journeys; compare the effort and measured value of the current roadmap dependencies versus the proposed narrower production envelope. Record explicitly what stays mandatory, becomes optional, or remains deferred, with owner decision. No product scope, release-tag or cloud-spend authority is conveyed by this record.
