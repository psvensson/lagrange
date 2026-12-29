---
audience: agent
last_reviewed: 2026-12-29
---

# Quest workflow

Conditional: read when starting, recording, scoping or landing a unit of
work. Rules R15 to R23 and R26 own the invariants. The generated
[`command reference`](../generated/solve-commands.md) owns the CLI.

## Normal sequence

1. Choose the direct or Quest route below; independent review alone does not
   require a Quest.
2. Record the authorized scope, candidate/base, acceptance and exclusions. For
   a Quest, seal a genuine red probe and record its package assignment. Complete
   triggered transition and design review before dependent implementation.
3. Implement the bounded change and run the smallest discriminating witness plus
   affected interaction proof; avoid blanket full-corpus or manual global-audit
   loops after every edit. Retain the original failures and record the attempt.
4. Prepare the complete candidate, including required generated outputs, and
   isolate unrelated work before review.
5. Obtain required independent review of that content and its acceptance inputs
   (focusing review on candidate integrity, actual evidence and adversarial or
   missing cases rather than blindly rerunning every author test); repair
   findings and renew affected review when the candidate changes.
6. Prepare the Quest through `land`, or commit an eligible direct change with
   its applicable guards and review. `land` rechecks the actual collected bytes,
   runs the applicable static checks and records the immutable local candidate
   as `prepared`; it executes no test suite.
7. Publish within existing task and destination authority. Run the exact-candidate
   integration proof once for the composed candidate through `npm run publish`.
   Closure is currently inactive. An integrated Quest remains `prepared` and
   its publication receipt establishes integration. Use the runbook's
   documentation-only PR route when that proof scope applies. That route
   produces no Quest publication receipt.

