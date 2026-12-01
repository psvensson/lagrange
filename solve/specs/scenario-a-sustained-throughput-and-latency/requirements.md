---
audience: development
---

# Scenario A sustained throughput and latency — local-agent start here

## 0. Start and stop

**Goal:** make the ordinary OLTP workload materially faster without weakening
any declared behavior. Scenario A stays a conventional database comparison;
Scenario B's seven-node nested-query work proceeds independently. Use ES6,
one canonical execution/measurement owner, existing tools and evidence.

First actions (no cloud):

1. Read AGENTS.md, rules.md, router.md, solver-quests.md and the active
   operation-integrity epic's current-work. Record actual HEAD, rule-set
   revision and loaded instruction sources; run `node scripts/solve.js board`.
2. Reconcile main (planning base `8ff84869eb400adee9b4cfe412333b767f150579`), measured
   Programme A `72a6c52b71186b95d83ada26857b74ebc96de048`, reviewed
   `20fed81c84cc56a419c4d6864a09250b9895212b` and actual integration
   worktrees. Remote Programme B head at planning time was
   `8faf139aacaa1d082fedfa9a1cd7c89e04f6c777`; later changes may exist.
   Preserve accepted fixes, independent findings and original receipts.
   Do not reset another writer or cherry-pick already-applied changes.
3. Read the owner crosswalk below; begin A1 and parallel read-only
   source/path investigations. Report the first causal gaps and measured
   proof plan. Assign disjoint owner worktrees; one writer per interaction.
   Do not start overlapping mutations in the coordinator/partition/Raft
   owners just because the workstreams can be diagnosed in parallel.
4. For a selected behavioral Quest record exact scope and transition
   (producer/consumer symbols, shapes, identity/generation, ordering,
   absent/unavailable, durable point, retained obligations, canonical
   wake/cleanup), obtain triggered independent design review, and retain
   a real failed witness with healthy controls. Use the existing receipt
   harness, not a hand-authored pass/fail JSON. `node scripts/solve.js probe
   --id <quest>` is read-only; `node scripts/solve.js start --id <quest>`
   requires a genuine measuring red. Missing receipt is non-measuring.
   Follow runbook for review, evidence, `land` and publication.
5. Where a hypothesis is already repaired, verify adoption and existing
   receipt applicability; where disproved, record ruled-out and route the
   actual cause. Do not invent a defect, widen a sealed premise or implement
   a costly redesign solely because listed here.

Stop before creating GCP resources. After local evidence and a clean
composed candidate, present exact SHA, frozen campaign manifest, current
regional price and bounded VM-hour/cost/lifetime plan for approval. No
nightly GCP or auto-retry spending. Continue independent local work if
blocked; report precise missing authority or proof.

## 1. Baseline: evidence, not a capacity claim

Repository base evidence is
[data/tidb-comparison/admitted-lab-measurements.json](../../../data/tidb-comparison/admitted-lab-measurements.json),
[PostgreSQL comparison](../../../docs/benchmarks/postgresql-comparison-progress.md)
and [GCP research summaries](../../../data/tidb-comparison/gcp-warm-session-measurements.json).
These are separate campaigns: admitted smoke and non-admitted research.
Do not mix them into a new paired comparison or claim maximum capacity.

| Observation | Revision / scope | Offered 100 | Committed | Drain |
| --- | --- | ---: | ---: | ---: |
| Older Lagrange admitted smoke | 1b021c220, physical lab | 100 | 98 | 183.76 s |
| TiDB/TiKV 8.5.8 admitted smoke | 44eeb290a harness, GCP | 100 | 100 | 19.81 s |
| PostgreSQL 17 single primary admitted smoke | same harness, GCP | 100 | 100 | 19.81 s |
| PostgreSQL 17 synchronous streaming standbys | same harness, GCP | 100 | 100 | 19.81 s |
| Latest reported Programme A pilot | 72a6c52b7, GCP, not independently retained/admitted here | 100 | 96 | 60.829 s |

All offered approximately 5/s. The mature systems kept up; their capacity
is not established. Latest reported Lagrange 1.578 successful tx/s means
roughly 3.2x more achieved throughput needed merely to keep pace at 5/s.
Pilot execution p50 904.20 ms, p95 2853.02 ms; queue-inclusive p50
22.344 s, p95 38.561 s; coordinator ELU 91.45%, main-thread CPU 81.87%.
New order/payment/delivery/stock-level/order-status p50 respectively
1297.67/478.55/659.87/139.15/88.42 ms. Four exhausted conflicts, no
unresolved outcomes. Repeated earlier warm research improved mean
0.494 -> 1.546 tx/s; new-order coordinator submissions 26.10 -> 6.09,
persistence sum 2866.7 -> 278.4 ms, COMMIT wall 965.5 -> 344.1 ms.
These are reported historical anchors, not proof for current HEAD.

