# Constant-key census: reads of constant-object members that do not exist

Reference: clean `main` checkout `/mnt/data/peter/projects/.worktrees/oltp-perf-20261128` at
`ab347e9625a64ed24b7700b8f958bd54d8e3db06` (`git status --short` empty before and after). All `path:line` at that
commit. Tool, raw output and validation: `lab/constant-key-census/`. VERIFIED = read in code or measured;
INFERRED = reasoned, not executed.

## 1. Result in one table

| Scope | Hits | WRONG_BEHAVIOUR | ACCIDENTAL | DEAD | TEST_OR_TOOL_ONLY | false positive |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `src/` | 51 | 16 sites (7 defects) | 26 | 4 | - | 5 |
| `scripts/`, `test/distributed/harness/`, `docs/` | 18 | - | - | - | 14 | 4 |
| other `test/` (not reviewed one by one) | 204 | - | - | - | 68 high-confidence | >=5 + unfrozen tier |

All five known sites are found (VERIFIED); two of the brief's paths are wrong: the files are
`src/bootstrap/join-readiness-replica-operation-methods.js:323` and
`src/bootstrap/owners/bootstrap-topology-snapshot-owner-authoritative-rows.js:460`. The census adds 41
further product sites beyond those five, including a third `COLUMN.TABLE_NAME` at
`src/query/query-executor-write-retry-routing.js:486`.

## 2. Method and measured coverage

`lab/constant-key-census/census.mjs` (espree 10.4 + eslint-scope 8.4 + eslint-visitor-keys, resolved from the
checkout). Every `.js/.mjs/.cjs` under `src scripts test docs` is parsed (6,484 files, 0 parse failures; 6,525
modules including imported ones). For each non-computed member read `X.K`, `X.A.B`, literal-keyed `X['K']` and
destructuring `const {K} = X` / `({K} = X)` the base is resolved with real scope analysis (shadowing respected)
through: `const` bindings, `import {a as b}`, default and namespace imports, `export {..} from`, `export *`,
`export * as`, `Object.freeze(...)` and its aliases (`const objectFreeze = Object.freeze`), `deepFreeze`-style
helpers, spreads of resolvable objects, static computed keys, nested literals, destructured "shared bags"
(`const {X} = SOME_SHARED`), to an object literal or a module namespace. A key is present when the literal, a
spread source, a static write (`X.K = ...`, iterated to a fixpoint, 3 passes) or `Object.prototype` has it.
Excluded: write targets, `delete`, `in`, dynamic `X[k]`; objects with computed keys, unresolved spreads or dynamic
writes (`Object.assign(X, ..)`, `X[k] =`) are "open" and counted as unverifiable. Optional chaining, `typeof`,
comparisons and tests are kept but tagged in `hits.json` (no hit relied on them).

Tiers: `frozen` (literal reached through a freeze), `namespace`, `name-inferred` (an UPPER_CASE constant injected
through a parameter/options object, checked against the unique exported frozen object of that name in `src`;
INFERRED until the injection is read, done for all four `src` ones), `unfrozen-closed`, `unfrozen-escaping`
(passed to a callee that may add the key).

