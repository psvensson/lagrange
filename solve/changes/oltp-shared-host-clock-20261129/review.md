# Default Raft host-clock sharing: bounded direct repair

## Scope recorded before implementation

- Date: 2026-11-29.
- Source/base: `9798519af93c4f9e16fe27532a5e6e9222863785`.
- Rule-set revision: 5.
- Authority: operator request to continue remaining OLTP speedups; integration
  owner assignment to repair the default production Raft timer binding.
- Loaded owners: `AGENTS.md`, steering rules/router and rule-set, Quest workflow,
  runtime contracts, authority/recovery principles, code style, and test fixture,
  regression, harness and proof-ladder policies.
- Writable boundary: Raft operation-port timer resolution and focused native
  inbound-drain tests, plus this direct-change record. Integration owns generated
  metadata and final independent review. No commit, push, cloud run or release
  claim is part of this assignment.
- Exclusions: transaction protocol, topology/admission decisions, Raft message
  ordering, shared drain algorithm, global `resolveTimeSource`, benchmark
  admission, and claims about measured Scenario A throughput.

## Defect and route

The existing inbound-drain owner coalesces admitted zero-delay wakes by exact
`group.timers` identity. Default production ports currently call
`resolveTimeSource({})`, obtaining different `RealTimeSource` objects for groups
hosted on the same process. The scaling witness instead supplies one clock per
simulated node. That witness establishes the scheduler but not production-default
engagement. Seed/join factories already enable row-key participant concurrency;
that is not missing work.

This is one local composition defect under the unchanged admitted-work custody
contract: one owner retains each accepted group wake, dispatches each group
through its normal runtime turn, and cancels only that group's obligation on
close. The direct route applies because the cause and repair are bounded and one
genuine regression witness can discriminate default construction. No public
clock contract, durable authority or decision algorithm changes.

## Transition and binding

1. Producer: `createRaftRsOperationPort(request)` consumes the existing
   `RAFT_OPERATION_PORT_REQUEST.SUBSTRATE` with an optional `timeSource`.
   Consumers: `createRuntimeDispatcher` and the port's existing clock-obligation
   controller receive the resolved timers; `armOwnedInboundDrainTimer` remains
   the sole owner of admitted inbound wake custody.
2. Shape: retain the existing TimeSource interface (`now`, timeout/interval
   scheduling and cancellation). A supplied clock admitted by the current
   resolver keeps the exact object. Omitted/default real clocks resolve to one
   private Raft host clock within the process.
3. Identity: group ID, replica identity, lifecycle incarnation, runtime
   generation, peer ID and message contents are unchanged. Distinct supplied
   clocks remain distinct scheduling domains; a replacement port cancels the
   old opening's record through the original source before acquiring new work.
4. Ordering: a shared host callback visits the already-owned per-group records.
   Each callback enters the existing group FIFO and bounded inbound drain.
   No message is stepped directly by the clock resolver, and positive-delay
   persistence retries retain their existing per-group timers and deadlines.
5. Absence/unavailability: an omitted clock means the platform clock by the
   existing resolver contract. It is not missing consensus authority. Invalid
   supplied clock handling retains the current `now`-function criterion; native
   opening errors and scheduling errors remain with their existing owners.
6. Durable commit: not applicable to this binding repair. No persistence,
   acknowledgement or consensus durability point changes.
7. Retained obligations: admitted messages stay in the existing bounded group
   queue. Sharing must not unreference the live host wake, drop a sibling's
   work when one group closes, or allow a closed generation to step.
8. Canonical wake/cleanup: `runScheduledInboundDrain` is unchanged; exact group
   close removes its record, with the final member cancelling the shared host
   timer. The shared record is discarded when idle. The stateless host-clock
   object owns no timer or group itself.

## Proof fixed before repair

- Reuse `PartitionNodeCluster`, which constructs real native ports with the
  production request keys and durable SQLite stores. Omit `substrateFor` for
  the regression so no test clock silently enables the optimization.
- Observe real platform timeout calls without replacing their behavior. Admit
  valid peer envelopes to multiple groups through `port.step`; the baseline
  must fail because it arms one zero-delay timer per group instead of one per
  default host domain.
