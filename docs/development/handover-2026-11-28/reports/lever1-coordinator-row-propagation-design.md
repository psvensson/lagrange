# Lever 1: stop propagating coordinator rows (`sql_transactions`, `sql_transaction_participants`) - design for review

Designer report, 2026-11-28. Code at `ab347e962` in `/mnt/data/peter/projects/.worktrees/oltp-perf-20261128` (all `path:line` relative to it).
Read-only; one read-only timing script through `tools/light.sh` (`scratchpad/sweep-filter-cost.mjs`, path in section 7). **[V]** read in code or
measured, **[I]** inferred. Interim: `reports/lever1-interim.md`. Abbreviations: `RM` = `src/query/sql-query-engine-transaction-recovery-methods.js`,
`DR` = `src/query/distributed/distributed-transaction-recovery.js`, `DRA` = `...-recovery-authority.js`, `POL` = `src/cache/cdc-table-policy.js`.

## 0. Answer in short

- **Who needs the rows in a cache on a non-owner node: nobody for a decision that the owner cannot answer.** The only deciding reader is recovery
  *discovery* (one code path, two triggers), run by every engine on every node over every cached row ever written (`RM:34-58,154-200`). It is a hint:
  every re-drive first re-reads the owner (`DRA:171-209`). Six further consumers react to the rows without deciding anything. [V]
- **Replacement:** the leader of each `sql_transactions` partition discovers from its own replica, through the existing
  `idx_sql_transactions_status` index, only non-terminal rows, after its term-start barrier, in the same turn as the restore. No other engine
  discovers. Cost per pass O(open transactions), not O(history); nothing to rebuild after a leader change or restart. Precedent in the repository:
  schema-job recovery leaders (`src/query/schema-provisioning-job-owner.js:880-925`). [V precedent, I design]
- **Entries per one-row transaction 36.8 -> 12.4** (new_order ~104 -> 36, payment ~87 -> 30, read-only ~11 -> 3) [V today, I after]. The O(history)
  discovery scan (measured 6.5-13 us per past transaction per pass, once per second on every engine) leaves every engine. [V]
- **Sealed text:** none pins the policy. Two records must be superseded explicitly (R09): the TX1 design sentence "Cache rows discover exact IDs only"
  and the fixture semantics of the receipt-bound TX1 restart-milestone witness. Neither is an acceptance term; both go to the proof package. [V]

## 1. How propagation works for these two tables today

**Policy** (`POL:187-205`, both identical) [V]: `policyClass CONTROL_INTERNAL_PROPAGATION` (every node caches the rows); `internalCachePropagation: true`
(selects the table into `CDC_PROPAGATED_TABLES` = `CACHE_HYDRATION_TABLES`, `POL:499-503`, `src/cache/cache-constants.js:166`; it attaches a
propagation subscriber to each partition replica, `src/bootstrap/shared/cdc-propagation-filter.js:20-22`, and every message group subscribes,
`src/bootstrap/node-joining-publication-activation.js:437`); `readinessRelevant: true` (only consumer: admin discovery table readiness,
`src/admin/admin-service-discovery-table-readiness-methods.js:105`, `...-readiness-context-methods.js:613`); `bootstrapHydrationMode BOOTSTRAP_ONLY`
(seed/joiner snapshot hydration `SELECT * FROM <table>`, `src/bootstrap/phases/seed-cache-hydration-phase.js:79`, `src/cache/cache-hydration-service.js:177`);
`externalCdcAllowed: false`. The one recording rule `isTableCdcObligationRecorded` (`POL:547-551`) makes every committed write of these tables
owe a durable obligation. `sql_write_operations` (`POL:206-215`) has the opposite on every field.

**Path of one row** [V]:
1. Admission on the coordinator-table leader: a write is refused retryably when `owed + required > 4096` (`src/partition/partition-cdc-owed-admission.js:69-78`,
   bound `partition-cdc-obligation-constants.js:93`), checked before proposal (`partition-service-raft-write-commit.js:544-548`) and at apply.
2. The write commits (one round on `sql_transactions-p1` or `sql_transaction_participants-p1`). Because the table owes CDC, the statement is run with
   `RETURNING` to capture rows (`src/partition/partition-statement-admission.js:392-397,432-440`).
3. In the SAME application transaction on every replica the CDC event is built and an owed row inserted into `_cdc_obligations`
   (`src/partition/partition-cdc-obligation.js:294-334,345-368`). After commit, every replica applies the event to its own node's cache
   (`:368-370` -> `applyCommittedEventsToPartitionState`, `:100-109`) and the leader starts a drive (`:378-381`).
4. The drive ships owed ranges (<= 256 events / 256 KiB, `partition-cdc-obligation-constants.js:61-77`) serially to every leaf of the propagation
   plan (`src/topology/cdc-group-propagation-durable-delivery.js:163-192`); each leaf is a message group, and each delivery is a Raft proposal in it
   (`src/message-group/message-group-cdc-committed-acceptance.js:146-188`). Each message-group replica applies the event to its node's cache
   (`src/message-group/cdc-handler.js:509-510`, dedup trim `:668-680`), firing ~25 listener registrations and one listener per hosted partition
   service (section 2.2).
