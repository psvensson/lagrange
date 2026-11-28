# Main-red test repair plan: 242 failing files of `ab347e962` in assignable packages (2026-11-28)

Planner, read-only. Inputs: `reports/main-red-triage-{A,B,C}.{md,json}`, `lab/main-corpus-ab347e962/failure-clusters.json`,
`reports/main-red-static-matrix.md` + `lab/static-matrix/batches.tsv`, `briefs/sb-static-batch.md`, lead rulings up to 139,
the "files outside the batch" sections of `lab/static-batches/B*/plan.md`, and the changed-file sets of the owner snapshots
(`git diff --name-only ab347e962 <snap>`: R-1 `4948aba2e`, S2 `c3babf80b`, S3 `ddd10b947`/`215b24f4d`, T-A `4c9e4c5e6`,
T-B `2e9389f79`, T-C `99d4e5d8c`, T-D seal `e30b927da`, B12 `b2cf87577`). Citations are `path:line` in the reference checkout
at `ab347e962`. VERIFIED = read in code or git, or computed; INFERRED = reasoned. Nothing in any repository was changed.

Every count below is computed by the scripts in `lab/test-repair-plan/`: `build_plan.py` (reads the three JSON files and
writes `files.tsv`, `packages.tsv`, `waves.tsv`, `stays-red.tsv`, `overlaps.tsv`, `summary.json`), `plan_data.py` (the only
hand-made input: names, unifications, package and wave assignment), `owners.py` (owner map, `owner-changes/`), `closure.py`
and `fixture_users.sh` (which fixture each failing test reaches, `fixtures-per-package.tsv`), `make_tables.py` (the tables
here). Package kinds are the six of the brief plus LOCAL-FIXTURE (a test-local double repaired to the production port shape;
no shared helper is needed) and ENVIRONMENT_OR_TIMING (no package).

## 1. Accounting

- The three JSON files hold exactly the 242 failing files of `failure-clusters.json`: 0 missing, 0 duplicated, 0 extra (VERIFIED).
- Red before PR #239: yes 145, no 74, unknown 23. A 66/37/7 (`redAtBase`), C 39/9/0 (`redAtMergeBaseE26459fe3`), B 40/28/16
  computed from the ancestry of the first sha in `introducingCommit` against `e26459fe3`; it equals B's own count of 40.
- 19 files carry a second cause in the triage JSON (`preRunResult`/notes), 10 of them older than the first; 9 of the 19 have a
  cause no package covers (section 5).
- Ten causes found by two or three batches are unified (files): U-SYSCACHE-FIND 28 (A-RC03 + B-B01 + C-TCS-SYSTEMCACHE-FIND),
  U-NODES-PARTITIONS-CATALOG-SCHEMA 9 (B-B03 + C-NODES-SCHEMA-CATALOG), U-CREATE-FIRST-GRANT 9 (A-RC06 + B-B28),
  U-SYSCACHE-STRICT-KEYS 7 (A-RC04 + C-SYSCACHE-STRICT-KEYS), U-GATEWAY-READROWS 6 (B-B02 + C-TCS-GATEWAY-READROWS),
  U-PARTICIPANT-RELEASE-TRACE 6 (A-RC20 + B-B12 + C-PRC-COMPLETION-CONTRACT), U-CALLCELL-USABILITY-PREDICATE 3 (A-RC12 +
  C-CALLCELL-LOCAL-QUERY-PORT), U-EXPLICIT-REPLICA-REQUEST 3 (A-RC26 + C-PLACEMENT-ADMISSION-BYTES + one A-RC02 file),
  U-TX1-COMMITTING-HOLD 2 (B-B19 + C-TX-ATOMIC-DECISION-HOLD, INFERRED), U-DEPS-NONDETERMINISTIC-REACH 2 (B-B20 + C-DEPS-...).
  Other ids keep their batch prefix (A-RC01, B-B04, C-ROUTING-STRICT-PARTITION-VISIBILITY); A-RC25 is split by the takeover
  group named in each file's notes (A-RC25-G8 ...). The evidence for each unification is in `files.tsv` column `unified_from`.
- One file moved: `rebalance-coordinator-create-budget-intent-serialization.test.js` (A-RC02) is U-EXPLICIT-REPLICA-REQUEST:
  its ADD names `replicaId` (`test/rebalancer/target-slot-authority-fixture.js:198-204`), refused by the request-shape check at
  `src/rebalancer/rebalance-coordinator-operation-creation-support.js:582-588`, added by `268d439b2` (VERIFIED `git show`).

## 2. Packages in execution order

"green alone" = files whose every cause is in this package; "2nd cause (older) / residual" = files of this package with
a second cause, of which older, and of which no package covers the other cause. Proof for every package: the named files on
the lab from a snapshot, compared with main's corpus per SUBTEST (rulings 131, sb-static-batch stage-2 rules): the failing
subtests of main turn green, nothing else changes, and every passing importer of a changed shared fixture stays green.