- Prove every live recipient enters the native core from the actual callback;
  prove closing one group preserves siblings, final close cancels the timer,
  and old callbacks never step a closed group.
- Keep explicit-clock isolation as a separate witness: advancing one supplied
  domain cannot drain another or the default host domain.
- Run the focused classified test command, existing inbound-custody witnesses,
  and the scoped static guards. Root owns metadata regeneration. Preserve red
  and green command outputs and candidate paths here.
- Evidence ceiling: in-process native port composition and scheduling/custody;
  no physical-host or OLTP latency/throughput claim.

## Independent review

Pending the integration owner's separate source/proof reviewer. No landing or
completion approval is implied by this pre-implementation record.

Subsequent review: `subagent:/root/scenario_b_readiness`, APPROVE, bound to
source SHA-256 `f6325e9ac449bbabea1583b86669b08701b03fbfcc0912b7bcf48784460ed4a3`
and witness SHA-256 `1bcc2682b4d538cbdf6592502dc590433285d545c481d8721283ad01bc685d9c`.
The reviewer independently reran the classified inbound and scaling files:
11/11 pass. Production construction, explicit-clock isolation, native delivery,
close/final cancellation, unchanged positive-delay retry ownership, and bounded
per-group draining were checked. No blocking findings.

A shared host callback can execute one bounded batch for every queued group;
this repair does not establish a microtask checkpoint between groups or an
absolute event-loop-delay bound. Physical Scenario A throughput remains an
unmeasured follow-up. The original red/green logs are additionally retained as
`red.txt` and `green.txt` for the git-backed handoff.

## Baseline observation (before production edit)

Command: `npm run test:file --
test/raft/raft-rs-backend/inbound-drain-owned-timer.test.js`.
The retained `red.log` records 10 tests: 8 pass and 2 fail. The default
three-group native ingress witness observes **3 real host timers, expected 1**;
the two-group final-close witness observes **2 timers, expected 1**. These are
behavioral failures after successful native/SQLite construction. The explicit
clock-isolation witness and all seven existing custody witnesses pass.

`src/raft/raft-rs-operation-port.js` is unchanged at this point. Preflight scoped
complexity/cognitive complexity, decision boundaries, literal ownership and
runtime grammar all exit 0; retained outputs are `static-before.log`,
`boundaries-before.log`, `literals-before.log` and `grammar-before.log`.

## Implemented candidate and proof

The private operation-port resolver now shares one stateless `RealTimeSource`
for default native ports. Its supplied-clock validity criterion is unchanged:
an object with a `now` function is preserved by identity. There is no global
time-source change, new public API, configuration flag or alternate drain path.

Focused command:

```sh
npm run test:file -- test/raft/raft-rs-backend/inbound-drain-owned-timer.test.js test/raft/raft-rs-node-inbound-drain-scaling.integration.test.js
```

`green.log` records **11/11 tests passing**, with the classified runner keeping
the scaling witness in its exclusive lane. The three new witnesses establish:

- Three default-production groups acquire one referenced real host timeout;
  closing one leaves both surviving recipients to be stepped once by that
  callback, and the closed recipient is never stepped.
- Closing the final member clears the exact shared platform timer once; it
  never fires and closed groups acquire no successor wake.
- Two explicitly supplied node clocks and the default host clock stay separate;
  advancing either supplied clock leaves the other domains untouched.

The existing witnesses additionally cover exact-clock cancellation,
persistence-admission retry bounds, runtime replacement/reconstruction failure,
failed timer cleanup, per-turn batch limits, and no unsuccessful zero-delay spin.
The scaling witness preserves multi-group delivery and fairness under the
existing supplied-clock composition. This is proof of default engagement and
custody, not a throughput forecast.

Scoped ESLint, complexity/cognitive complexity, decision boundaries, runtime
grammar, file-size ratchet and `git diff --check` pass. The literal check retains
the same 9 inherited matches and adds 0 violations. Outputs are retained in the
adjacent `*-after.log`, `eslint.log` and `file-size.log` files. Source length is
790 lines and the existing test file is 734 lines, within their limits.

