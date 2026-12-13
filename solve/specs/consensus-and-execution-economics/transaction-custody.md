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
   - Under sharded transaction custody, partition release MUST NOT synchronously RPC a single physical transaction shard or fan out across `K` transaction shards. Instead, authority is separated into **three orthogonal clocks**, **four durable `meta-core` tables**, **asymmetric 2PC admission fencing**, **fenced shard seal / split exclusion**, and **single-flight coalesced quorum `ReadIndex` reads**:
   - **7.1 Three-clock separation**:
     - `barrierEpoch` (owned by `meta-core`): rare monotonic epoch bumped ONLY for protocol, schema-enforcer, or build cutovers. Fences new `BEGIN` and unsealed `PREPARE` admission ONLY. NEVER bumped on custody shard split, merge, move, replica replacement, or rolling restart.
     - `custodyRoutingEpoch` (owned by `meta-core`): monotonic routing-table epoch bumped on custody shard split, merge, or range move in `custody_shard_ranges`. NEVER pauses data partitions and NEVER writes `custody_barrier_active` or `custody_barrier_pending`.
     - `shardMembershipGeneration` (`(configKey, genIdx, term)`, local to each `sql_transactions-s*` shard Raft group): fences shard-local leadership, replica replacement, and retired-member rejoin (`membership_recovery_retired_member_fenced`). NEVER writes `meta-core` barrier tables once `RETIRED_AND_ENFORCED`.
   - **7.2 Four durable `meta-core` tables (replacing a single-slot barrier)**:
     - `custody_barrier_active`: monotonic promoted barrier (`{ barrierEpoch, protocolVersion, targetBuildDigest, schemaDigest, enforcerDigest, state: RETIRED_AND_ENFORCED, promotedAtIndex }`). NEVER regresses to `MIGRATING` while a successor epoch is being staged.
     - `custody_barrier_pending`: 0 or 1 row during cluster formation or explicit upgrade (`{ barrierEpoch, protocolVersion, targetBuildDigest, schemaDigest, enforcerDigest, state: MIGRATING, metaCoreCohortDigest, metaCoreHomogeneous }`).
     - `custody_barrier_attestations`: durable per-shard attestation ledger keyed by `(barrierEpoch, shardId)` storing `{ barrierEpoch, shardId, keyRange, sealTerm, sealIndex, shardMembershipGeneration, targetBuildDigest, schemaDigest, enforcerDigest }`. Survives `meta-core` leader crashes/failovers and is idempotent on replay (`IDEMPOTENT_ALREADY_PROMOTED` after promotion). Promotion verifies contiguous keyspace coverage over `[MIN_KEY, MAX_KEY)` across attested shards instead of a brittle static `requiredShardSetDigest`.
     - `custody_shard_ranges`: authoritative keyspace routing map versioned by `custodyRoutingEpoch` and carrying per-range `sealedBarrierEpoch` and `ownerTerm`.
   - **7.3 Asymmetric 2PC admission fencing & participant recovery pointer (fixes the fatal line-91 2PC bug)**:
     - `BEGIN` and unsealed `PREPARE`: fence on `barrierEpoch` against the participant's admitted `admission.barrierEpoch`:
       - If `req.barrierEpoch < admission.barrierEpoch`: refuse with `CUSTODY_BARRIER_STALE`.
       - If `req.barrierEpoch > admission.barrierEpoch`: immediately self-pause (`raiseParticipantCutoverPause()`) and return retryable `CUTOVER_PAUSED` so the participant cuts over to the newer active barrier before admitting new work.
     - `DECIDE` (`COMMIT` or bound `ROLLBACK`): **NEVER** reject because `req.barrierEpoch < admission.barrierEpoch` and **NEVER** block on `CUTOVER_PAUSED`.
       - If a row exists in `_participant_transactions` for `txId`, validate `req.barrierEpoch === row.barrierEpoch` (mismatch fails closed with `DECIDE_BARRIER_EPOCH_MISMATCH`) and apply idempotently.
       - If no row exists for a bound `ROLLBACK`, allow when `req.barrierEpoch <= admission.barrierEpoch` and persist an `ABORTED` tombstone so a late `PREPARE` cannot resurrect the transaction.
     - Persist `(custodyKey, barrierEpoch)` in `_participant_transactions` at `PREPARE` apply so restarting or orphan-recovering participants resolve ONLY the single authoritative shard owning `custodyKey` via `custody_shard_ranges` -- never scanning all `K` custody shards globally.
   - **7.4 Fenced shard seal (`SHARD_BARRIER_SEAL`) and custody split/merge exclusion (`CUSTODY_TOPOLOGY_EXCLUSION`)**:
     - During a `MIGRATING` epoch, each custody shard `S_i` completes local origin installation, legacy-row drain, and `ENFORCED` schema activation, then proves completion ONLY by committing a Raft `SHARD_BARRIER_SEAL` entry in its own quorum. `meta-core` rejects uncertified or stale-term attestations (`ATTESTATION_UNCERTIFIED` / `ATTESTATION_STALE_TERM`), preventing partitioned ex-leaders from spoofing completion.
     - Atomic promotion of `custody_barrier_pending` -> `custody_barrier_active` requires BOTH full `[MIN_KEY, MAX_KEY)` attestation range coverage AND `meta-core` own-cohort homogeneity (`metaCoreHomogeneous === true`).
     - Unsealed custody shard splits/merges while `custody_barrier_pending` is present are refused with `CUSTODY_TOPOLOGY_BLOCKED_BY_BARRIER_MIGRATION`.
     - Custody shard split/merge MUST NOT reuse `src/partition/partition-source-transaction-exclusion.js` (which checks `_participant_transactions` and locking-read reservations on data partitions). Instead, custody shards commit a dedicated `CUSTODY_TOPOLOGY_EXCLUSION` Raft barrier at `pinIndex` that fences all post-pin mutations and stale ex-leader `L_old` writes (`CUSTODY_ROUTING_STALE`), atomically snapshots and transfers co-located `(sql_transactions, sql_transaction_participants)` to child shards, flips `custodyRoutingEpoch` in `meta-core` (0 writes to `custody_barrier_active`, 0 data-partition pauses), and wakes each child shard's local `O(unresolved_in_shard)` scanner.
     - **Monotonicity invariant**: Under a fixed `targetBuildDigest`, any newly split custody shard or replacement replica bootstraps directly from a post-origin `ENFORCED` snapshot/schema; normal replica replacement, rolling restart, or shard split under the same build CANNOT resurrect pre-origin legacy transactions or regress `custody_barrier_active`.
   - **7.5 Single-flight coalesced quorum `ReadIndex` on `meta-core` and zero circularity**:
     - **Normal multi-partition TX path**: **0 `meta-core` Raft writes** and **0 `meta-core` `ReadIndex` calls**. Data partitions enforce `admission.barrierEpoch` locally; coordinators cache `custody_shard_ranges` by `custodyRoutingEpoch` and refresh only on `CUSTODY_ROUTING_STALE`.
     - **Dependent data partition release / cutover bursts (`M` partitions)**: Pre-PAUSE and pre-RESUME `READ_CUSTODY_BARRIER` reads require a linearizable quorum-fresh `ReadIndex` barrier on `meta-core` (0 Raft writes, 0 fsyncs). A partitioned `meta-core` leader without quorum MUST fail closed with `BARRIER_AUTHORITY_UNAVAILABLE` (never falling back to local committed state). Concurrent `READ_CUSTODY_BARRIER` requests hitting the `meta-core` leader coalesce via single-flight batching onto one shared quorum `ReadIndex` round.
     - **Prerequisite dependency (`read-authority.md`)**: As recorded in [Read authority](read-authority.md), the current `raft-rs` integration (`src/raft/raft-rs-ingress-constants.js`) does NOT yet expose `ReadIndex`. Exposing a bounded canonical quorum `ReadIndex` barrier through the Raft owner is a hard prerequisite before production implementation of `TransactionCustodyBarrier`.
     - **Zero circularity for `meta-core`**: System metadata partitions (`nodes`, `services`, `partitions`, `replica_operations`, `control_plane_publications`) release solely on their own committed Raft quorum, durable origin, build provenance, and local drain census -- never blocking on any physical `sql_transactions-s*` shard.

