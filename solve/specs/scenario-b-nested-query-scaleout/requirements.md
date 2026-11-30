---
audience: development
---

# Scenario B: seven-node nested-query research — local-agent start here

## 0. Start and stop

**Goal:** prove and measure application-specific, data-dependent nested
partition-level execution through the actual Lagrange product. Seven data
nodes are the primary Scenario B baseline; do not spend cloud money merely to
debug a broken journey. Scenario A remains unchanged except for independent
existing performance work. ES6 JavaScript only; no TypeScript or extra build
pipeline. One canonical path per concern. Treat unexplained defects as systemic
until bounded by evidence.

**First 30–60 minutes (no cloud):**
1. In the clean local integration checkout read AGENTS.md, rules.md,
   router.md, solver-quests.md, the active operation-integrity epic's
   current-work, and [this epic](../../epics/scenario-b-nested-query-scaleout.md). Record actual HEAD,
   rule-set and instruction sources; run `node scripts/solve.js board`.
2. Reconcile the reported `20fed81c84cc56a419c4d6864a09250b9895212b`
   branch checkpoint against current main and active worktrees; preserve
   accepted fixes and retained evidence. This plan was drafted against
   `8ff84869eb400adee9b4cfe412333b767f150579`. Do not reset another agent's work or redo already-proven changes.
3. Read the actual Binding, WIT, invocation, worker host-call, slot and
   partition routing owners (Q1). Review the benchmark configuration,
   workload/oracle, admission, measurement and cloud lifetime owners (Q2/Q4).
4. Assign Q1, Q2 and Q4 to separate worktrees and one writer per interaction.
   Begin with source/contract investigation and genuine negative witnesses.
   Record exact writable paths/authority in each Quest's existing log;
   freeze transition record and get independent design review where required.
   Coordinate shared metadata, fixture semantics and integration via root.
5. For each unsealed proposal establish a real red receipt using the existing
   receipt harness and an unchanged discriminating witness with healthy controls.
   `node scripts/solve.js probe --id <quest>` is read-only;
   `node scripts/solve.js start --id <quest>` must measure genuine red.
   Missing receipts are non-measuring. See solver-runbook, quest-validators and
   quest-subagents for assignment, review, proof and landing. Do not create
   a fake receipt to make start work. Implement, verify independently, then
   `node scripts/solve.js land --id <quest>` on an isolated candidate.
   Keep the exact-candidate publication gate separate.

**Stop before GCP:** prepare and hand back a frozen dry-run plan, cost bounds,
proof status, exact source/artifacts and explicit requested approval. The
operator's request to plan does not authorize creation, retries, or spending.
Do not schedule nightly GCP. If blocked by another owner, record exact
divergence, reproduction, and next owner; continue independent offline work.

## 1. User journey and scope (Q1/Q2)

An installed application exposes POST /risk/decision through supported public
ingress. Request contains root account identity, transaction context and request
identity, NOT precomputed child keys, graph shape, partition locations or
answers. The initial typed Binding selector reads relevant native partitions.
Code executing *inside a partition-level Call Cell* discovers suspicious
related entities from its actual input rows, makes declared nested calls through
the ordinary distributed invocation owner, and incorporates returned bounded
partials into its own result. Descendants can discover further work. Caller
does not shuttle rows, choose child queries or orchestrate branches. Final
decision plus compact digests <= 1 KiB of actual serialized response payload.
Product runtime owns routing, locality, cancellation, budgets, identity and
reduction. Existing request-cell fan-out alone is a negative control for the
nested-execution claim.

Use the current declared single-table selector/typed parameter, retained-view
paged accumulator, run/reduce and WIT call-bounded contracts. This is not a
request for arbitrary dynamically generated SQL inside WASM; do not revive the
legacy ctx.call callback path. Inspect the present production binding for
call-bounded, nestedCallBudget, onCallBounded and the worker host-call protocol:
an exposed host function/default does not prove a reachable distributed path.
Start with one real nested call, then multiple children, then depth > 2. If the
current ABI/owner cannot support a needed operation, extend the existing
contract after independent review instead of inventing a second execution mode.
Batch per entity key and physical owner when lawful; no central raw-row fetch.

Contract-first Q1 records exact producer/consumer symbols and invocation
identities; tenant/principal, artifact/Binding version, parent/child causal
identity, generation and route authority; remaining deadline; declared child
capability; immutable history read semantics (independent shard views, NOT
global snapshot unless independently proven); typed absence/unavailability;
existing replay/commit obligations; cancellation and cleanup. No new durable
state store unless justified and approved at existing owner.