| id | kind | wave | root causes | files (first cause) | green alone | 2nd cause (older) / residual | changes | sequencing, proof | size | model |
|---|---|---|---|---|---|---|---|---|---|---|
| TR-00 | DEPENDS-ON-OTHER-REPAIR | 0 | U-PARTICIPANT-RELEASE-TRACE | 6 | 6 | 0 (0) / 0 | - | none (no edit). Proof: the 6 files on 3f295a034, per subtest vs main | XS | mechanical |
| TR-01 | SHARED-FIXTURE | 1 | A-RC01, A-RC02 | 33 | 30 | 5 (3) / 3 | rebalancer/placement-bound-coordinator-fixture.js; rebalancer/committed-node-remove-safety-fixture.js; rebalancer/topology-guard-inventory-authority-fixture.js; rebalancer/rebalance-coordinator-topology-guard.test.js; distribut... | no static/S3 owner on its files. Proof: 33 files + the 20/3/6/5 direct importers of the four fixtures; mutant: owner left unattached -> PLACEMENT_LEDGER_LEADER_UNAVAILABLE again | M | needs product judgment |
| TR-02 | SHARED-FIXTURE | 1 | U-SYSCACHE-FIND | 28 | 24 | 4 (1) / 1 | test-helpers/canonical-system-metadata-seed.js (new); query/routing-repair-test-helpers.js; query/sql-query-engine-execution-test-cases.js; 28 test files (own doubles) | two of its tests are S3 import-codemod files: cut after S3. Hands sql-query-engine{,-provision-partition-waits}.test.js to TR-05 and sql-query-engine-managed-split.test.js to TR-10 after integration. Proof: 28 files + 13 importers of routing-repair-test-helpers.js | L | mechanical |
| TR-06 | SHARED-FIXTURE | 1 | U-NODES-PARTITIONS-CATALOG-SCHEMA | 9 | 9 | 0 (0) / 0 | test-helpers/participant-transaction-fixture.js; cdc/cdc-confirmation-wiring.test.js; cdc/cdc-observability.test.js; partition/cdc-buffer-replay-robustness.test.js; partition/cdc-sliding-window-catchup.preservation.test.js; par... | participant-transaction-fixture.js is S3-touched and has 164 importers: cut after S3, change only the NODES/PARTITIONS branch. Proof: 9 files + all 164 importers on the lab | S-M | mechanical |
| TR-07 | SHARED-FIXTURE | 1 | C-NAMED-WRITE-NO-PARTICIPANT-FAKE | 5 | 5 | 0 (0) / 0 | integration/control-plane-log-marker.integration.test.js; integration/control-plane-node-terminal-removal.integration.test.js; integration/control-plane-postgres-wire-scale.integration.test.js; integration/minimal-deployment-ru... | consumes test/test-helpers/committed-write-answer.js unchanged. Proof: 5 files; the 30 s wait-bound expiries disappear (durations) | M | mechanical |
| TR-08 | SHARED-FIXTURE | 1 | C-WASM-SERVICEID-DEFINITION-FALLBACK-REMOVED | 5 | 5 | 0 (0) / 0 | wasm-service/binding-compilation-test-harness.js; integration/http-to-call-composition.integration.test.js; runtime/wasi-component-derivation.test.js | http-to-call-composition also uses the TR-04 deployment fixture (read only; masking risk INFERRED). Proof: 5 files + 3 importers of the harness | S | mechanical |
| TR-11 | LOCAL-FIXTURE | 1 | A-RC07, A-RC13, B-B07, B-B08 | 6 | 4 | 2 (1) / 2 | control-plane/membership-publication-first-epoch-members.test.js; control-plane/owner-membership-driver.test.js; control-plane/owner-membership-reconcile-wait-bound-spent.test.js; bootstrap/cdc-initial-subscription-leader-fallb... | B08 legacy-replica ruling before partition-service.test.js case 1. Proof: 6 files; a double without the authoritative read still defers | M | needs product judgment |
| TR-12 | LOCAL-FIXTURE | 1 | B-B10, B-B11, B-B21, B-B22, B-B23, B-B24, B-B29, B-B30 | 8 | 8 | 1 (1) / 0 | query/service-partition-access-attribution.test.js; query/service-read-locality-routing.test.js; query/sql-semantics-oracle/sql-semantics-oracle.test.js; partition/partition-write-kernel.test.js; query/pg-translate.test.js; que... | two test files are S3-touched (cut after S3). Proof: 8 files | S-M | mechanical |
| TR-13 | LOCAL-FIXTURE | 1 | A-RC08 | 2 | 2 | 0 (0) / 0 | bootstrap/seed-retained-effects-fixture.js | fixture only (production order). Proof: 2 witnesses + 3 importers of the fixture | S | mechanical |
| TR-14 | LOCAL-FIXTURE | 1 | A-RC25-FIX-OWNER-WITHHELD-DISPATCH, A-RC25-FIX-TESTCOORDINATOR-REPOSITORY, C-MG-CDC-RECEIVER-HELD-ANSWER, C-MG-LEARNER-PURE-READSTATUS, C-OPVIEW-CANONICAL-TERMINAL, C-ROWSET-REPRESENTATION | 6 | 6 | 0 (0) / 0 | cli/views/operations-view.test.js; distributed/harness/rolling-restart-acknowledged-write-durability-visibility.test.js; distributed/harness/acknowledged-write-visibility.js; integration/message-group-learner-runtime-authorizat... | none. Proof: 6 files | M | mechanical |
| TR-15 | LOCAL-FIXTURE | 1 | C-BENCH-STRICT-SEMANTIC-CASES, C-GIT-INVOCATION-OUTSIDE-OWNER, C-HOOK-BENCH-FRESHNESS-WIRING | 4 | 4 | 0 (0) / 0 | scripts/pre-push-hook-control-flow.test.js; scripts/checks/change-selection-constants.js; scripts/lab-census-benchmark-evidence-custody.test.js; distributed/harness/__tests__/benchmark-claim-admission.test.js | benchmark-claim-admission.test.js sits in T-C's writable directory (not in its diff): tell T-C. Proof: 4 files | S | mechanical |
| TR-17 | PRODUCT-FIX | 1 | A-RC10 | 1 | 0 | 1 (1) / 0 | src/rebalancer/replica-operation-repository-retained-placement-repair.js | file is S3-touched: after S3. solve land. Witness: strict-operation-outcomes.test.js:59477 subtest (stays red for G15) | XS | mechanical |
| TR-18 | PRODUCT-FIX | 1 | A-RC16 | 1 | 1 | 0 (0) / 0 | src/utils/canonical-json-data.js | none. solve land. Witness: comparative-efficiency-opportunity-calculator.test.js (472/473 locally) | S | needs product judgment |
| TR-20 | PRODUCT-FIX | 1 | B-B16 | 1 | 1 | 0 (0) / 0 | src/rebalancer/user-table-leader-placement-cure.js | none. solve land. Witness: leadership-transfer-single-path.test.js; also rerun B42 runtime-completion-consumers-transfers (INFERRED to follow) | S-M | needs product judgment |
| TR-36 | CENSUS-OR-GUARD | 1 | B-B15, B-B17 | 2 | 2 | 0 (0) / 0 | raft/raft-rs-backend/evidence-o1-static.test.js (classification table); query/durable-provisioning-job-owner-guard.test.js | none | XS | mechanical |
| TR-39 | DEPENDS-ON-OTHER-REPAIR | 1 | U-DEPS-NONDETERMINISTIC-REACH | 2 | 2 | 0 (0) / 0 | - | rerun after S3; the fast-path test file is T-B's (file-size) | XS | mechanical |
| TR-03 | SHARED-FIXTURE | 2 | U-SYSCACHE-STRICT-KEYS | 7 | 7 | 0 (0) / 0 | admin/admin-websocket-api-load-benchmark-test-cases.js; admin/admin-websocket-api-table-discovery-readiness.test.js; admin/load-admission-ingress-identity.test.js; admin/cache-dump-completeness.property.test.js; integration/use... | after the TR-02 helper snapshot. Proof: 7 files; a seed keyed by `id` still refused (negative kept) | S | mechanical |
| TR-04 | SHARED-FIXTURE | 2 | C-ROUTING-STRICT-PARTITION-VISIBILITY | 6 | 4 | 2 (1) / 1 | integration/call-cell-two-node-deployment-fixture.js; integration/data-local-call-missing-cell-activation.integration.test.js; integration/minimal-deployment-call-cell-invocation-live.integration.test.js; migration/migration-ob... | after TR-02 helper; owns sql-workflow (applies the TR-06 recipe there) and call-cell-invocation-live (applies the TR-07 recipe). Proof: 6 files + 3 importers of the deployment fixture | S-M | mechanical |
| TR-05 | SHARED-FIXTURE | 2 | U-GATEWAY-READROWS | 6 | 5 | 1 (0) / 0 | index-management/queryable-core-j3-local-compound-index-journey.test.js; query/catalog-authority-and-visible-reconciliation.test.js; query/partition-transaction-seam-falsifiers.test.js; query/sql-query-engine-cold-metadata-plan... | after TR-02 helper; takes over the two TR-02 files with a gateway second cause. Proof: 6 + 2 files; a double without readRows still refused | S-M | mechanical |
| TR-09 | SHARED-FIXTURE | 2 | U-CREATE-FIRST-GRANT | 9 | 8 | 1 (1) / 1 | rebalancer/operation-outcome-fixture.js (one grant-bearing INITIATED answer; home INFERRED); 9 test files | R09 ruling first (4 receipts); outcome-routing.test.js is B07 file-size scope: after B07. replica-operation-repository.test.js is S3-touched. Proof: 9 files + 44 importers of operation-outcome-fixture.js if the helper goes there | M | needs product judgment |
| TR-10 | SHARED-FIXTURE | 2 | A-RC09, B-B04, B-B05, B-B06 | 10 | 8 | 2 (1) / 1 | node/group-retirement-as-a-unit-fixture.js; node/group-retirement-liveness-world.js; node/group-retirement-fail-closed.test.js; partition/group-retirement-provisioning-mark.test.js; partition/managed-split-workflow.test.js; par... | after TR-02 helper; takes sql-query-engine-managed-split.test.js from TR-02. Proof: 10 + 1 files + 10 importers of group-retirement-as-a-unit-fixture.js | M | mechanical |
| TR-16 | PRODUCT-FIX | 2 | A-RC05 | 8 | 8 | 0 (0) / 0 | src/raft/raft-rs-durable-store.js; src/raft/raft-rs-runtime-owner.js; src/raft/snapshot-compaction.js; src/raft/snapshot-install.js; src/raft/raft-rs-original-allocation-preparation.js; 40 test constructions of RaftRsDurableStore | raft-rs-durable-store.js and snapshot-compaction.js are S3; raft-rs-runtime-owner.js is B14 and oversized-13: after S3 and B14. Deleting the stats is blocked (readers below). solve land. Proof: 8 sim files + the 40 test files constructing the store + fast-path guard | M | needs product judgment |
| TR-19 | PRODUCT-FIX | 2 | U-EXPLICIT-REPLICA-REQUEST | 3 | 3 | 0 (0) / 0 | src/partition/partition-placement-admission-constants.js; src/rebalancer/rebalance-coordinator-operation-creation-support.js; rebalancer/target-slot-authority-fixture.js; integration/control-plane-rebalance.integration.test.js | creation-support.js has uncommitted changes in the primary checkout (session snapshot): ask that owner first; R09 for control-plane-rebalance. solve land | S | needs product judgment |
| TR-23 | CONTRACT-RULING | 2 | A-RC15 | 2 | 2 | 0 (0) / 0 | src/rebalancer/replica-status.js; rebalancer/terminal-status-constants.test.js | ruling first | S | needs product judgment |
| TR-24 | CONTRACT-RULING | 2 | U-CALLCELL-USABILITY-PREDICATE | 3 | 3 | 0 (0) / 0 | src/node/runtime-service-call-cell-handler.js | ruling first | S | needs product judgment |
| TR-25 | CONTRACT-RULING | 2 | U-TX1-COMMITTING-HOLD | 2 | 2 | 0 (0) / 0 | raft/raft-rs-backend/transaction-leg-a-three-replica.test.js; integration/transaction-coordinator-restart.integration.test.js | TX1 owner ruling; td-design-review L1 run | S | needs product judgment |
| TR-27 | CONTRACT-RULING | 2 | B-B26 | 1 | 1 | 0 (0) / 0 | src/workflow/durable-workflow-coordinator.js (isDuplicateAckWithoutCheckpointAdvance) | ruling first | S | needs product judgment |
| TR-32 | CENSUS-OR-GUARD | 2 | A-RC17, A-RC18, A-RC19 | 3 | 3 | 0 (0) / 0 | sites listed by each census (classify or route; never widen) | owner check per site once listed | S | needs product judgment |
| TR-33 | CENSUS-OR-GUARD | 2 | B-B09 | 2 | 2 | 0 (0) / 0 | src/storage/retained-read-view-custody.js; src/storage/data-directory-manager.js | after S3 (store edges). solve land | S | needs product judgment |
| TR-35 | CENSUS-OR-GUARD | 2 | B-B14 | 1 | 1 | 0 (0) / 0 | src/node/replica-handler-create-methods.js | R-1 file, S3-touched, 14 literal findings unassigned since R-1 integrated: take the file whole or lead assigns the literals | XS | mechanical |
| TR-37 | CENSUS-OR-GUARD | 2 | C-CHANGE-SELECTION-OBSERVER-BUDGET | 1 | 1 | 0 (0) / 0 | shards/subsystem-classes.json sources (via scripts/checks/test-subsystem-classification.js generator) | generated test/shards metadata: lead regenerates per integration commit | S-M | needs product judgment |
| TR-38 | CENSUS-OR-GUARD | 2 | C-SOLVE-ACTIVE-FOOTPRINT | 1 | 1 | 0 (0) / 0 | solve/quests/physical-scenario-a-review-repair/evidence (open quest record) | evidence of the open quest physical-scenario-a-review-repair: its owner | M | needs product judgment |
| TR-21 | PRODUCT-FIX | 3 | B-B18 | 2 | 2 | 0 (0) / 0 | per lagrange-takeover-20261121/reports/raft-frame-delivery-record.md and cdc-currentness-record.md (not read here) | recorded designs in the takeover reports (not read here). solve land | M | needs deep investigation |
| TR-22 | CONTRACT-RULING | 3 | A-RC11 | 1 | 1 | 0 (0) / 0 | src/node/node-host-statistics-sampler.js or node/node-service.test.js | after B09 (owns the sampler, ruling 108) | S | needs product judgment |
| TR-26 | CONTRACT-RULING | 3 | B-B25 | 1 | 1 | 0 (0) / 0 | src/partition/partition-write-footprint-contract.js | after B02 (owns the footprint contract) | S | needs product judgment |
| TR-28 | CONTRACT-RULING | 3 | B-B27 | 1 | 1 | 0 (0) / 0 | src/query/query-executor-partition-delivery.js | after T-B (owns the delivery file); test is S3-touched | S | needs product judgment |
| TR-29 | CONTRACT-RULING | 3 | C-TX-TERMINAL-RECOVERY-FILTER | 1 | 1 | 0 (0) / 0 | src/query/distributed/distributed-transaction-recovery.js; integration/helpers/tx1-postkill-coordinator-reader.js | after T-B (owns recovery, ruling 48) | S | needs product judgment |
| TR-30 | CONTRACT-RULING | 3 | C-BOUND-CREATION-ROLE-CAS | 1 | 1 | 0 (0) / 0 | src/wasm-service/wasm-service-metadata-mutation-helpers.js; src/raft/authoritative-row-mutation-helper.js | trace first | S | needs deep investigation |
| TR-31 | CONTRACT-RULING | 3 | C-DISPATCH-CENSUS-STRUCTURE | 1 | 1 | 0 (0) / 0 | scripts/check-operation-dispatch-completion-owner.js; src/rebalancer/operation-workflow-transition-persistence.js | strict-operation-outcomes owner (uncommitted work) | S | needs product judgment |
| TR-34 | CENSUS-OR-GUARD | 3 | B-B13 | 2 | 2 | 0 (0) / 0 | src/node/replica-handler-membership-recovery.js; src/node/replica-handler-membership-recovery-decision.js; src/partition/partition-membership-recovery-store.js; src/partition/partition-service-table-bootstrap.js | its src files belong to B03, B04, B05, S3 (and B14 needs one): last. solve land | M | needs product judgment |
| TR-40 | DEPENDS-ON-OTHER-REPAIR | 3 | C-LINT-STATE-READ-DEFAULT, C-NAV-46-NEW | 2 | 2 | 0 (0) / 0 | - | after every batch with navigability rows and B07 (dispatch-response-reconcile.js) | XS | mechanical |
| TR-41 | DEPENDS-ON-OTHER-REPAIR | - | A-RC25-G15, C-SCHEMA-OWNER-LOSS-WITNESS | 2 | 0 | 0 (0) / 0 | - | outside this plan | - | - |