Source review at 20fed81c8 finds successful settlement still awaits
bookkeeping; row-key fast validation, proposal batching and locking-read
parameter/tuple fixes already exist. Measure their actual engagement,
not the old defects again.

## 2. Existing owner crosswalk — reconcile before adding work

- [Open measured-latency epic](../../epics/scenario-a-measured-latency-and-efficiency.md):
  existing deterministic commit-path budget and its
  [transaction-redundant-progress-writes Quest](../../quests/transaction-redundant-progress-writes/quest.json).
  Its existing seal names ACTIVE-row removal and protects prepare evidence.
  At planning base the old guard prose describes 14/13 rounds and 31/26
  proposals, while its implementation TARGET values are 7/7 and 16/14.
  This is an ownership/currentness discrepancy to reconcile there; do not
  revise either threshold or seal in this package. The deferred PREPARED
  progress-write proposal belongs to TX1 and explicitly requires safe
  same-node decision retry/resolution first; inspect
  [its retained proposal](../../../docs/evidence/transaction-redundant-progress-writes-2026-12/deferred-prepared-status-removal.md).
- [Transaction-path telemetry export](../../quests/transaction-path-telemetry-export/quest.json):
  inspect current log and reconcile standing rejection on base (reported
  answer-stage/transaction behavior and witness findings); no bypass or
  duplicate exporter. A1 consumes the canonical bounded cursor export and
  shape witness; only new attributable gaps/cost justify follow-up.
- [Physical Scenario A review repair](../../quests/physical-scenario-a-review-repair/quest.json):
  open at inspection, owns real three-distinct-host proof with original
  formation deadline. Preserve that scope and existing reviewed fixes.
- [Completed deep-stack work](../../epics/scenario-a-deep-stack-throughput-and-latency.md)
  and scenario-a-transaction-coordination-fast-path: historical,
  not a substitute for live measurements. Keep closed seals.
- [Comparison/evidence owner](../../epics/developer-journey-and-measured-comparisons.md),
  its evidence-repair Quest and graduated
  [workload-efficiency spec](../comparative-workload-efficiency-evidence/requirements.md):
  one canonical manifest, semantic/retry/open-loop, raw observation, admission,
  invalidation and recomputation chain. No second runner/claim store.
- [Existing GCP lifetime Quest](../../quests/gcp-bounded-vm-lifetime/quest.json):
  use its provider-enforced bounded creation/teardown contract, verify
  current implementation and real effective expiry/autoDelete before any
  authorized run. No new cloud provisioner or scheduled spending.

## 3. Parallel investigation and selected implementation packages

Each linked Quest contains precise proposed receipt obligations, scope and
negative/positive controls. The following is the dependency order, not
an alternative work-state ledger. Root records actual assignment in Solve.

| Work | Initial investigation | Implementation dependency |
| --- | --- | --- |
| [A1 — Transaction cost attribution](../../quests/scenario-a-transaction-cost-attribution/quest.json) | Exact transaction/attempt path and resource attribution | Existing telemetry/progress-write owner reconciliation |
| [A2 — Remove observational bookkeeping waits](../../quests/scenario-a-observational-bookkeeping-detachment/quest.json) | Await chain and consumer census | A1 + coordinator/TX1 handshake |
| [A2R — Read-only lifecycle](../../quests/scenario-a-read-only-obligation-lifecycle/quest.json) | Read-only BEGIN/settlement and promotion | A1 + A2 contract |
| [A3 — Statement RPCs and locking reads](../../quests/scenario-a-statement-rpc-and-locking-read-efficiency/quest.json) | Full statement/RPC graph and SELECT FOR UPDATE | A1 + locking/participant handshake |
| [A4 — Coordinator distribution](../../quests/scenario-a-coordinator-locality-and-metadata-load/quest.json) | Worker/ingress/metadata-leader distribution | A1 + transaction/placement handshake |
| [A5C — False conflicts](../../quests/scenario-a-conflict-footprint-and-retry-cost/quest.json) | Conflict identities and genuine data dependencies | A1 + shared locking/staging boundary |
| [A5S — SQLite staging work](../../quests/scenario-a-incremental-staging-validation/quest.json) | Actual SQLite replay and validation cost | A1 + A5C validation contract |
| [A6 — Raft persistence and scheduling](../../quests/scenario-a-raft-durability-and-scheduling-efficiency/quest.json) | Ready/entry/fsync and callback pressure | A1 + Raft/formation boundary |
| [A7 — Composed proof and paired measurements](../../quests/scenario-a-composed-performance-qualification/quest.json) | Compose selected repairs and qualify | Selected dispositions + lab + authorization |

