#!/usr/bin/env bash
# Provision (or tear down) a 6-VM (5 cluster nodes + 1 dedicated client driver)
# Ubuntu + Docker benchmark cluster on Google Cloud (GCP).
#
# Usage:
#   ./docs/benchmarks/cloud/provision-gcp.sh              # creates the 6 VMs and prints HOSTS / SSH_HOSTS
#   ./docs/benchmarks/cloud/provision-gcp.sh --teardown   # deletes the 6 VMs and the firewall rule
#   ./docs/benchmarks/cloud/provision-gcp.sh --place --client-checkout <abs path> [campaign options]
#       # places what the campaign checks for and never obtains itself: every image each role
#       # runs, the harness commit (this checkout's HEAD) in the load generator's checkout with
#       # its dependencies, and the reference client's npm cache; docker, git and Node are checked
#       # first, each placement is verified with the campaign's own check, and a failure is typed
#       # (a provisioning_* code, or that check's code). Needs HOSTS, SSH_HOSTS, SSH_USER,
#       # IMAGE_FAMILY, IMAGE_PROJECT, BOOT_DISK_SIZE, BOOT_DISK_TYPE and FIREWALL_ALLOW as
#       # printed by the create step (recorded for every host), Docker access for SSH_USER on
#       # every VM, and Node at the engines floor on the load generator (--client-node). Pass
#       # the same --targets/--lagrange-image* options the campaign will use.
#
# Every value is named by the operator or is one of the documented defaults below, printed
# before anything is created. The script never probes for a value and adapts, and never
# tolerates a failed step: a missing value is refused with usage (exit 2) before any gcloud
# call, and a failed step exits non-zero naming what failed. The run never reuses a firewall
# rule it did not create: an existing rule of its name is refused (run --teardown first).
#
# Credentials: gcloud runs as the account of the operator's gcloud configuration; the script
# prints that account and the project before creating or deleting anything.
#
# Required:
#   PROJECT_ID           GCP project ID (create, teardown)
#   SSH_USER             SSH username for the benchmark runner (create, --place)
#   SSH_PUBLIC_KEY_FILE  public key installed for SSH_USER on every VM (create); it must exist
#                        and be readable; VMs are never created without it
#   VM_MAX_RUN_DURATION_SECONDS
#                        whole seconds each VM may run (create). Every VM is created with
#                        this provider-enforced maximum run duration and Compute Engine
#                        DELETEs it, boot disk included, when it elapses, whether or not
#                        --teardown ran. VMs are never created without it: an absent or
#                        malformed value is refused before any gcloud call. Choose it to
#                        cover creation, --place, the campaign and teardown; nothing
#                        extends it. --place and --teardown ignore it.
# The lifetime bound has one definition, test/distributed/harness/gcp-vm-lifetime.js, shared
# with the distributed harness's GCPProvisioner; the create step renders its gcloud arguments
# with Node (docs/benchmarks/cloud/gcp-vm-lifetime-args.mjs), so Node must be on PATH here.
# Documented defaults (environment overrides):
#   ZONE            GCP zone (default: us-central1-a)
#   MACHINE_TYPE    Compute Engine machine type (default: e2-standard-4)
#   CLUSTER_PREFIX  Instance name prefix (default: lagrange-bench)
#   NETWORK         VPC network for the VMs and the firewall rule (default: default)
#   BOOT_DISK_SIZE  boot disk size of every VM (default: 50GB)
#   BOOT_DISK_TYPE  boot disk type of every VM (default: pd-ssd; it bears on results)
#   FIREWALL_ALLOW  protocols and ports the intra-cluster rule allows between the VMs
#                   (default: tcp:1-65535,udp:1-65535,icmp)
# Fixed by design: 6 VMs named ${CLUSTER_PREFIX}-1..6 (5 cluster VMs + 1 dedicated client),
# tagged ${CLUSTER_PREFIX}-node; the firewall rule is ${CLUSTER_PREFIX}-internal.
#   IMAGE_FAMILY    VM image family, named together with IMAGE_PROJECT (default, when
#   IMAGE_PROJECT   neither is set: ubuntu-2404-lts-amd64 in ubuntu-os-cloud). The VMs are
#                   created from exactly the named image; the script never looks for
#                   another image (such as a project's pre-baked family) and switches to
#                   it. Naming one without the other is refused before any gcloud call.
# Not pinned (recorded instead): the startup script installs docker.io and git from the
# image's Ubuntu archive; --place records the versions and image ids it observes.

