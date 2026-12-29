---
audience: development
---

# Solver Operator Runbook

Example-oriented operator aid for landing, publishing and repairing. It defines
no policy and no second boot sequence: the load order is owned by
[`AGENTS.md`](../../AGENTS.md), the binding workflow by
[`solver-quests.md`](../steering/workflow-guidelines/solver-quests.md), and the
generated CLI reference by
[`solve-commands.md`](../steering/generated/solve-commands.md).

## Check the checkout and assignment

Identify the working tree, its HEAD and the current remote main before
selecting a base or trusting an old handoff.

```sh
git status --short --branch --untracked-files=normal
git rev-parse --show-toplevel HEAD
git ls-remote --exit-code origin refs/heads/main
git rev-parse --verify refs/remotes/origin/main
```

If the remote and local main SHAs differ, fetch with `git fetch origin main`
and check the intended base again. If the remote is unavailable, record the last
known SHA and limit your claim to that baseline. For a known base, compare
`git log --oneline "$base"..HEAD` and `git diff --name-status "$base"..HEAD`
with the intended stack. Read the local [rule-set revision](../steering/rule-set.json)
and reconcile the relevant owners with the chosen base if their instructions
changed. Use an isolated worktree for new work when a checkout contains other
work. Preserve the inherited candidate and existing changes while reconciling.

