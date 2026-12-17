# Repeat the Lagrange A and B runs on GCP

Use this recipe to measure a clean main revision against earlier same-zone Lagrange
research runs. Previewing a workload is free. Creating VMs spends money. Each scenario
has a separate fleet, approval, campaign ID and output directory.

| Scenario | Data VMs + client | Disk per VM | Offered workload | Scheduled work |
| --- | --- | --- | --- | --- |
| A, transactions | 3 + 1 | 50 GB pd-ssd | 2 workers, 5 transactions/s, 100 measured | 1 fresh run |
| B, risk decisions | 7 + 1 | 100 GB pd-ssd | 8 workers at 10/s, 16 at 25/s, 32 at 50/s | 64, 128 and 256 decisions in one deployment |

Both use `e2-standard-4` in `europe-north1-a`, the prepared Ubuntu host image,
host volumes and a 420-second formation limit. B uses RF3 and the B1 primary v3
dataset. Its second and third points reuse the first deployment. Three trials
here mean one allocation and one attempt. A lower offered rate, smaller disk,
different dataset or single B point answers a different question. Label such
runs as diagnostics and record the differences.

## 1. Preview without cloud access

Start a disposable Bash shell in the repository root. Set `SCENARIO=A` or `SCENARIO=B`.
Use the same checkout and shell for the rest of that scenario. The following
uses documentation addresses only. It needs Node, the installed dependencies,
Git, GNU seq and jq. The shell exits on failure.

```bash
set -euo pipefail
umask 077
export ZONE=europe-north1-a GCP_ZONE=europe-north1-a MACHINE_TYPE=e2-standard-4
export VM_HOST_MODE=prepared BOOT_DISK_TYPE=pd-ssd
case "${SCENARIO:?choose A or B}" in
  A)
    export CLUSTER_VM_COUNT=4 BOOT_DISK_SIZE=50GB
    workload=(--profile research --targets lagrange --trials 1 --workers 2
      --offered-rate-per-sec 5 --warmup-operations-per-worker 5 --measured-operations 100)
    ;;
  B)
    export CLUSTER_VM_COUNT=8 BOOT_DISK_SIZE=100GB
    workload=(--profile scenario-b-v3-research --targets lagrange-7node-rf3 --trials 3
      --dataset-profile b1-primary-v3 --warmup-operations-per-worker 4
      --sweep-points w8@10x64,w16@25x128,w32@50x256)
    ;;
  *) echo "Choose A or B" >&2; exit 2 ;;
esac
REVISION=$(git rev-parse --verify HEAD)
export REVISION
changes=$(git status --porcelain)
if [[ -n $changes ]]; then echo "Use a clean checkout" >&2; exit 1; fi
export CLUSTER_PREFIX="lg-${SCENARIO,,}-${REVISION:0:9}-$(date -u +%y%m%d%H%M%S)"
export OUT="$PWD/test-output/research-sessions/$CLUSTER_PREFIX"
mkdir -p "$(dirname "$OUT")"
mkdir "$OUT"
cli=docs/benchmarks/cloud/run-comparative-benchmarks.mjs
provision=docs/benchmarks/cloud/provision-gcp.sh
common=("${workload[@]}" --formation-wait-seconds 420
  --campaign-id "$CLUSTER_PREFIX" --product-commit "$REVISION"
  --storage-root /tmp/lagrange-bench --raw-observations "$OUT/raw-observations.ndjson"
  --output "$OUT/summary.json")
preview_hosts=$(seq -s, -f '192.0.2.%g' 1 "$CLUSTER_VM_COUNT")
node "$cli" --execution-target gcp --dry-run --hosts "$preview_hosts" \
  "${common[@]}" > "$OUT/preview.json"
jq -e '.manifest' "$OUT/preview.json" > "$OUT/manifest.json"
jq '{campaignId, manifestDigest, targets, runs: [.runs[].claimKey]}' "$OUT/manifest.json"
```

