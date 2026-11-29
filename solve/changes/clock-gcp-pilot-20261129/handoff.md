# OLTP continuation handoff, 2026-11-29

## Operator boundary

The operator instructed this assistant to leave GCP runs to the local agent,
save all changes, and stop for the day. This assistant has stopped cloud work,
launcher repairs, benchmark publication and PR integration. The local agent
retains the operator's existing instructions and should use the usual existing
GCP execution path. This file records state; it does not request another run.

## Saved code and review

The reviewed implementation is product commit
`795c1ce1ad33d9a707fdbab9ebd87849b69d554a`, based on PR #240 head
`9798519af93c4f9e16fe27532a5e6e9222863785`.
Its tree `fe116f875b770373d018ec99d5ceea55b700409e` is identical to the locally
tested commit `0fc2a2c7c0546fad9c5119d96b1554396f84dc8d`. The differing commit
metadata comes from the connected GitHub publisher; whole-tree equivalence was
verified. PR #240 itself was not updated or merged.

Saved changes:

- `src/raft/raft-rs-operation-port.js` shares one host clock for default Raft
  ports so the existing inbound scheduler can coalesce their wakes. Explicit
  clocks retain their identity. This is the only runtime product-source delta
  between the proposed control and treatment.
- The transaction telemetry join rejects contradictory nonempty transaction or
  session IDs. Missing-ID historical matching behavior was not redesigned.
- Comparative presentation separates research summaries from admitted results.
  Historical numerical measurements were not edited or replaced with estimates.
- `solve/changes/scenario-b-readiness-20261129/review.md` records Scenario B's
  actual implementation gaps and next steps. Full live Scenario B execution for
  all advertised comparative systems is not implemented by these changes.

Targeted Raft, telemetry, warm-session and comparative tests passed, as did the
relevant static/metadata checks and normal pre-commit gates. Proof and independent
review records are retained in the associated `solve/changes/` directories.
This does not claim a full-corpus pass, green PR CI, or a measured OLTP speedup.

## GCP attempts, both finished and cleaned up

| Run | Harness commit | Outcome |
| --- | --- | --- |
| [46275383803](https://github.com/psvensson/lagrange/actions/runs/46275383803) | `d17e37afa8e452fc580cd5372fe97a94a1c2a457` | Setup failed before either arm because SSH consumed the host-loop input. |
| [46276784992](https://github.com/psvensson/lagrange/actions/runs/46276784992) | `a0387f21927be35a6681723623071335d76980bb` | Setup succeeded; both exact images exited before workload execution with the permission error below. |

The first launcher defect was repaired with `ssh -n` on nonstreaming commands.
The independent Bash witness and output are in
`local-validation/ssh-stdin-witness.py` and
`local-validation/ssh-stdin-witness.txt`. Streaming archive inputs remain open.

The second attempt recorded, in both arms:

```text
Error: EACCES: permission denied, open '/app/src/index.js'
```

Both raw records have `execution.state: failed`, `readiness_exhausted`, no
workload observations, and complete container/storage cleanup. Both campaign
summaries report complete client-worktree cleanup. The final provider inventories
for instances, disks and the owned firewall are empty, and cleanup exited 0.
There are no valid new latency or throughput measurements.

The likely build cause to inspect locally is the launcher's global `umask 077`
before creating the product worktrees. The Dockerfile copies those source files
and runs as UID 10001. A restrictive source-tree mode can make the copied files
unreadable. This is a recorded hypothesis from the failure and launcher source,
not an implemented or live-verified repair. Stop was honored; no further repair
or GCP attempt was made.

The second attempt's raw records, summaries and cleanup proof are copied without
modification into `second-run/`. Full artifacts remain on GitHub:

- First: artifact `15315784508`, ZIP SHA-256
  `965fe9043cda5d3fdfd147ced79e47369458006a882e8fa316ae026cad2c8c6f`.
- Second: artifact `15316534495`, ZIP SHA-256
  `1450d589a2371183c0ade7ee6fe3d563cc25f2a681fbebefd8894d7aa17531d2`.

Both downloaded ZIP digests were verified. GitHub artifact retention is 14 days.
The persistent CI controller was an existing shared resource; only the six
experiment-owned VMs, their disks and their firewall were deleted.

## Experimental launcher status

The added workflow and wrapper are preserved for audit, not required as the
local agent's execution route. They call the existing
`docs/benchmarks/cloud/provision-gcp.sh` and
`docs/benchmarks/cloud/run-comparative-benchmarks.mjs`.
The added wrapper caused unnecessary complexity and the first setup defect.
The current wrapper still has the uncorrected restrictive-umask concern above.

The workflow triggers only on pushes to `bench/clock-gcp-20261129`.
Do not push that branch casually: a push starts another GCP job. This handoff is
saved on `work/oltp-handoff-20261129`, which does not match that trigger.
No early-failure-upload enhancement was implemented after the stop instruction.

## Measurement contract for any later authorized comparison

The intended pair used control `9798519af93c4f9e16fe27532a5e6e9222863785` and
treatment `795c1ce1ad33d9a707fdbab9ebd87849b69d554a`, one common harness, the same
three data machines and separate client, and persistent storage. Each arm had
one trial, 100 measured operations, two workers, five warmup operations per
worker and five offered operations per second. Formation allowance was 600
seconds for both, explicitly a research setting rather than proof of the
240-second comparative gate. The existing semantic gate was retained.

Use two actual new raw records for a fresh comparison; do not substitute old
scalar summaries for the control. Keep correctness, complete request accounting,
retry counts and cleanup beside performance numbers. `executionElapsedMs` is
client execution after the queue including retries/backoff; it is not intrinsic
server service time. `queueDelayMs` includes issue lag, while
`workerQueueWaitMs` isolates the worker queue. One pair is a pilot, not a reliable
p99 or a statistically established general speedup.
