---
audience: development
documentClass: current
---

# ACTIVE Definitions Inventory

> **Purpose.** Classify every current definition of "ACTIVE" in the system so
> that no two owners can independently answer the same semantic question. It
> backs the active-gate convergence invariant `no-ambiguous-active-owner`
> (the startup active-gate owner is the sole cluster-ACTIVE authority). Each row
> names the producing and consuming source owners so a drift in
> ownership is visible in review, not just in prose.

## Definitions table

| # | Meaning computed | Current producer / binding | Consumer(s) | Treats as authority or evidence? | Should remain authority? |
| --- | --- | --- | --- | --- | --- |
| 1 | `nodes.status = 'active'` — one node's durable lifecycle/liveness publication, separate from the lifecycle controller's legacy status projection | `NodeLifecyclePublication.publish` in `src/control-plane/node-lifecycle-publication.js`; heartbeat and `ReplicaDispatchService.publishNodeLifecycleMessage` supply local/routed intent. `LifecycleController.resolveLegacyState` in `src/bootstrap/lifecycle-controller.js` is the separate local probe projection. | `src/node/node-readiness-policy.js` and the control-plane readiness/liveness owners consume the durable row with lease, incarnation, and connection evidence. | **Node-only authority.** Neither the row nor a local legacy status is a cluster-ACTIVE answer. | **Yes** — durable publication stays with `NodeLifecyclePublication`; local probe state stays with its lifecycle controller. Neither may become a second cluster-ACTIVE authority. |
| 2 | `publishedActive = N/M` membership — which node ids the publication owner has published ACTIVE with a durable readback | `src/control-plane/active-node-publication-snapshots.js` (`publishedActiveNodeIds: Object.freeze([...])`); assembled by `src/control-plane/active-node-projection.js` | `src/control-plane/membership-publication-acknowledgement.js`, `src/control-plane/membership-publication-candidate-derivation.js`, active-gate handoff evidence `src/control-plane/publication-active-gate-handoff-contract-evidence.js` | **Publication-only authority over the published set.** The active-gate owner consumes it as *evidence* (`publishedActiveNodeIds` / `missingPublishedNodeIds`), not as a convergence verdict. | **Yes** — the publication owner is the sole authority over *what is published*. It must never decide cluster-ACTIVE convergence by itself. |
| 3 | `snapshot active = N/M` — the snapshot-coverage projection (how many expected nodes the selected snapshot observes / covers) | `src/diagnostics/topology-convergence-active-gate-normalizers.js` (`completeCoverage = coverage.completeCoverage === true \|\| coverage.snapshotCoverageComplete === true`), (`snapshotCoverageNodeCount`); rendered by `src/diagnostics/topology-convergence-normalizers.js` (`progress = {`) | `src/diagnostics/topology-convergence-graph.js` (`completeCoverage`, `isRepairDeferred`), `src/diagnostics/topology-convergence-edge-resolvers.js` (`progress.snapshotCoverageComplete === true`) | **Projection evidence.** It is an observation the active-gate owner reads; it is not itself a cluster-ACTIVE decision (it can be stale / repair_deferred). | **No** — this is *evidence about coverage*, an input to the single active-gate authority, never the authority. It stays a projection. |
| 4 | `cluster-ACTIVE` gate — the semantic startup convergence decision for the whole cluster | `startup_active_gate_owner`, specified by `architecture/contracts/active-gate-convergence.md`. Its runtime interaction includes `src/control-plane/control-plane-snapshot-owner.js`, `src/control-plane/membership-publication-active-gate-reconcile.js`, and `src/control-plane/publication-active-gate-handoff-contract-evidence.js`. | Admin, diagnostics, and harness consumers render the typed owner contract. `buildActiveGateSnapshotEdge` in `src/diagnostics/topology-convergence-graph.js` is a projection of that evidence, not a new decision authority. | **Sole semantic cluster-ACTIVE authority required by the contract.** Consumers must not promote definitions 1–3, or the diagnostic edge itself, into an independent grant. | **Yes** — the semantic owner retains the decision; projections remain evidence and do not grant node serving permission. |