set -euo pipefail

usage() {
  echo "Error: $1" >&2
  echo "See the header of docs/benchmarks/cloud/provision-gcp.sh for every value it needs." >&2
  exit 2
}

fail() {
  echo "Error: $1" >&2
  exit 1
}

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"

if [ "${1:-}" = "--place" ]; then
  shift
  for name in HOSTS SSH_HOSTS SSH_USER IMAGE_FAMILY IMAGE_PROJECT BOOT_DISK_SIZE BOOT_DISK_TYPE FIREWALL_ALLOW; do
    [ -n "${!name:-}" ] || usage "${name} is not set: export it as the create step printed"
  done
  echo "[gcp] Placing images, the harness commit and the reference-client cache..."
  exec node "${REPO_ROOT}/docs/benchmarks/cloud/run-comparative-benchmarks.mjs" --execution-target gcp --provision \
    --hosts "${HOSTS}" --ssh-hosts "${SSH_HOSTS}" --ssh-user "${SSH_USER}" \
    --vm-image-family "${IMAGE_FAMILY}" --vm-image-project "${IMAGE_PROJECT}" \
    --vm-boot-disk-size "${BOOT_DISK_SIZE}" --vm-boot-disk-type "${BOOT_DISK_TYPE}" \
    --vm-firewall-allow "${FIREWALL_ALLOW}" "$@"
fi

DEFAULT_IMAGE_FAMILY="ubuntu-2404-lts-amd64"
DEFAULT_IMAGE_PROJECT="ubuntu-os-cloud"
if [ -n "${IMAGE_FAMILY:-}" ] && [ -n "${IMAGE_PROJECT:-}" ]; then
  :
elif [ -n "${IMAGE_FAMILY:-}" ] || [ -n "${IMAGE_PROJECT:-}" ]; then
  usage "IMAGE_FAMILY and IMAGE_PROJECT name one image together; set both or neither."
fi

[ -n "${PROJECT_ID:-}" ] || usage "PROJECT_ID is not set: export PROJECT_ID=<your-gcp-project-id>"
IMAGE_FAMILY="${IMAGE_FAMILY:-${DEFAULT_IMAGE_FAMILY}}"
IMAGE_PROJECT="${IMAGE_PROJECT:-${DEFAULT_IMAGE_PROJECT}}"
ZONE="${ZONE:-us-central1-a}"
MACHINE_TYPE="${MACHINE_TYPE:-e2-standard-4}"
CLUSTER_PREFIX="${CLUSTER_PREFIX:-lagrange-bench}"
if [[ ! "${CLUSTER_PREFIX}" =~ ^[a-z][-a-z0-9]*$ ]]; then
  usage "CLUSTER_PREFIX must match ^[a-z][-a-z0-9]*$, got '${CLUSTER_PREFIX}'"
fi
NETWORK="${NETWORK:-default}"
BOOT_DISK_SIZE="${BOOT_DISK_SIZE:-50GB}"
BOOT_DISK_TYPE="${BOOT_DISK_TYPE:-pd-ssd}"
FIREWALL_ALLOW="${FIREWALL_ALLOW:-tcp:1-65535,udp:1-65535,icmp}"
NETWORK_TAG="${CLUSTER_PREFIX}-node"
FIREWALL_RULE="${CLUSTER_PREFIX}-internal"