Bisect packages (no repair yet; each starts with the bisection or rerun named, then becomes a repair package):

| id | wave | causes | files | main top-level failures | title |
|---|---|---|---|---|---|
| TIMING | 0 | A-RC21 | 1 | 1 | RC21 election wait under load (passed 3/3 locally); confirm in the next corpus run |
| TR-49 | 0 | B-B32 | 2 | 2 | B32 release revalidation never completes (first: rerun on the R-1 head; candidate 3ed2d6969) |
| TR-42 | 1 | A-RC14 | 4 | 6 | RC14 DT6 ledger self-move hold witnesses (possible safety regression; bisect 4d86f0152..ab347e962 first) |
| TR-48 | 1 | B-B31 | 1 | 1 | B31 mirror custody row survives terminal cleanup (suspected product regression; candidates 6ab70696b, 130edb266, 25f64ba32) |
| TR-43 | 2 | A-RC25-G8 | 6 | 24 | takeover G8: dispatch/owner progression stops (6) |
| TR-44 | 2 | A-RC25-G7, A-RC25-G9 | 6 | 28 | takeover G9/G7: decision changes, fallback-read family (6) |
| TR-45 | 2 | A-RC25-DT, A-RC25-G16 | 5 | 21 | formation DT witnesses: G16 + three DT6 without group (5) |
| TR-47 | 2 | A-RC22, A-RC23, A-RC24 | 3 | 3 | A singles RC22 tenure P5, RC23 planner cache read budget, RC24 materialized create custody (3) |
| TR-50 | 2 | B-B33, B-B34, B-B35, B-B38, B-B40 | 7 | 17 | query unknowns B33, B34, B35, B38, B40 (7) |
| TR-51 | 2 | B-B36, B-B37, B-B39, B-B41, B-B42, B-B43 | 6 | 10 | raft/partition/cdc unknowns B36, B37, B39, B41, B42, B43 (6) |
| TR-46 | 3 | A-RC25-G17, A-RC25-G19, A-RC25-NOGROUP | 3 | 5 | pre-PR singles G17, G19, bootstrap-sequence (3) |

