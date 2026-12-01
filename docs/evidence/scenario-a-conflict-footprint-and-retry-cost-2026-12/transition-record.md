---
audience: evidence
recorded: 2026-12-01
quest: scenario-a-conflict-footprint-and-retry-cost
---

# Transition Record - `scenario-a-conflict-footprint-and-retry-cost` (A5C)

- **Quest**: `scenario-a-conflict-footprint-and-retry-cost` (Epic: `scenario-a-sustained-throughput-and-latency`)
- **Worktree / Base HEAD**: `/mnt/data/peter/projects/.worktrees/scenario-a-a5c-spans-20261201` (`work/scenario-a-a5c-spans-20261201`, base `0ac6f0939`, Phase 1 commit `52cf44764`)
- **Phase**: Phase 2 implemented and locally verified (all 9 required modifications from independent adversarial design review `subagent:7b538d76` applied; 5/6 evidence receipts GREEN, pending independent candidate verification for `independent-conflict-review`)
- **Rule-Set / Instruction Sources**: `AGENTS.md`, `docs/steering/rules.md` (R01-R27), `docs/steering/workflow-guidelines/solver-quests.md`, `solve/specs/scenario-a-sustained-throughput-and-latency/requirements.md`, `solve/epics/scenario-a-sustained-throughput-and-latency.md`

---

## 1. Verified Causal Defect and Measuring Red Baseline (`0ac6f0939`)

### 1.1 Exact OLTP Workload Attribution (`test/distributed/reference-client/lagrange-oltp-adapter.js`)

Auditing every statement in the canonical Scenario A OLTP workload against its declared primary key confirms that all exact-PK statements (`warehouse`, `district`, `customer`, `item`, `stock`, `orders` insert/update, `new_order` insert/delete, `order_line` insert, `history` insert) are already scoped to exact PK tuples. Every false conflict on disjoint districts/orders stems from **one systemic omission** in the partition footprint contract: the contract models only full exact PK tuples (`k === pkCols.length`) or the entire partition (`*` / `readScope: 'partition'`), with no representation for contiguous leading PK-prefix spans (`1 <= k < pkCols.length`):

| OLTP Statement | Table Primary Key | Bound Leading PK Prefix | Current Behavior (`0ac6f0939`) | False Conflict Consequence |
| --- | --- | --- | --- | --- |
| `DELIVERY_MARK_LINES` (`UPDATE order_line SET delivered = 1 WHERE warehouse_id = $1 AND district_id = $2 AND order_id = $3`) | `(warehouse_id, district_id, order_id, line_number)` | `(w, d, o)` (`k = 3 < 4`) | `extractStatementWriteFootprint` returns `scoped: false` -> active write sentinel `'*'`, committed generation row `scoped = 0, row_keys_text = '[]'` | Blocks every concurrent `order_line` writer (`ALREADY_ACTIVE '*'`) and forces every in-flight `order_line` transaction to fail PREPARE (`CONFLICT` / SQLSTATE `40001`) |
| `DELIVERY_OLDEST_NEW_ORDER_FOR_UPDATE` (`SELECT order_id FROM new_order WHERE warehouse_id = $1 AND district_id = $2 ORDER BY order_id ASC LIMIT 1`) | `(warehouse_id, district_id, order_id)` | `(w, d)` (`k = 2 < 3`) | `extractQueryReadFootprint` returns `scoped: false` -> `widenSessionReadToPartition` (`readScope: 'partition'`) | Any `new_order` insert in any other district triggers `STALE_READ` or PREPARE `CONFLICT` (`40001`) |
| `DELIVERY_LINES_FOR_UPDATE` (`SELECT amount_cents FROM order_line WHERE warehouse_id = $1 AND district_id = $2 AND order_id = $3 ORDER BY line_number`) | `(warehouse_id, district_id, order_id, line_number)` | `(w, d, o)` (`k = 3 < 4`) | `extractQueryReadFootprint` returns `scoped: false` -> `widenSessionReadToPartition` (`readScope: 'partition'`) | Any `order_line` insert in any other district/order triggers `STALE_READ` or PREPARE `CONFLICT` (`40001`) |
| `ORDER_STATUS_LATEST` (`SELECT ... FROM orders WHERE warehouse_id = $1 AND district_id = $2 AND customer_id = $3 ORDER BY order_id DESC LIMIT 1`) | `(warehouse_id, district_id, order_id)` | `(w, d)` (`k = 2 < 3`, non-PK `customer_id` safely over-approximated by `(w, d)`) | Widens to `readScope: 'partition'` | Unnecessary partition-wide read scope |
| `ORDER_STATUS_LINES` (`SELECT ... FROM order_line WHERE warehouse_id = $1 AND district_id = $2 AND order_id = $3 ORDER BY line_number`) | `(warehouse_id, district_id, order_id, line_number)` | `(w, d, o)` (`k = 3 < 4`) | Widens to `readScope: 'partition'` | Unnecessary partition-wide read scope |

`STOCK_LEVEL_COUNT` (multi-table `JOIN`) and any statement missing `pkCols[0]` (e.g. `WHERE d_id = ?`, `WHERE o_id < ?`) remain whole-partition unscoped.

### 1.2 Genuine Measuring Red Witness Baseline (`0ac6f0939`)

Executed through `node scripts/quest-evidence/scenario-a-conflict-footprint-and-retry-cost.js` over `test/partition/scenario-a-conflict-footprint-and-retry-cost.test.js` (probe metric `6`, target `0`, `measuring=true`, `0/6` receipts passing):