CLUSTER_VM_COUNT="${CLUSTER_VM_COUNT:-6}"
case "${CLUSTER_VM_COUNT}" in
  ''|*[!0-9]*)
    usage "CLUSTER_VM_COUNT must be a whole number of VMs from 2 to 16 (cluster nodes + 1 dedicated client), got '${CLUSTER_VM_COUNT}'" ;;
esac
if [ "${CLUSTER_VM_COUNT}" -lt 2 ] || [ "${CLUSTER_VM_COUNT}" -gt 16 ]; then
  usage "CLUSTER_VM_COUNT must be a whole number of VMs from 2 to 16 (cluster nodes + 1 dedicated client), got '${CLUSTER_VM_COUNT}'"
fi
CLUSTER_DATA_NODE_COUNT="$((CLUSTER_VM_COUNT - 1))"

NODES=()
NODE_INDEX_ALTERNATION=""
for ((i = 1; i <= CLUSTER_VM_COUNT; i++)); do
  NODES+=("${CLUSTER_PREFIX}-${i}")
  if [ -z "${NODE_INDEX_ALTERNATION}" ]; then
    NODE_INDEX_ALTERNATION="${i}"
  else
    NODE_INDEX_ALTERNATION="${NODE_INDEX_ALTERNATION}|${i}"
  fi
done
if [ "${CLUSTER_VM_COUNT}" -eq 6 ]; then
  INSTANCE_NAME_FILTER="name~^${CLUSTER_PREFIX}-[1-6]\$"
else
  INSTANCE_NAME_FILTER="name~^${CLUSTER_PREFIX}-(${NODE_INDEX_ALTERNATION})\$"
fi

campaign_instances() {
  gcloud compute instances list --project="${PROJECT_ID}" --zones="${ZONE}" \
    --filter="${INSTANCE_NAME_FILTER}" --format='value(name)'
}

firewall_rule_names() {
  gcloud compute firewall-rules list --project="${PROJECT_ID}" \
    --filter="name=${FIREWALL_RULE}" --format='value(name)'
}

# The account gcloud acts as (the operator's gcloud configuration), printed with the project.
ACTIVE_ACCOUNT=""
print_account() {
  local account
  account="$(gcloud config get-value account)" || fail "could not read the active gcloud account"
  [ -n "${account}" ] || fail "no active gcloud account: run gcloud auth login"
  ACTIVE_ACCOUNT="${account}"
  echo "[gcp] gcloud account ${account}, project ${PROJECT_ID}"
}

reconcile_spend_ledger() {
  local outcome="$1"
  local cleanup_verified="$2"
  local note="${3:-}"
  if [ -z "${GCP_SPEND_LEDGER_FILE:-}" ]; then
    return 0
  fi
  local extra_args=()
  if [ -n "${SPEND_RESERVATION_ID:-}" ]; then
    extra_args+=(--reservation-id "${SPEND_RESERVATION_ID}")
  else
    extra_args+=(--cluster-prefix "${CLUSTER_PREFIX}")
  fi
  if [ -n "${note}" ]; then
    extra_args+=(--note "${note}")
  fi
  node "${REPO_ROOT}/docs/benchmarks/cloud/gcp-spend-admission.mjs" \
    --reconcile \
    --ledger-file "${GCP_SPEND_LEDGER_FILE}" \
    --outcome "${outcome}" \
    --cleanup-verified "${cleanup_verified}" \
    "${extra_args[@]}" >/dev/null 2>&1 || true
}