## 3. The shared fixtures, checked in the reference checkout

Per-test fixture reach: `fixtures-per-package.tsv` (relative-import closure of each failing test, VERIFIED).

- **TR-01.** 24 of the 25 A-RC01 files reach `test/rebalancer/placement-bound-coordinator-fixture.js` (20 direct importers).
  Its header (`:21-24`) says the placement owner is not attached; `bindPlacementAdmission` (`:111-130`) registers the ledger
  leader only. `resolveActiveReplicaPlacementOwner` (`creation-support.js:516-523`) answers the ledger leader's
  `rebalancerLeadershipSink` or an attached leader owner, else `requestRemoteMoveCopyLimits` throws (`:525-533`). Repair: bind
  the production owner as the leader sink with an inert pass, in this one fixture. The 25th file,
  `placement-admission-cross-coordinator-target-census`, uses `test/distributed/harness/sql-engine-seam.js` (cause INFERRED by
  A). The 8 A-RC02 files use three other builders: `committed-node-remove-safety-fixture.js` (committed-node-remove-safety,
  -wake, remove-safety-projection-input), `topology-guard-inventory-authority-fixture.js` (spread-cure-escape-schedules,
  topology-guard-inventory-authority, topology-guard-owner-fact-inventory, -read-point) and the local builder of
  `rebalance-coordinator-topology-guard.test.js:162-226`. All three should bind through the placement-bound fixture
  (`04c35e7cd`: "no unbound creation path"), so one implementer owns all four.
