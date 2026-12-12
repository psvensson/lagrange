# Organic adaptation scheduling audit

The review covers 2894fb99230ad02e597a55172b854cdf60db7c27 through 6378c4fa6cbac5e1058fbef2a81e6093cb045106. The 90 changed paths comprise 48 production JavaScript files, five generated source indexes, five scripts or ratchet baselines, five Quest records and 27 test, fixture, benchmark or shard files. The audit followed calls from the changed code into existing runtime owners in addition to scanning added lines. A sorted per-path inventory records each original blob and direct clock, timer, microtask or random API matches. Its SHA-256 is 4f314f96e5b8953d6ff97b4d3c08ed17f6653f397bda39f7afe77d4eb71723cb.

## Why the integration proof passed

Hosted CI run [48922887067](https://github.com/psvensson/lagrange/actions/runs/48922887067) selected 1,204 files on the original SHA. Its seed election scheduling fixture tested registration and leadership ordering. Its message-group lifecycle and compaction fixtures exercised service behavior, but the proof never required the supplied clock to advance a scheduled compaction or seed continuation. The charged formation simulation was outside the selected set. The raw release log shows that the strict guard first rejected the interval during replica initialization. Once the interval used the replica clock, the same formation witness independently rejected the seed continuation.

The correction adds advancing-clock cases to previously selected owner files. The timer cases require actual compaction at the certified boundary, timer retirement and in-flight shutdown settlement. The seed case drives the production delegate and observes the four-write boundary before advancing the next turn. The strict production-composed formation file covers the interaction, including repeatability under deterministic charging. A separate native-turn witness checks cooperative fairness.

## Other time and randomness reads

The file-backed split snapshot materializer, foreign-owner cutover wait, local Raft apply and maintenance, and placement sample freshness require inspection at their callers. A caller that supplies authority but loses it at a default constructor is part of the production path. The retired-parent redrive already accepts the workflow scheduler. Passing the same scheduler when constructing that workflow matters for a supplied-clock engine.

The physical benchmark's host deadlines, latency measurements and sampling sleeps belong to its external driver. Five test files use native turns, synthetic timers or elapsed time to observe physical fairness, responsiveness, cancellation or retry behavior. The remaining non-product files have no newly introduced scheduling code. The product diff introduces no new randomness calls. The detached snapshot's existing random filename distinguishes filesystem resources. Its identity does not authorize cutover.

SQLite worker and file operations have physical completion events. A local cooperative yield between chunks on a replica thread, unlike worker I/O itself, must respect the replica's turn owner. The checkpoint cache compares native file modification times in their native domain. The WAL revalidation microtask checks lifecycle and outstanding work after the current stack. It does not own a timer or promise a check-phase cooperative yield. The older merge-cutover activation wait predates the audited range.

## Evidence custody

The paid seven-node campaign lagrange-b3-7n-20261212d ran image europe-north1-docker.pkg.dev/something-2e584/lagrange-bench/lagrange@sha256:7d05470661e8e5487875888b260151b8b54209b41a67552bee4f2358f2361560 on 6378c4fa6cbac5e1058fbef2a81e6093cb045106. The original observations, storage census, teardown evidence, byte manifest and first release failure are retained under that SHA. The successor requires its own release proof.

The dynamic replica factory on the seed has a separate, older composition boundary. Ordinary runtime startup constructs the singleton node without a supplied clock. The strict hosted-seed fixture supplies node time to initial replicas and ends at cache hydration. It does not create an additional replica through that factory. The factory, CREATE caller and core constructor were unchanged across the audited range. The scheduling claims in this repair apply to clocks delivered to their owners. No dynamic replica creation under an injected host clock was established by this witness.

## Corrected clock boundaries

- The message-group timer retains the registering clock and rejects a callback from a retired registration. Closing the port waits for an active compaction and checkpoint. A late initialization error after acquiring leadership retires the associated work before retry. The tests cover the entire group log before port close as well as the certified prefix during the pending checkpoint.
- The initial seed uses the existing bootstrap turn delegate at the same batch and phase boundaries. The native witness rejects both a microtask and a zero-delay timer in place of its check-phase turn.
- Split and merge materialization use the replica clock for supplied-clock elapsed budgets and cooperative turns. The managed cutover wait uses the workflow scheduler, retires observer and timers on settlement or shutdown, and fails closed on redelivery after shutdown. The default SQL workflow and its engine compare retry and execution deadlines in the same time domain.
- Raft apply, cooperative log draining and incremental vacuum on the replica thread consume the supplied turn owner. The normal native path preserves the Node check phase. File and worker completion, compaction thresholds, membership requirements and the retirement decision stay with their respective owners.
- The control-plane sampler shares observation identity and timestamps with the heartbeat. A regression reproduced a wall-clock observation timestamp with the supplied node clock at 4000 ms. The repaired observation uses node time for the stamp and its cache age while preserving the physical clocks used to compute resource metrics. Coverage includes a local sample taken during a pass and rejection of a future remote sample.