cleanup_created_prefix() {
  local cleanup_ok=1
  local present=""
  local rules=""
  local remaining=""
  if present="$(campaign_instances 2>/dev/null)"; then
    for node in "${NODES[@]}"; do
      if printf '%s\n' "${present}" | grep -Fqx "${node}"; then
        if gcloud compute instances delete "${node}" --project="${PROJECT_ID}" --zone="${ZONE}" --quiet; then
          echo "[gcp] partial-create cleanup: deleted VM ${node}" >&2
        else
          echo "[gcp] partial-create cleanup: FAILED to delete VM ${node}" >&2
          cleanup_ok=0
        fi
      fi
    done
  else
    cleanup_ok=0
  fi
  if rules="$(firewall_rule_names 2>/dev/null)"; then
    if [ -n "${rules}" ]; then
      if gcloud compute firewall-rules delete "${FIREWALL_RULE}" --project="${PROJECT_ID}" --quiet; then
        echo "[gcp] partial-create cleanup: deleted firewall rule ${FIREWALL_RULE}" >&2
      else
        echo "[gcp] partial-create cleanup: FAILED to delete firewall rule ${FIREWALL_RULE}" >&2
        cleanup_ok=0
      fi
    fi
  else
    cleanup_ok=0
  fi
  if remaining="$(campaign_instances 2>/dev/null)"; then
    if [ -n "${remaining}" ]; then
      cleanup_ok=0
    fi
  else
    cleanup_ok=0
  fi
  if [ "${cleanup_ok}" -eq 1 ]; then
    reconcile_spend_ledger "partial-create-cleaned" "true" "scoped partial-create cleanup succeeded"
  else
    reconcile_spend_ledger "cleanup-incomplete" "false" "scoped partial-create cleanup incomplete; may still be billed"
  fi
}

if [ "${1:-}" = "--teardown" ]; then
  print_account
  echo "[gcp] Teardown: VMs ${NODES[*]} and firewall rule ${FIREWALL_RULE} in ${PROJECT_ID}/${ZONE}"
  present="$(campaign_instances)" ||
    fail "could not ask which VMs of ${CLUSTER_PREFIX} exist in ${PROJECT_ID}/${ZONE}; nothing was deleted; ${NODES[*]} may still be billed"
  failed=()
  for node in "${NODES[@]}"; do
    if printf '%s\n' "${present}" | grep -Fqx "${node}"; then
      if gcloud compute instances delete "${node}" --project="${PROJECT_ID}" --zone="${ZONE}" --quiet; then
        echo "[gcp] deleted VM ${node}"
      else
        echo "[gcp] FAILED to delete VM ${node}" >&2
        failed+=("VM ${node}")
      fi
    else
      echo "[gcp] VM ${node} already absent"
    fi
  done
  if rules="$(firewall_rule_names)"; then
    if [ -n "${rules}" ]; then
      if gcloud compute firewall-rules delete "${FIREWALL_RULE}" --project="${PROJECT_ID}" --quiet; then
        echo "[gcp] deleted firewall rule ${FIREWALL_RULE}"
      else
        echo "[gcp] FAILED to delete firewall rule ${FIREWALL_RULE}" >&2
        failed+=("firewall rule ${FIREWALL_RULE}")
      fi
    else
      echo "[gcp] firewall rule ${FIREWALL_RULE} already absent"
    fi
  else
    failed+=("firewall rule ${FIREWALL_RULE} (could not ask whether it exists)")
  fi
  if remaining="$(campaign_instances)"; then
    while IFS= read -r node; do
      [ -n "${node}" ] && failed+=("VM ${node} (still present)")
    done <<< "${remaining}"
  else
    failed+=("VMs ${NODES[*]} (could not confirm they are gone)")
  fi
  if [ "${#failed[@]}" -gt 0 ]; then
    reconcile_spend_ledger "cleanup-incomplete" "false" "teardown incomplete"
    printf -v listed '%s; ' "${failed[@]}"
    fail "teardown incomplete; may still be billed: ${listed%; }"
  fi
  reconcile_spend_ledger "torn-down" "true" "teardown verified complete"
  echo "[gcp] Teardown complete: no VM of ${CLUSTER_PREFIX} remains in ${PROJECT_ID}/${ZONE}."
  exit 0
