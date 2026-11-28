# S2 state at wind-down (2026-11-28)

Current S2 candidate snapshot: `0f87b1bf2f73dcd502163a3d0a0a556ff2891be9`. Worktree
`/mnt/data/peter/projects/.worktrees/main-green-s2b-20261128` (HEAD `8658283ea`) is byte-identical to
it, uncommitted. Experiment snapshots (NOT candidates, refs/snapshots only): base+probe `5ef1968ad529`,
i (candidate+probe) `0b25f623f624`, ii (V7 reverted) `cf38e2aaf416`, iii (V8 reverted) `5469407843a0`,
iv (F1/V1-V2/B3 reverted) `af0ea28aa126`.

## Question
Is the drain test (`test/convergence/dt-placement-owner-formation-drain.test.js`) slower on the S2
candidate than on its base, and if so which S2 change causes it?

## Measurements (wall seconds of the whole file; 11 assertions, 12 with the experiment probe)
| host | arm | round | seconds | note |
|---|---|---|---|---|
| carinas-windows | base ab347e962 | stage 2 | 335.3 | |
| carinas-windows | candidate 7cf5a0e3 | stage 2 | 350.2 | |
| adams-gamla | base 8658283ea | s3 r1 | 430.9 | rerouted from carinas |
| adams-gamla | candidate 0f87b1bf | s3 r1 | 443.2 | rerouted from carinas |
| carinas-windows | base 8658283ea | s3 r2, r3, r4 | - | placement exit 97 before placement-head; no test ran |
| carinas-windows | candidate 0f87b1bf | s3 r2 / r3 | 353.2 / 353.7 | |
| carinas-windows | base 8658283ea | s3 r5 | 338.9 | |
| carinas-windows | base+probe 5ef1968a | exp r1 | 330.7 | CPU user 405.7 s; A1 28.0, ledger 24.1, A8 262.6, WP-F1 13.8 |
| carinas-windows | candidate+probe 0b25f623 | exp r1 | 352.5 | CPU user 430.6 s; A1 28.6, ledger 25.4, A8 281.1, WP-F1 15.2 |
| carinas-windows | V7 reverted cf38e2aa | exp r1 | - | started, stopped by the credit pause; no result |
Also excluded: the 70-file stage-2 batch on adam-laptop (killed at the 600 s budget, not a timing pair) and
three in-process local candidate runs without a valid base (the base export lacked `vendor/`).

## What they show
- Candidate slower in all 6 base/candidate pairs, by 3 to 7 % (4 on carinas-windows, 1 on adams-gamla).
- In the experiment pair, the extra is CPU (+24.9 s user CPU for +21.8 s wall). The scenario did the same
  work (frozen rounds 26/26/19, admissions 92/93/138, world-clock ms identical), spread over every drain
  (A8 sweep +7 %).
- V7 is excluded by mechanism, not by measurement. The scenario composes no SchemaProvisioningJobOwner
  (its sqlQueryEngine is a seam, `test/simulation/formation-sim-node-hosts.js:269-297`), runs in frozen
  time (no timer fires), and the extra is CPU, not waiting.
- Not measured: any base-vs-base pair, so no noise distribution. Which of V8 (admission loop), F1/B3
  (publication selection) or another executed change carries the CPU is unattributed.

## Verdict
undecided. The slowdown is consistent and CPU-bound in every pair, but its cause is unattributed.

## What would decide it
1. In-process, preferred. One drain `runPlacementDrain(LOSING_ORDER)` under `node --cpu-prof`, base and
   candidate interleaved three times each through `tools/heavy.sh`, then `profile-diff.mjs`. This gives
   self time per changed function, then a tight-loop per-call cost of the top function. Ready:
   `stage3/experiment/one-drain.mjs`, `profile-diff.mjs`. The base tree export (now with `vendor/`) is in the
   implementer's scratchpad; any export of `8658283ea` with src, test, scripts, vendor and package.json works.
2. Lab alternative. `stage3/experiment/run-rounds.sh` on carinas-windows: 13 remaining runs (r1 ii, iii,
   iv; r2 and r3 all five arms), plus base-vs-base pairs for the noise distribution.
