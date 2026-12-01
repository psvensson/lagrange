---
audience: development
---

# Scenario A/B convergence, evidence and 0.4.3 — integration handoff

## 0. Start here: one root, small publications

Operator direction (2026-12-01): consolidate the local agents per repository,
finish Scenario B with the Scenario A improvements and economical proof
workflow, measure both on real GCP, restore the useful visual comparison
pages, and prepare 0.4.3 only if qualification succeeds.

At inspection:
- origin/main and Scenario A integration branch are at
  `0c990a4a9ca2b270790e9d478914ff937efaba78` (Wave 1+2 published; six repair Quests closed).
- Scenario B branch is at `30c53f277dfbbcc28417f70c63f2c8af4ffe87c7`; Q1–Q4 terminal solved,
  Q5/Q6 open. The branches diverge from 20fed81c8. Main includes earlier
  shared B harness fixes (synthetic span refusal, fail-closed adapter,
  comparator role/engine checks, batched WASI path) that must not be lost.
- Testing economy [PR #243](https://github.com/psvensson/lagrange/pull/243)
  at `622395998aa067d99c02c66b04cc99e17d995ec4` is a planning PR, not
  deployed tooling. Read its implementation plan and adopt it by content.
- Current package version is 0.4.2. No new comparative capacity data or
  0.4.3 release is asserted by this plan.

**First actions:** designate a single local integration root. Ask the other
root to stop writing, preserve/push all committed WIP, report exact SHA,
uncommitted changes, active invocations/locks, proof paths and next actions.
Do not kill another owner's active run, reset/force-push, or discard
original evidence. Reconcile actual states against these pins and latest
main. Read AGENTS.md, rules/router/solver workflow, operation-integrity
current-work, Scenario A and B epic summaries, current apparatus and
comparison owners; run the existing Solve board. Adopt this planning
commit and PR #243 by content, merge/reconcile latest main into B
integration using one writer per shared interaction, preserve both sides
of accepted shared fixes and regenerate owned derived inputs. Do not
copy old baselines or overwrite append-only Quest logs. Independently
review composition. Use current canonical publication command; small
reviewed batches, freeze candidate at gate, fix actual gate blocker only.

One root means one baseline/review/land/publish/lab/cloud coordinator, NOT
one serial developer. Delegate disjoint implementation and adversarial
reviews; retain independent verifier, one writer per interaction. Use
existing machine locks and thermal gate. No concurrent heavyweight proof
runs on the same host. Do not require all testing-efficiency Quests to
finish before B: prioritize T1 (receipt integrity) and T2 (duplicate
staged checks), T3 existing metric producer work in parallel as lawful,
publish each bounded repair promptly. T4/T5 only if valid/measured.
Until a new mechanism is actually implemented and admitted, current
gates remain. Never cite PR #243 as executed proof.

## Adversarial execution clarifications (2026-12-01)

Apply these refinements within the already assigned Quests; they supersede
ambiguous planning estimates and do not change any sealed acceptance.

**Integration and proof.** Confirm the outgoing root's handoff of current
source, uncommitted changes, invocation/resource identities, cleanup duties,
evidence locations and writer/host custody (never credentials). Do not
discard active work. A successful merge and historical solved record do not
prove the composed source. Recheck A2/A2R settlement, A5C footprint, A6
clock/diagnostics, B slot lifecycle, A/B adapter dispatch and fail-closed
admission at the new baseline. Preserve closed records, re-establish proof
applicability, regenerate from the composed owners, and invalidate only
unsupported claims. T1 actual-execution integrity precedes any new proof
reuse; do not treat a planned test list as completed execution. Adopt T1/T2/T3
incrementally; T4/T5 are not unconditional prerequisites to product work.
Publish small qualified batches, and freeze the candidate at publication.

**B-R1/R2/R3.** Distinguish issued, queued, running, completed and cancelled
children. Prove simultaneous useful execution on independent actual partition
owners using producer/receiver events or a real barrier-controlled overlap
witness; a response header, parent interval, unsynchronized host clocks or
submitted-key count is not that proof. Use a known-serial negative control and
a genuine descendant-origin positive control. Conserve request-wide work,
byte and concurrency reservations across forks, retries and cancellation;
prove deterministic dedup/reduction independent of completion order, correct
cycle/depth/truncation semantics, and progress under saturated parent/child
pools. Preserve read-view/authority guarantees; immutable-history correctness
does not establish global transactional snapshots under concurrent writes.
Record useful rows/bytes and memory residency: 1 GiB is an initial partitioned
working set on seven nodes, not an out-of-core claim. No artificial fan-out,
padding, or weakened comparator. Use actual profiling to select the next
bounded repair; do not keep optimizing until the product wins.

**B-R4 / A7 / Q5: executable preflight before spending.** At the inspected
main, oltp-paired-sweep-plan.js requires at least two increasing offered
rates and repetitions a positive multiple of lcm(number of systems, 2).
The B multi-configuration manifest also rotates targets/rates and enumerates
fresh deployments. For a design aiming at >=3 repetitions, two arms use
four, three arms six, four arms four. Read the actual ordered manifest:
two arms x two rates x four repetitions = 16 measured runs, plus preflight
and other phases. The old Q4 budget builder computes targets x three
repetitions and omits the sweep-rate multiplier. Derive and verify costs
from the actual canonical manifest, including all rates, graph variants,
repetitions, phases, roles and failed attempts. Do not equate run count with
VM creation count: budget fresh deployments unless lawful fleet reuse and
reset/cold-warm identity are proven. Correct the existing planner/budget
owner before requesting refreshed approval; no separate drifting formula.

Bind approval to the actual project/account, zone, candidate/artifacts,
unique campaign allocation identity and complete manifest bytes. Do not
trust caller-supplied digest/cost fields. Test mutation with unchanged digest,
repeated/concurrent/restarted invocation of one approval, partial allocation
and expired/exhausted approval before any provider mutation. Reserve and
reconcile aggregate resources/attempts through the existing owner; no
double-spend or reuse of another run's prefix. Expiry/refusal never prevents
cleanup of already-owned resources. Enforce hard VM lifetimes/resource/attempt
limits; dollars are a conservative estimate, not guaranteed final billing.

**Admission and capacity, before the first paid run.** At inspected main,
comparative-capacity-sufficiency-v1 requires >=100 committed requests per
run and >=2 repetitions per rate. It is a minimum metric sufficiency rule,
not proof of sustainable service. A valid-observed cell or non-null
capacity.byRate alone is not an SLO pass or a capacity limit. Preregister
current profile SLO (A p99 2000 ms / error 0.05, B p99 100 ms / error 0.01
at inspection), duration, rates, adequate tail sample, error denominator,
queue/drain criterion, retry policy and estimator. Do not relax SLO or omit
unsuccessful runs after seeing results. Version a legitimate changed profile
before its campaign. Measure correct committed throughput over the canonical
window, all offered outcomes and terminal completions separately. Establish
bounded queue/drain behavior. Report highest tested SLO-eligible rate,
not a theoretical maximum: keeping up at maximum offered load is a lower
bound; failing every tested SLO means no demonstrated eligible rate (show
observed throughput/latency and failure separately). A 100-commit empirical
p99 has little tail information; use adequate longer samples for meaningful
tail claims. Never repeat/cherry-pick attempts simply to qualify a result.

At inspected benchmark-claim-admission.js, matchesClaimRunSelection matches
targetId/subkind and optionally revision; checkRunSet refuses mixed campaignId,
profile and duplicate claims. Appending a new campaign can therefore spoil
previously valid cells unless the owner explicitly selects the intended
campaign/profile/cohort. Prove that old and new valid cohorts coexist, that
cross-arm membership/rates/repetitions/identity are matched, and that partial,
failed or invalidated newest campaigns are handled honestly BEFORE spending.
Do not invalidate a valid old observation merely because it is old.
Distinguish newest attempted cohort from last complete comparable cohort;
never choose fastest or silently hide a newer failure.

Freeze the minimum useful A/B comparison coverage in the spend proposal:
A Lagrange/TiDB plus the stated PostgreSQL controls; B seven-node Lagrange/TiDB
and the strong PostgreSQL/native comparator in the next approved tranche.
Full Q6 and future scale/RTT/movement are not patch release requirements.
If agreed coverage cannot be admitted, report the blocker and obtain an
explicit scope decision before tagging; a smoke/research-only run is not
a completed comparison. A valid slower result or missed SLO is not cause
to hide the data or keep running until a win.

**Presentation.** Use paired/cohort metric aggregation, not a ratio of
unrelated maxima or best repetitions. Preserve actual denominators, units,
sample sizes, estimator and dispersion/uncertainty. Distinguish offered
load, achieved rate, lower-bound capacity and SLO miss; incompatible claims
get no ratio. GitHub Markdown with embedded relative SVGs is the primary
view; matching HTML optional. Label conceptual diagrams as conceptual.
Keep setup, error and coverage limitations visible through details. Audit
README and every affected product/detail SVG/Markdown/HTML page. In a
scratch falsifier append an invalidation and verify affected headline
numbers disappear throughout the recomputation chain. Inspect actual
rendered labels, contrast, legend, units and navigation.

**Release readiness versus completion.** Prefer preparing the intended
0.4.3 version before freezing paid product measurements once the implementation
is ready, without tagging. Preserve exact measured source/image/version;
later regenerated pages/notes cannot relabel a measurement. Reconcile
artifact equivalence through its existing owner or retain source-specific
claims/re-measure affected behavior. Confirm current npm version/tag
availability and all release version authorities at preflight.

The existing R Quest intentionally requires a post-publication registry
receipt; it cannot be marked solved as a precondition to tag. Its pre-tag
gate is actual candidate artifact checks plus applicable publication/corpus,
durable release proof, publishability and explicit operator approval.
Its terminal closure is AFTER the authorized tag workflow and fresh
registry install/pull proof. No fabricated receipt and no deadlock.

Exercise documented installed commands in clean supported consumer
environments (no checkout resolution, NODE_PATH/dev dependencies or
ambient test mode). Use actual public SQL including PG-wire where advertised,
commit/rollback, fresh client, real restart with preserved storage and
correct readback; test installed service generation/build/publish/install/
invoke on the production supported path for any Scenario B capability
claimed in 0.4.3. A useful npm-authoring-to-Docker-runtime journey can cover
shared service roles without another compiler path; standalone npm and
Docker SQL startup must each work. Verify normal non-root image/default
startup, supported platform and storage path; document real prerequisites
and correct quickstart commands. No health-only substitute or unadvertised
internal bypass. Reuse existing artifact test owners; check existing required
SEA/CLI/Helm assets and digests before public mutation, not new release
framework or broad Helm certification.

Pre-tag checks may test candidate artifacts locally; on tag, the release
producer must bind the actual tarball integrity and OCI config/platform/
manifest identity to the bytes verified and promoted. If the tag workflow
rebuilds, repeat its artifact smoke on those actual bytes BEFORE npm or
Docker mutation; source proof is not artifact identity. Do not equate an
image ID to a registry manifest digest. Keep existing channel/tag semantics
unless separately reviewed. After publishing, independently fetch the
exact registry package version/integrity and image digest using clean
consumer credentials/cache (public access as documented); rerun the useful
journey and verify channel/asset observations. Report a partial release as
partial, preserve failures and repair forward per existing release policy;
never move a tag, overwrite bytes or declare success from registry metadata
alone.

## 1. Scenario B residual work: first the product and evidence, then cloud

Read the original [requirements](requirements.md); this continuation
narrows next work, does not alter closed Q1–Q4 or Q5/Q6 acceptance.

| Unit | Owner and initial action | Dependency |
| --- | --- | --- |
| [B-R1](../../quests/scenario-b-native-descendant-parallel-execution/quest.json) | Runtime/Binding/WIT, actual descendant-originated bounded sibling concurrency and trace | Shared baseline; B-R2 contract handshake |
| [B-R2](../../quests/scenario-b-primary-profile-realization/quest.json) | Dataset/oracle/DDL/placement and strong comparators; actual 48 partitions and initial ~1 GiB | Parallel design; integrate B-R1 |
| [B-R3](../../quests/scenario-b-call-path-cost-attribution/quest.json) | Measure native call critical path and shared A counters; remove actual unnecessary overhead | Parallel read-only census; one runtime writer; lab composition |
| [B-R4](../../quests/scenario-ab-live-campaign-spend-custody/quest.json) | Enforce actual provisioning boundary; offline guard proof for A and B | Parallel offline; before paid runs |
| [Q5](../../quests/scenario-b-seven-node-paired-research-pilot/quest.json) | Real seven-node Lagrange preflight, then paired TiDB pilot | B-R1–R4, exact candidate and cost approval |
| [Q6](../../quests/scenario-b-native-comparative-scaleout-campaign/quest.json) | Expand valid comparative matrix in cost-approved tranches | Q5 analysis; no blanket approval |

Q3 original at 5a6774fe2, landed 30c53f277, retains 8/8 oracle-correct
public decisions, eight graph shapes, depth up to4, 13 stages/12 child
invocations, <=901 B response, observed RF3 and readback. This is a useful
functional milestone, not proof of actual independent descendant concurrency.
Original evidence `data/tidb-comparison/scenario-b-q3-lab-3node-qualification.json`.
Median E2E26.407s, measured local-only3.498s, wide41.711s, 8/132.406s
=0.0604/s; actual application partitions8, leaders2 nodes; network and
movement not measured; formation395.785s within420s research allowance,
not ordinary240s. Preserve raw evidence, do not promote inferred overlap,
wire bytes or fabricated spans. Inspect latest main fix before implementing,
retain stricter admission and explicitly invalidate any unsupported historical
claim via ledger. Closed records are not rewritten or reopened.

The actual differentiator: a Call Cell executing near its partition reads
local history, derives keys, dispatches bounded independent child operations
to the actual authoritative partitions, and descendants themselves discover
and issue further calls; reductions return small partials without external
raw-row shipping. A root cell iterating synchronous callBounded results or
calling a fixed graph is not proof of this parallelism. A count of admitted
branches is not concurrent work. Trace true executing cell origin, route/
generation, actual nodes/partitions, shared request budget, actual overlapping
execution and cancellation/failure. Use actual runtime-owned evidence,
including clock uncertainty for cross-host intervals. Do not add a separate
coordinator, fallback, unbounded recursion or skip authority for speed.

Profile actual data volume/partition layout, meaningful scanned history,
skew and dynamic complexity, not nominal size. B0 three physical hosts is
correctness and causal diagnosis. B1 seven distinct data hosts, RF3, initial
48 actual application partitions, meaningful ~1 GiB working set (10 GiB
extension only after measured load and budget), root complex requests
naturally spread work, aggregate all seven. If staged small diagnostic is
necessary give it a distinct identity. No performance claim from eight
requests, from compiled-runtime fixture, or from mere schema/placement.

Profile actual fixed cost and scaling before any high-rate sweep. Consume
published A2/A2R/A5C/A5S, A1 transaction telemetry/A6 Raft durability and
existing warm WASI pooling; investigate replicated reduction/lease records,
route reads, host-call/worker/serialization/queue costs and shared Raft
churn at actual owner, not speculative rewrite. A6 empty Ready fraction
is not CPU attribution. Record exact before/after source, useful execution,
zero unresolved outcomes, actual stage and network counters, bounded
memory and failure controls. Lab composed proof before GCP. Keep original
strict formation obligations open if unproven, research allowance explicit.
No automatic high offered rate 20/50/s when actual service time is seconds.

## 2. Scenario A readiness and shared performance work

Use published Scenario A baseline and its existing
`scenario-a-sustained-throughput-and-latency` epic/requirements after
reconciling main. No new Scenario A epic. Reuse A7
`scenario-a-composed-performance-qualification` for current paid comparison.
Finish shared A1 shifted-by-one transaction identity capture defect
in `benchmark-oltp-attempt-capture.js` after B integration at one owner;
validate exact request/attempt/session/transaction/boot join and no
ambiguous or shifted identity. A4 capacity profile must provide enough
warehouses/districts for concurrency sweep without artificial pigeonhole
contention; retain the contended control, give changed workload distinct
identity, equivalent across systems. Verify all 33 semantic obligations,
restart durability, final state and exact outcomes; don't use unrelated
prior runs as paired evidence. Use A3 D2 piggybacked participant BEGIN and
A6 Raft scheduling work only where actual measured bottleneck warrants
and owner review/proof is in scope. Do not postpone the requested benchmark
indefinitely for every speculative Wave 3 optimization. Preserve open
Quests and strict240s physical formation scope; successful research with
relaxed allowance cannot close it. A slower valid result is still valuable.

## 3. GCP measurement campaign (local operator only)

No cloud resources yet. B-R4 must prove actual spend guard invocation and
cleanup. Once both paths are ready, freeze the **same integrated Lagrange
product revision and build identity for both A and B** if feasible;
pin harness, exact product versions/OCI digests, region/machine/disk/roles,
replication/durability/consistency, semantic/profile/seed/dataset identity,
load generator, open-loop rates, duration, retry policy, SLO, sample
sufficiency and paired order. Use actual source/artifact identities on each
arm. If another product repair is needed, retain failures, create new
candidate and replan affected measurements; no moving target or mixing
unrelated campaigns. A and B are separate workloads, no cross-scenario
ratios.

| Tranche | Work | Evidence ceiling |
| --- | --- | --- |
| A0 local/physical | Exact candidate, real public SQL, workload semantic gate, join/accounting, readiness, sufficient concurrency | Correctness/causal only |
| B0 local/physical | Native installed service, real descendant call origins/overlap, oracle and physical owner proof, data checks | Correctness/causal only |
| A1 GCP research | 3 RF3 Lagrange e2-standard-4 data VMs + separate generator; controlled low-load/concurrency and warm-cluster rate selection, minimal repeat if needed | Non-admitted research if research profile |
| A2 GCP comparison | Actual Lagrange, TiDB/TiKV, PostgreSQL single and synchronous HA; 3-node Lagrange, declared equivalent availability/resource scopes, matched-total-budget and native comparisons kept distinct | Admitted only after canonical capacity sufficiency |
| B1 GCP preflight | 7 RF3 data VMs + separate generator, real B1 dataset and placement, low-rate complex graphs, measure actual work and resource closure | Correctness/research, not comparative capacity |
| B2 GCP comparison | 7-node Lagrange vs strong TiDB strategy; then PostgreSQL native/app as appropriate; staged Citus/Yugabyte/Ignite and remaining existing advertised variants if approved | Admitted measured cells only |
| B3 optional scale/RTT/movement | Existing Q6, meaningful working-set/width variants, strong/weak scaling and actual movement under load; 15-node only if specifically approved | Named observed profile only |

Use existing runner/campaign manifest/real product deployers/paired sweep
owners in cloud reproduction guide. No new scripts for improvised partial
runs. Separate setup/formation/load/warmup from measurement and cleanup;
reuse warm fleets where the canonical cohort/reset protocol permits, not
different datasets silently. Validate sample sizes via existing capacity
sufficiency and the actual balanced repetition period described above,
more when required, not a few 100-op smoke
runs presented as capacity. Sustainable correct throughput at same
queue-inclusive SLO/error/retry budget and actual offered load, confidence/
dispersion and all failures/unissued/unresolved. A rates 0.6/2/5/10/20+
and workers 1/2/4/8 as useful diagnostic points (not full Cartesian);
B rates informed by real latency, graph classes and resource utilization,
not fixed 20/50 independent of readiness. TiDB/PG can use optimized native
SQL, indexes, recursive SQL/functions where supported, or fair external
application orchestration; identical logical semantics, no intentionally
weak comparator. Include required control/app/cache roles in total
budget; not force seven DB instances for all systems. Publish equivalent
availability scopes separately.

For each stage print exact frozen plan and conservative whole-topology
cost/VM-hour ceiling, actual region and price source/date, per-role lifetime,
absolute campaign deadline, maximum attempts (zero automatic billable
retry), provider expiry, setup/warmup/drain/cleanup reserves, disk/network/
external role costs, quota and cleanup plan. Prior B estimates P1 $2.13
(8 VM-hours) / P2 $22.64 (96 VM-hours) are obsolete once plan/profile changes (and omit the sweep-rate multiplier);
recompute from the actual manifest, do not reuse old digest or consent. No spending authorization
is inferred from requesting the roadmap. Present a single compact A+B
budget proposal with staged P1 and paired tranches; operator approves
exact plan before any billable provider mutation. Stop early on semantic,
placement, trace, topology, readiness or spend failure; no paid retry
without authority. Verify no remaining scoped VM/disk/firewall resources,
record actual resource usage and billing when available. Run sequential
tranches, not nightly cloud. No entire matrix by default; Q6 stays open
for unapproved/unmeasured rows, no forced wait for 2.0.

## 4. Reader-first GitHub presentation

[Presentation Quest](../../quests/comparative-benchmark-reader-first-publication/quest.json)
belongs to existing comparison epic. Reuse
`raw-observation-campaign-specs.js` and existing comparative/matrix/target
renderers, recompute checker and admission/invalidation chain.
Work on layout with honest empty states in parallel; final figures only
after A2/B2 admission. Look in local Git history before 2026-11-01 for
original visual style (diagrams, high-level comparisons, progressive
disclosure), NOT original numbers or historical claims. Do not restore
invalid SVG series or hardcoded numbers. No new website/framework or
duplicate data model.

Proposed GitHub overview:
1. One short scope/status/date/candidate/versions line, link to methodology.
2. Scenario A headline: sustainable correct tx/s at named SLO, p50/p95
   queue-inclusive (p99 only if qualified), relative throughput and latency
   vs TiDB and PG in comparable admitted cohorts. Mark separate HA/single.
3. Scenario B headline: decisions/s at SLO, queue-inclusive latency,
   measured wire bytes/decision, cost per million correct decisions,
   measured execution depth, partition/node participation and overlap.
   Compare on same graph/working-set/RTT/resource/availability profile.
4. Prominent generated SVG bar/line diagrams, units/legend/alt text;
   GitHub Markdown embeds before long tables, matching HTML view.
   Ratios Lagrange/comparator for throughput and comparator/Lagrange
   for lower-is-better latency/cost, >1 favors Lagrange; label baseline,
   direction, dispersion/uncertainty and actual cohort. For missing/zero/
   invalid/non-comparable values render explicit status, never numeric 0.
   No "speedup" when only smoke, mixed revisions/platform or non-saturated
   capacity bound. No invented measurements or ratio from different
   campaigns. Show honest losses as prominently as wins.
5. Detail links/views: per-transaction/class/graph shape, phase durations,
   setup/formation/loading/warmup/drain, attempts and conflicts/error/
   unissued/unresolved, resource/traffic/cost, deployment topology and
   actual source/run IDs, raw observations and reproducibility. Existing
   complete admission/status matrix and invalidation/forensic history
   remain accessible below/elsewhere. Separate research from comparative
   results; current README short link and accurate evidence scope.

Use single admitted view model for SVG/Markdown/HTML and deterministic
regeneration; no manually edited generated metrics. Existing recompute
gate must prove every derived artifact, missing/incompatible/synthetic
inputs rejected, independent selected-number recomputation. Existing
original raw store/ledger append-only; do not recopy withdrawn history.
If only some rows admitted, headline only those and name limitations.

## 5. Conditional 0.4.3 artifact/release milestone

[Installed artifact journey Quest](../../quests/release-installed-artifact-journey/quest.json)
belongs to apparatus-release-consolidation. It is not a new release system.
Read RELEASE.md and current proof authority/registry workflow. Current
npm package already has a meaningful foreground SQL smoke via installed
tarball; preserve and extend it rather than duplicate. Docker workflow
currently validates --version and label only, so actual public runtime
journey is the gap. It currently mutates npm before building/testing
Docker; retain npm as first *publication mutation* but verify both
candidate artifacts before any registry mutation. Use existing owners,
not another smoke framework/workflow. Do not bypass release proof.

Pre-tag: freeze exact final release candidate and artifact identities;
bump all version authorities and dated CHANGELOG via RELEASE.md. If
benchmarks run before version bump, preserve exact measured source/version
and label pre-release revision; do not relabel as 0.4.3 observation.
If behavior changes after benchmark freeze, rerun affected measurements
or clearly retain earlier source-specific claim. Same release content
identity only by existing owner, not assumed from docs/version-only label.

- Fresh consumer install from actual packed npm tarball in a clean
  temporary project, isolated cache/HOME and fresh storage, no source/
  workspace resolution. Verify public exports/bins, documented startup,
  readiness, actual SQL transaction create/write/read/commit and readback
  after graceful shutdown/restart; supported installed generated WASI
  service build/publish/install/invoke if claimed. Preserve exact version,
  gitHead, integrity and actual outputs; negative controls.
- Build actual production distroless linux/amd64 Docker image pinned to
  candidate, default startup command and nonroot UID10001, documented
  unique host identity, bounded isolated data/network/ports. Check public
  useful SQL/commit/readback and persistent restart (not only /health
  or --version), actual service invocation if claimed; test failures
  for missing packaged files/permissions and incorrect answer. Use
  existing supported external client, no checkout mounted as runtime,
  no unsafe permissions or public admin exposure. Test exact image used
  for promotion; distinct physical RF3 proof stays with original lab/GCP
  evidence, local same-host containers do not substitute. Remove scoped
  resources and verify closure.
- Ensure both built artifacts passed before first public registry mutation.
  Reuse existing release workflow and proof producer; on tagged build
  validate actual bytes to be shipped, no rebuild-without-proof.
  Post-publication pull exact image digest and install exact registry
  package version/integrity from clean environment, rerun useful journey
  and confirm channels/receipt. Preserve original failures if partial.
  No tag movement or re-publishing different bytes under same version.

Obtain applicable exact-candidate publication/corpus and durable release
proof, current publishability/registry credentials/version availability,
and actual release preflight. Use existing local/lab proof route before
any paid release proof; reuse only valid registered receipt. Keep
release-full-v1 semantic contract intact, if strengthened use reviewed
versioned proof owner rather than interpreting earlier receipt as new
claim. Full 0.5/2.0 acceptance is not 0.4.3 condition; this is an honest
alpha patch with bounded improvements, measured comparisons and known
limitations. A valid slower comparison is not release failure by itself.
Report performance/qualification, exact SHA, package and image digests,
tests/remaining limitations and request final explicit operator authority
for annotated v0.4.3 tag and publication channels. User's conditional
release direction is not an instruction to tag an unqualified head.
No release action until these conditions and authority hold. Post-publish
receipt is not earned until actual registry artifact observations pass.

## 6. First report and stop rules

First report: one root and stopped/handed-off other writers, actual merged
baseline and current testing-economy status, B-R1–R4 assignments, real
negative witnesses and preserved Q3 evidence; exact A1 identity repair
and A4 workload decision; no cloud created. Establish genuine measuring
red for each unsealed proposal using existing probe/receipt owners and
healthy controls; before start refine only unsealed records if current
source differs. Independent reviewer attacks authority/evidence, not
routine repeated full suite. Land and publish coherent repairs as they
pass. Present actual B lab evidence and exact frozen A+B spend proposal
before cloud. After admitted measurements, regenerate reader-first pages
and qualify exact release artifacts; report release preflight/approval
request, no premature tag. Stop at concrete blocker rather than extend
scope forever. Keep all original terminal records, existing epic
doneWhen and open A7/Q5/Q6/release obligations separate.
