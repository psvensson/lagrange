---
audience: agent
last_reviewed: 2026-12-11
---

# Rules

Read these cross-cutting invariants before acting. Each states one invariant,
routes to one owner through [`router.md`](router.md), and resolves disagreement.
Owners hold the detail, consulted when relevant; their detail can change without
changing a rule. The adjacent manifest seals one entry per independently violable
invariant. Rule count follows those invariants, never an arbitrary total.

## R01. One semantic owner per concern

**Invariant.** Every semantic concern has exactly one authoritative owner.
**Owner.** `architecture`
**On conflict.** Repair the authoritative owner's implementation or contract;
reassign ownership only when the cause requires it. Never re-derive its decision locally.

## R02. An interaction between owners is itself owned

**Invariant.** Where two owners meet, the interaction is a named contract, and
that contract is the change boundary.
**Owner.** `owner-interactions`
**On conflict.** Prove the interaction; change the participants whose contract
or implementation is invalidated, without requiring unrelated edits to either side.

## R03. Authority is consumed, not copied

**Invariant.** A consumer uses the owner's contract and outcomes; it never
re-derives the owner's decision or creates competing authority.
**Owner.** `architecture`
**On conflict.** Delegate the decision to its owner; preserve its meaning across
any owner-defined representation boundary.

## R04. A failure is repaired at its proven cause

**Invariant.** A failure is traced to its first causal divergence before the
repair is assigned. Product, fixture, verifier and infrastructure failures are
distinguished; none authorizes a fallback that invents owner authority.
**Owner.** `architecture`
**On conflict.** Repair the demonstrated cause and its affected interaction;
do not infer an architectural defect from the symptom alone.

## R05. Derived material is not an authority

**Invariant.** Generated, cached or projected material never competes with the
producer it came from.
**Owner.** `generated-artifacts`
**On conflict.** Regenerate from the producer; fix the producer, not its output.

## R06. Scalars, states and names have owners

**Invariant.** A domain value has one named owner; shared values are imported,
not duplicated. Private named constants and language primitives remain permitted.
**Owner.** `guideline-audits`
**On conflict.** Define the value at its owning scope and consume that definition.

## R07. A semantic outcome is a named state

**Invariant.** A decision outcome is an explicit named state, never inferred
from an empty, absent or ambiguous value.
**Owner.** `guideline-audits`
**On conflict.** Use the owner's named outcome; interpret payload emptiness only
within that outcome's contract, never as a substitute for unavailability or failure.

## R08. A shared contract has one canonical shape

**Invariant.** A contract crossing a boundary has one owner-defined semantic
shape. Encodings and adapters preserve its authority, identities, deadlines,
outcomes and retained obligations.
**Owner.** `contracts`
**On conflict.** Remove competing interpretations; make any required conversion
explicit at the owned boundary and prove that it preserves the contract.

## R09. A sealed contract is superseded, never reinterpreted

**Invariant.** Once sealed, acceptance terms change only by superseding the
sealed record; they are never weakened, widened or reread to fit an outcome.
**Owner.** `sealed-acceptance`
**On conflict.** Supersede explicitly and record why.

## R10. Durable authority excludes transient state

**Invariant.** Cached, in-flight or projected state never becomes the durable
authority for a decision.
**Owner.** `contracts`
**On conflict.** Read the durable owner for facts requiring durable authority;
recompute disposable scheduling, indexes and presentation without inventing authority.

## R11. One execution path, and unavailability is explicit

**Invariant.** A semantic decision has one authoritative algorithm; legitimate
triggers, retries and adapters preserve it. Dependency unavailability is an
explicit, typed outcome, never a competing decision path.
**Owner.** `contracts`
**On conflict.** Remove competing algorithms and surface the unavailability.

## R12. Load slows the system, never breaks it

**Invariant.** Pressure may degrade latency or throughput; it may never change
correctness or drop an acknowledged obligation.
**Owner.** `contracts`
**On conflict.** Add backpressure, not a shortcut.

## R13. Resource lifetime is owned and bounded

**Invariant.** Acquired resources have a named owner, bounded occupancy and
release conditions; durable obligations remain owned until properly settled.
**Owner.** `contracts`
**On conflict.** Give the resource an owner and a bound before extending its use.

## R14. Mutations are idempotent

**Invariant.** Repeating the same logical mutation, under its owner-defined
identity, cannot duplicate its effect; retries preserve the owner's outcome and
reconciliation semantics.
**Owner.** `contracts`
**On conflict.** Make the operation idempotent rather than guarding the caller.

## R15. Work starts from one bounded, sealed unit

**Invariant.** Work likely to need more than one measured attempt, or to change
an owner-boundary contract, starts from a sealed statement with a binary probe.
**Owner.** `quest-lifecycle`
**On conflict.** Seal the unit before continuing.

