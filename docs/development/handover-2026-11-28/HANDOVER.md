# Handover: OLTP latency programme and main repair (2026-11-28, wind-down about 16:00 UTC)

The owner asked for the session to be wound down. Every agent was told to stop at a clean
point; none is running. Nothing is half-applied. Everything that exists as a commit or a
snapshot is pushed (section 8). This note says what is done, what is open, and what to do
first. The full decision record is `reports/lead-rulings.md` in this directory (rulings 1
to 251, append-only; 201 onward concern the latency target, 239 onward this last stretch).

Two lines of work ran in parallel:

- **A. Repair of main.** `origin/main` at `ab347e9625a64ed24b7700b8f958bd54d8e3db06` (the
  merge of PR #239) is red on static checks and in 242 test files. The repair is collected on
  the integration branch `fixes/main-green-20261128`, draft PR #240.
- **B. Scenario A latency.** The owner's target: within two to three times TiDB on GCP. Ten
  times slower is not acceptable. Find an order-of-magnitude speedup or show why it is
  impossible.

## 1. Rules the owner set that a successor must keep

- Every bug is systemic until proven local. No legacy or fallback logic; one version of any
  logic. Never weaken a test. `--no-verify` is forbidden.
- A sealed constraint is reversed only by the owner, and only after its replacement is
  proven (proof package: why sealed, the replacement, crash and interleaving table,
  executable witnesses on real code, model checking, measured gain). "Start implementing" is
  not a reversal.
- At most EIGHT agents at once (raised from six on this day). Less capable models for
  implementation where the brief is exact. Report results, not waits.
- One heavy job at a time on the workstation (`tools/heavy.sh`; quick single files through
  `tools/light.sh`). Watch temperatures. Heavy suites on the lab, never more than one heavy
  test per lab machine, at most two lab hosts for bulk copies (`rsync --bwlimit=2500`), clean
  up after every run keeping the newest two.
- Substrate ladder: one host with three nodes is a first look, never evidence; three
  separate lab hosts, repeated, is working evidence; GCP is final verification only (Class A
  `e2-standard-4`, teardown verified, spend reported, never touch VM `lagrange-ci-runner` or
  registry repo `boardroom`).
- Never touch the primary checkout `/mnt/data/peter/projects/lagrange` (a stopped session's
  parked work). All work is in worktrees under `/mnt/data/peter/projects/.worktrees/`.
- Push work in progress regularly (`tools/wip-push.sh`). No GitHub settings changes without
  the owner. Required status checks on main are on hold.

## 2. Decisions waiting for the owner

1. **Reverse the first sealed constraint (PREPARE evidence only in the decision record)?**
   Not ready to ask yet: the prototype is two-thirds done (section 5.2). When its remaining
   proof is in, this is the first reversal to bring. It closes a real defect of main.
2. **The propagation change supersedes one sentence of the sealed TX1 design** and
   re-expresses one TX1 test fixture (section 5.1). It was planned as a change that touches
   no seal; it turned out to touch this one. It cannot land before the owner has seen both
   supersessions (written out in the draft quest in its worktree).
3. **Two defects of main the owner should know exist** (section 6): F2, a transaction can
   commit without some of its writes (repair direction chosen, not designed in full, the
   transport precondition not reproduced); F3, a row can stay locked permanently (witnessed
   on real code; repair described, not started).
4. Still open from earlier, not blocking: keep `generateCreateTableSQL` /
   `generateCreateIndexSQL` in the public package API (kept by explicit named export for now).

## 3. Line A: repair of main

### 3.1 Integrated (21 commits on main, all through the real commit hook, pushed)

Branch `fixes/main-green-20261128`, head `5222b3318f8f2124c416f9f0c4a7d2b15b7d0847`, worktree
`main-green-integration-20261128`. `npm run -s test:deps` on the head: no violations (6503
modules). Run it after every further integration; nothing else catches a batch that
reintroduces a forbidden import.

| Commit | Unit | What |
| --- | --- | --- |
| `779367e5d` | R-1 | participant-release completion restored to its audited contract |
| `3f295a034` | S1 lint | eslint errors of main in 120 files |
| `895e79538` | cap | npm package entry ceiling 2100 to 2150 |
| `e3f068ae6` | T-A | two write-phase fields no producer sets, removed |
| `e2b35f4c5` | B01 step 1 | shared partition constants, one owner each |
| `707462da8` | S9 | nightly formation trend record off main |
| `4f73b898d` | B12 | script literals |
| `cf08fedea` | B13 | twelve integration-test functions under the complexity limit |
| `eae643db3` | B06 | transport: per-socket evidence module removed |
| `8658283ea` | B10 | control-plane, cdc, admin findings |
| `48f5596ec` | B09 | typed CPU-capacity refusals |
| `a2961693d` | TR-13 | seed-retained-effects fixture in production order |
| `54a69f4c6` | TR-14 | six stale fixtures restated |
| `a10d316a4` | B03 | membership recovery |
| `7922e878f` | B11 | benchmark harness intrinsics |
| `17dba7fae` | TR-02 | real SystemTableCache where tests hand-rolled a double |
| `f78fc01ce` | S3 | 122 dependency-rule violations removed |
| `39a0b6ff3` | B08 | query layer |
| `0c07f863a` | TR-08 | replica service id in runtime-service fixtures |
| `31462dfd0` | TR-07 | write doubles answer with the product's committed-write answer |
| `5222b3318` | TR-13 witness | refusal of a durable record without its PARTITIONS table |

Four of these went in on the work-in-progress path (`LAGRANGE_SKIP_PRECOMMIT=1`), allowed
only because every failing hook check failed identically on main: the lint commit, T-A,
B01 step 1 and S3 (rulings 239 and earlier). They become clean when the batches that own
the remaining findings land.

The integration recipe is `lab/integration/integrate-<unit>.sh` (derived by `sed` from
`integrate-tr13.sh`: base sha, snapshot sha, unit name) with the commit message in the
session scratchpad; the last chain is `lab/integration/integrate-chain-3b.sh`. A conflict
with S3's import codemod is likely for any candidate cut before `f78fc01ce`: the constant
`PARTITION_WRITE_LEADERSHIP_REFUSAL` is imported from
`src/partition/partition-service-constants.js`, the system-table SQL generators from
`system-table-schema-sql.js`.

### 3.2 Candidates not yet integrated (each uncommitted in its worktree; snapshot pushed)

Order matters: **B14, then B02, then B04**; B01 after its delta confirmation.

| Unit | Worktree | Snapshot | State | Next step |
| --- | --- | --- | --- | --- |
| B14 bootstrap/raft | `main-green-b14-20261128` | `e9b9f092d7e9` | stage 3 verified: approve with TWO BLOCKING conditions | **Stage 4 under ruling 244** (first task, section 4) |
| B02 mirror retention | `main-green-b02-20261128` | `7408b0343caf` | approved with conditions; witnesses added | re-anchor on the head after B14 (ruling on the SQL-owner resolution is in the rulings: grep "B02"), then integrate |
| B04 partition write path | `main-green-b04-20261128` | `1f702158584b` | approved with conditions | after B14 and B02 |
| B01 workflow store | `main-green-b01b-20261128` | `01f6a6afe71c` | steps 1-2 approved; stage 3 and added tests NOT confirmed | delta confirmation: brief = "Delta 2" in ruling 247's verifier report (restated in `lab/verifier-scratch/verify-deltas/`); then integrate (metadata regenerated; a hunk in B03's `group-retirement-resume.js`) |
| B05 replica handler | `main-green-b05-20261128` | `78ab2dbee0f5` | verification `incomplete`, nothing blocking found | run the 29 prepared mutants, the hook checks and the ratchets (`lab/verifier-scratch/verify-b05/`, ruling 246); then integrate |
| TR-01 placement fixtures | `main-green-tr01-20261128` | `365ffb270ab3` | corrective attempt NOT confirmed | delta confirmation ("Delta 3", ruling 247) |
| S2 decision boundaries | `main-green-s2b-20261128` | `0f87b1bf2f73` | held: one drain test 3-7 % slower in 6 of 6 pairs, extra is CPU; cause not found | CPU profile, base and candidate interleaved (`lab/s2-decision-boundaries/STATE.md`, ruling 248) |
| T-B telemetry export | `oltp-telemetry-export-20261128` | `18f90d2e64bb` | see section 5.4 | |
| T-D ACTIVE-row removal | `oltp-tx-progress-writes-20261128` | `5ad3744e48f1` | see section 5.4 | |
| T-C research harness | `oltp-research-substrate-20261128` | `673451bbc6d6` | built; not verified this session; evidence files of one lab run added since its earlier snapshot | |

