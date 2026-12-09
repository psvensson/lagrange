# Evidence & Diagnostic Logs for Frozen `c8f690f24` (2026-12-09)

Orphan evidence branch preserving raw diagnostic logs, receipts, and spend ledgers without modifying `main` (which remains frozen at `c8f690f24ff427034183b1496733eefca548d157`).

## Contents

1. **`gcp/crossover-7node-c8f690f24-20261209/`** — 7-node 1 GiB GCP Scenario B v3 campaign on `c8f690f24` (stopped early on operator order at ~50m into `r001`, teardown independently verified clean: 0 VMs, 0 disks, 0 firewall rules).
   - `spend/ledger.json`: reconciled `state: "torn-down"`, `cleanupVerified: true`, `actualElapsedSeconds: 4600`.
   - `results/node-logs/*.log`: complete 7-node container logs captured through teardown (strict superset of mid-run snapshots):
     - `node-1` (`10.166.15.238`): `lagrange-node-1ec7d9c386c3.log`
     - `node-2` (`10.166.0.57`): `lagrange-node-c83a0fad3ffc.log`
     - `node-3` (`10.166.0.56`): `lagrange-node-70d952db30e1.log`
     - `node-4` (`10.166.0.54`): `lagrange-node-e95efc523e09.log`
     - `node-5` (`10.166.0.55`): `lagrange-node-a7a233e04d78.log`
     - `node-6` (`10.166.15.198`): `lagrange-node-7a017746deca.log`
     - `node-7` (`10.166.0.61`): `lagrange-node-913ed289fba4.log`
   - `results/stats/`: pre-teardown per-node resource/disk snapshots (`node-{1..7}-stats.txt`) and `vm8-and-snapshot.txt`.
   - `results/{summary-xover7-lagrange.json,research-session-summary.json,raw-observations-xover7-lagrange.ndjson,place.log,provision-create.log,session-timings.txt,campaign-statuses.txt}` and `session.log`.

2. **`lab/crossover-b0-044-c8f690f24-wired/`** — Mandatory 3-physical-machine wired 1 Gbps lab gate on exact `c8f690f24` image (`exitCode: 0`, 16 settled partitions, 2/2 trials oracle-verified, 13m36s).
   - `lagrange/{summary.json,research-session-summary.json,raw-observations.ndjson,node-logs/*.log}` and `run.log`.

3. **`gcp/crossover-7node-362c067ff-20261208/`** — Pre-fix 7-node 1 GiB GCP baseline on `362c067ff` for direct before-vs-after diagnostic verification.
   - `results/node-logs/*.log`, `results/*.json`, `session.log`, `spend/ledger.json`.

4. **`check-release-c8f690f24/`** — Full-corpus `npm run check:release` execution report on `c8f690f24` (`3,027 / 3,030` tests passed; `39/39` static audits + Alloy/TLC passed).