fi

# The lifetime every VM is created with, from its one definition: an absent or malformed
# bound exits 2 here, naming why, before any gcloud call. Never empty once rendered.
LIFETIME_TEXT="$(node "${REPO_ROOT}/docs/benchmarks/cloud/gcp-vm-lifetime-args.mjs" \
  "${VM_MAX_RUN_DURATION_SECONDS:-}")" || exit
read -r -a LIFETIME_ARGS <<< "${LIFETIME_TEXT}"

[ -n "${SSH_USER:-}" ] || usage "SSH_USER is not set: export SSH_USER=<the user the runner connects as>"
[ -n "${SSH_PUBLIC_KEY_FILE:-}" ] ||
  usage "SSH_PUBLIC_KEY_FILE is not set: export SSH_PUBLIC_KEY_FILE=<path to the public key for ${SSH_USER}>"
[ -f "${SSH_PUBLIC_KEY_FILE}" ] && [ -r "${SSH_PUBLIC_KEY_FILE}" ] && [ -s "${SSH_PUBLIC_KEY_FILE}" ] ||
  usage "SSH_PUBLIC_KEY_FILE ${SSH_PUBLIC_KEY_FILE} does not exist, is not readable or is empty"
SSH_PUB_KEY="$(cat "${SSH_PUBLIC_KEY_FILE}")"

# Fail-closed spend custody inputs checked before any gcloud call.
for spend_file_var in GCP_SPEND_APPROVAL_FILE GCP_SPEND_PLAN_FILE GCP_SPEND_MANIFEST_FILE GCP_SPEND_QUOTA_FILE; do
  spend_file_val="${!spend_file_var:-}"
  [ -n "${spend_file_val}" ] || usage "${spend_file_var} is not set: explicit operator spend admission is required before any GCP resource creation"
  [ -f "${spend_file_val}" ] && [ -r "${spend_file_val}" ] && [ -s "${spend_file_val}" ] ||
    usage "${spend_file_var} ${spend_file_val} does not exist, is not readable or is empty"
done
[ -n "${GCP_SPEND_LEDGER_FILE:-}" ] ||
  usage "GCP_SPEND_LEDGER_FILE is not set: an explicit spend reservation ledger path is required before any GCP resource creation"

print_account

SPEND_RESERVATION_ID="$(node "${REPO_ROOT}/docs/benchmarks/cloud/gcp-spend-admission.mjs" \
  --admit \
  --print-reservation-id \
  --approval-file "${GCP_SPEND_APPROVAL_FILE}" \
  --plan-file "${GCP_SPEND_PLAN_FILE}" \
  --manifest-file "${GCP_SPEND_MANIFEST_FILE}" \
  --quota-file "${GCP_SPEND_QUOTA_FILE}" \
  --ledger-file "${GCP_SPEND_LEDGER_FILE}" \
  --project "${PROJECT_ID}" \
  --account "${ACTIVE_ACCOUNT}" \
  --zone "${ZONE}" \
  --cluster-prefix "${CLUSTER_PREFIX}" \
  --machine-type "${MACHINE_TYPE}" \
  --boot-disk-size "${BOOT_DISK_SIZE}" \
  --boot-disk-type "${BOOT_DISK_TYPE}" \
  --vm-count "${CLUSTER_VM_COUNT}" \
  --vm-max-run-duration-seconds "${VM_MAX_RUN_DURATION_SECONDS}")" || exit

echo "[gcp] spend custody admitted: reservation ${SPEND_RESERVATION_ID}"
echo "[gcp] project ${PROJECT_ID}, zone ${ZONE}, machine type ${MACHINE_TYPE}, prefix ${CLUSTER_PREFIX}, network ${NETWORK}"
echo "[gcp] VM image: family ${IMAGE_FAMILY} in project ${IMAGE_PROJECT}"
echo "[gcp] boot disk ${BOOT_DISK_SIZE} ${BOOT_DISK_TYPE}, firewall allows ${FIREWALL_ALLOW}"
echo "[gcp] ssh user ${SSH_USER}, key ${SSH_PUBLIC_KEY_FILE}"
echo "[gcp] VM lifetime: every VM is created with ${LIFETIME_ARGS[*]}"

