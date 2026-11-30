---
categories: [admission-gating]
---

# Verification Template: Admission / Gating / Hold Predicates

For changes to admission checks, planning gates, hold predicates, or
readiness fences. Each item requires an evidence path (file:line / test /
log), not yes/no.

1. **Precheck-predicts-enforcement.** If a precheck exists for a later
   enforcement point, verify the precheck consults the SAME state the
   enforcer does. A precheck that admits what enforcement refuses turns
   transients into client failures. (run-25: `checkProvisioningAdmission`
   consulted storage only; the interlock rejected at `createOperation`.)
2. **Transient vs terminal classification.** Every rejection reason the
   change can emit: is it classified transient/hard where consumers
   branch (e.g. `TRANSIENT_PROVISIONING_SHORTFALL_REASONS`)? Transient
   rejections must follow the owner-defined defer/retry contract within the
   existing budget. Legal refusal and deadline outcomes retain their obligations;
   do not invent a wait or fallback outside that contract.
   (run-24: cohort fail-fast inside a legitimate hold window.)
3. **Which budget governs?** Name the EXISTING budget that bounds any new
   wait; the fix must re-attribute budgets, never raise them (TEST-0021).
4. **Reason-shape fidelity.** Emitted reasons: objects (`{code}`) vs bare
   strings — verify every consumer normalizes the shape the producer emits
   (a `String({code})` mismatch silently defeats classification).
5. **Hold release path.** What OBSERVABLE releases the hold, how does it
   propagate (CDC/cache lag?), and what is the measured release latency vs
   the callers' budgets? (run-27: the spread hold outlived the physical
   spread by learner-promotion + cache propagation.)
6. **Evaluation freshness.** Does the gate evaluate actuals per decision, or
   a cached snapshot that can go stale mid-hold?
7. **Message honesty.** Do blocking messages embed the state ACTUALLY
   examined (the held/blocking entity), not the admitted operation's ids?
   (run-24 forensics mislabel.)
8. **Progress after release.** Under the named finite-failure assumptions,
   show useful work resumes after the blocker clears through the real owner
   path. Separately show admission safety and bounded retained work; a safe
   refusal alone does not establish service progress.
9. **Benchmark claim admission invariants.** For changes to benchmark claim
   admission or fairness/comparability gates, verify all four mechanical
   invariants:
   - **Execution identity:** Reject any run whose observed `executionMode`, compiled service artifact/manifest digests, Valkey wire family (`valkey-resp`), or 3-slot fan-out overlap does not match the configuration's declared mechanism.
   - **Evidence origin:** Reject any run with `emulatedProduct: true`, `driverProvenance: 'fake-oltp-product-fixture'`, placeholder `example/*:fixture` / `0.0.0-fixture-*` product identity, or non-readback dataset checksums (`checksumSource !== 'observed-storage-readback'`).
   - **Explicit absence:** Ensure missing measurements (`dataPlacementBytesMoved: null`, `routingConvergenceMs: null`, missing fairness dimensions, or unexecuted warmups) withhold comparability or admission with typed reasons rather than defaulting to `true` or planned values.
   - **Canonical publication:** Confirm `scripts/checks/comparative-benchmark-recompute.js` deterministically reproduces the admitted matrix and pages from raw observations, keeping `throughputCommittedPerSec` distinct from `terminalCompletionRatePerSec`.
