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
