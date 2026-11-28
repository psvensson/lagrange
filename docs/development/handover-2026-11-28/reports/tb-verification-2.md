# T-B (`transaction-path-telemetry-export`) - Stage 4 Delta Verification Report

**VERDICT: APPROVE**

## 1. Scope and Candidate Identity

- **Worktree**: `/mnt/data/peter/projects/.worktrees/oltp-telemetry-export-20261128`
- **Seal commit (`HEAD`)**: `86d4d392b716b015e9335b0d658e99212ea3d865`
- **Previous verified snapshot**: `18f90d2e64bbce84b852af90a7a9a3be0f9efda5`
- **Current candidate snapshot**: `24605ac5e9c8c3b684fafdc4f34723948bd98761`
- **Stage 4 delta (`git diff 18f90d2e64bbce84b852af90a7a9a3be0f9efda5 24605ac5e9c8c3b684fafdc4f34723948bd98761 | sha256sum`)**:
  `17be9a98dfd43aa370418425b643970b362256c5ca6ef54855fc79102f565ee8` (12 files changed, 481 insertions, 141 deletions)
- **Worktree integrity (`tree-eq.sh` against `24605ac5e9c8c3b684fafdc4f34723948bd98761`)**:
  `TREE-EQUAL 11057 files` before and after verification (no product, test, or quest file in the worktree was modified).

---

## 2. Line-by-Line Audit of Stage 4 Delta (`18f90d2e6..24605ac5e`)

### 2.1 F-1 (Ruling 247): Whole-Answer 8 MiB Bound and Typed Truncation

1. **Identifier UTF-8 byte bound (`TELEMETRY_IDENTIFIER_MAX_BYTES = 256`)** - VERIFIED:
   - `src/diagnostics/telemetry-histogram.js:26,38-50`: `boundTelemetryIdentifier(value)` checks `Buffer.byteLength(value, 'utf8') <= 256` and, when exceeded, iterates by Unicode code point (`for (const character of value)`), accumulating complete UTF-8 characters while `keptBytes + Buffer.byteLength(character, 'utf8') <= 256` and returning `{value: kept, truncatedBytes: totalBytes - keptBytes}`.
   - `src/diagnostics/telemetry-histogram.js:60-70`: `isValidBoundedTelemetryIdentifier(value, container)` enforces non-empty string within 256 UTF-8 bytes and requires `container.truncated === true` with positive safe integer `container.truncatedBytes` whenever either truncation field is present.
   - `src/query/distributed/distributed-transaction-telemetry.js:590-603`: `completedIdentityOf(telemetry)` bounds both `sessionId` and `transactionId` and attaches `{truncated: true, truncatedBytes: sessionId.truncatedBytes + transactionId.truncatedBytes}` to `identity` when `truncatedBytes > 0`.
   - `src/query/query-executor-delivery-telemetry.js:168-196`: `indexParticipantRequests(store)` indexes records by `boundTelemetryIdentifier(record.transactionId).value` (matching `sample.identity.transactionId` so oversized transaction IDs still join), and `participantRequestEntryOf(record, startedAtMonotonicMs)` bounds `record.partitionId` and attaches `{truncated: true, truncatedBytes: partitionId.truncatedBytes}` to the request entry when `partitionId.truncatedBytes > 0`.