# The run creates its firewall rule; a rule of that name that already exists was not created
# by this run and is never reused.
if ! rules="$(firewall_rule_names)"; then
  reconcile_spend_ledger "pre-create-aborted" "true" "could not list firewall rules"
  fail "could not ask whether firewall rule ${FIREWALL_RULE} exists in ${PROJECT_ID}"
fi
if [ -n "${rules}" ]; then
  reconcile_spend_ledger "pre-create-aborted" "true" "firewall rule already exists"
  fail "firewall rule ${FIREWALL_RULE} already exists in ${PROJECT_ID}; it is not reused: run ./docs/benchmarks/cloud/provision-gcp.sh --teardown (it deletes it), then create again"
fi

TMP_META=""
CREATE_IN_PROGRESS=1
CLEANUP_DONE=0
on_create_exit() {
  local status=$?
  if [ "${CLEANUP_DONE}" -eq 0 ]; then
    CLEANUP_DONE=1
    if [ "${CREATE_IN_PROGRESS}" -eq 1 ]; then
      cleanup_created_prefix
    fi
    if [ -n "${TMP_META}" ]; then
      rm -f "${TMP_META}"
    fi
  fi
  exit "${status}"
}
trap on_create_exit EXIT INT TERM

echo "[gcp] Creating internal benchmark firewall rule ${FIREWALL_RULE} in ${PROJECT_ID}..."
gcloud compute firewall-rules create "${FIREWALL_RULE}" \
  --project="${PROJECT_ID}" \
  --network="${NETWORK}" \
  --allow="${FIREWALL_ALLOW}" \
  --source-tags="${NETWORK_TAG}" \
  --target-tags="${NETWORK_TAG}" \
  --description="Intra-cluster traffic for Lagrange ${CLUSTER_DATA_NODE_COUNT}-node + 1-client comparative benchmarks"

IMAGE_ARGS=(--image-family="${IMAGE_FAMILY}" --image-project="${IMAGE_PROJECT}")

# Installed unconditionally (apt is idempotent); the versions are not pinned and are
# recorded by --place. A failure here surfaces as --place's typed docker or git refusal.
STARTUP_SCRIPT='#!/usr/bin/env bash
set -euxo pipefail
apt-get update -y
apt-get install -y docker.io git
systemctl enable --now docker
# Docker socket access is NOT granted here: no world-writable socket and no
# blanket group grant to every /home user. The operator grants the one SSH
# user the runner connects as, explicitly (see cloud-reproduction-guide.md).
'

TMP_META="$(mktemp)"
printf '%s\n' "${STARTUP_SCRIPT}" > "${TMP_META}"

META_ARGS=(--metadata-from-file="startup-script=${TMP_META}"
  --metadata="ssh-keys=${SSH_USER}:${SSH_PUB_KEY}")

echo "[gcp] Creating ${CLUSTER_VM_COUNT} identical benchmark VMs (${MACHINE_TYPE}) in ${ZONE}..."
gcloud compute instances create "${NODES[@]}" \
  --project="${PROJECT_ID}" \
  --zone="${ZONE}" \
  --machine-type="${MACHINE_TYPE}" \
  --network="${NETWORK}" \
  "${IMAGE_ARGS[@]}" \
  --boot-disk-size="${BOOT_DISK_SIZE}" \
  --boot-disk-type="${BOOT_DISK_TYPE}" \
  --tags="${NETWORK_TAG}" \
  "${LIFETIME_ARGS[@]}" \
  "${META_ARGS[@]}"