### Adversarial Audit Findings & Bounded Discriminating Prototype Evidence (2026-12-13)

An adversarial design audit against the initial §7 draft surfaced 10 structural defects; every defect is resolved in the refined §7 contract above and verified by deterministic positive + negative-control witnesses in `test/model/transaction-custody-barrier-model.test.js` (zero `src/` edits, zero external I/O, strictly application-independent per R29):

| # | Adversarial Audit Finding | Contract Resolution in §7 | Falsifying Witness / Mutant |
| --- | --- | --- | --- |
| 1 | Overloaded single `custodyEpoch` coupled protocol cutovers, shard splits, and local membership changes | 3-clock separation: `barrierEpoch`, `custodyRoutingEpoch`, `shardMembershipGeneration` (§7.1) | W1, W5 |
| 2 | Fatal 2PC bug (original line 91): rejecting stale-epoch `COMMIT`/`ROLLBACK` at participant admission breaks in-flight `PREPARED` TXs across barrier bumps | Fence `BEGIN`/unsealed `PREPARE` on `barrierEpoch` (with immediate `raiseParticipantCutoverPause` on future epoch); `DECIDE` validates `row.barrierEpoch` (or `<= admission.barrierEpoch` for absent bound `ROLLBACK`) and never blocks on `CUTOVER_PAUSED` (§7.3) | W3 (`rejectStaleEpochDecide` mutant fails RED) |
| 3 | Missing `custodyKey` on `_participant_transactions` forced global `K`-shard scans during orphan recovery after splits, stalling on any unrelated dead shard | Persist `(custodyKey, barrierEpoch)` at `PREPARE` apply; orphan recovery queries ONLY the single owning shard from `custody_shard_ranges` (§7.3) | W1 (`disableCustodyKeyPersistence` mutant fails RED) |
| 4 | Single-slot barrier regressed `RETIRED_AND_ENFORCED` to `MIGRATING` during staging and risked losing shard attestations on `meta-core` crash | Split into `custody_barrier_active`, `custody_barrier_pending`, `custody_barrier_attestations`, `custody_shard_ranges` (§7.2) | W4 (`meta-core` leader crash/failover durability) |
| 5 | Static `requiredShardSetDigest` broke under dynamic shard splits/merges during or adjacent to migration | Contiguous `[MIN_KEY, MAX_KEY)` range-coverage promotion check + `CUSTODY_TOPOLOGY_BLOCKED_BY_BARRIER_MIGRATION` refusal on unsealed splits (§7.2, §7.4) | W4 (`allowUnsealedSplit` mutant fails RED) |
| 6 | Partitioned ex-leader could spoof shard seal attestation without quorum commit; non-homogeneous `meta-core` cohort could promote early | Quorum Raft `SHARD_BARRIER_SEAL` + `ATTESTATION_STALE_TERM`/`ATTESTATION_UNCERTIFIED` checks + `meta-core` own-cohort homogeneity gate (§7.4) | W4 (`skipAttestationTermCheck` mutant fails RED) |
| 7 | `partition-source-transaction-exclusion.js` inspects data-partition `_participant_transactions`, not custody-shard `(sql_transactions, sql_transaction_participants)` | Custody-specific `CUSTODY_TOPOLOGY_EXCLUSION` at `pinIndex` fencing stale `L_old` mutations (`CUSTODY_ROUTING_STALE`), atomic snapshot transfer, `custodyRoutingEpoch` flip, child scanner wakeup (§7.4) | W1 (`disableTopologyExclusion` mutant fails RED) |
| 8 | Partitioned split-brain `meta-core` leader serving local committed barrier could authorize stale-epoch cutovers | Linearizable quorum `ReadIndex` required on `READ_CUSTODY_BARRIER`; fail closed with `BARRIER_AUTHORITY_UNAVAILABLE` (prerequisite: `read-authority.md`) (§7.5) | W2 (`allowLocalLeaderReadFallback` mutant fails RED) |
| 9 | Synchronized cutover bursts (`M` partitions = `2M` barrier reads) and steady-state multi-partition TXs could overload `meta-core` | 0 `meta-core` Raft writes / 0 `ReadIndex` calls on normal TX path; single-flight coalesced `ReadIndex` on `meta-core` cutover bursts (0 Raft writes, 0 fsyncs) (§7.5) | W6 (`disableReadIndexCoalescing` mutant fails RED) |
| 10 | Retired-member fencing (`membership_recovery_retired_member_fenced`) on one custody shard stalled `meta-core` and unrelated partition release under legacy `releaseControlOwnerFirst` | Full release decoupling: dead/fenced `S_k` receives 0 RPCs from `meta-core`, `S_j (j != k)`, and unrelated data partitions (§7.1, §7.5) | W5 (`requireControlOwnerRpcOnRelease` mutant fails RED) |