2. **Whole-answer 8 MiB budget reservation across envelope, `withoutSample`, and `samples`** - VERIFIED:
   - `src/admin/admin-transaction-telemetry-answer.js:62-76,89-96`:
     - Reserves `LONGEST_NUMBER = -Number.MAX_VALUE` (25 bytes in JSON) for header numbers (`capturedAtEpochMs`, `capturedAtMonotonicMs`, `answerBuildMs`) and `samples.nextSinceSequence`.
     - Computes `MAX_EMPTY_REQUESTS_SHELL_BYTES` across `{state: 'truncated', droppedCount: LONGEST_NUMBER, entries: []}`, `{state: 'unavailable', reason: 'EVICTED'}`, and `{state: 'measured', entries: []}`, and defines `minEntryBytesOf(entryBaseJson)` as `byteLengthOf(entryBaseJson) + PARTICIPANT_REQUESTS_MEMBER_BYTES + MAX_EMPTY_REQUESTS_SHELL_BYTES`.
   - `src/admin/admin-transaction-telemetry-answer.js:275-310` (`measuredAnswerOf`):
     - Serializes `emptyEnvelopeBytes` with `longestHeader`, `longestHead`, `emptyWithoutSampleJson`, and `deliveryJson`.
     - Reserves `firstSampleMinBytes = firstSampleBaseJson === null ? 0 : minEntryBytesOf(firstSampleBaseJson)` so the first sample's non-request skeleton + shell always fit after `withoutSample`.
     - Bounds `withoutSample` to `TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES - emptyEnvelopeBytes - firstSampleMinBytes` via `boundWithoutSample`: each `withoutSample` entry reserves `laterMinBytes` for all subsequent `withoutSample` entries before filling its own `participantRequests` via `attachBoundedParticipantRequests`.
     - Re-measures `fixedBytes` with the actual `withoutSampleJson` and passes `TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES - fixedBytes` to `chooseSamples`.
   - `src/admin/admin-transaction-telemetry-answer.js:186-218,250-273` (`attachBoundedParticipantRequests` and `chooseSamples`):
     - For `offset === 0` (the first sample of a page), `attachBoundedParticipantRequests` keeps as many requests as fit inside `remainingBytes`, switching the shell overhead between `MEASURED_REQUESTS_SHELL_BYTES` (on the final request) and `truncatedRequestsShellBytesOf(allEntries.length - index - 1)` (on any earlier request). If requests are omitted, `sample.participantRequests` is `{state: 'truncated', droppedCount, entries: kept}` and `chooseSamples` stops after sample 0.
     - For `offset > 0` (later samples on the page), if `minEntryBytesOf(baseJson) > remainingBytes` or if `attachBoundedParticipantRequests` would truncate any request (`state === 'truncated'`), `chooseSamples` breaks without adding the sample so it is served intact on the next page.
   - `src/diagnostics/transaction-telemetry-collection.js:179-183,417-435,449-452,492-517`:
     - Adds `PARTICIPANT_REQUESTS_STATE.TRUNCATED = 'truncated'`.
     - `validParticipantRequests` validates `state === 'measured'` (`droppedCount === undefined`) and `state === 'truncated'` (`isPositiveInteger(requests.droppedCount)`).
     - `validParticipantRequest` and `validEntryIdentity` validate bounded identifiers and optional `{truncated: true, truncatedBytes}` markers on both `samples` and `withoutSample` entries.

### 2.2 F-2 (Ruling 247): Documentation of `delivery` Section and the Four 8 MiB Bound Descriptions

- **`docs/admin-api-reference.md:129-133`** - VERIFIED:
  Describes `delivery` as histograms of coordinator-to-participant requests by operation and the occupancy summary (`capacity: 16384`, `retainedCount`, `droppedCount`) of the executor's request ring that coordinator entries' `participantRequests` are joined from, explicitly noting that the `delivery` section does not carry the ring's records themselves.
- **Four descriptions of the 8 MiB bound** - VERIFIED:
  1. `DEBUGGING.md:53-55`: states that the whole serialized answer never exceeds 8 MiB (oversized identifiers and joined requests are truncated with typed markers, and further samples page).
  2. `architecture/runtime-lifecycle.md:70-79`: states that the `delivery` section reports the 16384-record ring's `capacity`, `retainedCount`, and `droppedCount`, and that the whole serialized answer never exceeds 8 MiB (`TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES`) with 256-byte identifier truncation (`truncated: true`, `truncatedBytes`), `state: "truncated"` + `droppedCount` on `participantRequests` of without-sample entries and a page's first sample, and paging of further samples.
  3. `docs/admin-api-reference.md:141-150`: states the whole-answer 8 MiB bound, 256-byte UTF-8 identifier truncation (`TRANSACTION_TELEMETRY_IDENTIFIER_MAX_BYTES`), `state: "truncated"` + `droppedCount` on joined `participantRequests` of without-sample entries and a page's first sample, and paging of further samples.
  4. `solve/quests/transaction-path-telemetry-export/evidence/transition-record.md:172-190,200-260` (and module headers `src/admin/admin-transaction-telemetry-answer.js:8-17`, `src/diagnostics/transaction-telemetry-collection.js:37-40`): updated to match the exact contract and adversarial witnesses.

### 2.3 Ruling 240: `TRANSACTION_METADATA_PURPOSE_HANDOFF.NO_PURPOSE_HANDED`

