# Lead rulings (OLTP speed/efficiency programme)

Append-only. Each ruling names its date, the record it answers and the reason.

## 2026-11-28 — O1 telemetry export design (`reports/o1-observability-export-design.md`)

Reviewed in full. Spot-checked at `ab347e962`: the rollback accrual runs after `endTransaction`
(`distributed-transaction-decision-protocol.js:604-608`), in-transaction reads are not timed
(`distributed-transaction-statement.js:229-250`), `noteMetadataRead` has no caller, the
write-phase producers disappeared with `1aea11baf`. Design accepted with these rulings.

1. **Fan-out (Q1): caller-side.** The route answers for its own node from memory only; the
   product-owned collection function asks each node and returns one typed entry per node. An
   on-node fan-out would ride the transport being measured and would turn "unreachable from
   node X" into "down".
2. **Owning epic (Q2): `developer-journey-and-measured-comparisons`, with an explicit
   `authorizes` amendment listing the exact telemetry paths.** Precedent: that epic already
   authorizes the narrowly listed `src` paths its measurement journey needed (the TRUNCATE
   support of `benchmark-cohort-preserving-dataset-reset`). The export exists to make
   measurement possible, the framework quests live there, and the programme then has one
   integration owner. `operation-integrity-and-reliable-formation` is another session's active
   coordination epic and is not used. Authority for the amendment: owner instruction of
   2026-11-28 ("If there are epics and quests where this work could comfortably live, then so
   much the better ... other than that please do as you see fit").
3. **Sealed fast-path guard (Q3): supersession finding in the new quest.** The closed quest
   and epic stay untouched (R21). The finding names the closed quest, the exact assertions
   that change, and why: they asserted the type of values that had no producer or a
   misleading name. The epic's own `doneWhen` (the guard at metric 0) must still measure 0
   after the change.
4. **Two sinks (Q4): one follow-up quest, opened as a recorded proposal when the export
   lands.** `metrics.partition.raft_propose` / `.sqlite` have a live consumer
   (`test/distributed/harness/performance-diagnostics.js`), so retiring them is a consumer
   migration and stays out of the export quest. It must not be left open-ended: the proposal
   is recorded in the same landing. The three caller-less modules (`pgwire-metrics.js`,
   `CommandMetrics`, `admin-trace-context.js`) are routed as a finding to the
   `code-navigability-and-mistake-resistance` owner (R17), not absorbed.
5. **Naming (Q5): rename.** `writeStatementsMs`/`writeStatementCount` and new
   `readStatementsMs`/`readStatementCount`. No alias for the old names.
6. **Memory and payload (Q6): about 3 MB per node accepted; row-key digests accepted.**
   Distinguishing "same row" from "same table" is one of the questions the framework must
   answer; no SQL text and no row values in the payload.

Additional rulings:

7. **One retention.** The new sample ring replaces `transactionBreakdownsById`,
   `lastTransactionBreakdown` and `getTransactionTelemetrySummary`. No second store and no
   compatibility accessor; their test and guard consumers move to the export.
8. **Split into two quests so the first lands early.**
   - `transaction-path-telemetry-export` (first): the surface (route, collection function),
     the shape (histogram owner, catalogue, availability states, cursor window), and the
     coordinator-side boundaries B2 (session FIFO wait by kind), B4 (operation run time,
     COMMIT sub-phases, read statements, rollback accounting), B5 (coordinator-to-participant
     request time, attempts and outcome by operation) and B8 (metadata persistence by purpose,
     readbacks). Removes `metadataReads`. Witnesses W1-W4, W7-W9 for the entries in scope,
     N1-N3, and the production-defaults probe.
   - `transaction-path-telemetry-participant-raft-wire` (second): B6 (participant handling),
     B7 (row-key waits and outcomes), B9 (Raft turn queue, proposals per turn, synced Ready by
     purpose, apply slice) and B1 (PG-wire receipt to execution). It adds entries to the same
     catalogue; no second shape.
9. **Dead partition write-phase fields.** `telemetry-unproduced-field-removal` (`class: fix`)
   removes `logAppendMs` and `sqliteRunMs` only (partition payload plus the harness
   `performance-diagnostics.js` consumer). `metadataReads` goes with ruling 8 because the first
   export quest rewrites that breakdown. The two quests then touch disjoint paths and run in
   parallel. Red baseline of the census probe: 2.

## 2026-11-28 — substrate for latency measurement (from `reports/lab-base-ab3-three-01.md`)

10. The three-host Wi-Fi lab is not a latency instrument (same build: 98/100 at night, product
    failure next morning; latency x2.5-4; round trips sampled). Lab latency work uses three
    nodes on one lab host, with deliberate `netem` delay when the network dependence is the
    question (verified possible with Docker access only). Multi-host numbers come from
    same-zone cloud VMs. Every trial records its measured round trip.

## 2026-11-28 — F1 framework design (`reports/f1-warm-session-design.md`)

Read sections 1-4, 8, 14, 15. Design accepted with these rulings. Findings F1-F8 stand as
verified by the designer; F1 (statement evidence lost) and F2 (reset method wrong for all
three systems) are defects of the existing campaign path.

11. **Reordered and re-cut quests** (the lab finding of ruling 10 changes the order: a valid
    substrate and visibility come before loop efficiency). All under
    `developer-journey-and-measured-comparisons`, one writer at a time on the shared harness files:
    1. `scenario-a-research-substrate` (first): research profile class with the admission and
       store barriers (D7); `--profile research` running one fresh deployment per run on the
       existing lifecycle; the single-host substrate (three nodes on one lab host, port block
       per node, load generator on the same host, declared and recorded); substrate descriptor
       and round-trip matrix per run (D9); the reported reset method for all three adapters
       (D6); per-statement timeline (D10); seed verification before warm-up (Q4); custody of
       retained statement evidence (Q10). Physical evidence: one research run on one lab host
       and one on three hosts.
    2. `scenario-a-warm-session-loop`: deployment groups, settle, stop rule, gate once per
       group, ten trials on one formation on the single-host substrate (D1-D5, D8), drift
       sentinel (Q12).
    3. `scenario-a-diagnostic-workload-profiles` (D12), including deliberate network delay as a
       declared factor on the single-host substrate.
    4. `scenario-a-trial-efficiency` (D11) with the GCP session bounds.
    5. `scenario-a-build-comparison-sessions` (D13).
12. **Q1 attach:** not in v1. A session is one controller process.
13. **Q2 quiescence:** consecutive trials run on the labelled, non-authoritative observations
    (all outcomes known, stable transaction-table census, verified reset, final reconciliation,
    history-key tripwire, drift sentinel). The product census `transaction-quiescence-census`
    is recorded as a proposal with the warm-loop quest and not started now.
14. **Q3 single-host identity: no synthetic host identity.** Declare the truth: one host,
    three nodes, the node's real host name, declared host count 1, as the development harness
    does for a one-machine cluster (`cluster-class-lifecycle-base.js:512-516`,
    `resolveProviderHostName`). If the product refuses a replication factor of three on one
    declared host, that is a finding to report, not something to work around. Research class
    only; any non-research plan refuses the substrate.
15. **Q4 seed gate:** verify before warm-up in the shared run owner (one path; an unverified
    seed is never measured).
16. **Q5 evidence on stop:** keep the storage directories after an unresolved or unreconciled
    stop, list them in the closure, and print the release command in the report.
17. **Q6 occupancy:** a single-host session holds one lab host for up to 120 minutes; a
    three-host session at most 60 minutes and never beside other lab work. Thermal gate before
    every trial.
18. **Q7, Q8 (build comparison):** decided when quest 5 starts; medians and per-block ratios
    first. If an interval is wanted the existing bootstrap estimator is consumed from its one
    owner, not copied.
19. **Q9 reset fix:** all three adapters, in quest 1.
20. **Q10 evidence loss:** repaired in quest 1 for every profile: retained statement files
    are brought into the campaign evidence beside the raw record, digest-verified, before the
    load-generator worktree is released; a missing file is a typed evidence failure. Research
    uses the same bound and the same mechanism (no second path); only the timeline is always
    inline. Finding for the owner of `physical-scenario-a-review-repair`: its retained record
    lost the statements of 26 attempts.
21. **Q11 gate:** no trial unless the semantic gate passed; `--storage-root` is mandatory for
    research.
22. **Q12 drift sentinel:** every session plan ends with a repeat of its first trial.

## 2026-11-28 — R1 commit path (`reports/r1-commit-path.md`)

Read in full. The step inventory and the formulas are accepted as the working model
(`9 + 2P` sequential consensus rounds per write transaction, `6 + 6P` proposals; read-only 3).

23. **First product change: remove two redundant progress writes** (R1 ranks 1 and 2): the
    ACTIVE participant row at first write to a table, and `status = PREPARED` on
    `sql_transactions`. new_order 19 -> 13 sequential rounds and 36 -> 30 proposals; payment
    17 -> 12 and 30 -> 25. Conditions before any source edit: a COMPLETE census of every reader
    of participant rows and of the PREPARED status (R1's census is incomplete for the admin
    snapshot summary and the classification tables), a seal check against both closed
    Scenario A quests and `architecture/postgres-wire.md`, the recovery argument per crash
    point written as a design note, and an independent design review. Quest
    `transaction-redundant-progress-writes` under a new successor epic (ruling 26).
24. **Rank 3 (answer at the end of the participant stage, settle afterwards) and rank 4
    (freeze beside PREPARE):** not started. Rank 3 creates work that outlives the client
    answer and needs an owned, bounded settlement and a quiescence answer; it waits for the
    measured breakdown. Ranks 5-11 change sealed contracts or the protocol: they go to the
    owner as a proposal with measurements, not into implementation.
25. **Contention:** the wait-then-abort belongs to `locking-read-authoritative-reservations`
    (its sealed policy is fail-fast). Recorded as a finding for that owner with the two
    single-path remedies of R1 5.3; no change is made beside that quest.
26. **Home for product latency changes:** a successor epic
    `scenario-a-measured-latency-and-efficiency` (`proof: certification`) to the two closed,
    deterministically proven Scenario A epics. Its acceptance is physical: before and after on
    a clean substrate through the research framework. Created with the first quest that needs
    it; the telemetry export stays under ruling 2.
27. **Measurement first where it is cheap:** the export quest (ruling 8) is the "first
    measurement" R1 asks for; its coordinator section must report metadata persistence by
    purpose as count and time, which tests R1's prediction that the mean per submission is
    close to one round.

## 2026-11-28 — G1 (first GCP session, agent report in the session transcript; evidence `gcp/g1/`)

28. **Result:** infrastructure proven (Cloud Build image `lagrange-bench/lagrange:ab347e962`,
    digest `sha256:4e6bbc0f...`, content `sha256:0aec1b9f...`; six e2-standard-4 VMs with a
    3 h provider lifetime; `--place` works on GCP), round trips 0.25-0.27 ms p50. The campaign
    ended `product-failure / readiness_exhausted` at `lagrange-system-tables`: 10 of 46 system
    partitions still at RF 1 after the 120-attempt cluster stage (`service_*` tables,
    `wasm_operations-p1`, `storage_reservations-p1`). No workload was measured. Hosts were
    idle (load 0.1-0.5 on 4 vCPU) and the network sub-millisecond, so formation was neither
    CPU- nor network-bound. End state verified by the lead: no VM, disk or firewall rule left.
    Spend about 0.35 USD.
29. **Routing:** cold formation not completing within the shared readiness bound on clean
    hardware is the open formation work of `operation-integrity-and-reliable-formation`
    (same laggards as its 2026-11-21 GCP baseline). Recorded here as a finding for that owner;
    not repaired or absorbed, and the readiness bound of the comparative contract is not
    touched.
30. **G1b:** one more GCP session, up to five recorded formation attempts on one VM set, node
    logs followed during formation, stop after two measured runs. Measurement with every
    attempt recorded, not retry-until-green.
31. **For the warm-session quest:** a research session records its formation time as a
    measured value and may declare its own formation wait in the frozen plan (one formation
    serves many trials); the comparative profiles keep the shared bound unchanged. Bounded
    node logs are collected on readiness exhaustion before teardown.

## 2026-11-28 — corrections

32. **G1b did not run.** The permission system refused the VM creation requested through the
    operations agent; nothing was created (verified: no `lagrange-perf` VM, disk or rule).
    A second GCP session needs the owner's own approval. Ruling 30 is suspended until then.
    Prepared inputs are in `gcp/g1b/`.
33. **Lead's error in the new_order fit.** The lead's "2.3 s + 0.11 s per line (n=38)" used
    only attempts whose statements were in the record; the campaign path loses the statements
    of the largest requests (design finding F1), so the twelve longest orders (11-15 lines)
    were silently excluded. All 50 committed attempts with `effectSummary.lineCount` give
    1.94 s + 0.149 s per line (R^2 0.12). Found by the operations agent, re-measured by the
    lead. `00-context.md` is corrected. Effect on R1's model: with a fixed part of 1.94 s and
    a client round trip of ~37 ms, the coordinator-table round fits ~49 ms for new_order
    against ~54 ms for payment, which closes most of the 25% gap R1 left unexplained.
    Lesson (rule 8 of the context, applied to the lead): a statistic over a record states
    which rows it could not use and why.

## 2026-11-28 — main is red on its own (found through T-A's blocked stage-1 commit)

34. **Verified on the clean reference checkout and in CI at `ab347e962` (merge of PR #239):**
    - pre-commit "decision boundaries (staged files)" exits 1 for ANY staged JavaScript file:
      one `participant_release_completion_contract` violation in
      `src/node/participant-release-client.js` (the structural audit
      `scripts/participant-release-completion-audit.js` no longer matches the file; last
      change to the file: `d4fd72d5b`, the helper-module consolidation of 2026-11-27);
    - CI `ci` run 46118876121, step "Structural regression ratchets": complexity ratchet
      1707/1591, 116 new and 21 worsened violations;
    - CI `tidb-scenario-a-retryable-conflict-contract` run 46118876151: 8 eslint errors in
      `scripts/checks/oltp-scenario-a-retryable-conflict-case-guard.js` (lines 155, 159);
    - `formation-health` failing on its last two scheduled runs.
    None is caused by this programme. Consequences: every ordinary commit fails its hook, so
    `solve land` cannot commit; publication to main is blocked by the red gate.
35. **Ruling for our work branches:** the stage-1 red-baseline commit uses the repository's
    documented WIP path (`LAGRANGE_SKIP_PRECOMMIT=1`, "unverified non-main WIP preservation")
    with the pre-existing red named in the commit body and the staged-file checks run on the
    implementer's own files; never for hiding a failure of our own; `--no-verify` stays
    forbidden. After the seal the candidate stays uncommitted for `solve land`; lab tests and
    preservation use `tools/snapshot.sh` (a commit object under `refs/snapshots/`, no HEAD or
    index movement). Rules file updated (section "ADDED 2026-11-28 11:40 CET").
36. **Not absorbed (R17, R23):** the reds belong to the work merged in PR #239. Landing our
    quests waits for a green hook; who repairs main is the owner's decision. Offered to the
    owner: the lead repairs the two small ones (the audit mismatch after an independent look
    at whether the audit or the file is right, and the 8 lint errors) as named red-main
    repairs, and leaves the complexity ratchet to its author.

## 2026-11-28 ~12:00 CET — owner decisions

37. **"please repair main"** (owner, verbatim). The lead owns the repair of the reds of
    ruling 34. Route: causal analysis first (`reports/main-red-causes.md`), then one named
    red-main repair per cause, each with a witness and an independent verification, published
    with `--fixes-red ab347e962...`. No baseline is raised.
38. **"continue to use gcp when neessary"** (owner, verbatim). Standing approval for GCP use
    by this programme when a test needs it, within the existing bounds (Class A, bounded
    lifetime, verified teardown, spend reported, lab first where the lab can answer).
    Ruling 30 (G1b) is active again.
39. T-A sealed at `6d79362f9` (probe 2, target 0); package assignment recorded; stage 2
    released.

## 2026-11-28 ~12:40 CET — T-C stage 1 rulings (research substrate)

40. **Single-host substrate = campaign-scoped Docker bridge network** (not host networking
    with port blocks): the combination the development harness already forms on one machine;
    standard ports per node; per-node `netem` delay possible later. Inter-node path recorded
    as `docker-bridge`. Supersedes the port-block wording of ruling 11 item 1.
41. **The three-host Wi-Fi run is not a seal condition** of `scenario-a-research-substrate`;
    the multi-host descriptor and round-trip matrix stay witnessed in process. Physical
    evidence: one research run on one lab host.
42. `scenario-a-research-substrate` sealed at `f93eafdc7` (probe 10, target 0); assignment
    recorded; stage 2 released. Added `real-product-campaign-cleanup.js` and
    `comparative-benchmark-fixtures.js` to the assignment (bridge network cleanup; reset-method
    fixture).

## 2026-11-28 ~13:00 CET — owner decision on substrates (supersedes rulings 10, 17, 40, 41)

43. **Owner, verbatim, two messages:** "no - any speed/efficieny tests need to be done on three
    separate hosts, not vms on the same hosts. Start with lab machines and then use gcp for
    final verification when problems sovled" and, minutes later, "There may be a use-case at
    the start for three virtual node on the same host, then using lacb mahcines (flaky network
    and all) repatedly, and then gcp as a final".
44. **The substrate ladder (binding):**
    1. `lab-single-host`: three nodes on one lab host (campaign-scoped Docker bridge). A first
       look only. No speed or efficiency claim stands on it alone; every report from it says so.
    2. `lab-multi-host`: three separate lab hosts, one node each, load generator on a fourth
       machine, run REPEATEDLY, with the household network as it is and its round trip
       recorded for every run. This is the working evidence for speed and efficiency.
    3. `gcp-same-zone`: final verification once the problems are solved; not exploration.
45. **Consequences.**
    - Ruling 41 is reversed: a completed three-host lab run is a seal condition again, beside
      the single-host run. `scenario-a-research-substrate` (sealed at `f93eafdc7`, single-host
      artifact only) is superseded by `scenario-a-research-records` (R09), which keeps the
      bridge substrate as rung 1 and requires both artifacts.
    - Because the lab network is flaky by decision, the framework makes the three-host rung
      usable by design rather than by luck: the round-trip matrix per run; many trials per
      formation (the warm-loop quest); build-against-build comparisons in alternating blocks
      so network drift hits both arms; and efficiency numbers that do not depend on the
      network (sequential consensus rounds, proposals, synced commits and CPU-seconds per
      committed transaction) reported beside latency.
    - Deliberate `netem` delay on the single-host rung stays possible as a first-look tool;
      it is not evidence.
    - Ruling 38 is narrowed: GCP is for final verification. The exploratory session G1b is
      wound down and torn down now (ruling 30 withdrawn).
    - Three lab hosts at once for these runs follows from the owner's instruction; bulk copies
      stay capped and no other lab work runs beside a three-host session.
## 46. scenario-a-research-substrate superseded; scenario-a-research-records sealed at 25e6a5935 (probe 12, target 0); assignment recorded; stage 2 released (2026-11-28 ~13:20 CET).

## 2026-11-28 ~13:50 CET — T-A verified

47. `telemetry-unproduced-field-removal`: independent review APPROVE (candidate digest
    `e5ff9910...`, diff sha256 `dd214d1a...`, snapshot `4c9e4c5e6`). Landing waits for the
    repair of main's commit hook (ruling 34). Residual, routed and NOT absorbed: the surviving
    write-phase fields still report 0 for a phase that did not occur on that path (leader rows:
    `forwardDeliverMs`; forwarded rows: `raftCommandDispatchMs`, `applyWriteMs`) and the
    harness takes those zeros into its series. Owner: the retirement of the
    `metrics.partition.*` log family that follows the telemetry export (rulings 4 and 8); the
    export's availability states are the systemic answer. The second export quest's brief
    must carry this.

## 2026-11-28 ~14:10 CET — T-B stage 1 rulings (telemetry export), quest sealed at `86d4d392b` (probe 9)

48. **D1** `distributed-transaction-recovery.js` joins the writable paths for the RECOVERY kind
    label at its two `runTransactionOperation` call sites only.
49. **D2** No route from the delivery owner to the coordinator is added. The query executor
    keeps its own telemetry section: histograms by operation at `executeOnPartition`, and a
    most-recent ring of request records keyed by the transaction identity the request already
    carries. The admin builder joins request records into coordinator samples by
    `transactionId` at read time; a sample whose records are gone or that carried no identity
    says so (`participantRequests: {state: 'unavailable', reason: EVICTED | NO_TRANSACTION_IDENTITY}`).
50. **D3** `bootIncarnation` is passed explicitly from its durable owner in
    `lagrange-runtime-startup.js` through the admin composition; never read from the admin
    cache. `src/lagrange-runtime-startup.js` joins the writable paths for that hand-off only.
51. **D4** ENLIST is not a kind: it has no production producer. `bindTransactionToPartition`
    is dead code: finding for `code-navigability-and-mistake-resistance`, not removed here.
52. **D5** The third W2 transaction (retry backoff, TRANSACTION_OUTCOME, readback) is confirmed.
53. **D6** Statement wording confirmed: samples carry the existing session and transaction
    identities; the join to client attempts belongs to the second export quest (PG-wire).
54. **D7** The closed fast-path epic's sealed guard measures 2 on main, not 0 (priority-1 since
    `49e9a4b75`, priority-5 since `1caf39d24`); it is run by no gate. Ruling 3 is corrected:
    after this quest the guard's tracer check passes against the new export and its other
    results are identical to the base (the same two failures with the same messages). The two
    pre-existing failures join the red-main repair list (ruling 37).
55. **D8** One purpose classifier. The caller names the purpose at every submission site; the
    after-the-fact inference from status is deleted. If the classifier in
    `sql-query-engine-transaction-persistence-methods.js` serves the elision logic, it is the
    one owner and telemetry consumes its result; the implementer reports which it is.
56. **D9** `getLastTransactionBreakdown` is removed with the other accessors (ruling 7).
    **D10** ROLLBACK sub-phases are enumerated like COMMIT (freeze, decision, rollback
    fan-out, settlement) with `rollbackUnattributedMs`. **D11** The sample `failure` field
    gets a witness (a failed PREPARE ending in ROLLBACK) or is not emitted. **D12** Module
    placement as chosen. **D13** The window identity is (`bootIncarnation`, `telemetryEpoch`);
    the epoch is a per-process counter taken when the coordinator's telemetry store is
    created, and a changed epoch is `INCOMPARABLE` exactly like a restart.
57. Commit attribution: an implementer names the model that actually wrote the commit.

## 2026-11-28 ~14:50 CET — T-C stage 2 accepted (guard 5: properties 1-7 met), rulings for stage 3

58. Custody stays one bound and one mechanism; the guard's evaluator resolves statements of a
    custody-retained request through the digest-verified custody file (a declared proof-input
    change, to be reviewed with the candidate).
59. Custody files live in the campaign evidence directory (`test-output/bench/<campaignId>/<runId>/`
    for comparative profiles, the session directory for research), never inside
    `data/tidb-comparison/`.
60. Each run records the timeline's measured overhead share; retained runs must be at or below
    0.001.
61. No compaction of code to fit a file-size limit: new validation moves to one new module
    consumed by the one validator; pre-existing lines are restored verbatim.
62. Two more reds on main found by T-C and added to the repair list:
    `test/scripts/lab-census-benchmark-evidence-custody.test.js` (R5) and
    `scripts/checks/lagrange-oltp-adapter-guard.js` (asserts an import the adapter no longer has).
63. Stage 3 released: single-host bridge substrate (research first look only), descriptor with
    the ladder, round-trip matrix, CLI substrate options, runbook text. The lead then runs the
    two physical research runs (one lab host; three lab hosts).

## 2026-11-28 ~14:40 CET — red-main repair 1 started

64. Causal analysis accepted (`reports/main-red-causes.md`): the commit-hook red is a real
    contract change (trace input added to the participant-release completion at `3ed2d6969`,
    its feed removed at `b14641752`), not a stale audit. Repair = case (ii): restore the
    sealed contract, remove the unfed trace; quest
    `participant-release-completion-contract-restoration` (class fix), worktree
    `.worktrees/main-red-repair-20261128`, implementer on Opus, stage 1 running. The audit and
    the sealed test are not changed.
65. Complexity ratchet: 137 identities in 82 files, all from PR #239 (attribution in
    `reports/main-red-causes-evidence/complexity-new-and-worsened-attribution.tsv`); planned
    after the corpus list is complete. Lint: two lines, after repair 1 lands.
    `formation-health` has failed with `schema_admission_blocked` since 2026-09-24 and is the
    formation owners' open work, not part of this repair.