- **TR-02.** No shared double: 19 of the 28 files build their own cache; 5 get theirs from
  `test/query/routing-repair-test-helpers.js:35-67`. 8 also import `test/query/sql-query-engine-test-support.js`, whose
  `createMockSystemCache` (`:51`) already has `find` (`:121`), but their failing cache is another one. The check:
  `src/query/table-creation-service-split-merge-coordination.js:30-39`. The one double should be the real `SystemTableCache`
  (`find` at `src/cache/system-table-cache-observation-methods.js:533`) seeded by one helper. The repository already does this
  three times: `test/helpers/sqlite-partition-sql-engine.js:46-109`, `test/query/unknown-outcome-surface-fixture.js:240-277`
  and `seedTableRouting` in `test/integration/call-cell-two-node-deployment-fixture.js:289-312`. Proposal: a new
  `test/test-helpers/canonical-system-metadata-seed.js` (test files are not package entries) that writes rows keyed by the
  declared key (`system-cache-key-descriptor.js`) and routing-visible (`active_partition_version`, `partition_version`, state
  NORMAL: `sql-query-engine-table-routing-methods.js:68-84`). `createSystemCache` of the sqlite helper moves onto it. A real cache
  enforces TR-03's keys and TR-04's visibility where the row is seeded, instead of in each double. A negative case that models
  a non-conforming cache stays explicit. The helper is TR-02's first snapshot; TR-03, TR-04, TR-05 and TR-10 consume it.
- **TR-04.** 2 files use `seedTableRouting` (`call-cell-two-node-deployment-fixture.js:289-312`, no version or state, VERIFIED);
  4 seed locally (data-local-call `:290-312`, call-cell-invocation-live `:640-670`, migration-observability `:23-35`, sql-workflow).
- **TR-05.** All 6 files have their own gateway double (VERIFIED by grep). One existing double has the production shape:
  `test/test-helpers/transaction-persistence-gateway.js:94-138` (real SQLite, production schemas, `readRows`,
  `submitMutation`, `readAuthoritativeRows`; 47 importers). INFERRED: generalise it to any system table instead of a seventh double.
- **TR-06.** 2 files use `test/test-helpers/participant-transaction-fixture.js:410-428`. It has 164 importers, so the change is
  confined to the NODES/PARTITIONS branch and proven on all of them. 7 files declare private schemas. The refusal is
  `refuse('catalog')` at `src/partition/partition-service-table-bootstrap.js:109`. A-RC08 (TR-13) is the other branch of the
  same function (`refuse('sqlite')`, `:117`), with a different fixture repair.