Required safety/progress witnesses: unauthorized/undeclared nested binding,
wrong version or tenant, cycle, duplicate branch, child failure or deadline,
parent cancellation, late response, worker loss, route change, saturated warm
pool, queued children and shutdown. One request-wide bounded work/bytes/depth/
fan-out budget; no reset at each hop. Bound concurrent children and total
invocations separately. Avoid parent slot starvation/deadlock: demonstrate
progress when all initial slots have parents waiting on descendants and reject
safely if a budget cannot be honored. Use real producer/consumer path with
healthy controls; review actual allocation/release lifecycle. Do not disable
authority or backpressure to make progress.

## 2. Workload contract (Q2)

Version the existing Scenario B workload and semantic profile rather than
overwriting earlier graph/profile definitions or mixing results. Preserve
existing shallow four shapes as controls: local-only, one-remote-stage,
sequential and fan-out. Add bounded investigation profiles where actual
account/merchant/device/related-account events determine new keys and depth.
Use reproducible seeded linked-entity histories, hot/cold skew and payload
content that materially contributes to risk reductions. Define integer score
arithmetic, time cutoff, branch thresholds, duplicate/cycle semantics and
deterministic tie-breaks in the owning spec before sealing. Independent oracle
traverses the same logical dataset and derives expected decision and graph
digests without executing product code or supplying product inputs. Include
adversarial mutated row, wrong child, wrong depth, wrong result, duplicate and
no-nesting controls. Validate actual readback content hash, not row counts.

Initial design ranges (freeze after real lab feasibility; not capability claims):

| Profile | Logical dataset | Distinct partitions touched per complex request | Depth |
| --- | --- | --- | --- |
| B0 smoke | existing small profile or ~50 MiB | 1–8 | 1–3 |
| B1 primary | start ~1 GiB, then 10 GiB if setup permits | 8–32 | 2–3 |
| B2 large | 10–100 GiB, relative to available memory | 16–64 | 3–4 |
| B3 extended | larger than effective aggregate working memory | 32–128 | 4–5 |

Start B1 with 32–64 application partitions (not system partitions), measured
balanced RF=3 placement; expand only after proof and budget. A complex request
should demonstrably engage multiple physical nodes (target >=5 and where the
data naturally permits all seven); the aggregate measured workload must
exercise all seven. Count actual logical partitions, physical executing nodes,
distinct entities, graph depth/width and useful rows/bytes. Do not manufacture
fan-out via artificial scattering or insist every request use every node.
Budget/prune exploration according to the same business logic across systems.
Record data size as logical, encoded, persisted, read and transported separately.
Large fixtures must not require loading all rows into JS/WASM memory.

## 3. Comparator fairness and campaign identities (Q2/Q4)

Extend the current canonical registry/manifest, do not rename historical
three/five-node Lagrange configurations or reuse their digests as seven-node
observations. Give the new Lagrange seven-node RF=3 profile a unique target/
configuration identity as required by the owner. Three-node B0 is correctness;
five optional diagnostic; seven primary; fifteen a later separately approved
scaling point. Keep RF=3 per partition, not seven replicas. Distinguish
system, target, topology, execution mode and workload identity.

First comparator TiDB/TiKV: permit optimized SQL, correlated/recursive SQL,
joins, native pushdown, TiFlash where supported and accounted, or bounded
batched application orchestration when required for equivalent results.
Verify actual deployed version and feature support. Do not claim TiDB
cannot do SQL subqueries. Compare dynamic programmable execution, not
syntax. Prefer the strongest semantically equivalent implementation; use
the same frozen inputs, work semantics, indexes/materialization policy
and response contract. Report chosen strategy and external coordination.

Later cover existing advertised PostgreSQL app and PL/pgSQL (single and
synchronous replication), Citus app/distributed function, YugabyteDB
YSQL/procedure, Ignite 3 colocated job, PostgreSQL+Valkey sync/async and
Lagrange variants. Keep all canonical registry identities; compare equivalent
configuration and availability scopes, not a claimed Patroni topology absent
actual Patroni, or CDC unless actually consumed. No synthetic default
results for unsupported modes. Do not claim all configurations qualified
until all required real runs are admitted. A typed unsupported/not-measured
cell remains explicit, not a PASS or capacity number.