1. `conflicts-attributed-to-exact-dependency`:
   - **Healthy controls PASS**: exact `INSERT order_line`, exact `UPDATE stock`, unscoped `WHERE d_id = ?` write/read, same-row stock conflict (`detail = '["1","10"]'`).
   - **RED failure**: `DELIVERY_MARK_LINES` returned `{"scoped":false,"rowKeys":[],"pkTuples":[]}` instead of a scoped PK-prefix span.
2. `disjoint-rows-progress-true-conflicts-refused`:
   - **All 5 healthy adversarial controls PASS**: same-prefix insert `(1,2,50,2)` vs `DELIVERY_MARK_LINES (1,2,50)` (both orders), phantom `new_order (1,2,49)` after `DELIVERY_OLDEST_NEW_ORDER (1,2)`, same-row `stock (1,7)`, overlapping partial prefixes `(1)` vs `(1,2,50)`, and unscoped `WHERE d_id = 2` all refused with conflict (`40001`).
   - **RED failure**: Disjoint `DELIVERY_MARK_LINES (1,2,50)` vs `INSERT order_line (1,1,100,1)` refused with `participant_transaction_already_active` (`detail: "*"`).
3. `generation-and-range-safety`:
   - **Healthy controls PASS**: PK-mutating UPDATE unscoped, non-leading range SELECT refuses across commits, PREPARED `(1,2,50)` survives volatile wipe and full file-backed `PartitionService` reopen and refuses overlapping `(1,2,50,9)`, malformed `'spans'` `validationText` fails closed.
   - **RED failure**: Disjoint PREPARE `(1,1,100,1)` blocked (`row=undefined`, `RESERVED`) by reopened PREPARED `DELIVERY_MARK_LINES (1,2,50)`.
4. `retry-and-reservation-lifetime-controls`:
   - **Healthy controls PASS**: `> 64` IN-list widens to unscoped; overlapping writer `(1,2,50,9)` parks behind active `(1,2,50)` holder.
   - **RED failure**: Disjoint writer `(1,3,70,1)` falsely parked behind active `DELIVERY_MARK_LINES (1,2,50)`.
5. `real-attempt-amplification-reduction`:
   - **Healthy control PASS**: `trueConflicts = 2/2` on same-order contention.
   - **RED failure**: `disjointFalseConflicts = 8` across `24` attempts (`committedDeliveries = 0/8`, `committedNewOrders = 16/24`, `retryElapsedMs = 70.10 ms`).
6. `independent-conflict-review`: fails cleanly until Phase 2 independent verification is recorded.

---

## 2. Canonical PK-Prefix Span Contract and Overlap Algebra

### 2.1 Canonical Token Format

- **Single-column exact PK** (`pkCols.length === 1`): existing `String(normalizePkScalar(v0))` (e.g., `'k-1'`). A 1-column PK can never emit a prefix span (`1 <= k < 1` is empty).
- **Composite exact PK** (`pkCols.length >= 2`): existing `JSON.stringify(parts)` where `parts = tuple.map((item) => String(normalizePkScalar(item)))` (e.g., `'["1","2","50","1"]'`). Unique-constraint INSERT tuples remain `JSON.stringify(['__uq__:col1,col2', ...uVals])`.
- **Canonical PK-prefix span token** (`pkCols.length >= 2`, `1 <= k < pkCols.length`):
  ```
  PREFIX_SPAN_TOKEN_PREFIX = 'prefix:'
  token = 'prefix:' + JSON.stringify(parts)   // parts: non-empty string[] of length k
  ```
  Examples:
  - `order_line (w_id=1, d_id=2, o_id=50)` -> `'prefix:["1","2","50"]'`
  - `new_order (w_id=1, d_id=2)` -> `'prefix:["1","2"]'`
  - `order_line (w_id=1)` -> `'prefix:["1"]'`
- **Strict canonical validation** (`decodeCanonicalPrefixSpan(token)`):
  - Must be a string starting with `'prefix:'`.
  - Suffix must parse as a non-empty `Array` of `string` values (`parts.length >= 1`).
  - Must re-serialize identically (`'prefix:' + JSON.stringify(parts) === token`).
  - Any non-conforming token returns `null` (fail closed).
- **Namespace disjointness**: Composite exact keys always begin with `'['`, never `'prefix:'`. Single-column PK tables never emit prefix spans.

### 2.2 AST Extraction and Normalization Rules (`partition-write-footprint-contract.js`)

Given `pkCols = [pk_0, ..., pk_{m-1}]` (`m >= 1`) and `WHERE` predicate AST:

1. **Equality bindings**:
   - `col = scalar` and `col IN (s_1, ..., s_n)` populate `colMap.get(col)` with deduped canonical PK scalars (`isCanonicalPkScalar` + `normalizePkScalar`).
   - Rejected to `UNSCOPED_WHERE_EVAL`: non-equality operators (`<`, `<=`, `>`, `>=`, `!=`, `LIKE`, `IS NULL`, `IS NOT NULL`), `NOT IN`, subqueries/`EXISTS`, `NULL` or non-canonical scalars, non-PK columns.