echo "[gcp] Verifying post-create provider lifetime and boot-disk auto-delete readback..."
for node in "${NODES[@]}"; do
  readback_json="$(gcloud compute instances describe "${node}" \
    --project="${PROJECT_ID}" \
    --zone="${ZONE}" \
    --format=json)" || fail "could not read back created VM ${node} for lifetime verification"
  printf '%s' "${readback_json}" | node "${REPO_ROOT}/docs/benchmarks/cloud/gcp-spend-admission.mjs" \
    --verify-readback \
    --expected-max-run-duration-seconds "${VM_MAX_RUN_DURATION_SECONDS}" \
    --expected-instance "${node}" >/dev/null ||
    fail "VM ${node} failed provider lifetime / bootDisk.autoDelete readback verification"
done

echo "[gcp] Resolving internal and external IP addresses..."
INTERNAL_IPS=()
EXTERNAL_IPS=()
for node in "${NODES[@]}"; do
  in_ip="$(gcloud compute instances describe "${node}" \
    --project="${PROJECT_ID}" \
    --zone="${ZONE}" \
    --format='get(networkInterfaces[0].networkIP)')"
  ex_ip="$(gcloud compute instances describe "${node}" \
    --project="${PROJECT_ID}" \
    --zone="${ZONE}" \
    --format='get(networkInterfaces[0].accessConfigs[0].natIP)')"
  [ -n "${in_ip}" ] && [ -n "${ex_ip}" ] ||
    fail "VM ${node} has no internal or external address (internal '${in_ip}', external '${ex_ip}')"
  INTERNAL_IPS+=("${in_ip}")
  EXTERNAL_IPS+=("${ex_ip}")
done

CREATE_IN_PROGRESS=0

HOSTS_CSV="$(IFS=,; echo "${INTERNAL_IPS[*]}")"
SSH_HOSTS_CSV="$(IFS=,; echo "${EXTERNAL_IPS[*]}")"
echo ""
echo "[gcp] ${CLUSTER_VM_COUNT}-VM GCP benchmark cluster provisioned (${CLUSTER_DATA_NODE_COUNT} cluster VMs + 1 dedicated client VM)."
echo "export HOSTS=\"${HOSTS_CSV}\""
echo "export SSH_HOSTS=\"${SSH_HOSTS_CSV}\""
echo "export SSH_USER=\"${SSH_USER}\""
echo "export IMAGE_FAMILY=\"${IMAGE_FAMILY}\""
echo "export IMAGE_PROJECT=\"${IMAGE_PROJECT}\""
echo "export BOOT_DISK_SIZE=\"${BOOT_DISK_SIZE}\""
echo "export BOOT_DISK_TYPE=\"${BOOT_DISK_TYPE}\""
echo "export FIREWALL_ALLOW=\"${FIREWALL_ALLOW}\""
echo ""
echo "Grant Docker access to \${SSH_USER} on each VM yourself (the script does not), put Node >= 22"
echo "on the client VM, then place what the campaign needs (the campaign itself never pulls or fetches):"
echo "  ./docs/benchmarks/cloud/provision-gcp.sh --place --client-checkout <abs path on the client VM> --client-node <node path> [--targets ...] [--lagrange-image <repo@sha256:...>]"
echo "Then preview and run with the same options:"
echo "  node docs/benchmarks/cloud/run-comparative-benchmarks.mjs --execution-target gcp --hosts \"\${HOSTS}\" --ssh-hosts \"\${SSH_HOSTS}\" --ssh-user \"\${SSH_USER}\" --dry-run"
echo "  node docs/benchmarks/cloud/run-comparative-benchmarks.mjs --execution-target gcp --hosts \"\${HOSTS}\" --ssh-hosts \"\${SSH_HOSTS}\" --ssh-user \"\${SSH_USER}\""
echo ""
echo "When finished, tear down all resources with:"
echo "  ./docs/benchmarks/cloud/provision-gcp.sh --teardown"