- **TR-07.** `test/test-helpers/committed-write-answer.js` exists since `0950b16e2` (2026-11-21, "answer control-plane write
  doubles with the producers' committed answers"; header: "cannot drift from them again"), 24 importers. None of the 5 files
  uses it (VERIFIED), and neither does B-B29's `write-exactly-once-property` (TR-12).
- **TR-08.** 3 files use `test/wasm-service/binding-compilation-test-harness.js:344`. `http-to-call-composition` builds its own
  replica (`:457`) on top of TR-04's deployment fixture; `wasi-component-derivation` builds its own contexts.
- **TR-09.** There is no shared create-delivery double. 6 files answer INITIATED by hand. 3 import
  `test/rebalancer/operation-outcome-fixture.js` ("fixture projections consume the production result builders"), which is
  the proposed home of one grant-bearing answer built from `src/rebalancer/replica-operation-create-admission-fields.js`
  (INFERRED fit). The rule: `operation-workflow-transition-orchestration.js:298-313`.
- **TR-10.** The 3 B-B04 tests call `openRecordStore`; `openDescriptorRecordStore` already exists
  (`test/partition/workflow-record-sqlite-world.js:221`). The repair migrates the callers and leaves the helper (an S3 file)
  untouched. A-RC09: `test/node/group-retirement-as-a-unit-fixture.js` (3 tests) plus the liveness world. B-B05 and B-B06 doubles are in-file.

## 4. Product regressions and unrecorded contract changes

| pkg | contract (where stated) | product commit | established / not established | smallest settling step | recommendation |
|---|---|---|---|---|---|
| TR-42 A-RC14 | four solved self-move hold quests (DT6 witnesses) | not isolated | a self-move is sent while an incumbent is in flight (fairness: sent 30200 ms, incumbent done 50800 ms): reads as an IDLE_ONLY safety violation; introducer unknown | bisect `4d86f0152..ab347e962` with the four files (candidates `7dcff733c`, the RC06 grant rule, `6ef0c4e8f`) | restore (INFERRED); first in queue |
| TR-48 B-B31 | solved `partition-replication-restart-attempt-handoff` (asserts test:512-513; passed 11-26 16:09 per `physical-scenario-a-review-repair/log.ndjson:54`) | after 11-26 16:09 | custody row survives terminal cleanup; commit not bisected | bisect first-parent commits after 11-26 16:09 (`6ab70696b`, `130edb266`, `25f64ba32`) | restore (INFERRED) |
| TR-16 A-RC05 | deterministic substrate, STRICT (`test/simulation/formation-sim-guard.js:1-2,34-43`) | `5f716a26d` | `performance.now()` at `src/raft/raft-rs-durable-store.js:401,426` inside SYNCED `transaction()` (VERIFIED). A's second option (delete the stats) is blocked: read by `scripts/checks/scenario-a-transaction-coordination-fast-path-guard.js:570-575` and `test/query/read-completion-authority-and-storage-term.test.js:688-707` | choose the clock owner for the 4 src constructors (`raft-rs-runtime-owner.js:2166`, `snapshot-compaction.js:136`, `snapshot-install.js:236`, `raft-rs-original-allocation-preparation.js:73`) | restore: required injected clock, no default |
| TR-17 A-RC10 | sealed `strict-operation-outcomes` (`58a208033`) | `b14641752` | call at `replica-operation-repository-retained-placement-repair.js:83`; no definition anywhere (VERIFIED `git grep`) | none | remove the call |
| TR-18 A-RC16 | solved `comparative-efficiency-opportunity-calculator(-v2)` | `27c633a37` (INFERRED) | 472/473 reproduced by A | `git log -p` of `src/utils/canonical-json-data.js` since the solve | restore hardening, keep the perf gain |
| TR-19 A-RC26 | R07; witness `placement-explicit-replica-refusal-code.test.js:39-40` | `268d439b2` | request shape refused with the BYTES code (`creation-support.js:582-588`, VERIFIED); the edit was handed over on 11-21 and never landed | none | own code; both fixtures stop naming `replicaId` |
| TR-20 B-B16 | single caller, R11 (`leadership-transfer-single-path.test.js`) | `f8d839662` | second caller `user-table-leader-placement-cure.js:556` (B, log 69076-69090) | none | restore one path |
| TR-21 B-B18 | the two records the witnesses were committed against | `f1265c5ca`, `29f2fab7f` | red by design since creation | read the two takeover records | land the recorded repairs; do not exclude them from the gate |
| TR-22 A-RC11 | `test/node/node-service.test.js` (own report time, `node-host-statistics-sampler.js:140-149`) | `893709f15` | value changed (A); no record | census readers of `getNodeStats().timestamp` (heartbeat, NODES) | restore unless a reader needs the sample time (INFERRED) |
| TR-23 A-RC15 | closed `ReplicaStatus` enumeration (completeness property) | `22c06d9b4` | pre-PR; takeover G10 already asked for a ruling | grep persisted rows and readers of `'superseded'` | if real, a named status (R07) and the count pin superseded (INFERRED) |
| TR-24 U-CALLCELL | solved `release-0-4-1-...`, `call-selector-typed-parameter-narrowing`, `call-bounded-structured-partials` | `4274375f5` | VERIFIED: the handler checks `executeLocalQuery` (`runtime-service-call-cell-handler.js:284` via `cdc-...-local-system-table-routing.js:286-294`) and then calls `executeQuery` with read bounds (`:352`); `executeLocalQuery(sql, params)` takes none (`partition-service-write-metrics-base.js:259`) | none | restore: the predicate checks the invoked method; 3 files green, no test edit (INFERRED) |
| TR-25 U-TX1 | TX1 restart milestone and A5 (sealed open `replicated-transaction-decision-and-apply`; restart witness digest-bound) | `8897efeca` | VERIFIED both hold on `statusWriteOf(COMMITTING)` (`transaction-coordinator-restart.integration.test.js:117`, `transaction-leg-a-three-replica.test.js:475-476`); C bisected the restart file; A5 also shows `crashedAnswered: true` with ROLLBACK, unexplained | rerun A5 with the hold moved to the first fanout write, recording what the crashed coordinator answered | supersede the hold point (R09) only if no COMMIT answer precedes the durable decision; otherwise a product regression |
| TR-26 B-B25 | `locking-read-execution-lifecycle.test.js`, digest MATCH in open `locking-read-authoritative-reservations` | `73b69d72a` | product moved, test did not | that quest owner's ruling | restore (INFERRED: it narrows FOR UPDATE conflict scope) |
| TR-27 B-B26 | `durable-workflow-coordinator.test.js`: a duplicate ACK keeps the checkpoint | `73b69d72a` | no record | find the producer of duplicate ACKs with an advanced checkpoint | owner ruling |
| TR-28 B-B27 | bounded same-address retry (`query-executor-executeonpartition-no-handler-repair.test.js`) | `a79fcc767` (INFERRED) | not bisected | run the file at `a79fcc767`, `7dcff733c`, `c77e918be` | owner ruling (T-B's file) |
| TR-29 C-TX-TERMINAL | TX1 M1 (`test/integration/helpers/tx1-postkill-coordinator-reader.js:31-36`) | `2dc164a9b` (bisected) | the filter has only a commit subject as record | none | owner: keep the filter and supersede M1, or reconstruct read-only |
| TR-30 C-ROLE-CAS | `bound-creation-handler-embedding` (sealed open `wasm-creation-genesis`, real components) | `d48c6a890` (bisected) | `raft_role` null; mechanism not traced | trace the role CAS in the three files `d48c6a890` changed | likely restore (INFERRED) |
| TR-31 C-DISPATCH-CENSUS | sealed census `scripts/check-operation-dispatch-completion-owner.js` (receipts of two solved quests) | `839494f36`, `2ab0a563f`, `3de585cde` | per-commit census VERIFIED by C | the `strict-operation-outcomes` owner | supersede the census (R09) if the moves are the one owner (INFERRED) |
| TR-11 B-B08 | `partition-service.test.js` legacy `sql_transactions` case | `2dc164a9b` "remove legacy schema migrations" | intended (R11) | none | supersede: typed refusal at open; no migration back |
| TR-09 grant | 4 receipts of solved `failed-create-cleanup-settlement-separation` | `22e567745`, `9e1f45031` | intent recorded (`physical-scenario-a-review-repair/log.ndjson` 2026-11-26T18:02:53Z) | none | supersede the 4 witnesses (R09); fixtures obtain the real grant |
| TR-19 witness | `control-plane-rebalance` (solved `replica-admission-from-committed-operation`) names the replica on purpose (test:235-258) | `268d439b2` | intent: takeover "INTENDED CONTRACT CHANGE" (A) | none | supersede (R09) |

R09 is "a sealed contract is superseded, never reinterpreted" (`docs/steering/rules.md:77-82`).

## 5. What stays red after every package: 56 files (`stays-red.tsv`)

- **43 BISECT files** (TR-42..TR-51): no introducer isolated. 20 of them were red before PR #239 (takeover groups G7, G8, G9,
  G16, G17, G19 and DT witnesses, all pre-PR per A), 23 are undetermined (RC14, RC22-24, B31-B43). Each needs a bisection
  over first-parent commits with the single file, in a scratch extraction like C's (`git archive <rev> src test scripts
  vendor package.json package-lock.json` with `node_modules` linked), or the A-recommended window `4d86f0152..ab347e962`.
  After that each becomes a repair package with its own kind. TR-49 first reruns on the R-1 head (candidate `3ed2d6969`).
- **9 files with a second cause no package covers** (repairing the first exposes it): replace-in-flight-blocks-planning
  (older "STOPPING owner waits"), replace-real-group-scheduling (older "owner timer alone sends again"),
  placement-admission-cross-coordinator-target-census (older takeover G2 TypeError), q9-pilot-cutover (older missing relation
  `pilot_orders`), replica-operation-repository (older `placement_remove_intent_unscoped`), membership-publication-first-epoch-
  members (subtest 11, G11 census: `membership-publication-write-intent.js` unclassified), partition-service (statement
  prepared twice; statement admission changed in `6ef0c4e8f..1b021c220`), group-retirement-provisioning-mark (workflowId
  `[object Object]` from `managed-split-workflow-test-helpers.js`, may not fail), sql-workflow (CREATE fails
  `SCHEMA_JOB_PERSISTENCE_UNAVAILABLE` since `05e846e79`). Each needs a trace after its front cause is repaired.
- **3 files that wait on open quests** (TR-41): growth-promote-authoritative-completion-and-progress and the G15 cause behind
  RC10 in strict-operation-outcomes.test.js (both owned by the open quest `strict-operation-outcomes`, which has
  uncommitted work in the primary checkout); pgwire-schema-owner-loss (its own red witness in the open
  `physical-scenario-a-review-repair`; B13 also names this file).
- **1 timing file** (topology-guard-owner-fact-deposed-leader: passed 3/3 locally, A): confirmed or not by the next corpus run.

## 6. Cross-cutting observations

1. **One drift class: a port is narrowed and its doubles are not censused.** It accounts for 144 of the 242 files (the
   SHARED-FIXTURE and LOCAL-FIXTURE packages); none of these packages edits `src/`. The forms are: collaborator method sets
   (U-SYSCACHE-FIND 28, U-GATEWAY-READROWS 6, `hasAggregates`, `runtimeKind`, the authoritative probe), row shapes (strict
   keys 7, routing visibility 6, catalog NODES/PARTITIONS schema 9, `rowSet` 1), answer shapes (witness-less APPLIED 5,
   `mutationKind`, `pgTargetType`, typed params) and composition one owner short (placement admission 33). In each case the
   narrowing commit migrated only its own tests. `e26459fe3` added `find()` to the caches it touched (A).
   `0950b16e2` built `committed-write-answer.js` so that doubles "cannot drift", and 5 files never moved to it.
   `04c35e7cd` bound only a "first batch" of fixtures, and the migrated lists of `replica-placement-admission-owner` omit the
   RC02 files.
2. **The change that stops the class.** (a) Tests construct the real owner, seeded with canonical rows, wherever one exists:
   `SystemTableCache` with `applySystemTableChange`, the ledger leader with its attached owner, `committed-write-answer.js`,
   `transaction-persistence-gateway.js`. The remaining doubles live in one shared module per port. (b) Each collaborator
   validator exports its method list from the owner module, e.g. the `FIND_METHOD_NAME` check
   (`table-creation-service-split-merge-coordination.js:21,30-39`) and `READ_ROWS/SUBMIT_MUTATION` (`table-creation-service-class.js:62-80`).
   The shared double asserts that list when it is built. A static census then refuses an object literal passed as that
   collaborator anywhere in `test/` outside the shared module. That census is a guard and needs its own quest (R17). It
   would also have caught the U-CALLCELL inconsistency, a predicate on one method and a call of another.
3. **Nothing ran the corpus on main heads.** 145 of the 242 files were red before PR #239, mostly since the 11-19..11-25 wave
   (A, B, C; `main-red-causes.md` §C). Of the 19 files with a second cause, 10 have an older one. More masked causes are
   likely in files whose first failure looks single: the wave counts in section 7 are an upper bound on green.
4. **Measurement code on decision paths** produced three product reds. RC05 put a timer inside a synced store transaction.
   B-B14's unfed `measureCreateStage` wrapper hides an awaited call from a sealed AST witness. The participant-release
   trace (R-1) changed a sealed input. Ruling 68 ("nothing unfed survives") applies to B-B14. RC05 has readers, so the
   clock must be injected.
5. **Failure handling leaks hide first failures.** 6 files ended by time budget (4 SIGALRM, 2 timeouts: 3 in C, 1 in A, 2 in
   B, VERIFIED from the headers). In at least two (C), a failed test kept running: a CDC obligation retried a definite payload
   refusal about once a second (`address-manager-peer-location-authority`; R13 finding for the CDC owner, INFERRED), and a
   two-node deployment was never torn down (`data-local-call-missing-cell-activation`).

## 7. Waves (each wave file-disjoint; red count simulated by `build_plan.py`)

| wave | packages | files turned green | still red after the wave |
|---|---|---|---|
| 0 | TR-00, TR-49, TIMING | 6 | 236 |
| 1 | TR-01, TR-02, TR-06, TR-07, TR-08, TR-11, TR-12, TR-13, TR-14, TR-15, TR-17, TR-18, TR-20, TR-36, TR-39, TR-42, TR-48 | 103 | 133 |
| 2 | TR-03, TR-04, TR-05, TR-09, TR-10, TR-16, TR-19, TR-23, TR-24, TR-25, TR-27, TR-32, TR-33, TR-35, TR-37, TR-38, TR-43, TR-44, TR-45, TR-47, TR-50, TR-51 | 65 | 68 |
| 3 | TR-21, TR-22, TR-26, TR-28, TR-29, TR-30, TR-31, TR-34, TR-40, TR-46 | 12 | 56 |
| never(in plan) | TR-41 | 56 | 56 |

- **Wave 0** (no edit): rerun on integration head `3f295a034` (R-1 + lint). TR-00's 6 files are expected green. That is
  INFERRED from R-1's verification; B's A/B for `cdc-owner-fact-hosted-replica` on `39b261643` is VERIFIED. TR-49 and TIMING are reruns.
- **Wave 1** is cut from an integration head that contains S2 and S3. S3 (both snapshots) changes 133 non-generated files:
  4 that TR-06, TR-12 and TR-17 edit, and 13 failing tests. Without S3, hold TR-06, TR-12, TR-17 and two TR-02 tests. No wave-1 package edits a file
  of a static batch B01-B14, so they run beside the batches' stage 2 (`overlaps.tsv`). TR-02 delivers its helper as an early
  separate snapshot, like B01's constants pre-step.
- **Wave 2** starts after the TR-02 helper, the R09 rulings (TR-09, TR-19) and the rulings of TR-23, TR-24, TR-25 and TR-27
  are in. TR-09 also waits for B07 (file-size scope of `rebalance-coordinator-outcome-routing.test.js`). TR-16 waits for B14
  (`raft-rs-runtime-owner.js`, oversized-13). TR-35 takes `replica-handler-create-methods.js` whole: since R-1 was
  integrated, its 14 literal findings have no owner.
- **Wave 3** follows T-B (TR-28, TR-29), B02 (TR-26), B09 (TR-22), B03/B04/B05/B14 (TR-34), every batch with navigability
  rows (TR-40) and the `strict-operation-outcomes` owner (TR-31). `creation-support.js`, `dispatch-response-reconcile.js`
  and `transition-persistence.js` appear in the session start-up `git status` of the primary checkout as uncommitted changes
  (another branch, not read). TR-19, TR-31 and TR-40 must ask that owner first.
- **Hand-offs between waves** (one owner per file per wave): TR-02 hands `sql-query-engine.test.js` and
  `sql-query-engine-provision-partition-waits.test.js` to TR-05 (gateway), and `sql-query-engine-managed-split.test.js` to
  TR-10 (child descriptors), after its own integration. TR-04 applies the TR-06 recipe in `sql-workflow` and the TR-07 recipe
  in `minimal-deployment-call-cell-invocation-live`. TR-05 and TR-10 use the TR-02 helper in `partition-transaction-seam-falsifiers` and
  `sql-query-engine-managed-split-children`.

## 8. Contradictions and inconsistencies between the triage reports (what I checked)

1. **U-CALLCELL, A vs C.** A calls it an unrecorded contract change. C calls it a stale fixture and proposes renaming the
   fakes' `executeQuery` to `executeLocalQuery`. VERIFIED: the handler calls `executeQuery` (`runtime-service-call-cell-
   handler.js:352`) after checking `executeLocalQuery` (`:284`), and q2/q4 pass their fakes to that handler
   (`q2-...test.js:529,913`, `q4-...test.js:610,1041`). C's repair would turn the predicate's pass into a TypeError at the call. A's reading holds.
2. **U-TX1, B vs C.** B classes A5 a PRODUCT_REGRESSION (from `td-design-review.md` L1). C classes the restart milestone
   FIXTURE_STALE: the hold now stops the atomic decision write. VERIFIED: both witnesses hold on the same predicate and share
   the introducer `8897efeca`. Same mechanism INFERRED for A5. A5's `crashedAnswered: true` keeps a product question open.
3. **C-PLACEMENT-ADMISSION-BYTES "UNKNOWN, which side is wrong"** is settled by A's RC26/RC02 evidence. VERIFIED:
   `control-plane-rebalance` creates an ADD with `replicaId` (test:252-258), refused at `creation-support.js:582-588`. A
   files the sibling create-budget test under RC02 with introducer `376592b8b`. The throw itself is from `268d439b2`, an
   ancestor of `ea2df2b22`.
4. **A, internal.** For q9 and the cross-coordinator census, `preRunResult` says "same first failure at 4d86f0152" while the
   notes name an older, masked cause. For q9, the `find()` check came with `e26459fe3`, a descendant of `4d86f0152`
   (VERIFIED), so "same first failure" cannot be right. Both files carry the older cause as a second cause.
5. **A-RC05 "or delete the unread stats"** contradicts the stats' readers. Section 4 cites them (VERIFIED); only the injected clock remains.
   `00-context.md` ("no reader in src") is true, but tests and a sealed guard read the stats.
6. **Not contradictions.** "find() 22 files" (ruling 109) vs C's "23-file cluster" vs 28 unified is batch scoping (A 5, B
   22, C 1). C's "three time-budget headers, not six" is consistent: 3 C + 1 A + 2 B. A-RC08 and B-B03 are two branches of
   one function with different repairs.