Not started: B07; test-repair packages TR-05, 06, 09, 10, 11, 12, 15, 17-20, 36, 39, 42, 48
(`reports/main-red-test-repair-plan.md`); S2's size splits; the navigability detector
correction (ruling 151); the constant-key quest and its checker
(`reports/constant-key-census.md`: 273 reads of keys that do not exist, 7 product defects);
the gateway-reader quest.

### 3.3 Landing duties when the branch is complete

- The umbrella quest `main-green-after-pr239` with the receipt list (ruling 163; S3
  invalidates 7 receipt digests) and `solve land`; PR #240 out of draft with CI green.
- S9: seed `data/formation-health` on its branch before the merge; repository rulesets are
  the owner's.
- Baselines are tightened once, by the lead, on the merged tree (the duplication checker
  already prints that it could be tightened).

## 4. First tasks for the successor, in order

1. **B14 stage 4** (small; a fresh Opus agent with ruling 244 as the brief; worktree
   `main-green-b14-20261128`, candidate uncommitted, equal to snapshot `e9b9f092d`):
   (a) in `receiverFailed` (`src/raft/snapshot-transfer.js:437-444`) send the abort frame
   FIRST, before anything inspects the thrown value; (b) `describeThrownValue`
   (`src/raft/thrown-value-description.js`) must never throw: the stack read is contained
   there and a failed read is a typed state in the description (`stackState`:
   `read` / `absent` / `formatter_threw`); (c) message and stack bounded with a truncation
   marker; (d) the four other `String(error?.message || error)` sites in
   `raft-rs-runtime-faults.js` (:88, :218, :227, :238) use the one describer; (e) the
   witnesses listed in ruling 244. Then the delta goes back to a verifier (the previous
   verifier's probes: `lab/verifier-scratch/verify-b14-delta/`). Then integrate B14, B02, B04.
2. **Independent verification of the propagation change** (section 5.1), after its own
   remaining checks.
3. **Finish the first-reversal prototype** (section 5.2): its three next steps are in
   `lab/po2/STATE.md`.
4. The two delta confirmations and B05's remaining proof (section 3.2).

## 5. Line B: latency

Read `docs/development/scenario-a-latency-target-brief.md` on branch
`handover/oltp-latency-20261128` first (target, reference numbers, the two organising facts,
the design table, what fits the product). Then, here: `reports/r1-commit-path.md` (every
round named), `reports/r2-round-anatomy.md` (where a round's milliseconds go),
`reports/r3-target-commit-path.md` (minimal-round designs and the two-track roadmap),
`reports/stage2-design.md` and `stage2-design-review.md` (the track that reverses nothing),
`reports/stage3-proof-package.md` (the proof package for three reversals).

Where things stand, in one paragraph: latency is sequential consensus rounds times the cost
of a round. Rounds per write transaction: 9 + 2P on main (new_order 19, payment 17), 9 + P
with the ACTIVE-row removal (14 / 13), 13 / 12 with the first-reversal prototype, 4 for any
P at the end of the proof track. The cost of a round is about 80 ms on one lab host although
the consensus layer alone takes 6.2 ms: the coordinator leader's event loop is saturated,
and two thirds of a transaction's consensus traffic is the propagation of coordinator rows
to every node's cache (36.8 Raft entries for a one-row write, 23.4 of them propagation).
The feasibility verdict: the target is reachable if a round comes down to about 10 ms and a
statement that needs no round to about 6 ms; at 5 ms and 3 ms the four-round design gives
about 1.7 times TiDB on the mix. **No Lagrange number measured this session is evidence**:
all are one-host first looks. Reference (GCP, 24 Nov, smoke runs, p50 ms new_order /
payment): TiDB 96 / 19; Lagrange older build 4133 / 2890; one lab host: main 1479 / 1033,
with the ACTIVE-row removal 1229 / 850.

The base of all latency work is branch `perf/latency-stack-20261128`, head
`8eed35a5d58988be88db0706e8bd4ebe01d93a20` = main + telemetry export + ACTIVE-row removal,
reconciled (`lab/perf-stack/README.md` has the rebuild commands, including the telemetry
fixture re-measure, and the image recipe). It never lands as such.

### 5.1 Propagation change ("lever 1"): implemented, unverified

Worktree `perf-lever1-20261128` (branch `perf/lever1-coordinator-row-propagation-20261128`,
HEAD `fab0dce8a`, candidate uncommitted), snapshot
`d9123a81ea793f0935e1f3ef078f61ac4fe15d97`. State: `lab/lever1/STATE.md`. Design:
`reports/lever1-coordinator-row-propagation-design.md`, rulings 235, 237, 250.

- What it does: the two coordinator tables are no longer propagated to every node's cache.
  Every engine with an active sweep discovers abandoned transactions from its own local
  replica of `sql_transactions` (leader or follower). Discovery is a hint; the owner is
  re-read before any stage.
- Proven in process: eight witnesses red on the base for their stated reason and green on
  the tree. Discovery pass: 13.5 ms at 1,000 past transactions and 60.8 ms at 10,000 on the
  base, 0.15-0.21 ms flat on the tree. CDC obligations per one-row transaction 9 to 0.
- NOT proven: the removal of about 24 Raft entries per transaction is inferred from R2's
  figure per obligation, not measured. No lab run, no real cluster, no independent
  verification, unused-exports and full guideline checks not run.
- Note: it is cut from `fab0dce8a` (main + telemetry), one step below the stack head.
- Needs the owner: decision 2 in section 2.
- Finding for the TX1 owner: the TX1 restart milestone is red on `fab0dce8a` before this
  change (not checked on main).

### 5.2 First reversal ("PO-2"): prototype two-thirds done

Worktree `perf-po2-20261128` (branch `perf/po2-evidence-in-decision-20261128`, HEAD = stack
head, candidate uncommitted), snapshot `4197c7a99000adbd8a43e7dc71c229af36a9d7a8`. State:
`lab/po2/STATE.md`. Design: `reports/po2-design.md`. Ruling 249.

- What it does: the coordinator no longer writes a PREPARED evidence row per participant
  before the decision; the decision record carries the evidence; recovery never commits an
  undecided transaction (that branch is deleted, not kept beside the new rule).
- Proven in process: defect F1 (section 6) is red on the stack base with the real
  participant and green on the prototype; five further witnesses red to green, three kept
  behaviours green on both. Rounds: new_order 14 to 13 (proposals 31 to 26), payment 13 to
  12 (26 to 22).
- NOT done: about a dozen affected test files not run (list in STATE.md); the telemetry
  fixture pins the removed rows and must be re-measured before its probe can pass; the
  model cross-check; the lab comparison.
- Its edits to two guards of sealed or closed quests are PROPOSALS for the proof package,
  not accepted supersessions.
- Merge with 5.1: the two changes touch different functions (lists in both STATE files);
  the one textual overlap is one line in the `loadParticipant` closure of
  `recoverFromSystemTables`.

### 5.3 The other reversals

- **Proof package for three reversals** (`reports/stage3-proof-package.md`; model and
  witnesses under `lab/stage3-proof/`): safe one at a time in the order PO-2, PO-1
  (participant list written once at COMMIT; only for transactions without a locking read
  until PO-3 exists), PO-4 (coordinator record created at COMMIT; a durable-format change).
  The model is evidence about the protocol, not about the code.
- **PO-3 (locking read as a claim in the partition leader's memory):** see the end of this
  section for its state at wind-down.
- **The track that reverses nothing** (`reports/stage2-design.md`, review conditions A1-A5,
  B1-B2 in `stage2-design-review.md`): not started. The review found that two of its stages
  move work without removing it; they are last in the priority order (ruling 236).
- **Cheaper rounds beyond lever 1** (spread coordinator tables over nodes; group commit or a
  writer thread; the inbound drain on `setImmediate` instead of two 1 ms timers): each
  touches a seal and belongs to the proof track. Not started.

PO-3 at wind-down: package written, partly done: `reports/po3-proof-package.md`
(every section present; unfinished cells marked NOT DONE with their commands, about 25
minutes of model runs in all); model, witness and outputs under `lab/po3-proof/`.
Verdict as far as the evidence goes: the switch is safe so far, at the bounds checked, under
five conditions, and not conclusive yet. It gives up exactly one property, "the lock survives
failover". What the owner would give up in plain terms: after a leader change a contender can
lock and commit at once, and the earlier holder is refused at its next statement or at
COMMIT with nothing applied. Today that holder already cannot commit (its session is
discarded at step-down); the surviving reservation only keeps everyone else out until it
rolls back. Conditions: C-L1 refuse a claim while a PREPARED row lists the row among its
read keys; C-L2 refuse a claim while a not-yet-applied log entry touches the row (no such
barrier exists in the code today); C-L3 a claim lives exactly as long as its session; C-L4
defect F2 must be repaired first and its repair must count reads (argued, not run); C-L5 a
lost session reaches the client as retryable 40001 (today inferred XX000, not traced to the
wire). Not done: coordinator crash plus recovery; a leader change plus a duplicated BEGIN;
away-and-back with an unobserved step-down; pure lock; autocommit contender; lock one row and
write another. Gain: new_order loses 11 sequential rounds and delivery 12 per delivered
district; no measured latency contains a locking read today, because the benchmark adapter
strips `FOR UPDATE`. With PO-3's four provisions the stuck cell of PO-1 closes (section 6 of
the package).

### 5.4 The two quests the stack is made of

- **T-B, telemetry export** (quest `transaction-path-telemetry-export`): approved with
  conditions at `bbac92457`; the later delta to `18f90d2e6` is verified in part (ruling
  247): "production unchanged" holds and paging is correct, but the 8 MiB answer bound is
  true only of the samples part (two constructed answers exceed 9 MB). Ruled: bound the
  whole answer with a truncation the answer states; correct four sentences that say "never
  exceeds"; one documentation error (`docs/admin-api-reference.md:130`). Also ruled
  (240): the unreachable default purpose becomes a typed "no purpose handed" state. Mutants
  for the delta not run. The lead still owes the quest log entries (R09 supersession
  finding, stage-4 attempt, the sub-phase amendment 8 to 6, the dynamic-import ruling).
  T-B lands BEFORE T-D (then no sealed text changes).
- **T-D, ACTIVE-row removal** (quest `transaction-redundant-progress-writes`): approved
  with conditions; both guard holes now closed (snapshot `5ad3744e4`). Owed: landing
  conditions L1-L3 (ruling 231), the lead's log entries (assignment, attempt, supersession
  findings, the S14 decision finding, verification), the epic's `authorizes` gains the
  telemetry baseline fixture. The sealed quest statement in `quest.json` was restored by
  the lead after an implementer edited it; do not touch it.

### 5.5 Measurements still owed

Nothing above has been measured on a real cluster. Order: one host as a first look for
lever 1 (commit-index deltas, leader loop delay, interleaved A/B: `tools/ab-first-look.sh`,
`tools/ab-summary.mjs`); three lab hosts for working evidence (`tools/ab-three-host.sh`,
`tools/distribute-image-pair.sh`: prepared, never run); GCP with TiDB in the same session
for the final ratio.

## 6. Defects of main found on the way (none repaired on main yet)

| Id | Defect | Evidence | Where the repair is |
| --- | --- | --- | --- |
| F1 | A client is told "nothing committed" and recovery then commits the transaction | red test with the real participant (`perf-po2-20261128`, `test/query/transaction-told-not-committed-recovery.test.js`); 17-step model trace | closed by PO-2 (section 5.2) |
| F2 | DATA LOSS: a delayed copy of BEGIN after a participant leader change opens an empty session; PREPARE and COMMIT succeed; earlier acknowledged writes are missing | witnessed with the real participant (`lab/stage3-proof/witness/redelivered-begin-empty-session.test.mjs`); that the transport delivers such a late copy is INFERRED | direction only (`reports/f2-repair-design.md`): PREPARE carries a count and digest of acknowledged statements |
| - | Snapshot catch-up wedge: any receiver-side exception leaves the leader waiting and the follower's slot held | reproduced on main for two receive steps | repaired in B14 (after stage 4) |
| - | Checkpoint retention: "descriptor present" treated as complete, so an invalid newer leftover can push out older valid snapshots; a leftover whose validation throws is never retired; leader picks the newest by name only | rulings 241, 244 | routed, not started |
| F3 | Permanent row lock: a lock request that reaches the leader after its own transaction's ROLLBACK or COMMIT applied writes a reservation nothing ever releases; every later locker and writer of that row gets 55P03 | witnessed on main's real apply and request code (`lab/po3-proof/out/witness-orphan.txt`, W-O1, W-O3, control W-O2); model trace of 11 steps with no leader change and no crash; that it happens in practice (a rollback on another connection, such as a recovery sweep) is INFERRED | independent of PO-3: refuse an ACQUIRE, at precheck and at apply, when the transaction already has a participant row on that partition; not started |
| - | TX1 restart milestone red on `fab0dce8a` | ruling 250 | not investigated |
| - | Retention: the coordinator keeps every ended transaction in memory and every engine re-scans every cached coordinator row each second | measured: 13.5 ms at 1k, 126 ms at 10k, 1.3 s at 100k past transactions | the scan is removed by lever 1; the in-memory map is not |
| - | Older, recorded in the rulings: `isRetryableControlPlaneError` classifies by message fragment; constant-key census W1-W7; gateway readers accepting "any rows"; test L9-RETENTION-2 flaky on fast hosts; fixture `tableRowFromDdl` adds `dataType` | | not started |

## 7. Lab and workstation state at stop

- No agent is running; no process of the session holds the workstation's heavy lock or a
  lab machine lock (checked at the end: see ruling 251).
- carinas-windows is not a target of `tools/lab-cleanup.sh`; the S2 experiment's runs there
  were not cleaned by a tool.
- Verifier tools that lived under `/tmp` (lost at reboot) are preserved in
  `lab/verifier-scratch/`. Scratch exports of base and candidate trees are NOT preserved:
  re-make them with `git archive`.
- This coordination directory exists only on the workstation. The reports a successor needs
  are also committed on the handover branch (section 8).

## 8. Where everything is pushed (origin)

| Ref | Head | What |
| --- | --- | --- |
| `fixes/main-green-20261128` | `5222b3318f8f` | integration branch, PR #240 (draft) |
| `perf/latency-stack-20261128` | `8eed35a5d589` | the latency base |
| `handover/oltp-latency-20261128` | see `git log` | the latency brief, this note, the key reports |
| `wip/oltp-20261128/<name>` | per `lab/wip-snapshots.tsv` | one branch per uncommitted candidate (snapshot of its worktree), including `lever1-coordinator-row-propagation` and `po2-evidence-in-decision` |

`tools/wip-push.sh` pushes the integration branch and every snapshot listed in
`lab/wip-snapshots.tsv`; update the sha there when a candidate takes a new snapshot.

## 9. Reading order for a successor

1. This note. 2. The latency brief on the handover branch. 3. `reports/lead-rulings.md`
from ruling 234 to the end. 4. The STATE files: `lab/lever1/STATE.md`, `lab/po2/STATE.md`,
`lab/s2-decision-boundaries/STATE.md`. 5. `briefs/00-context.md` and
`briefs/01-implementer-rules.md` (what every agent is told). 6. The memory index
(`MEMORY.md`): the entries marked START HERE and RESTART HERE for 2026-11-28.