5. Coverage is recomputed per delivery (`cdc-delivery-outcome.js:288-377` via `cdc-propagation-progress.js:179`, cited from R2); acknowledgements are
   batched (<= 256 events, 64 KiB, flush 1 s, 2 outstanding, `partition-cdc-obligation-constants.js:94-101`) and proposed as `CDC_DELIVERED` on the
   SOURCE partition (`partition-cdc-delivery.js:154-205`, R2), i.e. another round on the coordinator-table leader, which also reclaims the delivered prefix.

**What the client waits for** [V]: none of steps 3-5. The drive is scheduled in `afterCommit` and not awaited (`partition-cdc-obligation.js:369-383`);
the gateway's mutation submission has no cache wait (`src/control-plane/control-plane-system-table-gateway-mutation-submission.js`, no cache/visibility
reference); "a projection may trigger reconciliation, it never answers a write" (`src/cdc/cdc-integration-service-mutations.js:32-38`);
`awaitProjectionAt` has three callers, none on these tables (`table-creation-service-durable-job.js:29`, `global-index-production-wiring.js:254`,
`global-index-dataset-reconciliation.js:211`). R1 is right with one qualification: under a delivery backlog the 4096 owed bound refuses the
coordinator's metadata write (retryable `WRITE_CDC_CAPACITY`), so propagation can reach the client as a refusal. Steps 3-5 only consume loops.

**Count per transaction** (P = 1, R2's `txload`): coordinator rows written = (5 + P) + 3P = 9 [V R1 1.5 and the witness
`test/query/tx-metadata-pgwire-and-result-representation.test.js:323-333`]; deliveries = 9 x 3 message groups = 27 at most, 23.4 measured (13 % of
events shared a range); acknowledgements 1.02 measured (60 + 42 over the R2 split 600/300). Protocol 12 (sql_transactions 6, participants 3,
write ops 1, `r2_kv` 2) + 23.4 + 1.02 + background 0.41 = **36.8**, R2's figure [V]. Entries removed per owed row: (23.4 + 1.02) / 9 = 2.71 [V].

## 2. Reader census

### 2.1 Readers that decide something from the cached rows

| # | Reader | Node | Decides | Stale row tolerated? | Next consumer |
| --- | --- | --- | --- | --- | --- |
| D1 | Activation replay `recoverDistributedTransactionStateFromCache` (`RM:34-58`), called at activation (`sql-query-engine-lifecycle-and-callback-dispatch.js:117-130`), on every cache replacement (`:101-105`) and at the head of EVERY `executeQuery` until the table is non-empty (`sql-query-engine-statement-execution.js:278`) | every node running an engine with recovery: the seed (`bootstrap-service.js:524-529`), each joiner after READY (`node-joining-owner-construction.js:329-337`) | which transaction IDs become recovery obligations: `getAll` of both tables + write ops, filtered by `isSweepEligibleTransactionRow` (`DR:86-98`): not fully terminal AND (decided OR deadline passed) | yes: a discovered ID restores only a candidate; `redriveAuthoritativeRecovery` re-reads row, participants, row through the owner (`DRA:207-209`, `sql-query-engine-transaction-set-methods.js:43-61`) and acts only on that | `recoverFromSystemTables` (`DR:596-743`, clobber guard `knownIds :606,641-643`) -> `resumeRecoveredTransactions` (`DR:271-326`) -> freeze CAS, insert-once decision, participant fan-out |
| D2 | Sweep load `loadDistributedTransactionRecoveryState` (`RM:194-200`) as `loadRecoveryStateForSweep` (`sql-query-engine-instance-initializer.js:397-398`) in `runRecoverySweep` (`DR:357-362`) every 1000 ms (`distributed-transaction-coordinator-constants.js:51`) | same: every node | same rule, same filter (`RM:154-186`) | same | same, then `stuckTransactions` (`DR:378-384`) |
| D3 | The write-ops input of D1/D2 (`RM:182-184`) | every node | restored `tx.writeOperations` | n/a: always empty, the table is never cached (no hydration, no subscriber, no local apply for a non-owing table, `partition-cdc-obligation.js:348-361`) [V; I that no other writer exists: the cache-writer list below] | diagnostics only ("Write-operation rows remain diagnostics", TX1 design `design-query-recovery-set-2026-10-11.md:79-80`) |

Every production writer of these tables into a cache is policy-derived [V grep of `applySystemTableChange(` in `src`]: message-group apply
(`cdc-handler.js:510`), partition local committed apply (`control-plane-system-table-gateway-cache-reconciliation.js:110` via
`partition-cdc-obligation.js:85-90`), seed/joiner hydration and backfill (`bootstrap-cache-hydration-applier.js:15`,
`node-joining-cdc-subscription-and-backfill.js:541`, `query-system-state-phase.js:488,773`), CL-014 catch-up over `CDC_PROPAGATED_TABLES`
(`cdc-integration-service-authoritative-catchup.js:173-176`), authoritative repair (`cdc-integration-service-cache-visibility-authority.js:333`, gated
by `isTableInternalCachePropagationEnabled`, `cdc-integration-service-cache-visibility-wait.js:156,237`).

### 2.2 Consumers that react to the rows but decide nothing (no table filter)