2. **Contiguous leading prefix resolution**:
   - Compute longest `k` (`0 <= k <= m`) where `colMap.get(pkCols[i])` is non-empty for every `0 <= i < k`.
   - `k === 0` (missing `pkCols[0]`, e.g., `WHERE d_id = 2` or `WHERE o_id < 100`): unscoped (`*`).
   - `k === m`: exact full-PK tuples via Cartesian product of `pkCols[0..m-1]` bounded by `MAX_SCOPED_FOOTPRINT_TUPLES = 64`.
   - `1 <= k < m`: prefix span tuples via Cartesian product of `pkCols[0..k-1]` bounded by `MAX_SCOPED_FOOTPRINT_TUPLES = 64`.
3. **Boolean combinators**:
   - **`AND`**: Merge `colMap` via intersection per column (contradiction -> fail-closed `UNSCOPED_WHERE_EVAL`). Non-PK or range conjuncts (e.g., `AND customer_id = $3` or `AND o_id >= $4`) leave `colMap` intact (sound over-approximation: `A AND B ⊆ A`). If either side already produced scoped exact/prefix tuples (from a nested `OR`), filter them by the other side's `colMap`.
   - **`OR`**:
     - If both sides are scoped (exact tuples and/or prefix tuples): take their union, drop any exact tuple or longer prefix tuple subsumed by a shorter prefix tuple in the union, and enforce `exactRowKeys.length + prefixSpans.length <= MAX_SCOPED_FOOTPRINT_TUPLES` (64). Exceeding 64 widens fail-closed to unscoped (`*`).
     - If either side is unscoped: intersect `colMap` keys via `buildSharedOrColMap` (only PK columns bound on *both* sides survive); if no contiguous leading prefix survives -> unscoped (`*`).
4. **Preserved statement-level safety guards**:
   - `INSERT`: full PK + unique constraint tuples only (never partial prefix).
   - `UPDATE`: `updateMutatesPkOrSubquery` still rejects any assignment to a PK column or unique-constraint column or subquery to unscoped (`*`).
   - `DELETE`: `uniqueConstraintCols.length > 0` still rejects to unscoped (`*`).
   - `hasUnscopedSchemaConstraints === true`, missing `WHERE`, or any subquery in `WHERE` still rejects to unscoped (`*`).
5. **Canonical output normalization**:
   - `rowKeys` and `pkTuples` stay 1:1 (exact full-PK only; never partial tuples).
   - `prefixSpans` is deduplicated, subsumption-minimized (no span subsumed by a shorter span in the same set), lexicographically sorted, and frozen.
   - `scoped === true` iff `rowKeys.length + prefixSpans.length >= 1` and `<= MAX_SCOPED_FOOTPRINT_TUPLES`.

### 2.3 Exact Overlap Algebra (`src/partition/partition-footprint-span.js`)

Single canonical predicate owner consumed by active sessions, waiters, prepared reservations, generation history, staging direct-read checks, and locking-read checks:

| Left Element | Right Element | Overlap Rule |
| --- | --- | --- |
| `*` (unscoped) | any non-empty footprint | `true` (conflict) |
| exact key `K1` | exact key `K2` | `K1 === K2` (O(1) Set lookup) |
| exact key `K` | prefix span `P` (`prefix:[p_0..p_{k-1}]`) | Decode `K`: if `K` starts with `'['`, parse JSON string array `kParts`; if JSON parse fails return `true` (fail closed); otherwise return `kParts.length >= pParts.length && pParts.every((v, i) => kParts[i] === v)`. If `K` does not start with `'['`, treat as `[K]`. (No `__uq__:` bypass: genuine secondary unique keys such as `'["__uq__:email","a@b.com"]'` already compare disjoint from normal PK prefix spans because `pParts[0] !== '__uq__:email'`, while composite TEXT PKs starting with `'__uq__:'` retain full phantom and write-write isolation.) |
| prefix span `P1` | prefix span `P2` | `minLen = Math.min(p1.length, p2.length)`; return `true` iff `p1[i] === p2[i]` for all `0 <= i < minLen`. (Fail closed `true` if either token fails `decodeCanonicalPrefixSpan`.) |

Serializability soundness proof: any row `r` matching both `A` and `B` has full PK tuple `r` starting with every prefix in both `A` and `B`, so if `overlap(A, B) === false` there exists a coordinate `i` where `A` and `B` require distinct normalized scalar values, proving `rows(A) ∩ rows(B) = ∅`.

---

## 3. Durable Representation and Single-Cutover Format Contract

**Zero dual-reader, zero legacy fallback (R08, R11):**

### 3.1 `validationText` (`_participant_transactions.validation_text` and `PARTICIPANT_PREPARE`)

Pinned outer tuple remains `[["partition", partitionId, sha256("generation:" + g), originIndex, readDepRecord]]`, bound into `preparedDigest = sha256(operationsText + "\n" + validationText)`.

Add one canonical scope `PARTICIPANT_READ_DEPENDENCY_SCOPE.SPANS = 'spans'`:

