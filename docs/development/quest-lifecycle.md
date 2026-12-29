---
audience: development
status: reference-only
last_reviewed: 2026-12-29
---

> **Reference-only summary.** The entry point is [`AGENTS.md`](../../AGENTS.md)
> and the binding operating contract lives in
> [`solver-quests.md`](../steering/workflow-guidelines/solver-quests.md). This
> page defines no independent command path.

# Workflow Lifecycle

## Current Vocabulary

Use the current Solver records and statuses in handoffs. The generated
[`command reference`](../steering/generated/solve-commands.md) owns the syntax.

| Record or status | Meaning |
| --- | --- |
| `start` | Validates a draft quest and its epic, measures a red `doneWhen`, and appends the seal. |
| finding | Durable evidence, a theory, an altitude check, a decision, or a ruled-out approach. |
| attempt | One hypothesis/change/measurement cycle; `note --attempt` records its head and changed paths. Individual commands and red/green observations are not separate attempts. |
| assignment | The current package's paths and existing authority reference, appended with `note --assignment`; an amendment changes the assignment, not the seal. |
| verification | Independent reviewer identity, reviewed content and evidence, and `approve` or `reject`. |
| `open` | Work is unfinished and has no outstanding recorded hold. |
| `prepared` | `land` measured the sealed `doneWhen` green, passed the guards, committed the scope and recorded the local candidate with its content identity. It is open and not integrated; a later attempt voids it. |
| `blocked` | A recorded hold names the next owner class (`judgment`, `verification`, or `authorization`); its text identifies the concrete owner and missing input. |
| `solved` | `land` found a publication receipt whose gated range introduced the prepared content, still in place on the remote's `main`, and recorded the terminal entry. Closure is not yet activated: after publication the Quest remains `prepared`, with its publication receipt as the evidence of integration; closure follows in a separate reviewed change. |
| `exhausted` | A terminal note records why no honest remaining move exists in this unit. |
| `superseded` | A terminal note records why the sealed premise no longer applies and identifies its replacement where known. |

`probe` measures and projects state; `board` lists open work. Neither starts a
test job or schedules continuation. From the prospective `recordVersion: 3`
boundary onward (stamped by every supported Solver writer on new entries,
including `start`, `note`, `evidence add` and `land`), attempts, typed findings,
evidence uploads, seal decisions, assignments and verifications preserve any
active `blocked` hold while still applying their own independent effects (for
example, an attempt still voids `prepared` and invalidates earlier approval).
Each hold occurrence carries an unambiguous reference (`<quest-id>:hold:<n>:<hex8>`)
and resolves only via an explicit `note --resolve-hold <ref> --explanation "<why>"
--basis "<input-or-decision>"` (or a valid terminal transition). A resolution
records a disposition and its basis; it does not grant authorization, produce
evidence, approve a candidate or satisfy publication. Legacy-only histories
without `recordVersion: 3` entries retain their historical projection without
rewriting logs; once a `recordVersion: 3` entry is appended to a Quest, the new
rule applies prospectively from that event onward, including to a legacy hold
still active immediately before it. Malformed resolutions, unsupported record
versions, conflicting active holds or unparseable log entries never release a
hold and surface explicit log uncertainty.

`blocked` is a resumable hold; `solved`, `exhausted` and `superseded` are terminal
states. Terminal Quests accept no new entries. Correct a terminal record in the
current open owning/successor record, linking the immutable original.

For terminal dispositions and pending inputs, follow
[Quest Closure](quest-closure.md#blocked-exhausted-and-superseded). For handoffs,
use the epic's [current work](documentation-lifecycle.md#current-summaries-and-steering-revisions).
Historical Solver v1 events remain append-only evidence; their frontier, rung
and executor operations are not current commands.