| # | Consumer | Node | What it does with a coordinator row | After the change |
| --- | --- | --- | --- | --- |
| C1 | Admin WebSocket broadcast (`src/admin/admin-websocket-api-base.js:220-223` -> `admin-websocket-message-dispatch-methods.js:531-543`) | every node with admin clients | sends every cache change to every client; the CLI feeds its RemoteCache and dev-tools CDC tab (`src/cli/core/connection-manager.js:256-266`); no CLI view names these tables [V grep] | the stream no longer carries them (operator-visible) |
| C2 | Join-readiness convergence wake (`src/bootstrap/join-readiness-convergence-methods.js:64-67`, unfiltered `startup-convergence-gate.js:42-55`) | joiner | re-evaluates join readiness | fewer wakes; evaluation unchanged |
| C3 | CDC confirmation tracker history (`src/cdc/cdc-confirmation-tracker.js:243-249,315-323`, clones every row) | every node | none: `awaitCDCConfirmation` has no producer in `src` (`partition-service-write-metrics-base.js:626`) | less cloning |
| C4 | CDC pipeline one-shot proof (`src/cdc/cdc-pipeline-readiness-gate.js:103-118`) | bootstrap/join | any change of any propagated table proves the pipeline | unchanged (other tables) |
| C5 | Admin control snapshot "cache changed since" (`src/admin/admin-control-snapshot-repair-orchestration.js:60-89,132,454`) | admin | any table version change rebuilds a degraded snapshot | fewer rebuilds |
| C6 | Admin discovery table readiness (`readinessRelevant`, see section 1) | admin | CDC subscriber/buffer state for these tables' own partitions | no CDC dimension for these two tables (operator-visible) |

The other registrations filter these tables out [V, each listener read]: routing overlay (`sql-query-engine-routing-metadata-methods.js:529-531`),
readiness snapshot store and planning (`control-plane-readiness-stored-snapshot-reuse.js:148-168`, `readiness-planning-version-contract.js:31-39`,
`serve-eligibility-owner.js:600-611`), placement owner (`replica-placement-owner.js:63-67,308-318`), coordinator/workflow observation
(`rebalance-coordinator-lifecycle.js:544-551`, `operation-workflow-recovery-reconcile-shared.js:79-90`), priority recovery
(`priority-recovery-visibility-decision.js:209-220`), partition and message-group services (`partition-service-core-base.js:616-635`,
`message-group-service-peer-resolution.js:81-93`), split/merge (`table-creation-service-split-merge-coordination.js:306-326`), index CDC
(`index-service-cdc-handler.js:80-84`), latency tree, dispatch, retirement redrive, readiness wakes, create work, service installation, projection wait.
All of them still RUN per coordinator-row apply (the callback is invoked, then returns): part of R2's CDC share.

### 2.3 Paths that look like readers and are not (already durable) [V]

- Participant side: `replica-handler-release-recovery.js` names `sql_transactions-p1` only as a release priority (`:48-58,325`);
  `replica-handler-participant-cutover.js` reads only `services` from the cache (`:241`) and settles from the replica's own DB census
  (`partition-participant-transaction-pause.js:128`, `distributed-transaction-release-census.js:126-170`, `distributed-transaction-release-settlement.js:378-397`).
  No partition code reads coordinator rows (grep of `readTransactionDecision`/`readDistributedTransaction*`: only `src/query`).
- SQL `SELECT` on a system table reads partition replicas through the authoritative view (`sql-query-engine-select-execution.js:490-560`), never the cache.
- Gateway reads of these tables are all `readAuthoritativeRows` (`sql-query-engine-transaction-set-methods.js:28-61`,
  `sql-query-engine-transaction-persistence-methods.js:551-571`); the gateway's CACHE strategy is chosen only with a `cachePredicate`/`readFromCache`
  (`control-plane-system-table-gateway-read-contracts.js:254-276`), which no caller passes for these tables.
- Admin cache dump excludes them (`admin-meta-command-handlers.js:37-51`). Telemetry is in memory.
- Tests and harness: cache doubles feed discovery in `test/query/transaction-participant-set-authority.test.js:380-500`,
  `test/transaction/transaction-support.test.js:385-490`, the TX1 fixture `test/test-helpers/transaction-coordinator-group-fixture.js:208-230`
  (`recoverRows`); `test/bootstrap/node-joining-service-message-group-activation.test.js:1100-1125` uses `sql_transactions` as its sample propagated
  table. The distributed harness reads these tables by SQL (`test/raft/raft-rs-backend/transaction-leg-a-three-replica.test.js:100`) [V]; I did not
  open all 264 test files that name the tables; the list above is every one that also names a cache-discovery or policy symbol (grep) [V].

## 3. Replacements

| Reader | Replacement | Cost, when, how often | Learns of a row |
| --- | --- | --- | --- |
| D1, D2 | **Leader-local discovery** (section 6.2) on the node whose replica leads the partition; elsewhere: none | one indexed local read per sweep tick on the leader only: O(open) rows, no hop, no round | at the next tick (<= 1 s) after commit on the leader, instead of after a propagation plus a tick |
| D3 | removed (dead input) | 0 | - |
| C1 | none (stream of a non-propagated table, like `logs` today) | 0 | operators query `sql_transactions` by SQL (partition read) |
| C2-C5 | none needed (triggers) | 0 | - |
| C6 | none: the table is no longer CDC-readiness-relevant, like `sql_write_operations` | 0 | - |