Two accounting modes: matched total allocated CPU/RAM/storage/budget across
database, app tier, caches, proxies and required control services (shared
dedicated load generator measured and either included or symmetrically
excluded); architecture-native deployments with actual costs. Do not force
seven DB instances on systems whose best topology allocates the same resources
to application workers. Distinguish availability/durability contract. Include
negative controls where SQL/server functions or simple cache lookups should win.

## 4. Authentic lab pre-gate (Q3)

Use the existing comparative runner, manifest, native adapters, open-loop
scheduler and lab runner. Before meaningful comparison, deploy actual Lagrange
containers on registered physical hosts. Check source, OCI artifact digest,
real container IDs, observed service installation, native partition/routing
authority, RF, physical placement and ingress. Finish the real outstanding
DDL asynchronous provisioning, typed retry-after, idempotent service readiness
and batch insert contracts from the checkpoint if still needed. Do not
substitute external PostgreSQL, in-memory maps, seeded SQLite shards, mocked
HTTP or fixture-generated deployment identities. Internal component harness
is a separate integration test and cannot be admitted as product execution.

Trace the complete public request -> root call -> actual executing partition
-> nested child call -> reduced partial -> parent -> final response. Require
proof of children issued inside an executing partition cell, parent/child
causality, actual key derivation and overlapping independent branches.
Measure network counters at native transport boundaries and isolate product
traffic from setup, replication, logs and other traffic; classify absent
bytes as not-measured, never stage-count times constant. Validate dataset
digest before and after the read-only run, all oracle decisions, no unresolved
outcomes and actual cleanup. Use failure controls and retained exact source
evidence. Only B0 correctness is earned, no capacity or speedup claim.

## 5. Cloud spending and experiment sequence (Q4/Q5/Q6)

Reuse the existing GCP/lab entrypoints and VM lifetime owner
[existing GCP lifetime Quest](../../quests/gcp-bounded-vm-lifetime/quest.json).
Read its sealed scope; reconcile existing mandatory provider expiry, DELETE
termination and boot disk autoDelete; do not start a parallel provisioning
script. Current fixed six-VM paths may need canonical topology parameterization.
No actual seven-node support is assumed until dry-run proves it. Extend current
configuration/manifest and topology owner, not a separate runner. Resolve real
provider quotas and latest regional SKU prices before approval.

**Proposed initial budget, NOT an authorization:** seven e2-standard-4 data
VMs plus one dedicated generator, same-zone Finland, on-demand. At planning
price USD 0.148/VM-hour, eight VMs x 2h = 16 VM-hours or USD 2.37 compute per
arm. Three repetitions each for two equivalent eight-VM arms = 96 VM-hours,
USD 14.21 compute. Additional disks, IOPS, network, external tiers, taxes,
failed attempts and cleanup excluded from this illustrative estimate; use
actual quote and whole-topology upper bound. Propose USD 20–30 maximum total
for first substantive campaign, subject to operator approval of the exact
frozen plan. First preflight propose <=30–60 minutes, <=8 VM-hours for 1h on
8 VMs; abort early for failed formation, dataset, readiness or semantics.
No extra billable retries, no 14-config sweep or 15-node run by default.

Dry-run must print per-role counts, machine type, region, replication
contract, price source/date/currency, expected and conservative upper-bound
cost, VM-hours (including provisioning, loading, warmup, measurement, drain,
cleanup and reserved retry allowance), maximum elapsed lifetime and teardown
plan. Operator approval ties to plan digest and explicit limits; absent,
expired, mutated or exceeded plan refuses before creation. Require provider
expiry on all created VMs, read effective state back, enforce absolute
campaign deadline, preserve original evidence on failure, verify project-
scoped VMs/disks/firewall closure even after partial create; no unrelated
resource deletion. Cleanup failure means stop and report outstanding resources.
A price model is planning, not billing evidence; record actual resource
usage and separately reconcile billed amounts when available.

Sequence:
- P0 (every relevant change): local unit/interaction/compiled tests, no cloud.
- B0 (lab): authentic 3-node proof; no nightly cloud.
- P1 (cloud only after authorization): 7-node Lagrange preflight, one small
  native workload; stop if correctness or topology is unproven.
- P2 (same approved envelope): freeze two-arm Lagrange vs TiDB plan; alternate
  arm order, keep comparable resources and cache conditions. One pair for
  discovery; additional paired repetitions only within approved budget.
  Use existing open-loop sweep and sufficient tail samples protocol. Aim
  >=3 paired repetitions for initial comparative inference; increase if
  uncertainty requires; a small pilot is not capacity or p99 evidence.
