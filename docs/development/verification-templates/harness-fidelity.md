---
categories: [harness-fidelity]
---

# Verification Template: Test-harness / Fixture Fidelity

For new DT tests, fixtures, or stubs — and for verifying that a green test
binds to the live mechanism. Each item requires an evidence path.

For a major product feature, apply this checklist to its ordinary user journey
under [Major Feature User Journeys](../../../test/guidelines/release-gate.md#major-feature-user-journeys),
including public setup, actual artifact/dependency identity and observed fault
engagement. Keep a bounded repair's narrower predicate and evidence ceiling;
the feature journey does not become every repair's acceptance.

1. **A control that detects the claimed defect.** When a control can discriminate
   the defect, use or reuse it at the real seam for the first focused attempt under
   [Proof Must Reach The Binding Observable](../../../test/guidelines/release-gate.md#proof-must-reach-the-binding-observable).
   Name the behavioral assertion and show the control reaches and fails it;
   preserve the output, not just an exit status. An outer control test can pass
   by correctly observing rejection. Keep that bad execution distinct from
   positive certification. Import, setup, fixture, timeout-before-engagement,
   and missing-method failures do not discriminate the mechanism. State an
   unavailable historical-runtime limitation and use a discriminating control
   where possible; its absence alone does not require a new simulator. The
   sealed proof requirement still governs acceptance.
2. **Stub honesty at the binding seam.** Substitutes consume owner-defined
   shapes and undergo producer conformance; they do not reproduce decision
   logic. Build owner-shaped values through the owner's exported builder,
   canonical contract validator, or the one owner-provided fixture; never
   hand-write a duplicate shape. A fake of a port, router, or adapter fakes
   only the transport or boundary seam documented for substitution, never the
   owner's decisions. Decisions stay with the real owner composed into the test.
   Prefer contract-suite-backed stubs (test/contract/); if none exists for the
   seam, state what the stub simplifies and why it cannot mask the mechanism.
3. **Time fidelity.** What does the fixture compress (poll intervals,
   budgets, hold windows)? For each compressed constant, argue the
   ORDERING of expiries is preserved (window < hold < budget), not just
   the values.
4. **Field fidelity and producer conformance.** Test doubles and hand-built
   records must undergo producer conformance against the owner-defined
   contract. Ops/rows must carry the exact canonical fields the code under test
   branches on (status enums, term, sequence, identifiers); phantom members,
   invented booleans, or missing timestamps must be rejected before
   integration. A missing timestamp can flip a bounded loop into a
   degenerate-stop path; a phantom flag can fake authority that live production
   refuses.
5. **Vacuous assertions.** For each assertion, name the fixture state that
   could make it pass trivially (single-replica role flips are ignored by
   design; empty services tables admit everything) and show it is excluded.
6. **Entry-path and owner fidelity.** Name the real public or internal entry
   path, production factories, decision owners, and durable effects the fixture
   reaches. A green test of an injected helper does not prove production reaches
   it; distinguish source reachability from measured engagement.
7. **Evidence ceiling.** State which dependencies, runtime, network, hosts, and
   storage paths are real and which are substituted. Native and physical service
   claims need their own immutable run witnesses. Multiple containers on one
   host do not establish independent physical failure domains.
8. **Failure and progress fidelity.** Distinguish product, fixture, verifier,
   and execution-unavailable failures, and retain the first artifact. Show
   safety, recovery progress after finite faults clear, and bounded resources
   separately when the contract promises them. Keep a target-not-reached verdict
   separate from the outer scenario failure.
9. **Four mechanical benchmark invariants.** For any benchmark harness, driver,
   or fixture change, verify with negative controls:
   - **Execution identity:** The arm executes the exact mechanism named by its label (compiled `service-cell-v2` WASM service, colocated job, TCP RESP2 Valkey, concurrent 3-slot fan-out) and fails closed with a typed error if that mechanism is missing.
   - **Evidence origin:** Checksums, versions, and receipts come from independent readback of the product under test (`checksumSource: 'observed-storage-readback'`), and `createFakeOltpProduct` / `example/*:fixture` runs are rejected with `ADMISSION_REASON.EMULATED_PRODUCT`.
   - **Explicit absence:** Unmeasured or unavailable dimensions produce `null` / `not-measured` / `blocked` / `unsupported` with typed reason codes rather than `true`, `0`, or planned constants.
   - **Canonical publication:** `scripts/checks/comparative-benchmark-recompute.js` reproduces all published artifacts from raw observations and invalidations while keeping `throughputCommittedPerSec` and `terminalCompletionRatePerSec` distinct.