For a Quest, read its `quest.json`, latest entries in `log.ndjson` and the
owning epic's `#current-work` when it has an epic. Verify the last assignment,
writer, writable paths and expected base against the actual candidate. If
work may overlap, use `git worktree list` and the relevant branch and worktree
status to check, then confirm unresolved ownership with the integration
owner before editing that interaction. For a direct change, use the
[existing review record](../steering/workflow-guidelines/solver-quests.md#recording-and-review)
for the same bounded scope and base. The board helps locate records.

To inspect one named Quest directly without scanning unrelated Quests (latest
assignment scope, recorded base, status, last recorded date, recorded attempt
and review applicability, and any hold), or obtain a bounded fresh-agent
resumption view or committed-only handoff JSON snapshot:

```sh
node scripts/solve.js board --id <quest>
node scripts/solve.js board --id <quest> --json
node scripts/solve.js board --id <quest> --resume
node scripts/solve.js board --id <quest> --resume --json
node scripts/solve.js board --id <quest> --handoff --json
```

`board --id <quest> --resume` stays read-only and bounded, separates original
evidence from recorded prose claims, extracts only the owning epic's current
section (reporting dated or absent anchors honestly), and labels negative
findings conservatively so a fresh agent avoids repeating a disproved experiment
on unchanged inputs while revisiting it after relevant inputs change.
`board --id <quest> --handoff --json` reads only committed Git blobs at one
captured commit revision (excluding dirty working-tree state), emits the exact
10-key `lagrange-quest-handoff/v1` snapshot (maximum 4,096 UTF-8 bytes), and
always reports `publication: "unassessed"`.

## Test a change and publish safely

Keep coupled changes and their tests together. A push proves the entire
unpublished range. If the runner needs a repair, prove a small range against
its predecessor before stacking dependent work.

| Goal | Shortest useful check |
| --- | --- |
| Run named tests | `npm run test:file -- <file> [file ...]` runs explicit files. Reproduce the first failure with its original inputs, then add affected caller and control witnesses. |
| Preview the effective daily gate | `npm run test:plan` (`--plan-summary`) or `npm run test:plan:json` (`--plan-json`) inspects the clean candidate's exact range, execution route, refusals and obligations without running tests or modifying `proof-scope.json` (pass `-- --base "$base"` or `LAGRANGE_CHECK_BASE="$base"`). |
| Run or preview developer change selection | `npm test` runs the working-tree selection and safety spine (`npm test -- --explain` or `npm test -- --list` previews developer selection without running tests; distinct from `npm run test:plan`). |
| Publish | After required independent review and within destination authority, `npm run publish` runs the exact-candidate gate and pushes if it passes (required for prepared Quests). Use the [reviewed GitHub PR route](#integration-paths-and-documentation-only-publication) when integrating eligible non-Quest changes or docs-only prose. |

Use the [lab locks and thermal controls](home-lab.md#sharing-the-lab-between-agents-and-projects)
for execution. For example, to check worker admission and its caller on an
authorized controller, run the following under its lock. Scope the two
settings to this small diagnostic command only. For broader checks, let
the [lab scheduler](home-lab.md#split-a-run-over-authorized-lab-hosts)
distribute the work.

```sh
LAGRANGE_PLACEMENT=local LAGRANGE_RETRY_FAILED_ONCE=0 npm run test:file -- \
  test/scripts/worker-thermal-supervision.test.js test/scripts/run-test-files.test.js
```

From the clean committed candidate, preview the effective daily gate without
starting tests, mutating `proof-scope.json`, or pushing. The summary checks for
nonignored untracked files as well as tracked changes. In the machine plan,
`range.clean` reflects tracked changes outside `solve/` in the execution
checkout.

```sh
git status --short --branch --untracked-files=normal &&
  changes=$(git status --porcelain --untracked-files=normal) &&
  test -z "$changes" &&
  git fetch origin main &&
  base=$(git rev-parse FETCH_HEAD) &&
  git merge-base --is-ancestor "$base" HEAD &&
  git diff --stat "$base"..HEAD &&
  npm run test:plan -- --base "$base"
```

Use `npm run test:plan:json -- --base "$base"` (or `LAGRANGE_CHECK_BASE="$base"
npm run test:plan:json`) for the same effective plan in automation; both commands
wrap `scripts/checks/push-gate-change-proof.js` (`--plan-summary` / `--plan-json`).
The effective plan includes the predecessor union and retained tests when
required, as well as live and static obligations. `--plan-summary` attributes
the effective selection to its driving paths, observers and obligations so you
can inspect base, head, refusals, execution route and unexpectedly wide
selections before scheduling. The summary lists the selected files' declared
dataset and tool requirements. Host probing and preparation are execution steps.

Keep `npm run test:plan` / `npm run test:plan:json` distinct from `npm test`
(`scripts/select-change-tests.js`, where `--explain` and `--list` preview
developer working-tree selection before the predecessor union). All three
selector entrypoints (`scripts/checks/push-gate-change-proof.js`,
`scripts/select-change-tests.js`, and `scripts/check-fast-static.js`) enforce
fail-closed CLI validation (`scripts/checks/change-selection-cli.js`):
misspelled preview flags (such as `--dry-run` or `--plan`), unknown switches,
missing flag values, positional arguments, and conflicting mode flags exit `1`
before running git, running tests, or modifying `proof-scope.json`. On
`push-gate-change-proof.js`, `--explain` also exits `1` on refusal (never `0`).
Both previews describe planned work; the publisher resolves the real remote base
again and runs the complete gate once on the exact candidate.

A dirty candidate or a non-ancestor base needs reconciliation before preview.
If a fresh checkout reports a missing import graph, run
`node scripts/generate-global-owner-debt-inventory.js --refresh-import-graph-only`
under the controller lock. Check for tracked drift before repeating the
preview. A changed seal requires investigation and review.

**If execution stalls or fails**, identify the last stage in the publisher
log. A quiet test stage captures output per command. Check
`node scripts/lab.js fleet` and locate the matching HEAD under
`test-output/publish-worktrees/`. Inside that temporary checkout,
`test-output/reports/test-results.ndjson` can show local progress.
Nested tests can add rows. Check the planned files and attempts in
`test-output/reports/execution-report.json` for the matching candidate.
The publisher removes the checkout on exit. For a failed gate,
preserve `test-output/push-gate/<sha>/` before another attempt can
replace it. Inspect the first failed command and both output streams.
Separate failures from missing verdicts. A passed retry cannot clear a
demonstrated safety failure. Follow [proof custody](home-lab.md#proof-coordination-and-custody)
and the [continuation rules](#publication-and-continuation) before resuming.
Predecessor execution does not resume a partial union through
`--rerun-outstanding`.

Record the base, head, first failure or receipt, hosted gate result and
remaining work. If the remote advanced before a push, reconcile in the
candidate worktree, check affected review and proof again, and let the publisher
resolve the updated range. Scope and seal refusals follow
[When Landing Refuses](#when-landing-refuses). A focused pass, a push to main and
release qualification are [separate claims](../../test/guidelines/release-gate.md#separate-acceptance-claims).

## Complete Quest Example

First choose the [direct or Quest route](../steering/workflow-guidelines/solver-quests.md#choosing-the-unit).
Direct work uses its [existing review record](../steering/workflow-guidelines/solver-quests.md#recording-and-review)
and the applicable publication route. The example below shows the Quest path.

Prepare `solve/quests/<id>/quest.json` and a newline-delimited assignment file
containing exact repository-relative paths or directory prefixes ending in `/`,
including generated outputs. Then use the supported commands:

```sh
quest_id='<quest-id>'
paths_file='/path/to/reviewed-paths.txt'
node scripts/solve.js start --id "$quest_id"  # requires a measuring red probe
node scripts/solve.js note --id "$quest_id" --assignment '<bounded scope>' \
  --paths-file "$paths_file" --authority '<existing task/scope authorization>'
```

Implement and measure the bounded change, retain its evidence, and refresh the
required generated outputs with their existing producers (for example,
`npm run steering:generate` for generated steering). Isolate unrelated changes
and record the completed attempt before independent review:

```sh
node scripts/solve.js note --id "$quest_id" --attempt '<change and measurement>'
node scripts/solve.js probe --id "$quest_id"  # measures; submits no test job
```

Have an independent reviewer inspect the complete candidate and acceptance
inputs. Only after that review, record its actual verdict. An approval example is:

```sh
node scripts/solve.js note --id "$quest_id" --verification '<review and evidence>' \
  --verifier 'subagent:<reviewer-id>' --verdict approve
node scripts/solve.js land --id "$quest_id"  # rechecks and commits; records prepared
npm run publish                             # within existing publication authority
# Closure is currently inactive. Keep the publication receipt as evidence that
# the published content integrated. The Quest remains prepared.
```

A repair after review requires a new attempt and affected re-review before
landing. `land` collects all changes and never pushes. The
[validator owner](quest-validators.md#required-conduct-and-executable-coverage)
describes scope and content-binding checks; the
[publication section](#publish-and-git-exceptions) describes the exact-candidate
route and its documentation-only proof scope.

Use the generated [command reference](../steering/generated/solve-commands.md)
for every supported `note` disposition and flag. `board` projects open work;
`evidence add` verifies custody before recording an upload and preserves any
active `blocked` hold from the prospective `recordVersion: 3` boundary onward.
Resolve an active hold explicitly with `note --id <quest> --resolve-hold <ref>
--explanation "<why>" --basis "<input-or-decision>"` (see
[lifecycle vocabulary](quest-lifecycle.md#current-vocabulary)). Older frontier,
rung, `run`/`step` and generic executor instructions are retired.

## After A Rejection

Use [bounded independent review](quest-subagents.md#bounded-independent-review)
for scope, consolidated findings and applicability on re-review. Record the
actual rejection with `note --verification ... --verdict reject`, answer the
findings, and record the repair with `note --attempt`. A standing rejection
blocks landing; where review is required, obtain current independent approval
after the last attempt. Re-review the repairs and what they invalidate rather
than silently widening acceptance or restarting unaffected review.

## When Landing Refuses

`land` refuses before it commits anything, and the refusal names the guard:

| Refusal | What it means |
| --- | --- |
| `doneWhen is not green` | the sealed probe does not yet measure success |
| `doneWhen differs from the sealed probe` | the acceptance criterion was edited after sealing; it is immutable, so supersede the quest instead |
| assignment or epic scope refusal | record the missing package assignment, isolate unrelated paths or append an authorized amendment within the epic's outer scope; ask only if authority is missing |
| a verification entry is required | source landing lacks the required current independent approval; the note must identify reviewed content and evidence |
| `the newest verification is a rejection` | repair and record a newer attempt first |
| altitude-check budget exceeded | more than three attempts since the last altitude check need a recorded reassessment before landing; this is not a human-approval gate |
| `closure from the publication receipt is not activated; the quest stays prepared until the closure rule is independently approved` | The Quest stays prepared. If publication passed, retain its receipt as evidence of integration. |

None of these is worked around. Each names the thing to fix.

## Deciding Without Asking

Use the [existing delivery roles](quest-subagents.md#roles-and-concurrency) and
[publication authority](../steering/workflow-guidelines/solver-quests.md#publication-authority).
Routine diagnosis, audit repair and authorized landing remain agent decisions.
Resolve existing authority before asking for a missing product/scope decision;
a new session, review rejection or repeated symptom is not itself a user stop.

When an experiment materially falsifies an explanation, record it using existing
finding kinds (`note --id <quest> --finding "<hypothesis, observation,
applicability and conditions for reconsideration>" --kind theory --status
falsified` or `--kind ruled-out`, citing evidence where applicable). Do not
write ceremonial notes for every routine command. When a failure repeats with
unchanged evidence, reassess early rather than waiting for the fourth attempt;
the landing guard's 3-attempt `altitude-check` budget and agent discretion stay
unchanged. Amend a necessary scope under existing authority; explicitly
supersede a changed sealed premise. Route a separate owner defect to its own
unit.

## Repair Acceptance And Current State

Use [Separate Acceptance Claims](../../test/guidelines/release-gate.md#separate-acceptance-claims)
before sealing. A completed repair can integrate while a separately recorded
cause keeps the service milestone red; do not reinterpret a broader seal.
Resume from the epic's [current work](documentation-lifecycle.md#current-summaries-and-steering-revisions),
which links authoritative records and next actions. A standalone `class: fix`
uses its existing Quest record and log, without a new summary epic.

## Commit On Completion

When a unit of work is complete and coherent - a quest terminal, a bug fix, a
docs or tooling change, anything you would report as done - commit it. Do not
leave finished work sitting uncommitted waiting to be asked. Committing
completed work is durably authorised; a never-before-authorised push or publish
is not, and stays an authority boundary under R26.

Scope every commit to the work at hand, never sweeping unrelated dirty worktree
entries. `land` collects staged, unstaged and nonignored untracked paths and
checks the current package assignment plus applicable epic scope. It does not
select the assignment's files out of a mixed worktree. Keep unrelated work
isolated and include required generated outputs in the reviewed assignment.
Ad-hoc commits need the same deliberate scope control.

## Choosing What To Run In Parallel

Follow [Roles And Concurrency](quest-subagents.md#roles-and-concurrency): one
writer per changing interaction, independent investigation/review in parallel,
and serialized dependent integration. Proof can run concurrently only when its
inputs and required capacity are independent. Sequence work sharing mutable
state and prove the composed candidate through its existing gates.

## Proof Cost And Waiting For Capacity

Use the smallest existing proof that discriminates the suspected owner defect,
then the affected interaction proof. Avoid blanket full-corpus or manual
global-audit reruns after every edit. Reviewers should inspect the candidate,
actual evidence, and adversarial or missing cases rather than automatically
rerunning every author test. Reuse accepted evidence only when the existing
selection and receipt rules establish its applicability, including dependencies,
callers, configuration and environment (for example, provenance-bound
`--from-report` metric reports produced earlier in the same stage). A passing
old run, unchanged file name, or planned-test list (`proof-scope.json`) is
insufficient. Freeze the candidate at publication, repair only demonstrated
blockers, and publish small coherent batches instead of queueing an entire
programme on one branch; retain exact-candidate final gates and the milestone's
public scenario checks.

Shared-runner waits are work state, not completion. Record the actual submitted
request or run id, revision, workload, status and owner or mechanism that will
observe completion and resume. If no request was accepted, say "not submitted"
and name the next action. If there is no active continuation, say so. `probe`
reads evidence and cannot submit or resume a run. Do not invent a queue, status
or background supervisor that the current tools do not implement.

When delays recur, retain request, start and finish times from existing run
artifacts and review/integration records. Use those timings to distinguish
waiting for capacity, execution, repeated review and integration delay before
changing scheduling or buying more capacity. Keep this evidence with the
current work rather than creating a second tracking system.

## Authorizing An Outward Action

An action that cannot be taken back, or that leaves this repository, needs the
operator's existing authority under the
[workflow policy](../steering/workflow-guidelines/solver-quests.md#publication-authority).
Standing publication authority applies only to the authorized task and
destination, subject to current user restrictions. Do not ask again for that
same authority or infer it from a successful command.

The action owner checks registered command inputs. The
[known coverage gaps](../steering/router.md#known-owner-gap) remain real:
workflow publication and some Git operations are not automatically guarded.
Their executability is not authorization. Registered inputs include:

| Action | What authorizes it |
| --- | --- |
| publishing a landed head | existing standing authority for this task and destination; the command takes no extra authorization flag |
| pushing onto a red shared branch | `--fixes-red <the head it is red at> --reason "<why>"` |
| routing a push to another runner | the marker in the reviewed head commit *and* `--runner` |
| gating without the dataset | `--allow-missing-data` |
| replacing a published evidence asset | `evidence add --replace`; without it the upload does not clobber |
| publishing the package | `--authorize-version <version>`, which must equal the version about to go out |
| creating cloud hosts | `LAGRANGE_AUTHORIZE_CLOUD_PROJECT=<project>`, which must equal the project being provisioned |

A refusal names what it wanted. Naming the wrong version, the wrong project or
the wrong head is a refusal, not a warning: authorizing one thing never
authorizes another.

## Integration Paths And Documentation-Only Publication

Two integration paths land work on `main`; choose the one that matches the work
unit and proof obligations:

- **Prepared Quest + `npm run publish`**: runs the local exact-candidate
  pre-push gate in a clean detached worktree, pushes fast-forward to
  `origin/main`, and writes a HEAD-bound local publisher receipt under
  `.git/publish-receipts/`. This receipt is required for future Quest closure,
  so always publish a Quest's prepared candidate through `npm run publish`.
- **Reviewed GitHub PR merge**: integrates an exact-tree branch through a
  reviewed pull request verified by hosted `.github/workflows/ci.yml` `gate`
  (`npm run check:daily`). Note that `main` currently has **no active GitHub
  branch-protection required-check rule**, so operators and reviewers must
  explicitly verify that the hosted `ci.yml` `gate` job is green on the exact
  PR head before merging. A GitHub PR merge produces **no** local publisher
  receipt under `.git/publish-receipts/`, does **not** satisfy Quest closure,
  and does **not** mint a `corpus-full-v1` receipt (run
  `npm run publish -- --post-merge <sha>` when corpus proof is required for a
  merged head).

### Documentation-Only Publication

For documentation-only planning, roadmap and policy changes made outside a
Quest, apply the
[documentation-only proof scope](../../test/guidelines/release-gate.md#documentation-only-changes).
Commit the reviewed candidate to a branch and use the reviewed GitHub PR route.
Before merging, verify the actual candidate, applicable documentation, rule-set,
link and generated-consistency checks, required independent review, and a green
hosted `ci.yml` `gate` run on the exact PR head (do not assume branch
protection enforces it automatically). Existing task and destination authority
still governs the action. Record the merged SHA and the actual check outcomes.

The current `npm run publish` still runs the static stages for an inert range.
Use the PR route for the scoped documentation proof. It does not bypass a
required check, authorize a different execution substrate, or create or
transfer a runtime/corpus receipt. Accompanying executable behavior or
acceptance-predicate changes retain their own proof and publication
requirements. A document can have test observers; check the selection with
`npm run test:plan` even when the preview says no live run is due.

## Publish And Git Exceptions

Run the publisher once the complete intended candidate is committed, including
any Quest commits prepared by Solver.

```sh
npm run publish
```

It runs the pre-push gate against the exact committed `HEAD` in a clean temporary
worktree, checks that the gate did not mutate tracked content, pushes without
force, verifies the remote SHA, prints the CI URL when available, and stores a
HEAD-bound receipt below the Git common directory. The gate reads the caller
worktree's `node_modules` and gitignored `data/` through symlinks; publish
prints `publish: linking node_modules -> ..., data -> ...` first and fails fast
when `data/` is absent (a fresh quest worktree: `ln -s <main>/data data`, run
the MovieLens fetch, or pass `--allow-missing-data` deliberately).

If the exact push repairs the current red main, attribute that exception:

```sh
npm run publish -- --fixes-red <origin-main-sha> --reason "<why this fixes red>"
```

Select the authorized execution route before publication under
[home-lab workload policy](home-lab.md#workload-capability-and-continuation).
Independent CI runs on GitHub-hosted machines for PRs and pushes to main.
Only the local controller initiates lab work. A range that changes the proof
machinery is proved under its predecessor by the change proof wherever it runs:
the local exact-head publication gate and hosted `npm run check:daily` each take
the predecessor from their own range's base. For local publication,
`predecessor placement active` means the execution closure matched the
base and the runner can distribute work. A changed execution closure keeps
the base runner local. Ordinary PRs retain independent hosted CI.

### Publication and continuation

After a successful push, the publisher can still record the tested SHA if a
later commit advanced main and the SHA is on its first-parent history. The publication result
continues to report that the tip advanced.

The publisher publishes a fast-forward of origin/main only: when origin/main
has moved, rebase or merge it into the work and publish again. A merge, or a
rebase that leaves each prepared commit's content unchanged, preserves evidence
for future closure only while main has changed none of the candidate's content
paths, including generated outputs. The inactive closure path finds the commit
by recorded content identity. A rebase that changes a prepared commit's content
or an amended commit is a different candidate. Record a new attempt, take that
unpublished commit back out of the stack so its content is a working-tree
change again, renew the affected review and prepare it again. The nightly
formation trend is not on main; it lives on the branch `data/formation-health`
(file `trend.ndjson`), pushed by the workflow, and the probes that read it use
the local `origin/data/formation-health` ref (`npm run health:formation --
--summary --fetch` fetches that one ref first). Direct non-`main` branch pushes are preservation actions: the
hook skips the local proof gate so committed WIP can be retained remotely. That
branch is not Quest-land, merge, release or publication approval.
`LAGRANGE_PUSH_PROVE_BRANCH=1` requests the full branch push gate only where its
execution route is authorized.

The initial main publication gate clears inherited skip and red-main signals.
An explicit `--fixes-red` repair must name the exact red head and a reason.
The red-main guard also checks the existing bounded red acknowledgment. The
publisher marks its second Git hook invocation for the exact SHA it has just
proved. Direct pushes and standalone skip flags still owe the initial gate.
R23 forbids bypassing the gate with Git `--no-verify`.

Whichever path runs the hook, it proves the pushed sha and nothing else: outside
an exact checkout it materialises the first pushed local sha once into a
throwaway worktree under `test-output/push-gate-worktrees/` (workspace
injections declared, the pushed ref lines forwarded) and re-runs every stage
there; an uncommitted edit in the working tree is invisible to the gate, and a
stage that mutates the checkout refuses the push. A manual invocation gates
`HEAD`. The stages and the tree each reads are declared in
`test/manifests/pre-push-stages.json`; the selection also widens to every test
that observes a changed path without importing it (a fixture read through fs,
a listed directory, a spawned script), from the observation census in
`test/shards/subsystem-classes.json`, and refuses when that census has drifted
(`node scripts/generate-test-subsystem-classes.js` regenerates it).

WIP preservation never supplies missing pre-commit, review or publication
evidence. Before accepted integration, satisfy the applicable guards on the
actual candidate; skipping a gate to obtain a green state is what R23 forbids.

The pre-push hook is fast-fail ordered: unused files, tracked-file lint,
the whole-tree file-size ratchet and benchmark guards, cycles, unused exports,
then the test stage
(`npm run test:static:from-reports` in CI and `audit:file-size:from-report` in
`test:static:postpush` consume provenance-bound reports produced earlier in the
same stage rather than recomputing them, while `solve land` delegates staged JS
checks once to `.githooks/pre-commit` with `LAGRANGE_SKIP_PRECOMMIT` refused
under `SOLVER_AUTHORIZED=1`):
the focused contracts and audits, and last the change proof - the Tier 1 daily
proof of `scripts/checks/push-gate-change-proof.js` that hosted CI also runs as
`npm run check:daily`, fed the remote sha of main as its base. A range that
changes a path in `PROOF_MACHINERY_RULES` is proved under its predecessor
(`scripts/checks/proof-machinery.js`): the base's selection, runner and report
validation over the candidate's checkout, never an automatic whole corpus. An
explicit `LAGRANGE_PUSH_FULL_CORPUS=1` adds the whole corpus. Every file in a known plan runs regardless of
its size or duration. The stage prints its decision and reasons. Unknown impact refuses integration
until the selector can establish scope. The ordinary change proof,
whole corpus and detached local corpus (`--post-merge`) use continuation under the Git common directory
(`lagrange-corpus-continuation/<sha>-<key>`, the key binding the environment and
the planned files): the runner appends each file's verdict as it settles (and again with all
attempts after each in-run retry, relayed across placed lab shards too), so a
killed run keeps what it had proved and its spent retry budget. The next execution of the same key re-runs
only the outstanding files (failed, interrupted, unexecuted), once the
controller load has quieted, prints one `# finding continued` line per cleared
file and records them as `clearedBy: continuation` qualification entries. A
file gets one automatic re-run in total: the runner's in-run retry, an automatic
round and a later invocation all count against it, and a round never carries the
in-run retry. A file that has spent it, or more than five failed files, stops
the automatic re-run with `continuation-investigate` and discards nothing
(interrupted and unexecuted files carry no verdict and always resume, whatever
their number). A failed command is its own outstanding obligation: only a test
execution is settled by its runs' per-file verdicts; any failed non-test
obligation (checkout preparation, gate command, injection links, checkout
integrity, static checks) or untyped failure refuses continuation
(`obligation-outstanding` / `untyped-outcome`) and runs the unit whole, and an
outer gate link or checkout-integrity failure invalidates retained units for
that SHA (`replaced-*`). For non-receipt-minting change-proof cones, when a
corrected candidate differs from the previously retained candidate, exact delta
continuation (`scripts/test-execution-delta.js`) evaluates the tree-to-tree
delta through the selection, impact-graph, observation and Git blob digest
authorities: any touch to proof, continuation, test-infrastructure, support or
package owners, unknown impact, or prior non-test failure refuses delta reuse
and runs the full plan; otherwise every affected or previously outstanding test
runs fresh on the new candidate while unaffected passing tests whose dependency
digests are unchanged keep their exact prior-commit provenance (and exact-SHA
proof receipts always refuse delta reports). After a repair,
`npm run publish -- --rerun-outstanding "<why>"` (alone or with `--post-merge <sha>`)
is that invocation's request: it records the requesting PID, re-runs exactly
the outstanding set of any size, prints the reason and records the round as
explicit, and is withdrawn on exit, throw, or signal (and ignored if its owner
PID is gone); a head with no retained evidence is refused by name. The
authority's verdict on the composed report is the status, and it refuses a
continued file past its automatic re-run budget. A changed environment, 24
hours of age or a range that changes the continuation's own owners runs the
unit whole. A release-specific refusal still
requires its applicable release receipt. The proof authority validates every
full-corpus report before the gate allows the push. A missing required
verdict blocks admission. The execution report validator can admit a
qualified retry when its caller requests that policy. Check the original
failure and the [custody requirements](home-lab.md#proof-coordination-and-custody)
even when the command exits successfully.

The full gate runs the duplication ratchet before the corpus. A scoped plan
also runs it when package inputs change. On ordinary source changes the
comprehensive static qualification command (`npm run test:static`) scans both
`test` and `src+scripts`. Standalone whole-tree ratchet commands also run both
checks. Activation requires a demonstrated nightly static run.

A normal push does not start a detached remainder-corpus run.
The publisher can report an older local corpus failure
(`publish: !!! the local corpus was RED`). Check the SHA in that message.
Explicit post-merge execution has its own scope and evidence.
This behavior is subject to the authorized substrate and
[proof coordination and custody](home-lab.md#proof-coordination-and-custody)
requirements. A process exit or receipt file alone does not establish every
required invocation and its retained evidence. The hosted `full-corpus-canary`
is a manual capability, not authority to use hosted execution. Fix one-way
ratchets rather than raising their baselines.

The local corpus coordinator serializes changes to its attempt records with
`mutation.lock` in the shared local-corpus state directory. A crash can leave
that reservation behind. Stop new coordinator admission before investigating
a stranded reservation. Compare its owning process with the SHA records,
detached process groups, machine locks and retained attempt files. Remove
the reservation only after confirming that the owner and workers have exited
and securing the evidence. The lock's age cannot establish quiescence.

Thermal headroom is the classified runner's to gate
(`scripts/run-classified-test-files.js`), on every host it runs on - the
controller, the local corpus and every placed lab shard alike. Before each lane
batch it asks the one thermal owner, `scripts/checks/wait-for-thermal-headroom.js`
(lm-sensors, else the Linux sysfs; Intel or AMD, each temperature named by
the source that answered), and prints its decision in the run's stream, which
a placed run relays: `thermal: ok cpu 61C (k10temp/Tctl) nvme 66C
(nvme/Sensor 2)`, `thermal: hold ... waiting 30s` (the batch waits),
`thermal: unmeasurable (no sensors)` (said once; the run proceeds). A host
that measures only one of the two gates on that one. A host still hot after the owner's twenty polls ends
the run with the typed refusal `thermal-headroom-exhausted`: exit 75, no batch
started hot, and a summary line naming every file not run. Placement reports
`placement: host-thermal-unfit NAME`. Keep the refusal and unexecuted invocations
visible; re-place only work that did not execute, on another authorized host,
under the same coordinator and plan. A current runner that falls back to the
controller cannot be used that way for lab-only work. A lab shard runs under
`nice -n 15` (plus `ionice -c 2 -n 7` when available) and caps every lane by
the host's interactive CPU/RAM budget (`LAGRANGE_LANE_JOBS_CAP`, shown in its
`placement-env` line). `LAGRANGE_SKIP_THERMAL_GATE=1` is carried by an
already-gated batch to avoid gating a nested runner twice; it is not permission
for an operator to bypass thermal admission.

Lab hosts are shared by agents across projects through one machine-wide lock
per host and a holder record beside it (`docs/development/home-lab.md`,
"Sharing the lab between agents and projects"). Heavy work reaches a lab host
only through `lab test`, placement or `lab harness run` - never a raw ssh
runner invocation, which takes no lock and which no other agent can see. A
placed shard waits for a held host no longer than its own estimate (at most
30 minutes); still held, the host is reported as
`placement: host-busy NAME held-by AGENT since STARTED`. Waiting or refused work
does not become a completed sample, and later placement follows the same
authorized-substrate and invocation-accounting rules as a thermal refusal.
`lab fleet` shows who holds each machine; set `LAGRANGE_LAB_AGENT` (for example
`claude:SESSION`) to name yourself in the record.

For documentation-only changes, use the
[scoped PR route](#documentation-only-publication) above.

For changes that require corpus proof, a head merged through GitHub met neither
this hook nor the publisher, so it has NO corpus proof until
`npm run publish -- --post-merge <sha>` has run for it.
That arm refuses a sha that is not on the first-parent history of origin/main
or that already holds the whole-corpus receipt, then starts the same detached
local corpus - the whole corpus, since no local gate proved a cone - which
records the receipt when green; it pushes, stages and amends nothing. Prefer
landing source changes through the publisher.

Direct commits and Solver landings regenerate the test classifications,
exact import-graph seal and source-owner indexes with
`npm run -s generate:integration-metadata`. Their `merge=lagrange-generated`
driver keeps one copy during a merge. Stage the resolved inputs, then run the same
command. It derives and stages the generated files from a private checkout of
the indexed tree, including newly added source directories. Account-level
checkout filters and template hooks are disabled in this private tree. Git refuses a
generated patch if the affected working file and its index entry disagree.
The generator also checks the final whole index against the expected tree.
[Git's indexed patch behavior](https://git-scm.com/docs/git-apply#Documentation/git-apply.txt---index)

The tracked global-owner-debt and priority-recovery inventories under
`solve/changes/` are retained structural measurements. Each describes the
inputs identified in that file. For a new measurement of the current checkout,
`npm run test:owner-debt:prepare` produces its global inventory and structural
reports in `test-output/analysis`. Run
`node scripts/generate-priority-recovery-owner-inventory.js --output test-output/analysis/priority-recovery-owner-inventory.json`
for the corresponding priority-recovery measurement. Updating a tracked
planning snapshot is an explicit measurement change. Its prior contents remain
in Git history.

`solve land` executes no tests. It records the approved candidate as `prepared`,
including each changed path with its mode and blob and one content digest. The
identity excludes the Quest log. The push gate proves the composed range of
all prepared candidates once. The publisher's receipt establishes integration.
The Quest remains `prepared` because closure is inactive, and a second invocation
of `land` on that prepared record refuses.

The inactive closure path would record `solved` only when all of the following
hold.

- a commit in this branch carries the Quest trailer and introduced both the exact
  `prepared` record line and exactly the recorded content, and at that commit
  the Quest's log holds the approval that content needs (the same rule admits
  another Quest's prepared commit below);
- a publisher receipt's gated, pushed range `(remoteBefore, head]` contains that
  commit, and the remote, asked now with `git ls-remote`, reports a `main` that
  has the receipt's head (a local `origin/main` alone never suffices; closure
  refuses when the remote cannot be asked);
- the gated range changes every content path, and at the receipt's head and at
  the remote's `main` each path holds the prepared state, or every later change
  to it is another Quest's prepared commit or lies in another gated publication
  on the remote's `main` whose range does not also hold the prepared commit, and
  none restores the state before the prepared commit;
- the probe measures green again, the Quest directory holds nothing its sealed
  claim does not require, and nothing else is staged.

When one Quest creates a path and a later Quest in the stack renames or
deletes it, publish the creating Quest first. A single range with both changes
cannot satisfy either Quest's closure conditions.

A future closure commit would hold only the Quest log and pass the staged
commit-time checks. A red gate leaves its Quests prepared. To withdraw a
prepared candidate, record a new attempt on its Quest to void `prepared`, then
take the commit out of the unpublished stack or revert it. A revert without a
new attempt leaves the Quest prepared and ineligible for closure.

The receipt is an unsigned local file below the Git common directory. The
publisher writes it after the gate and push verification pass. The inactive
closure path trusts the receipt for "the gate ran on this range and passed"
and checks everything else against Git objects and the remote's answer. It
also trusts the Quest log text: a `prepared` record counts only with the Quest's `quest.json` and an
approving verification entry whose verifier is the record's `reviewedBy` and
whose candidate digest is its content digest, but a forger who hand-writes both
the record, with a self-computed identity, and that verification entry would
satisfy that part of the closure check. The log is guarded only by review and the append-only check, not by
any signature. The landing lock is per worktree and
is held only across the index, hook and commit work. Retain applicable earlier
evidence through the existing proof owner without replacing exact-candidate
requirements.

Some current entrypoints still request standalone retries through
`LAGRANGE_RETRY_FAILED_ONCE=1`. That implementation behavior does not authorize
retry-to-green acceptance. Apply the
[proof result and custody requirements](home-lab.md#proof-coordination-and-custody):
retain the first unexpected failure or interruption, give a justified later
attempt its own identity, and keep every observed outcome. A combined receipt
that hides an earlier required failure or missing invocation cannot establish
acceptance. Record and repair any such enforcement gap through the existing
proof/publication owner; a documentation revision does not repair that code.

## Inspect and recover nightly coverage

Read retained nightly coverage independently of systemd timer logs. The human
output starts with a read-only action summary separating `verified`,
`valid-reuse`, `missed-admission`, `unavailable-staff`, `failed-execution`,
`delivery-failure`, and incomplete or unknown states; `--json` prints the
structured `nightly-coverage-status/1` report unchanged.

On a developer workstation that lacks the commissioned controller's admission
directory, `nightly-coverage-status.js` reports `controllerState=uncommissioned-host`
(a local host absence, **not** a fleet-wide `missed-admission` failure), labels
proof freshness derived from local Git refs as `localGitProofs`, and points to
the commissioned controller for authoritative nightly inspection. Before checking
proof freshness from a workstation or controller whose local proof refs may be
behind `origin`, refresh read-only Git proof refs explicitly:

```sh
git fetch origin 'refs/lagrange-proofs/*:refs/lagrange-proofs/*'
node scripts/solve/nightly-coverage-status.js --lookback 7
node scripts/solve/nightly-coverage-status.js --lookback 7 --json
```

Act only through the existing nightly owners, and never activate recurring
timers without commissioning review and operator authority:

- **Uncommissioned workstation (`uncommissioned-host`)**: do not treat local
  absence of `/var/lib/lagrange-local-corpus/nightly-admissions` as a missed
  night; inspect nightly coverage directly on the commissioned controller, and
  use `git fetch origin 'refs/lagrange-proofs/*:refs/lagrange-proofs/*'` to
  refresh local read-only Git proof receipts (`localGitProofs`).

- **Registry blocker** (`deferredWitnesses.registryProblems`): clear test-shard
  metadata first via `npm run test:metadata:refresh` and `npm run audit:shards`
  before admitting a catch-up run.
- **Missed admission** (`missed-admission`): inspect controller, timer, and
  reviewed-main approval state per
  [`nightly-controller-install.md`](nightly-controller-install.md) and
  [`home-lab.md`](home-lab.md#approve-a-later-canonical-main-sha). Live catch-up
  CLI execution (`scripts/lab/nightly-catchup.js`) and convergence-probe
  recording (`scripts/lab/nightly-execution.js`) remain parked pending
  commissioning review because live catch-up spans distinct controller privilege
  boundaries (`lagrange-admission`, `lagrange-observer`, and `root`). Never
  backfill prior calendar dates or run catch-up after the `00:00-06:00`
  Europe/Stockholm window closes.
- **Delivery failure** (`delivery-failure`): when execution closed and delivery
  is retryable, retry delivery only without re-executing completed phases via
  the verified dated delivery systemd units in
  [`home-lab.md`](home-lab.md#commission-inspect-and-recover-a-dated-run). When
  delivery or custody state is invalid (`retryable=false`), inspect and repair
  custody before retrying.
- **Execution failure or unavailable staffing** (`failed-execution`,
  `unavailable-staff`): inspect the night's `firstFailures` and retained
  observations under
  `/var/lib/lagrange-local-corpus/nightly-observations/runs/<date>/`, or check
  worker commissioning, locks (`node scripts/lab.js fleet`) and thermal
  headroom before the next window.
- **Incomplete or unknown**: wait for an active `in-progress` run to settle (or
  settle an interrupted run after window close per
  [`home-lab.md`](home-lab.md#commission-inspect-and-recover-a-dated-run)), and
  re-read on the commissioned controller with canonical Git proof refs rather
  than assuming green.

## Formation trend record (data branch)

The nightly formation-health record (`trend.ndjson`, one JSON line per run; the nightly schedule is retired, so new rows come only from manual dispatch) lives on the branch
`data/formation-health`, pushed by `.github/workflows/formation-health.yml` into its own checkout of that
branch. Nothing commits it to main: keeping operational telemetry off source history on main ensures workflow-token commits never mutate main (even though main currently has no active GitHub branch-protection required-check rule). This section is the successor policy for the storage path that the solved quest
`formation-health-verdicts` fixed ("commits it to main with the workflow token"); that quest is sealed and is
not edited.

- **What moved, and what was preserved (WF6).** The branch was seeded from the last copy on main byte for byte;
  rows the old workflow added between the seed and the merge are appended in one commit. The seed and the
  reconciliation are steps of the landing and are not done until it lands; the landing record holds their
  commands and the seed digest (`af945ec79dafa49739ef6e2ea4285b8d6c5c50140fe65e08e348cfc87c8bd4b0`, the
  63-line copy at `ab347e962`). Failed runs, the
  record schema (`schemaVersion` 1), the commit identity `formation-health` and the per-record workflow run
  are unchanged. Retention is ordinary branch history, one commit per record, plus the workflow's artifact
  upload. The 60 earlier commits stay on main as history.
- **Retired control.** The bounded-bot-commit control of 2026-09-13 (`--bot-commits`, which held the
  `formation-health` identity to one inert data file on main) is retired because its subject is gone: nothing
  of that identity commits to main any more. The pre-push data-only path and the publisher's inert-data
  rebase went with it; the publisher is fast-forward only.
- **The reader owns validity.** `scripts/checks/formation-health.js` (`readDataBranchTrend`) counts the
  last three LINES, not parsed records. A line counts as a measuring record only when it is exactly what the
  writer writes (canonical JSON, schema 1, ISO time, a named head, verdict PASS or FAIL); every other line
  (torn, glued, hand-made, another schema, a non-verdict) is unmeasured and is reported by line number. A file
  that is not ndjson, an entry that is not a regular file, a ref that holds no `trend.ndjson`, a ref that is
  not a commit, an absent ref, or git that cannot run is `unavailable` with its own reason, never an empty
  trend. The ref is resolved once to a commit sha and every later git call names that sha.
- **Probes read the local ref and never fetch.** `--metric`, `--summary` and the consolidation budget read
  `refs/remotes/origin/data/formation-health`; only `--fetch` (an operator step, refused under
  `LAGRANGE_PROBE=1`) fetches that one ref. The measurement names its input: the budget row, `--metric` and
  `--summary` print the data-branch commit they read (a note line before the number; the solver reads the last
  numeric line).
- **Retained evidence for the probes (R27; the lead's ruling, 2026-11-28).** For the probes
  `node scripts/checks/apparatus-release-consolidation-budget.js --metric` and
  `node scripts/checks/formation-health.js --metric`, the retained evidence for the formation-trend input is
  the commit of the branch `data/formation-health`, read from the local remote-tracking ref
  `refs/remotes/origin/data/formation-health` without any fetch. The measurement names that commit where it has a
  place for a note: `formation-health.js --metric` and `--summary` print it before the number, and the budget
  prints it in its table and `--json` row (the budget's bare `--metric` prints only the number). Every
  line that is not a whole canonical measuring record is unmeasured, and an unreadable trend is the typed
  state `unavailable` and unmet. The fetch is an operator step that refuses under the probe mark. This
  admits the named data-branch commit as retained evidence for that one input; it depends on the branch
  being protected against deletion and non-fast-forward updates.
- **Order around the nightly window.** Seed the branch immediately before the change merges, and reconcile
  after the merge. Do none of the three (seed, merge, reconcile) between 03:15Z and the end of that night's
  run (the retired cron was `17 3 * * *`; a manual run takes about 10 to 60 minutes): the old workflow could still be
  appending to main, or the new one to the branch, while the copies are compared. Main's last copy is found
  shape-independently (the largest copy any parent of a removing commit still holds), so it holds for rebase,
  squash, merge commits, and main merged into the work then fast-forward published.
- **Known limits of the workflow text test.** `test/scripts/formation-health.test.js` reads the workflow text;
  six forms of a second push survive it: a line continuation (`git ` then `push ...`), an indirection
  (`G=git; $G push ...`), a second push on the legitimate line, a local composite action (`uses: ./...`), a
  helper script that pushes, and a push through a shell function. The real control is the protection on main
  and on the data branch (below), not the text test.
- **Owner actions after the merge** (GitHub settings, not code): a ruleset on exactly
  `refs/heads/data/formation-health` with deletion and non-fast-forward protection (and no required-check
  rule); and, if a required `gate` check rule is configured on `main`, scope it to the default branch only
  so the data branch is never covered by it (`main` currently has no active branch-protection required-check rule).

## Partial clones (solve-v2 phase 1)

Binary evidence (run-state and log tarballs, raw evidence bundles) lives in
the `solve-evidence` GitHub pre-release, never in git; the pre-commit guard
`scripts/checks/check-solve-binary-guard.js` refuses any archive or file over
1 MB under `solve/`. History still carries the old tarballs, so clone with

```sh
git clone --filter=blob:none git@github.com:psvensson/lagrange.git
```

A blobless partial clone fetches file contents lazily and never downloads
blobs that no checked-out tree references, so the purged evidence costs
nothing. Rewriting history to drop it (`git filter-repo`) is deferred: it
would change every SHA the quest records cite (`draftedAtCommit`, `sealedAt`,
`changeRef`) and needs a commit-map pass first (design note
`solve/epics/solve-v2/design.md`, section 5).

Upload evidence with `node scripts/solve.js evidence add <path> --id <id>`;
the record is written only after the asset is downloaded again and re-hashed.

Bulk evidence that is already committed (lab logs, TAP, large JSON dumps,
archives; the threshold is in
[`quest-artifacts.md`](quest-artifacts.md#bulk-evidence-goes-to-the-store))
leaves the tree as one verified bundle per quest:

```sh
node scripts/solve.js evidence relocate --id <quest> --paths-file <list> \
  --source-commit <pushed sha> [--record-to <quest>] [--label <name>] --dry-run
node scripts/solve.js evidence relocate --id <quest> --paths-file <list> \
  --source-commit <pushed sha> [--record-to <quest>] [--label <name>]
```

The dry run prints the plan (files, bytes, bundle name) and touches nothing.
The real run uploads through `evidence add` (no overwrite; a closed quest
takes no entry, so name an open `--id`), downloads the bundle again, hashes
every member against its manifest and the blob at the source commit, writes
the inventory shard and the verification record to
`solve/changes/evidence-relocation/<record-to quest>/` (never under a quest's
`evidence/`, so closing the record quest keeps it on shape), and stages the
removals with `git rm`. Commit them, records included, with the hooks
running; the inventory maps each old path to its bundle.