## Owner-boundary reading

- Definitions **1**, **2**, and **3** are *producer-local facts* (node lifecycle,
  publication membership, snapshot coverage). Each is the authority over its own
  narrow question and must remain so.
- Definition **4** is the *only* semantic answer to "is the cluster ACTIVE".
  The publishedActive=5/5 vs active=1/5 contradiction that motivated this
  inventory is precisely two of these definitions being read as competing
  answers to that one question: the harness observed definition 2 (publication
  evidence, all green) while definition 4 (the active-gate owner) still
  reported deferred because definition 3 (snapshot coverage) was stale under a
  bounded repair backoff. The fix is to re-drive definition 4's owner when its
  evidence advances — not to let the harness promote definitions 1-3 into a
  second cluster-ACTIVE authority.

## Authoritative-discovery repair owner (interaction boundary)

The startup active-gate owner interacts with the authoritative-discovery repair
owner through one typed boundary
(`StartupActiveGateOwner -> AuthoritativeDiscoveryRepairOwner`):

- Repair admission / failure backoff / retry timing / success-evidence reuse /
  whether a previous failure is still binding are owned **solely** by the repair
  owner: `src/admin/admin-service-discovery-repair-methods.js`
  (`ensureAuthoritativeDiscoveryCacheRepair`),
  (`storeFailedAuthoritativeDiscoveryRepair`),
  `src/admin/admin-service-discovery-repair-cache-methods.js`
  (`resolveRecentAuthoritativeDiscoveryRepairFailure` — the failure-deferral
  branch that has **no** `bypassReuse` guard by design, commit `e2797b6c8`).
- The repair owner answers with a typed disposition (`repaired` / `reused` /
  `deferred(retryAfterMs)` / `unavailable`); the active-gate owner alone decides
  whether that evidence suffices for the ACTIVE transition
  (`resolveControlSnapshot` and its `forceAuthoritativeRepair === true` branch
  in `src/control-plane/control-plane-snapshot-owner.js`).
- `forceAuthoritativeRepair` maps to `bypassReuse: true`
  (`src/control-plane/control-plane-snapshot-owner.js`), which skips
  **only** the success-reuse path
  (`src/admin/admin-service-discovery-repair-cache-methods.js`) — it never
  bypasses the failure-deferral. A caller's "force" therefore cannot break the
  anti-storm backoff, and must not.
- **Evidence-revision invalidation (the convergence level-trigger).** The typed
  disposition the repair owner hands the active-gate owner carries an
  `evidenceRevision` (the failed repair's own observation time,
  `resolveRecentAuthoritativeDiscoveryRepairFailure`). While a deferral is still
  binding, the active-gate owner may ask the repair owner — through
  `probeAuthoritativeDiscoveryEvidenceRevision`
  (`src/admin/admin-service-discovery-repair-cache-methods.js`) — for the current
  authoritative evidence revision of the **same failed table(s)** the deferral
  covers. The probe is observation-only: it admits **no** repair, records no
  repair attempt, and never touches the backoff (admission stays keyed by repair
  tables + failure class + time). When the probed authoritative
  `authoritativeObservedAtMs` is materially **newer** than the deferred repair's
  `evidenceRevision`, the deferred failure observation no longer governs the
  ACTIVE meaning, so the active-gate owner re-evaluates freshness against the
  advanced evidence watermark instead of the stale rebuilt snapshot
  (`probeRepairOwnerEvidenceAdvance` in
  `src/control-plane/control-plane-snapshot-owner-evidence-advance.js` and
  `buildEvidenceAdvancedRepairObservation` in
  `src/control-plane/control-plane-snapshot-owner.js`). Same unchanged failed
  evidence → the backoff is honored and the observation stays deferred;
  materially newer owner evidence → the gate converges. This is the single-owner
  decision path: the repair owner stays the sole repair-admission owner, the
  active-gate owner stays the sole ACTIVE-decision owner, and neither derives
  cluster-ACTIVE from `nodes.status` / `publishedActive` / snapshot coverage.
