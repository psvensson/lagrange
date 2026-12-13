---
audience: development
documentClass: planning
---

# Transaction decision custody and commit latency

Status: research under existing [Scenario A](../../epics/scenario-a-sustained-throughput-and-latency.md#current-work) and transaction/topology owners; not authorization for a second coordinator or protocol.

## Reconciled baseline

The original assessment used historical [TX1 service-time decomposition](../../../docs/benchmarks/tx1-service-time-decomposition.md), including four sequential read-only transaction writes and a 62-Raft-write / approximately 133-fsync example. Those are historical observations, not the current cost. At the December 12 persistence baseline 9f144306e, the canonical coordinator implements volatile registration until the first authoritative enlistment and the read-only settlement path elides coordinator writes when no durable obligation exists. Locking reads, writes, index operations and other authoritative enlistments are not ordinary volatile reads. The [read-only obligation lifecycle](../../../docs/evidence/scenario-a-read-only-obligation-lifecycle-2026-12/transition-record.md) and [observational bookkeeping detachment](../../../docs/evidence/scenario-a-observational-bookkeeping-detachment-2026-12/transition-record.md) record earlier work. Transactional sql_write_operations persistence is removed; non-transactional failure bookkeeping is a different responsibility. Redundant participant progress writes have also been reduced. Re-measure the actual current path before making another deletion.

The delayed-COMMIT split witness is a critical constraint: a public successful commit previously left only four of five rows after promotion. The [pre-snapshot transaction exclusion transition](../../quests/pre-snapshot-transaction-exclusion-045/evidence/transition.md) records the source-certified PIN barrier, synchronous PREPARE/reservation exclusion, applied snapshot watermark, fenced release and split/merge witnesses. Preserve these semantics and their proof; do not infer general topology-safe decision relocation or complete release qualification from a bounded repair.

## Three separable opportunities

1. **Latency:** a strictly eligible single-partition transaction should not need a separate coordinator consensus decision when one participant can own the complete durable outcome. Compare consensus rounds, disk syncs and public latency against the existing path.
2. **Per-transaction cost:** remove remaining duplicated durable progress only after proving which authority, obligation, deduplication and recovery consumer each write serves. Batch real durable work; don't replace needed evidence with volatile hints.
3. **Throughput:** horizontally distribute coordinator decision custody instead of serializing all transactions through a small number of fixed system partitions. Sharding can reduce contention and queueing but does not inherently remove a consensus hop for an uncontended multi-partition transaction.

## Stable, key-addressed identity

The decision record has a stable logical key and transaction identity, independent of partition ID, owner incarnation or routing epoch. Route recovery through the current authoritative key range. Carry the original frozen participant manifest, prepare evidence, commit/abort decision and decision identity across split, merge, migration, replacement and recovery. A newly elected or relocated coordinator may recover existing obligations but cannot overwrite an immutable committed decision or use its newer epoch to erase an earlier obligation.

Compare:

- A: existing transaction state partitions and canonical general protocol.
- B: dedicated, sharded transaction metadata, key-addressed from the outset; preferred first feasibility study because it changes less of the protocol.
- C: transaction record colocated with a stable designated participant key, if relocation and recovery are proved.
- D: participant-driven/primary-lock protocol (Percolator-like), a larger alternative, not a starting commitment.

Do not assume moving a decision row automatically moves ownership, preserves participant reservations or locates all participants. Bind logical identity, writer epoch, current route and durable settlement obligations separately. Any prior-format or mixed-artifact admission follows the existing compatibility and release owners. Avoid metadata routing depending circularly on an unavailable coordinator or a transition waiting on the same transaction. Reclamation requires positive settlement and retention evidence; timeout is not permission to forget a decision.

## Narrow single-partition path

Use the canonical transaction owner. Eligibility requires the exact complete participant set and all durable pre-PREPARE obligations, including locking reads, global-index work, dynamic enlistment and uncertain proposals, to fit the same authoritative partition. An autocommit single statement and an interactive transaction are different cases. If eligibility has not been established, use the canonical general protocol before any conflicting effect; never switch after a potentially committed fast-path effect or create a silent fallback. Preserve staged read-your-own-writes, conflict validation, explicit outcomes, deduplication, failure/cancellation, fencing, durable decision replay, CDC and release semantics. Do not promise one round trip if a pre-existing obligation or lock requires earlier durable work.

## Discriminating tests

Use current public SQL paths and the existing Scenario A telemetry. Census actual Raft proposals, durable Ready transactions, sync time, per-stage latency, decision table write rate and queueing. Separate ordinary read-only, empty transaction, locking read, single-shard write, multi-shard write and index-maintaining write. Increase independent key ranges and ingress distribution at fixed offered load, then vary load; distinguish achieved throughput from client rate and latency from queue delay. Compare a bounded routing/decision prototype with the existing protocol, retaining stable logical keys and exact outcome/readback.

Correctness controls: delayed COMMIT and ROLLBACK; lost reply before and after commit; coordinator and participant restart/leadership change; source and target split/migration while PREPARED or decided; merge with multiple sources; stale route/epoch; duplicate decision; unavailable authoritative census; rollback/lock-release progress and eventual topology convergence. Assert actual row conservation and exactly one durable decision through public clients and physical state. No extra full corpus per variant.

The output is a measured choice among A-D and a justified list of removable writes/hops. A result showing a different bottleneck is acceptable. No new GCP expenditure and no change to sealed acceptance.

## Approved Architectural Direction (2026-12-13, Design-Only -- Physical Migration Not Approved)

Following the adversarial metadata audit (`metadata-consensus.md`, which refuted both zero-occurrence-consumer and zero-cross-domain-invariant assumptions and rejected concentrating transaction decisions into a single fixed `meta-tx` group) and the live 7-on-3 `rolling-restart` investigation (`7aef0183a` / `3cf5a1731`), the approved **architectural direction** is:

- **Small authoritative metadata plane (`meta-core`)**: membership, placement, topology, schema lifecycle, mutable catalog, and activation/protocol-epoch authority.
- **Independently scalable key-addressed transaction custody (`sql_transactions-s*`)**: sharded consensus ownership of transaction decisions and participant obligations, decoupling transaction write scaling from metadata authority cost.
- **Application partitions**: independent data and compute placement.
- **Separate bulk and observation data**: immutable artifact payloads (`artifact_payload_chunks`) and high-volume diagnostic/log records.

This section establishes the **logical ownership and safety contracts** that must hold before any physical layout selection, shard-routing algorithm, or migration implementation is authorized.

### Logical Ownership & Safety Contract

1. **Decision and participant-set co-location**:
   - Each transaction's decision record (`sql_transactions`) and its participant enlistment/settlement obligation rows (`sql_transaction_participants`) MUST be co-located within the same logical key-addressed custody shard (`shardKey = txCustodyKey(transactionId)`).
   - Co-location guarantees atomic single-shard decision + participant-manifest commitment and eliminates cross-shard distributed writes during enlistment, commit/abort decision, and settlement progress updates.

2. **Durable transaction identity independent of physical routing**:
   - A transaction's canonical identity `(transactionId, custodyKey, protocolEpoch)` is immutable and independent of physical partition ID, Raft group ID, replica identity, node ID, or leader incarnation.
   - Routing resolves `custodyKey -> current shard owner` through `meta-core` authoritative range metadata, never by encoding physical partition IDs into the transaction ID or participant recovery pointers.
   - Participants persist `(transactionId, custodyKey, protocolEpoch)` alongside staged `PREPARE` state so any participant can rediscover the authoritative decision shard after coordinator crash, leadership change, or shard split/merge.

3. **Recovery during shard movement and leadership change**:
   - **Leadership change**: A newly elected shard leader recovers every non-terminal decision and unsettled participant obligation solely from the shard's committed Raft log / durable SQLite state; it may advance settlement or abort undecided work, but MUST NEVER overwrite an immutable `COMMITTED`/`ABORTED` decision.
   - **Shard split / merge / replica replacement**: Any split, merge, or replacement carrying transaction custody rows MUST enforce the same pre-snapshot transaction exclusion and applied-watermark fencing established in `pre-snapshot-transaction-exclusion-045`. Moving a key range transfers both decision and participant rows atomically inside the cutover snapshot; stale-epoch coordinators referencing a moved range are fenced and refused with typed routing-stale errors (never falling back to an old shard or cached answer).

4. **Retention of unresolved obligations and decision records**:
   - Decision records and participant obligations remain durably retained until positive, verified settlement evidence is recorded for every enlisted participant (or explicit terminal retention policy is satisfied).
   - Wall-clock timeouts NEVER grant permission to discard an unresolved decision or forget a prepared participant's obligation; garbage collection requires positive settlement closure and cannot outrun slow or partitioned participants.

5. **Bounded recovery discovery without global scans**:
   - Each transaction-custody shard maintains a local indexed view of unresolved transactions (`state IN ('PREPARING', 'COMMITTED_UNSETTLED', 'ABORTED_UNSETTLED')`, ordered by `updated_at` / `tx_seq`) so shard-local recovery scans ONLY its own unresolved working set in `O(unresolved_in_shard)`, never scanning closed history or all shards globally.
   - Participant-side orphan recovery queries ONLY the specific custody shard owning `custodyKey` via bounded, retryable authoritative lookup -- never broadcasting across all transaction shards.

6. **Narrow single-partition fast path (where semantics strictly permit)**:
   - Eligibility requires proof BEFORE any durable side effect that the complete participant set, all locking reads, global-index work, and pre-PREPARE obligations belong to one authoritative data partition (distinguishing autocommit single-statement writes from interactive multi-statement transactions).
   - Eligible transactions commit directly in the participant's Raft group with zero custody-shard hop; any transaction whose eligibility is unestablished or invalidated before commit enters the canonical general sharded-custody path BEFORE any conflicting effect (never switching mid-commit and never introducing a silent fallback).

7. **Decoupled logical protocol barrier for partition release (`TransactionCustodyBarrier`)**:
   - Live 7-on-3 `rolling-restart` (`7aef0183a` / `3cf5a1731`) exposed that today's `releaseControlOwnerFirst` couples the release of every dependent partition (`nodes-p1`, `services-p1`, data partitions) to synchronous availability of one physical partition (`sql_transactions-p1`).
   - Under sharded transaction custody, partition release MUST NOT synchronously RPC a single physical transaction shard or fan out across `K` transaction shards:
     - Define a canonical consensus-committed **`TransactionCustodyBarrier`** record in `meta-core`: `{ protocolVersion, targetBuildDigest, custodyEpoch, schemaDigest, enforcerDigest, state: RETIRED_AND_ENFORCED | MIGRATING, requiredShardSetDigest }`.
     - During an upgrade/migration epoch, each pre-existing custody shard `S_i` independently completes local origin installation, legacy-row drain, and `ENFORCED` schema activation under `(targetBuildDigest, custodyEpoch)` and reports its fenced shard completion to `meta-core`. Only when every required shard completes does `meta-core` commit `state = RETIRED_AND_ENFORCED`.
     - **Monotonicity invariant**: Under a fixed `targetBuildDigest`, any newly split custody shard or replacement replica bootstraps directly from a post-origin `ENFORCED` snapshot/schema; normal replica replacement, rolling restart, or shard split under the same build CANNOT resurrect pre-origin legacy transactions or regress `RETIRED_AND_ENFORCED`.
     - **Dependent data partition release**: Pre-PAUSE and pre-RESUME, a releasing data partition verifies a **quorum-fresh `meta-core` authority read** proving `TransactionCustodyBarrier.state === RETIRED_AND_ENFORCED` for `(custodyEpoch, targetBuildDigest, schemaDigest, enforcerDigest)` with no revocation/upgrade between PAUSE and RESUME, and binds `(custodyEpoch, targetBuildDigest)` into its admission proof so any stale-epoch `PREPARE`/`COMMIT` is rejected at participant admission.
     - **Zero circularity for `meta-core`**: System metadata partitions (`nodes`, `services`, `partitions`, `replica_operations`, `control_plane_publications`) release solely on their own committed Raft quorum, durable origin, build provenance, and local drain census -- never blocking on any physical `sql_transactions-s*` shard.

### Open Prerequisites Before Selecting Physical Layout or Approving Migration

- Confirm live 7-on-3 `rolling-restart` passes cleanly with the transitional quorum OPEN control repair (`work/track1-participant-release-20261213`).
- Complete bounded logical-custody prototype and workload census (comparing single-partition vs multi-partition transaction rates, shard count elasticity, and split/merge recovery under delayed `COMMIT`/`ROLLBACK`) without starting physical metadata migration.