Content submitted for independent review (SHA-256):

- `src/raft/raft-rs-operation-port.js`:
  `f6325e9ac449bbabea1583b86669b08701b03fbfcc0912b7bcf48784460ed4a3`
- `test/raft/raft-rs-backend/inbound-drain-owned-timer.test.js`:
  `1bcc2682b4d538cbdf6592502dc590433285d545c481d8721283ad01bc685d9c`

## Scoped owner-interaction checks

The operation port supplies timer identity; the runtime and inbound timer
custody owner retain admission, retry, generation, drain and cleanup decisions.
No typed result, group identity, durable obligation, deadline, core ordering or
failure classifier is changed. The paired safety/progress witnesses distinguish
closed-group exclusion from surviving-group delivery. Existing retry and
replacement witnesses exercise bounded retained work and canonical recovery.
Projections as authority, metadata writes and durable transition migrations are
not applicable to this timer-binding repair. The changed binding is exercised
through real native port construction and `step`, using the producer's existing
request keys, actual peer IDs and valid envelopes. The counterfactual is the
retained unchanged-source red run, not a synthetic assertion failure.

Root still owns generated metadata, independent review, and any broader
exact-candidate integration gate. No commit, publication, physical benchmark or
representative service acceptance has been performed in this work unit.

## Integration guard rejection and canonical resolver repair

The integration pre-commit guard rejected the first candidate's private
`resolveRaftTimeSource` helper with `owner_port_feature_detection` and
`typeof_dual_paths`. The earlier focused guards did not include navigability;
their passing receipts are preserved and do not imply this later guard passed.
A scoped reproduction is retained in `navigability-rejected.log`: two new
violations at line 119, plus one inherited baseline match.

After the integration owner stopped the failed commit attempt (no commit was
created), the private validation helper was removed. The operation port now
provides the shared host clock only for an **absent or null** substrate clock
and calls the existing canonical `resolveTimeSource` owner. Valid explicit
clocks still retain identity. Invalid non-null values retain the generic
resolver's previous behavior, including its fresh real clock; this work makes
no sharing claim for malformed supplied values. This narrows the binding claim
without changing the default-production counterexample or acceptance.

This supersedes the earlier implementation description and source hash only;
the original red and first green observations remain historical evidence.
The integration owner separately owns ambient-intrinsic changes to test helpers
and generated metadata. The canonical resolver candidate requires renewed
focused native proof, navigability, and exact content hashes below.

## Renewed canonical-owner candidate proof

The unchanged focused classified command passes **11/11** on the canonical
resolver candidate (`canonical-green.log`). Scoped navigability now reports
**0 new violations**, with the same single inherited match
(`canonical-navigability.log`). ESLint, complexity/cognitive ratchets, decision
boundaries, literal ratchet, runtime grammar, file-size checks and
`git diff --check` pass again; `canonical-*.log` retains those receipts. The
operation-port file is now 786 lines. The native test file is byte-identical to
the earlier candidate.

Renewed source/proof identities (SHA-256):

- `src/raft/raft-rs-operation-port.js`:
  `c0f3f6c4f0ac3668f24e473b0c7681c403621bb090b9511e14cfd550942f09f7`
- `test/raft/raft-rs-backend/inbound-drain-owned-timer.test.js`:
  `1bcc2682b4d538cbdf6592502dc590433285d545c481d8721283ad01bc685d9c`

Renewed independent review and the integration owner's complete-candidate
pre-commit run remain separate from these scoped results.

## Renewed independent approval after canonical resolver repair

Reviewer `subagent:/root/scenario_b_readiness`: APPROVE at source SHA-256
`c0f3f6c4f0ac3668f24e473b0c7681c403621bb090b9511e14cfd550942f09f7`;
native witness remains
`1bcc2682b4d538cbdf6592502dc590433285d545c481d8721283ad01bc685d9c`.
The reviewer inspected the resolver delta, directly checked absent/null, valid
explicit and malformed non-null cases, and checked the renewed 11/11 native
receipt and zero-new navigability receipt. Earlier custody, teardown, replacement
and bounded-drain review remains applicable. No physical measurement is claimed.