### A1: account for every expensive operation before optimizing

For each new_order, payment, delivery, stock_level, order_status capture
per logical request and attempt: queue/run/commit/retry wall spans,
SQL count, actual participant BEGIN/READ/WRITE/PREPARE/COMMIT/ROLLBACK
RPCs and causal overlap; coordinator metadata mutations by purpose/table,
CDC fanout, Raft proposals/Ready/entries and synced commits, actual
SQLite staging/prepare/apply runs, node identity/leader placement,
per-thread CPU/ELU/lag/GC/memory/bytes and timeout/lock wait. Join using
exact request, attempt, session, tx and node/boot identity; incomplete
joins are unavailable, never estimates. Time sums must separate serial
critical-path from overlapping work. Use real producer/consumer path,
not virtual-time estimates as latency. Existing canonical transaction
shape probe is useful as a structural budget.

Measure instrumentation cost with identical logical workload, revision
and measured window; preserve required audit and outcome attribution.
Do not disable telemetry in a way that makes correctness or accounting
unverifiable. Lightweight bounded counters and sampled deep traces must
use the same diagnostic owner.

### A2/A2R: reduce work at its source

At successful `completeCommitDecision` reviewed lines 475–545 the
settlement still waits on `awaitPendingTransactionRecordWork`.
Verify this path and all consumers; remove only non-authoritative
bookkeeping from the client-critical path, with bounded ownership,
failure/drop visibility as allowed and deterministic shutdown. Audit
whether sql_write_operations is necessary at all, preserving genuine
audit requirements and migrating consumers before deleting a producer.
Retain existing no-hot-path logs-p1 regression witnesses.

Separately, evaluate read-only workflow registration/zero-write
settlement; register at the earliest point required for a real durable
obligation, never later. Locking reads, write promotion, read-view/
generation guarantees, cancellation, crash/unknown answer and terminal
result semantics are positive and negative controls. Do not invent
a separate read-only transaction engine. Keep TX1 manifest/prepare/
decision/recovery authority intact.

### A3/A4/A5/A6: eliminate serial work and concentration, safely

- A3: identify actual redundant RPCs; investigate a single authoritative
  read-and-reserve interaction for SELECT FOR UPDATE, avoiding duplicate
  selection/routing/readback while retaining row identity and generation,
  exact projection/order/limit and reservation/failover guarantees.
- A4: compare workers 1/2/4/8 with session-sticky distributed versus
  concentrated ingress. Separate load-generator/pool limits, coordinator
  CPU, system-table leadership, hot logical keys and participant leaders.
  Optimize affinity and distribution first; partition authoritative
  metadata only if evidence and contract review justify it.
- A5C: distinguish true shared-row contention from false conflicts,
  broad reservation, generation/read-footprint or stale routing.
  Maintain real 40001/refusal and bounded retries; prove disjoint progress.
- A5S: count actual SQL execution in stage/prepare/apply. Repeated
  replay over prior staged operations may remain quadratic for dependent
  work; inspect existing disjoint direct validation and counter meaning.
  Consider bounded incremental staged effects, preserving read-own-writes,
  stale-read/replay-diverged detection, constraints and replica agreement.
- A6: measure existing batch engagement, actual per-group/host Ready
  entries, synchronized commits and blocking. Optimize proven batching
  or scheduling waste through existing owner; investigate common storage
  ownership or off-main-thread persistence only after causal measurement.
  No durability relaxation, unbounded scheduler, hidden fallback or
  retry/timeout inflation. Preserve native crash/restart and ordering proof.

Where an optimization is not warranted, report measured no-op/rule-out
using the existing lifecycle rather than changing behavior to hit a
planned target. Further optimization requires new bounded evidence.

## 4. Measurement ladder and cost control (A7)

Use the canonical runner documented in
[cloud reproduction guide](../../../docs/benchmarks/cloud-reproduction-guide.md).
Read its current supported commands and profile owners before execution;
do not invent flags. `--dry-run` is the established plan-only route.
Research profile is explicitly non-admissible as comparative capacity.

- P0: unit/interaction/real native targeted witnesses and three processes
  on one machine where useful for causal diagnosis. No multi-host claim.