| `readScope` | Canonical JSON Shape | Validation Invariants (fail closed to `null` on violation) |
| --- | --- | --- |
| `'none'` | `{"readScope":"none"}` | Exactly 1 key. |
| `'keys'` | `{"readScope":"keys","readKeys":[...]}` | Exactly 2 keys; `readKeys` non-empty, strictly ascending, unique, no `'prefix:'` tokens, `count <= MAX_KEYS (256)`, `utf8Bytes <= MAX_BYTES (65536)`. |
| `'spans'` | `{"readScope":"spans","readPrefixSpans":[...]}` or `{"readScope":"spans","readKeys":[...],"readPrefixSpans":[...]}` | 2 or 3 keys (omit `readKeys` when empty; reject empty `readKeys` array); `readPrefixSpans` non-empty, strictly ascending, unique canonical `'prefix:[...]'` tokens; `readKeys` (if present) strictly ascending, unique, non-empty, no `'prefix:'` tokens; combined `readKeys.length + readPrefixSpans.length <= MAX_KEYS (256)` and combined UTF-8 bytes `<= MAX_BYTES (65536)`. |
| `'partition'` | `{"readScope":"partition"}` | Exactly 1 key. |

- **Format gate & replica agreement**:
  - `decodeParticipantValidationText` enforces exact byte-for-byte `JSON.stringify` round-trip equality (`canonicalText === validationText`), failing closed (`null`) on any unknown scope, extra field, unsorted/duplicate array, malformed token, or budget overflow.
  - Pre-proposal admission (`isPinnedParticipantCommand` -> `BYTES_INVALID`) and committed apply (`applyParticipantPrepare` -> durable `REFUSED` with `CAUSE.CONFLICT`) reject malformed/unknown `validationText` identically on every replica.
  - Because `'spans'` is a distinct scope (never smuggled into `'keys'`), any mismatched build that does not understand `'spans'` fails closed at decode instead of misinterpreting a prefix span as a literal row key.

### 3.2 `_partition_write_generation_history.row_keys_text` (Single-Cutover v2 Format)

- **Single canonical format** (owned by `encodeGenerationHistoryFootprint` / `decodeGenerationHistoryFootprint` in `src/partition/partition-footprint-span.js`):
  - Unscoped (`scoped = 0`): `'{"v":2,"keys":[],"spans":[]}'`
  - Scoped (`scoped = 1`): `'{"v":2,"keys":[...sorted unique exact keys...],"spans":[...sorted unique canonical prefix spans...]}'` with `keys.length + spans.length > 0`.
- **Fail-closed decoder (zero legacy array fallback)**:
  - `decodeGenerationHistoryFootprint(text)` accepts ONLY a plain JSON object with exact keys `['v', 'keys', 'spans']`, `v === 2`, valid sorted unique non-`prefix:` `keys`, valid sorted unique canonical `spans`, and exact canonical shape.
  - Any legacy raw array (`'["k1"]'`), unknown version, malformed JSON, or empty scoped row returns `null` -> treated as unscoped partition-wide touch (forces conflict refusal / full replay).
  - `buildReconstructedGenerationRow` (`partition-participant-transaction-store.js`) writes directly in v2 format.
  - All 3 durable history readers (`isRowTouchedInGeneration` in `read-dependencies.js`, `applyHydratedGenerationRow` in `row-key-generation-history.js`, `generationRowTouchesKey` in `locking-read-write-check.js`) consume `decodeGenerationHistoryFootprint` exclusively (zero raw `JSON.parse(row.row_keys_text)` outside the single codec owner).
  - Existing unit test `test/partition/partition-row-key-conflict-reevaluation.test.js:927` will be updated in Phase 2 to decode via `decodeGenerationHistoryFootprint`.

---

## 4. Consumer Integration and Locking-Read Handshake

### 4.1 Producer and Consumer Symbols (Contract-First Checklist Item 1)

1. **`src/partition/partition-footprint-span.js` (NEW pure owner)**:
   - Exports: `PREFIX_SPAN_TOKEN_PREFIX`, `GENERATION_HISTORY_FORMAT_VERSION`, `encodeCanonicalPrefixSpan`, `decodeCanonicalPrefixSpan`, `isCanonicalPrefixSpanToken`, `normalizePrefixSpanSet`, `doExactKeyAndSpanOverlap`, `doPrefixSpansOverlap`, `doFootprintSetsOverlap`, `doesTokenOverlapFootprint`, `footprintTokensOverlap`, `encodeGenerationHistoryFootprint`, `decodeGenerationHistoryFootprint`, `isGenerationRowTouchedByFootprint`, `doesGenerationRowTouchExactKey`.
2. **`src/partition/partition-write-footprint-contract.js`**:
   - Extends `STATEMENT_WRITE_FOOTPRINT_KEYS` to `['scoped', 'rowKeys', 'pkTuples', 'prefixSpans']`.
   - `scripts/checks/check-contract-authoring-fidelity.js` imports `STATEMENT_WRITE_FOOTPRINT_KEYS` dynamically; update `test/bootstrap/contract-first-authoring-fidelity.test.js:296` to assert the 4 canonical keys and add conformance tests for `prefixSpans`.
3. **`src/partition/partition-participant-transaction-constants.js`**:
   - Adds `SPANS: 'spans'` to `PARTICIPANT_READ_DEPENDENCY_SCOPE`.
4. **`src/partition/partition-participant-read-dependencies.js`**:
   - `ParticipantReadDependencyAccumulator`: private `#prefixSpans = new Set()`, `readPrefixSpanCount`, `readPrefixSpans` read-only Set view on session, `recordReadFootprint` accumulates both `footprint.rowKeys` and `footprint.prefixSpans` under the same combined `maxKeys (256)` and `maxBytes (65536)` ceiling (overflow widens irreversibly to `SCOPE.PARTITION` and clears both sets!).
   - `decodeCanonicalReadDependencyRecord` / `encodeCanonicalReadDependencyRecord`: handles `SCOPE.SPANS`.
   - `normalizeTransactionFootprint`, `doesWriteOverlapWrite`, `doesWriteOverlapRead`, `classifyTransactionFootprintConflict`, `isKeyTouchedByTransactionFootprint`, `isEntryDisjointFromCommittedMap`, `isRowTouchedInGeneration`: incorporate `prefixSpans` and `readPrefixSpans` via `partition-footprint-span.js`.