Check the output against the table. The preview exercises the workload planner.
It cannot verify an image, host, quota, schedule or permission to spend.

## 2. Bind the image and budget before creating VMs

Keep the two images distinct.

- **Product**. Set `PRODUCT_IMAGE` to the approved registry reference ending in
  `@sha256:<digest>` for this checkout, and `PRODUCT_CONTENT` to its [ordered
  layer digest](cloud-reproduction-guide.md#2-default-the-home-lab), including
  `sha256:`. Confirm the benchmark VM user can pull from that registry. If
  the build exists only as a local tag, arrange an authorized upload before
  freezing the plan. The runner verifies content and configuration across
  Docker stores. Comparing local and remote Docker `.Id` values can reject
  identical content.
- **VM**. Export `IMAGE_PROJECT`, `IMAGE_FAMILY`, `IMAGE_NAME` and `IMAGE_ID`
  for one [prepared host image](cloud-reproduction-guide.md#prepared-host-image-workflow-vm_host_modeprepared).
  Verify its exact name and numeric ID in the project and record them with the
  plan. Keep them fixed across A and B.

Set `PROJECT_ID` and `GCP_ACCOUNT` to the active gcloud project and account,
and `GCP_SPEND_LEDGER_FILE` to the campaign operator's persistent shared ledger
path. Use the same ledger across attempts and teardown. The dry run's
`budgetPreflight` contains defaults, including a 50 GB disk, an unbound
candidate and a seven-node preflight stage for B. Use the campaign stage for
the full sweep. Use the [budget owner](../../test/distributed/harness/scenario-b-seven-node-budget-preflight.js)
to bind the product, runner, registry digest, disk and planned formation time.

```bash
export PROJECT_ID="${PROJECT_ID:?}" GCP_ACCOUNT="${GCP_ACCOUNT:?}"
export GCP_PROJECT_ID="$PROJECT_ID"
export GCP_SPEND_MANIFEST_FILE="$OUT/manifest.json" GCP_SPEND_PLAN_FILE="$OUT/plan.json"
export GCP_SPEND_QUOTA_FILE="$OUT/quota.json" GCP_SPEND_APPROVAL_FILE="$OUT/approval.json"
export GCP_SPEND_LEDGER_FILE="${GCP_SPEND_LEDGER_FILE:?shared absolute ledger path}"
export PRODUCT_IMAGE="${PRODUCT_IMAGE:?supply repository@sha256:digest}"
[[ $PRODUCT_IMAGE =~ ^[^[:space:]@]+@sha256:[0-9a-f]{64}$ ]] || exit 1
[[ ${PRODUCT_CONTENT:?} =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
node --input-type=module <<'JS'
import {readFileSync, writeFileSync} from 'node:fs';
import {buildCampaignSpendPreflight} from './test/distributed/harness/comparative-benchmark-campaign-manifest.js';
const e = process.env;
const manifest = JSON.parse(readFileSync(e.GCP_SPEND_MANIFEST_FILE));
const inputs = {
  stageId: manifest.runs[0].scenario === 'scenarioA' ? 'scenario-a-gcp-campaign' : 'scenario-b-gcp-campaign',
  manifest, executionTarget: 'gcp', project: e.PROJECT_ID, zone: e.ZONE,
  machineType: e.MACHINE_TYPE, clusterPrefix: e.CLUSTER_PREFIX,
  bootDiskSize: e.BOOT_DISK_SIZE, bootDiskType: e.BOOT_DISK_TYPE, maxAttempts: 1,
  candidate: {productCommitSha: e.REVISION, harnessCommitSha: e.REVISION, artifactIdentity: e.PRODUCT_IMAGE},
};
const {phaseBreakdown} = buildCampaignSpendPreflight(inputs);
const plan = buildCampaignSpendPreflight({...inputs,
  phaseBreakdown: {...phaseBreakdown, formationSeconds: manifest.plan.formationWaitSeconds},
});
writeFileSync(e.GCP_SPEND_PLAN_FILE, JSON.stringify(plan, null, 2) + '\n', {flag: 'wx'});
JS
VM_MAX_RUN_DURATION_SECONDS=$(jq -er '.providerLifetimeContract.vmMaxRunDurationSeconds' "$GCP_SPEND_PLAN_FILE")
export VM_MAX_RUN_DURATION_SECONDS
jq '{planDigest, stageId, candidate, quotaRequirements, phaseBreakdown, vmHourAccounting,
  providerLifetimeContract, costEstimate}' "$GCP_SPEND_PLAN_FILE"
```

Review the phase estimates against prior measurements, including provisioning,
load, verification, drain and teardown. The plan estimates cost from dated
prices. It does not report a bill. If the time is insufficient, revise the
phase inputs before seeking approval and produce a fresh plan. Never extend a
running allocation.

Save current spare quota (`availableCpus`, `availableSsdGb`, `availableInstances`,
including IP availability) in `$GCP_SPEND_QUOTA_FILE`. Obtain explicit approval
for the exact plan. Record it in `$GCP_SPEND_APPROVAL_FILE` only after consent.

| Approval fields | Source |
| --- | --- |
| `approved`, `approvedBy`, `expiresAt`, `account` | Named operator, explicit expiry with timezone and active account |
| `project`, `zone`, `stageId`, `campaignAllocationId`, `candidate`, `manifestDigest` | Matching fields in the frozen plan |
| `clusterPrefix`, `approvedPlanDigest` | Plan's `topology.clusterPrefix` and `planDigest` |
| `approvedMaxUsd`, `approvedMaxVmHours`, `approvedMaxLifetimeSeconds` | Operator's limits for that fleet |
| `approvedMaxAttempts`, `allowAutomaticBillableRetries` | One attempt, automatic retries disabled |

Keep the files and ledger private. The provisioner reserves the attempt.
Calling `--admit` as a preview consumes it.

## 3. Run only the authorized plan

Check the prefix is unused for instances, disks and firewall rules in the
project. On a collision, leave the resources alone and plan a fresh prefix.
Set `SSH_USER`, `SSH_PUBLIC_KEY_FILE` and matching `SSH_KEY`. The next block
**creates billable resources**. It arms automatic teardown after successful
creation. On partial creation the provisioner handles cleanup. Check its
result and follow [the closure steps](#4-close-and-check).

```bash
export SSH_USER="${SSH_USER:?}" SSH_PUBLIC_KEY_FILE="${SSH_PUBLIC_KEY_FILE:?}" SSH_KEY="${SSH_KEY:?}"
test -r "$SSH_PUBLIC_KEY_FILE"
test -r "$SSH_KEY"
test "$(git rev-parse HEAD)" = "$REVISION"
changes=$(git status --porcelain)
test -z "$changes"
expected_image_id=${IMAGE_ID:?}
test -n "${IMAGE_NAME:?}"
test -n "${IMAGE_PROJECT:?}"
test -n "${IMAGE_FAMILY:?}"
"$provision" > "$OUT/create.log"
trap '"$provision" --teardown > "$OUT/teardown.log" 2>&1 || { echo "Check teardown.log" >&2; exit 1; }' EXIT
cat "$OUT/create.log"
```

Check the printed exports against the plan and use them in this shell, with
the dedicated client last. Compare the printed image ID with the saved one,
then run `provision-gcp.sh --bootstrap` to retain the
[provider readbacks](cloud-reproduction-guide.md#step-1---provision-vms),
compute `STOP_EPOCH` from the earliest provider `terminationTimestamp` and the
approval expiry, verify SSH host keys through GCP serial port 1 into
`known_hosts`, grant Docker access only to `$SSH_USER` in an isolated
(`ControlMaster=no`) SSH session, and authenticate data VMs to Google Artifact
Registry via the VM metadata token when `$PRODUCT_IMAGE` targets `*.pkg.dev`.
Do not write ad-hoc SSH or timestamp-parsing glue scripts.

Use the same arguments for the assigned-host preview, placement and measurement.
The example assumes the prepared image has Node in `/usr/local/bin` and the
benchmark user has a home in `/home`.

```bash
eval "$(grep -E '^export (HOSTS|SSH_HOSTS|SSH_USER|IMAGE_FAMILY|IMAGE_PROJECT|BOOT_DISK_SIZE|BOOT_DISK_TYPE|FIREWALL_ALLOW|VM_HOST_MODE|IMAGE_NAME|IMAGE_ID)=' "$OUT/create.log")"
test "$IMAGE_ID" = "$expected_image_id"
"$provision" --bootstrap --readback-dir "$OUT/provider-readback" \
  --lagrange-image "$PRODUCT_IMAGE" --approval-file "$GCP_SPEND_APPROVAL_FILE" \
  > "$OUT/bootstrap.log"
eval "$(grep -E '^export (STOP_EPOCH|STOP_TIMESTAMP)=' "$OUT/bootstrap.log")"
placed=("${common[@]}" --ssh-key "${SSH_KEY:?}" --client-checkout "/home/$SSH_USER/lagrange"
  --client-node /usr/local/bin/node --lagrange-image "$PRODUCT_IMAGE"
  --lagrange-image-content "${PRODUCT_CONTENT:?}")
live=(--execution-target gcp --hosts "$HOSTS" --ssh-hosts "$SSH_HOSTS" --ssh-user "$SSH_USER"
  --vm-host-mode "$VM_HOST_MODE" --vm-image-name "$IMAGE_NAME" --vm-image-id "$IMAGE_ID"
  --vm-image-family "$IMAGE_FAMILY" --vm-image-project "$IMAGE_PROJECT"
  --vm-boot-disk-size "$BOOT_DISK_SIZE" --vm-boot-disk-type "$BOOT_DISK_TYPE"
  --vm-firewall-allow "$FIREWALL_ALLOW" "${placed[@]}")
node "$cli" "${live[@]}" --dry-run > "$OUT/assigned.json"
jq -e --slurpfile approved "$GCP_SPEND_MANIFEST_FILE" '.manifest == $approved[0]' "$OUT/assigned.json"
```

Check the assigned roles, VM image and remaining time. If there is enough
time, place and measure once. Both commands share a cutoff that reserves
teardown time and 15 seconds for process shutdown. Exiting this shell runs
the teardown trap. A timeout is a failed attempt.

```bash
reserve=$(jq -er '.phaseBreakdown.teardownSeconds' "$GCP_SPEND_PLAN_FILE")
cutoff=$(( ${STOP_EPOCH:?} - reserve - 15 ))
remaining=$(( cutoff - $(date +%s) ))
test "$remaining" -gt 0
timeout -k 15 "$remaining" "$provision" --place "${placed[@]}" > "$OUT/placement.log"
remaining=$(( cutoff - $(date +%s) ))
test "$remaining" -gt 0
timeout -k 15 "$remaining" node "$cli" "${live[@]}"
exit
```

## 4. Close and check

Review the teardown log and ledger. For incomplete cleanup of an allocation
you own, run `docs/benchmarks/cloud/provision-gcp.sh --teardown` with the
same project, zone, prefix and ledger. The command deletes by prefix. Never
use it on a pre-existing fleet or after a refusal before ownership.
Independently check zero matching VMs, boot disks and firewall rules and confirm
`cleanupVerified: true` in the matching ledger reservation. Reconcile any
uncertain cleanup before proceeding. Preserve the first failure. A new paid
attempt needs its own authority.

Keep the plan, raw observations, summary, semantic evidence and cleanup record
together. Verify the attempted run count, correctness, final reconciliation
and closure. Report formation, load time, throughput, conflicts and client
p50/p95/p99 per point. Compare matching points, separating fresh and retained
data. These are research observations. They cannot establish sustainable
capacity or attribute a change to one optimization.