- **`src/diagnostics/transaction-telemetry-collection.js:176-178,777`** - VERIFIED:
  Defines and exports `TRANSACTION_METADATA_PURPOSE_HANDOFF = Object.freeze({NO_PURPOSE_HANDED: 'NO_PURPOSE_HANDED'})`.
- **`src/query/distributed/distributed-transaction-telemetry.js:64-65,143-160,284-319,394-476`** - VERIFIED:
  - `createHandle(tx, startedAtMs, statusWritePurpose = NO_PURPOSE_HANDED)` initializes `statusWritePurpose` to `NO_PURPOSE_HANDED` by default and `participantWritePurpose` to `NO_PURPOSE_HANDED`.
  - `createTransactionTelemetry` passes `PURPOSE.REGISTRATION` for `statusWritePurpose` (since registration creates the handle for the registration insert) and leaves `participantWritePurpose` at `NO_PURPOSE_HANDED`.
  - `noteTransactionRestored` leaves both `statusWritePurpose` and `participantWritePurpose` at `NO_PURPOSE_HANDED`.
  - `handTransactionStatusWritePurpose` and `handParticipantWritePurpose` sanitize via `handedPurposeOf(purpose)` (`PURPOSE_SET.has(purpose) ? purpose : NO_PURPOSE_HANDED`).
  - `noteMetadataMutation`, `noteTransactionRowMutation`, `noteParticipantRowMutation`, `noteElidedParticipantRowMutation`, and `noteMetadataPersistElapsed` guard with `PURPOSE_SET.has(...)`, so an unhanded purpose slot (`NO_PURPOSE_HANDED`) never credits any real purpose or creates a spurious key.
- **Production neutrality** - VERIFIED:
  Zero lines outside telemetry recording and answer building were changed in the delta (`src/query/distributed/distributed-transaction-coordinator.js`, `decision-protocol.js`, `participant-set.js`, `protocol.js`, `records.js`, `recovery.js`, `statement.js`, `query-executor-partition-delivery.js`, and `sql-query-engine-transaction-persistence-methods.js` are untouched in `18f90d2e6..24605ac5e`).

---

## 3. Adversarial Probes and Witness Execution

All commands were executed via `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/tools/light.sh`. Scratch script saved at `/mnt/data/peter/projects/lagrange-oltp-perf-20261128/lab/verifier-scratch/verify-tb/adversarial-probe.mjs`.

