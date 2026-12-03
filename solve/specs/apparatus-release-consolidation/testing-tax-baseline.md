# Publication timing baseline, December 3, 2026

The four-file repair at `8cbaa15108bd869e632cb6584d194372ea670292`
against `af9f89ff90dd8f30f39e936593926429e352b6c2` took 285 seconds
to reach the test stage. Whole-tree ratchets consumed 216 seconds. The
gate passed at 1,380 seconds, then the push failed at 1,405 seconds after main
advanced. The retained controller log is `/tmp/lagrange-20261203-tooling-publish.log`
(SHA-256 `855b3e4a5574591be349ee71e95aae13fd53403ca5a3c5658f8acff335aeb045`).

The integrated candidate `cbbe002aa451408cf74dffacbc003c3b871dc515`
against `17eed97997d29a177784758827a655db228676d6` reached the test
stage at 297 seconds, passed at 1,334 seconds and published at 1,359 seconds.
The earlier attempt at the same range ended unsuccessfully after 1,175 seconds.
The two controller logs are `/tmp/lagrange-20261203-integrated-publish.log`
and `/tmp/lagrange-20261203-integrated-publish-locked.log` (latter SHA-256
`d7e1d29d0b56743310aa3c2de9b62cf421140afcd84f5dd32cb14d52b86f7cbf`).

Elapsed times below come from the first command start to the last command
finish in the retained post-push manifest report. They exclude the preceding
hook stages. Reports are in the indicated worktree's `test-output/push-gate/<sha>/`.

| Worktree | Exact SHA | Manifest seconds | Change-proof seconds | Result |
| --- | --- | ---: | ---: | --- |
| journey-tooling-20261203 | `8cbaa15108bd869e632cb6584d194372ea670292` | 1095.590 | 1022.912 | Passed |
| scenario-ab-convergence-20261201 | `50915206ef615276b46fe37461a3a8b45a338a43` | 1976.875 | 1897.654 | Failed |
| scenario-ab-convergence-20261201 | `0cc6b04c7c8e2e85dfc53fc97019b0753e828d7a` | 2033.117 | 1955.344 | Failed |

Both failed runs changed the Docker release surface, selection and placement.
Each ran 2,934 tests across five machines. All four focused contract files ran
again inside the corpus. The standalone focused stages took 4.772 and 4.439
seconds respectively. Placement and parallelism differed. These high-risk
changes would still owe broad proof after the proposed integration change.

## Twenty slowest files in the last sample

Maximum recorded duration per test path in `0cc6b04c`'s
`change-proof.json.stdout.txt` (SHA-256
`2da415fdc3104565c78db9fe3167b68f8668c56a768e12e27bcaa126ea5fe998`).
Counted 2,939 anchored per-file result lines across 2,934 paths including
seven failed rows. Different hardware, retries and contention affect these
durations. Product owners can use the ranking to investigate fixture setup
and preserve each test's unique witness before simplifying it.

| Test file | Maximum seconds |
| --- | ---: |
| `test/query/write-exactly-once-property.test.js` | 265.719 |
| `test/query/write-identity-instance.test.js` | 240.637 |
| `test/convergence/dt-placement-owner-formation-drain.test.js` | 216.559 |
| `test/integration/lagrange-server-npm-package.integration.test.js` | 211.103 |
| `test/convergence/dt-formation-joint-admission-release-liveness.test.js` | 168.586 |
| `test/scripts/benchmark-artifact-hooks.test.js` | 165.313 |
| `test/integration/global-index-warm-owner-loss.integration.test.js` | 163.374 |
| `test/integration/pgwire-rollback-recovery.integration.test.js` | 150.631 |
| `test/integration/pgwire-schema-owner-loss.integration.test.js` | 126.839 |
| `test/integration/service-inspect-achieved-readiness.integration.test.js` | 122.857 |
| `test/bootstrap/seed-window-leadership-wait.integration.test.js` | 122.739 |
| `test/distributed/harness/__tests__/scenario-b-all-configurations-campaign.test.js` | 115.169 |
| `test/integration/first-hour-hono-onboarding-replay.integration.test.js` | 111.851 |
| `test/simulation/formation-sim-attribution-isolation.test.js` | 111.774 |
| `test/integration/public-binding-cell-invocation-seam.integration.test.js` | 105.492 |
| `test/integration/nodes-lease-leader-loss.integration.test.js` | 102.086 |
| `test/integration/critical-replica-placement-causal-trace.integration.test.js` | 101.571 |
| `test/service/scenario-b-descendant-adversarial-regressions.test.js` | 99.335 |
| `test/distributed/harness/__tests__/scenario-b-dynamic-investigation-workload.test.js` | 97.011 |
| `test/admin/completed-placement-autonomous-progress.test.js` | 93.029 |

## Commit, publication and hosted CI clocks

On 2026-12-03 the canonical `ci.yml` had 20 completed `push` runs against
`main` starting between 2026-11-25 06:21 UTC and 2026-12-03 11:22 UTC. Count
one latest attempt per run. Eleven succeeded, six failed, and three were
cancelled before the gate job started. For the 17 jobs with start and end
timestamps, median elapsed time was 1,515 seconds and nearest-rank p95 was
7,402 seconds. These include different classes of change. Eleven successful
steps named `Ordinary proof` took 116 to 6,629 seconds (median 698). The 11
successful whole-repository structural analysis steps took 304 to 615 seconds
(median 436). Twelve successful structural regression ratchet steps took 44
to 65 seconds (median 56.5). Step durations omit queuing and skipped steps.