**Discovery of abandoned transactions, the one that matters.** Today every engine finds every abandoned transaction in its own cache, so up to N
engines re-drive the same one concurrently (all guarded: freeze CAS, insert-once decision, idempotent participant decisions) [V `DRA:207-235`].
After: the table's leader sweeps its own durable rows; the owner read the re-drive performs (`OWNER_LOCAL_PREFERRED_OWNER_RPC_FALLBACK`,
`sql-query-engine-transaction-set-methods.js:13-18`) becomes local on that node, i.e. the "authoritative refresh" is already owner-sourced and only
discovery was cache-sourced. When the leader changes, the new leader starts discovering at its first tick after its term-start barrier; when the
coordinator's node is gone, the table leader (wherever it is) discovers exactly as for any other abandoned row. This is how the release owner already
settles: from the replica's own census on the table leader (2.3). Comparable systems [from memory]: CockroachDB keeps transaction records in their
anchor range and the range's own GC queue and pushers resolve abandoned ones; TiKV resolves locks from the primary key's region on encounter and
by the GC worker's per-region resolve-locks scan. Neither broadcasts transaction records.

## 4. What else rides on the propagation

- **Obligation ledger.** Since D1/D2 (owner decisions, 2026-10) the ledger has retirement: CDC_DELIVERED reclaims the delivered prefix, at most
  `RECLAIM_ROWS_PER_APPLY` per apply (`partition-cdc-obligation-constants.js:80-104`, `partition-cdc-obligation-ledger.js:457-462`) [V]; the memory
  note's "no retirement" is history. After the change these two partitions record no obligation (`isTableCdcObligationRecorded` false), capture no
  `RETURNING` rows, never hit the 4096 admission, and propose no `CDC_DELIVERED`. Owed rows already on disk at the upgrade: see 6.4.
- **Cache memory.** Coordinator rows never leave any cache: no table retention (table-retention census 2026-11-11) and no cache eviction other than
  authoritative snapshot reconciliation (`system-table-cache.js:245-257`). Every node holds every transaction's 1 + P rows forever; joiners and the
  seed load them all at hydration and CL-014 catch-up. After: zero rows in every cache. [V growth, I sizes]
- **Coverage recomputation** (~6.4 % of node 1 in R2) and message-group dedup trims: proportional to deliveries; gone for these tables. [V R2]
- **Readiness and convergence gates.** CORRECTED by the addendum (6.2a): the full-readiness probe requires the activation replay of the
  cache-discovered obligations to have completed with no failure (`bootstrap-readiness-owner-probe-details.js:106,130-133`,
  `startup-sql-runtime-handoff.js:305`, recorded once, `startup-runtime-handoff-owner.js:209-240`). So today every node's readiness waits for its
  replay of every eligible cluster-wide row. Others: `readinessRelevant` reaches only C6; the pipeline gate needs any propagated table (C4); join
  catch-up is best-effort; the joiner's deferred sweep already excludes these "unbounded-growth tables". [V]
- **History scan.** D1/D2 parse, re-serialise and hash every cached row per pass. Measured (light lane, one niced core, rows built by the product's
  own `buildTransactionDecisionRecord`/`participantSetTextOf`): P = 5: 13.4 ms at 1,000, 123 ms at 10,000, 627 ms at 50,000 past transactions;
  P = 1: 8.6 / 65.5 / 335 ms; i.e. 6.5-13 us per transaction per pass, every second, on every engine. Agrees with the lead's 13 us
  (`reports/stage2-design.md` 11.1). [V]

## 5. Sealed constraints and prior decisions

Search: line-window co-occurrence (+/- 220 chars) of `sql_transaction*` with cache/propagat/cdc/hydrat/message group/sweep/discover over
`solve/quests` (quest.json, log.ndjson, design files; `evidence/` excluded), `solve/epics`, `architecture`, `docs/steering`, `docs/` (no evidence);
plus a wider window over the nine quest.json files that co-occur at file level. 76 hits, all read; grouped:
1. **TX1 design** `solve/quests/replicated-transaction-decision-and-apply/design-query-recovery-set-2026-10-11.md:74-79`: "Cache rows discover exact
   IDs only. Recovery reads the exact authoritative row before any stage, validates immutable identity, canonical set and decision ..." The
   invariant (authority read before any stage) stays; the discovery source changes. **Supersede the first sentence explicitly** (R09).
2. **TX1 restart milestone** (receipt `recovery-and-cdc-survive-deadline-and-crash`, `evidence/receipt.json`, test file digest-bound): the fixture's
   restarted coordinator gets "a cache [that] holds ... for a restarted coordinator, the durable coordinator rows"
   (`transaction-coordinator-group-fixture.js:208-230`; test header "recovering them through the engine's production startup path",
   `test/integration/transaction-coordinator-restart.integration.test.js:13-15`). The claim survives; the witness's input changes to "the recovering
   engine leads the coordinator store". Changing only the (undigested) fixture would keep the digest green while changing the meaning:
   that is a reinterpretation; it must be a recorded supersession with a regenerated receipt. **Proof package.**
