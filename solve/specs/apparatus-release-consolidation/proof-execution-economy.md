---
audience: development
---

# Proof execution economy — local-agent start here

## 0. Decision and activation

Use the existing [apparatus-release-consolidation epic](../../epics/apparatus-release-consolidation.md).
This is a bounded work package, not a new governance epic, new proof service,
new gate, or instruction to bypass the current publisher. Preserve the
September 13 no-new-scripts/workflows decision and the superseded
`test-file-content-receipts` disposition. The old general-purpose per-file
cache is not revived. The user wants less repeated testing while maintaining
or improving confidence; actual product defects must still be found.

**Begin only after the current Scenario A publication attempt is finished
and the integration owner has a clean stable base.** Do not alter the
proof machinery beneath an in-flight publisher. No GCP provisioning.
Reconcile current HEAD against this read-only planning baseline
`8ff84869eb400adee9b4cfe412333b767f150579`; work may already have changed. Read AGENTS.md, rules.md,
router.md, solver-quests.md, active operation-integrity current-work,
the apparatus epic and the existing proof owners. Run `node scripts/solve.js board`.
Record the actual rule-set revision and source. No need to reread the entire
historical corpus. Use existing tools index and supported commands.

## 1. Adversarial diagnosis (source-inspected, not executed)

| Observed seam at planning base | Threat / waste |
| --- | --- |
| `scripts/solve/commands.js`: land -> staticQualityProblems -> proveLanding -> runStagedPreCommitCheck | Six staged JS checks overlap: ESLint, literals, decision boundaries, ambient intrinsics, silent catch, navigability. Consolidate at one owner; global and per-file checks are not automatically equivalent. |
| `recordLandProofReceipt` reads `test-output/proof-scope.json` planned paths after npm test or safety-pregate fallback | Scope is written before tests execute. Stale scope, refused selection, early exit, zero assertions, failed/truncated run can be mistaken for completed work. Common-dir `lagrange-land-proof.json` overwrites previous receipt. |
| `readVerifiedLandProof` checks commit, base and nonempty array | Not actual validated execution, producer/environment or proof-input binding. Strict SHA/base also loses reuse after a bookkeeping commit or a later landing. |
| Solver proof executes staged bytes before terminal log appended to landing commit | Do not stamp a staged report as exact clean committed proof. Log/HEAD/history may themselves be observed. |
| `reportedGateRun` plans all owed tests while runClassifiedCone/runFullCorpus may skip land-proved files | Missing executed sections for reused files; current report validator rejects unexecuted planned files, so do not claim a whole-corpus receipt from a green exit alone. |
| `test/shards/safety-spine.json`: 32 files, unconditionally unioned by select-change-tests | Repeated across land/publish/CI. Do not remove mandatory selection; first dedup identical invocations within one actual proof and keep fresh independent CI. |
| `test/manifests/proof-obligations.json`: 34 obligations, 23 static audits, all 34 include scripts/**, 3 wholeTree | Overbroad triggering but narrower declarations can miss actual reads. Only narrow after executable dependency coverage, including non-import observations. |
| pre-push + CI structural checks + repository-health metric/inventory producers | Identical computation may occur more than once. Existing single-metric-production Quest owns it; measurements must distinguish distinct substrates and different proof semantics. |
| Quest evidence harness launches a command per receipt | Identical invocations may repeat; different subtest patterns are distinct assertions. Never combine unrelated process-global tests for speed. |

These are code findings and hypotheses, not measured current durations.
The earlier September review measured duplicate work and explicitly rejected
universal content-keyed skipping; honor the decision. Current execution
reports are producer evidence, not signed independent attestations.
Do not infer malicious protection from a file hash. Trust and custody
remain with existing runner/reviewer/proof-authority boundaries.

## 2. First actions: read-only census, then smallest safe repair

First report, before implementation: actual clean base and current board,
whether the last publication passed, actual measured gates and invocation
counts from retained local `test-output/push-gate/<sha>/`, existing
execution reports and logs, candidate/base and runner identity; name
the first concrete integrity witness. Use existing report machinery
and ordinary source reads; no new measurement service. If prior logs
are missing, report unavailable and measure a small bounded local example
rather than invent a baseline. No full corpus solely to measure its cost.

Select representative cases from actual recent history: one JS-only repair
with unchanged owner contract, one test/fixture edit, one evidence/doc-only
change, one two-Quest composed candidate, one failed publication retry,
one proof-machinery/dependency change that must widen. Freeze the exact
base, candidate, test selection, machine/runner, env and retry policy
for a before/after comparison. Count actual subprocess/test-file execution,
unique invocation identities, repeated equivalent obligations,
elapsed time and CPU where available, metadata regeneration, selected
vs completed vs reused vs unexecuted, new failures caught at each layer.
Different runner, parameters, assertion set, input or freshness need is
not an avoidable duplicate. Measure same-run static duplication with
existing tests/spawn seams; measure real local executions where needed,
not solely mock counts. Retain first failed evidence. Record baseline and
comparison in existing Quest attempts/reports, not another ledger.

Work in this order; scope investigations may run in parallel, never two
writers on the same commands/report/selector/manifest interaction.

| Unit | Depends on | Completion |
| --- | --- | --- |
| [T1 candidate-review-evidence-binding](../../quests/candidate-review-evidence-binding/quest.json) | Current publication finished; actual negative witness | Unsafe reuse refused, exact executed proof and review binding or unsafe optimization removed |
| [T2 landing-static-check-deduplication](../../quests/landing-static-check-deduplication/quest.json) | T1 owner handshake; staged census | One canonical execution of overlapping staged checks, same negative coverage |
| [T3 single-metric-production](../../quests/single-metric-production/quest.json) | Existing sealed Quest, reconcile actual probe and candidate; coordinate T2/T4 | Existing duplicate_metric_productions budget row zero; report consumers verify binding |
| [T4 publication-proof-exact-candidate-continuation](../../quests/publication-proof-exact-candidate-continuation/quest.json) | T1, T2; T3 handoff | No duplicate equivalent obligation in same plan; validated exact-candidate continuation, no false green |
| [T5 proof-obligation-input-precision](../../quests/proof-obligation-input-precision/quest.json) | T1–T4 selected repairs and measured cost; preserve scope | Narrow only proven inputs, safe end-to-end selector, compact workflow guidance and actual savings |

T1 activates the already-listed WF1 prospective Quest slot; it was not
an existing sealed record at planning base. T3 is already sealed at
`a2b5c32459e9f929a1a8f61d8523c732f407aa76` and open at inspection.
Do not create a replacement or edit its statement/doneWhen/constraints.
Its scope is single production of six whole-tree metrics, not general
review/receipt changes. `workflow-budget` remains its own prospective
slot and original workflow-size/status obligations; do not pretend
this work closes it. Keep prior terminal `proof-authority-integrity`,
`gate-work-consolidation`, `land-proves-the-quest-delta`,
`land-retry-parity`, `test-file-content-receipts` history unchanged.
Existing `retry-outcome-release-acceptance` owns prospective stronger
release retry semantics; do not change that policy here.

## 3. Safety contract: preserve what matters, avoid a generic cache

T1 is integrity before optimization. The already-existing
`scripts/test-execution-report.js` owns executed report shape and validation;
`scripts/proof-authority.js` owns reusable registered contracts.
`scripts/checks/change-selection.js` and the observation/impact graph own
proof selection. Do not establish new independent digest/receipt semantics
in Solver or CI. Plan identity is not executed scope. Candidate SHA,
staged tree, base, selector/plan, runner, actual invocation and outcome
are distinct facts; bind actual dependencies, fixtures, relevant configuration,
Node/toolchain/platform/arch and env vector as required by the claim.
Use existing record and custody owners; a missing/invalid report yields no
reuse. A run's actual file results, nonzero assertions, complete sections,
exit status, retry history and candidate must match; verify required scope
from the actual selector, never the producer's supplied subset alone.

At landing distinguish what was staged, what was executed, and the final
commit including terminal history. Test can inspect git HEAD, log, tree,
generated material or spawned commands. Do not blanket-exclude solve/,
docs/ or generated paths. Existing exact-SHA report validator must not
be bypassed by editing recorded checkout identity. If the current owner
cannot establish explicit applicability, do not claim committed proof
from a staged run; run owed publication proof. Retain exact stage evidence
for repair closure. If safe reuse requires disproportionate machinery,
delete the existing unsafe land-list optimization, measure the cost and
retain independent publication gate. Prefer simpler correctness.

T4 initially allows only validated same-immutable-candidate continuation
within the same authorized execution context. Distinguish:
- Same proof invocation has duplicate obligation (same actual command,
  assertions, inputs, execution conditions): coalesce.
- Same candidate previously executed a completed obligation, with valid
  report and no invalidating later result: consume through existing owner,
  run outstanding work. Failed run's incomplete sections never count.
- New candidate, changed base/plan/dependency/runner/env, observed file
  or unknown identity: replan and run needed proof. Existing registered
  release-content identity may be used exactly as its contract permits,
  never to infer corpus-full-v1 or a narrower test claim.
- Current credentials, thermal/load/resource condition, actual service
  availability, physical failure/soak/performance and statistical sample:
  always respect freshness and original evidence ceilings.
- Independent CI context remains an independent producer. No local
  green receipt substitutes for a required hosted/authorized CI run.
  No unconditional skip variable or direct GitHub merge.

A later green at the same SHA does not erase a prior failure. Preserve
all attempts and established retry-qualified outcome; unexplained
correctness failure remains red under applicable contract. Apply existing
retry acceptance, not a new rule invented to make a run green. Fresh
failure evidence invalidates reuse of the affected obligation. If partial
continuation cannot be bound safely, run the necessary proof again.

No cross-commit per-file memoization in this programme. Potential
reuse across compositions/documentation changes is a later bounded
design decision only if measured savings warrant it and a specific
proof contract establishes complete applicability (including negative
observations). Do not use complement of selected tests as proof of
non-interference, even when import graph is unchanged. Earlier
`test-file-content-receipts` remains superseded. Prefer small publications
and elimination of duplicate invocations, not a generic skip engine.

## 4. Falsification matrix (real owner boundary, healthy control)

Each case must drive the actual producer/consumer/runner/selector
under test. Use existing tests and fixture seams, extend them rather
than add scripts or another workflow. Existing proof machinery changes
require its applicable full-corpus proof before publication.

| Attack | Required result |
| --- | --- |
| Planned scope file exists, but test did not execute | No reusable coverage; owed test executes or typed refusal |
| Earlier scope file survives refusal, safety-pregate-only or crash | No stale promotion; record actual executed subset |
| Failed, zero-assertion, missing end, duplicate/conflicting results | Refused by existing report validator; no synthetic pass |
| Previously green test now fails, retry passes or is incomplete | Original failure retained; qualified/failed/incomplete by contract |
| Staged tree differs from final commit in log, source or generated input | No claimed exact committed execution absent authorized applicability |
| Same filename, different subtest filter, test bytes, base, environment or dependencies | Distinct obligation or invalidated evidence |
| Other worktree concurrent receipt, wrong producer, tampered/missing report | No reuse; no mutation of another invocation's evidence |
| Composed changes in coupled owners, dynamically read fixture, directory, spawn or environment | Affected tests/audits selected or conservative widening |
| Changed/removed/renamed test or fixture; checker reads a previously undeclared input | Narrow plan rejects or selects actual observer; compare broad oracle |
| Changed selector, hook, manifest, runner, lockfile/dependency graph | Existing full-corpus trigger/refusal remains; no self-exemption |
| Mutation after staged static check / before commit, generated metadata drift | Landing or publication refuses; rerun affected proof |
| Real regression in safety spine / core authority test | Detected at required boundary; spine unchanged |
| Freshness-bound physical/operational check or CI trust-domain change | No local historical result treated as new observation |
| Honest complete identical proof in authorized context | Reuse only actual valid covered obligation; run remainder; original provenance retained |

Prove old path fails at least one of these where claimed, new path catches it,
and a genuinely valid control is admitted. Don't use missing code or an
unconditional failed command as the measuring red. The test corpus must
remain green for completed repair semantics; unfinished Quest proof remains
red/non-measuring honestly outside ordinary tests, not weakened.

## 5. Economics and steering (small, measured, reversible)

Goal: zero duplicate equivalent staged checks within one landing, zero
unvalidated reused obligations, existing T3 metric row zero; quantify
wall time, actual invocations and defect detection on before/after cases.
Proposed research target >=30% less repeated equivalent execution for
representative small-change lifecycle and >=25% shorter repeat-publication
case if enough duplicate work exists. These are goals, not mandatory
sealed performance thresholds or permission to reduce coverage. If no
measured benefit, delete unnecessary mechanism / stop expansion.
Do not raise any code-size, workflow, test-safety or complexity budget.

Use existing `test/manifests/proof-obligations.json` and checker dependencies
to establish complete declarations at the owning boundary. Do not narrow
all 34 at once. Start with one or two high-cost conservative inputs, use
adversarial tests and shadow broad comparison, then extend only as justified.
True whole-tree checks remain whole-tree. Preserve safety spine, impact
contracts, generated taxonomy checks and fail-closed widening. Remove
genuinely duplicate computation within a stage by consuming same verified
report; do not conflate pre-commit scoped checks with whole-tree ratchets.
Keep CI actual independent coverage and current proof canary/release
contracts; consolidate repeated metric generation only where producer/
consumer binding and environment prove it lawful. No new CI workflow.

Policy changes belong in existing workflow and runbook, not another
steering file: author smallest discriminating proof; reviewer inspects
candidate and actual evidence plus adversarial and missing cases; do not
automatically rerun all author tests. Current review remains independent
and content-bound. Landing proves bounded delta plus applicable required
coverage; publication proves composed branch and outstanding obligations.
Freeze publication candidate, repair actual blocker only, publish smaller
coherent batches. No blanket full-corpus/manual global-audit invocation
after every edit, no extra ceremony. Existing direct-change route stays
available for known local defect under unchanged contract; no Quest merely
to justify simple correction. Existing exact-candidate gates remain
until an actual reviewed replacement satisfies identical obligations.

## 6. Solve handoff and completion

All four new records (one activates WF1) are unsealed proposals. T3 reuses
the existing sealed record. For each new behavioral unit record exact
assignment, producer/consumer symbols, identity/generation, ordering,
typed unavailable, durable/retained obligations, wake/cleanup and
independent design review as required. Use existing test-receipt harness
and existing witness tests; no new executable evidence script: if the
existing supported receipt owner cannot generate a valid required receipt
without one, choose an equivalent genuine read-only probe before sealing
with owner review, not a fake receipt or new bypass. Before `start`
establish a genuine measured red. `node scripts/solve.js probe --id <id>`
does not execute tests. `land` uses current proof and review authority.
Preserve existing epic doneWhen/budget and all old seals. Do not claim the
entire apparatus epic solved after these units.

Publish T1 integrity repair promptly once reviewed and current gates pass;
T2 and T3 separately where scope allows. Do not queue all changes until
the full programme is complete. T4 and T5 are gated by actual benefit and
integrity, not mandatory speculative construction. First report: current
base, actual duplicate census, earliest reproduced proof-integrity defect,
assigned paths, existing single-metric-production probe and retained
falsifiers, next minimal repair. When completed, report before/after
execution counts, wall time, all refusals caught and proof owners,
net changed lines/new scripts/workflows (target zero added scripts and
workflows), exact published SHA, remaining work. No cloud expenditure.