| Check / Probe | Result | Details |
| --- | --- | --- |
| Multi-byte UTF-8 boundary probe (`adversarial-probe.mjs` §1) | **PASS** (108/108 alignments + end-to-end) | Tested 2-byte (`U+00E9`), 3-byte (`U+20AC`), and 4-byte surrogate pair (`U+1D11E`) characters straddling byte 256 at prefix offsets 250..258 in `sessionId`, `transactionId`, and `partitionId`. Zero `U+FFFD` replacement characters, `Buffer.byteLength(bounded.value, 'utf8') <= 256`, exact `truncatedBytes`, and valid `validateTransactionTelemetryAnswer`. |
| 6x JSON-escaping expansion probe (`adversarial-probe.mjs` §2) | **PASS** (2 pages: `8,387,475` B and `8,388,224` B `<= 8,388,608` B) | 128 `withoutSample` entries + 2 `samples` (64 operations) + 16,384 requests, all with identifiers filled with `\u0000`-`\u001f`, `"`, `\` (which expand 6x under `JSON.stringify` after the 256-byte raw UTF-8 truncation). Because `admin-transaction-telemetry-answer.js` measures `byteLengthOf(JSON.stringify(...))` on the JSON-serialized text of every entry and request, JSON escaping is accounted for identically in budget reservation and assembly (`body === JSON.stringify(answer)`). |
| Extreme duplicate `transactionId` across 128 `withoutSample` + 2 `samples` with 16,384 requests & 6x escaping (`adversarial-probe.mjs` §3) | **PASS** (2 pages: `8,387,626` B and `8,387,734` B `<= 8,388,608` B) | All 130 entries share one `transactionId` with 16,384 requests (> 2M joined request records if unbounded). Each page keeps 4,696 requests across `withoutSample` and 0 on the first sample, marks every entry `state: 'truncated'` with `entries.length + droppedCount === 16384`, and passes `validateTransactionTelemetryAnswer`. |
| Earlier verifier's F-1 reproducer (`verify-deltas/d1/bound-probe.mjs`) | **PASS** (`overBound: false`, `same: true` on A, B, C) | `A_prodIdsMaximalSample`: `3,286,872` B; `B_duplicateTxIdTwoRestores`: `8,388,466` B (142 B under 8 MiB); `C_longSessionIds`: `132,974` B. |
| Randomized paging property check (`verify-deltas/d1/paging-prop.mjs`, 200 rounds) | **PASS** (`failures: 0`, 48 wraps seen) | Every answer `<= 8 MiB`, `body === JSON.stringify(answer)`, no lost or duplicated samples. |
| Ruling 240 `NO_PURPOSE_HANDED` probe (`adversarial-probe.mjs` §4) | **PASS** | Unhanded and bogus-handed row writes and persistence spans on both sampled and restored handles never credit a purpose or create an unowned key. |
| `test/admin/transaction-diagnostics-payload-bounds.test.js` | **PASS** (6 suites / 52 assertions) | Includes duplicate-`transactionId` restore truncation test and 70,000-char session ID truncation test. |
| `test/diagnostics/transaction-telemetry-without-sample-ring.test.js` | **PASS** (3/3 subtests) | Includes `NO_PURPOSE_HANDED` witness. |
| `test/diagnostics/transaction-telemetry-export.test.js` | **PASS** (9/9 subtests) | W1-W4, W7-W9, N1-N2 all green. |
| `test/bootstrap/transaction-telemetry-production-defaults.test.js` | **PASS** (6/6 subtests) | All 5 production scenarios + static reader boundary check pass. |
| `scripts/checks/transaction-path-telemetry-export-guard.js --json` | **PASS** (`unmet: 0`, 9/9) | Quest guard green. |
| `npx eslint` on all 8 changed JS files in the delta | **PASS** (0 errors, 0 warnings) | Clean. |

---

## 4. Verification Note for `solve/quests/transaction-path-telemetry-export/log.ndjson`

To keep `/mnt/data/peter/projects/.worktrees/oltp-telemetry-export-20261128` byte-identical to snapshot `24605ac5e9c8c3b684fafdc4f34723948bd98761` (`TREE-EQUAL 11057 files`), `log.ndjson` in the worktree was not modified directly. When recording the verification entry with `solve note --verification`, use:

- **Verdict**: `approve`
- **Verifier**: `subagent:cbc9d674-f301-4035-95c6-ecbdb4aaa02e`
- **Text**:
  `Independent adversarial verification of Stage 4 delta 18f90d2e64bbce84b852af90a7a9a3be0f9efda5..24605ac5e9c8c3b684fafdc4f34723948bd98761 (diff sha256 17be9a98dfd43aa370418425b643970b362256c5ca6ef54855fc79102f565ee8, snapshot 24605ac5e9c8c3b684fafdc4f34723948bd98761 on seal 86d4d392b716b015e9335b0d658e99212ea3d865): APPROVE. F-1 (ruling 247) closed: whole-answer 8 MiB bound (TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES = 8388608) holds across envelope, withoutSample.entries, samples.entries, and 256-byte UTF-8 codepoint-bounded identifiers (boundTelemetryIdentifier with truncated: true and truncatedBytes; attachBoundedParticipantRequests and boundWithoutSample with state: 'truncated' and droppedCount). Verified against 108 multi-byte UTF-8 boundary alignments (2-, 3-, and 4-byte code points straddling byte 256 with zero U+FFFD replacement characters), 6x JSON-escaping control-character expansion across 128 withoutSample entries + samples + 16384 requests (8387475 and 8388224 bytes <= 8388608), 130 duplicate-transactionId entries each joining 16384 requests (8387626 and 8387734 bytes <= 8388608), and the prior F-1 reproducer (3286872, 8388466, and 132974 bytes <= 8388608 with body === JSON.stringify(answer)). F-2 (ruling 247) closed in docs/admin-api-reference.md:129-133 and all four 8 MiB bound descriptions (DEBUGGING.md, architecture/runtime-lifecycle.md, docs/admin-api-reference.md, transition-record.md). Ruling 240 closed: unhanded row-write purpose slots start at TRANSACTION_METADATA_PURPOSE_HANDOFF.NO_PURPOSE_HANDED and never credit a real purpose until handed. Witness tests (payload-bounds 52/52, without-sample-ring 3/3, export 9/9, production-defaults 6/6), quest guard (0 unmet, 9/9), and eslint (0 findings) all pass. Full report: reports/tb-verification-2.md; scratch: lab/verifier-scratch/verify-tb/adversarial-probe.mjs.`