5. **`src/partition/partition-row-key-generation-history.js`**:
   - Expands from 36 lines to own hydrated generation map + prefix span map (`COMMITTED_ROW_KEY_GENERATIONS` + `COMMITTED_PREFIX_SPAN_GENERATIONS`): `applyHydratedGenerationRow`, `hasUnmodifiedFootprintSince`, `pruneEntriesBelowMinGen`, `deleteCommittedEntriesAtOrBelow`, `findLowestGeneration`.
6. **`src/partition/partition-participant-transaction-session.js`**:
   - Adds `COMMITTED_PREFIX_SPAN_GENERATIONS = new WeakMap()` (cleared in `resetParticipantRowKeyHistory`, pruned/evicted in lockstep with `COMMITTED_ROW_KEY_GENERATIONS` under `MAX_RETAINED_COMMITTED_GENERATIONS = 1024` and combined `MAX_RETAINED_COMMITTED_ROW_KEYS = 16384`).
   - `openParticipantSession`: adds `touchedPrefixSpans: new Set()` and `stagedLockClaims: {rowKeys: new Set(), prefixSpans: new Set(), hasUnscopedWrite: false}`.
   - `checkAndRecordSessionRowKey` / `recordScopedSessionFootprint` / `revertSessionRowKeyCheck`: records and reverts both `addedRowKeys` and `addedPrefixSpans`; uses `partition-footprint-span.js` overlap checks against active sessions and `PREPARED_PARTICIPANT_ROW_KEYS`.
   - `extractOperationsRowKeyFootprint`: returns `{scoped, rowKeys: Set, prefixSpans: Set, hasUnscopedWrite}`.
   - `canAdvanceSessionValidation` (A5S integration): checks both `readRowKeys`+`readPrefixSpans` and `touchedRowKeys`+`touchedPrefixSpans`+`stagedLockClaims` against both `COMMITTED_ROW_KEY_GENERATIONS` and `COMMITTED_PREFIX_SPAN_GENERATIONS`.
   - `hydrateDurablePreparedAndCommittedState`, `stagePreparedParticipantRowKeys`, `recordCommittedParticipantRowKeys`, `recordCommittedAutocommitRowKeys`, `canAdvanceCommittedValidationText`, `sessionReadDependenciesCurrent`, `canSessionTolerateCommittedGenerations`: all carry `prefixSpans` symmetrically.
7. **`src/partition/partition-participant-transaction-staging.js`**:
   - `applyQueryReadFootprintToSession`: accepts footprints with `prefixSpans.length > 0`.
   - `hasScopedDisjointReadAndStagedWrites`: verifies incoming read (`rowKeys` + `prefixSpans`) is disjoint from staged writes (`touchedRowKeys` + `touchedPrefixSpans`) so reading own staged writes beneath a prefix span (e.g., insert `(1,2,50,1)` followed by `SELECT ... WHERE w=1 AND d=2 AND o=50`) always replays.
   - `doomSession`: notifies waiters if `session.touchedPrefixSpans.size > 0`.
8. **`src/partition/partition-participant-transaction-apply.js` & `request.js` & `store.js`**:
   - Pass full `{rowKeys, prefixSpans}` write footprint to `classifyPartitionPrepareReservation` and `stagePreparedParticipantRowKeys`.
   - `canAdvanceSessionForSeal` checks `session.touchedPrefixSpans.size === 0` for empty-session rebase.
   - `recordPartitionWriteGenerationFootprint` & `buildReconstructedGenerationRow` serialize via `encodeGenerationHistoryFootprint`.
9. **`src/partition/partition-row-key-waiters.js`**:
   - `isPassKeyBlocked`: checks `footprintTokensOverlap(wokenKey, awaitedKey)` so an exact-key waiter and an overlapping prefix-span waiter never double-wake in the same FIFO pass.
   - `clearProvisionalSessionFootprint`: clears `session.touchedPrefixSpans` and `session.stagedLockClaims.prefixSpans`.

### 4.2 Handshake with `locking-read-authoritative-reservations` (`partition-locking-read-write-check.js` & `sql-locking-read-execution.js`)