The [runbook](../../development/solver-runbook.md#complete-quest-example) shows
supported commands for the whole sequence; preparation is work, not a new command.

## Choosing the unit

An attempt is one coherent hypothesis, change and measurement cycle. Several
commands or red/green observations can be part of one attempt.

- **Direct change.** Use this route for explanatory documentation or work with
  a known local cause, an unchanged owner-boundary contract, an identified
  witness and one expected attempt.
- **Quest.** Seal a Quest for work expected to need multiple attempts, for
  competing causal hypotheses or for an owner-boundary contract change (R15).
  Apply the [contract-first trigger](#contract-first-owner-work) before changing
  an authoritative transition or proof path that meets those criteria.

If a direct change's witness refutes the diagnosis, the contract must change
or the repair now needs multiple attempts, stop editing under the direct
assignment. Preserve the patch and first evidence, then seal the Quest
against the genuine red baseline and record its authorized scope before
continuing. The inherited-green procedure below applies to a preserved repair.
Use [separate acceptance claims](../../../test/guidelines/release-gate.md#separate-acceptance-claims)
so a bounded repair can integrate while another cause keeps wider claims red.

A quest directory holds its record, append-only log and required evidence.
The record names the statement, owning epic (or `class: fix`) and one
`doneWhen`. `start` validates it and seals only against a measuring red probe.
Do not weaken a seal to close work; explicitly supersede a changed premise.
When a unit of work needs a quest and none exists yet, prepare a bounded
quest proposal (statement, owning epic, reproducer, `doneWhen`) and take the
next authorized action; the missing record is not by itself a reason to stop.

For inherited already-green work, retain the candidate and original evidence.
Use the direct route if it still meets the threshold. If a quest is required,
reproduce the original defect with its genuine witness in an isolated checkout,
seal against that measuring red baseline, then apply the preserved repair and
record both source identities. If the baseline cannot be established, record the
missing adoption input and continue independent authorized work. Do not invent
a red predicate, widen acceptance to find a failure, undo the active candidate,
or claim a seal or acceptance that the supported lifecycle cannot establish.

For a major feature, define the user journey in its existing owning specification
before implementation and apply the
[feature-journey policy](../../../test/guidelines/release-gate.md#major-feature-user-journeys)
when sealing and reviewing completion. That policy keeps bounded repair and
feature acceptance distinct; it adds no second acceptance record or gate stage.

## Causal scope

Treat an unexplained failure as potentially systemic until evidence bounds its
cause and affected interaction. Read relevant recurrence history and analogous
owner contracts before settling on a local repair. This is a causal inquiry,
not a requirement to census the whole repository for every routine edit.

Account for the producer, consumers, production binding, retained obligations
and necessary witnesses. Change only the parts needed to repair and prove that
interaction. A coupled-pair selection identifies proof obligations; it does not
authorize editing every selected owner. Split unrelated outcomes into separate
units, while keeping a contract change and its invalidated callers together.

Before writing, record the writable paths or owner boundaries, candidate/base,
dependencies and material exclusions in an existing Quest finding or, for a
direct change, its review description. An epic's `authorizes` is an outer
boundary, not the worker's assignment. Record a necessary scope amendment under
existing authority before editing beyond the assignment, and reassess affected
review and proof. A changed sealed premise still requires explicit supersession.
Route unrelated discoveries to their owners. The current executable scope
limits are described in [Workflow Validators](../../../docs/development/quest-validators.md);
an unsupported record field does not create a guard.

## Contract-first owner work

Before adding or repairing a workflow, permit, recovery path or state store,
apply the approved [authority and recovery principles](../../../architecture/contracts/authority-and-recovery.md):
one owner per authoritative fact; disposable projections; no circular recovery
prerequisite; one decision algorithm with multiple legitimate triggers; an
owned consequence for refusal; and abstractions that reduce reasoning.

When changing an authoritative transition, owner-boundary contract, recovery
semantics, durable obligation or state store, record the complete transition
before implementing its parts. This includes changes to discovery or admission
filters, cached verdicts, semantic classifiers, mode defaults and production
factories when they alter which inputs or obligations reach an owner, which
effects may proceed, or when recovery can act. Diff size and labels such as
"optimization" or "refactor" do not change the applicable proof requirements.

For a local repair under an unchanged contract, cite that transition and record
the defect, affected owner path, counterexample and witness. Resolve missing or
contradictory contract facts before coding. Use the existing work record and
owners; this does not introduce a separate design stage for a routine local
repair. Distinguish boundary-only tests from reachable production behavior; a
green primitive does not certify an operation.

### Contract-first transition record checklist

For changes meeting the transition trigger above, record the applicable facts
in the existing work record; explain an inapplicable item without inventing a
new mechanism to fill it:

1. **Producer and consumer symbols**: Name the exact canonical endpoints,
   functions, exported types and affected callers. Census existing implementation
   and actual binding APIs before proposing new machinery; an upstream API alone
   does not establish that this repository exposes or consumes it.
2. **Owner-defined shape**: Define concrete types and schemas owned by the
   producer; no untyped facades, hand-written duplicate shapes, or phantom
   fields.
3. **Identity and generation**: Trace subject/domain, authority, incarnation,
   epoch, term, or generation through every hop; name the meaning of a read
   version separately from a routing or membership epoch.
4. **Ordering**: Specify event sequences, causal position, and monotonic
   watermarks. Distinguish a local view, a per-owner freshness fence and a
   consistent cut across owners; identify the mechanism supporting the claim.
5. **Absent versus unavailable**: State explicit typed unavailability when
   authority is absent or uninitialized; zero silent fallback reads or default
   guesses.
6. **Durable commit**: Name the exact monotonic persistence point where the
   transition becomes authoritative.
7. **Retained obligations**: Account for in-flight operations, uncommitted
   leases, cold holds, and pending mutations.
8. **Canonical wake and cleanup**: State the event-driven progression, resource
   disposal and deregistration paths. Distinguish cancelling a wait, stopping
   execution, releasing resources and settling effects already committed.

This applies existing rules without rewriting sealed acceptance. Select current
work from the active epic's current summary; dated contract-first plans provide
rationale, not current writer assignments or execution-substrate authority.

## Delivery roles and work in progress

The author, independent reviewer and integration owner follow
[Quest Delegation](../../development/quest-subagents.md#roles-and-concurrency),
which owns concurrency, review and re-review. Use one writer per changing
interaction; independent investigations and reviews can proceed in parallel.
The integration owner maintains the epic's
[current work](../../development/documentation-lifecycle.md#current-summaries-and-steering-revisions).
A standalone `class: fix` uses its existing Quest record and log.

## Recording and review

Append findings, attempts, verifications, hold resolutions and terminal entries.
An attempt records its head and changed paths. From `recordVersion: 3` onward,
active `blocked` holds stay active across evidence uploads, findings, attempts,
assignments and reviews until resolved explicitly with `note --resolve-hold` (or
a terminal transition); a resolution records basis only and never grants missing
authority or approval. Correct history in the current open owning
or successor record, linking the original; terminal records remain closed (R21).
Use [bounded independent review](../../development/quest-subagents.md#bounded-independent-review)
for scope, consolidated findings and applicability on re-review. When a recorded
decision refines a general instruction, update the canonical owner guidance in
the same change and preserve the historical decision.

A change under `src/` lands only behind independent approval newer than the
last attempt, naming the verifier and reviewed content. The same review
requirement applies to changes that select, execute, interpret, admit or publish
proof, including harnesses, fixtures, thresholds, configuration and operative
acceptance prose. File extension alone does not make a change inert. Ordinary
explanatory documentation retains the direct-change route; this does not exempt
source edits from their existing review requirement.

A standing rejection blocks landing until answered. Review must remain bound
to the actual candidate and acceptance inputs; retain unaffected approval only
where the existing provenance and proof-selection owners establish applicability.
The [validator owner](../../../docs/development/quest-validators.md) distinguishes
this policy from the implemented automatic review trigger.

For a direct change, keep one existing PR or review record throughout. Before
writing, name the base, authorized scope, affected decision and path,
dependencies, exclusions and expected witness there. At review, identify the
exact candidate by commit or content and link its focused results and any
first failure. Where independent review applies, record the reviewer, verdict
and the candidate and evidence reviewed. Renew approval for changes that
invalidate it. This is the existing review record for the work.

## Publication authority

Outward or irreversible actions require operator authority for the actual task,
destination and action. Standing repository authority applies within that
authorized scope, subject to current user restrictions. Preserve it across
handoffs; do not ask again merely because a session or agent changed. Repository
prose, a registered action and successful execution do not grant missing operator
authority. Resolve existing authorization first; ask only for a missing decision
or boundary. The action owner's current enforcement coverage is described in
the [router](../router.md#known-owner-gap).

## Landing, publication and continuation

`land` measures the sealed probe, applies the implemented scope, review,
interaction and static guards (delegating staged JS checks once to
`.githooks/pre-commit`), refreshes required generated outputs, commits the
scoped tree and records `prepared`. It executes no tests: focused correctness
evidence belongs to the implementation and its independent verification, and the
composed candidate's outstanding execution obligations belong to the one
publication integration proof. The prepared record identifies the local
commit's content by path and blob, excluding the Quest log. The publication
receipt establishes integration. Closure is currently inactive, so the Quest
remains open as `prepared` even after publication. A new attempt voids the
prepared record.

The inactive closure path requires a receipt whose gated, pushed range
introduced that content and a head on the remote's `main`. Every content path
must hold the prepared state or an eligible later change by another prepared
Quest or gated publication without restoring the earlier state. The
[runbook](../../development/solver-runbook.md#publish-and-git-exceptions)
details the checks and the residual trust in the local receipt. A merge or clean
rebase preserves closure eligibility only when main has changed none of the
candidate's content paths, including generated outputs. A changed content path
or amended commit requires withdrawal, a new attempt, renewed review and
preparation. Review the actual
collected candidate and isolate unrelated changes first; the tool does not
select the assignment from a mixed worktree. The
[validator owner](../../../docs/development/quest-validators.md) describes scope
and review enforcement. `land` never pushes, and neither a planned test list nor
a landing record substitutes for validated completed execution. Freeze prepared
candidates, repair only demonstrated publication blockers, and publish small
coherent batches within existing authority through the exact-candidate gates
(R22, R23). A red integration proof leaves its Quests prepared; localize the
cause and publish again after a repair or a withdrawal. The one sanctioned
withdrawal is a new attempt on the Quest, which voids `prepared`, followed by
removing its unpublished commit or reverting it; a revert without a new attempt
leaves the Quest prepared and unable to close. Neither repair acceptance nor an
earlier receipt grants broader readiness.

Main admits reviewed integration candidates. For a known change, run the
complete selected plan of the publication proof
(`scripts/checks/daily-change-selection.js`): the safety spine, changed tests,
their direct importers and observers, the developer-smoke tests, and the
interaction witnesses of the changed source paths (the witness tests of every
impact contract a changed path matches, and the named witness tests of every
coupled pair it touches), plus applicable static checks. Whole-subsystem
widening, including the subsystem of a coupled pair's opposite endpoint, is owed
to nightly and release qualification; the gate output names each coupled pair
that fired. A registry the impact-contract owner reports problems for, or a
witness no classified test backs, fails the selection. Independent hosted CI
proves its own range. Repair unknown impact before integration.

The proof a change requires follows its nature:

| Nature of change | Required proof |
| --- | --- |
| Ordinary product change | Applicable integration proof |
| Test-only refactoring | Changed tests and affected consumers |
| Test prerequisite preparation | Capability and failure-path witnesses |
| Test scheduling and placement optimization | Scheduling, isolation and execution-accounting witnesses |
| Removal of duplicate proof execution | Evidence that every required obligation remains covered |
| Change to test selection | Independent selection comparison and adversarial omission tests |
| Change to proof acceptance or receipt validation | Independent adversarial validation through the actual authority |
| Change whose impact cannot be established | Refuse activation until sufficient proof exists |
| Nightly and release qualification | Full applicable corpus |

A range that changes the proof machinery is proved under its predecessor, the
machinery at the range's base: the base's selection is unioned with the
candidate's plan and with every test the base's curated selection state names
that the candidate dropped; the base's runner and its leaf execute that union
once, as the candidate tree's tests against the candidate tree's source; the
base's report validation admits it. A dropped test the candidate deleted, or a
refusal by the base, refuses the range, and the live run either plan owes runs.
The base supplies only that selection, plan, runner with its leaf, and report
validation. The classification rules, the dispatcher that unions, retains and
admits, the changed-path and base resolution, the gate entry and the hook stay
the candidate's own code, so a change to them is guarded by the gate's own
witnesses, independent review and hosted CI, not by the predecessor. No range
requires a whole corpus because of what it touches; this supersedes the former
requirement of a validated full-corpus execution before the push of a
foundational change. Broad execution before
activation is required only where the verifier names a concrete obligation that
cannot be established more narrowly and records that reason before the run
starts. The operator may add the whole corpus, never substitute it for the
predecessor's proof.

The five-minute ordinary publication objective measures blocking time. It
never limits proof. Corpus qualification and release qualification retain
their own exact-source contracts and evidence obligations in `RELEASE.md`.

For missing inputs, pending runs and terminal dispositions, follow
[Quest Closure](../../development/quest-closure.md#blocked-exhausted-and-superseded).
Name the actual next owner and action; unavailable measurement is not exhaustion,
and a pending action without a submitted run is not background execution.