3. TX1 design-leg-a `design-leg-a-2026-10-10.md:154`: "coordinator `sql_transaction_participants` / cache | query lane | unchanged here; the coordinator
   must not read a missing row as COMMITTED." Kept: a missing participant row restores FAILED, never COMMITTED (`DRA:99-121`).
4. TX1 quest statement "recovery and CDC obligations survive the request deadline and a crash after data commit" (`quest.json`): obligations of
   tables that owe CDC; its witnesses use `latency_groups` (`test/test-helpers/participant-transaction-fixture.js:79`). Not touched.
5. Quest `joiner-services-cache-routing-table-convergence` (statement) and `joiner-services-cache-late-row-convergence` (log 6): "Unbounded-growth
   tables (replica_operations, sql_transactions, sql_transaction_participants, ...) are unreachable by construction". Compatible.
6. Epic `scenario-a-deep-stack-throughput-and-latency.md:58` names the "committed CDC obligation and cluster-wide SystemTableCache broadcast" as a cost;
   pins nothing. The classification rule itself argues for the change: "A table MUST NOT be propagated when ALL ... a. high-cardinality or
   high-write-rate ... b. scoped to a specific service, session, or execution context ... c. can be queried on demand from its owning partition
   without affecting routing, placement, or cluster-health decisions" (`src/cache/cache-constants.js:134-145`).
7. The rest are partition names in diagnostics (rolling-restart family; `routed-mutation-silent-ledger-write-loss`; `dst-cost-model-fidelity-spike`;
   `critical-spread-transition-authority-carry`; `fresh-formation-user-table-routability`; `partition-live-leader-address-routing`), none about
   these rows in caches. Prior occurrence of the cost: rolling-restart-core-stability log 429 (delivery-source saturation targeting
   `sql_transaction_participants-p1-r4`, a routing issue, not this policy). `architecture/` and `docs/` hold nothing that pins it; `postgres-wire.md:342-347`
   requires only the authoritative re-read. Whether these are R2's "seven" I cannot tell; this list is complete for the stated windows. [V]

**History** [V]: `2df6f17d9` (2026-02-16, "pg wire complete, logs working in admin ui, live querys wired in") added all three tables to the propagated
list under "Distributed SQL transaction coordination/recovery". `73ba72bda` (2026-03-02, "Implement runtime admission and diagnostics hardening",
spec `.kiro/specs/runtime-admission-cdc-and-diagnostics-hardening/requirements.md:89-109`: one per-table policy registry) introduced `POL` and moved
`sql_write_operations` to `CONTROL_NO_INTERNAL_PROPAGATION`, with only a policy test as proof (now
`test/cache/default-cache-sync-table-selection.test.js:198-...`). No recorded reason kept the other two; no quest record. That is the precedent: same
owner, same fields, a policy test, and recovery's write-ops cache input silently became dead (D3). **No sealed text is reversed; two are superseded.**

## 6. The design

### 6.1 Policy
`POL:187-205`: both entries become exactly the `sql_write_operations` entry (`CONTROL_NO_INTERNAL_PROPAGATION`, propagation false, readiness false,
hydration `NONE`). Everything downstream is derived and needs no edit: propagated/hydration lists, propagation subscribers, message-group
subscriptions, recording rule, `RETURNING` capture, owed admission, catch-up, joiner backfill, admin readiness (section 1, 2.1).

### 6.2 Discovery: one owner, bounded
- **Who:** the engine on a node whose local replica of a `sql_transactions` partition is leader with a live `leadershipTenure` and whose term start
  is applied (`raft.readStatus().currentTermApplied && status.term === tenure.term`, the existing barrier, `src/rebalancer/replica-placement-owner-tenure.js:58-61`).
  The local-leader selection already exists for schema jobs (`sql-query-engine-instance-initializer.js:420-425`); extract it once, parameterised by table,
  and use it for both (one version).