- **Quest status audit**: `locking-read-authoritative-reservations` is currently `open` (`unsealed`, 4 attempts, epic `operation-integrity-and-reliable-formation`). Its latest verified implementation (`106f33faeb14ba9c226f420703f50c220e7e7e64` / `639fea5355fcf1f7d238dbbd433064e3d6d00ad3`, approved by `subagent:verifier-v2`) is already integrated on our base; no concurrent writer is editing `partition-locking-read-write-check.js`.
- **Exact minimal preservation touchpoints**:
  1. `evaluateSingleOperationAgainstLocks` (`partition-locking-read-write-check.js:235`): take exact-key `checkScopedFootprintConflict` fast path ONLY when `footprint.scoped && footprint.rowKeys.length > 0 && footprint.prefixSpans.length === 0`; any operation with `prefixSpans.length > 0` falls into `checkUnscopedWriteConflict`, which executes the exact `SELECT pkCols FROM table WHERE ...` scan against durable `_lagrange_locking_read_reservations` (zero missed row locks, zero false row-lock refusals).
  2. `recordSessionStagedWriteClaims` (`:513`) & `sessionConflictsWithPkKey` (`:600`): record `footprint.prefixSpans` into `session.stagedLockClaims.prefixSpans` and check `doesTokenOverlapFootprint(canonicalPkKey, claims)`.
  3. `operationsConflictWithPkKey` (`:545`): in `findConflictingPreparedWrite`, conflict if `!fp.scoped || (fp.rowKeys.length === 0 && fp.prefixSpans.length === 0) || doesTokenOverlapFootprint(canonicalPkKey, fp)`.
  4. `generationRowTouchesKey` (`:455`): delegate to `doesGenerationRowTouchExactKey(row, expectedGen, canonicalPkKey)` (single v2 codec owner; fails closed on invalid/unscoped rows).
  5. `checkUpdateOrDeleteReservations` (`src/query/sql-locking-read-execution.js:575`): guard `if (!footprint.scoped || footprint.pkTuples.length === 0 || footprint.prefixSpans.length > 0)` so a mixed `OR` exact+prefix write always checks queried candidate rows against `FOR UPDATE` reservations.
- All invariants of `locking-read-authoritative-reservations` (replicated durable SQLite reservations, zero process-local `RESERVATIONS` consultation in apply/precheck, sequential savepoint replay, reciprocal exclusion) remain 100% intact.

---

## 5. Contract-First Transition Record Checklist (Remaining Items 2-8)

- **2. Owner-defined shape**:
  - `StatementWriteFootprintRecord`: frozen `{scoped: boolean, rowKeys: readonly string[], pkTuples: readonly (readonly Scalar[])[], prefixSpans: readonly string[]}`.
  - `ReadDependencySnapshot`: frozen `{readScope: 'none'|'keys'|'spans'|'partition', readKeys, readKeysSet, readPrefixSpans, readPrefixSpansSet, keyCount, spanCount, byteCount, hasUnscopedRead, canonicalRecord}`.
  - `GenerationHistoryRowV2`: `{"v":2,"keys":string[],"spans":string[]}`.
- **3. Identity and generation**:
  - Participant identity `(transactionId, participantId, commitMode, transactionEpoch)` and generation `(generationBase, originIndex)` are unchanged. Read version is partition write generation `g` counted monotonically from `originIndex`; routing/membership epoch remains separate.
- **4. Ordering**:
  - Write generation `g` advances atomically inside the committed-entry SQLite apply transaction (`raft-rs-application-transaction-owner.js`). Every intermediate generation `(baseGen, currentGen]` must be contiguous and `scoped = 1` in `_partition_write_generation_history`; any gap, eviction, or `scoped = 0` row fails closed.
- **5. Absent versus unavailable**:
  - Uninitialized/missing schema metadata (`pkCols.length === 0`) or unparsable SQL returns `UNSCOPED_WRITE_FOOTPRINT` (`scoped: false`, fail closed). Missing/corrupt/non-v2 `row_keys_text` or malformed `validationText` returns `null` from its decoder and fails closed (`CONFLICT` / full replay / `BYTES_INVALID`). Zero silent fallback reads or permissive guesses.
- **6. Durable commit**:
  - `PARTICIPANT_PREPARE` becomes durable in `_participant_transactions` (carrying `operations_text`, `validation_text`, `prepared_digest`) inside the single Raft apply SQLite transaction.
  - Committed write footprints become durable in `_partition_write_generation_history` inside the exact same Raft apply SQLite transaction that advances `_partition_write_generation`.
- **7. Retained obligations**:
  - In-flight volatile `ACTIVE`/`PREPARING` sessions hold provisional `touchedRowKeys`, `touchedPrefixSpans`, `stagedLockClaims`, and `readDependencies`; durable `PREPARED` rows remain authoritative across restarts/leader changes via `hydrateDurablePreparedAndCommittedState` and are released only by a bound `PARTICIPANT_DECISION` (`COMMIT`/`ROLLBACK`).
- **8. Canonical wake and cleanup**:
  - `revertSessionRowKeyCheck`, `endParticipantSession`, `doomSession`, `clearPreparedParticipantRowKeys`, `recordCommittedParticipantRowKeys`, `recordCommittedAutocommitRowKeys`, `releaseRowKeySessionClaims`, and `sweepParticipantTransactionHolds` release exact keys AND prefix spans, prune in-memory history under `MAX_RETAINED_COMMITTED_GENERATIONS` (1024) / `MAX_RETAINED_COMMITTED_ROW_KEYS` (16384), and wake FIFO waiters via `notifyRowKeySettlementWaiters`.

---

## 6. Phase 2 Design-Review Modifications (`subagent:7b538d76`, `APPROVE_WITH_MODIFICATIONS`)

All 9 required modifications from the independent adversarial design review (`subagent:7b538d76`) are implemented and covered by dedicated regression tests in `test/partition/partition-prefix-span-regression.test.js`:

1. **Prefix-tuple filtering and mixed `AND` intersection (`partition-write-footprint-where.js` + `partition-write-footprint-contract.js`)**:
   - `filterTuplesByColMap` loops only `0..tuple.length - 1` (never `pkCols.length`), preserving shorter prefix tuples.
   - `evaluateAndNode` computes exact set intersection (`exact & exact`, `exact & span`, `span & exact`, overlapping `span & span` keeping the longer/more-specific span) via `intersectScopedBranches`, failing closed to `UNSCOPED_WHERE_EVAL` if empty.
   - Dropping subsumed exact tuples removes matching entries from both `rowKeys` and `pkTuples`, preserving the 1:1 `rowKeys.length === pkTuples.length` invariant.
