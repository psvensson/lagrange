---
audience: development
last_reviewed: 2026-12-29
---

> **Canonical source.** Quest closure and failure migration policy. Reached
> from the [`owner router`](../steering/router.md).

# Quest Closure

## Repair, Milestone And Release

Close only the sealed claim under
[Separate Acceptance Claims](../../test/guidelines/release-gate.md#separate-acceptance-claims).
A bounded repair can close and integrate while a different recorded cause keeps
the wider milestone red. Record that limit and route the remaining cause. A
repair receipt does not discharge service or exact-candidate release acceptance;
a changed sealed premise requires explicit supersession.

## Solved

A quest is `solved` only when `land` has measured its sealed `doneWhen` green,
passed every required guard, committed the scoped tree as `prepared` with its
content identity, and later found a publication receipt whose gated, pushed range
introduced that content, for a head the remote's `main` reports, with the content
still in place or changed only by attributable later work (the
[runbook](solver-runbook.md#publish-and-git-exceptions) states the conditions),
and written the terminal entry. Closure is not yet activated: after
publication the Quest remains `prepared`, with its publication receipt as the
evidence of integration; closure follows in a separate reviewed change. Record the
final attempt and applicable independent verification before preparation.
Probes read or evaluate evidence; invoking a probe does not request a harness
job.

Use existing provenance and proof-selection rules to determine what must run
again. Retain applicable earlier evidence and run the missing or invalidated
proof. `land` performs its own measurement and guards and no test execution;
the exact-candidate publication gate proves the composed candidate once. Cite
the terminal record, candidate commit, publication head and evidence in the
handoff, together with any broader condition still open.
An optional human report is a view of those records, never a prerequisite or
an alternative source of the verdict.

## Blocked, Exhausted And Superseded

Use `note --blocked` when a real missing input prevents continuation. Its
`--next-owner` is the existing class `judgment`, `verification` or
`authorization`; name the actual agent, role or user and the needed input in
the text. Routine implementation judgment, audit repair and authorized landing
belong to the assigned agents. Ask the user only for a real product/scope
decision or authority that the session and repository do not already provide.

An unavailable reviewer, occupied runner or session ending does not exhaust
the repair. Record what is pending and the next action. For a requested run,
link the request or run id, revision, workload and status, plus the owner or
mechanism that will observe it and resume. If no run is submitted or no
continuation exists, say so; do not describe work as queued, running or
automatically resuming. From the prospective `recordVersion: 3` boundary onward,
evidence uploads, findings, seal decisions, attempts, assignments and reviews
preserve an active `blocked` hold while applying their own independent effects.
Do not replace a live hold silently; resolve the exact active occurrence with
`note --resolve-hold <ref> --explanation "<why>" --basis "<input-or-decision>"`
once the missing input or superseding decision is recorded (exact retries are
idempotent; stale or wrong-quest references are refused). A resolution records
disposition and basis only and never grants authorization or approval. See the
[lifecycle boundary](quest-lifecycle.md#current-vocabulary) for legacy history
projection and uncertainty handling.

Use `note --exhausted` when evidence establishes no honest remaining move in
this unit; record the ruled-out approaches and why. Use `note --superseded`
when the sealed premise no longer applies, naming the replacement when known.
Both are terminal, append-only outcomes. Do not manufacture a passing result
or silently change the sealed predicate to obtain closure.

## Failure Migration

When an attempt moves the dominant failure, record the previous failure, new
failure, supporting evidence, and the interaction and owner that now need work.
Then evaluate the original repair's sealed acceptance separately. If it is
satisfied, close the repair and route the new cause to its owner. If it is not,
keep the quest open or explicitly supersede an invalid premise. Diagnostic
movement alone never implies `solved`; it should prevent the next attempt
from rediscovering an already ruled-out cause.