- P3 (separate approval): add strongest PostgreSQL PL/pgSQL and Citus/Ignite/
  Yugabyte native modes, then remaining advertised configurations in
  batches. Full 14-era registry/expanded seven-node profile is release/
  research milestone work, not per-night automation.
- P4 (separate approval): strong scaling fixed work at 3 and 7 (5 diagnostic,
  15 optional), weak scaling proportional work/data; RTT native then 6/12/25/
  50 ms only if interesting, measured actual bidirectional impairment,
  restored after run; stable vs actual live movement under load; compare
  traffic and correctness before/during/after. Record transition overlap
  and observed authority, not model values. Add 15-node, extended working
  set, elasticity or changing-data experiments only after Q5 analysis.

## 6. Measurement and acceptance

Preregister workload/seed/digests, topology, actual product version,
artifact pins, consistency/durability, offered rates, warm/cold state,
load generator capacity, duration, repetitions/order, shared error and
latency SLO, estimator/uncertainty, stopping rule and price basis. Consume
existing capacity/admission protocol: compare maximum sustainable correct
throughput at shared SLO, not a drain-only rate or burst throughput;
show all terminal/unissued/unresolved outcomes, queue-inclusive p50/p95
and qualified p99, graph complexity and per-node resource distribution.
Also report setup/formation/warmup/drain, per-stage latency/CPU/memory,
actual nested-call/fanout/partial bytes, data/replication network, worker
queue saturation, physical placement, VM-hours, total cost and cost per
million correct SLO-eligible decisions. Separate experiment cost including
setup and steady-state cost; prices/estimates labeled. Report losses,
ties and uncertainty; acceptance is valid evidence, not Lagrange winning.

Use the existing raw observation store, admission, invalidation ledger
and recomputation owners. Real observed identity, measured traffic and
movement, retained exact artifacts; no fixture laundering, expected digests
as observed digests, inferred wire bytes, synthetic timings or silently
changed denominators. Missing or unsupported -> typed non-measuring.
Do not edit generated comparative tables; regenerate from admitted original
receipts only. Independent reviewer attacks origin, correctness, actual
execution path, load protocol, resource identity and recomputation. Keep
implementation and measured evidence separate. Full 2.0 acceptance remains
separate from any earlier valid pilot.

## 7. Quest dependencies and handoff

| Quest | Depends on | Initial owner | Deliverable |
| --- | --- | --- | --- |
| [Q1 — native nested execution](../../quests/scenario-b-native-nested-call-custody/quest.json) | checkpoint reconciliation | runtime/service | native nested-call contract and witnesses |
| [Q2 — workload and independent oracle](../../quests/scenario-b-dynamic-investigation-workload/quest.json) | Q1 contract handshake | workload/oracle | versioned dynamic workload and equivalent adapters |
| [Q3 — authentic public journey](../../quests/scenario-b-native-public-path-lab-proof/quest.json) | Q1 + Q2 | lab/campaign integration | actual public-path lab proof |
| [Q4 — seven-node campaign and spend guard](../../quests/scenario-b-budgeted-seven-node-campaign/quest.json) | existing lifetime owner | manifest/GCP lifecycle | offline cost/expiry/identity preflight |
| [Q5 — first seven-node paired pilot](../../quests/scenario-b-seven-node-paired-research-pilot/quest.json) | Q1–Q4 + spend approval | local cloud operator | original seven-node paired pilot |
| [Q6 — full comparative research and scaling](../../quests/scenario-b-native-comparative-scaleout-campaign/quest.json) | Q5 analysis + separate approval | comparison/evidence | repeated comparative and scale/movement evidence |

Each receipt ID in the corresponding quest is an obligation, not a recorded
result. Before sealing, refine unsealed details if needed with the real
owners and genuine red witness; never weaken a sealed predicate. Reuse
existing work records for shared obligations (especially GCP lifetime,
formation, benchmark evidence repair). Do not alter unrelated sealed quests.
Root maintains the epic current-work and coordinates review, source merge,
exact-candidate proof and publication. Source/proof changes must use ordinary
Quest/gate process; this planning-only change does not waive it.

First report back: exact reconciled SHA; reachable nested call path and first
causal gap; assignment and real red proof plan for Q1/Q2/Q4; what existing
GCP lifetime/registry/runner already supports; remaining DDL/readiness blockers;
no cloud resources created. Once Q3 passes, present Q4 dry-run and request
specific spend authority. Do not wait on unrelated full-corpus work to
begin independent investigation; do not claim readiness based on a component
test or agent review alone.