2. **Bound-overflow sentinel in `evaluateAndNode` (`partition-write-footprint-where.js`)**:
   - `buildLeadingPrefixCartesian` returns a distinct `{kind: 'overflow'}` sentinel whenever the Cartesian product exceeds `MAX_SCOPED_FOOTPRINT_TUPLES` (64), and `evaluateAndNode` immediately returns `UNSCOPED_WHERE_EVAL` without falling through to a shorter prefix branch.
3. **A5S `alreadyTouchedInSession` cross-set overlap (`partition-participant-transaction-session.js` + `staging.js`)**:
   - `alreadyTouchedInSession` uses `session.hasUnscopedWrite === true || doFootprintSetsOverlap(...)` across both `touchedRowKeys` and `touchedPrefixSpans`, so own-session exact-vs-prefix writes (in either order) always force savepoint replay.
4. **Locking-read `resolveCanonicalPkTuples` and `checkUpdateOrDeleteReservations` guards (`src/query/sql-locking-read-execution.js`)**:
   - Guarded `resolveCanonicalPkTuples` (`&& whereFootprint.prefixSpans.length === 0`) and `checkUpdateOrDeleteReservations` (`|| footprint.prefixSpans.length > 0`) so mixed `OR` exact+prefix `FOR UPDATE` / DML statements never miss or mis-lock rows.
5. **Prevent `SPANS -> KEYS` downgrade and `readKeyCount === 0` phantom short-circuits (`partition-participant-read-accumulator.js`, `read-dependencies.js`, `session.js`)**:
   - `ParticipantReadDependencyAccumulator.#tryAddKey` transitions `NONE -> KEYS` only (never downgrading `SPANS -> KEYS`); `hasKey()` and `#ensureCachedKeys()` accept both `KEYS` and `SPANS`.
   - `readPrefixSpans` propagates through `resolveReadHalf` and `resolveReadHalfByScope`.
   - `session.readKeyCount` stays exact-key-only while `session.readPrefixSpanCount` tracks prefix spans; `session.js` checks `isSessionReadEmpty` (`readScope === NONE` / both counts 0) so span-only reads (`DELIVERY_OLDEST_NEW_ORDER`) are never skipped in generation-history checks.
6. **Single-column TEXT PK `'prefix:'` / `'*'` collision guard (`partition-footprint-span.js`, `contract.js`, `accumulator.js`)**:
   - `isReservedExactRowKey` guards exact-key producers (`buildScopedFootprintFromTuples`, `ParticipantReadDependencyAccumulator.#tryAddKey`, `encodeGenerationHistoryFootprint`) so any exact key equal to `'*'` or starting with `'prefix:'` widens fail-closed without throwing in `validationTextOf`.
   - `doExactKeyAndSpanOverlap` and `footprintTokensOverlap` fail closed (`true`) on `'*'`, empty/non-string inputs, or malformed JSON / non-string array elements.
7. **Complete `prefixSpans` propagation and bounded generation-history hydration (`session.js`, `staging.js`, `apply.js`, `request.js`, `store.js`, `row-key-generation-history.js`)**:
   - Propagated `prefixSpans` across `hasSessionWriteFootprint`, `hasPreparedEntryWriteFootprint`, `releaseEmptyWaiterSessionClaims`, combined `committedRowKeyGens + committedPrefixSpanGens <= MAX_RETAINED_COMMITTED_ROW_KEYS` eviction in both `lowestGen < Infinity` and `else` branches, `isScopedPreparedEntry`, `hasPreparedConflictForSession`, `canAdvanceRowKeySessionGeneration`, `buildDurablePreparedRowFootprint`, `canAdvanceCommittedValidationText`, `recordCommittedAutocommitRowKeys`, `UNSCOPED_QUERY_READ_FOOTPRINT`, `apply.js` COMMIT path, and `store.js` `buildReconstructedGenerationRow`.
   - Added `ensureBoundedCommittedHistoryForSession` in `canSessionTolerateCommittedGenerations` (bounded by `delta <= MAX_RETAINED_COMMITTED_GENERATIONS` = 1024) so active sessions recover durable v2 history after volatile `resetParticipantRowKeyHistory` while preserving eviction-fallback behavior in A5S staging validation (`canAdvanceSessionValidation`).
8. **Zero legacy/dual shims and contract fidelity (`contract.js`, `session.js`, `contract-first-authoring-fidelity.test.js`, `locking-read-execution-lifecycle.test.js`, `partition-row-key-conflict-reevaluation.test.js`)**:
   - Updated `FOOTPRINT_FIELD_COUNT = 4` and `STATEMENT_WRITE_FOOTPRINT_KEYS` (`['scoped', 'rowKeys', 'pkTuples', 'prefixSpans']`) with zero dual-signature shims (`stagePreparedParticipantRowKeys` takes canonical `{rowKeys, prefixSpans}`).
   - Preserved `getRetainedRowKeyHistoryStats` 3-key shape with combined exact+span `committedRowKeyCount`.
   - Updated affected contract/lifecycle/v2-history assertions cleanly in-tree.