#### Partial Outage Blast Radius

| Failed / Fenced Component | Effect on `meta-core` Release & Rejoin | Effect on Other Custody Shards `S_j (j != k)` | Effect on Unrelated Data Partitions `P_m` |
| --- | --- | --- | --- |
| Custody shard `S_k` loses quorum | Zero impact (0 RPCs to `S_k`, 0 barrier writes) | Zero impact (independent Raft groups and routing ranges) | Zero impact on cutover, rolling restart, or TXs routed to `S_j`; only TXs whose `custodyKey` maps to `S_k` wait |
| Custody shard `S_k` hits `membership_recovery_retired_member_fenced` | Zero impact (rolling restart and quorum release succeed) | Zero impact (local `shardMembershipGeneration` advances independently) | Zero impact (`CUT_OVER` and `S_j`-backed TXs complete with 0 RPCs to `S_k`) |
| Single `meta-core` leader `M1` partitioned from `{M2, M3}` | `{M2, M3}` elect new leader and continue; `M1` fails closed `BARRIER_AUTHORITY_UNAVAILABLE` | Zero impact on active TXs routed to cached `custodyRoutingEpoch` | Partitions contacting `M1` retry to majority leader `{M2, M3}` and never observe stale `barrierEpoch` |

#### Executed Discriminating Prototype Results (`test/model/transaction-custody-barrier-model.test.js`)