- P1: existing physical lab, three distinct physical data hosts, RF=3,
  controller load generator under existing locks/thermal gate. Complete
  actual original 240-second formation contract if applicable, full
  semantic cases (33 assertions under current profile), final-state
  reconciliation, complete outcome accounting, exact candidate proof,
  cleanup. A 600-second research allowance is not a 240-second pass.
- P2: separately authorized GCP three e2-standard-4 data VMs plus
  dedicated generator, use existing warm-cluster research session owner
  to avoid paying for formation/dataset setup each sample. First diagnostic
  points: low-load 0.6/s and workers 1/2, then offered 2/5/s and workers
  2/4/8 where useful. Select minimal subsets; no full Cartesian sweep.
  Counterbalanced/repeated control vs treatment on equal hardware and
  cache state, exact source and artifacts. Add 10/20/s only after useful
  headroom; one pilot cannot establish capacity or p99. Separate
  service time from pool/queue wait and drain-inclusive accounting.
- P3: after meaningful improvement, paired comparative campaign through
  the existing capacity profile against actual TiDB/TiKV and PostgreSQL
  single/synchronous streaming configs; preserve real availability and
  resource contracts, no Patroni claim unless deployed. Reuse original
  comparator observations only if exact applicability and measurement
  owner allow; do not label unrelated campaigns paired.
  Other comparator families remain honest unsupported/not-measured until
  executed under their canonical owner; not necessary to repeat all
  systems after every internal optimization.

Preregister exact dataset/semantic/retry/failure/open-loop profile, offered
rates, worker count, SLO/error threshold, run order, repetitions, confidence/
practical threshold, stopping rule, warm/cold state, resource allocation
and identity. Use at least three paired repetitions for an initial research
inference where feasible; obey the existing capacity protocol for actual
claims and sufficient tail samples. A 100-request smoke at 5/s is not
capacity. Report successful committed tx/s at named elapsed window and
separate terminal completions/conflicts/errors/unknowns; end-to-end
p50/p95/qualified p99 including queue, exact effects, all offered/issued/
unissued/unresolved outcomes, low-load cost and sustainable offered rate.
Measure client saturation and actual per-node work. Keep formation/setup/
warmup/drain/cleanup as separate phases; do not remove them from total cost.

Proposed milestones (engineering targets, not sealed claims):

| Stage | Sustainable correct throughput | Execution p95 |
| --- | ---: | ---: |
| First | 5/s | below 1 s |
| Second | 10–20/s | below 500 ms |
| Third | 50+/s | below 200 ms |

Require shared queue-inclusive SLO and correctness as well; do not treat
execution p95 alone as SLO. Calibrate threshold with actual workload and
preregister before measurement. No milestone changes a sealed predicate.

Cost: prefer reuse of warm fleet, cap the whole campaign not just timed
window. Example planning arithmetic only: 4 VMs at assumed USD 0.148
per VM-hour for 2 h = 8 VM-hours / USD 1.18 compute per fleet; three such
pairs = 48 VM-hours / USD 7.10 compute if both arms use four equivalent
VMs. Real topology may differ; disks, network, setup, failures, retries,
tax/credits, comparator-specific components and cleanup must be included
in the approved upper bound. Propose a small first paired research tranche,
not blanket spend permission. Dry-run print actual role counts, time,
region/SKU price source/date, whole-topology estimate/upper bound,
VM-hours, deadline, provider expiry and closure plan. Explicit operator
approval before creation; no unapproved retries, no nightly cloud.
Verify effective expiry and boot-disk autoDelete, retain original
evidence and check scoped VM/disk/firewall closure even on failure.

## 5. Acceptance, integration, and first report

A1–A6 prove specific causes/repairs with unchanged positive controls and
real negative witnesses; component/deterministic proof is not a distributed
service claim. Compose only independently reviewed changes, run the
applicable exact-candidate gate and native crash/recovery and public
semantic obligations. Root adopts existing proofs by actual source/
receipt applicability. The final Quest records selected repairs and
explicit evidence-based dispositions; any still-red blocker stays visible,
not magically closed. Publication uses the existing raw evidence /
admission / invalidation / regeneration owners. Do not manually edit
derived tables or invent receipts; publish losses, inconclusive outcomes,
and limits. Do not claim a new release or full comparative capacity from
a small pilot.

First report to operator: actual reconciled SHA and board; existing Quest
ownership/rejection status and guard discrepancy; baseline attribution
gaps; assigned independent worktrees and scope; actual red witnesses for
selected units; current lab gate and retained measurements; proposed
minimal next experiment. Do not spend or launch a full comparative
campaign during planning or initial repairs. Keep Scenario B work
independent; coordinate only shared owners and physical lab locks.