## 2026-11-28 ~15:10 CET — red-main repair 1 sealed at `d7a1bd42f` (probe 1), stage 2 released

66. Redirect hop records are dropped (case ii): restoring a sealed contract is the repair; a
    contract revision admitting a decision-neutral trace is the participant-release owner's
    own quest. The unfed redirect groups leave the trace shape and the slow-release log.
    Finding owed to the owner of `physical-scenario-a-review-repair`: its planned timing
    overlay on those records cannot run.
67. `test/node/participant-release-fresh-create-completion.test.js` (witness of the sealed
    quest `participant-release-completion-owner`) was modified by `3ed2d6969` outside its
    seal and has been red on main since `b14641752` (6 of 7 failing). It is restored to its
    sealed form, not adapted.
68. `phase` is removed from `askParticipantRelease` once unfed; nothing unfed survives.

## 2026-11-28 ~15:40 CET — T-D design review (`reports/td-design-review.md`): approve-with-conditions

69. **Removal (a), the ACTIVE participant row, goes ahead** under the reviewer's conditions C1
    (a witnessed in-memory BEGIN gate the guard cannot be fooled about), C5 (supersession list)
    and C6 (nothing unfed survives), landing after the TX1 witnesses are repaired on main (L1,
    L2) and after the telemetry export (L3). new_order 19 -> 14 rounds, payment 17 -> 13.
70. **Removal (b), the `status = PREPARED` write, is deferred.** One round of nineteen, against
    turning a class of transaction-table faults from a prompt rollback into an unknown outcome
    held until the deadline. Precondition for revisiting: a refused decision write is retried
    idempotently or resolved by the same node (a pre-existing defect the reviewer measured;
    owner: TX1). Recorded as a proposal with the measurements; not implemented.
71. Findings routed, not absorbed: the live coordinator never retries a failed decision write
    (TX1 owner); every engine re-scans every cached `sql_transactions` row each second with no
    retention (TX1 owner / table-retention work); `es6-owner-safety` receipt binds a test file
    by a digest that has already diverged on main; the TX1 restart receipt fails its digest
    check on main.

## 2026-11-28 ~16:30 CET — T-D stage 0b accepted, NOT sealed yet

72. `transaction-redundant-progress-writes` re-drafted for removal (a) only at `e8620884c`:
    guard 3 on the unchanged tree (properties on purposes, no absolute totals), 0 under the
    retained (a)-only simulation, 2 under the defective variant that drops the in-memory BEGIN
    gate. C1 witnessed with a real participant session; C5 list complete with a 139-file
    light-cone run under the preload (no result changes beyond the listed tests; 35 failures
    identical on main); C6 lists what is deleted, including paths in `src/workflow/` and
    `src/partition/managed-workflow-record-coordinator.js`.
73. The quest is sealed only after the telemetry export has landed and this baseline has been
    merged onto it and re-measured (landing condition L3), so that the seal does not have to be
    superseded when the telemetry fixture changes the witnesses' reads. Until then the
    implementer is idle on this track. Epic `scenario-a-measured-latency-and-efficiency` is
    created at that seal.
74. Widening left for that seal: the pre-existing callerless participant-persistence helpers
    (`persistParticipants`, `persistParticipantState`, callerless since `1b052783c`) are
    removed in the same quest (nothing unfed survives), with their paths in the assignment.
    Finding routed: on main the fast-path test file crashes Node's test runner at its
    depcruise witness (`Unable to deserialize cloned data`).

## 2026-11-28 ~16:20 CET — the size of the red main (measured), and the landing mechanics

75. Measured at `ab347e962`: corpus ~230 failing test files of ~2,840; eslint 215 errors in 68
    `src` files; literals 308 new findings; complexity 116 new and 21 worsened in 82 files;
    decision boundaries 10 violations in 7 files; the fast-path epic's sealed guard at 2; two
    TX1 recovery witnesses red; two receipts with stale digest bindings.
76. `solve land` runs the commit hook on staged files as a whole and `npm test` over the
    change cone, so no source change can land while the cone holds pre-existing reds.
    Proposed to the owner (awaiting answer): one "main green" unit integrating verified
    repairs in one tree, static repairs first, test repairs by cluster, complexity by
    subsystem, one gate run on the lab on the exact head, published with `--fixes-red`.
    Asked: whether another session is repairing or still merging into main, and whether to
    enable required status checks on main.

## 2026-11-28 ~17:45 CET — single-host first look: the product never becomes ready (measured)

77. Two research runs on adam-laptop with three nodes on a campaign bridge, real shared host
    name, declared host count 1 (`bench-research-single-0001`, `-0002`; harness snapshot
    `b506201c8`; records in the run worktree `test-output/research-sessions/`, node logs in
    `lab/research-runs/single-0002-node-logs/`): both `readiness_exhausted`, seed and joiners
    `DEGRADED` with `PRIORITY_CONTROL_PLANE_RECOVERY_PENDING` for the whole 214 s. Seed trace:
    `decision: skip, reason: no-deficit`, `eligibleVoterHostCount: 1`,
    `prioritySpreadPending: true`, `priorityRecoveryReasonCodes: [priority_partitions_not_spread]`,
    every partition a single replica on the seed. The planner (host-based voter target of 1)
    and the readiness contract (priority partitions must be spread) disagree on a one-host
    deployment; the cluster neither becomes ready nor refuses with a typed reason.
78. The harness side worked end to end (bridge network, addresses, descriptor with the
    first-look marking, typed failure, complete cleanup). Ruling 14 ("declare the truth: one
    host") was based on a code reading that missed the readiness contract; it does not yield a
    working first look.
79. Put to the owner: synthetic host identities for the one-host first look (recorded as
    synthetic, research class only, never evidence), or drop the rung until the product
    defines a one-host cluster. Either way `scenario-a-research-records` (sealed at
    `25e6a5935`, statement says "declared truthfully") is superseded again; the implemented
    code carries over. The three-host run is unaffected.
80. Product finding routed, not absorbed (owner: formation and readiness,
    `operation-integrity-and-reliable-formation`): a one-host deployment hangs in DEGRADED
    instead of being ready at its achievable replication or refusing explicitly (R07, R11).

## 2026-11-28 ~17:30 CET — complete static gate of main (fail-slow, `lab/main-static-ab347e962/`)

81. 9 of 36 audits fail: `lint` 1245 errors in 136 files (max-len 420, quotes 303, indent 255,
    brace-style 80, block-spacing 80, comma-dangle 44, curly 19, arrow-parens 19, no-undef 14,
    others 23); `lint:scripts` 10; `test:unused:ratchet` 23 new unused exports; `test:deps` 122
    errors of one dependency rule; `audit:file-size` (source 25 vs 21, tests 31 vs 21);
    `test:complexity` (116 new, 21 worsened; cognitive 155 vs 143); `test:metrics`;
    `audit:guidelines` (literals 308 new, decision boundaries 10, silent catch 5, ambient
    intrinsics 34, navigability 46); `audit:source-owner-index` (stale generated index).
82. Repair S1 (lint, formatting only, proof by syntax-tree equality with
    `tools/ast-equal.mjs`) started on Sonnet in `.worktrees/main-green-lint-20261128`.

## 2026-11-28 ~18:00 CET — owner decision on the one-host first look

83. Owner, verbatim: "A one-host cluster can only ever be a very transient period or a
    research/test artifact, so synhtetic identities are OK". The first-look substrate declares
    one distinct synthetic host id per node (declared host count 3), derived from the campaign
    id and node index, recorded as synthetic beside the observed machine name, research class
    and `evidenceUse: first-look` only. Everywhere else a node's host identity stays the
    observed machine name. Supersedes ruling 14 and the single-host part of ruling 40.
84. `scenario-a-research-records` is superseded by `scenario-a-research-substrate-ladder`
    (the sealed statement said "declared truthfully"); T-C prepares the successor's red
    baseline, the implemented code carries over.

## 2026-11-28 ~18:30 CET — owner decisions on required checks and the repair route

85. Owner, verbatim: "1. hold until changes, 2. do whatever you think is most efficient".
    (1) Required status checks on main are enabled only after the nightly `formation-health`
    trend record no longer needs a direct push to main; that workflow change is a repair item
    of this unit. (2) The red-main repair route is the lead's choice.
86. **Route chosen:** one integration branch `fixes/main-green-20261128` (worktree
    `.worktrees/main-green-integration-20261128`). Each repair is developed in its own
    worktree, proven there (its own checks, lab tests compared with the corpus of main,
    syntax-tree equality for formatting-only repairs), reviewed by an independent agent, and
    then committed to the integration branch by the lead. One umbrella quest
    `main-green-after-pr239` (class fix) carries the unit's record: every repair as an attempt
    with its verifier's verdict, and a receipt for the final proof (complete static gate, full
    corpus on the lab on the exact head, CI green on the pull request). It is the only thing
    landed through `solve land`, at the end, when its cone is green. The sealed repair quest
    `participant-release-completion-contract-restoration` is integrated by commit and closed
    as superseded by the umbrella record. Publication: pull request to main with the red-main
    attribution; required checks enabled after the merge and the trend-push change.
87. Corpus of main complete: 2844 files, 2602 pass, 242 fail (236 assertion failures, 6 time
    budget); 155 distinct first-failure texts. Triage in three read-only batches on Opus
    (A: rebalancer, convergence, control-plane and others, 110 files; B: query, partition,
    raft, cdc, 84; C: integration, scripts and others, 48) -> `reports/main-red-triage-*.md`.

## 2026-11-28 — formation within the shared bound: 1 of 4 on this build today

88. Formations of product `1b021c220`/main today: lab three hosts 07:30 UTC ready (run then
    failed in the workload); GCP 07:45 UTC `readiness_exhausted` (10 of 46 system partitions
    at RF 1); lab three hosts 09:56 UTC `readiness_exhausted` (`under_replicated_partitions`,
    deadline 240 s expired; `bench-research-three-0001`); plus the retained success of the
    evening before. The one-host runs are a separate cause (ruling 77). The harness behaved
    correctly each time; each failure left no node logs and no network measurement.
89. Speed and efficiency cannot be measured while formation within 240 s is a coin toss.
    For research runs the formation time is a measurement, not a gate: the research plan
    declares its formation wait (pulled forward from ruling 31 into the ladder quest as a
    recorded widening), records the round trip at deployment even when setup fails, and
    collects bounded node logs before teardown. The comparative contract's 240 s bound is not
    touched; cold formation not meeting it is the open formation work
    (`operation-integrity-and-reliable-formation`), now without an active owner besides the
    lead (owner, 2026-11-28: "you are the only agent running right now"). It is queued behind
    the red-main repair and reported to the owner as a blocker for final verification.
90. S1 lint: 1255 -> 7 errors, tree equality reproduced by the lead (SAME 104, DIFFERENT 32:
    21 normalise under curly/one-var, 11 reviewed edits); sent back for structure-aware
    wrapping and the seven class C rulings (one accepted log-value change).
91. S9 trend record: option (a) approved (ruling in `lab/s9-trend-push/analysis.md`).

## 2026-11-28 — candidates at verification

92. R-1 (release completion): the diagnostic-observation file is out of the candidate (my
    ruling 2 of that repair had widened it needlessly). Final snapshot
    `06195126c3efdffb9993548c034adc3424421790`, `git diff` sha256 `9e517e3f...570a`, probe 0,
    attempt recorded; independent verifier launched. Leftovers of the diagnostic file (module
    `WeakMap`, private duplicate of the answer fields, alias export, 6 literals) are carried
    into the navigability and literals repairs (`evidence/dropped-diagnostics.md`).
93. T-B (telemetry export): stage 3 done, snapshot `2e9389f791b6988dbd9f05ee08f8db75f372b6fe`,
    `git diff` sha256 `a1270363...3a7f`, probe 0 (seal 9), attempt recorded; independent
    verifier launched with eleven attack items (production unchanged, typed absence on
    recovery, bounds, the route, deletions against seals, proof inputs changed after the seal,
    the one lab failure not red on main).
94. S9 (trend record): stage 2 snapshot `96ba752b76d5c860c6c224b8b91ee939fc341b69`. Sent back
    for one fix: the budget row shows an unavailable trend as a typed state with its reason,
    counted unmet, never as a measured 0. Literals baseline stays untouched (17 stale
    allowances removed by the literals repair). The lead seeds the data branch immediately
    before the merge and reconciles any row the old workflow appended in between (nightly
    cron 03:17 UTC). Unproven until the first scheduled run: the second checkout on the
    self-hosted runner, the token push to the data branch, the retry.
95. Integration order on `fixes/main-green-20261128`: R-1 first (it unblocks the commit hook's
    decision-boundary step for every later commit), then S9, S1 (lint; classes A and B are
    re-applied on the merged tree with the retained recipe), S2, S3, then the remaining static
    repairs and the test repairs per triage root cause. Generated metadata (`test/shards/*`,
    inventories) is regenerated once per integration commit by the hook's generators, never
    hand-merged.

## 2026-11-28 — dependency rule, lint, research runs

96. S3 (dependency rule, 122 errors): accepted analysis (`lab/s3-deps-rule/`): three new
    imports, none a determinism defect (A: a re-export in `system-table-schemas-constants.js`
    pulls SQL generators into decision closures; B: the frozen enum `CREATE_ADMISSION_STATE`
    lives in a stateful owner and drags 130 modules into the admission command's closure;
    D: `raft-rs-snapshot-witness.js` imports a partition-layer prune). Rulings: no re-export
    at an old location, every importer follows; A remove the re-export (23 test imports);
    B move the enum to a leaf constants module (7 src, 12 test importers); D1 the production
    caller passes the prune in as a REQUIRED argument. S3b: the leftover re-export of
    `PARTITION_WRITE_LEADERSHIP_REFUSAL` from `partition-write-kernel.js` (60 importers) goes,
    as a re-runnable codemod. The config is not changed.
97. Findings for the `es6-owner-safety` owner (recorded by the implementer in
    `lab/s3-deps-rule/findings-for-rule-owner.md`): the rule's builtin clause can never match
    (`includeOnly` drops core modules; the protected store reaches `node:fs` and
    `node:perf_hooks` unreported); this rule bans all of `src/query/` while its sibling
    certifies four `src/query/` modules as pure. Gate gap: neither the commit hook nor `solve`
    runs the dependency check; CI runs `test:static` only on main pushes under
    `continue-on-error: true` (`.github/workflows/ci.yml:244-261`), so a static red can never
    fail CI. To be closed in the umbrella unit: static blocking once main is green.
98. S1 (lint): 1255 -> 0, snapshot `a30f73bb4345d145218dbfe4eecc0a5137a22316`, `git diff`
    sha256 `cd00c99f...d65c`; tree equality reproduced by the lead (SAME 94, DIFFERENT 42 =
    25 normalised + 17 class C); wrapping redone by structure and sampled by the lead;
    independent verifier launched (Opus). The layout recipe is re-applied on the merged tree.
99. T-C stage 3c done: snapshot `b9cb93ad8b9365548788dbea2f2ff0a3ee975996`, guard 2 (only the
    two retained runs unmet), `git diff` sha256 `c56338a4...251b`; research additions in
    (declared formation wait, round trip at deployment, node logs on a failed formation).
    Physical runs from the clean checkout `oltp-research-run-b9cb93ad8`: first look
    `bench-research-single-0003` on tv-dator (started 10:16 UTC, wait 900 s), then
    `bench-research-three-0002` on three hosts with the controller as load generator.
100. Static repairs are assigned per FILE, not per rule, from here on: the commit hook checks
    whole files, so a file is committable only when clean under every staged-file check.
    A census (`reports/main-red-static-matrix.md`, in progress) lists every file's findings
    under all rules and proposes file-disjoint batches; lint layout is the exception (applied
    mechanically last).

## 2026-11-28 — decision boundaries, static batches, first look forms

101. S2 (decision boundaries, 8 violations in 6 files): analysis accepted
     (`lab/s2-decision-boundaries/`): 5 are misreads of a name-based check, 3 real in shape,
     none needs a behaviour change to clear. Stage 2 rulings: implement as proposed; the
     stop-reason vocabulary defined once in `replica-placement-owner-constants.js` (five
     writers); V7 (`readRetryRow`): the typed outcome is consumed by the callers and the
     leadership re-derivation removed IF a verified trigger starts schema-job recovery when a
     node becomes recovery leader, otherwise the neutral form and finding F4 stays; F1 (two
     algorithms for the latest membership publication row): unified through the one scan if a
     property test shows them equal including ties, otherwise a product finding. S2 owns its
     files completely (all staged-file checks); behaviour-level findings (navigability F2: a
     cache without `getAll` read as an empty inventory; F3: mirror-custody family read from
     two roots) come back as designs for a ruling.
102. Static census `reports/main-red-static-matrix.md`: all known totals reproduced; 353 files
     with findings, 189 with a repair-relevant one; 14 file-disjoint batches B01-B14 (166
     files, 567 findings), 23 files wait for R-1/S2/S3/T-A/T-B/T-C. Brief
     `briefs/sb-static-batch.md`. Stage-1 plans (read-only) launched for B01-B11 (Opus;
     Sonnet for B09 and B11); B12, B13, B14 wait for a free agent slot (session limit 20).
     Stage 2 starts on worktrees cut from the integration head once R-1 and S1 are on it, so
     each batch can be proven with the real commit hook on its files.
103. First look `bench-research-single-0004` (tv-dator, snapshot `b9cb93ad8`, synthetic host
     identities): the cluster FORMED for the first time on one host (run ended 189 s after
     start) and the harness then failed with `endpoint_unbound` (the endpoint ownership probe
     does not see a listener inside a bridge-network container) and left no raw record.
     Both are T-C defects: stage 3d (one binding method correct for both layouts; a research
     run that started containers always leaves its record). The implementer may run first
     looks on tv-dator itself within stated bounds; three-host and GCP runs stay the lead's.
104. Three-host research run `bench-research-three-0002` started 10:3x UTC from `b9cb93ad8`
     with a 900 s formation wait (controller as load generator).