Command: `node --test test/model/transaction-custody-barrier-model.test.js` -- **6 / 6 witnesses PASS**, **8 / 8 negative-control mutants caught RED**:

- **W1 (Hardest combined interleaving)**: Concurrent `S1 -> (S1a, S1b)` split with held `TX_A` `COMMIT`, dead `S2` quorum, stale ex-leader `L_old` mutation refused `CUSTODY_ROUTING_STALE`, unrelated `P2` cutover succeeds, `P1` restarts and recovers `TX_A` via persisted `custodyKey` querying ONLY `S1a` (`0` barrier writes, `0` RPCs to `S2`, `0` RPCs to `S1b`). Mutants caught RED: `disableTopologyExclusion`, `disableCustodyKeyPersistence`.
- **W2 (Split-brain `meta-core` leader)**: Partitioned `M1` at `E=1` while `{M2, M3}` promote `E=2` fails closed `BARRIER_AUTHORITY_UNAVAILABLE`; majority leader `M2` returns `E=2`. Mutant caught RED: `allowLocalLeaderReadFallback`.
- **W3 (Mid-cutover barrier bump + in-flight `E=1` `COMMIT`)**: `P2` aborts stale cutover (`BARRIER_EPOCH_CHANGED_STALE`) and retries to `E=2`; `BEGIN(E=1)` to `P2(E=2)` refused `CUSTODY_BARRIER_STALE`; `BEGIN(E=2)` to `P3(E=1)` triggers `raiseParticipantCutoverPause` and returns `CUTOVER_PAUSED`; `DECIDE(COMMIT, E=1)` for prepared `TX_2` on `P2(E=2)` and prepared `TX_2B` on paused `P3` both succeed; absent bound `ROLLBACK(E=1)` on `P2(E=2)` persists `ABORTED` tombstone blocking late `PREPARE`. Mutant caught RED: `rejectStaleEpochDecide`.
- **W4 (Unsealed split refusal + `meta-core` crash + spoofed attestation + atomic promotion)**: Unsealed `S1` split during `MIGRATING` refused `CUSTODY_TOPOLOGY_BLOCKED_BY_BARRIER_MIGRATION`; `custody_barrier_active` stays `E=1` (`RETIRED_AND_ENFORCED`); `M1` crash/failover preserves `pendingBarrier` and `S1` attestation; stale-term (`ATTESTATION_STALE_TERM`) and uncertified (`ATTESTATION_UNCERTIFIED`) spoofs rejected; promotion waits for `metaCoreHomogeneous === true` and full `[0, 1000)` coverage; post-promotion replay returns `IDEMPOTENT_ALREADY_PROMOTED`. Mutants caught RED: `allowUnsealedSplit`, `skipAttestationTermCheck`.
- **W5 (Retired-member fencing isolation)**: `S1` hits `membership_recovery_retired_member_fenced`; `meta-core` rolling restart, `S2` membership generation bump + TX commit, and `P2` rolling restart + `CUT_OVER` all complete with `0` barrier writes and `0` RPCs to `S1`. Mutant caught RED: `requireControlOwnerRpcOnRelease`.
- **W6 (I/O & single-flight `ReadIndex` coalescing census)**:
  - Steady-state phase (`500` multi-partition TXs across `4` custody shards and `50` data partitions): **`0` `meta-core` Raft writes**, **`0` `meta-core` `ReadIndex` calls**, **`0` `meta-core` fsyncs**.
  - Cutover burst phase (`50` concurrent data-partition cutovers = `100` `READ_CUSTODY_BARRIER` requests): coalesced into **`2` quorum `ReadIndex` rounds** (`<= 10` budget, 50x coalescing), **`0` `meta-core` Raft writes**, **`0` `meta-core` fsyncs**.
  - Mutant caught RED: `disableReadIndexCoalescing` (`100` uncoalesced rounds > `10` budget).

### Open Prerequisites Before Selecting Physical Layout or Approving Migration

- Physical metadata migration and broad `MessageGroupService` replacement remain **UNAPPROVED**; this document and its model prototype are design-only.
- Expose a canonical quorum-backed `ReadIndex` read barrier in the `raft-rs` integration per [Read authority](read-authority.md) before any production implementation of `TransactionCustodyBarrier`.
- Confirm live 7-on-3 `rolling-restart` passes cleanly with the transitional quorum OPEN control repair (`work/track1-participant-release-20261213`).
- Complete bounded logical-custody prototype and workload census (comparing single-partition vs multi-partition transaction rates, shard count elasticity, and split/merge recovery under delayed `COMMIT`/`ROLLBACK`) without starting physical metadata migration.