Validation (VERIFIED): (a) on `main` it reports all five known sites; (b) a scratch copy of `src` with five planted
reads (`NUM.X`, `NS.COLUMN.X` through `import * as`, `NS.X`, nested `OBJ.INNER.X` through a spread, destructured
`{X} = OBJ`) reports exactly the 47 baseline hits + the 5 planted, and none of 3 planted valid reads
(`lab/constant-key-census/planted-reads.js.txt`, `plant-validation-output.json`); (c) the existing
`test/constants/message-table-census.test.js` (all `*_MSG` members in `src`) passes on `main`
(`message-table-census-run.txt`) and the census finds no `*_MSG` hit in `src` either (two in
`test/convergence/formation-joint-admission-rounds.js:175,177`, outside that test's scope).

Coverage, primary scope (`src scripts docs test/distributed/harness`, `coverage-summary.json`, VERIFIED):
- 416,068 static member/destructure sites; 14,955 are write targets. 70,916 are checked against a resolved literal or
  namespace (69,602 present, 58 missing, 1,067 name-inferred of which 11 missing, 189 on open objects). The rest
  have bases that are not constant objects: parameters 117,239, call/await/`new` results 71,893, `this` 44,188,
  globals 44,024, package imports 15,721, mutable/uninitialised bindings 11,434, arrays/classes/strings 10,436,
  other expressions about 15,000.
- The relevant denominator is UPPER_CASE bindings whose members are read: 14,550 module bindings. 12,011 (82.5%)
  resolve to a literal or namespace and are checked; 1,349 are arrays/regexes/strings; 881 are `new Set/Map`
  instances; **309 (2.1%) may be objects and are not statically resolvable**: 153 call results (builders,
  `Object.freeze(Object.values(..))`), 148 injected through parameters without a unique canonical name, 8 other.
  `unresolved-uppercase-bindings.json` lists each with its initializer.

## 3. All primary-scope hits, by class

Since = first commit containing the read (`git log --reverse -S`, `history.json`); 5b9c56b90 is the initial import.

| Class | file:line | Expression | Resolved object (defined at) | Effect at run time | Since | Covering test |
| --- | --- | --- | --- | --- | --- | --- |
| W1 | src/debug-runtime/debug-metadata-service.js:74,390,425; -row-normalizers.js:43 | `DBF.TENANT_ID` | DEBUG_BREAKPOINT_FIELD (src/debug-runtime/debug-metadata-constants.js:26) | breakpoint rows written with key `undefined`, listed with `WHERE undefined = ?1` | a4f4d8a70 2026-02-15 | vacuous, see W1 |
| W2 | src/live-query/live-query-remote-target-resolver.js:45 | `TABLES.PARTITION_REPLICAS` | TABLES (src/constants/tables.js:1) | real cache throws on a leaderless partition | 3619a5066 2026-11-22 | fixtures accept `undefined` |
| W3 | src/control-plane/publication-active-gate-handoff-contract-evidence.js:440,444,446 | `..._HANDOFF_FIELD.CODE`, `.REASON` | PUBLICATION_ACTIVE_GATE_HANDOFF_FIELD (...-constants.js:168) | `reasons[].code`, entry `code`/`reason` ignored | 5f17f349b 2026-05-24 | only `reasonCodes` arrays tested |
| W4 | src/rebalancer/unified-rebalancer-priority-recovery-follow-up-decisions.js:54,55 | `PRIORITY_RECOVERY_FOLLOW_UP_FIELD.VISIBILITY_STATE` | (src/rebalancer/unified-rebalancer-follow-up-shared.js:91) | 2 of 3 visibility inputs never read | 4b87d16ea 2026-05-08 | none found |
| W5 | src/bootstrap/owners/seed-registration-runtime-owner.js:42; src/bootstrap/bootstrap-service-replica-registration-methods.js:576 | `BOOTSTRAP_ERROR.PARTITION_LEADER_MISSING`, `.STATE_MACHINE_MISSING` | BOOTSTRAP_ERROR (src/bootstrap/bootstrap-constants.js:370) | critical errors thrown with empty message | dc9927ec7 2026-03-03; 5b9c56b90 | none found |
| W6 | src/query/partition-resolver.js:153; -composite.js:351; -key-conditions.js:67 | `PREDICATE_SHAPE.POINT` | DISTRIBUTED_PREDICATE_SHAPE (src/query/distributed/distributed-query-plan-constants.js:39) | contradiction plan reports shape `scatter` | 3edc53a9b 2026-10-29 | contradiction-pruned-empty-query.test.js does not assert shape |
| W7 | src/admin/admin-control-snapshot-readiness-diagnostics-methods.js:701 (name-inferred) | `COLUMN.TABLE_NAME` | COLUMN (src/constants/columns.js:1), injected by src/admin/admin-control-snapshot.js:140 | workflow-admission `tableName` always null | 5b9c56b90 | none found |
| ACCIDENTAL | src/admin/admin-shared-metadata-consistency.js:101 | `COLUMN.REPLICA_COUNT` | COLUMN | `row[undefined] ?? row.replica_count` - literal alias answers | 28f413983 | - |
| ACCIDENTAL | src/bootstrap/join-readiness-replica-operation-methods.js:323; src/bootstrap/owners/bootstrap-topology-snapshot-owner-authoritative-rows.js:460 | `COLUMN.TABLE_NAME` | COLUMN | `row.table_name` alias answers | 5b9c56b90 | fixtures write `[COLUMN.TABLE_NAME]` (key `undefined`), pass via `table_id` |
| ACCIDENTAL | src/query/query-executor-write-retry-routing.js:486 | `COLUMN.TABLE_NAME` | COLUMN | always falls to `resolvePartitionTableId`; system table ids equal their names (src/bootstrap/system-table-schemas-constants.js:129) | 5b9c56b90 | - |
| ACCIDENTAL | src/admin/admin-service-discovery-table-readiness-methods.js:100,122,155 (name-inferred) | `COLUMN.TABLE_NAME` | COLUMN via src/admin/admin-service-discovery.js:576 | `firstStringField(row, undefined, 'table_name', ..)` | 5b9c56b90 | - |
| ACCIDENTAL | src/bootstrap/phases/seed-partitions-phase.js:595 | `STRING.COMMA` | STRING (src/constants/strings.js:1) | `join(undefined)` = `join(',')` | a767c13ad | - |
| ACCIDENTAL | src/node/node-host-statistics-sampler.js:17 | `STRING.ENCODING_UTF8` | STRING | Buffer coerced by `RegExp.exec` (in repair) | 893709f15 | - |
| ACCIDENTAL | src/cdc/cdc-integration-service-owner-rpc-read-execution.js:39,40 | `QUERY_ERROR_CODE.ROUTER_CONNECTION_CLOSED`, `.ROUTER_MESSAGE_TIMEOUT` | QUERY_ERROR_CODE (src/query/query-constants.js:56) | retry list is `[undefined, undefined]` against a string code (:212); fallback still taken through `deferRetry`, which router errors set (src/transport/message-router-reconnect-behaviors.js:78-80, message-router-delivery-lifetime.js:10-15) - carried to the result: INFERRED | e2797b6c8; d943df3bf | test/cdc/authoritative-owner-rpc-sql-fallback.test.js:196 passes via `retryAfterMs` |
| ACCIDENTAL | src/cdc/cdc-integration-service-shared.js:432 | `QUERY_ERROR_CODE.ROUTER_CONNECTION_CLOSED` | QUERY_ERROR_CODE | code test never true; text "Connection to node X closed" (src/constants/transport.js:343) matches the fragments | e2797b6c8 | - |
| ACCIDENTAL | src/control-plane/control-plane-system-table-gateway-read-contracts.js:458,475,492,519,529 | `..._GATEWAY_LITERAL.REQUIREAUTHORITATIVE`, `.PREFERAUTHORITATIVEREAD` | (src/control-plane/control-plane-system-table-gateway-constants.js:4) | `applyProfileDefault` (:394) writes `options.undefined = true`; the meant options have no reader in the read path | keys removed d29c7d8c8 2026-08-21, readers left | - |
| ACCIDENTAL | src/control-plane/readiness-planning-global-projection.js:143 | `FIELD.SERVICE_ID` | FIELD (src/constants/fields.js:1) | alias for camelCase records lost; rows carry `service_id` (INFERRED) | a8f546c34 | - |
| ACCIDENTAL | src/partition/partition-locking-read-write-check.js:111; src/query/sql-locking-read-execution.js:751 | `QUERY_AST_NODE.TABLE` | QUERY_AST_NODE (src/query/query-constants.js:409) | `from.type` undefined; the renderer ignores it (src/query/sql-statement-renderer.js:388-392) | d8def3d0c 2026-10-31 | - |
| ACCIDENTAL | src/query/distributed/distributed-transaction-statement.js:239; src/query/sql-query-engine-global-index-integration.js:630 | `QUERY_OPERATION.SELECT` | QUERY_OPERATION (src/query/query-constants.js:37) | result `operation: undefined`; no reader found (pgwire tags by `statementType`) | 54dd2d7ce | - |
| ACCIDENTAL | src/rebalancer/operation-workflow-growth-promote.js:172 | `ReplicaOperationResponseStatus.FAILED` | (src/rebalancer/replica-operation-constants.js:114) | dispatch result `status: undefined`; durable op status is FAILED | 530035262 2026-11-20 | growth-promote-authoritative-completion-and-progress.test.js:871 compares to the same undefined |
| ACCIDENTAL | src/rebalancer/priority-publication-safety-rows.js:194,316 | `POLICY_READ_REASON.POLICY_READ_UNAVAILABLE` | (src/policy/policy-constants.js:48) | default reason used only when the decision has none; then reason `undefined` | c1c57b1d9 2026-11-08 | - |
| ACCIDENTAL | src/topology/cdc-group-propagation-routing.js:174 | `LATENCY_GROUP_STATE.DEGRADED` | (src/topology/latency-topology-constants.js:41) | next disjunct `ROUTING_DOMAIN_GROUP.DEGRADED` matches | 248f6707e | - |
| DEAD | src/cdc/cdc-emitter.js:27 | `SQL.INSERT_OR_REPLACE` | SQL (src/constants/sql.js:3) | CDCEmitter has no production importer; if revived, INSERT OR REPLACE yields no operation | 5b9c56b90 | cdc-emitter tests skip that form |
| DEAD | src/live-query/live-query-startup-wiring.js:102 | `TABLES.PARTITION_REPLICAS` | TABLES | branch never taken (no such table) | 3619a5066 | live-query-startup-wiring.test.js:334 feeds `undefined` |
| DEAD | src/rebalancer/priority-publication-safety-shared.js:36,37 | `{isPriorityControlPlanePartition, isSystemTablePartition} = OPERATION_WORKFLOW_OWNER_SHARED` | unfrozen bag (src/rebalancer/operation-workflow-owner-shared.js:530) | undefined helpers, re-exported at :146-147, never called | 28f413983 | - |
| false pos. | src/node/replica-handler-create-methods.js:488; src/query/query-executor-unknown-outcome.js:290,291; src/sea/runtime-file-resolution.js:28 (x2) | callee-written keys | unfrozen locals | set by src/node/replica-handler-create-status-methods.js:456, query-executor-unknown-outcome.js:109, `Error.captureStackTrace` | - | - |
| TOOL | scripts/quest-evidence/tx1-historical-before-l6-witness.mjs:42,51 | `OP.BEGIN_TRANSACTION`, `OP.PREPARE_TRANSACTION` | PARTITION_SERVICE_OPERATION | by design: copied into pinned source 2a21e39ce (:1-3) | 54dd2d7ce | - |
| TOOL | test/distributed/harness/comparative-benchmark-tidb-cases.js:219 (+ test/distributed/scenarios/scenario-a-new-order-contention-lagrange.js:45) | `OLTP_PAIRED_RETRY_OUTCOME.COMMITTED` | RETRY_OUTCOME (test/distributed/harness/oltp-paired-retry-owner.js:13) | success returns `{result, evidence}` (:219), so `undefined === undefined` gives `committed`; failures throw, `aborted` unreachable | abef6c953 2026-10-30 | - |
| TOOL | test/distributed/harness/__tests__/failure-bundle-*-test-cases.js (10 sites, 3 frozen + 7 name-inferred) | `CONTROL_PLANE_READINESS_REASON.PUBLICATION_EPOCH_PENDING` | (src/control-plane/control-plane-readiness-constants.js:47); key lives in CONTROL_PLANE_PRIORITY_RECOVERY_REASON (:66) | fixtures carry reason `undefined` | 744a82d13 | - |
| TOOL | test/distributed/harness/__tests__/write-ack-visibility-scenario.test.js:149 | `LOG_MARKER_STATE.FAILED` | (src/control-plane/owners/log-diagnostic-marker-contract.js:12, only RECORDED) | stub answers `markerState: undefined` | 54dd2d7ce | - |
| false pos. | harness __tests__/real-product-cluster-deployer-recovery.test.js:65, __tests__/run.test.js:69, failure-bundle-startup-decision-and-convergence-mapping-test-cases.js:158,280 | absence assertions; callee-written | - | intended | - | - |

Other tests (`hits.json`, `primary:false`): 68 high-confidence hits on 40 distinct expressions, e.g.
`SERVICE_STATUS.JOINING` x7 (test/rebalancer/readiness-policy-equivalence-characterization.test.js:215),
`COLUMN.TABLE_NAME` x14, `COLUMN.PROTOCOL/HOST/PORT/PATH`, `TEST_NODE_ID.FOURTH/FIFTH`,
`REQUEST_CELL_ROUTE_ERROR_CODE.UNAUTHENTICATED` x3, `QUERY_ERROR_CODE.QUERY_ROUTING_FAILED`; 5 are deliberate
absence assertions (`t.notOk(STARTUP_PIPELINE_EVENT.CLEANUP_START)`, `CREATE_TABLE_ACTION.CREATE_EPHEMERAL`).
136 unfrozen-tier test hits are not reviewed (sampled: stubs mutated via `this` or callees).

## 4. WRONG_BEHAVIOUR in detail

**W1 debug breakpoints lose their tenant (functional, reachable).** `DEBUG_BREAKPOINT_FIELD` never had
`TENANT_ID` (VERIFIED at a4f4d8a70 and HEAD). `BREAKPOINT_COLUMNS` holds `undefined` (debug-metadata-service.js:71-82),
`upsertRow` builds `{undefined: tenantId}` (:671-678), `listBreakpoints` sends `WHERE undefined = ?1` (:424-428), the
row normalizer reads `row[undefined]` (row-normalizers.js:43). Reached from the admin debug routes
(src/admin/admin-debug-handlers.js:332,361; store built by default at src/admin/admin-websocket-api-base.js:159-164).
Real gateway outcome (column error vs. empty list): INFERRED. Test: debug-metadata-service.test.js:85-120 checks only
that another tenant reads nothing; its memory gateway ignores SQL text and filters `row.tenant_id`, which the rows
lack, so the assertion holds because nobody can read the breakpoints. Intended key: `TENANT_ID: 'tenant_id'` in
DEBUG_BREAKPOINT_FIELD (column exists, src/bootstrap/system-table-workflow-schema-definitions.js:265-290; same key in
DEBUG_SESSION_FIELD, debug-metadata-constants.js:15). Red witness: write then list breakpoints for the same tenant
returns 1 row with `tenantId`, and the upserted row has `tenant_id` and no `undefined` key.

**W2 live-query remote target throws on a leaderless partition (functional).** With no `leader_node_id`,
`resolveRemoteNodeId` calls `readTableRows(cache, undefined, ..)` (:43-48); the production cache is
`options.systemTableCache` (src/live-query/live-query-startup-wiring.js:383) whose `filter` validates the name and
throws (src/cache/system-table-cache-observation-methods.js:576-577, src/cache/system-table-cache.js:603-608, VERIFIED);
callers src/live-query/live-query-remote-cdc.js:626,708 do not catch it (INFERRED from the read). No
`partition_replicas` table exists; the meant semantics (pick a replica) is a fallback the owner rules forbid.
Repair: delete the branch and return a named "no leader" outcome. Red witness: real `SystemTableCache`, partition
row without leader: `resolveRemotePartitionTarget` must not throw (it throws today). Tests use fake caches that answer
`TABLES.PARTITION_REPLICAS` (test/test-helpers/live-query-remote-cdc-fixture.js:80, live-query-startup-wiring.test.js:334).

**W3 active-gate handoff ignores object-shaped readiness reasons (functional, effect INFERRED).** Before the split
5f17f349b the normalizer read `PUBLICATION_ACTIVE_GATE_HANDOFF_READINESS_REASON_FIELD.CODE` (5f17f349b^:
publication-active-gate-handoff-contract.js:1349-1360); the split rewrote it to `PUBLICATION_ACTIVE_GATE_HANDOFF_FIELD.CODE`
(absent) and added `readinessEntry[FIELD.CODE]`/`[FIELD.REASON]` (absent). Pending-recovery node detection
(:540-563) feeds `buildPublicationActiveGateHandoffContract`, called by
src/control-plane/membership-publication-coordinator-reconcile.js:479 and heartbeat-service-lifecycle-methods.js:434.
Per-node readiness snapshots carry `reasons: [{code}]` (src/control-plane/eligibility-snapshot.js:70-83,302-315);
whether they also carry `reasonCodes` on this path: INFERRED no. Intended key: READINESS_REASON_FIELD.CODE
(-constants.js:302-306). Red witness: `normalizePublicationActiveGateHandoffReasonCodes({reasons:[{code:'x'}]})`
(exported, :594) returns `['x']`; today `[]`.

**W4 priority-recovery follow-up ignores `visibilityState` (functional, effect INFERRED).** The key never existed;
producers name the field `visibilityState` (src/rebalancer/operation-lifecycle.js:490,644). A coordinator snapshot
whose only evidence is `visibilityState` counts as "not visible" and `shouldPreferPlanningPriorityRecoveryOperationCreation`
(:84-) may prefer planning-side creation. Intended: add `VISIBILITY_STATE: 'visibilityState'` or delete the two
candidates (owner decision). Red witness: `hasPriorityRecoveryCoordinatorDecisionOperationVisibility({observation:
{visibilityState:'visible_at_active_gate'}})` is true; today false.

**W5 bootstrap critical errors without message (diagnostic).** `throw new Error(undefined)` / `assertCritical(x,
undefined)` (src/utils/assert.js:11-31). Intended: define both keys in BOOTSTRAP_ERROR (bootstrap-constants.js:370-386).
Red witness: `getLeaderPartition('absent')` and `registerReplicasWithStateMachine(null, new Map())` reject with a
non-empty named message.

**W6 contradiction plans labelled scatter (diagnostic).** Resolver records `predicateShape: undefined`
(partition-resolver.js:93-107,224-228); the planner masks it with `|| SCATTER` (distributed-query-planner.js:462).
Execution is right (`partitionIds: []`). Intended: a named shape for a pruned-empty contradiction at the owner
(R07); no `POINT` ever existed. Red witness: plan of `WHERE pk = 1 AND pk = 2` has a non-`scatter` key shape.

**W7 admin workflow-admission `tableName` always null (diagnostic).** `firstStringField(tableRow, undefined, 'name')`
over `tables` rows (admin-control-snapshot-control-plane-diagnostics.js:593-596), which have `table_name` and no `name`
(src/bootstrap/system-table-core-schema-definitions.js:19-56). Intended: `COLUMN.TABLE_NAME`, which the canonical
COLUMN lacks although `tables` and `partitions` both have the column; adding `TABLE_NAME` and `REPLICA_COUNT` to
COLUMN repairs W7 and the seven ACCIDENTAL COLUMN sites (whose literal aliases then go). Red witness:
`buildWorkflowAdmissionEntry({table_id:'t', table_name:'orders', ..})` reports `tableName: 'orders'`.

## 5. Why tests missed them, and prior occurrences

Three masks recur (VERIFIED at the sites above): alias chains (`row?.[COLUMN.X] ?? row?.x ?? row?.camelX`,
7 ACCIDENTAL sites, an R08 one-canonical-shape problem of its own; 4 more pass through a following disjunct), a
`|| DEFAULT` after the read (W6), and tests
importing the same missing constant as the code (growth-promote test :871, live-query fixtures, debug fake gateway),
which makes the assertion `undefined === undefined`.

Prior occurrences (git log, VERIFIED): 73fbf0576 (2026-11-21) provisioning-deadline error with an empty message (member
only in QUERY_LOG_MSG), found by a QUERY_ERROR_MSG census under src/query (test/query/provisioning-deadline-error-message.test.js);
ab3e4b9af defined three more QUERY_ERROR_MSG members; 70dfcdba8 added test/constants/message-table-census.test.js
(every `*_MSG` member in src: regex, runtime import, name-pattern scoped); e5cdc7770 defined
BOOTSTRAP_API_LOG_MSG.LEADERS_READY (masked by a `||` fallback) and JOINING_ERROR_MSG.CONTROL_PLANE_MESSAGE_WAS_NOT_ACKNOWLEDGED
(empty error); f5bcbe857 (2026-11-22) witnessed ROUTER_ERROR_MSG.addressInUse (a TypeError) and two ROUTER_LOG_MSG members
whose test filtered `message === undefined` and passed vacuously. Each was found by a census narrowed to one name
pattern or file; the class outside `*_MSG` stayed open. `solve/quests/*/log.ndjson` holds no record of this class
(searched; adjacent "undefined" findings there have other causes: a missing await in
comparative-campaign-explicit-provisioning, a missing argument in local-leadership-tenure-bound-safety-evidence).

## 6. Systemic repair (described, not implemented)

Freezing is not enough: 59 of the 60 high-confidence primary hits read frozen objects (the 60th a namespace). ESLint has no core rule for
object members (`import/namespace` covers namespaces only and is not installed); `tsc --checkJs` (typescript 5.9 is
a devDependency) would report TS2339 but over 6,500 untyped files with far more unrelated noise.

One owner for the invariant "every statically resolvable constant member that is read exists": replace
`test/constants/message-table-census.test.js` (not a parallel checker) with `scripts/check-guideline-constant-members.js`
built on `scripts/guideline-check-shared.js` (espree + eslint-visitor-keys, already direct; make eslint-scope 8.4,
present via eslint, a direct devDependency) and the resolution of `census.mjs`. Register it as
`audit:guideline:constant-members` in the `audit:guidelines` chain (package.json:323), in the
`npm-run-audit-guidelines` subtasks of test/manifests/proof-obligations.json (inputs `scripts/** src/** test/**`), and
as a staged-file `run_check` beside the other guideline checks in .githooks/pre-commit:137-146 (report filtered to
staged files, resolution over their lazily parsed import closure; all of `src` takes about 5 s). Rule: fail on a read
or destructure of a key absent from a frozen object literal or module namespace; report the name-inferred tier;
require exported UPPER_CASE object literals to be frozen so they enter the checked tier (139 unfrozen module-level
UPPER literals in `src` by grep, INFERRED; `OPERATION_WORKFLOW_OWNER_SHARED` is one), instead of checking unfrozen
objects. Allowed forms: absence assertions written as `Object.hasOwn(X, 'K') === false`, and files that run on a
pinned historical source (scripts/quest-evidence/tx1-historical-before-l6-witness.mjs). Repair the 69 primary hits
first (then no baseline), or seed a one-way count baseline like the other guideline checkers.

False-positive surface measured on this census: 128 frozen/namespace/name-inferred hits repo-wide, 9 not defects
(7 absence assertions, 2 historical-source reads): 7%. The unfrozen tiers (145 hits) are mostly false positives and
stay out. Blind spot: the 309 unresolvable UPPER bindings (2.1%) and dynamic `X[k]` reads.

## 7. What the tool cannot see

Computed reads `X[k]`; objects produced by calls (`Object.fromEntries`, builders), class statics, `this` members,
CommonJS `require`, dynamic `import()`, JSON imports; constants passed through parameters without a unique canonical
name; objects mutated by callees (unfrozen tier); wrong string literals (`row['table_nmae']`); a key that exists in
the wrong object (W3 looked right to the eye); a present key with the wrong value; files outside
`src scripts test docs` (vendor, examples). The name-inferred tier assumes the injected binding is the canonical
object (checked by hand for the four `src` sites). Reachability and effects marked INFERRED were reasoned from code,
not executed.