105. Lab hygiene finding: pushing to adam-laptop's checkout printed `fatal: bad object
     worktrees/e166d877a64a-.../HEAD; failed to run repack` (a stale worktree entry breaks
     auto-gc there). The push succeeded; to be cleaned with `git worktree prune` on that host
     after checking no run uses it.

## 2026-11-28 — R-1 verified; batch rulings

106. R-1 independently verified: APPROVE with four record conditions, no source change
     (verifier outputs `/tmp/claude-1000/r1-verify-*`; differential of base and candidate
     client over 6000 seeded scenarios: 0 mismatches; constants folded back: only the intended
     tree differences remain; sealed test 13/13, witness 7/7; lab failing-subtest sets equal
     to main's). Corrections to my own record: the audit was revised three times after its
     seal (`d38fef56e` recorded supersession, `b0dd82398` no verification, `064ca02df`
     approved); the candidate restores conformance to the audit AS IT STANDS ON MAIN and the
     state before `3ed2d6969`, not the sealed landing; `main-red-causes.md:62` wrongly says
     the audit was "introduced by" the two later commits. Implementer applies conditions
     C1-C4 (evidence files only); then R-1 is the first commit on `fixes/main-green-20261128`.
     Findings carried: empty `hops: {}` now indistinguishable from "no hop" (F5); residual
     recording inside the delivery-classifying block of `askParticipantRelease` (F6, owner:
     participant-release; B05 takes the diagnostic file); third writer of the CREATE worker
     record with raw literals in `replica-handler-create-admission-methods.js` (F3, to the
     batch owning that file); `PARTICIPANT_CUTOVER_PHASE` read only by a test label (F7).
107. B11 (test harness): plan accepted; 27 ambient-intrinsics findings NEUTRAL, 11 of 12
     file-size rows are a matrix artefact (off-by-one line count; correction added to the
     batch brief and sent to the other batches). `bufferIndexOf` joins the shared captured-
     intrinsics owner; characterization test for the revision-source module; split of the
     cohort reset test only. Stage 2 running on `main-green-b11-20261128` (no overlap with
     S1 or T-C).
108. B09 (diagnostics): plan accepted (`lab/static-batches/B09/plan.md`); 30 NEUTRAL, 2
     matrix artefacts, 1 BEHAVIOUR: `effectiveCpuCores` turns ANY failure into NULL in the
     persisted `nodes.effective_cpu_cores`. Ruling: a typed result (`{cores}` or
     `{refusal: reason}`), expected errno-coded filesystem errors become refusals, the sampler
     maps a refusal to NULL explicitly. Unexpected errors: propagate ONLY if the heartbeat
     path already isolates a throwing sampler behind a logging boundary (the implementer
     establishes this with path:line); otherwise a typed refusal naming the error plus one
     error-level log, no rethrow, and the missing isolation is a finding. `columns.js` is
     assigned to B09 for its six keys (B10 adds its own keys afterwards);
     `test/diagnostics/resource-diagnostics-sampler.test.js` assigned to B09. Extra, assigned
     to B09: `src/node/node-host-statistics-sampler.js:17` reads `STRING.ENCODING_UTF8`,
     which does not exist (works only by Buffer coercion): repaired with the existing
     `FILE_TEXT.ENCODING_UTF8` and a test. Stage 2 waits for the integration head (the sampler
     file is in the lint set).

## 2026-11-28 — triage B; three-host run with declared formation wait

109. Triage B (84 failing files; `reports/main-red-triage-B.{json,md}`): FIXTURE_STALE 47,
     witnesses of sealed quests 14, UNKNOWN 13, guards 4, unrecorded contract changes 3,
     witnesses committed red on purpose 2, product regression 1 (+2 among the witnesses).
     CORRECTION of my causal report: 40 of the 84 were red BEFORE PR #239: `e26459fe3`
     (2026-11-25, pushed directly to main) made the system cache require `find()` (22 files)
     and the control-plane gateway require `readRows()/submitMutation()` and left the tests'
     hand-rolled doubles behind. Main has been red on tests since at least that commit;
     reverting the PR would not have made it green.
     Unrecorded contract changes to be investigated against the prior contract before any
     ruling: int64 text above 2^53 as a scoped primary key changing FOR UPDATE conflict scope
     (`73b69d72a`; the open locking-read quest binds the test by digest and the digest still
     matches, so the product moved); duplicate participant ACK with an advanced checkpoint now
     merged (`73b69d72a`); deferred non-priority SERVICES write now also tries the follower
     (`a79fcc767`, inferred).
110. `bench-research-three-0002` (three lab hosts, snapshot `b9cb93ad8`, 10:21:30-10:31:56Z):
     formed after 282.7 s (the shared 240 s bound would have refused it; the declared wait
     let the run continue); node logs and formation time recorded. Semantic gate incomplete:
     (a) `new-order-contention` errored: a `new_order` write found NO LEADER for 10.2 s on
     the `stock` partition (`partition_write_not_leader`, participant group
     `replace-replica-...`), about three minutes AFTER the cluster reported ready: the product
     reports ready while replica replacement of user-table partitions is still running, and
     a write in that window fails with XX000; (b) `durability` refused by the harness with
     `storage_continuity_invalid` because `retainedObligations` was empty although
     continuity was `preserved` (to T-C to establish the cause). Investigation brief
     `briefs/i1-three-0002-investigation.md` (formation timeline and pacing, operations after
     ready, the no-leader window, prior occurrences) waits for a free agent slot.
111. Formed within 240 s today: 1 of 5 multi-host formations of this build (07:30 lab yes;
     07:45 GCP no; 09:56 lab no; 10:22 lab at 283 s no). The first look on one host with
     synthetic identities formed in under about 3 minutes.

## 2026-11-28 — triage A; R-1 integrated; formation is slow on one host too

112. Triage A (110 failing files; `reports/main-red-triage-A.{json,md}`): 66 were red at the
     base `e26459fe3` (a retained full corpus run at `4d86f0152`, 2026-11-24, in
     `lagrange-takeover-20261121/lab/merger-3/`, already shows 49 of them red), 37 introduced
     by PR #239, 7 undetermined. Largest causes: RC01 copy limits need an attached placement
     owner (25 files, one fixture `test/rebalancer/placement-bound-coordinator-fixture.js`);
     RC25 pre-PR takeover groups (23, undetermined since the takeover); RC02 placement
     admission fixtures never migrated (9, four fixtures); RC06 CREATING needs a durable first
     grant (8; four are receipts of a solved quest: supersession ruling needed); RC05 PRODUCT:
     `performance.now()` inside a synced store transaction breaks the deterministic simulator
     (8 formation simulation files, `5f716a26d`); RC03 `systemCache.find()` (5).
     Product regressions: RC10 a call to the undefined `clearRetainedRepairTimer` on a
     production path (`b14641752`); RC15 step SUPERSEDED maps to a status not in
     `ReplicaStatus`; RC16 the formation performance rewrite of `canonical-json-data.js`
     lost the prototype-pollution hardening (`27c633a37`); RC26 a request-shape refusal reuses
     the bytes code (handed over 2026-11-21, never landed). Unrecorded contract changes:
     RC11 node stats timestamp, RC12 Call Cell usability predicate. RC14: four DT6 self-move
     hold witnesses now show a self-move sent while an incumbent is in flight (possible
     safety regression, needs a bisect).
113. R-1 conditions C1-C4 applied (evidence only; source diff sha256 unchanged); four
     findings and the verification (verifier subagent, approve) recorded in the quest log;
     final snapshot `4948aba2e717d8a7387d696fce7c2ca85664a198`; staged on
     `fixes/main-green-20261128` and committed through the REAL commit hook (log
     `lab/integration/r1-commit.log`).
114. First look `bench-research-single-0005` (one host, synthetic identities, snapshot
     `e3532d835`): formation ready after 163.9 s, recorded; the harness then failed again at
     endpoint binding (second fix with the implementer). With no network between the nodes
     formation still takes two thirds of the 240 s bound: something in the product paces it.
     Same image as every run since 2026-11-27 night (`9003d484...`, product bytes
     `1b021c220`): 212 s, 261 s, not ready at 240 s, 283 s on three lab hosts. Answered to the
     owner; investigation I1 launched with the one-host run as the control and the owner's
     question (designed cadence or stall; did pacing change in `e26459fe3..ab347e962`).
115. B12 (scripts): plan accepted; 40 NEUTRAL literals. Guard: one frozen table for
     BEGIN/COMMIT/ROLLBACK used at EVERY occurrence in the file (not only the 12 new ones),
     two message constants; the guard is run by three CI workflows, pinned by nothing, and
     passes on main (the CI red on it is eslint only). Smoke consumer: local constants (it
     runs standalone against the packed tarball), the two lines pinned by
     `test/scripts/release-npm-package.test.js:253-254` stay byte-identical. Stage 2 waits
     for the integration head (both files are in the lint set).

## 2026-11-28 ~10:55 UTC — owner: why were no changes under test? Re-sequencing

116. Owner (verbatim): "why were new runs made with the same image instead of using the
     changes that were supposed ot be tested? That sounds very strange". Answered: today's
     runs tested the baseline of the current build and the new harness (test code from a
     checkout); no product speed change has been built: the one designed (T-D removal (a))
     has a reviewed design and red witnesses but no implementation, because the lead queued
     it behind the telemetry export and then the main repair. That sequencing was wrong for
     "find improvements quickly".
117. Re-sequencing (lead, supersedes the "seal T-D after T-B lands" part of ruling 72): T-D
     removal (a) is sealed and implemented NOW and measured as an experiment build against
     the baseline image, interleaved on the same hosts; landing conditions L1-L3 still govern
     landing. T-D implementer drafts the epic `scenario-a-measured-latency-and-efficiency`
     with a deterministic budget guard (sequential consensus rounds and proposals per
     transaction shape) as a WIP baseline commit; the lead seals; implementation follows;
     the lead builds the experiment image from the first green snapshot.
118. Found on all three lab hosts: 21 images of the merged branch from 2026-11-26 19:15 to
     2026-11-27 23:22 (`lagrange:review-<sha>`), the current one included. Formation series
     `lab/formation-series-01/` (script `tools/formation-series.sh`): one host (adam-laptop),
     first look with synthetic identities, five builds (c53f7d44, ec7bdec6, 5e1e9260 dev,
     49e9a4b7 dev, 1b021c22 current), three rounds round-robin, formation wait 900 s, harness
     snapshot `e3532d835`; each run records `formation.readyAfterMs`. Purpose: the owner's
     question whether formation got slower with later work on the branch. No pre-merge image
     exists on the hosts; a build of `e26459fe3` is the follow-up if the series is flat.
     Image content identity = sha256 of `JSON.stringify(RootFS.Layers)`
     (`real-product-identity.js:163-166`); version labels differ (`0.4.2` or `dev`).

## 2026-11-28 ~11:15 UTC — lab cleanup (owner rule), identity gate, batch rulings, triage C

119. Owner (verbatim): "please make sure that lab work cleans up after each lab host run so
     the disk does not run out on them (maybe save latest two artefacts and logs or s)" and
     "adams laptop uses a mounted disk for lab work /mnt/old/lab". Done: `tools/lab-cleanup.sh`
     (under the machine lock, non-blocking; keeps the newest two benchmark worktrees, campaign
     storage dirs and pushed harness branches; removes leaked test temp dirs, dangling images,
     unused volumes, old build cache, stale git worktree registrations; tagged product images
     only with `--prune-images`); `tools/focused.mjs` runs it on all three hosts after every
     lab test run; rule added to `briefs/01-implementer-rules.md`. Applied on adams-gamla
     with image pruning (kept baseline `9003d484` and `review-49e9a4b75`): 38 G -> 46 G free.
     tv-dator (355 G free) keeps the archive of all 35 `lagrange:review-*` images; every tag
     removed from adams-gamla is present there. Measured: adam-laptop root disk 7.2 G free
     (30 G disk), its lab disk `/mnt/old` 30 G free (93 % used); repo checkout and docker root
     are on `/mnt/old/lab`, but the campaign storage root `/var/tmp/lagrange-scenario-a-storage`
     and `~/.lab` are on the root disk: storage root to be moved to `/mnt/old/lab`.
     Not touched (not this programme's; listed for the owner): `/var/tmp/lagrange-bench-storage`
     (1.8 G adams-gamla), `/var/tmp/lagrange-registry-smoke-*` (957 M on two hosts),
     `~/lagrange-proof` (5.1 G adams-gamla), `/tmp/run9.bundle`.
     My mistake recorded: a `du` over `/mnt/old/*` on adam-laptop stalled and was killed; no
     whole-disk scans on lab hosts (rule added).
120. The formation series over older builds cannot run yet: the harness refuses any image whose
     booted source fingerprint differs from the harness checkout's (`identity_unverified`).
     The same gate would refuse the T-D experiment image. T-C addition, research only:
     `--product-commit <sha>` so the expected identity is computed from the declared product
     commit with the existing fingerprint owner; the booted fingerprint must still match it
     exactly. This is now T-C's first priority; the series moves to tv-dator (image archive).
     `lab/formation-series-01/` holds two refused runs (c53f7d44, ec7bdec6) and a third in
     flight when the loop was stopped.
121. R-1 is on the integration branch: `779367e5d` (`fixes/main-green-20261128`), committed
     through the real commit hook (exit 0).
122. Triage C (48 files; `reports/main-red-triage-C.{json,md}`): 39 red at the merge base (16
     re-run there), 9 from PR #239 (the four release-completion files, navigability,
     state-read lint, `test:deps`, `cdc-bootstrap-control-plane-pressure`, the PR's own witness
     `pgwire-schema-owner-loss`). No product regression established; none of the time-budget
     failures is host speed (fixed 30 s retry bounds after a stale fake). 33 files share one
     pattern: commits of 2026-11-19..25 tightened ports and deleted fallbacks and migrated only
     the tests in their own commit. Unrecorded contract changes: recovery skips fully terminal
     transactions (`2dc164a9b`; TX1 M1 witness), role CAS leaves `raft_role` null on a
     real-component witness (`d48c6a890`, may be a product regression), the dispatch census
     structure (three commits, one of the open quest `strict-operation-outcomes`).
     All three batches together: 242 files; about 145 red before PR #239.
123. B13 (integration tests): plan accepted, 15 NEUTRAL (12 complexity by verbatim extraction,
     3 eslint already cleared by S1); stage 2 from the integration head after S1.
124. B06 (transport): route D approved: delete `src/transport/message-router-socket-evidence.js`
     (four WIP commits of 2026-11-26; fed on every frame from seven production call sites,
     read only by two failure-path log lines and four tests; the only transport -> rebalancer
     import edge; duplicates the delivery-source derivation) with its feeds; the five touched
     transport files return to syntax-tree equality with `e26459fe3`; base form of the
     quarantine WARN. Per-peer transport counters as a product export go to the second
     telemetry export quest. C5 (`isOrdinaryHeartbeat` catch returning a default) approved as
     designed (classification before any batch state change, no catch; red witness first).
     Assigned to B06: the four other transport src files and the five tests it named.
125. B02 (mirror custody): approved with conditions. B1 delete `hasObsoleteMirrorCustodyField`
     and its refusals (the fields existed for six hours on the branch): after the deletion a
     record carrying such a field must still be refused by the decoder as malformed (witness),
     never accepted silently. Retention barrier: explicit null test (MISREAD recorded). O3
     (module `WeakMap` of pending-commit digests becomes a partition-service field): approved,
     after T-A's candidate is on the integration branch. Test split approved. Shared constants
     FIRST, by B02, as an early separate snapshot the lead integrates before other batches
     start: `WORKFLOW_FAMILY` moved unchanged to `partition-constants.js` with every importer
     following (B04's private duplicate retired) and ONE constant for `splitDescriptorIntent`
     in the split-descriptor command's constants owner, consumed by all ten src files.

## 2026-11-28 ~11:45 UTC — investigation I1, verifier verdicts, T-D sealed, batch rulings

126. I1 (`reports/three-0002-formation-and-no-leader.md`). CORRECTIONS of what the lead told
     the owner: (a) the no-leader write was NOT a replica replacement (every placed replica
     group is named `replace-replica-<digest>`, `partition-placement-admission-identity.js:
     12,50-53`); the leader on tv-dator lost its links (Wi-Fi episode 10:28:08-10:29:20),
     stepped down without a quorum at 10:28:31 and was re-elected at 10:28:42 (11.3 s);
     (b) `formation.readyAfterMs` was inflated by the harness: the at-deployment ping matrix
     (7 pairs x 20 pings, sequential, 138 s) runs before readiness polling. Product formation
     from node logs: about 126 s on one host, about 255 s on three Wi-Fi hosts.
     Pacing: an ordered, nearly serial up-replication walk (46 partitions x ADD, ADD,
     GROWTH_PROMOTE = 135 operations, about 68/min on one host, mostly one in flight); Wi-Fi
     doubles each step; occasional shared stalls of 10-15 s in the replica-release stage.
     PR #239 added an adaptive (AIMD) limit on concurrent replica copies (`6ef0c4e8f`,
     `replica-placement-adaptive-budget.js`) and 12 tuning commits; an earlier build
     `b1e097b09` is recorded at 185 s on GCP and 103-111 s on one host (other harness):
     a slowdown inside the PR is plausible, unproven. NEW PRODUCT DEFECT: a not-leader write
     refusal (`partition_write_not_leader`, retryable in the write kernel) reaches the PG-wire
     client as XX000 instead of a retryable class (`pgwire-result-mapper.js:143-170,195-220`).
     Settle condition proposed for measurement windows: 0 under-replicated partitions, 0
     active replica operations, stable leaders over two polls >= 15 s apart, after dataset load.
     To T-C: matrix off the formation clock, complete node logs for every research run,
     per-stage ready times. The formation series waits for that snapshot.
     Speedup target recorded: the serial up-replication walk (why mostly one operation in
     flight although the copy limits are 6/3).
127. T-D sealed at `e30b927da9751a2d2067ab6231fa78a9073b9f39` (probe 3); epic
     `scenario-a-measured-latency-and-efficiency` with a deterministic budget guard (rounds
     19/17 -> targets 14/13; proposals 36/30 -> 31/26). Stage 1 (implementation) running;
     the lead builds the experiment image from the first green snapshot.
128. T-B verification 1: REJECT (`reports/tb-verification-1.md`): a changed answer field
     (`stage`), two subtests broken by a new method call on partial owners, nine new unused
     exports, recovered transactions missing without a typed state; plus record and proof
     gaps. Recorded in the quest log; corrective stage 4 with the implementer (recovery is
     NOT excluded: typed counter of transactions completed without a sample).
129. S1 verification: APPROVE with conditions (two parsers agree on tree equality; all 2566
     comments identical). C1: 13 files already over the size ceiling grow by wrapping, which
     the hook's per-file check refuses: they are left out of the lint commit; their layout is
     applied by the repair that brings each back to its size (`lab/s1-lint/oversized-13.patch`).
     The three R-1 files are also left out (already lint-clean). Integration job
     `lab/integration/s1-integrate.sh` (WIP path: the other failing hook checks on these files
     are identical on main). Recipe defects (C3) to fix before any re-run on a merged tree.
130. S9 verification: REJECT round 1 (design holds). Repairs with the implementer: a broken
     link in an epic's current summary; two direct git spawns in a test; reconciliation must
     use `--first-parent`; the reader owns validity (counts lines, validates canonical records,
     typed states for non-ndjson and non-commit refs); workflow test hardened; successor
     policy into the runbook; the 17 stale literal allowances removed by a targeted script
     (my earlier "leave them" ruling is reversed). For the owner when required checks are
     enabled: `npm run publish` pushes straight to main (`publish-head.js:110,469`) and CI's
     `gate` runs only on PRs, main pushes and manual dispatch, so a required check refuses
     the repository's own publication path unless the sha already carries a green gate or the
     pusher bypasses; two workflows produce a check named `gate`; the data branch needs its
     own deletion/non-fast-forward ruleset; the required check must be scoped to main only.
131. Lab tool fix: `tools/focused.mjs` filtered to its own files (`foreignLedgerEntries` in
     exit.json); comparisons with main are per SUBTEST from the commit-prefixed placement log.
132. Parallel testing (owner: "there are other lab machines. please parallelize testing"):
     reachable = tv-dator, adam-laptop, adams-gamla; lenovo-laptop has no route; carinas-
     windows answers ping but not ssh. Rules: per-repair lab runs = directly affected files
     only, split across free hosts; the whole corpus runs once per integration step, split
     over all hosts; physical series run one instance per host (`tools/formation-series2.sh`
     waits for a free host and cleans up); the controller is not a test host (local thermal
     rule). Image prune on adam-laptop postponed (it joins the series).
133. PACKAGE-ENTRY CEILING (found by B05/B10, VERIFIED by them): the npm tarball test caps
     entries at `MAX_PACKAGE_ENTRIES = 2100` and 2099 are in use; `d4fd72d5b` consolidated
     modules to fit, which is one source of the oversized files. Repairs propose about nine
     new src modules (T-B 4, B01 2, B05 1, B07 1, S3 1) against one deletion (B06). Until the
     owner rules on the cap: no repair adds a src module without the lead's count; prefer an
     existing module (B10 merges its latch into `cdc-routed-write-uncertainty.js`; S3 uses an
     existing leaf constants module if one fits). Owner question pending.
134. Batch plan rulings (stage 2 starts from the integration head after the lint commit):
     B03 approved as planned (21 NEUTRAL, prototype measured; characterization test first).
     B05: receiver trace WeakMap -> route (a), an explicit required trace argument (assigned:
     `replica-handler-participant-cutover.js`, `replica-handler-lifecycle-methods.js`); the
     three functions that cannot get under the limit synchronously may use awaited helpers
     called exactly where the block was, proven by characterization tests and lab runs; CLAIM
     and ACQUIRED added to R-1's create-worker constants; test split approved.
     B07: silent catch in `logCreateDispatchOutcome`: follow the repository precedent (a
     suppressed-record counter on the owner) ONLY if that precedent's counter is surfaced
     somewhere a reader sees it, and surface this one the same way; otherwise record the
     missing surface as a finding for the logging owner and keep the counter out. Test split
     approved; `replica-placement-owner-proposal-knowledge.js` handed to S2.
     B10: liveness-projection memo -> option A (instance field on the projection owner; the
     pure projection copies once per call again); typeof literals written in the exempt form.
     B01: N1 delete the two unread answer fields; N2 affected rows read from the one
     classifier (witness first); named predicates for the two misreads; shared constants
     pre-step by B01 as an early separate snapshot: `WORKFLOW_FAMILY` and `RESUME_TRIGGER` to
     `partition-constants.js`, `RECORD_CHANGE_REFUSAL` to the store (V2-a), and one exported
     `SPLIT_DESCRIPTOR_INTENT_FIELD` from `partition-split-descriptor-command.js` consumed by
     all ten src files (this replaces the B02 assignment of ruling 125).
     `src/constants/columns.js`: B09's six keys first, then B10's two.

## 2026-11-28 ~12:15 UTC

135. Integration head `3f295a034679d75026977e8404a7fe3e9dd6fe78` (R-1 `779367e5d` + lint for
     120 files); 80 eslint errors remain in exactly the 13 oversized files. Stage 2 released
     for B01 (shared constants first), B06, B09, B10, B12, B13 on worktrees cut from it;
     stage-2 rules added to `briefs/sb-static-batch.md`. Test-repair planner launched
     (`reports/main-red-test-repair-plan.md`). Owner question on the package-entry cap put.
136. B08 (query): plan accepted (31 NEUTRAL measured on an in-memory application of every
     edit; 5 MISREAD; 1 BEHAVIOUR). Rulings: the spent-wait report counts routable nodes
     through `getRoutablePartitionServiceNodeIds` (one counting authority; witness first);
     the two cheap inherited cognitive pay-downs are taken (`executePartitionStatement`,
     `executeInsert`, with a characterization test of the thrown error's fields) because the
     count ratchet needs 12 reductions repo-wide, the 540-line provisioning method is not;
     the two navigability misreads are repaired in the repository's established forms (a
     named validator of a required collaborator, validated once; one constructor for the
     typed UNAVAILABLE inventory): that states what the code means and is accepted as a
     repair. The `'splitDescriptorIntent'` owner API is two exported PREDICATES in
     `partition-split-descriptor-command.js` (all ten sites are presence tests), not a
     field-name constant: B01's step 1 changed accordingly. Both test splits approved.
     Appendix A (two navigability findings in T-B's `query-executor-partition-delivery.js`:
     one request-builder state validated once; `errorMessage` computed once) goes to T-B's
     file owner after its corrective stage. Stage 2 for B08 starts when B01's step-1 snapshot
     is on the integration branch.

## 2026-11-28 ~12:30 UTC — owner raises the package cap; formation series started

137. Owner (verbatim): "raise the npm package cap". `MAX_PACKAGE_ENTRIES` 2100 -> 2150 in
     `test/integration/lagrange-server-npm-package.integration.test.js` on the integration
     branch (own commit through the real hook, log `lab/integration/cap-commit.log`). The
     number 2150 is the lead's (the owner named none); last raise 2050 -> 2100 on 2026-11-01
     (`postgres-compatibility-certification-matrix`); no sealed record binds the value; the
     byte ceilings are unchanged. Ruling 133's stop on new src modules is lifted; every
     repair reports the src files it adds and deletes; planned about nine (T-B 4, B01 2,
     B05 1, B07 1, S3 1), freed 1 (B06). Dead modules are still deleted where found.
138. T-C snapshot `99d4e5d8c5bbc754947812268d9782d0e2c48bc8`: the at-deployment matrix runs
     beside the readiness wait (pairs in parallel), `formation` carries containersStartedAt,
     firstPollAt, readyObservedAt, pollIntervalMs, stages, readyAfterMs; complete node logs
     for every research run (cap 48 MiB per node); `--product-commit`. Formation series
     `lab/formation-series-02/{tv-dator,adam-laptop}` launched from the clean checkout
     `oltp-formation-series-99d4e5d8c5bb`: five builds (c53f7d44, ec7bdec6, 5e1e9260,
     49e9a4b7, 1b021c22), three rounds each, one instance per host in parallel, each run a
     one-host first look with a 900 s wait; hosts are entered when free and cleaned after
     each run.
139. B12 stage 2 done: snapshot `b2cf8757798b6b4686681a3395701e6a21183196`; 40 literals
     repaired; folded-tree comparison SAME for both scripts; guard PASS before and after and
     the same failure under a planted mutation; all hook checks 0 on both files; 21/21 tests.
     One naming choice to review at verification: `ADMIN_MESSAGE.INITIAL_STATE` for the wire
     value `'cache_dump'` (chosen after the decision-boundary heuristic flagged a name
     containing both "cache" and "sql"). Verification of small finished batches is grouped.

## 2026-11-28 ~12:45 UTC

140. Cap commit on the integration branch: `895e79538` (real hook, exit 0). Integration head
     for new batch worktrees is now `895e79538`.
141. Owner: "carinas dator should now also be available". Verified: carinas-windows
     (192.168.86.26, WSL2, 12 cores, speed x1.62, 926 G free, docker 29.1.3, repo at an old
     commit, no product images) is ready and free; lenovo-laptop still has no route. It is
     used for lab tests first (split placement finds it); the formation series stays on
     tv-dator and adam-laptop (carinas has no images; copying them costs household
     bandwidth). The 290-minute single-host run on adams-gamla was S3's (snapshot 215b24f4d,
     `auto` placement): S3 told to stop it and re-run with `split` and direct tests only
     (import-only files are proven by the syntax-tree proof plus a sample).
142. B14 (bootstrap, raft, index-management, workflow, misc): plan accepted; stage 2 on
     `main-green-b14-20261128`. Rulings: index read uses the gateway's one rule with a typed
     error; snapshot payload validation treats only the BYTES code as an invalid payload
     after an enumeration of every payload-caused error; the runtime owner's silent catch is
     presented before it is implemented; the duplicate wire value in `errors.js` is deleted
     there and consumers import the partition constant (no constants -> partition import);
     `settleBatchTurn` and private constants leave the runtime owner; four test splits;
     shared owners assigned (`sql-table-definition.js`, `index-constants.js`,
     `partition-committed-statement-outcome-constants.js`).

## 2026-11-28 ~13:00 UTC

143. B04 (partition service, split descriptor, participant transaction): plan accepted (32
     NEUTRAL measured on drafts; 2 inherited cognitive rows optional, taken if cheap and
     neutral). Rulings: both file-size splits get their new src module (cap raised:
     session 812 -> 783, staging 803 -> 771; the two long lines S1 left there are wrapped in
     the same change); B1 (delete the obsolete mirror-custody field refusal) per ruling 125
     with its condition; the `'splitDescriptorIntent'` owner is the predicates of B01's
     step 1 in B04's own `partition-split-descriptor-command.js`; the NODES/PARTITIONS
     schema-refusal codes and their source values go to
     `src/bootstrap/system-table-schema-shared-constants.js` if `test:deps` stays at main's
     count; `COLUMN.SPLIT_DESCRIPTOR_ATTEMPT` in `columns.js`; one
     `isSplitDescriptorDigestCollision` used by both writers (the second is in T-A's file,
     now on the integration branch: assigned to B04 for that call and for that file's
     remaining static findings). Stage 2 starts when B01's step-1 snapshot is integrated.
144. T-A (unproduced field removal, verified approve on its own base) rides the integration
     branch: applied cleanly together with its file's lint layout
     (`partition-service-write-metrics-base.js` 804 -> 798 lines + layout); job log
     `lab/integration/ta-integrate.log`. Its quest is closed by the umbrella unit.
145. B14 silent catch in `transferLeadership` (a throwing host placement predicate answers
     the retryable PLACEMENT_WITHDRAWN): neutral repair approved with the caught error made
     observable (refusal detail or one log line) and ONE shared reader for "a host
     admitExecution predicate that throws is a refusal" used by the three raft sites, each
     keeping its exact answers.
146. The 290-minute lab run was S3's: 566 files (58 integration) selected as every importer
     of a changed module, placed on the only free host. Stopped; rerun as direct tests plus
     a sample, split across hosts including carinas-windows.

## 2026-11-28 ~13:20 UTC

147. CORRECTION (owner asked how a test run can be estimated at 290 minutes): the number was
     an artefact of `tools/focused.mjs`, which put a floor of 15 s x lane jobs (60 s for an
     ordinary test) under every file's cost to force splitting; with one free host, 566 files
     became a displayed 368/290-minute hold on adams-gamla. With real costs the placer gave
     adams-gamla 733 corpus files in about 29 minutes this morning (whole corpus: 73 minutes
     of wall time on three hosts including queueing). The floor is removed (`const costs =
     rawCosts`). The lead had reported the inflated estimate to the owner as a real run
     length and stopped S3's run on that basis; the limit to direct tests stands on its merits.
148. S9 stage 3 (snapshot `28082a9eaabfe69d9580d49b215a7d7286e224f7`): all four blocking
     findings repaired, conditions done; sent to the same verifier for a delta review
     (round 2) with its own scripts.
149. T-D interim snapshot `863a93ea8c53a638392c45376a0fe4d8eada9d34` (removal (a), 6 src
     files, +20/-100): quest guard 0, epic guard 0 (new_order 14 rounds, payment 13;
     proposals 31 and 26), witnesses 10/10, recovery net 6/6, coordinator 109/109. An ops
     agent (Sonnet) builds the baseline (`1b021c220`) and experiment images on carinas-windows
     with the same target and arguments as the existing baseline image (`lab/td-experiment/`).
     The A/B runs start when a first look completes its window (T-C's current iteration).
150. B14 `errors.js`: the lead's "delete the entry" ruling would have changed the text
     classifiers' answers (the fragment list in `errors.js` itself consumes it); replaced by
     option B: one definition in `errors.js`, the partition constant takes its value from it.
     The flagged domain word stays until the lead rules on the legacy-term rule's mechanism
     for domain vocabulary (implementer reports it). Option A (text classifier next to its
     by-code twin) is a finding for the write-answer owner.
151. Legacy-term detector false positives (B14 `errors.js:55` "retired" as a domain word;
     B01: the substring "transitional" inside `...TransitionAllowed`): no rename, no quoted-key
     dodge, no classification entry (the classification file does not cover this row). The
     repair is the documented route: a detector MEASUREMENT CORRECTION with independent review
     as its own unit under `code-navigability-and-mistake-resistance` (precedent 2026-11-08:
     the same row corrected 4284 -> 3288; `code-style.md:216-220`,
     `test/guidelines/release-gate.md:254-260`). Scheduled after the batches; rows it will
     clear stay red in their batches and are listed there with this ruling number.
     Note: `partition-membership-recovery-constants.js:35` passes today only because its keys
     are quoted string literals the detector does not see (recorded, not copied).

## 2026-11-28 ~14:15 UTC

152. B01 step 1 (shared partition constants; snapshot `f86d81a81f276a84a25d4c604d2418870f8ad4a0`):
     applied cleanly on the integration head (30 files), committing by the WIP path with the
     store's temporary growth (910 -> 930 lines) disclosed and tracked (B01 step 2 splits it
     under 800). My eslint step in that job did not run (`-f unix` is not a formatter of this
     eslint); to be run after the commit. B02, B03, B04, B08 start from that commit.
153. B12 and B13 finished (snapshots `b2cf87577` and `0202731f3`); one Opus verifier reviews
     both. B09 finished (lab green, 10 files, same assertion counts as main; rulings:
     `NO_CPU_MAX_FILE` is a named state, the error log gains the stack); verification with
     B10. Rule added for all batches: refresh the import-graph seal before a lab run.
154. adam-laptop: `/var/tmp/lagrange-scenario-a-storage` is now a link to
     `/mnt/old/lab/lagrange-scenario-a-storage` (done 11:20:54Z between two series runs, by a
     helper container because the directory is root-owned); cleanup applied; images kept.
155. FIRST COMPLETE one-host run: `bench-fs2-adam-laptop-c53f7d44-r1` (oldest build, harness
     `99d4e5d8c`) finished formation, gate and window with exit 0; `readyAfterMs` 229,567 on
     adam-laptop (slowest series host; its storage was still on the root disk for this run).
156. T-D experiment images built on carinas-windows (same target `runtime` and args as the
     existing baseline; both 26 layers, 812 MB; they differ only in the src, wit and vendor
     layers): baseline `lagrange:exp-1b021c220382` (id `342e369d...`, content `ff6b06ac...`),
     experiment `lagrange:exp-863a93ea8c53` (id `165378fa...`, content `1a7b8d4e...`).
     The new baseline is NOT byte-identical to the older `review-1b021c220382` image
     (layers 20-26 differ: built at another time), so comparisons use the pair built together.
     BLOCKER on that host: the runner refuses carinas-windows as a campaign host
     (`host-ineligible: thermal_unmeasurable`, no sensor source under WSL2): a deliberate
     guardrail, left alone; carinas-windows is a lab TEST host only. The pair is rebuilt on
     tv-dator and the comparison (`tools/ab-first-look.sh`, arms interleaved, three rounds)
     runs there, sharing the host with the formation series.

## 2026-11-28 ~14:45 UTC

157. Integration head `e2b35f4c50dc0ad8e380a4a45a4e4452522aa73b`: R-1 `779367e5d`, lint
     `3f295a034`, package cap `895e79538`, T-A `e3f068ae6`, B01 shared constants `e2b35f4c5`
     (eslint on its 30 files: 0). Stage 2 released on it for B02, B03, B04, B08 (worktrees
     main-green-b0N-20261128) with their rulings; B04/B02/B14 cross-file edits sequenced in
     the go messages (who changes which line of whose file).
158. S9 round 2: APPROVE WITH CONDITIONS (B1, B2, B4 closed; reconciliation still loses rows
     silently for "merge origin/main into the work, then fast-forward publish"). Last stage
     with the implementer: shape-independent derivation of main's last copy (largest copy
     held by any parent of any removing commit), the R27 ruling recorded in the runbook and
     quest-validators doc with `--metric`/`--summary` printing the commit, the ref resolved
     once, two missing validity assertions, `rawViolationCount` = entry count. Conditions
     that remain mine: regenerated metadata on the integrated commit; land before
     2026-11-29 03:17Z (then no reconciliation is needed in any shape) or reconcile with the
     shape-independent commands outside 03:15Z-end of the nightly; the landing record holds
     the seed and reconciliation commands and the seed digest (`af945ec7...8bd4b0`, 63
     lines). Owner actions after merge: a ruleset on exactly `refs/heads/data/formation-health`
     (deletion, non-fast-forward); the required check scoped to main only.
     LEAD RULING (R27, to be recorded in the tree by S9): the named data-branch commit, read
     from the local remote-tracking ref without a fetch, is admitted as retained evidence for
     the formation-trend input of the two probes; the measurement names the commit.
159. B09 final snapshot `6dd25671664e121b1a90eb61aa13e195c694dd1f` (diff sha256
     `2b0c00bc...9b4`) and B10 snapshot `353aa249ef6e222f5b875a101edb1431bfb71e60` (25 files,
     no new src file; source oversized count 25 -> 24, tests 31 -> 30; liveness memo as an
     owner instance field with a red witness; 35 direct tests green on the lab) are each with
     an Opus verifier. B10 was built on `3f295a034`; its two remaining
     `'splitDescriptorIntent'` literals are already repaired by B01's step on the head.

160. Clock note: the "~HH:MM UTC" labels of the sections after ruling 115 were typed from memory and run ahead of the real clock; the real time at this entry is 2026-11-28T11:27:39Z (use the file timestamps of the named evidence for exact times).

## 2026-11-28T11:35:41Z (real clock)

161. Test-repair plan (`reports/main-red-test-repair-plan.md`, `lab/test-repair-plan/*.tsv`):
     52 packages; if all land, 186 of 242 files turn green and 56 stay red (43 need a bisect,
     9 have an older second cause behind the first, 3 belong to open quests, 1 is timing).
     145 red before PR #239, 74 not, 23 unknown. Brief `briefs/tr-test-repair-package.md`.
     Launched on the integration head `e2b35f4c5`: TR-01 (placement fixtures, 33 files, Opus)
     and TR-02 (one seed helper over the real `SystemTableCache`, 28 files, Sonnet; helper
     snapshot `b12749b55`, two files migrated and green). Next in wave 1: TR-06, TR-07, TR-08,
     TR-11..15, product fixes TR-17/18/20, TR-36, bisects TR-42 (possible safety regression)
     and TR-48. Contract rulings TR-22..31 need investigation first.
162. Finished and at independent verification (Opus verifiers): B12+B13, B09
     (`6dd256716`), B10 (`353aa249e`), B06 (`67d0fdf3e`: socket-evidence module deleted, five
     transport files byte-identical to `e26459fe3`, C5 witness; package entries 2099 -> 2098;
     the deleted per-frame bookkeeping cost about 160 ns per frame: not a speed change),
     S3 (`83059bb51` A+B+D, `ef892ba36` + S3b: `test:deps` 0 errors; one new leaf module;
     codemod `lab/s3-deps-rule/scripts/move-named-import.mjs`), S2 (`7cf5a0e30`: eight
     violations repaired, F1 unified with a 20,000-inventory property check, V7 in its full
     form with the discovery trigger verified; deferred: the two oversized files and one
     arrow, designs D1-D8 for a later stage). S9 at round 3 (snapshot `ad2e6bc7b`).
163. S3 seals: S3b's import-line changes invalidate five of nine test digests of the open
     quest `physical-scenario-a-review-repair`, one of `replicated-transaction-decision-and-
     apply` and one of a terminal quest (all other hits already mismatch on main). Ruling:
     the changes stand (the syntax-tree proof shows import declarations only); the umbrella
     record lists every receipt digest the branch invalidates with the proof, and each open
     quest re-binds through its own applicability record when it resumes. No receipt is edited.
164. PRODUCT FINDING (S3, verified by reading; owner: mirror retention; since `ca151369e`):
     the compaction-time prune of statement-outcome effects floors at the locally chosen
     compacted index when no custody barrier exists, so replicas with different compaction
     histories keep different effect rows; the apply-time prune is a function of log position
     and replicated custody only. Whether any reader (the mirror replay cursor after a leader
     change) can answer differently on two replicas is open; S3's verifier is asked.
165. T-C stages 3d-3g done (snapshot `f11611e7e1fce2ed40a72e403ca75799275704e5`): endpoint
     binding joins the candidate's network namespace; failed research runs always leave their
     record; the durability `retainedObligations` defect was the implementer's own 3b change
     (repaired); `--product-commit`; formation clock, per-stage ready times, complete node
     logs. First look `bench-research-single-0007` COMPLETED (exit 0, 100 requests, all nine
     gate cases passed, formation 185 s of which the `cluster` (system tables) stage is 124 s)
     but its at-deployment matrix is corrupt (parallel pings in one namespace share an ICMP
     id; fixed in `f11611e7e`: per-source serial). Owed: first look 0008 and the three-host
     run from `f11611e7e`, both retained under the quest; then independent verification.
     Settle surfaces exist in the harness (in-flight replica operations, partition spread,
     observed leaders); "two polls 15 s apart" is not implemented.
166. S2's deferred designs and B-batch interplay: D6/D7 (size splits of the placement owner
     and the schema job owner) and D5 go to S2's stage 3 after its verification; D8 is done
     by B01's step 1; D3 is B02's O3; D1/D2/D4 are behaviour-level navigability repairs to rule
     with the batch that owns the file after S2 lands.

## 2026-11-28T11:42:49Z (real clock)

167. S9 round 3: APPROVE WITH CONDITIONS (reconciliation correct in eleven shapes; reader and
     solver parser correct with the commit note; clauses pinned). The one tree condition (the
     ruling sentence claimed the budget's `--metric` names the commit) is met by a wording
     edit made by the lead at integration (runbook: the note is printed where there is a place
     for it; the budget's bare `--metric` prints only the number). Remaining at landing: the
     generated test metadata on the integrated commit; no seed, merge or reconcile between
     03:15Z and the end of the nightly; if landing is after 2026-11-29 ~03:24Z the seed digest
     in the runbook and the landing record changes (a longer copy); the landing record holds
     the commands and digest; two owner rulesets. Non-blocking, to add later: a test that
     pins the single ref resolution (PATH shim, 15 lines, the verifier's `r3/moving/run.sh`)
     and one for the bad-line report in the post-recording summary.
168. B12 and B13 verified: APPROVE, no conditions (B12: fold-back with a second parser equal;
     guard independent of the adapters; identical outcomes under twelve planted defects.
     B13: every extraction inlined back equals the head; one benign laziness change
     (`this.nodeId`, a plain data property) and Errors gaining one stack frame; complexity 12
     functions over the limit -> 0, nothing hidden in helpers). Recorded limits of the proof:
     the five guideline checks do not scan `test/integration` at all, so for B13 the hook
     proves eslint, file size and constant names only; passing files print no subtests in
     placement logs, so green files are compared by assertion counts.
     `pgwire-schema-owner-loss` is red on main and green twice on B13's tree: not attributed
     to B13 (flaky or changed by the integration head); to be settled by reruns on main and
     on the integration head.
     The verifier's suggestion is applied at integration: the comment of
     `ADMIN_MESSAGE.INITIAL_STATE` names the product constant `ADMIN_MESSAGE_TYPE.CACHE_DUMP`.
169. Integration job `lab/integration/integrate-s9-b12-b13.sh`: three commits through the
     REAL commit hook (S9 with the wording edit, B12, B13), stopping at the first hook failure.

## 2026-11-28T11:51:24Z (real clock)

170. B06 verified: APPROVE, no conditions (snapshot `67d0fdf3e69e6c3e3f8682bae02935807c2d0551`,
     diff sha256 `6490c85a...f949`). The deletion reverts NO decision of the branch: every
     head-versus-`e26459fe3` hunk in the five transport files is evidence plumbing or a
     log-only field; the quarantine decision is identical at all three commits. C5: only an
     exotic (Proxy) envelope can throw; a rejection goes to `peerDeliveryFailed` (FAILED,
     later messages of that peer in the Ready dropped), no crash; the witness is red on the
     head for the stated reason and also catches the naive deletion (a stalled half-admitted
     batch). Correction of my brief: the lint commit never touched those five files. The
     ACK-timeout log also loses `targetAddress` and `sentAt` (log-only, covered by the
     tree-equality ruling). Queued for integration after the S9/B12/B13 job. Not run by the
     lab for this batch (go to the integration corpus run): `raft-rs-transport-demux`,
     `seed-single-replica-raft-scheduling`, `query-executor-recovery-read-lifetime`,
     `repository-legacy-fallback-closure`, `test/message-group/`.
171. Formation series so far (one host, container start to ready): adam-laptop oldest build
     229.6 s, next 220.9 s; tv-dator oldest build 181.9 s. The tv-dator instance is paused
     (loop killed after its run in flight) so the T-D image builds and the A/B first look get
     the host; adam-laptop continues.

## 2026-11-28T12:00:17Z (real clock)

172. Integration branch, all through the REAL commit hook: S9 `707462da8`, B12 `4f73b898d`,
     B13 `cf08fedea`; B06 committing (`lab/integration/b06-hook.log`); B10 queued behind it
     (`integrate-b10.sh`). Order on the branch so far: R-1, lint, cap, T-A, B01 step 1, S9,
     B12, B13, (B06), (B10).
173. B09 verified: APPROVE WITH CONDITIONS C1-C4 (two tests for the no-quota-file path that no
     test pinned; the named state recognised by identity; null-safe error handling; strict
     equality in five assertions); own differential over 1,100,376 scenarios: 0 differences
     in published values and read sequences. With the implementer. SYSTEMIC FINDING: reads of
     constant keys that do not exist (`COLUMN.REPLICA_COUNT`, `COLUMN.TABLE_NAME` x2,
     `STRING.COMMA`, and the repaired `STRING.ENCODING_UTF8`), no checker prevents it:
     census launched (`reports/constant-key-census.md`, Opus).
174. B10 verified: APPROVE WITH CONDITIONS, both about landing (commit on the integration
     branch at or after `e2b35f4c5`, where B01 already repaired its two remaining literals;
     regenerate the shard manifests there): met by the integration job. Token streams of every
     extracted function equal the head after inlining; the liveness memo's identity is read
     by nobody; its CPU effect is unmeasured (INFERRED immaterial).
175. B04 finished (snapshot `5f782f640680eed2999561798f90b2f6a5fe09f2`, on `e2b35f4c5`; two new
     src modules; write-metrics-base 796 lines; a new shared decision
     `claimedSplitDescriptorOf` used at submission, leader apply and committed apply; lab: 40
     files identical to main per subtest) and B03 finished (snapshot
     `176bd78e9df8cac523af2f21dd963ca3fb8b5677`; 21 findings; characterization test first,
     10/10 on the unchanged head; one dead function and one dead constant deleted): each with
     an Opus verifier (write path and replicated membership validation: neutrality to be
     shown, not assumed).
176. Package entries so far: +1 S3 leaf module, +2 B04, -1 B06 = 2101 of 2150 when all land.

177. Integration branch (real clock 2026-11-28T12:10:14Z): B06 `eae643db3` and B10 `8658283ea` committed through the REAL hook; 10 commits on top of main. tv-dator images for T-D: baseline `lagrange:exp-1b021c220382` id `a2c35d37...`, content `4c7f0340...`; experiment `lagrange:exp-863a93ea8c53` id `60e422b0...`, content `feb51590...` (built back to back with BuildKit; not byte-identical to the carinas pair). A/B first look `lab/td-experiment/ab-first-look-tv-01/` started (harness `f11611e7e`, three rounds, arms interleaved). Formation series adam-laptop round 1 so far: 229.6, 220.9, 226.7 s for the three oldest builds.

## 2026-11-28T12:14:34Z (real clock)

178. S2 verified: APPROVE WITH CONDITIONS (own oracle over 30,000 inventories: 0 mismatches for
     F1; V7 strands no job in any enumerated interleaving; the pickup "trigger" is a periodic
     poll every lease period (30 s), not an event). Conditions with the implementer, who also
     re-anchors the candidate on the integration head in `main-green-s2b-20261128`: an
     independent oracle for the PUBLISHED tie rule (after F1 the existing test compares the
     function with itself; mutant M3b survives); three helpers moved out from under other
     functions' JSDoc; the third selection scan keeps its structure but shares ONE "later
     row" comparison if neutral (lead ruling), else a finding; the overwritten failed control
     run explained. `main-green-s3b-20261128` is prepared for S3's re-anchoring after its
     verification.
179. B14 finished (snapshot `f6f7cbec5a01929d5a008cf0e577084346f07927`, 34 files + 9 new test
     files, no src file added): three ruled behaviour changes (index catalog read decided by
     the gateway's typed outcome; snapshot payload validation treats only BYTES-coded errors
     as an invalid payload; one admission reader for three raft sites with a new fault
     report), runtime owner 2349 -> 2328 lines, four test splits (tests oversized 4 fewer);
     lab 47 files: 0 regressions. With an Opus verifier; central question put to it: can a
     remotely supplied snapshot now make validation THROW (crash or wedge) where it used to be
     refused. Left: `errors.js:55` (ruling 151); other doubles answering `readRows` without
     an outcome (about 14 sites: to be assigned with the test repairs); findings for the
     gateway owner (two success conventions; `global-index-partition-discovery.js:359-380`
     accepts any array of rows).

180. (2026-11-28T12:19:54Z) B08 finished: snapshot `b975133b1713c17d938d62d4a35f897fbcc9a841` on `e2b35f4c5` (13 src files, 6 new tests, no src file added; all seven staged checks 0 on 26 files; complexity 10 new + 2 worsened -> 0; cognitive -3; two test files back under the ceiling; red witness for the routable-count report; lab 46 files: 3 red exactly as on main). With an Opus verifier.

## 2026-11-28T12:26:41Z (real clock)

181. B02 stop item 1 (the named refusal of three obsolete custody fields on SQL commands and
     replay records). MEASURED by the lead in the reference checkout: `mirrorRetentionBarrierIndex`
     (first `ca151369e`), `mirrorRetentionRelease` and `mirrorRetentionCustody` (first
     `a79fcc767`) were all introduced on 2026-11-26 INSIDE the merged branch and retired inside
     it; 0 occurrences at the merge base `e26459fe3`; 0 in tags v0.3.3, v0.4.0, v0.4.1, v0.4.2;
     no tag contains the introducing commits. No released version ever wrote them, so no durable
     data of a release can carry them. RULING: the named check is a guard for an interim format
     that never shipped = legacy logic; it is DELETED (`hasObsoleteMirrorCustodyField`, the
     admission `sqlCommandRefusal` branch that uses it, the entry-apply gate's use in B04's
     `partition-service-entry-apply-base.js` (two lines, listed for the merge), and the refusal
     code if nothing else uses it). Custody commands keep refusing ANY unknown field through
     their exact field set (done by B02, witnessed). Tests that only pin the deleted named check
     on SQL commands and replay records go with it and are listed one by one in the record;
     no test of the custody-command refusal is touched. NOT pinned as a contract: that SQL
     commands accept unknown fields (finding for the partition write owner: committed SQL
     commands have no canonical field set or format version; proposal (a) one decoder at
     admission, apply and replay).
182. B02 stop item 2: the one-line fixture change in
     `test/convergence/formation-placement-drain-scenario.js:323` is assigned to B02; the drain
     test runs on the lab on the candidate. B02's single `release_generation_changed` failure
     of L9-RETENTION-2 on carinas-windows is the SECOND sighting (the S2 verifier saw the same
     text once locally on another tree): B02 measures the rate on the unchanged main snapshot
     (10 runs on carinas-windows) so it is attributed by measurement, then it is routed.
183. B01 stop item 1: `managed-workflow-record-store.js` is NEWLY over the ceiling in the
     range (781 at the merge base, 910 on main) and must end at 800 or less. APPROVED: move
     `parseMetadata`, `storedRecordOf`, `storedTransitionOf` verbatim to the record-bytes
     module and `releaseAttemptOf` to the grants module, with the navigability baseline
     identity and the classification entry of `parseMetadata`'s catch RE-KEYED to the new
     file (same count, same text; the repository's own procedure for a moved classified site
     if one exists; listed in the umbrella record). The catch itself (malformed stored metadata
     read as "no metadata") is inherited debt and a finding for the workflow-store owner; it is
     not repaired here. Stage 3 runs in a NEW worktree `main-green-b01b-20261128` on the
     integration head (the verifier is reading the old one).
184. `partition-service-write-metrics-base.js` is 801 on the integration head: B01's step 1
     wrapped one expression over two lines (T-A had brought it to 800). Repair (B01 stage 3):
     the field builder for "carry the split-descriptor intent onward" gets ONE definition
     beside its predicate in `src/partition/partition-split-descriptor-command.js`; the
     partition file uses it (back to 800). The identical builder in
     `src/query/split-descriptor-delivery-fields.js` (B08's file, at verification) is replaced
     by it after B08 is integrated (lead assigns; the final tree has one definition).
185. Source files over the ceiling, measured (merge base / main / integration head): 25 on main
     against a ratchet of 21; NEWLY over in the range: cdc-routed-mutation-readiness (803 ->
     751, done by B10), merge execution gate (802 -> 798, B01), workflow record store (910,
     B01 stage 3), participant transaction session (811 -> 783) and staging (802 -> 771) (B04,
     at verification), write-metrics-base (804 -> 801 -> 800, ruling 184), schema provisioning
     job owner (965) and replica placement owner (904) (S2 stage 3). All nine are owned.
186. TR-02 finished: snapshot `387fab8ae8c5356e52fe4993c22bcab30285fc20`; a REAL
     SystemTableCache seeded with product-shaped rows replaces the hand-rolled doubles in 27
     test files (helper `test/test-helpers/canonical-system-metadata-seed.js`); 21 of 28 files
     green, 7 red for older second causes (3: no `schema_definition` in the fixtures' table
     rows; 1: split descriptor write refusal (TR-10); 2: gateway `readRows` double (TR-05);
     1: authoritative local read source unavailable (cause not found)); nothing green on main
     turned red. To verification. Follow-ups: seed table schemas through the same helper
     (q8, q9, dialect-wiring); `createMockSystemCache` in `sql-query-engine-test-support.js`
     (51 importers, still a fake) is the next drift source: its own package after wave 1.

187. (2026-11-28T12:29:01Z) B09 conditions C1-C4 applied: final snapshot `e8d4f7e65331f711b5054a5823251efe13548654` (delta to the verified `6dd256716`: 3 files + seal; both mutants red; 107/107; lab 10/10): delta confirmation by an independent agent, then integration. T-B corrective stage 4 done: snapshot `bbac92457e6c790b093d30f2a874b6b3f6ae919e` (diff sha256 `57367f96...`): B1-B4 and R1-R4 answered, quest guard 0 unmet, base red 9, unused exports = main, 15 of 15 planted defects detected, ten-scenario comparison identical except telemetry purposes; lab cone 542 files on carinas-windows: 481 pass on both, 48 red as on main, 6 differing files attributed to host or seed (to be checked); deviation: witnesses load the contract modules by literal dynamic import so the sealed guard still measures its base red. Re-verification by a fresh Opus verifier. Test repairs TR-07, TR-08, TR-13 launched (Sonnet) on `8658283ea`.

188. (2026-11-28T12:31:27Z) Launched: B05 stage 2 (Opus, fresh agent from the accepted plan; worktree `main-green-b05-20261128` on `8658283ea`), TR-02 verifier, B09 delta confirmation, T-B re-verifier, TR-07/TR-08/TR-13 (Sonnet). Tool `tools/ab-summary.mjs <records dir>` summarises A/B records per arm and transaction kind (committed first attempts). A/B base r1: formation 176.7 s; new_order p50 1637 ms (31 clean of 52; 19 retried, 2 failed), payment p50 946 ms (35 of 35). Still owed: B11 re-anchor/finish (worktree based on main, evidence complete in `lab/static-batches/B11/stage2/`; needs a fresh agent), B07 (after S2), TR-14 and the rest of wave 1, the query copy of the split-descriptor intent builder after B08.

## 2026-11-28T12:34:53Z (real clock)

189. S3 verified: APPROVE WITH CONDITIONS (snapshots `83059bb51` A+B+D1 and `ef892ba36` final;
     own graph reproduces main's 122 pairs and 0 on the candidate; codemod reproduced byte for
     byte; every import binding keeps its origin; D1 prune called at the identical point).
     C1 PUBLIC API: `generateCreateTableSQL` and `generateCreateIndexSQL` reached the npm
     package root through `export *` (public-api.js:22 -> bootstrap/index.js:6 -> the constants
     module) in released v0.4.0-v0.4.2; the candidate removes them (368 -> 366 exports).
     RULING: a repair of main does not change the package surface. The two names are exported
     EXPLICITLY, by name, from the public surface file (where the package states its API),
     taken from their owner `system-table-schema-sql.js`; this is not an internal alias
     (internal users import the owner). Whether the two internal generators should stay public
     is put to the owner as a separate, deliberate decision (a removal would need a CHANGELOG
     entry). C2 LANDING: receipts valid on main that the change invalidates (7 digests:
     `physical-scenario-a-review-repair` 5 of 9, `replicated-transaction-decision-and-apply`
     1, `developer-journey-and-measured-comparisons-acceptance` 1) go into the umbrella record
     (ruling 163): the open quest's five witnesses are re-run and its receipt refreshed, or an
     approved applicability record is added; terminal records are never edited.
     SEQUENCE: S3 is re-anchored on the integration head now (`main-green-s3b-20261128`,
     A+B+D1 carried by 3-way apply, then the codemod re-run on the merged tree) and integrated
     next; after it, every integration commit runs `npm run -s test:deps` (0 expected) and the
     codemod in plan mode (no-op expected). Unblocks TR-06, TR-12, TR-17, TR-39.
     FINDINGS ROUTED: (i) mirror-retention owner: effect rows retained differ between replicas
     (leader-only compaction prunes by a local index), so mirror replay or a pinned checkpoint
     can refuse on a former leader where another replica would succeed (liveness, not data;
     INFERRED from code); (ii) rule owner: `src/raft/snapshot-application-content.js:1`
     imports partition code (raft -> partition), same class, not on a protected path today;
     (iii) cadence owner: `partition-snapshot-cadence.js:433-530` probes three compaction
     functions that no module defines (a dead fallback path that can only answer
     `cannot_compact`): delete candidate under the no-legacy rule.

190. (2026-11-28T12:36:17Z) Constant-key census done (`reports/constant-key-census.md`, `lab/constant-key-census/`): 273 reads of keys that do not exist on constant objects at `ab347e962` (69 in src/scripts/docs/harness, 204 in other tests); in src: 7 WRONG_BEHAVIOUR defects W1-W7 at 16 sites (W1 debug breakpoints written under a key named `undefined`; W2 live-query resolver throws on a partition with no leader; W3 publication handoff readiness reasons ignored (regression of split commit 5f17f349b, effect INFERRED); W4 two of three visibility inputs of a priority-recovery decision never read (INFERRED); W5 two critical bootstrap errors thrown with an empty message; W6 plan label; W7 admission tableName always null), 26 ACCIDENTAL, 4 DEAD; harness: `OLTP_PAIRED_RETRY_OUTCOME.COMMITTED` read in the Scenario A contention case is accidental (the "aborted" branch can never run) -> T-C owner. Prior occurrences: five commits 2026-11-21/22 each fixed one name pattern; the existing guard is a regex census of `*_MSG` only. RULING: this is its own quest AFTER main is green (the umbrella repair is not enlarged): one AST-based checker replacing the regex census (staged-file check + audit), then W1-W7 each with a red witness, then the accidental and dead sites; it lives under the code-navigability-and-mistake-resistance epic. Reported to the owner as a finding.

191. (2026-11-28T12:36:53Z) B04 verified: APPROVE WITH CONDITIONS (token streams equal after inlining, 27 functions; truth tables 0 mismatches in 48 + 108 cases; 71 test files identical to main per subtest). Conditions: land AFTER B14 and B02 (the real hook refuses `entry-apply-base.js` and `snapshot-application-content.js` until their owners repaired them: order B14 -> B02 -> B04); regenerate `src/partition/INDEX.md` and shard metadata at the commit. Eight of twelve mutants survived for lack of witnesses (gaps that exist on main): the implementer adds four characterization witnesses (M2 committed-apply refusal of a non-decoding descriptor claim, M7 submission refusal, M8 remote-query refusal, M1 generation advance before read), tests only. FLAKE MEASURED: `committed-statement-outcome.test.js` L9-RETENTION-2 (`release_generation_changed`) fails 1 of 6 on the head and 1 of 6 on the candidate on this workstation = pre-existing on main (third and fourth sighting); the S3 verifier found the same subtest is the only one that notices a no-op compaction prune, at a point BEFORE the explicit tick: a timing-dependent path. Owed: an investigation of that flake as its own unit (it will hit the corpus run and CI).

192. (2026-11-28T12:40:00Z) A/B FIRST PAIR (one host, tv-dator, indicative only; `node tools/ab-summary.mjs lab/td-experiment/ab-first-look-tv-01/records`): committed first attempts, baseline -> experiment: new_order p50 1637 -> 1183 ms (-28%), p90 2623 -> 1980, min 846 -> 727 (n 31/33); payment p50 946 -> 850 (-10%), p90 1819 -> 1256, min 592 -> 482 (n 35/35); model predicted -26% / -24%. Baseline had 2 failed new_order, experiment 0; both 19 retried. Rounds 2-3 running. PREPARED for the three-host comparison: `tools/distribute-image-pair.sh <store> <source ssh> "<tags>" <target>[:<tmp dir>]...` (one zstd tar with both images, via the wired controller, rsync --bwlimit=2500, docker steps under each machine lock; adam-laptop target tmp dir `/mnt/old/lab`, its docker root is `/mnt/old/lab/docker`) and `tools/ab-three-host.sh <checkout> <out> <rounds> <prefix> <arms file> <ssh> <ssh> <ssh>` (lab-multi-host, load generator = controller, waits for three free hosts, STOP file, retry when no record). To start after the one-host rounds end: stop the formation series on adam-laptop between runs, distribute, then run 2 rounds. While it runs, lab tests have only carinas-windows.

193. (2026-11-28T12:41:56Z) T-D stage 1 done (snapshot `2cfc4c216b1fe8fb69ab1ecad0f41b11943f8bbb`; src identical to the experiment snapshot `863a93ea8`): quest and epic guards 0 (new_order 14 rounds / 31 proposals, payment 13 / 26); 14 scenarios compared answer by answer with the base, plus a real participant (never-began, leader change before COMMIT and before ROLLBACK): identical except the removed ACTIVE row write and ONE field: S14, a row-discovered transaction whose authoritative read is unavailable lists participants `[]` instead of `["p1"]` before the refresh (the list came from the ACTIVE row; no src reader; pgwire does not carry it). Lab cone 161 files + 17 managed-workflow files: no subtest changed result against main. RULING: accept S14 as a recorded contract change (reader census through the next consumer, a witness pinning it, the transition record corrected, a finding for the TX1 owner: drop the field from the held answer or fill it from the loaded manifest); do not widen the quest to the recovery module. Duplication baselines untouched (tightened by the lead on the landing tree). Then independent verification; landing conditions L1-L3 unchanged.

194. (2026-11-28T12:42:43Z) TR-01 finished: snapshot `d8407386a3fb782174e85fbc90cb80220813f385` (10 test files + new helper `test/rebalancer/inert-placement-owner.js`, no src change): 25 of 33 files green, 7 red with a LATER first failure (4: "Step is CREATING", the create-grant rule U-CREATE-FIRST-GRANT of 11-26, owner TR-09, not predicted by the plan; 2: predicted older causes; 1: topology-guard subtest 17 only, TR-19), 1 not repaired (`placement-admission-cross-coordinator-target-census`: its own transport double answers PLACEMENT_REPAIR_PREPARE without copy limits); nothing green on main turned red; six sealed-quest witnesses green except the TR-19 subtest. With an Opus verifier; the question put hardest: the fixtures attach an INERT placement owner (helper) through the production sink edge instead of the real owner: faithful production shape or a new drifting double. Scope widening (awaits at call sites in two non-package test files; one readiness double answering the committed formation) is with the verifier for a recommendation.

195. (2026-11-28T12:44:34Z) TR-08 finished: snapshot `85ca5514366784e9274cf371c52f9ad47ef41a4e` on `8658283ea` (3 test files + helper `test/wasm-service/runtime-service-replica-handle.js`): 4 of 5 files green; `http-to-call-composition` passes the serviceId refusal and now answers 503 `target_unavailable` (another cause, not isolated; next owner: the two-node call-cell deployment fixture package). OPEN POINT for verification: the helper defaults `replicaId = definitionRow.service_id`: is that the id PRODUCTION states for the handle (`runtime-service-generic-replica.js:26-43`) or the removed definition fallback re-created in test code. Small test packages (TR-07, TR-08, TR-13) get ONE grouped verifier when all three are in. TR-14 launched (Sonnet).

196. (2026-11-28T12:49:27Z) B09 delta CONFIRMED by a second independent pass (all four conditions; own differential 62,531 capacity scenarios and 2,197 sampler sequences between the verified and final sources: 0 differences outside the intended cases; reversion mutants all red; one surviving mutant: a non-string code that coerces to an errno string is pinned only for Symbol): integrating via `lab/integration/integrate-b09.sh` (real hook). TR-13 finished: snapshot `104297b7fdd4f77d462a9b0c384cc2385d30ea88` (fixture builds the application tables BEFORE the durable consensus record, production order `partition-service-raft-init-base.js:265-272`; one test-local reorder in the preparation witness, which the plan had not foreseen): 2 of 2 files green, third importer green. Grouped verification with TR-07 and TR-08 when they are in.

197. (2026-11-28T12:52:42Z) B09 committed on the integration branch through the REAL hook: `48f5596ec9fcfe39b3959ffda1b025cf29497bda` (11 commits on main; 8 through the full hook). A/B after base r2: baseline new_order p50 1637 and 1392 ms (run-to-run about +-8%), experiment r1 1183; payment 946 / 1002 vs 850: direction holds, size not yet pinned (reported to the owner as a correction of the first -28%).

## 2026-11-28T12:57:41Z (real clock)

198. B14 verified: APPROVE WITH CONDITIONS C1, C2 (snapshot `f6f7cbec5`). Index catalog read:
     PASS (the outcome table is complete for the real gateway; a refusal now becomes a retry by
     the discovery tick, not a startup failure). For the record, the ruling the verifier could
     not find ("option a1", given to the implementer by message): the INDICES read is decided
     by the gateway's typed OUTCOME through an explicit table; an answer without an outcome is
     refused as malformed; `success === true` alone is not the rule because owner-local
     answers carry no success flag.
     C1: the effects table's stored definition is not checked against its owner DDL: a payload
     with an unknown collation or an unknown-module virtual table makes validation THROW where
     the head refused. Repair as stated by the verifier (normalized comparison with the owner
     DDL, deviation = BYTES; two witnesses).
     C2: the new fault report is not total: a thrown value whose String() or .message read
     throws turns a refusal into HOST_FAILURE and the source loses leadership. Repair: the
     report is total for every thrown value, without a swallowing catch; two witnesses.
     LEAD RULING beyond the conditions (meaning lost at the next consumer): my ruling 142 made
     non-BYTES validation errors PROPAGATE. The verifier traced the consumer: the snapshot
     receiver has no mapping from an exception to an abort frame, so a receiver-local
     SQLITE_IOERR during validation, which the head answered with a clean CORRUPT abort, now
     leaves the leader's serve waiting until the bulk connection closes while the per-follower
     in-flight slot refuses every further catch-up (a catch-up wedge; no crash). B14 does not
     land with that: the receiver maps ANY exception while validating or publishing a received
     generation to a typed abort ("the receiver could not complete", distinct from "payload
     corrupt"), logs it once with its stack, and the leader's serve ends and frees the slot;
     witness: validation throws an I/O error -> the serve settles, the slot is free, a second
     catch-up starts. `snapshot-transfer-receiver.js` and what the abort vocabulary needs are
     assigned to B14; if no existing abort reason fits, the implementer stops with a design
     (a new reason is a wire value). This also closes the class N2 (any schema-level vector
     that throws in a table read becomes an abort, not a wedge).
     Also required: N7 (a direct test of `readHostAdmission`; throwing-predicate witnesses at
     the two other sites) and N8 (local scrub of a pinned copy whose outcome format is not
     CURRENT must keep answering the typed IMAGE_REJECTED: establish and repair).
     ROUTED: N1 remainder (the leader's serve wait has no bound of its own) -> transfer owner;
     N3 -> gateway owner as its own quest: about 20 readers accept "any rows" from the gateway
     (two success conventions); `index-service.js:520` reads a refused PARTITIONS answer as
     zero partitions, so the unique-index safety check of `validateIndexCreation` passes
     (INFERRED; possible safety hole, to be verified first in that quest); N4, N5 (receipt
     list of the umbrella), N6 (B02's file).

199. (2026-11-28T13:02:18Z) B14 receiver abort design ruled (implementer found: no existing abort reason means "receiver could not complete"; the leader ends its serve and frees the slot on ANY abort frame; no consumer branches on the reason; abort frames are not validated against the vocabulary on decode). RULING: new wire reason `receiver_failed`; cleanup identical to the existing `publication_invalid` path (no new removal on either path; leftover unvalidated generations get a read-only trace and, if unsafe or never retired, a finding for the checkpoint-store owner); the mapping goes at the ONE place that covers every receiver-local exception (driver level if chunk-phase exceptions wedge the same way on the head: census first); one total, type-safe description of a thrown value shared with the C2 fault report; cancellation unchanged.

200. (2026-11-28T13:03:51Z) LOCAL LANES: the single heavy lock had become the bottleneck (queue at 13:03Z: a 50-minute verifier batch running, six jobs waiting 4-7 minutes each, among them eslint on five files and small read-only node scripts). Added `tools/light.sh`: light commands only (a static check on named files, a read-only script, one quick test file), two at a time across all agents, one P-core (cpus 6,7) or two E-cores (16,17), niced, memory and temperature gated, killed after 180 s. `tools/heavy.sh` unchanged and still the only lane for test batches, mutants, generators, knip, duplication, deps, the hook (one at a time: owner rule). Rules file section added; running agents told by message. TR-13 agent stopped (it re-delivered its finished report four times while a child waited in the lock queue).

## 2026-11-28T13:12:06Z (real clock): OWNER TARGET

201. OWNER (binding, two messages): "We need something that give an order of magnitude speedup,
     or find out if it is impossible and why"; "I am OK being 2 or maybe three times slower
     than TiDB, but 32x or even 10x is just not OK". The programme's criterion becomes the
     RATIO TO TiDB on the Scenario A mix (target <= 3x on GCP), not a percentage.
     Reference figures extracted from `data/tidb-comparison/raw-observations.ndjson` (GCP, 24
     Nov, 100-transaction smoke runs, records classed not admissible), p50 of committed first
     attempts, ms, new_order / payment / delivery / order_status / stock_level / mix-weighted:
     TiDB 96 / 19 / 49 / 9 / 15 / 60 (3 runs); PostgreSQL single 36 / 7 / 14 / 5 / 6 / 22
     (3 runs); Patroni sync RF3 36 / 9 / 15 / 3 / 5 / 23 (2 runs); Lagrange 4133 / 2890 / 3483
     / 666 / 398 / 3375 (1 completed run, older build); lab three hosts 27 Nov 3070 / 1620 /
     2401 / 739 / 384 / 2325; one host today baseline 1468 / 988 / 730 / 163 / 255 / 1164 and
     T-D 1085 / 842 / 808 / 198 / 242 / 917.
     MEASURED today (`tools/synced-commit-bench.cjs <repo with node_modules> <dir> <n>`): one
     synced SQLite commit (WAL, synchronous FULL): adams-gamla SATA SSD 0.96 ms p50 (p99 2.7),
     controller NVMe 0.69 ms, controller HDD 44.6 ms; tv-dator NVMe to be measured after the
     A/B. One consensus round costs about 77 ms on one host in BOTH arms (1468/19 = 77.3,
     1085/14 = 77.5; payment 58-65) against R1's primitive model of about 4.5 ms: an
     unexplained factor of about 15 in the cost of a round. The retained node logs carry no
     per-write timing (no CDC_WRITE / QUERY_LIFECYCLE records at this log level).
     ACTIONS: (i) R2 "anatomy of one round, measured" (Opus) -> `reports/r2-round-anatomy.md`;
     (ii) R3 "target commit path: fewest sequential rounds, what each seal and owner decision
     costs, feasibility verdict against 3x TiDB" (Fable) -> `reports/r3-target-commit-path.md`;
     (iii) tv-dator is reserved for R2's measurements after the one-host A/B ends; the
     three-host T-D comparison is postponed (T-D is worth about 20%, not the target).
202. B04 stage 3 done (snapshot `1f702158584bbdc250e4f2be1b280ce513cfc870` = stage 2 + two test
     files): four characterization witnesses green on head and candidate, each red on its
     mutant (M2, M7, M8, M1). Ready; lands after B14 and B02; seal refreshed at integration.
203. TR-02 verified: APPROVE WITH CONDITIONS. Must fix: (1) one assertion became weaker (the
     ledger-hold test reads a keyed cache where it counted dispatches in an append-only list:
     duplicate dispatches to one replica now collapse): assert on an append-only dispatched
     list; (2) `test/shards/subsystem-classes.json` not regenerated. Ruled: (3) the test
     "resolves partitions when table metadata is only available via tables.getAll" is green
     through `find`; the product's `getAll` branch
     (`sql-query-engine-table-routing-methods.js:246-253`) is reachable only by a camelCase
     `tableId` row = a legacy fallback: finding for the no-legacy cleanup (delete branch and
     test together, later); no change now, listed as green for a different reason.
     Extensions assigned to the TR-02 implementer: the three "Relation does not exist" files
     state their own schema built from their DDL with the product builders (no default schema
     in the helper); the local-read stub states its role through the live `getRole()` the
     product reads since 4cefa20f3; a negative witness that the product refuses a cache
     without `find()`. Findings: 37 importers of the fake `createMockSystemCache`, 18 files
     with their own, 214 files with inline cache literals; a guard is proposed (ratcheted).

204. (2026-11-28T13:15:34Z) OWNER: "please make sure to wip push changes regularly, or create a pr which is similarly updated". DONE: integration branch pushed; draft PR #240 (https://github.com/psvensson/lagrange/pull/240) follows it; 15 candidate snapshots pushed as `wip/oltp-20261128/<name>` (preservation pushes: the hook skips the proof gate for non-main refs; a PR to main triggers only hosted `ci.yml`). Tool `tools/wip-push.sh` + list `lab/wip-snapshots.tsv`: run after every integration commit and on every new snapshot.

205. (2026-11-28T13:19:18Z) TR-01 verified: REJECT on one point, everything else confirmed: the hand-rolled "inert" placement owner must be the PRODUCTION owner (the verifier attached the real leading owner in a scratch copy: all 39 files identical, 0 moves admitted, and it performs the ledger hold release the inert one never did). Corrective attempt with the implementer: real owner via `createReplicaPlacementOwner`, leading; the apply-change listener port added to `createMockCache` with the port`s semantics (no no-op adapter in the helper); subsystem classes regenerated; attributions corrected; the census file`s transport double answers what production answers. TR-08 corrected (snapshot `3a65afd66eee5173f13da7802d4dcd33c1994aab`: replica id required, helper mirrors `genericCreateHandle` field for field) and TR-13 are with ONE grouped Opus verifier (for TR-13 the question put hardest: is "durable record present, table not yet created" a legitimate production state, i.e. was the old fixture order a real scenario and the product`s refusal a regression). TR-02 conditions and three extensions sent to its implementer (ruling 203). R2 (round anatomy, Opus) and R3 (target commit path, Fable) launched; research worktree `oltp-round-anatomy-20261128` on main.

206. (2026-11-28T13:22:21Z) T-D one-host comparison COMPLETE (three interleaved rounds on tv-dator, `lab/td-experiment/ab-first-look-tv-01/`): per-run new_order p50 baseline 1637 / 1392 / 1618, experiment 1183 / 1017 / 1350; payment baseline 946 / 1002 / 1171, experiment 850 / 786 / 962. Pooled (n about 100 per arm and kind): new_order p50 1479 -> 1229 (-17%), mean 1637 -> 1298 (-21%), p90 2523 -> 1980 (-22%); payment p50 1033 -> 850 (-18%), mean 1141 -> 912 (-20%), p90 1749 -> 1284 (-27%). Every experiment run is below every baseline run for both kinds. Conflicts (40001) 29-40 baseline, 31-45 experiment: no difference. First look only (substrate ladder). tv-dator is now free and reserved for R2.

207. (2026-11-28T13:23:13Z) TR-07 finished: snapshot `5db4f10fbe6f2f549b06b41607dbc77680e97223` (five integration tests answer writes through the existing `committed-write-answer.js`, built with the product`s own builders; helper: `changes === null` now means "count not retained" where it defaulted to 1): 3 of 5 green; `runtime-access-policy-live-validation` now fails on the missing replica serviceId (TR-08`s cause in a file TR-08 did not own: assign after both verify); `node-join-replica-activation` now fails on a PRODUCT finding: `node-registration-owner.js:112-120` wraps the failure and `isRetryableControlPlaneError` classifies the wrapper by a message fragment as retryable (unwrapped: terminal) = a new PRODUCT-FIX package (classification must follow the typed cause; message-fragment classification is a class). Added as a third candidate to the grouped verifier of TR-08 and TR-13.

208. (2026-11-28T13:24:53Z) T-D final snapshot `aa97367886bbe65c4206c5d89e40d86f698c0340` (S14 witness, reader census through the next consumer, transition record; the three duplication hints are main`s own): with an Opus verifier (hardest questions: a crash-point enumeration of its own; whether any interleaving can open an empty participant session and commit with staged writes lost where the base cannot; the implementer edited the SEALED quest statement in quest.json: what the process requires instead). B11 re-anchored (snapshot `d5a1a76196f387e838672b6b0055976a677a36a3`, no conflicts, nothing owed from the plan; 27 ambient findings -> 0, split proven by syntax tree, lab 5 files green): with an Opus verifier.

209. (2026-11-28T13:25:52Z) TR-14 finished: snapshot `a94deaabb656a6f3ae8c0e508262289d03e6148a`, all 6 files green (six single-file fixtures, no src change). With an Opus verifier; hardest point: in `message-group-cdc-receiver-admission.test.js` the SETUP of the subtest "C1 a committed receipt settled before its parent retired never answers success" was reordered because since 5e5f5ffa8 the delivery rejects with `cdc_committed_acceptance_unknown`: does the reordered test still build the race its name states, or should the new refusal be asserted in the original order, or is it a product finding.

210. (2026-11-28T13:26:57Z) B02 stage 2b done: snapshot `19adf5551ac4508a622c97f5a4bb1f766312f279` (named obsolete-field refusal and its code deleted; hook checks 0 on 17 files; drain test green; L9-RETENTION-2 fails 10 of 10 on carinas-windows on the UNCHANGED main and 9 of 9 on the candidate, intermittent on slower hosts = a pre-existing red tied to host speed). With an Opus verifier; hardest point, NOT ruled by me: on the head a committed entry carrying a malformed custody command made the application fail closed; on the candidate it is consumed as recorded-only. R3 interim (`reports/r3-interim.md`): read-only 3 rounds today, writes 9 + 2P; trimmed protocol without superseding a seal: 0 and 5 + P; protocol floor: 4 for any write; nothing durable before COMMIT: 3 (2 if answered at the decision); commit implied by prepare records: 1. Necessary for every design: statement cost c <= 6 ms and round cost r <= 51 ms; sufficient r: 9-12 ms (floor), 13-17 (no durable state before COMMIT), 39-51 (implied commit). Verdict: possible only if R2 brings the round down.

211. (2026-11-28T13:28:01Z) T-B RE-VERIFIED: APPROVE WITH CONDITIONS (snapshot `bbac92457`; B1-B4 and
     R2-R4 closed; `production-unchanged` holds: every changed product line classified, 13
     NEW base-versus-candidate scenarios identical in answers, mutations, deliveries, timers
     and async resources; in-process cost: one-write transaction 1243-1247 us base against
     1217-1265 us candidate; 16 plants, one uncaught). LEAD RULINGS: C1 the two generated
     INDEX.md paths are added to the epic's `authorizes` (done by the lead in the quest
     worktree); C2 the log gets the R09 supersession finding, the stage-4 attempt and the
     amendment of the COMMIT sub-phase set (8 -> 6), written by the lead with `solve note`
     once the last stage is in; C3 the dynamic-import deviation is ACCEPTED (literal
     specifiers, destructured bindings; the sealed guard keeps its measured base red of 9; the
     redundant existsSync pre-check goes); C4 the route is documented NOW in the three
     documents that list the diagnostics routes (Graduation Rule 1; the epic authorizes docs
     and architecture). Also to the implementer: F1 a test that fills the without-sample ring
     past 128; F2 the payload bound measured with production-shaped partition ids (1.9 %
     margin today) and ENFORCED by the builder, not only measured; F3, F5, F6 stated as limits
     in the transition record; F7 one name per meaning for the two fifo-wait figures. F4 (the
     sealed constraint `observation-point-cost` says "the only allocation is one operations
     array"; the code allocates a few small objects per operation; measured overhead 0-3 %):
     recorded as a finding on the constraint's wording, verified cost stands in for it.
     NOTE for R2: this candidate is the instrument that shows where a transaction's time goes
     on a real cluster (per phase, per COMMIT sub-phase, per metadata write).

212. (2026-11-28T13:32:33Z) OWNER: "note these findings and possible directions somewhere so that future agents know where to start". Written: `docs/development/scenario-a-latency-target-brief.md` on its own branch `handover/oltp-latency-20261128` (off main; committed through the real hook and pushed), copied as `reports/latency-target-start-here.md`; memory `oltp-latency-target-vs-tidb-2026-11-28.md` points to it and the MEMORY.md line is marked START HERE. Contents: target, reference table, the two organising facts, R3`s design table, the open question for R2, the directions that fit or do not fit the product (answer given to the owner on which TiDB techniques Lagrange could adopt), the owner decisions needed, what is built and on which wip branches, reading order. To be kept current.

213. (2026-11-28T13:33:10Z) S2 stage 3 done (snapshot `0f87b1bf2f73dcd502163a3d0a0a556ff2891be9` on `8658283ea`: conditions 1-4 met, the "later row" rule written once after 120,000 generated cases with 0 mismatches, 0 decision-boundary violations whole tree; literals 13 and navigability 9 remain for the size splits D5-D7 and designs D1-D4). NOT YET to verification: the formation drain test is slower on the candidate in ALL FIVE same-host pairings (3-5 %, about 14 s of 340 s, two hosts). Lead hypothesis to be tested, not assumed: V7 leaves a schema job to the 30 s recovery discovery poll where the base retried at once when leadership arrived a moment later; or V8`s extra await moves a pass across a timer boundary. Implementer runs base and three variants interleaved on one host, three rounds, with the test`s own phase counts; a V7 repair is proposed to the lead before it is built.

214. (2026-11-28T13:34:27Z) OWNER: "Then please start implementing these ideas when possible" (after the
     table of which TiDB techniques fit and the three decisions they need). Lead's reading,
     stated back to the owner: go-ahead for the fitting directions INCLUDING the three
     decisions (supersede the sealed per-statement participant-list write; supersede the
     sealed replicated FOR UPDATE reservation; a participant leader change before COMMIT
     aborts). Not covered: no-coordinator-record, single-partition one-round commit, thread
     pools. EXECUTION: (i) a stack branch `perf/latency-stack-20261128` = main + T-B + T-D
     (this is also T-D's landing condition L3: reconcile the telemetry catalogue and its
     pinned sequence with the removed ACTIVE write), built by an Opus agent now; (ii) stages
     from R3's roadmap as quests on top of it, each with design, independent verification
     and a measurement against the previous stage read off the telemetry export; (iii) the
     round-cost lever from R2 as soon as it names the dominant term. Order by latency bought
     per unit of risk; seals are superseded through the process (new quest records), not by
     editing sealed ones.

215. (2026-11-28T13:34:37Z) Handover brief committed through the real hook and pushed: branch `handover/oltp-latency-20261128`. B01 stage 3 done: snapshot `2828dcf8b37b07da912ec623076a03502980df38` on `8658283ea` (store 931 -> 780 lines, merge gate 798, write-metrics-base 800 via one builder `onwardSplitDescriptorIntent`; the baselined catch of `parseMetadata` re-keyed to the bytes module in three files with counts unchanged (353, 2684, 2674) and the 26 budget rows identical; lab 46 files: 0 subtest regressions). Its step-2 verifier is still running on the old worktree; the stage-3 delta (moves, re-key, builder) goes to that verifier as a delta when it reports. Finding for the workflow-store owner recorded by the implementer: a corrupt metadata string decodes as "no workflow", owned changes refuse RECORD_GONE, and a new registration can overwrite the row and silently drop owed grants or cleanup. Stack builder for `perf/latency-stack-20261128` launched (Opus).

216. (2026-11-28T13:35:46Z) OWNER CORRECTION of ruling 214's reading: "if you think you can make the sealed
     constraints work, then research and prove that they can indeed work, then we reverse the
     decision". So: (a) stages that reverse no sealed constraint are built now; (b) for each
     sealed constraint a stage would reverse, a PROOF PACKAGE comes first (why sealed, the
     replacement, crash-point and interleaving table, executable witnesses with real
     participant and recovery code, interleaving or model checking, measured gain), built on
     the experimental branch only; (c) the owner reverses on that proof; (d) only then does
     anything depending on it land. R3 told to separate its roadmap accordingly and to write
     the proof obligation per sealed constraint.
217. TR-02 stage 2 done: snapshot `5fc0ed577f57db9f6e1878a8c4760272cd979267` (weakened assertion
     restored; metadata regenerated; q8, q9 and dialect-wiring state their own schema from
     their DDL through one seeder; local-read stub states its role through `getRole()`; a
     negative witness for the `find()` refusal; duplication -3 clone groups and -103 lines in
     tests): the implementer reports 24 of 28 green with an inconsistent name list; the delta
     is back with the SAME verifier for confirmation and the true count.

218. (2026-11-28T13:39:00Z) B03 verified: APPROVE WITH ONE CONDITION (tests only): the characterization test does not pin which refusal wins for a doubly-invalid command (six order-swap mutants survive); the verifier supplied six cases, green on head and candidate, each killing one mutant. Source: 13 functions identical to head after inlining 26 helpers (the claim said 22); differential fuzz 96,000 pairs comparing answers, errors, durable rows, property-read order and prepared SQL order: 0 differences; knip 1319 -> 1311 with exactly the 8 intended identities gone; deleted `installRecoveryServiceCacheFence` was dead since its introduction and its purpose moved to the SERVICES write boundary in 1b021c220. A Sonnet agent applies the condition and the F6 wording; then integration (before B14 and B01`s stage 3, which each touch one line of its files).

219. (2026-11-28T13:40:43Z) R2 INTERIM (`reports/r2-interim.md`): the round is slow because ONE node's event
     loop is saturated, not because of consensus. Consensus layer alone, real runtime and
     store, three replicas in one process on NVMe: p50 6.2 ms per round (1.5 ms two fsyncs,
     2.3 ms two `setTimeout(0)` drains clamped to 1 ms each; tmpfs 3.8 ms; 180 extra ticking
     groups: 6-7 ms). tv-dator synced commit 1.4 ms. Real one-host cluster: node 1 = seed =
     only PG-wire endpoint = leader of nearly all partitions; with two clients of a one-row
     transaction node 1 ELU 0.999, loop delay p50 16 ms, 28-36 ms per round, 5.4 tx/s = about
     185 ms of node-1 loop time per one-row transaction; nodes 2-3 ELU 0.7. Right after
     formation with NO load node 1 ELU 0.98 for about two minutes (SELECT 1 16 ms; settled:
     1.5 ms, one-round update 13 ms). Next there: CPU profile of node 1, steady idle ELU, a
     less loaded endpoint, the telemetry image. CONSEQUENCE: the round floor (about 6 ms,
     about 4 without the timer clamps) is inside what R3's four-round design needs (9-12 ms);
     the levers are per-round CPU on the leader node, leader and endpoint concentration, and
     the two timer turns: none touches a sealed constraint.
220. TR-01 corrective attempt done: snapshot `365ffb270ab3f2d8acb9d49e3fc785926020180d` (the
     production owner attached, leading; the mock cache has the apply-change port with the
     real cache's synchronous semantics, in its own module; census file now green 4/4; 208
     files on the lab: 27 green now, 7 red later causes, 0 regressions). Delta back with the
     SAME verifier.

221. (2026-11-28T13:44:08Z) R3 FULL REPORT (`reports/r3-target-commit-path.md`). Verdict: POSSIBLE on two
     conditions the protocol cannot supply by itself: a round of at most about 10 ms (for the
     four-round design at c = 3 ms; 13 for three rounds, 19.5 for two, 39 for one) and a
     no-round statement of at most about 6 ms. At r = 5, c = 3 the four-round design gives
     158 / 38 / 68 / 12 / 12 ms, mix 100 ms = 1.7 x TiDB. Roadmap: stage 1 lazy coordinator
     row (read-only 0 rounds; needs a SMALL owner decision: the typed refusal moves from BEGIN
     to the first write; supersedes an architecture sentence and seam item S4b); stage 2
     decision write retried to a known outcome + PREPARED status dropped + settlement after
     the answer (14 -> 11; NO sealed constraint); stage 3 "design A" one record born frozen at
     COMMIT, digests in the decision, participants table retired (4 rounds; reverses sealed
     constraints of two quests: PROOF FIRST); stage 4 locking reads as leader-memory claims
     (reverses a sealed quest: PROOF FIRST; the benchmark adapter strips FOR UPDATE today:
     with it honoured new_order pays +11 rounds); stage 5 (3, 2 or 1 rounds) only if a round
     cannot be brought under about 10 ms. R2's interim puts the round floor at about 6 ms
     (4 without the timer clamps), so stages 1-4 plus the round-cost levers are the plan and
     stage 5 is not needed on present evidence.
     LAUNCHED: stage 2 design (Opus; design first, stop for review; then implementation on
     the stack branch); stage 3 proof package (Fable): why sealed, design A precisely, an
     exhaustive explicit-state model of today's protocol and of design A with five
     invariants, the crash table, the witnesses still needed, the readers of what would be
     retired. Stage 4's proof package and stage 1 (after the owner's small decision) follow.
222. Verdicts: TR-13 APPROVE and TR-14 APPROVE (integrating through the real hook); TR-08
     and TR-07 APPROVE WITH CONDITIONS (a Sonnet agent applies them: separate entity and
     replica ids in the derivation test; a conformance test driving the product's exported
     `createGenericReplica`; refuse `changes: null` without settledReplay in the helper; the
     product's wording for a routed write failure; the runtime-access file's replica context;
     a negative witness for the PARTITIONS open refusal). PRODUCT FINDING confirmed by probe:
     `isRetryableControlPlaneError` applies the typed decision to the top-level value only and
     then matches 13 message fragments on every linked failure ('closed' matches "enclosed");
     the registration wrapper turns a terminal failure into a retryable one: its own product
     quest (take the typed decision from the linked failures first; delete the fragments
     that have typed codes). B03 condition applied: snapshot `ce2488c00e7b` (six precedence
     cases; A1-A6 each red on exactly one): integrating after TR-13/TR-14. S3 re-anchored:
     snapshot `69b70fc3aeb3` on `8658283ea`: no conflicts, codemod identical to the verified
     run, `test:deps` 0 violations, package surface 368 names equal to main's, one flaky file
     green alone on both trees: integrates after B03 (WIP path for the commit: two files
     carry literal findings and four oversized files lint findings identical on main).

223. (2026-11-28T13:44:32Z) B11 verified: APPROVE WITH ONE CONDITION (test only): the characterization test of the revision-source module does not pin the node_modules filter (one mutant survives); the fixture gets two nested dependency entries. Differential base versus candidate over 49 revisions and file contents: 0 mismatches; the 27 ambient repairs call module-load captures with the same receivers; split proven independently; overlap with T-C on `comparative-benchmark-revision-source.js` merges cleanly (T-C appends a function); these are benchmark-producer paths: the commit hook regenerates benchmark artifacts and the recompute check passes. Condition with the implementer.

224. (2026-11-28T13:46:16Z) R3 FINAL (amended for the owner's two-track instruction; supersedes ruling 221's
     stage numbering). TRACK 1, no reversal, built now: (1) read-only COMMIT answered when
     its sessions are released, writes as owned settlement (read-only 3 -> 1); (2) decision
     write retried to a known outcome, PREPARED status dropped, settlement after the answer
     (14/13 -> 11/10); (3) BEGIN answers after the local can-persist check, insert durable
     before the first participant request; (4) all rows of one locking statement in one
     reservation proposal. R3's author reads stages 1 and 3 as "no reversal" by the seam text,
     not by a recorded ruling: the Track-1 design must verify that. TRACK 2, each behind a
     proof obligation: PO-1 participant set written once at COMMIT (gain P rounds; sealed
     after the 2026-10-11 finding that recovery from a stale cached row rolled back over a
     durable COMMIT); PO-2 PREPARE evidence only in the decision (1 round); PO-3 locking read
     as a partition-leader claim (1 round per locked row); PO-4 row created at COMMIT (1
     round; a durable trigger pins the first row's shape). A0 (end of track 1) needs r <= 3.9
     ms at c = 3; A0 + PO-1 6.5 ms; design A 9.8 ms. Rounds: A0 6 + P and read-only 1.
     The "small owner decision for stage 1" I put to the owner under ruling 221 is WITHDRAWN:
     creating the row at the first write or at COMMIT is PO-4 and goes through proof.
     AGENTS: the stage-2 design agent now designs all of Track 1 (stages 1-3); the stage-3
     proof agent's scope is PO-1, PO-2, PO-4 with a verdict per obligation and a model that
     checks each increment; a new Opus agent builds the PO-3 proof package
     (`reports/po3-proof-package.md`), including the no-reversal alternative (one round per
     locking statement). Brief updated on its branch.

225. (2026-11-28T13:53:57Z) TR-02 delta: conditions 1 and 2 CONFIRMED, true count 25 of 28 green (red: managed-split -> TR-10; provision-partition-waits and sql-query-engine.test -> TR-05), no regression. One NEW blocking condition: the added negative witness pushed `table-creation-service.test.js` from 1495 to 1518 lines (ceiling 1500); a witness already exists there asserting only `TypeError`: delete the new test, tighten the existing one to the exact message. With the implementer. FINDINGS routed: (i) the shared fixture `tableRowFromDdl` writes a per-column `dataType` the product`s CREATE TABLE does not write, and the PG describe step prefers `dataType.name`: the OID expectations of the q10 and describe-contract tests hold because of the fixture; a product-created table probably describes BIGINT and BOOLEAN as their storage type (INFERRED): product question for the PG-wire owner; (ii) two versions of the local-leader role rule (CDC routing strict `getRole()`, routing metadata `getRole()`-or-`.role` fallback: `sql-query-engine-routing-metadata-methods.js:481-482`): no-legacy cleanup.

226. (2026-11-28T13:55:06Z) B11 condition applied: snapshot `54002e148192b88a06da389cc673371deb76f69e` (fixture with nested dependency entries; the filter mutant is red; const sorted): queued for integration after B03 through the real hook. Integration so far today: TR-13 `a2961693d` committed (12 commits on main); TR-14 in the hook.

227. (2026-11-28T14:02:47Z) R2 FINAL (`reports/r2-round-anatomy.md`). A round is about 6 ms of consensus
     (P0: two fsyncs 1.5 ms, two timer clamps 2.3 ms, return trip and CPU); the rest is
     QUEUEING on the coordinator leader's event loop: R = 6.3 + k x D (D the leader's loop
     delay; k = 2 with the endpoint on the leader, about 4.5 when routed), fitted on seven
     conditions within 14 %; D = 5.7 / 17.5 / 64 ms with 1 / 2 / 4 clients. WHY the loop is
     saturated: a one-row write transaction commits 36.8 Raft entries: 13 for the protocol and
     23.4 MESSAGE-GROUP proposals that propagate the rows of `sql_transactions` and
     `sql_transaction_participants` to every node's cache (`cdc-table-policy.js:187-205`;
     each delivery is a Raft proposal: `message-group-cdc-committed-acceptance.js:146-188`);
     about 125 ms of leader-loop time per one-row transaction; every node about 17 % of wall
     time blocked in synced commits; CDC 18-25 % of the leader's CPU; idle ELU 0.41-0.47 on
     every node. Measured levers: draining on setImmediate instead of setTimeout(0): 6.45 ->
     3.22 ms per round in-process (touches sealed `rs-raft-admitted-inbound-liveness`).
     c: SELECT 1 0.8-0.9 ms idle; autocommit point read 2.2-2.6 ms; a read inside a
     transaction 5.9-13.8 ms (participant hops queue on the same loops).
     LEVERS ranked by R2: (1) stop propagating coordinator rows through message-group
     consensus (-23.4 of 36.8 entries; no sealed text found in 2 of 7 hits read); (2) spread
     coordinator tables / run the coordinator on its metadata leader (touches TX1 seals);
     (3) group commit or a writer thread (touches O4 and a sealed ordering constraint).
     ACTION: lever 1 design launched (Opus): full reader census of the two tables' cached
     rows, replacement by the durable owner, all seven sealed-text hits read, entries per
     transaction before and after -> `reports/lever1-coordinator-row-propagation-design.md`.
     Image `lagrange:r2-tele-bbac92457e6c` (telemetry build) kept on tv-dator.
228. B08 verified: APPROVE WITH CONDITIONS (C1 a doc comment detached by an extraction; C2
     the record names BOTH navigability census sites the change re-hashed in
     `distributed-write-coordinator.js`: the catch of `executePartitionStatement` and the
     two-source read moved into `buildParticipantFailureAnswer`: for the navigability owner).
     Five of nine mutants survived for lack of witnesses on the write path (gaps on main):
     the implementer adds them, tests only.

229. (2026-11-28T14:17:39Z) Integration: B03 committed `a10d316a4` (real hook); 14 commits on main, pushed;
     B11 in the hook next; S3 after it. TRACK-1 DESIGN received (`reports/stage2-design.md`):
     stage 1 (read-only COMMIT answered at release: 3 -> 1) and stage 2a/2b/2c (decision write
     to a known outcome through the existing `runRetryableControlPlaneWrite`; PREPARED status
     dropped; settlement after the answer: 14/13 -> 11/10, ROLLBACK 5 -> 3) reverse no sealed
     STATEMENT; stage 3 (BEGIN answered before its insert) DOES (receipt test W10c and seam
     text :429) and moves to the proof track with PO-4. Lead rulings: re-pointing the crash
     points of three receipt-bound TX1 tests is a supersession through the process, shown to
     the owner before 2b/2c land; settlement bounded per client session; ROLLBACK settles
     after its answer; settlement rows and status in one parallel round; freeze-write retry
     is a follow-up. ADDENDUM ordered ("2d"): the coordinator keeps EVERY ended transaction in
     `workflowsById` and the sweep scans it every second: measure, then bound it exactly
     (ended and settled and no reader). An independent design review (Fable) is running;
     implementation waits for it and for the stack branch. Build order: 1, 2a, 2d, 2b, 2c.
230. T-B stage 6: snapshot `18f90d2e64bbce84b852af90a7a9a3be0f9efda5` (the answer bound is
     enforced by paging with `nextSinceSequence` / `moreFollows`; restore-time telemetry
     handle; docs; ring test; two names for the two wait figures): delta with the SAME
     verifier. B05 stage 2: snapshot `c21de8edb3249be39df0b2c8dd78fa5adede0056` (trace as a
     required argument, WeakMap deleted; eleven awaited phases with characterization tests
     green on unchanged src first; hook checks 0 except two complexity rows in a file outside
     its plan; lab 34 files: nothing green on main turned red): the implementer adds its new
     tests to the curated impact contracts (ruled: yes) and regenerates the node index; then
     an Opus verifier.

231. (2026-11-28T14:22:57Z) T-D VERIFIED: APPROVE WITH CONDITIONS; nothing wrong in the six src files (own
     13 crash cells, 9 real-participant cells, 7 answer cells: base and candidate decide the
     same everywhere). The candidate REMOVES an anomaly of main (cells G3, G4): when the
     ACTIVE row write was refused the statement was told it failed (INTERNAL_ERROR) while its
     row was committed, and after a leader change the next statement re-opened an empty
     session. Conditions: (1) the sealed statement restored in quest.json (DONE by the lead:
     the file now differs from HEAD only by `sealedAt`); S14 recorded as a decision finding;
     (2) log entries: assignment with the changed paths, attempt, supersession findings per
     changed assertion and the es6-owner-safety receipt, a decision finding on the
     "before implementation starts" clause (ruling 117), then the verification entry;
     (3) landing conditions L1-L3 all still required; after the rebase onto the telemetry
     export the delta needs its own review (the stack branch is that rebase); (4) four test
     files re-run on the lab at the final snapshot. Two guard holes (a mutant that restores the
     ACTIVE write only on the AUTHORITATIVE read path survives; a failed BEGIN marked begun
     survives): the implementer closes both. FINDING for the TX1 owner (pre-existing, both
     trees): after a sibling BEGIN failure the sibling that did begin stays unmarked; after a
     leader change its re-BEGIN drops its earlier read set and COMMIT succeeds (a stale read
     may commit undetected: INFERRED). Also pre-existing: read-only sessions of a crashed
     coordinator are never released by recovery.
232. TR-02 final snapshot `7e64ed868d5e7b25a463343bc28469a5599f1ad5` (file size back to 1495;
     existing collaborator test asserts the exact message, red under the mutant; helper comment
     corrected; `id TEXT` kept in dialect-wiring because the test binds a string): the
     verifier's last condition is met by a mechanical delta; queued for integration after B11.

233. (2026-11-28T14:25:28Z) B02 VERIFIED: APPROVE WITH CONDITIONS (snapshot `19adf5551`). LEAD RULING on
     the apply behaviour (the verifier measured TWO changes for a committed custody command:
     (a) with an unknown field: APPLIED on the head, now consumed as recorded-only without
     custody; (b) with a retired field name: failed the application closed, now consumed):
     CONSUME STANDS for both: it is the custody owner's existing path for every other
     malformed custody command, a deterministic no-op on every replica; the proposer's waiter
     is answered success false and retries. Ruling 181's measurement confirmed again by the
     verifier (no release tag contains the names). Conditions: C1 integration order B14 ->
     B02 -> B04 with a stated resolution (B02's private effects-table name and SQL move into
     B14's one owner; two adjacent-line merges with B04); C2 a witness that a custody command
     for another partition holds no custody (a mutant survives), plus a fence-takeover
     witness in a green file; C3 record corrections. Added by the lead: a witness that the
     proposer of a consumed malformed custody command is answered success false and the
     group stays usable. FINDINGS routed: the production custody proposer bypasses the
     admission module (its origin has no production caller, so "refused at admission" acts
     only at apply); a consumed malformed custody command leaves no log line or outcome row
     on other replicas; the exact-field-set idiom is copied across modules; three more
     identity-keyed module-state sites. L9-RETENTION-2: the fixture takes one release census
     and never retries on STALE; a fast host converges inside the window (the test's own race
     is the leading hypothesis; a product ordering defect is not excluded): owner trace owed.

## 2026-11-28T14:29:25Z (real clock): OWNER: CREDIT BUDGET

234. OWNER: "You are burning credit at a high rate. Please prioritize which things to focus on
     so you trim number of active agents down to six." DONE: ten agents stopped; SIX remain.
     From now on: at most six agents at once; a new one starts only when one finishes; no
     Fable-model agent beyond the two running; small follow-ups are batched into one agent;
     the lead reports less often (on results, not on waits).
     KEPT (in priority order): (1) stack builder for `perf/latency-stack-20261128` (the base
     of all latency work); (2) the independent review of the Track-1 design (gate before any
     latency code); (3) the design for stopping coordinator-row propagation (two thirds of a
     transaction's consensus traffic); (4) the proof package for PO-1, PO-2, PO-4 (what the
     owner needs before reversing sealed constraints); (5) B14 implementer (its snapshot
     receiver repair unblocks B14, B02 and B04); (6) B01 verifier (near its end).
     PAUSED, to resume ONE AT A TIME as slots free, in this order:
       a. T-B delta confirmation (verifier a900ac6062437e384; snapshot `18f90d2e6`): the
          measuring instrument; then the lead's log entries.
       b. F1 product fix (false "not committed" answer; ruling 236); Track-1 implementation is deferred (ruling 236).
       c. B05: two small changes (impact contracts, node index) then a verifier
          (implementer af7e2a1aad05824ca; snapshot `c21de8edb`).
       d. S3 integration (snapshot `69b70fc3a`, ready; lead does it, no agent) and B11, TR-02
          (queued in the hook).
       e. TR-01 delta confirmation (verifier ac828ef258b320b85; snapshot `365ffb270`).
       f. One Sonnet agent for ALL remaining tests-only conditions: B08 witnesses and doc
          comment (was ade222a446c419a67), B02 witnesses and record (a89022ec63b7e2712; then
          re-anchor after B14), T-D guard holes N1/N2 (ac3fbbe3eb9831b7c), TR-07/TR-08/TR-13
          follow-ups (a6982a9ccf06fb419; partly done in the worktrees: check `git status`).
       g. S2 drain-slowdown experiment (a212b9c39c974bc90; 12 lab runs): the repair stays out
          of the integration branch until it is explained.
       h. PO-3 proof package (a6bfeda81fe2f5825): locking reads cost nothing in today's
          measurements (the adapter strips FOR UPDATE), so it is last.
     NOT STARTED and deferred: B07, the remaining test-repair packages (TR-05, 06, 09, 10, 11,
     12, 15, 17-20, 36, 39, 42, 48), S2's size splits, the navigability detector correction,
     the constant-key quest, the gateway-reader quest, the three-host and GCP measurements.

235. (2026-11-28T14:39:11Z) LEVER 1 DESIGN (`reports/lever1-coordinator-row-propagation-design.md`): no node
     needs the rows of `sql_transactions` / `sql_transaction_participants` in a cache for any
     decision. The one deciding reader is recovery discovery (startup replay and the 1 s
     sweep, on every engine, a hint re-read from the owner before acting). REPLACEMENT: the
     engine whose local replica leads a `sql_transactions` partition, after its term-start
     barrier, reads its own replica through the existing status index (non-terminal rows
     only, 256 per pass) and restores in the same synchronous turn; nobody else discovers.
     Entries per transaction: one-row write 36.8 -> 12.4, new_order about 104 -> 36, payment
     about 87 -> 30, read-only about 11 -> 3. History scan today 6.5-13 us per past
     transaction per second on every engine; after: zero on non-leaders, O(open) on the
     leader. Nothing pins the policy; the third table was moved out in March with only a
     policy test. Two records need supersession and go to the proof track: the TX1 design
     sentence "Cache rows discover exact IDs only" (the invariant "owner re-read before any
     stage" is kept) and the restart-milestone receipt's fixture. LEAD RULINGS: Q1 discover
     on status alone, with the witness; Q2 the obligation drive applies the same rule as
     recording, owed rows of these tables stay inert and reported, retirement to the
     retention owner, with a witness that the lane does not retry forever; Q3 yes; Q4 256;
     Q5 supersession inside this lever's quest, shown to the owner before landing; Q6 lever 1
     is built BEFORE stage 2d, which then needs no cache guard; Q7 each partition's leader
     sweeps its own rows. BUILD: the designer implements on worktree
     `perf-lever1-20261128` (branch `perf/lever1-coordinator-row-propagation-20261128`, cut
     from the stack's telemetry commit `fab0dce8a`), experimental branch only; then an
     independent verifier; then measurement (entries per transaction by commit-index deltas,
     leader loop delay, one-host interleaved latency).

236. (2026-11-28T14:41:19Z) TRACK-1 DESIGN REVIEW (`reports/stage2-design-review.md`, independent): every
     stage APPROVE WITH CONDITIONS; nothing found that tells a client COMMIT while
     participants roll back on a path the design ADDS. But:
     F1, A DEFECT ON MAIN (measured, cells S4b, S4c, S2L): a COMMIT that fails after the
     freeze and before any decision is attempted (an evidence-row write whose answer is lost;
     today also a fault on the PREPARED status write) answers the client
     `commitPointReached: false` (PG-wire: "no changes were committed"); if no ROLLBACK is
     recorded before the deadline (coordinator lost), another engine finds complete evidence
     and records COMMIT. The client was told nothing committed and the transaction commits.
     Rule that closes it: after the freeze, "not committed" is answered only once a ROLLBACK
     decision is RECORDED by the same executor; otherwise in doubt. Its own product fix
     (class fix, TX1 owner), queued ahead of Track 1.
     F3: a decision write answered success WITHOUT a row count is taken as recorded on the
     test double (production reachability unproven); F4: defining "read-only" by an empty
     participant registry would answer COMMIT OK for a transaction whose enlistment was lost.
     Design errors found: the per-session settlement bound either deadlocks with recovery or
     drops backpressure; the retry owner turns a non-finite timeout into 30 s and classifies
     by message text; the named write identity leaks on read-back exits (shared bound 4096);
     one agreed-seam sentence (OD:39: after durable COMMIT, failures yield an in-doubt answer)
     is contradicted literally by 2c; the telemetry would lose slow and failing settlements.
     THE REVIEW'S POINT ON GAIN: stage 1 and 2c MOVE work, they do not remove it (proposals
     31 -> 30); under a saturated leader loop latency follows work, so their gain is an upper
     bound. LEAD DECISION (priority under the six-agent budget): Track 1 is NOT built now.
     Order: lever 1 (removes two thirds of the entries) -> measure -> the proof packages that
     remove real work (PO-1 manifest once, PO-2, PO-4) -> then Track 1's 2a and 2b with the
     review's conditions A1-A5, B1-B2; stage 1 and 2c last, only if the measured loop is no
     longer saturated, and 2c only after the seam owner reads OD:39.

237. (2026-11-28T14:46:08Z) LEVER 1, rule changed before any code (the implementer stopped as instructed): "only the table leader discovers" has a state with a leader and NO discovering engine (the leader replica on a node still starting up: a replica can lead as soon as its participation gate opens, the SQL engine activates recovery only at the end of bootstrap or join; no overall startup deadline bounds it). RULING: every engine with an active sweep discovers from its own LOCAL replica of the table, leader or follower (same status index, 256 per page; term-start barrier only where it leads): one path, no cache, no hop; up to RF engines discover instead of N. Discovery stays a hint: the authoritative re-read before any stage is unchanged and gets a witness with a lagging follower. Activation`s first pass uses the sweep`s error handling (today a throwing activation leaves the node with no sweep at all). Readiness semantics unchanged in this change; FINDING for the bootstrap-readiness owner: the full-readiness probe requires the one-time activation replay to finish without failure, so one unresolvable eligible row may keep a restarted node`s readiness false until it restarts again (INFERRED). S3: the real hook refused only for findings identical on main (lint in four oversized test files; literals in files of batches not yet landed): committed through the WIP path; `test:deps` on the integration head running.

238. (2026-11-28T14:48:44Z) STAGE-3 PROOF PACKAGE delivered (`reports/stage3-proof-package.md`; model and
     witnesses under `lab/stage3-proof/`). An explicit-state model (plain Node, breadth-first,
     one harness for today's protocol, every increment and design A; coordinator crash,
     participant leader change, lost or duplicated messages, refused or answer-lost
     coordinator writes, 1-2 concurrent resolvers, deadline, hold sweep; up to 5.5 million
     states per variant; liveness by backward reachability) gives: NO increment violates an
     invariant its base satisfies. VERDICT: the sealed constraints can be reversed one at a
     time in the order PO-2, PO-1, then PO-4 (after PO-3). Conditions: PO-2 deletes the
     COMMIT-from-evidence branch of recovery (never beside the new rule); PO-1 needs "no
     PREPARE before the frozen manifest is durable", applies only to transactions WITHOUT a
     locking read until PO-3 (the model confirms the unsafe cell: stuck after 3 steps), and
     makes the participant hold sweep the release owner of unnamed sessions; PO-4 is a
     durable-format change (insert trigger) and moves the no-leader refusal from BEGIN to
     COMMIT. The checker rejects the unsafe variants it should (PREPARE before the frozen
     manifest violates in 10 steps).
     TWO DEFECTS OF TODAY'S PROTOCOL, both witnessed on main with real code:
     F1 (invariant v): the client is told nothing was committed and recovery then commits
     (17 steps; one fault suffices: a coordinator cut off from the coordinator tables after
     the last PREPARE; at the deadline the owner's sweep wants ROLLBACK and every other
     engine's wants COMMIT: whichever insert lands first wins). PO-2 closes it; dropping only
     the PREPARED status write does not. Same finding as the design review's F1.
     F2 (invariant iii), DATA LOSS: a transaction COMMITS WITHOUT the statements staged
     before a participant lost its session: a copy of BEGIN still in flight is delivered
     after a leader change, opens an EMPTY session, PREPARE succeeds on it, COMMIT answers ok
     (witness on the real participant: three statements answered ok, COMMIT ok, only the third
     row applied; and: COMMIT ok, no row applied). The transport precondition is INFERRED; the
     product re-delivers BEGIN after a router timeout by design. Same in today's protocol and
     in design A; gone in the model when PREPARE names the staged statements.
     NEXT (after the stack branch exists; one agent): the PO-2 prototype with executable
     witnesses of its differing cells on the real participant and recovery (it is the first
     reversal to bring to the owner and it closes F1), and the repair design for F2.

239. (2026-11-28T14:52:33Z) S3 integrated: `f78fc01ce` (WIP path, for findings identical on main in four
     oversized test files and in files of batches not yet landed); `test:deps` on the
     integration head: no violations (6493 modules, 33432 dependencies). 17 commits on main,
     pushed; PR #240 follows. From now on every integration runs `test:deps` (0 expected).
     B01 VERIFIED (steps 1 and 2): APPROVE WITH CONDITIONS: C1 the 801-line file (already
     repaired in stage 3 by the one builder); C2 metadata regenerated at integration; C3 a
     witness row for a non-plain `partitionResult` and the N2 delta restated (the change is
     wider than first stated: nine answer shapes are newly refused, none reachable in
     production by the verifier's trace, none newly accepted). Three mutants survive for lack
     of witnesses. Stage 3 (moves, re-key, builder; snapshot `2828dcf8b`) still needs a delta
     confirmation after the tests are added.
     ONE Sonnet agent now applies every outstanding tests-only condition (B08, B02, T-D guard
     holes, B01, B05 contracts and index, TR-08, TR-07, TR-13) from
     `briefs/tests-only-conditions-batch.md`. Active agents: stack builder, B14 implementer,
     lever-1 implementer, this batch = 4.

240. (2026-11-28T15:00:01Z) STACK BRANCH BUILT and pushed: `perf/latency-stack-20261128` head
     `8eed35a5d58988be88db0706e8bd4ebe01d93a20` = main + telemetry export (`bbac92457`) + ACTIVE-row removal (`aa9736788`) +
     reconciliation (the telemetry fixture re-measured by program on the tree after the
     removal: only the ACTIVE upsert and 14 promises per scenario differ; `participantAdmission`
     now counts the manifest append only). Guards: T-B 0, T-D 0, epic 0 (new_order 14 rounds /
     31 proposals, payment 13 / 26), fast-path 2 as on main. Lab 46 files: nothing green on
     main turned red. Records: `lab/perf-stack/README.md` (rebuild commands, image recipe),
     `reconciliation.md`. LEAD DECISIONS on its questions: T-B lands before T-D (no sealed
     text changes); T-D's epic `authorizes` gains the telemetry baseline fixture at landing;
     the "before implementation starts" wording gets a decision finding; the unreachable
     telemetry default purpose becomes a TYPED "no purpose handed" state in T-B's next delta
     (a default must not name a purpose nobody handed); stale record lines fixed with it.
     NEXT on the stack: worktree `perf-po2-20261128` (branch
     `perf/po2-evidence-in-decision-20261128`): the PO-2 prototype with executable witnesses
     (closes defect F1, removes one round) and the repair design for defect F2 (Opus).

241. (2026-11-28T15:05:23Z) B14 stage 3 done: snapshot `e9b9f092d7e91cb3e1dcf67d34de157a751450d1`. Receiver
     abort implemented at the DRIVER: the implementer's census found that EVERY receive step
     that can throw (chunk write, fsync, rename, descriptor write, identity re-read, the final
     read) left the leader waiting on the UNCHANGED head too (verified for a chunk write and
     for a hostile participant-table schema; the others inferred from the same path): the
     wedge is older than this batch; now each answers the new typed abort `receiver_failed`,
     one ERROR log, staging discarded, slot freed, a second catch-up completes. C1 (effects
     table definition against its owner DDL), C2 (`describeThrownValue`, total, shared), N7,
     N8 done; lab 77 files across four hosts: 0 regressions. Three findings for the
     checkpoint-store owner (all on main too): the retention sweep treats "descriptor present"
     as complete, so an invalid leftover at a higher index can push out older VALID
     generations; a leftover whose validation throws is never retired by the cadence; leader
     selection is by name only. Delta with a fresh Opus verifier (hardest questions: any
     exception path still without an abort; a typed abort or cancellation turned into
     `receiver_failed`; an abort sent after a generation was already published; lost
     resumability; a retry storm against a failing disk).
     Active agents: lever-1 implementer, PO-2 prototype, tests-only batch, B14 delta verifier.

242. (2026-11-28T15:13:06Z) TESTS-ONLY CONDITIONS BATCH done (one Sonnet agent, 18 min): new snapshots B08
     `d2d70f012`, B02 `7408b0343`, T-D `5ad3744e4` (guard holes N1 and N2 closed: both
     mutants red in the guard and in quest tests; lab 7 of 8, the eighth red at subtest 9 as
     on main), B01 `01f6a6afe`, B05 `78ab2dbee`, TR-08 `8c6975f6d`, TR-07 `ef53009e4`,
     TR-13 `0ede6e612` (`lab/wip-snapshots.tsv` updated). Every new test: green on the
     candidate, red under its named mutant; green on the unchanged base except where the test
     pins the candidate's ruled change (stated per item in the agent's report).
     OPEN from it: B08's two navigability classification entries are stale against the
     candidate's hashes (the hook decides at integration); the M6 cooldown witness is a
     contract witness at the exported function (the state cannot occur through the real
     executor: `awaitTargetReady` already deletes an earlier cooldown).
     INTEGRATION chain 3 (B08, TR-08, TR-07, TR-13 witness): B08 conflicted in ONE test file
     with S3's import codemod; resolved by the lead (the import is gone from the owner test
     because B08 moved its user to a sibling; the sibling now imports the constant from its
     defining module, as S3's codemod does everywhere; both files green: 38 and 11).
     LAUNCHED: B05 verifier (Opus); ONE Opus agent confirming three deltas in order: T-B
     (`bbac92457..18f90d2e6`), B01 stage 3 + tests, TR-01 corrective attempt.
     Active agents: lever-1 implementer, PO-2 prototype, B14 delta verifier, B05 verifier,
     three-delta verifier = 5; one slot held for the lever-1 verifier.

243. (2026-11-28T15:23:58Z) OWNER: "you can add two more subagents" → the cap is EIGHT (memory updated:
     `agent-budget-2026-11-28.md`). Resumed from the paused queue: (h) the PO-3 proof package
     (locking read as a leader-memory claim; it is what makes PO-1 safe for transactions with a
     locking read) and (g) the S2 drain-slowdown experiment (blocks S2's integration). Active:
     lever-1 implementer, PO-2 prototype, B14 delta verifier, B05 verifier, three-delta
     verifier, PO-3, S2 experiment = 7; one slot held for the lever-1 verifier.

244. (2026-11-28T15:30:01Z) B14 stage-3 delta VERIFIED: APPROVE WITH CONDITIONS (verifier scratch
     `/tmp/claude-1000/verify-b14-delta/`). Passed: the driver's try for every realistic
     error, the new wire value, C1 (seven further hostile schema vectors refused as BYTES; head
     accepted six of them), N8, nothing else changed, hook checks, lab. TWO BLOCKING:
     K1 `receiverFailed` describes the thrown value BEFORE it sends the abort frame, so a value
     whose description throws (an Error subclass with a throwing `name` getter) reproduces the
     wedge; K2 `describeThrownValue` is NOT total: calling the engine's stack accessor runs the
     lazy stack formatter, which reads `name`/`message` through getters and runs any installed
     `Error.prepareStackTrace`; at the transfer-admission report this answers HOST_FAILURE with
     recovery required where stage 2 answered a withdrawn placement (a regression of the delta).
     LEAD RULINGS for stage 4:
     (a) K1: the abort frame is sent FIRST, before anything that inspects the thrown value;
         then describe, log, abandon.
     (b) K2: the describer's contract is restated as what can be true: IT NEVER THROWS; it does
         not claim to run no code. No total read of a lazily formatted V8 stack exists, and
         dropping the stack for every real Error (the verifier's default proposal) would cost
         the diagnosis of the common case to serve a value only a defect can produce. So the
         stack read is CONTAINED in the describer, the one place in `src/raft` that may catch
         around a hostile value, and a failed read is reported as a TYPED state in the
         description (`stackState: 'formatter_threw'` beside `'read'` and `'absent'`), never
         as an empty string or a missing field: this is an observed state, not a default.
         Ruling 198's "the log carries the stack" stands for every value whose stack can be read.
     (c) The description is BOUNDED: message and stack each cut at a named bound with an explicit
         truncation marker (a 50 MB message must not become a 100 MB log line and result).
     (d) ONE describer: the four remaining `String(error?.message || error)` conversions in
         `raft-rs-runtime-faults.js` (:88, :218, :227, :238) use it; :238 is reached from
         `containUnexpectedThrow`, documented "never throws", with any thrown value.
     (e) Witnesses: K1's value in the receiver-failure test (serve settles, slot free, second
         catch-up served); the three K2 values in the describer test (no throw; typed state);
         the hostile-`name` value at the transfer-admission report (withdrawn, source keeps
         leading; the verifier's scratch copy of that test is the model); a null-prototype
         object and a throwing `message` through `containUnexpectedThrow`; the surviving
         mutant M3b (a CANCELLED frame while awaiting a chunk must stay `transfer_cancelled`).
     ROUTED, not in this batch: an unknown-module virtual table as the outcome table and a
     participant-table collation defect are payload defects reported as `receiver_failed`
     (compare the definition before the prepare in `readRetainedStoreRowsIn`); a VIEW named
     like the effects table is accepted on every tree; a typed abort whose own cleanup throws
     is replaced by `receiver_failed` and its original reason is never logged; the retention
     sweep finding of ruling 241.
     Stage 4 goes to a FRESH Opus agent with this ruling as its brief (cheaper than waking the
     390k-token implementer); the delta then returns to the same verifier.

245. (2026-11-28T15:30:31Z) OWNER: "please start to wind things down, let agents finish and stop properly and
     then prepare a handover note". So: NO new agent is started (B14 stage 4 under ruling 244
     and the lever-1 verifier are NOT launched: they are the first items of the handover);
     each of the six running agents was told to reach a clean stopping point, snapshot, write a
     STATE file and report (lever-1 → `lab/lever1/STATE.md`; PO-2 → `lab/po2/STATE.md`,
     `reports/po2-design.md`, `reports/f2-repair-design.md`; PO-3 →
     `reports/po3-proof-package.md`; S2 experiment → `lab/s2-decision-boundaries/STATE.md`;
     the two verifiers deliver a verdict per item or `incomplete`). The lead finishes the
     integration chain in progress, pushes everything, and writes the handover note.

246. (2026-11-28T15:31:52Z) B05 verification stopped at wind-down: verdict `incomplete`, NOTHING BLOCKING
     FOUND. Done: behaviour neutrality of all 38 changed functions (same statements, same
     order; 14 new async helpers, each called where its block stood and starting
     synchronously; a few settle-later shifts, inferred harmless), the trace argument (every
     run passes the object the WeakMap returned), the new tests green on the UNCHANGED base,
     the lab comparison (34 files, nothing green on main turned red), nothing else in the diff.
     NOT RUN: the 29 prepared mutants, the hook checks and the ratchets (`test:deps` etc.).
     Its tools are preserved in `lab/verifier-scratch/verify-b05/` (`tools/mutants.py` with
     `runs/mutants.tsv`, `tools/hook-checks.sh`, `tools/fncmp.mjs`, `tools/subtests.py`);
     the scratch base and candidate exports under /tmp must be re-made with `git archive`.
     Records owed: the interlock test digest in the open quest
     `physical-scenario-a-review-repair` (9cfa7cd8 → 39f5d572); "eleven awaited phases" is 14.
     The B14 verifier's probes are preserved in `lab/verifier-scratch/verify-b14-delta/`.

247. (2026-11-28T15:32:30Z) Three-delta verifier stopped at wind-down. T-B delta (`bbac92457..18f90d2e6`):
     `incomplete`; `production-unchanged` HOLDS for the delta (every changed product line
     telemetry-only; five scenarios identical on base and candidate); paging VERIFIED (400
     randomized reads, 14,856 pages, 1,112 ring wraps between pages: no duplicate, no miss).
     F-1 (blocks the word "ENFORCED"): the 8 MiB bound covers only the samples part; the
     without-sample ring with its joined requests and the first sample are unbounded: 9.6 MB
     when one transaction id completes as a sample and is restored twice more (whether that
     happens in production is inferred), 9.1 MB with 70,000-character embedded-caller session
     ids. LEAD RULING: the bound must be true of the WHOLE answer: the fixed part is bounded
     too, by a typed truncation of joined requests that the answer states (not by a sentence
     in the documents naming a precondition); until then the four places that say "never
     exceeds 8 MiB" are wrong. F-2: `docs/admin-api-reference.md:130` describes a ring of
     request records the delivery section does not carry. Mutants not run (list in the
     verifier's report, preserved with its tools in `lab/verifier-scratch/verify-deltas/`).
     B01 stage-3 delta and TR-01 corrective delta: NOT STARTED (their briefs are sections
     "Delta 2" and "Delta 3" of this session's verifier prompt; restated in the handover).

248. (2026-11-28T15:32:38Z) S2 drain-slowdown experiment stopped at wind-down: UNDECIDED. Slower in 6 of 6
     same-host pairs (3-7 %); in the one pair with CPU time the extra is CPU (+24.9 s user for
     identical work: same rounds, admissions and world-clock time), spread over every drain.
     Ruled out by reading (not measured): the schema-job retry change. Suspected: the extra
     `await` per placement pass (`replica-placement-owner.js:719-750`) and the publication
     selection (`membership-publication-coordinator-reads.js:111-142, 374-410`). No
     base-against-base runs exist, so the noise level is unknown. Next step is ready: an
     in-process CPU profile of one drain, base and candidate interleaved
     (`lab/s2-decision-boundaries/STATE.md`). S2 stays out of the integration branch;
     snapshot `0f87b1bf2` is current. carinas-windows was NOT cleaned by the tool (not among
     its targets).

249. (2026-11-28T15:32:54Z) Integration chain 3 done: `39a0b6ff3` B08, `0c07f863a` TR-08, `31462dfd0` TR-07,
     `5222b3318` TR-13 witness; 21 commits on main; `test:deps`: no violations (6503 modules).
     PO-2 PROTOTYPE stopped at wind-down, about two-thirds done: snapshot
     `4197c7a99000adbd8a43e7dc71c229af36a9d7a8` (worktree `perf-po2-20261128`, uncommitted;
     `lab/po2/STATE.md`, `reports/po2-design.md`). Defect F1 is RED on the stack base with the
     real participant (client told "nothing committed", another engine records COMMIT, both
     rows applied) and GREEN on the prototype; witnesses S, D7, D8, D9, O1 red→green, B, F and
     the D8 control green on both; rounds new_order 14 → 13 (proposals 31 → 26), payment
     13 → 12 (26 → 22). NOT DONE: about a dozen affected test files not run; the telemetry
     fixture re-measure; the model cross-check; the lab comparison. One gap left on purpose:
     the owner's own sweep of its live PREPARED transaction keeps its commit route from
     in-memory answers (`distributed-transaction-recovery.js:137-158`). The prototype edits
     two guards of sealed or closed quests: those edits are PROPOSALS for the proof package,
     not accepted supersessions. F2 repair design: direction only
     (`reports/f2-repair-design.md`): PREPARE carries per participant the count and a running
     digest of the statements the coordinator acknowledged; nothing reproduced beyond the
     proof package's own witness.

250. (2026-11-28T15:34:38Z) LEVER 1 IMPLEMENTED (uncommitted, unverified, no lab run): snapshot
     `d9123a81ea793f0935e1f3ef078f61ac4fe15d97`, worktree `perf-lever1-20261128` on
     `fab0dce8a`; `lab/lever1/STATE.md`. The two coordinator tables get the no-propagation
     policy; every engine with an active sweep discovers from its own LOCAL replica of
     `sql_transactions` (leader or follower, status index, 256 per page, term-start barrier
     where it leads); the owner is re-read before any stage. Eight witnesses red on the base
     for their stated reason and green on the tree (among them: 40 owed obligations and 20
     cached rows per 20 transactions → 0; a discovery pass examining 60,005 rows → at most 5;
     followers of a real three-replica group discover with no cache). Measured: discovery pass
     13.5 ms at 1,000 past transactions and 60.8 ms at 10,000 → 0.15-0.21 ms flat; CDC
     obligations per one-row transaction 9 → 0 (the ~24 message-group and acknowledgement
     entries removed is INFERRED from R2's 2.71 entries per obligation, not measured).
     NEEDS THE OWNER before it can land: it supersedes one sentence of the SEALED TX1 design
     and re-expresses the TX1 fixture `recoverRows` (no cache seeding; the recovering engine's
     node hosts the leading coordinator replica): both are written as supersessions #1 and #2
     in the DRAFT quest `solve/quests/coordinator-row-propagation-stop/` (not sealed).
     FINDING for the TX1 owner: the TX1 restart milestone is RED on `fab0dce8a` before this
     change (its hold `statusWriteOf(COMMITTING)` matches the decision write itself, so the
     decision is never recorded); not checked on main.
     Not done: unused-exports and full guideline checks, lab run, real-cluster measurement,
     independent verification.

251. (2026-11-28T15:38:18Z) WIND-DOWN COMPLETE. All agents stopped at clean points; none running. Checked:
     no process holds the workstation's heavy or light lock; the three Linux lab hosts' machine
     locks are FREE with no container running. PO-3 proof package written, partly done
     (`reports/po3-proof-package.md`): safe so far under five conditions (C-L1 to C-L5), six
     model cells NOT DONE; NEW DEFECT OF MAIN F3, witnessed on real apply and request code: a
     lock ACQUIRE that reaches the leader after its transaction's ROLLBACK or COMMIT applied
     writes a reservation nothing releases: the row stays locked (55P03) permanently; repair
     independent of PO-3 (refuse an ACQUIRE when the transaction already has a participant
     row on that partition). Handover: `HANDOVER-2026-11-28.md` in this directory, also
     committed with the key reports on branch `handover/oltp-latency-20261128`.