## R16. Scope is bounded and widening is explicit

**Invariant.** A unit of work changes only what its declared scope permits;
widening is a recorded decision, never a side effect.
**Owner.** `quest-lifecycle`
**On conflict.** Widen the scope explicitly, or leave the change out.

## R17. Discoveries outside scope are recorded, not absorbed

**Invariant.** Something found but not in scope becomes a durable finding for
its owner; it is neither silently fixed nor silently dropped.
**Owner.** `quest-lifecycle`
**On conflict.** Record the finding and route it to the owner.

## R18. Read the owners before writing code

**Invariant.** Before changing behaviour, the owners and interactions the
change touches are known.
**Owner.** `architecture`
**On conflict.** Stop and read the owner first.

## R19. Implementation success is not proof

**Invariant.** A claim holds only when its declared proof establishes the property; source inspection or local success cannot substitute for required execution evidence.
A verifier must reject known-bad inputs; timeouts, missing final answers, health-only responses and synthetic substitutes cannot become successful observations.
For a major feature, proof includes a useful user journey through its supported public entrypoint and real production composition.
**Owner.** `sealed-acceptance`
**On conflict.** Withhold the unsupported acceptance claim, record the evidence gap and perform the investigation or proof that can resolve it.

## R20. Terminal state is not terminal proof

**Invariant.** Recording that work is finished is separate from retaining the evidence that makes the claim reproducible; a closed unit keeps that evidence and nothing else.
**Owner.** `terminal-proof`
**On conflict.** Keep exactly what the sealed claim requires.

## R21. History is append-only

**Invariant.** Recorded findings, attempts, verdicts and terminal entries are appended to; they are never rewritten, truncated, relocated or deleted. A current summary is a mutable index to those records, not a replacement for them.
**Owner.** `record-history`
**On conflict.** Append a correction in the current open owning or successor record, linked to the original; never edit or reopen a terminal record.

## R22. A claim names the exact head it is true of

**Invariant.** Statements about landing, publishing or continuous integration identify the exact commit they were measured on.
**Owner.** `publication`
**On conflict.** Re-measure or establish applicability through the existing proof owner before claiming coverage; exact-candidate publication and release gates still run where required.

## R23. No gate is bypassed to obtain a green state

**Invariant.** Gates are satisfied, not skipped, weakened or worked around, and a red shared branch is repaired by naming the failure and the head it repairs.
**Owner.** `publication`
**On conflict.** Fix the cause the gate found.

## R24. Steering routes; owners hold detail

**Invariant.** Steering states cross-cutting invariants and routes to owners. Detail lives with its owner and is loaded only when relevant.
**Owner.** `steering`
**On conflict.** Move the detail to its owner and leave a route.

## R25. Memory informs, authority decides

**Invariant.** Notes, prior reports, historical records and conversation context inform work; current owners decide repository semantics under the user's instructions and standing authority.
**Owner.** `steering`
**On conflict.** Verify against the owner before acting on remembered detail.

## R26. An outward or irreversible action waits for authority it lacks

**Invariant.** An action that cannot be taken back, or that leaves this repository, is performed only where the operator's authority for it already exists.
**Owner.** `action-authority`
**On conflict.** Ask for the missing authority and explain the boundary. Existing authorization for the same scope persists; unrelated authorization does not extend it.

## R27. A probe measures, it never acts

**Invariant.** A Solver acceptance probe reads the candidate tree or retained evidence and returns a numeric measurement; it never starts a cluster, demo or network call. Solver marks measurement; every harness refuses to run under that mark.
**Owner.** `solve-probes`
**On conflict.** Move the work the probe would have started into an attempt; a probe that needs to act is a harness wearing a probe's name.

## R28. Public surfaces express intent; Core owns internal transitions

**Invariant.** Applications, administrators and agents state intent and policy; Core alone decides, schedules, executes, recovers and completes internal table, partition, replica, leadership, transaction lifecycle and consensus transitions. No public or admin surface offers mechanism-level manipulation, and no production surface offers fault injection.
**Owner.** `architecture`
**On conflict.** Restate the need as intent, policy or bounded read-only observation through the owning surface; drive deliberate internal interleavings with Core-owned deterministic fixtures, never through a production surface.

## R29. Core remains strictly application-independent

**Invariant.** Dependencies flow strictly one-way: downstream applications depend on Core; Core never depends on, imports, references or requires downstream applications (such as Images, Life or Lagrange AI) in its product implementation or qualification suite, and introduces no production API, diagnostic, configuration option or testing dependency solely to accommodate a particular application's tests.
**Owner.** `architecture`
**On conflict.** Extract the general violated Core contract or invariant into a minimal, application-independent Core witness; keep application-specific tests, reproducers and compatibility qualification in the downstream repository; justify any proposed public capability through a general product requirement.