For `cbbe002aa451408cf74dffacbc003c3b871dc515`, the local synchronous
publisher took 1,359 seconds and the independently timed hosted gate took
3,113 seconds. The latter starts at the hosted job's `started_at` and ends at
`completed_at`. The browser run and the retained local publisher receipt
identify the same revision. [Hosted CI run](https://github.com/psvensson/lagrange/actions/runs/47068313876)

The API job rows, original responses and compact calculation inputs are under
`test-output/nightly-lab-verification/20261203-integration-policy/ordinary-commit-cost`.
The SHA-256 of `hosted-job-timing.json` is
`13a3f130b6ccb8616cc31d33c5c102791aa81ff702df206547396b1a24460288`.
The post-cutover population stands at zero. The first twenty ordinary
integration attempts must retain separate clocks for focused local verification,
commit hooks, local synchronous publication and subsequent hosted CI.

Starting with the first integration after the controller cutover, use the
existing publication reports, lab receipts and hosted run links to identify the
first twenty ordinary attempts in chronological order. Retain the selector's
scope, base, candidate SHA (or staged tree), publication result, timestamps and
attempt number even when the candidate refuses, fails or retries. Keep retries
attached to their original attempt and include the elapsed time until it settles.
Record an unfinished phase with its actual stopping time and reason. Count a
later reworked candidate as a new attempt. Classify foundational and unknown
scope from the selector record before counting the ordinary population.

Measure each clock from its own entry to observed completion. For hosted CI
retain both `created_at` to `started_at` (queue) and `started_at` to
`completed_at` (execution), as well as end-to-end time. Include local machine
admission and waits inside the local invocation that incurred them. For each
clock report the number attempted, completed, refused and outstanding. Compute
p50 and p95 from the sorted elapsed times using nearest rank `ceil(p*n)`.
Include failure and refusal observations and completion counts alongside them.
Report any phase with fewer observations than the sample size. Use those first
twenty attempts to assess the 60-second focused verification objective and the
five-minute synchronous publisher objective.

### Ordinary staged-test experiment

Use `test/random/random-source.test.js` at
`a0fa0e0be8f9e0915f5acfc9bc75acafe66a3856`. Change only the equal-seed
assertion's description. At `0cc6b04c7c8e2e85dfc53fc97019b0753e828d7a` the
retained corpus log counted 11,024 assertions in this file and 882 milliseconds
on Adam. That per-file clock excludes gate setup and publication. Time a genuine `git commit` with the repository's
configured hook. For the refusal control, append an unstaged line to the same
file, attempt the commit and verify the original HEAD and entire staged tree
survive. Restore the unstaged line before timing the accepted-path attempt.

The Adam laptop held its existing exclusive machine lock. Linux user and
mount namespaces gave the candidate mapped UID 65532, a private PID and
network namespace, a temporary Git repository, pinned Node 22.23.2 and
read-only verified dependencies. Controls observed no personal home or
credential variables. Docker socket access returned `ENOENT` and an external
TCP connection returned `ENETUNREACH`. A trusted monitor checked the native
CPU package and NVMe composite sensors every two seconds.

The predecessor refused the mixed file after 40.954 seconds at 65% of one
CPU. Its next commit attempt reached the CPU hold threshold of 75°C during
structural analysis. The controller terminated its scope and released its
lock. A separate 40% quota gave the same mixed-file refusal after 105.919
seconds. Both policy versions use that cooler quota for the paired comparison.

At 40%, the predecessor's corrected attempt was still in its test-duplication
scan 3,018.190 seconds after entering the normal hook. The source-duplication
scan had completed. The test-duplication child had run for 120.100 seconds.
The operator stopped the timing experiment at that point to return lab
capacity. The attempt ended with signal 15. Its exact elapsed time is a
lower bound on the time needed to commit. Native process and lock checks
confirmed the original scope, its children and its scratch directory had
been released. This sample carries no successful commit or corpus proof.

On the same host and 40% quota, the revised hook refused the mixed file in
2.631 seconds, compared with 105.919 seconds previously (40.3 times faster).
The revised staged source tree was `6e86877812bece9de3f45feb7eaac11e65f5a831`
on the same predecessor. Its refusal preserved the staged tree
`061ea90aab4d3d470524c369fe2d2918b94fde9a`. Native controls included a
Git-ignored source file, an empty source directory and an independently
calibrated account-level smudge filter. The indexed generator excluded all
three and preserved the original working files.

Restoring only the unstaged line allowed the same staged candidate to commit
in 391.619 seconds as disposable SHA `c3c017724afcccab4d0111470830fac4e6ec5406`.
The original rejected and corrected invocations together took 394.250 seconds,
excluding the operator's edit. All three canonical classification checks and
the source-owner index check passed. The two planning inventories stayed
byte-identical. Against the 3,018.190-second censored predecessor, the corrected
commit saved at least 2,626.571 seconds (87.0%). This comparison covers a single
matching ordinary correction. It measures the commit hook. The two publication
clocks and the post-cutover population are reported separately above.

A second test-only correction on top of that accepted commit took 386.261
seconds and committed as disposable SHA `179eb187b9a7c08ee1c9004631efd649cec4a3ed`.
Each accepted commit changed only the intended test and its exact import-graph
seal. The native monitor took 553 readings during the revised experiment,
with maxima of 64°C CPU and 18.85°C NVMe. The controller confirmed the scope
and scratch directory had been released. The paired successor log is
`adam-candidate-40pct.log` in the evidence directory above, SHA-256
`e87f4bd53db92a918f115ebd8cc28c4b8f567923f71761eee693209a2a098e66`.
The historical positive-path interruption is preserved in
`adam-old-40pct-intentional-interruption.log`, SHA-256
`fe388b0d7c257a8c4e2ce585a5bdae30174a27e96ac55745298361067340b548`.