- **What it iterates:** `SELECT * FROM sql_transactions WHERE status IN ('ACTIVE','PREPARING','PREPARED','COMMITTING','ROLLING_BACK','FAILED')
  AND transaction_id > ? ORDER BY transaction_id LIMIT 256` through `leader.executeLocalQuery` (`partition-service-write-metrics-base.js:259`; the
  schema repository's completeness checks, `schema-provisioning-job-repository.js:294-311`), served by `idx_sql_transactions_status`
  (`src/bootstrap/system-table-workflow-schema-definitions.js:39`). Terminal statuses are exactly `COMMITTED`/`ROLLED_BACK`
  (`distributed-transaction-coordinator-constants.js:27-30`). Each row passes the existing `isSweepEligibleTransactionRow` with `participants: []`
  (only terminal rows need participant rows, `DRA:39-88`), then `recoverFromSystemTables({transactions, participants: [], writeOperations: []})`,
  the input shape `retainAdvancedDistributedTransactionReadback` already uses (`sql-query-engine-transaction-persistence-methods.js:437-446`).
- **Exactness:** read, filter and restore run in ONE synchronous turn (no `await` between). Write answers resolve only after the leader applied the
  write (R1 1.1), so a row read as non-terminal belongs to a coordinator that has not yet seen its final answer: if that coordinator is this engine,
  `knownIds` still protects it; no stale input exists. A terminal status is written only after every participant row of the stage
  (`durable-workflow-coordinator.js:398-424`, `distributed-transaction-decision-protocol.js:503-511`), so excluding terminal rows loses nothing. [V, I]
- **Cost:** per pass one index range plus ~5-13 us per OPEN row on the leader only (open = in flight + held obligations); page bound 256 rows per pass
  (<= ~4 ms), cursor reset per tenure. Nothing is rebuilt after a leader change or restart: the index is replicated table state.
- **Removed:** `recoverDistributedTransactionStateFromCache`, `loadSystemTableRows`, the cache parts of `filterEligibleRecoveryRows`, the per-statement
  hook (`sql-query-engine-statement-execution.js:278`) and recovery reset on cache replacement (`lifecycle...:101-105`). Activation runs one
  discovery pass (a no-op on non-leaders) and starts the sweep (`:117-130`). No reader falls back to the cache: none reads it.

**What survives of the stop-gaps:** stage 2e's cache-fed index: nothing (wrong owner, no input). Stage 2d's exact rule for `workflowsById`: all of it,
**without** its `endedAwaitingCache` guard (11.1: "Without a cache ... there is no stale input and no guard"); this lever makes that the case everywhere.

### 6.2a Addendum (lead's question, 2026-11-28): who discovers while the leader's engine is not active
**Rule in code terms** [V]: an engine discovers only after `activateDistributedTransactionRecovery` (`lifecycle...:117-130`) started its sweep. Every
production engine is built with `autoStartDistributedTransactionRecovery: false` (`entrypoint-runtime-admin-composition.js:390`,
`seed-runtime-bridge-owner.js:59`, `node-joining-publication-activation.js:671`); activation happens when the RUNTIME engine attaches at the end of
the node's bootstrap or join (`lagrange-runtime-startup.js:292,536` -> `startup-sql-runtime-handoff.js:209-213` -> `startup-runtime-handoff-owner.js:261-290`).
A replica may win leadership as soon as its participation gate opens, which depends on its applied index only (`raft-rs-participation-gate.js:6-13`),
i.e. early in a restart, before that attach; partition services run before the runtime engine exists (`lagrange-runtime-startup.js:528-540`).
**Gaps under "leader only":** (G1) the leader replica sits on a node still in bootstrap/join (restart, rolling restart, leadership moved there):
nobody discovers until that node's runtime engine attaches. Bounded only by that startup's own budgets (join resume up to 3 min by default,
`node-joining-constants.js:24-28`, when enabled; a failed startup exits, `src/index.js:63-66`); NO global startup deadline exists, so I cannot prove a
bound for every startup wait. (G2) shutdown: the engine stops its sweep first (`lifecycle...:264`); the replica leads until it stops, bounded by the
time-boxed steps (`entrypoint-runtime-shutdown-lifecycle.js:36`, 3 s each). (G3) an activation that throws (today: a malformed cached row,
`DR:608-618`) leaves the node running fail-closed without a sweep (`startup-sql-runtime-handoff.js:16-32`); closable in the new code (the activation
pass uses the sweep's catch, `DR:363-375`). Today other engines cover G1-G3 from their caches. Worst case before an abandoned transaction is
discovered: deadline + G1 (unproven bound) + election; today deadline + propagation + 1 s. **Answer: a state with a leader and nobody discovering
exists for as long as the leader node's startup lasts, and that is not proven finite. Stopped here, before code.**
**RULED 2026-11-28 (replaces Q7):** the closing rule below is adopted; discovery stays a hint (owner re-read before any stage, on every path,
witnessed with a lagging follower: no write, no participant request); up to RF engines may re-drive, shown idempotent with real participants;
G3 closed (activation's first pass uses the sweep's handling; a failing row is reported with its id each pass and does not block the others);
readiness meaning unchanged (the gate covers this node's first local pass and its replay; a node with no replica replays nothing and is not held).
**Closing rule, recommended (one path, no cache, no RPC):** every engine whose sweep is active discovers from ITS OWN local replica of each
`sql_transactions` partition, leader or follower, through the same index and page; the term-start barrier applies to a leading replica only. G1 then
closes whenever any replica-hosting node has an active engine; "nobody" remains only when no replica host has one, and then no engine could re-drive at
all. Costs: up to RF engines discover (today N), each O(open); a follower may lag by the replication delay, so a just-ended row can be re-driven once
(owner re-read first; a terminal row re-drives with reads only, `DRA:154-168` + `distributed-transaction-protocol.js:101-109`); W4 becomes "a node with
no replica discovers nothing". Alternative B: every active engine reads the open rows from the owner (one hop per engine per second): closes G1 even
without a local replica, costs N RPCs per second on the leader. Either reverses ruling Q7 ("each partition's leader sweeps"), hence the stop.
**Witness (either rule):** leader replica on a node whose engine is not activated (real three-replica coordinator group, engines on the other two
nodes active): an abandoned decided transaction is completed within deadline + 2 ticks; red under "leader only".
**Finding (readiness, both today and after):** the activation replay is recorded once; a replay failure (a held obligation counts as failed, `DR:305,319`)
keeps that node's full-readiness probe false until restart [I: no later update found]. Today any unresolvable eligible row in the cluster does this to
every restarting node; after this lever only to nodes that discover it.

### 6.3 Client- and operator-visible differences
Clients: none in answers; coordinator writes no longer meet `WRITE_CDC_CAPACITY` under a delivery backlog. Operators: no coordinator rows in the admin
CDC stream or CLI dev tools; admin discovery shows no CDC dimension for the two tables; joins and seed hydration no longer load them (shorter with
history); `SELECT ... FROM sql_transactions` unchanged; recovery attempts come from the table leader's node only (logs move there).

### 6.4 Upgrade
Mixed-version apply is not supported (`architecture/postgres-wire.md:376-377`): an old replica would insert ledger rows a new one does not. Caches are
memory; restarted nodes simply never hold the rows. **Open:** owed obligations already in `_cdc_obligations` of these partitions. The drive on leader
election is policy-blind (`partition-cdc-delivery.js:165-168`), and a message group no longer subscribed answers unknown on the provisional path
(`message-group-cdc-committed-acceptance.js:200-204`) [V]; whether the committed path refuses too I did not establish [I]. Without a rule the lane
could retry forever. Recommendation in 9 (Q2).

### 6.5 Fault cells that differ ("=" same outcome as today; **D** differs)

| Cell | Today | After | |
| --- | --- | --- | --- |
| a. Coordinator node gone, table leader elsewhere | every engine with the row cached re-drives after deadline (decided: at once), after an owner read | the table leader's engine does, after an owner read | **D** in who (1 engine, not N); same decision, insert-once |
| b. Coordinator node also led the table | survivors' caches hold the rows as far as propagated; re-drive waits for a new leader anyway | new leader discovers after its term-start barrier; its replica holds every committed row (leader completeness) | **D**: no row can be missing from discovery (today: rows not yet propagated are missed until next delivery) |
| c. Table leadership moves during a sweep | old and new nodes may both re-drive | old leader's in-flight re-drive completes or is refused (guarded writes); its next tick no longer discovers (tenure check); new leader takes over | = (both guarded; fewer duplicates) |
| d. A node partitioned during recovery | it may discover from its cache and re-drive; owner reads fail: held | a deposed-but-unaware leader may discover from its stale replica; its proposals cannot commit: held; majority leader resolves | = |
| e. Live decided transaction caught mid-settlement | any of N-1 engines may re-drive it (extra status/participant writes) | only the table leader's engine may | **D**: less duplicate work |
| f. Stale cached row of a finished transaction (original defect's precondition) | possible on every engine; harmless only because of the owner re-read | impossible: discovery reads the owner | **D**, safer |
| g. Discovery latency | propagation + <= 1 s tick | <= 1 s tick (+ election after a leader loss) | = order of magnitude |

### 6.6 What it does NOT fix
The 9 + 2P protocol rounds; one node leading all coordinator tables (R2 rank 2); synced commits on the loop (rank 3); `workflowsById` growth (stage 2d);
durable growth of the three tables (retention owner; note: non-propagated tables no longer need CDC-visible deletes); the release census's full-table
read and sha256 at each participant cutover (`distributed-transaction-release-census.js:126-145`, history-proportional, cutover only); other propagated
unbounded tables (`replica_operations`, `debug_sessions`, latency tables).

### 6.7 What the durable owner must keep, for the retention owner (no deletion designed)
After this lever, terminal rows are read by: nobody's discovery; the owner re-read only for IDs under recovery (non-terminal); the insert readback for the
engine's own fresh ID (`...-persistence-methods.js:371-426`); the release census, which re-settles every non-OPEN row at each cutover and binds a
digest of all rows (`release-census.js:126-170`, memo 1024, `release-settlement.js:52`); SQL/diagnostics. A late client COMMIT is answered from the
session's ended record, not the row; participants dedupe by their own rows (stage2-design 11.1) [V by them]. So a retention rule may drop a transaction's
rows once it is terminal with all participant rows terminal AND no release census in progress holds it; it should know that ID uniqueness becomes
probabilistic (2^-128) for deleted IDs (TX1 "made unique by the insert-once write", `log.ndjson:14`), still caught at shared participants by identity.

## 7. Predicted effect and how to measure it

| Kind (main, no ACTIVE-row removal) | Owed rows | Entries today | After | Basis |
| --- | --- | --- | --- | --- |
| one-row write (R2 txload) | 9 | 36.8 | 12.4 | [V] today; [I] after = protocol 12 + background |
| new_order P = 5 | 25 | ~104 (R2 used 94 with 2.34/row) | 36 | R1 `6 + 6P`; 2.71/row [I] |
| payment P = 4 | 21 | ~87 | 30 | same |
| read-only | 3 | ~11 | 3 | same |

Loop: R2's CDC 18-25 % of the coordinator leader and ~6 % message-group proposals on every node go; entries per node fall ~2/3, with their synced
appends, steps, transport and applies. R2's own estimate stands: node-1 loop per one-row transaction ~125 -> 60-80 ms, ELU under one client < 0.8,
round p50 10-12 ms; in the saturated regime new_order ~750-950 ms, payment ~500-650 ms [I, R2]. History scan: removed from every non-leader engine
entirely (6.5-13 us per past transaction per second each: ELU ~0.07-0.13 per engine at 10,000 past transactions, all of it at ~75,000); on the leader
it becomes O(open), ~0.1 ms per pass at 10 open [I from the measured per-row cost]. Script:
`/tmp/claude-1000/-mnt-data-peter-projects-lagrange/594f70de-d048-4198-bf45-518dfb7e6096/scratchpad/sweep-filter-cost.mjs`.

**Measurements** (substrate ladder; A = main or `perf/latency-stack-20261128`, B = A + this lever):
1. R2's commit-index deltas: `lab/r2-round-anatomy/scripts/round-probe.mjs` `indexes` before/after 100 `txload` transactions per arm: expect
   message groups ~0 beyond background, `sql_transactions` 600, participants 300, total ~12.4/tx; `_cdc_obligations` count on these replicas unchanged.
2. Telemetry export `GET /api/admin/diagnostics/transactions`: per-purpose `metadataPersistMs` p50/p90 with 1, 2, 4 clients (R2 table 1.2).
3. Leader loop: inspector ELU and loop-delay histogram (round-probe `idle`/load) on the coordinator-table leader and one other node; CPU profile shares
   of CDC, message-group proposals, coverage, `filterEligibleRecoveryRows`.
4. History: pre-seed 10,000 transactions, then 3: non-leader engines show no discovery work; leader pass time flat.
5. `tools/ab-first-look.sh` interleaved one-host A/B, three runs per arm (first look only), then `ab-three-host.sh`; report new_order/payment medians and
   the ratio to TiDB with the substrate named.

## 8. Proof plan and change list

**Red witnesses (red on base, green on candidate):** (W1) a one-row transaction on a three-replica coordinator group records no `_cdc_obligations`
row and commits no message-group entry (red: 9 rows); (W2) after N transactions every node's cache counts 0 rows of both tables (red: N, 3N);
(W3) one discovery pass with 10,000 terminal and 5 open rows costs within 2x of 5 open alone (red: ~65-125 ms); (W4) an engine without a local
leader replica restores nothing and issues no read (red: it restores from its cache).
**Kept:** R2-D/R2-E (`test/query/transaction-review-adversarial.test.js:121,141`); recovery ownership Q1-Q5 (`test/query/transaction-recovery-ownership.test.js`);
sweep semantics of `transaction-participant-set-authority.test.js:380-430` (decided at once, undecided after deadline) re-expressed over a leader replica;
TX1 CDC O1-O21; release census/settlement tests; policy tests.
**Recovery witnesses with real participant and recovery code** (`transaction-coordinator-group-fixture.js`: real three-replica rs-raft participant group;
for the coordinator table a real three-replica group from `test/raft/raft-rs-backend/partition-node-cluster.js`): (RW1) coordinator gone after the COMMIT
decision, before fan-out: the engine leading the coordinator replica discovers without any cache and completes; one effect per participant replica;
(RW2) coordinator gone with OPEN row admitting X: after the deadline the leader freezes and rolls back, X tombstoned; (RW3) coordinator-table leadership
moves while the old leader's re-drive is held at its first owner read: the new leader discovers after its barrier and completes, the old continuation
completes idempotently or is refused; one decision; (RW4) old leader partitioned: its re-drive holds, majority completes; (RW5) the leader's own engine
never restores a transaction whose final write it has been answered (with stage 2d's removal); (RW6) upgrade: a coordinator replica with owed rows
restarts on the new build: writes are never refused and the lane does not spin (per Q2).
**Change list, in order:** (1) `POL:187-205` + `test/cache/default-cache-sync-table-selection.test.js:102-131` (~20 lines); (2) extract the local
recovery-leader selection from `sql-query-engine-instance-initializer.js:420-425` and share the term-start predicate (~30); (3) `RM` discovery rewrite,
deletions above (net ~-40); (4) `lifecycle-and-callback-dispatch.js:101-130`, `statement-execution.js:278` (~-15); (5) Q2's rule in
`partition-cdc-obligation-delivery.js:610` or the upgrade procedure (~10); (6) witnesses W1-W4, RW1-RW6 (~450); (7) re-express the cache-fed tests (2.3)
and the TX1 fixture with the recorded supersession, regenerate the TX1 receipt (~80); (8) `architecture/overview.md:240-245` and the TX1 design
supersession note. Size: src ~150 lines touched, net deletion; tests ~550. Its own quest under `scenario-a-measured-latency-and-efficiency`; the
supersessions (5.1, 5.2) need the owner's ruling before landing.

## 9. Open questions for the lead: RULED 2026-11-28
Q1 status-only discovery, with the failed-participant-row witness; Q2 the drive applies the recording rule, owed rows stay inert and are reported,
retirement to the retention owner, witness on provisional and committed paths; Q3 keep; Q4 256; Q5 supersessions recorded in this lever's quest,
shown to the owner before landing; Q6 lever before stage 2d, no guard; Q7 each partition's leader sweeps (reopened by 6.2a).