9. **Modular extraction, zero clones, and regression tests**:
   - Extracted `src/partition/partition-footprint-span.js` (377 lines), `src/partition/partition-write-footprint-where.js` (488 lines), and `src/partition/partition-participant-read-accumulator.js` (396 lines, with parameterized `createReadOnlyTokenSetView` for zero `jscpd` clones), and expanded `src/partition/partition-row-key-generation-history.js` (287 lines).
   - Added 7 targeted regression witnesses in `test/partition/partition-prefix-span-regression.test.js`.

---

## 7. Final Phase 2 File Sizes, Complexity Tightening, and Verification Results

All touched `src/` files are strictly under the 800-line threshold and all `test/` files are strictly under the 1500-line threshold:

| File | Final Lines | Cyclomatic (>12) | Cognitive (>20) |
| --- | ---: | --- | --- |
| `src/partition/partition-footprint-span.js` (NEW) | 371 | 0 | 0 |
| `src/partition/partition-write-footprint-where.js` (NEW) | 497 | 0 | 0 |
| `src/partition/partition-participant-read-accumulator.js` (NEW) | 396 | 0 | 0 |
| `src/partition/partition-row-key-generation-history.js` | 287 | 0 | 0 |
| `src/partition/partition-write-footprint-contract.js` | 489 | 0 | 0 |
| `src/partition/partition-participant-transaction-constants.js` | 486 | 0 | 0 |
| `src/partition/partition-participant-read-dependencies.js` | 597 | 0 | 0 |
| `src/partition/partition-participant-transaction-session.js` | 796 | 1 (`canSessionTolerateCommittedGenerations` improved 16 -> 14; `waitForConflictingRowKeyHolderToSettle` removed) | 0 |
| `src/partition/partition-participant-transaction-staging.js` | 799 | 0 | 0 |
| `src/partition/partition-participant-transaction-apply.js` | 777 | 0 | 0 |
| `src/partition/partition-participant-transaction-request.js` | 799 | 0 | 0 |
| `src/partition/partition-participant-transaction-store.js` | 784 | 0 | 0 |
| `src/partition/partition-row-key-waiters.js` | 784 | 0 | 0 |
| `src/partition/partition-locking-read-write-check.js` | 667 | 0 | 0 |
| `src/query/sql-locking-read-execution.js` | 794 | 0 | 0 |
| `test/partition/partition-prefix-span-regression.test.js` (NEW) | 634 | 0 | 0 |
| `test/partition/scenario-a-conflict-footprint-and-retry-cost.test.js` | 1139 | 0 | 0 |

### Verification Evidence (Post-Final Edit)
- **Canonical A5C evidence harness**: `node scripts/quest-evidence/scenario-a-conflict-footprint-and-retry-cost.js` -> **5/6 receipts passing** (`conflicts-attributed-to-exact-dependency`, `disjoint-rows-progress-true-conflicts-refused`, `generation-and-range-safety`, `retry-and-reservation-lifetime-controls`, `real-attempt-amplification-reduction` ALL PASS; only `independent-conflict-review` pending independent candidate verifier approval). Amplification metrics: `trueConflicts=2/2`, `disjointFalseConflicts=0`, `committedDeliveries=8/8`, `committedNewOrders=24/24`, `totalAttempts=32`, `retryElapsedMs=0.00`.
- **Core partition, query, and bootstrap suites**: **180/180 PASS** across all 18 test files (`scenario-a-conflict-footprint-and-retry-cost`, `partition-prefix-span-regression`, `scenario-a-incremental-staging-validation`, `partition-write-footprint-contract`, `partition-participant-durable-read-dependencies`, `partition-row-key-conflict-reevaluation`, `partition-participant-transaction-apply`, `partition-participant-transaction-recovery`, `partition-participant-transaction-waiters`, `partition-participant-transaction-hold-sweep`, `partition-participant-transaction-staging`, `partition-transaction-replicated-apply-v3`, `partition-locking-read-write-check`, `locking-read-execution-lifecycle`, `locking-read-authoritative-reservations`, `scenario-a-deep-stack-throughput-and-latency`, `scenario-a-transaction-coordination-fast-path`, `contract-first-authoring-fidelity`) + **103/103 assertions PASS** (`partition-split-routing`).
- **Static and ratchet gates**:
  - `test:complexity`: tightened baseline `1580 -> 1579` (`scripts/check-complexity.js` + `scripts/baselines/complexity-ratchet-baseline.json`), `1579/1579 OK`
  - `test:complexity:cognitive`: `141/141 OK`
  - `test:deps`: 0 violations across 6605 modules
  - `test:duplication`: `[src+scripts] 32/32 OK`, `[test] 588/588 OK` (0 new clones)
  - `test:unused`: Knip 0 issues; `test:unused:src:added`: 0; `test:unused:ratchet`: `1292/1292 OK`
  - `audit:guidelines` (all 9 checks: literals, decision-boundaries, boundary-mode-contracts, hot-path-diagnostics, deferred-outcomes, silent-catch, ambient-intrinsics, style-terminal-vocabulary, navigability): 0 new violations
  - `audit:file-size`, `audit:source-owner-index`, `audit:impact-contracts`, `audit:shards`, `audit:no-legacy-naming`, `audit:doc-ascii`, `audit:quest-log-append-only`, `check-contract-authoring-fidelity.js`, `scenario-a-deep-stack-throughput-and-latency-guard.js`, `eslint`: ALL PASS.
