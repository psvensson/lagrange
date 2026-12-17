#!/usr/bin/env bash
# Provision (or tear down) a GCP Ubuntu + Docker benchmark cluster (default:
# 6 VMs = 5 cluster nodes + 1 dedicated client driver; configurable 2..16 via
# CLUSTER_VM_COUNT).
#
# Usage:
#   ./docs/benchmarks/cloud/provision-gcp.sh              # creates the VMs and prints HOSTS / SSH_HOSTS
#   ./docs/benchmarks/cloud/provision-gcp.sh --bootstrap [options]
#       # canonical post-create, pre-place host bootstrap: reads back provider lifetime/auto-delete
#       # records, verifies SSH host keys via GCP serial port 1 into known_hosts, grants Docker
#       # access only to SSH_USER and verifies it in a fresh isolated SSH session (ControlMaster=no),
#       # authenticates data hosts to Google Artifact Registry (*.pkg.dev) via VM metadata token
#       # when --lagrange-image targets Artifact Registry, and prints export STOP_EPOCH / STOP_TIMESTAMP.
#   ./docs/benchmarks/cloud/provision-gcp.sh --teardown   # deletes all cluster VMs, lingering disks, and the firewall rule
#   ./docs/benchmarks/cloud/provision-gcp.sh --place --client-checkout <abs path> [campaign options]
#       # places what the campaign checks for and never obtains itself: every image each role
#       # runs, the harness commit (this checkout's HEAD) in the load generator's checkout with
#       # its dependencies, and the reference client's npm cache; docker, git and Node are checked
#       # first, each placement is verified with the campaign's own check, and a failure is typed
#       # (a provisioning_* code, or that check's code). Needs HOSTS, SSH_HOSTS, SSH_USER,
#       # IMAGE_PROJECT, BOOT_DISK_SIZE, BOOT_DISK_TYPE and FIREWALL_ALLOW (plus IMAGE_FAMILY
#       # in standard mode, or VM_HOST_MODE=prepared, IMAGE_NAME and IMAGE_ID in prepared mode)
#       # as printed by the create step (recorded for every host), Docker access for SSH_USER on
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
#   PROJECT_ID           GCP project ID (create, --bootstrap, teardown)
#   ZONE                 GCP zone (required for --bootstrap; create/teardown default: us-central1-a)
#   CLUSTER_PREFIX       Instance name prefix (required for --bootstrap; create/teardown default: lagrange-bench)
#   SSH_HOSTS            Comma-separated external IPs as printed by create (--bootstrap, --place)
#   SSH_USER             SSH username for the benchmark runner (create, --bootstrap, --place)
#   SSH_KEY              Private SSH key matching SSH_PUBLIC_KEY_FILE (--bootstrap)
#   SSH_PUBLIC_KEY_FILE  public key installed for SSH_USER on every VM (create); it must exist
#                        and be readable; VMs are never created without it
#   VM_MAX_RUN_DURATION_SECONDS
#                        whole seconds each VM may run (create, --bootstrap). Every VM is created with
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
#   ZONE              GCP zone (default: us-central1-a)
#   MACHINE_TYPE      Compute Engine machine type (default: e2-standard-4)
#   CLUSTER_PREFIX    Instance name prefix (default: lagrange-bench)
#   CLUSTER_VM_COUNT  Total VMs from 2 to 16 (default: 6 = 5 data + 1 client)
#   NETWORK           VPC network for the VMs and the firewall rule (default: default)
#   BOOT_DISK_SIZE    boot disk size of every VM (default: 50GB)
#   BOOT_DISK_TYPE    boot disk type of every VM (default: pd-ssd; it bears on results)
#   FIREWALL_ALLOW    protocols and ports the intra-cluster rule allows between the VMs
#                     (default: tcp:1-65535,udp:1-65535,icmp)
# Named resources: VMs ${CLUSTER_PREFIX}-1..${CLUSTER_VM_COUNT}, tagged ${CLUSTER_PREFIX}-node;
# the firewall rule is ${CLUSTER_PREFIX}-internal.
#   VM_HOST_MODE    standard (default) or prepared.
#                   - standard: boots the named IMAGE_FAMILY/IMAGE_PROJECT (default
#                     ubuntu-2404-lts-amd64 in ubuntu-os-cloud; naming only one is refused)
#                     and installs docker.io and git from the image's Ubuntu archive on first
#                     boot. Never probes for another image family.
#                   - prepared: boots ONE exact READY immutable VM image in explicit
#                     IMAGE_PROJECT (stock ubuntu-os-cloud is refused), selected via explicit
#                     IMAGE_NAME or resolved once from explicit IMAGE_FAMILY. Passes --image
#                     (never --image-family) to instances create, runs zero package installers
#                     at boot, verifies pre-baked tools and Docker activation (failing closed if
#                     any tool is missing), and exports VM_HOST_MODE, IMAGE_NAME and IMAGE_ID.
#   IMAGE_FAMILY    VM image family (standard: paired with IMAGE_PROJECT, default
#                   ubuntu-2404-lts-amd64 in ubuntu-os-cloud; prepared: optional when IMAGE_NAME
#                   is set, otherwise resolved once to one exact READY image in IMAGE_PROJECT).
#   IMAGE_PROJECT   Project holding the VM image (standard: paired with IMAGE_FAMILY; prepared:
#                   required and cannot be ubuntu-os-cloud).
#   IMAGE_NAME      prepared mode only: exact immutable VM image name in IMAGE_PROJECT (exported
#                   by create in prepared mode and required by --place in prepared mode).
#   IMAGE_ID        Exported by create in prepared mode (resolved numeric image ID) and required
#                   by --place in prepared mode.
# Not pinned in standard mode (recorded instead): the standard startup script installs docker.io
# and git from the image's Ubuntu archive; --place records the versions and image ids it observes.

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
DEFAULT_IMAGE_FAMILY="ubuntu-2404-lts-amd64"
DEFAULT_IMAGE_PROJECT="ubuntu-os-cloud"

validate_vm_host_mode() {
  case "${VM_HOST_MODE}" in
    standard|prepared) ;;
    *) usage "VM_HOST_MODE must be 'standard' or 'prepared', got '${VM_HOST_MODE}'" ;;
  esac
}

validate_gcp_image_token() {
  local var_name="$1"
  local value="$2"
  if [[ ! "${value}" =~ ^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$ ]]; then
    usage "${var_name} must be a valid GCP image identifier (^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$), got '${value}'"
  fi
}

validate_gcp_project_token() {
  local var_name="$1"
  local value="$2"
  if [[ ! "${value}" =~ ^[a-z]([-a-z0-9.:]{0,61}[a-z0-9])?$ ]]; then
    usage "${var_name} must be a valid GCP project identifier, got '${value}'"
  fi
}

validate_gcp_image_id_token() {
  local var_name="$1"
  local value="$2"
  if [[ ! "${value}" =~ ^[0-9]+$ ]]; then
    usage "${var_name} must be a numeric GCP image ID, got '${value}'"
  fi
}

if [ "${1:-}" = "--bootstrap" ]; then
  shift
  for name in PROJECT_ID ZONE CLUSTER_PREFIX SSH_HOSTS SSH_USER SSH_KEY VM_MAX_RUN_DURATION_SECONDS; do
    [ -n "${!name:-}" ] || usage "${name} is not set: export it before running --bootstrap"
  done
  if [[ ! "${CLUSTER_PREFIX}" =~ ^[a-z][-a-z0-9]*$ ]]; then
    usage "CLUSTER_PREFIX must match ^[a-z][-a-z0-9]*$, got '${CLUSTER_PREFIX}'"
  fi
  [ -f "${SSH_KEY}" ] && [ -r "${SSH_KEY}" ] ||
    usage "SSH_KEY ${SSH_KEY} does not exist or is not readable"
  echo "[gcp] Bootstrapping provisioned VMs (provider readback, host keys, isolated Docker grant, registry auth)..." >&2
  exec node "${REPO_ROOT}/docs/benchmarks/cloud/gcp-bench-host-bootstrap.mjs" \
    --project "${PROJECT_ID}" \
    --zone "${ZONE}" \
    --cluster-prefix "${CLUSTER_PREFIX}" \
    --ssh-hosts "${SSH_HOSTS}" \
    --ssh-user "${SSH_USER}" \
    --ssh-key "${SSH_KEY}" \
    --expected-max-run-duration-seconds "${VM_MAX_RUN_DURATION_SECONDS}" \
    "$@"
fi

if [ "${1:-}" = "--place" ]; then
  shift
  VM_HOST_MODE="${VM_HOST_MODE:-standard}"
  validate_vm_host_mode
  if [ "${VM_HOST_MODE}" = "prepared" ]; then
    for name in HOSTS SSH_HOSTS SSH_USER IMAGE_PROJECT IMAGE_NAME IMAGE_ID BOOT_DISK_SIZE BOOT_DISK_TYPE FIREWALL_ALLOW; do
      [ -n "${!name:-}" ] || usage "${name} is not set: export it as the create step printed"
    done
    if [ "${IMAGE_PROJECT}" = "${DEFAULT_IMAGE_PROJECT}" ]; then
      usage "IMAGE_PROJECT cannot be '${DEFAULT_IMAGE_PROJECT}' when VM_HOST_MODE=prepared"
    fi
    validate_gcp_project_token "IMAGE_PROJECT" "${IMAGE_PROJECT}"
    validate_gcp_image_token "IMAGE_NAME" "${IMAGE_NAME}"
    validate_gcp_image_id_token "IMAGE_ID" "${IMAGE_ID}"
    if [ -n "${IMAGE_FAMILY:-}" ]; then
      validate_gcp_image_token "IMAGE_FAMILY" "${IMAGE_FAMILY}"
    fi
    place_vm_args=(
      --vm-host-mode "${VM_HOST_MODE}"
      --vm-image-name "${IMAGE_NAME}"
      --vm-image-id "${IMAGE_ID}"
    )
    if [ -n "${IMAGE_FAMILY:-}" ]; then
      place_vm_args+=(--vm-image-family "${IMAGE_FAMILY}")
    fi
    place_vm_args+=(
      --vm-image-project "${IMAGE_PROJECT}"
      --vm-boot-disk-size "${BOOT_DISK_SIZE}"
      --vm-boot-disk-type "${BOOT_DISK_TYPE}"
      --vm-firewall-allow "${FIREWALL_ALLOW}"
    )
    echo "[gcp] Placing images, the harness commit and the reference-client cache..."
    exec node "${REPO_ROOT}/docs/benchmarks/cloud/run-comparative-benchmarks.mjs" --execution-target gcp --provision \
      --hosts "${HOSTS}" --ssh-hosts "${SSH_HOSTS}" --ssh-user "${SSH_USER}" \
      "${place_vm_args[@]}" "$@"
  fi
  if [ -n "${IMAGE_NAME:-}" ] || [ -n "${IMAGE_ID:-}" ]; then
    usage "IMAGE_NAME and IMAGE_ID require VM_HOST_MODE=prepared"
  fi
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

[ -n "${PROJECT_ID:-}" ] || usage "PROJECT_ID is not set: export PROJECT_ID=<your-gcp-project-id>"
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
for ((i = 1; i <= CLUSTER_VM_COUNT; i++)); do
  NODES+=("${CLUSTER_PREFIX}-${i}")
done

# One properly quoted prefix-wide provider filter for every supported cluster size
# (CLUSTER_VM_COUNT 2..16). Quoting regex/exact values prevents gcloud from misparsing
# filter operators, bounding ordinals to 1..16 with an alphabetic optional disk suffix
# excludes unrelated numeric-suffix campaigns (such as <prefix>-20261204-1 or
# <prefix>-043-1), and non-standard ledger-tracked disks remain covered via TRACKED_DISKS.
INSTANCE_PREFIX_FILTER="name~\"^${CLUSTER_PREFIX}-([1-9]|1[0-6])\$\""
DISK_PREFIX_FILTER="name~\"^${CLUSTER_PREFIX}-([1-9]|1[0-6])(-[a-z][-a-z0-9]*)?\$\""
FIREWALL_NAME_FILTER="name=\"${FIREWALL_RULE}\""

campaign_instances() {
  gcloud compute instances list --project="${PROJECT_ID}" --zones="${ZONE}" \
    --filter="${INSTANCE_PREFIX_FILTER}" --format='value(name)'
}

campaign_disks() {
  gcloud compute disks list --project="${PROJECT_ID}" --zones="${ZONE}" \
    --filter="${DISK_PREFIX_FILTER}" --format='value(name)'
}

firewall_rule_names() {
  gcloud compute firewall-rules list --project="${PROJECT_ID}" \
    --filter="${FIREWALL_NAME_FILTER}" --format='value(name)'
}

unique_nonempty() {
  if [ "$#" -eq 0 ]; then
    return 0
  fi
  printf '%s\n' "$@" | awk 'NF && !seen[$0]++'
}

FAILED_ITEMS=()
PARALLEL_GCLOUD_MAX=8
ACTIVE_TMP_DIRS=()
append_failure() {
  local message="$1"
  local existing
  for existing in "${FAILED_ITEMS[@]+"${FAILED_ITEMS[@]}"}"; do
    if [ "${existing}" = "${message}" ]; then
      return 0
    fi
  done
  FAILED_ITEMS+=("${message}")
}

cleanup_active_tmp_dirs() {
  local dir=""
  for dir in "${ACTIVE_TMP_DIRS[@]+"${ACTIVE_TMP_DIRS[@]}"}"; do
    if [ -n "${dir}" ]; then
      rm -rf "${dir}"
    fi
  done
  ACTIVE_TMP_DIRS=()
}

wait_pid_batch() {
  local pid=""
  for pid in "$@"; do
    wait "${pid}" || true
  done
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

TRACKED_INSTANCES=()
TRACKED_DISKS=()
TRACKED_FIREWALL_RULES=()

load_tracked_resources() {
  TRACKED_INSTANCES=()
  TRACKED_DISKS=()
  TRACKED_FIREWALL_RULES=()
  if [ -z "${GCP_SPEND_LEDGER_FILE:-}" ]; then
    return 0
  fi
  local extra_args=()
  if [ -n "${SPEND_RESERVATION_ID:-}" ]; then
    extra_args+=(--reservation-id "${SPEND_RESERVATION_ID}")
  else
    extra_args+=(--cluster-prefix "${CLUSTER_PREFIX}")
  fi
  local lines=""
  if ! lines="$(node "${REPO_ROOT}/docs/benchmarks/cloud/gcp-spend-admission.mjs" \
    --list-resources \
    --ledger-file "${GCP_SPEND_LEDGER_FILE}" \
    --format lines \
    "${extra_args[@]}")"; then
    echo "[gcp] FAILED to read tracked resources from spend custody ledger ${GCP_SPEND_LEDGER_FILE}" >&2
    return 1
  fi
  local kind="" value=""
  while IFS=' ' read -r kind value; do
    [ -n "${kind}" ] && [ -n "${value}" ] || continue
    case "${kind}" in
      instance) TRACKED_INSTANCES+=("${value}") ;;
      disk) TRACKED_DISKS+=("${value}") ;;
      firewall) TRACKED_FIREWALL_RULES+=("${value}") ;;
    esac
  done <<< "${lines}"
}

record_spend_resources() {
  if [ -z "${GCP_SPEND_LEDGER_FILE:-}" ]; then
    return 0
  fi
  local extra_args=()
  if [ -n "${SPEND_RESERVATION_ID:-}" ]; then
    extra_args+=(--reservation-id "${SPEND_RESERVATION_ID}")
  else
    extra_args+=(--cluster-prefix "${CLUSTER_PREFIX}")
  fi
  node "${REPO_ROOT}/docs/benchmarks/cloud/gcp-spend-admission.mjs" \
    --record-resources \
    --ledger-file "${GCP_SPEND_LEDGER_FILE}" \
    "${extra_args[@]}" "$@" >/dev/null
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
  local err_out=""
  if ! err_out="$(node "${REPO_ROOT}/docs/benchmarks/cloud/gcp-spend-admission.mjs" \
    --reconcile \
    --ledger-file "${GCP_SPEND_LEDGER_FILE}" \
    --outcome "${outcome}" \
    --cleanup-verified "${cleanup_verified}" \
    "${extra_args[@]}" 2>&1 >/dev/null)"; then
    echo "[gcp] FAILED to reconcile spend custody ledger (${GCP_SPEND_LEDGER_FILE}): ${err_out}" >&2
    return 1
  fi
}

is_gcp_not_found() {
  local stderr_text="$1"
  printf '%s\n' "${stderr_text}" | grep -Eqi '(was not found|not found|HTTPError 404)'
}

fold_absent_describe_result() {
  local label="$1"
  local rc_file="$2"
  local err_file="$3"
  local rc=1
  rc="$(cat "${rc_file}" 2>/dev/null || echo 1)"
  local err_text=""
  if [ -f "${err_file}" ]; then
    err_text="$(cat "${err_file}")"
  fi
  if [ "${rc}" -eq 0 ]; then
    append_failure "${label} (still present)"
    return 1
  fi
  if is_gcp_not_found "${err_text}"; then
    return 0
  fi
  if [ -n "${err_text}" ]; then
    printf '%s\n' "${err_text}" >&2
  fi
  append_failure "${label} (could not confirm absent via describe)"
  return 1
}

emit_resource_delete_result() {
  local mode="$1"
  local kind="$2"
  local name="$3"
  local rc="$4"
  local out_file="$5"
  local err_file="$6"
  if [ -s "${out_file}" ]; then
    cat "${out_file}"
  fi
  if [ -s "${err_file}" ]; then
    cat "${err_file}" >&2
  fi
  if [ "${rc}" -eq 0 ]; then
    if [ "${mode}" = "teardown" ]; then
      echo "[gcp] deleted ${kind} ${name}"
    else
      echo "[gcp] partial-create cleanup: deleted ${kind} ${name}" >&2
    fi
  else
    if [ "${mode}" = "teardown" ]; then
      echo "[gcp] FAILED to delete ${kind} ${name}" >&2
    else
      echo "[gcp] partial-create cleanup: FAILED to delete ${kind} ${name}" >&2
    fi
    append_failure "${kind} ${name}"
  fi
}

delete_present_instances_parallel() {
  local mode="$1"
  local present_lines="$2"
  if [ "${#TARGET_VMS[@]}" -eq 0 ]; then
    return 0
  fi
  local work_dir=""
  work_dir="$(mktemp -d)"
  ACTIVE_TMP_DIRS+=("${work_dir}")
  local present_flags=()
  local pids=()
  local idx=0
  local node=""
  for idx in "${!TARGET_VMS[@]}"; do
    node="${TARGET_VMS[${idx}]}"
    if printf '%s\n' "${present_lines}" | grep -Fqx "${node}"; then
      present_flags[${idx}]=1
      (
        local rc=0
        gcloud compute instances delete "${node}" \
          --project="${PROJECT_ID}" --zone="${ZONE}" --quiet \
          >"${work_dir}/vm-${idx}.out" 2>"${work_dir}/vm-${idx}.err" || rc=$?
        printf '%s\n' "${rc}" > "${work_dir}/vm-${idx}.rc"
      ) &
      pids+=("$!")
      if [ "${#pids[@]}" -ge "${PARALLEL_GCLOUD_MAX}" ]; then
        wait_pid_batch "${pids[@]}"
        pids=()
      fi
    else
      present_flags[${idx}]=0
    fi
  done
  if [ "${#pids[@]}" -gt 0 ]; then
    wait_pid_batch "${pids[@]}"
  fi
  for idx in "${!TARGET_VMS[@]}"; do
    node="${TARGET_VMS[${idx}]}"
    if [ "${present_flags[${idx}]}" -eq 1 ]; then
      local rc=1
      rc="$(cat "${work_dir}/vm-${idx}.rc" 2>/dev/null || echo 1)"
      emit_resource_delete_result "${mode}" "VM" "${node}" "${rc}" \
        "${work_dir}/vm-${idx}.out" "${work_dir}/vm-${idx}.err"
    elif [ "${mode}" = "teardown" ]; then
      echo "[gcp] VM ${node} already absent"
    fi
  done
  rm -rf "${work_dir}"
}

probe_and_delete_instances_parallel() {
  if [ "${#TARGET_VMS[@]}" -eq 0 ]; then
    return 0
  fi
  local work_dir=""
  work_dir="$(mktemp -d)"
  ACTIVE_TMP_DIRS+=("${work_dir}")
  local pids=()
  local idx=0
  local node=""
  for idx in "${!TARGET_VMS[@]}"; do
    node="${TARGET_VMS[${idx}]}"
    (
      local rc=0
      gcloud compute instances describe "${node}" --project="${PROJECT_ID}" --zone="${ZONE}" \
        --format='value(name)' >/dev/null 2>"${work_dir}/desc-${idx}.err" || rc=$?
      printf '%s\n' "${rc}" > "${work_dir}/desc-${idx}.rc"
    ) &
    pids+=("$!")
    if [ "${#pids[@]}" -ge "${PARALLEL_GCLOUD_MAX}" ]; then
      wait_pid_batch "${pids[@]}"
      pids=()
    fi
  done
  if [ "${#pids[@]}" -gt 0 ]; then
    wait_pid_batch "${pids[@]}"
    pids=()
  fi
  for idx in "${!TARGET_VMS[@]}"; do
    node="${TARGET_VMS[${idx}]}"
    local desc_rc=1
    desc_rc="$(cat "${work_dir}/desc-${idx}.rc" 2>/dev/null || echo 1)"
    if [ "${desc_rc}" -eq 0 ]; then
      (
        local rc=0
        gcloud compute instances delete "${node}" --project="${PROJECT_ID}" --zone="${ZONE}" \
          --quiet >"${work_dir}/del-${idx}.out" 2>"${work_dir}/del-${idx}.err" || rc=$?
        printf '%s\n' "${rc}" > "${work_dir}/del-${idx}.rc"
      ) &
      pids+=("$!")
      if [ "${#pids[@]}" -ge "${PARALLEL_GCLOUD_MAX}" ]; then
        wait_pid_batch "${pids[@]}"
        pids=()
      fi
    fi
  done
  if [ "${#pids[@]}" -gt 0 ]; then
    wait_pid_batch "${pids[@]}"
  fi
  for idx in "${!TARGET_VMS[@]}"; do
    node="${TARGET_VMS[${idx}]}"
    local desc_rc=1
    desc_rc="$(cat "${work_dir}/desc-${idx}.rc" 2>/dev/null || echo 1)"
    if [ "${desc_rc}" -eq 0 ]; then
      local del_rc=1
      del_rc="$(cat "${work_dir}/del-${idx}.rc" 2>/dev/null || echo 1)"
      emit_resource_delete_result "cleanup" "VM" "${node}" "${del_rc}" \
        "${work_dir}/del-${idx}.out" "${work_dir}/del-${idx}.err"
    else
      local desc_err=""
      desc_err="$(cat "${work_dir}/desc-${idx}.err" 2>/dev/null || true)"
      if ! is_gcp_not_found "${desc_err}" && [ -n "${desc_err}" ]; then
        printf '%s\n' "${desc_err}" >&2
      fi
    fi
  done
  rm -rf "${work_dir}"
}

delete_disks_parallel() {
  local mode="$1"
  shift
  if [ "$#" -eq 0 ]; then
    return 0
  fi
  local disks=("$@")
  local work_dir=""
  work_dir="$(mktemp -d)"
  ACTIVE_TMP_DIRS+=("${work_dir}")
  local pids=()
  local idx=0
  local disk=""
  for idx in "${!disks[@]}"; do
    disk="${disks[${idx}]}"
    (
      local rc=0
      gcloud compute disks delete "${disk}" --project="${PROJECT_ID}" --zone="${ZONE}" --quiet \
        >"${work_dir}/disk-${idx}.out" 2>"${work_dir}/disk-${idx}.err" || rc=$?
      printf '%s\n' "${rc}" > "${work_dir}/disk-${idx}.rc"
    ) &
    pids+=("$!")
    if [ "${#pids[@]}" -ge "${PARALLEL_GCLOUD_MAX}" ]; then
      wait_pid_batch "${pids[@]}"
      pids=()
    fi
  done
  if [ "${#pids[@]}" -gt 0 ]; then
    wait_pid_batch "${pids[@]}"
  fi
  for idx in "${!disks[@]}"; do
    disk="${disks[${idx}]}"
    local rc=1
    rc="$(cat "${work_dir}/disk-${idx}.rc" 2>/dev/null || echo 1)"
    emit_resource_delete_result "${mode}" "disk" "${disk}" "${rc}" \
      "${work_dir}/disk-${idx}.out" "${work_dir}/disk-${idx}.err"
  done
  rm -rf "${work_dir}"
}

probe_and_delete_extra_tracked_disks_parallel() {
  local mode="$1"
  local discovered_lines="$2"
  local extra_disks=()
  local disk=""
  for disk in "${TRACKED_DISKS[@]+"${TRACKED_DISKS[@]}"}"; do
    if printf '%s\n' "${discovered_lines}" | grep -Fqx "${disk}"; then
      continue
    fi
    extra_disks+=("${disk}")
  done
  if [ "${#extra_disks[@]}" -eq 0 ]; then
    return 0
  fi
  local work_dir=""
  work_dir="$(mktemp -d)"
  ACTIVE_TMP_DIRS+=("${work_dir}")
  local pids=()
  local idx=0
  for idx in "${!extra_disks[@]}"; do
    disk="${extra_disks[${idx}]}"
    (
      local rc=0
      gcloud compute disks describe "${disk}" --project="${PROJECT_ID}" --zone="${ZONE}" \
        --format='value(name)' >/dev/null 2>"${work_dir}/desc-${idx}.err" || rc=$?
      printf '%s\n' "${rc}" > "${work_dir}/desc-${idx}.rc"
    ) &
    pids+=("$!")
    if [ "${#pids[@]}" -ge "${PARALLEL_GCLOUD_MAX}" ]; then
      wait_pid_batch "${pids[@]}"
      pids=()
    fi
  done
  if [ "${#pids[@]}" -gt 0 ]; then
    wait_pid_batch "${pids[@]}"
    pids=()
  fi
  for idx in "${!extra_disks[@]}"; do
    disk="${extra_disks[${idx}]}"
    local desc_rc=1
    desc_rc="$(cat "${work_dir}/desc-${idx}.rc" 2>/dev/null || echo 1)"
    if [ "${desc_rc}" -eq 0 ]; then
      (
        local rc=0
        gcloud compute disks delete "${disk}" --project="${PROJECT_ID}" --zone="${ZONE}" --quiet \
          >"${work_dir}/del-${idx}.out" 2>"${work_dir}/del-${idx}.err" || rc=$?
        printf '%s\n' "${rc}" > "${work_dir}/del-${idx}.rc"
      ) &
      pids+=("$!")
      if [ "${#pids[@]}" -ge "${PARALLEL_GCLOUD_MAX}" ]; then
        wait_pid_batch "${pids[@]}"
        pids=()
      fi
    fi
  done
  if [ "${#pids[@]}" -gt 0 ]; then
    wait_pid_batch "${pids[@]}"
  fi
  for idx in "${!extra_disks[@]}"; do
    disk="${extra_disks[${idx}]}"
    local desc_rc=1
    desc_rc="$(cat "${work_dir}/desc-${idx}.rc" 2>/dev/null || echo 1)"
    if [ "${desc_rc}" -eq 0 ]; then
      local del_rc=1
      del_rc="$(cat "${work_dir}/del-${idx}.rc" 2>/dev/null || echo 1)"
      emit_resource_delete_result "${mode}" "disk" "${disk}" "${del_rc}" \
        "${work_dir}/del-${idx}.out" "${work_dir}/del-${idx}.err"
    else
      local desc_err=""
      desc_err="$(cat "${work_dir}/desc-${idx}.err" 2>/dev/null || true)"
      if ! is_gcp_not_found "${desc_err}" && [ -n "${desc_err}" ]; then
        printf '%s\n' "${desc_err}" >&2
      fi
    fi
  done
  rm -rf "${work_dir}"
}

delete_firewall_rules_parallel() {
  local mode="$1"
  local present_rules="$2"
  if [ "${#TARGET_FIREWALL_RULES[@]}" -eq 0 ]; then
    return 0
  fi
  local work_dir=""
  work_dir="$(mktemp -d)"
  ACTIVE_TMP_DIRS+=("${work_dir}")
  local present_flags=()
  local pids=()
  local idx=0
  local rule=""
  for idx in "${!TARGET_FIREWALL_RULES[@]}"; do
    rule="${TARGET_FIREWALL_RULES[${idx}]}"
    if printf '%s\n' "${present_rules}" | grep -Fqx "${rule}"; then
      present_flags[${idx}]=1
      (
        local rc=0
        gcloud compute firewall-rules delete "${rule}" --project="${PROJECT_ID}" --quiet \
          >"${work_dir}/fw-${idx}.out" 2>"${work_dir}/fw-${idx}.err" || rc=$?
        printf '%s\n' "${rc}" > "${work_dir}/fw-${idx}.rc"
      ) &
      pids+=("$!")
      if [ "${#pids[@]}" -ge "${PARALLEL_GCLOUD_MAX}" ]; then
        wait_pid_batch "${pids[@]}"
        pids=()
      fi
    else
      present_flags[${idx}]=0
    fi
  done
  if [ "${#pids[@]}" -gt 0 ]; then
    wait_pid_batch "${pids[@]}"
  fi
  for idx in "${!TARGET_FIREWALL_RULES[@]}"; do
    rule="${TARGET_FIREWALL_RULES[${idx}]}"
    if [ "${present_flags[${idx}]}" -eq 1 ]; then
      local rc=1
      rc="$(cat "${work_dir}/fw-${idx}.rc" 2>/dev/null || echo 1)"
      emit_resource_delete_result "${mode}" "firewall rule" "${rule}" "${rc}" \
        "${work_dir}/fw-${idx}.out" "${work_dir}/fw-${idx}.err"
    elif [ "${mode}" = "teardown" ]; then
      echo "[gcp] firewall rule ${rule} already absent"
    fi
  done
  rm -rf "${work_dir}"
}

verify_cluster_resources_absent() {
  local work_dir=""
  work_dir="$(mktemp -d)"
  ACTIVE_TMP_DIRS+=("${work_dir}")
  local pids=()
  local idx=0
  local item=""

  if [ "${#TARGET_VMS[@]}" -gt 0 ]; then
    for idx in "${!TARGET_VMS[@]}"; do
      item="${TARGET_VMS[${idx}]}"
      (
        local rc=0
        gcloud compute instances describe "${item}" \
          --project="${PROJECT_ID}" --zone="${ZONE}" --format='value(name)' \
          >/dev/null 2>"${work_dir}/vm-${idx}.err" || rc=$?
        printf '%s\n' "${rc}" > "${work_dir}/vm-${idx}.rc"
      ) &
      pids+=("$!")
      if [ "${#pids[@]}" -ge "${PARALLEL_GCLOUD_MAX}" ]; then
        wait_pid_batch "${pids[@]}"
        pids=()
      fi
    done
  fi

  if [ "${#TARGET_DISKS[@]}" -gt 0 ]; then
    for idx in "${!TARGET_DISKS[@]}"; do
      item="${TARGET_DISKS[${idx}]}"
      (
        local rc=0
        gcloud compute disks describe "${item}" \
          --project="${PROJECT_ID}" --zone="${ZONE}" --format='value(name)' \
          >/dev/null 2>"${work_dir}/disk-${idx}.err" || rc=$?
        printf '%s\n' "${rc}" > "${work_dir}/disk-${idx}.rc"
      ) &
      pids+=("$!")
      if [ "${#pids[@]}" -ge "${PARALLEL_GCLOUD_MAX}" ]; then
        wait_pid_batch "${pids[@]}"
        pids=()
      fi
    done
  fi

  if [ "${#TARGET_FIREWALL_RULES[@]}" -gt 0 ]; then
    for idx in "${!TARGET_FIREWALL_RULES[@]}"; do
      item="${TARGET_FIREWALL_RULES[${idx}]}"
      (
        local rc=0
        gcloud compute firewall-rules describe "${item}" \
          --project="${PROJECT_ID}" --format='value(name)' \
          >/dev/null 2>"${work_dir}/fw-${idx}.err" || rc=$?
        printf '%s\n' "${rc}" > "${work_dir}/fw-${idx}.rc"
      ) &
      pids+=("$!")
      if [ "${#pids[@]}" -ge "${PARALLEL_GCLOUD_MAX}" ]; then
        wait_pid_batch "${pids[@]}"
        pids=()
      fi
    done
  fi

  (
    local rc=0
    campaign_instances >"${work_dir}/list-vms.out" 2>"${work_dir}/list-vms.err" || rc=$?
    printf '%s\n' "${rc}" > "${work_dir}/list-vms.rc"
  ) &
  pids+=("$!")
  (
    local rc=0
    campaign_disks >"${work_dir}/list-disks.out" 2>"${work_dir}/list-disks.err" || rc=$?
    printf '%s\n' "${rc}" > "${work_dir}/list-disks.rc"
  ) &
  pids+=("$!")
  (
    local rc=0
    firewall_rule_names >"${work_dir}/list-fw.out" 2>"${work_dir}/list-fw.err" || rc=$?
    printf '%s\n' "${rc}" > "${work_dir}/list-fw.rc"
  ) &
  pids+=("$!")

  if [ "${#pids[@]}" -gt 0 ]; then
    wait_pid_batch "${pids[@]}"
  fi

  if [ "${#TARGET_VMS[@]}" -gt 0 ]; then
    for idx in "${!TARGET_VMS[@]}"; do
      fold_absent_describe_result "VM ${TARGET_VMS[${idx}]}" \
        "${work_dir}/vm-${idx}.rc" "${work_dir}/vm-${idx}.err" || true
    done
  fi
  if [ "${#TARGET_DISKS[@]}" -gt 0 ]; then
    for idx in "${!TARGET_DISKS[@]}"; do
      fold_absent_describe_result "disk ${TARGET_DISKS[${idx}]}" \
        "${work_dir}/disk-${idx}.rc" "${work_dir}/disk-${idx}.err" || true
    done
  fi
  if [ "${#TARGET_FIREWALL_RULES[@]}" -gt 0 ]; then
    for idx in "${!TARGET_FIREWALL_RULES[@]}"; do
      fold_absent_describe_result "firewall rule ${TARGET_FIREWALL_RULES[${idx}]}" \
        "${work_dir}/fw-${idx}.rc" "${work_dir}/fw-${idx}.err" || true
    done
  fi

  local list_rc=1
  list_rc="$(cat "${work_dir}/list-vms.rc" 2>/dev/null || echo 1)"
  if [ "${list_rc}" -eq 0 ]; then
    while IFS= read -r item; do
      if [ -n "${item}" ]; then
        append_failure "VM ${item} (still present)"
      fi
    done < "${work_dir}/list-vms.out"
  else
    [ -s "${work_dir}/list-vms.err" ] && cat "${work_dir}/list-vms.err" >&2
    append_failure "VMs ${TARGET_VMS[*]} (could not confirm they are gone)"
  fi

  list_rc="$(cat "${work_dir}/list-disks.rc" 2>/dev/null || echo 1)"
  if [ "${list_rc}" -eq 0 ]; then
    while IFS= read -r item; do
      if [ -n "${item}" ]; then
        append_failure "disk ${item} (still present)"
      fi
    done < "${work_dir}/list-disks.out"
  else
    [ -s "${work_dir}/list-disks.err" ] && cat "${work_dir}/list-disks.err" >&2
    append_failure "disks of ${CLUSTER_PREFIX} (could not confirm they are gone)"
  fi

  list_rc="$(cat "${work_dir}/list-fw.rc" 2>/dev/null || echo 1)"
  if [ "${list_rc}" -eq 0 ]; then
    while IFS= read -r item; do
      if [ -n "${item}" ]; then
        append_failure "firewall rule ${item} (still present)"
      fi
    done < "${work_dir}/list-fw.out"
  else
    [ -s "${work_dir}/list-fw.err" ] && cat "${work_dir}/list-fw.err" >&2
    append_failure "firewall rule ${FIREWALL_RULE} (could not confirm it is gone)"
  fi

  rm -rf "${work_dir}"
}

cleanup_created_prefix() {
  FAILED_ITEMS=()
  if ! load_tracked_resources; then
    append_failure "spend custody ledger ${GCP_SPEND_LEDGER_FILE} (could not read tracked resources)"
  fi

  local present=""
  local list_vms_ok=1
  if ! present="$(campaign_instances)"; then
    list_vms_ok=0
    append_failure "VMs of ${CLUSTER_PREFIX} (could not list instances during partial-create cleanup)"
  fi

  local discovered_instances=()
  local item=""
  if [ "${list_vms_ok}" -eq 1 ]; then
    while IFS= read -r item; do
      if [ -n "${item}" ]; then
        discovered_instances+=("${item}")
      fi
    done <<< "${present}"
  fi

  TARGET_VMS=()
  while IFS= read -r item; do
    if [ -n "${item}" ]; then
      TARGET_VMS+=("${item}")
    fi
  done < <(unique_nonempty \
    "${NODES[@]}" \
    "${TRACKED_INSTANCES[@]+"${TRACKED_INSTANCES[@]}"}" \
    "${discovered_instances[@]+"${discovered_instances[@]}"}")

  if [ "${list_vms_ok}" -eq 1 ]; then
    delete_present_instances_parallel "cleanup" "${present}"
  else
    # List failed during partial-create cleanup: probe each expected/tracked VM via describe
    # before attempting deletion so we never leave created VMs running behind a list outage.
    probe_and_delete_instances_parallel
  fi

  local present_disks=""
  local discovered_disks=()
  if present_disks="$(campaign_disks)"; then
    while IFS= read -r item; do
      if [ -n "${item}" ]; then
        discovered_disks+=("${item}")
      fi
    done <<< "${present_disks}"
  else
    append_failure "disks of ${CLUSTER_PREFIX} (could not list disks during partial-create cleanup)"
  fi

  TARGET_DISKS=()
  while IFS= read -r item; do
    if [ -n "${item}" ]; then
      TARGET_DISKS+=("${item}")
    fi
  done < <(unique_nonempty \
    "${TARGET_VMS[@]+"${TARGET_VMS[@]}"}" \
    "${TRACKED_DISKS[@]+"${TRACKED_DISKS[@]}"}" \
    "${discovered_disks[@]+"${discovered_disks[@]}"}")

  delete_disks_parallel "cleanup" "${discovered_disks[@]+"${discovered_disks[@]}"}"
  probe_and_delete_extra_tracked_disks_parallel "cleanup" "${present_disks}"

  TARGET_FIREWALL_RULES=()
  while IFS= read -r item; do
    if [ -n "${item}" ]; then
      TARGET_FIREWALL_RULES+=("${item}")
    fi
  done < <(unique_nonempty \
    "${FIREWALL_RULE}" \
    "${TRACKED_FIREWALL_RULES[@]+"${TRACKED_FIREWALL_RULES[@]}"}")

  local rules=""
  if rules="$(firewall_rule_names)"; then
    delete_firewall_rules_parallel "cleanup" "${rules}"
  else
    append_failure "firewall rule ${FIREWALL_RULE} (could not list firewall rules during partial-create cleanup)"
  fi

  verify_cluster_resources_absent

  if [ "${#FAILED_ITEMS[@]}" -eq 0 ]; then
    if ! reconcile_spend_ledger "partial-create-cleaned" "true" "scoped partial-create cleanup verified complete"; then
      echo "[gcp] partial-create cleanup verified resources absent, but spend ledger reconciliation failed" >&2
    fi
  else
    reconcile_spend_ledger "cleanup-incomplete" "false" "scoped partial-create cleanup incomplete; may still be billed" || true
    local listed=""
    printf -v listed '%s; ' "${FAILED_ITEMS[@]}"
    echo "[gcp] partial-create cleanup incomplete; may still be billed: ${listed%; }" >&2
  fi
}

on_teardown_signal() {
  local sig_exit="$1"
  trap - EXIT INT TERM
  cleanup_active_tmp_dirs
  reconcile_spend_ledger "cleanup-incomplete" "false" "teardown interrupted by signal; resources may still be billed" || true
  exit "${sig_exit}"
}

if [ "${1:-}" = "--teardown" ]; then
  trap cleanup_active_tmp_dirs EXIT
  trap 'on_teardown_signal 130' INT
  trap 'on_teardown_signal 143' TERM
  print_account
  FAILED_ITEMS=()
  if ! load_tracked_resources; then
    append_failure "spend custody ledger ${GCP_SPEND_LEDGER_FILE} (could not read tracked resources)"
  fi

  present=""
  if ! present="$(campaign_instances)"; then
    reconcile_spend_ledger "cleanup-incomplete" "false" "teardown failed: could not list instances" || true
    fail "could not ask which VMs of ${CLUSTER_PREFIX} exist in ${PROJECT_ID}/${ZONE}; nothing was deleted; ${NODES[*]} may still be billed"
  fi

  DISCOVERED_INSTANCES=()
  while IFS= read -r item; do
    if [ -n "${item}" ]; then
      DISCOVERED_INSTANCES+=("${item}")
    fi
  done <<< "${present}"

  TARGET_VMS=()
  while IFS= read -r item; do
    if [ -n "${item}" ]; then
      TARGET_VMS+=("${item}")
    fi
  done < <(unique_nonempty \
    "${NODES[@]}" \
    "${TRACKED_INSTANCES[@]+"${TRACKED_INSTANCES[@]}"}" \
    "${DISCOVERED_INSTANCES[@]+"${DISCOVERED_INSTANCES[@]}"}")

  echo "[gcp] Teardown: VMs ${TARGET_VMS[*]} and firewall rule ${FIREWALL_RULE} in ${PROJECT_ID}/${ZONE}"

  delete_present_instances_parallel "teardown" "${present}"

  DISCOVERED_DISKS=()
  present_disks=""
  if present_disks="$(campaign_disks)"; then
    while IFS= read -r item; do
      if [ -n "${item}" ]; then
        DISCOVERED_DISKS+=("${item}")
      fi
    done <<< "${present_disks}"
  else
    append_failure "disks of ${CLUSTER_PREFIX} (could not ask which disks exist)"
  fi

  TARGET_DISKS=()
  while IFS= read -r item; do
    if [ -n "${item}" ]; then
      TARGET_DISKS+=("${item}")
    fi
  done < <(unique_nonempty \
    "${TARGET_VMS[@]+"${TARGET_VMS[@]}"}" \
    "${TRACKED_DISKS[@]+"${TRACKED_DISKS[@]}"}" \
    "${DISCOVERED_DISKS[@]+"${DISCOVERED_DISKS[@]}"}")

  delete_disks_parallel "teardown" "${DISCOVERED_DISKS[@]+"${DISCOVERED_DISKS[@]}"}"

  # Also delete any ledger-tracked disk that was not matched by the prefix-wide disk filter.
  probe_and_delete_extra_tracked_disks_parallel "teardown" "${present_disks}"

  TARGET_FIREWALL_RULES=()
  while IFS= read -r item; do
    if [ -n "${item}" ]; then
      TARGET_FIREWALL_RULES+=("${item}")
    fi
  done < <(unique_nonempty \
    "${FIREWALL_RULE}" \
    "${TRACKED_FIREWALL_RULES[@]+"${TRACKED_FIREWALL_RULES[@]}"}")

  if rules="$(firewall_rule_names)"; then
    delete_firewall_rules_parallel "teardown" "${rules}"
  else
    append_failure "firewall rule ${FIREWALL_RULE} (could not ask whether it exists)"
  fi

  verify_cluster_resources_absent

  if [ "${#FAILED_ITEMS[@]}" -gt 0 ]; then
    reconcile_spend_ledger "cleanup-incomplete" "false" "teardown incomplete" || \
      append_failure "spend custody ledger ${GCP_SPEND_LEDGER_FILE} (reconciliation failed)"
    printf -v listed '%s; ' "${FAILED_ITEMS[@]}"
    fail "teardown incomplete; may still be billed: ${listed%; }"
  fi

  if ! reconcile_spend_ledger "torn-down" "true" "teardown verified complete"; then
    fail "teardown verified zero remaining resources, but failed to reconcile spend custody ledger ${GCP_SPEND_LEDGER_FILE}"
  fi
  echo "[gcp] Teardown complete: no VM of ${CLUSTER_PREFIX} remains in ${PROJECT_ID}/${ZONE}."
  exit 0
fi

VM_HOST_MODE="${VM_HOST_MODE:-standard}"
validate_vm_host_mode
if [ "${VM_HOST_MODE}" = "prepared" ]; then
  [ -n "${IMAGE_PROJECT:-}" ] ||
    usage "IMAGE_PROJECT is required when VM_HOST_MODE=prepared (cannot default to ${DEFAULT_IMAGE_PROJECT})"
  if [ "${IMAGE_PROJECT}" = "${DEFAULT_IMAGE_PROJECT}" ]; then
    usage "IMAGE_PROJECT cannot be '${DEFAULT_IMAGE_PROJECT}' when VM_HOST_MODE=prepared: name the project holding your prepared host image"
  fi
  validate_gcp_project_token "IMAGE_PROJECT" "${IMAGE_PROJECT}"
  if [ -z "${IMAGE_NAME:-}" ] && [ -z "${IMAGE_FAMILY:-}" ]; then
    usage "VM_HOST_MODE=prepared requires explicit IMAGE_NAME or IMAGE_FAMILY (together with IMAGE_PROJECT)"
  fi
  if [ -n "${IMAGE_NAME:-}" ]; then
    validate_gcp_image_token "IMAGE_NAME" "${IMAGE_NAME}"
  fi
  if [ -n "${IMAGE_FAMILY:-}" ]; then
    validate_gcp_image_token "IMAGE_FAMILY" "${IMAGE_FAMILY}"
  fi
else
  if [ -n "${IMAGE_NAME:-}" ]; then
    usage "IMAGE_NAME requires VM_HOST_MODE=prepared"
  fi
  if [ -n "${IMAGE_ID:-}" ]; then
    usage "IMAGE_ID requires VM_HOST_MODE=prepared"
  fi
  if [ -n "${IMAGE_FAMILY:-}" ] && [ -n "${IMAGE_PROJECT:-}" ]; then
    :
  elif [ -n "${IMAGE_FAMILY:-}" ] || [ -n "${IMAGE_PROJECT:-}" ]; then
    usage "IMAGE_FAMILY and IMAGE_PROJECT name one image together; set both or neither."
  fi
  IMAGE_FAMILY="${IMAGE_FAMILY:-${DEFAULT_IMAGE_FAMILY}}"
  IMAGE_PROJECT="${IMAGE_PROJECT:-${DEFAULT_IMAGE_PROJECT}}"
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

RESOLVED_IMAGE_NAME=""
RESOLVED_IMAGE_ID=""
RESOLVED_IMAGE_FAMILY=""

resolve_prepared_vm_image() {
  local image_json=""
  if [ -n "${IMAGE_NAME:-}" ]; then
    image_json="$(gcloud compute images describe "${IMAGE_NAME}" \
      --project="${IMAGE_PROJECT}" --format=json)" ||
      fail "could not describe prepared VM image ${IMAGE_NAME} in project ${IMAGE_PROJECT}"
  else
    image_json="$(gcloud compute images describe-from-family "${IMAGE_FAMILY}" \
      --project="${IMAGE_PROJECT}" --format=json)" ||
      fail "could not resolve prepared VM image from family ${IMAGE_FAMILY} in project ${IMAGE_PROJECT}"
  fi
  local parsed=""
  parsed="$(printf '%s' "${image_json}" | node -e '
    const fs = require("node:fs");
    const expectedName = process.argv[1];
    const expectedFamily = process.argv[2];
    const project = process.argv[3];
    let img;
    try {
      img = JSON.parse(fs.readFileSync(0, "utf8"));
    } catch (err) {
      console.error(`invalid JSON from gcloud compute images describe (${project}): ${err.message}`);
      process.exit(1);
    }
    if (!img || typeof img !== "object" || Array.isArray(img)) {
      console.error(`unexpected image descriptor from project ${project}`);
      process.exit(1);
    }
    const name = typeof img.name === "string" ? img.name.trim() : "";
    const id = img.id !== undefined && img.id !== null ? String(img.id).trim() : "";
    const status = typeof img.status === "string" ? img.status.trim() : "";
    const family = typeof img.family === "string" ? img.family.trim() : "";
    const imageTokenRe = /^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/;
    if (!name || !imageTokenRe.test(name)) {
      console.error(`prepared VM image in project ${project} has missing or invalid name: ${JSON.stringify(img.name)}`);
      process.exit(1);
    }
    if (!id || !/^[0-9]+$/.test(id)) {
      console.error(`prepared VM image ${name} in project ${project} has missing or invalid id: ${JSON.stringify(img.id)}`);
      process.exit(1);
    }
    if (status !== "READY") {
      console.error(`prepared VM image ${name} in project ${project} has status ${JSON.stringify(status)}, expected READY`);
      process.exit(1);
    }
    if (expectedName && name !== expectedName) {
      console.error(`prepared VM image name ${JSON.stringify(name)} does not match requested IMAGE_NAME ${JSON.stringify(expectedName)}`);
      process.exit(1);
    }
    if (expectedFamily && family !== expectedFamily) {
      console.error(`prepared VM image ${name} has family ${JSON.stringify(family)}, expected IMAGE_FAMILY ${JSON.stringify(expectedFamily)}`);
      process.exit(1);
    }
    if (family && !imageTokenRe.test(family)) {
      console.error(`prepared VM image ${name} has invalid family: ${JSON.stringify(family)}`);
      process.exit(1);
    }
    process.stdout.write(`${name}|${id}|${family}\n`);
  ' "${IMAGE_NAME:-}" "${IMAGE_FAMILY:-}" "${IMAGE_PROJECT}")" ||
    fail "prepared VM image validation failed in project ${IMAGE_PROJECT}"
  IFS='|' read -r RESOLVED_IMAGE_NAME RESOLVED_IMAGE_ID RESOLVED_IMAGE_FAMILY <<< "${parsed}"
  [ -n "${RESOLVED_IMAGE_NAME}" ] && [ -n "${RESOLVED_IMAGE_ID}" ] ||
    fail "prepared VM image resolution returned empty image name or id"
  IMAGE_FAMILY="${RESOLVED_IMAGE_FAMILY}"
}

print_account

# Resolve and validate the exact immutable prepared host image ONCE before spend admission
# so a missing, non-READY, or family-mismatched image never consumes a spend attempt.
if [ "${VM_HOST_MODE}" = "prepared" ]; then
  resolve_prepared_vm_image
fi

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
if [ "${VM_HOST_MODE}" = "prepared" ]; then
  echo "[gcp] VM host mode: ${VM_HOST_MODE}"
  echo "[gcp] VM image: name ${RESOLVED_IMAGE_NAME} (id ${RESOLVED_IMAGE_ID}, family ${RESOLVED_IMAGE_FAMILY:-none}) in project ${IMAGE_PROJECT}"
else
  echo "[gcp] VM image: family ${IMAGE_FAMILY} in project ${IMAGE_PROJECT}"
fi
echo "[gcp] boot disk ${BOOT_DISK_SIZE} ${BOOT_DISK_TYPE}, firewall allows ${FIREWALL_ALLOW}"
echo "[gcp] ssh user ${SSH_USER}, key ${SSH_PUBLIC_KEY_FILE}"
echo "[gcp] VM lifetime: every VM is created with ${LIFETIME_ARGS[*]}"

# The run creates its firewall rule; a rule of that name that already exists was not created
# by this run and is never reused.
if ! rules="$(firewall_rule_names)"; then
  reconcile_spend_ledger "pre-create-aborted" "true" "could not list firewall rules" || true
  fail "could not ask whether firewall rule ${FIREWALL_RULE} exists in ${PROJECT_ID}"
fi
if [ -n "${rules}" ]; then
  reconcile_spend_ledger "pre-create-aborted" "true" "firewall rule already exists" || true
  fail "firewall rule ${FIREWALL_RULE} already exists in ${PROJECT_ID}; it is not reused: run ./docs/benchmarks/cloud/provision-gcp.sh --teardown (it deletes it), then create again"
fi

TMP_META=""
READBACK_DIR=""
CREATE_IN_PROGRESS=1
CLEANUP_DONE=0
cleanup_create_tmp_files() {
  if [ -n "${TMP_META}" ]; then
    rm -f "${TMP_META}"
  fi
  if [ -n "${READBACK_DIR}" ]; then
    rm -rf "${READBACK_DIR}"
  fi
  cleanup_active_tmp_dirs
}
on_create_cleanup_signal() {
  local sig_exit="$1"
  trap - EXIT INT TERM
  cleanup_create_tmp_files
  reconcile_spend_ledger "cleanup-incomplete" "false" \
    "partial-create cleanup interrupted by signal; resources may still be billed" || true
  exit "${sig_exit}"
}
run_create_cleanup() {
  if [ "${CLEANUP_DONE}" -ne 0 ]; then
    return 0
  fi
  CLEANUP_DONE=1
  trap 'on_create_cleanup_signal 130' INT
  trap 'on_create_cleanup_signal 143' TERM
  if [ "${CREATE_IN_PROGRESS}" -eq 1 ]; then
    cleanup_created_prefix
  fi
  cleanup_create_tmp_files
}
on_create_exit() {
  local status=$?
  trap - EXIT INT TERM
  run_create_cleanup
  exit "${status}"
}
on_create_signal() {
  local sig_exit="$1"
  trap - EXIT
  run_create_cleanup
  trap - INT TERM
  exit "${sig_exit}"
}
trap on_create_exit EXIT
trap 'on_create_signal 130' INT
trap 'on_create_signal 143' TERM

echo "[gcp] Creating internal benchmark firewall rule ${FIREWALL_RULE} in ${PROJECT_ID}..."
gcloud compute firewall-rules create "${FIREWALL_RULE}" \
  --project="${PROJECT_ID}" \
  --network="${NETWORK}" \
  --allow="${FIREWALL_ALLOW}" \
  --source-tags="${NETWORK_TAG}" \
  --target-tags="${NETWORK_TAG}" \
  --description="Intra-cluster traffic for Lagrange ${CLUSTER_DATA_NODE_COUNT}-node + 1-client comparative benchmarks"

record_spend_resources --firewall-rule "${FIREWALL_RULE}"

if [ "${VM_HOST_MODE}" = "prepared" ]; then
  IMAGE_ARGS=(--image="${RESOLVED_IMAGE_NAME}" --image-project="${IMAGE_PROJECT}")
  # Prepared host images carry all required tools pre-baked; never install packages at boot.
  # Fail closed if any required tool is absent or Docker fails to activate.
  STARTUP_SCRIPT='#!/usr/bin/env bash
set -euo pipefail
missing_tools=()
for tool in docker git node npm curl tar ip tc ping awk; do
  if ! command -v "${tool}" >/dev/null 2>&1; then
    missing_tools+=("${tool}")
  fi
done
if [ "${#missing_tools[@]}" -gt 0 ]; then
  echo "Error: prepared host image is missing required tools: ${missing_tools[*]}" >&2
  exit 1
fi
systemctl enable --now docker
if ! systemctl is-active --quiet docker; then
  echo "Error: docker service is not active on prepared host image" >&2
  exit 1
fi
# Docker socket access is NOT broadened here: no world-writable socket and no
# blanket group grant. The operator grants Docker access to the one SSH user
# explicitly (see cloud-reproduction-guide.md).
'
else
  IMAGE_ARGS=(--image-family="${IMAGE_FAMILY}" --image-project="${IMAGE_PROJECT}")
  # Installed unconditionally (apt is idempotent); the versions are not pinned and are
  # recorded by --place. A failure here surfaces as --place's typed docker or git refusal.
  # First-boot Ubuntu images run apt-daily/unattended-upgrades concurrently, holding
  # /var/lib/apt/lists/lock (which DPkg::Lock::Timeout does not cover) and
  # /var/lib/dpkg/lock-frontend; bound each apt-get phase to 240s with noninteractive
  # mode, DPkg::Lock::Timeout, Acquire::Retries and bounded lock-contention retries.
  STARTUP_SCRIPT='#!/usr/bin/env bash
set -euxo pipefail
export DEBIAN_FRONTEND=noninteractive
apt_run() {
  local deadline=$((SECONDS + 240))
  while true; do
    local remaining=$((deadline - SECONDS))
    if [ "${remaining}" -le 0 ]; then
      remaining=1
    fi
    if apt-get -o "DPkg::Lock::Timeout=${remaining}" -o Acquire::Retries=3 "$@"; then
      return 0
    fi
    if [ "${SECONDS}" -ge "${deadline}" ]; then
      return 1
    fi
    sleep 5
  done
}
apt_run update -y
apt_run install -y docker.io git
systemctl enable --now docker
# Docker socket access is NOT granted here: no world-writable socket and no
# blanket group grant to every /home user. The operator grants the one SSH
# user the runner connects as, explicitly (see cloud-reproduction-guide.md).
'
fi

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

echo "[gcp] Verifying post-create provider lifetime, boot-disk auto-delete, source image, and addresses..."
READBACK_DIR="$(mktemp -d)"
verify_boot_disk_image=0
if [ -n "${RESOLVED_IMAGE_ID}" ] || [ -n "${RESOLVED_IMAGE_NAME}" ]; then
  verify_boot_disk_image=1
fi
describe_pids=()
for idx in "${!NODES[@]}"; do
  node="${NODES[${idx}]}"
  (
    rc=0
    gcloud compute instances describe "${node}" \
      --project="${PROJECT_ID}" \
      --zone="${ZONE}" \
      --format=json \
      >"${READBACK_DIR}/${idx}.json" 2>"${READBACK_DIR}/${idx}.err" || rc=$?
    printf '%s\n' "${rc}" > "${READBACK_DIR}/${idx}.rc"
    if [ "${verify_boot_disk_image}" -eq 1 ]; then
      disk_rc=0
      gcloud compute disks describe "${node}" \
        --project="${PROJECT_ID}" \
        --zone="${ZONE}" \
        --format=json \
        >"${READBACK_DIR}/${idx}.disk.json" 2>"${READBACK_DIR}/${idx}.disk.err" || disk_rc=$?
      printf '%s\n' "${disk_rc}" > "${READBACK_DIR}/${idx}.disk.rc"
    fi
  ) &
  describe_pids+=("$!")
  if [ "${#describe_pids[@]}" -ge "${PARALLEL_GCLOUD_MAX}" ]; then
    wait_pid_batch "${describe_pids[@]}"
    describe_pids=()
  fi
done
if [ "${#describe_pids[@]}" -gt 0 ]; then
  wait_pid_batch "${describe_pids[@]}"
fi

readback_entry_args=()
boot_disk_readback_args=()
failed_describe_nodes=()
failed_disk_describe_nodes=()
for idx in "${!NODES[@]}"; do
  node="${NODES[${idx}]}"
  desc_rc="$(cat "${READBACK_DIR}/${idx}.rc" 2>/dev/null || echo 1)"
  if [ "${desc_rc}" -ne 0 ]; then
    if [ -s "${READBACK_DIR}/${idx}.err" ]; then
      cat "${READBACK_DIR}/${idx}.err" >&2
    fi
    failed_describe_nodes+=("${node}")
    continue
  fi
  readback_entry_args+=(--readback-entry "${node}=${READBACK_DIR}/${idx}.json")
  if [ "${verify_boot_disk_image}" -eq 1 ]; then
    disk_rc="$(cat "${READBACK_DIR}/${idx}.disk.rc" 2>/dev/null || echo 1)"
    if [ "${disk_rc}" -ne 0 ]; then
      if [ -s "${READBACK_DIR}/${idx}.disk.err" ]; then
        cat "${READBACK_DIR}/${idx}.disk.err" >&2
      fi
      failed_disk_describe_nodes+=("${node}")
    else
      boot_disk_readback_args+=(--boot-disk-readback-entry "${node}=${READBACK_DIR}/${idx}.disk.json")
    fi
  fi
done

if [ "${verify_boot_disk_image}" -eq 1 ]; then
  boot_disk_readback_args+=(
    --expected-source-image-id "${RESOLVED_IMAGE_ID}"
    --expected-source-image-name "${RESOLVED_IMAGE_NAME}"
  )
fi

readback_addresses=""
readback_batch_rc=0
if [ "${#readback_entry_args[@]}" -gt 0 ]; then
  readback_addresses="$(node "${REPO_ROOT}/docs/benchmarks/cloud/gcp-spend-admission.mjs" \
    --verify-readback-batch \
    --format addresses \
    --ledger-file "${GCP_SPEND_LEDGER_FILE}" \
    --reservation-id "${SPEND_RESERVATION_ID}" \
    --expected-max-run-duration-seconds "${VM_MAX_RUN_DURATION_SECONDS}" \
    "${readback_entry_args[@]}" \
    "${boot_disk_readback_args[@]+"${boot_disk_readback_args[@]}"}")" || readback_batch_rc=$?
fi
if [ "${#failed_describe_nodes[@]}" -gt 0 ]; then
  fail "could not read back created VM ${failed_describe_nodes[0]} for lifetime verification"
fi
if [ "${#failed_disk_describe_nodes[@]}" -gt 0 ]; then
  fail "could not read back boot disk for created VM ${failed_disk_describe_nodes[0]} for sourceImageId verification"
fi
if [ "${readback_batch_rc}" -ne 0 ]; then
  fail "provider lifetime / bootDisk.autoDelete / sourceImage / address readback verification failed"
fi

INTERNAL_IPS=()
EXTERNAL_IPS=()
while IFS=' ' read -r in_ip ex_ip; do
  [ -n "${in_ip}" ] && [ -n "${ex_ip}" ] ||
    fail "provider readback verification returned malformed address entry"
  INTERNAL_IPS+=("${in_ip}")
  EXTERNAL_IPS+=("${ex_ip}")
done <<< "${readback_addresses}"
if [ "${#INTERNAL_IPS[@]}" -ne "${#NODES[@]}" ] || [ "${#EXTERNAL_IPS[@]}" -ne "${#NODES[@]}" ]; then
  fail "provider readback verification returned ${#INTERNAL_IPS[@]} addresses for ${#NODES[@]} VMs"
fi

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
if [ "${VM_HOST_MODE}" = "prepared" ]; then
  echo "export VM_HOST_MODE=\"${VM_HOST_MODE}\""
  echo "export IMAGE_NAME=\"${RESOLVED_IMAGE_NAME}\""
  echo "export IMAGE_ID=\"${RESOLVED_IMAGE_ID}\""
fi
echo ""
if [ "${VM_HOST_MODE}" = "prepared" ]; then
  echo "Prepared host image ${RESOLVED_IMAGE_NAME} (id ${RESOLVED_IMAGE_ID}) already carries Docker, git, Node and curl."
  echo "Bootstrap host keys, isolated Docker access for \${SSH_USER}, provider readbacks, and optional Artifact Registry auth:"
  echo "  ./docs/benchmarks/cloud/provision-gcp.sh --bootstrap --readback-dir <dir> [--lagrange-image <repo@sha256:...>] [--approval-file <path>]"
  echo "Then place what the campaign needs:"
  echo "  ./docs/benchmarks/cloud/provision-gcp.sh --place --client-checkout <abs path on the client VM> --client-node <node path> [--targets ...] [--lagrange-image <repo@sha256:...>]"
  echo "Then preview and run with the same options (recording the prepared host image in substrate.hostImage):"
  FAMILY_HINT=""
  if [ -n "${RESOLVED_IMAGE_FAMILY}" ]; then
    FAMILY_HINT=" --vm-image-family \"\${IMAGE_FAMILY}\""
  fi
  echo "  node docs/benchmarks/cloud/run-comparative-benchmarks.mjs --execution-target gcp --hosts \"\${HOSTS}\" --ssh-hosts \"\${SSH_HOSTS}\" --ssh-user \"\${SSH_USER}\" --vm-host-mode \"\${VM_HOST_MODE}\" --vm-image-name \"\${IMAGE_NAME}\" --vm-image-id \"\${IMAGE_ID}\"${FAMILY_HINT} --vm-image-project \"\${IMAGE_PROJECT}\" --dry-run"
  echo "  node docs/benchmarks/cloud/run-comparative-benchmarks.mjs --execution-target gcp --hosts \"\${HOSTS}\" --ssh-hosts \"\${SSH_HOSTS}\" --ssh-user \"\${SSH_USER}\" --vm-host-mode \"\${VM_HOST_MODE}\" --vm-image-name \"\${IMAGE_NAME}\" --vm-image-id \"\${IMAGE_ID}\"${FAMILY_HINT} --vm-image-project \"\${IMAGE_PROJECT}\" --formation-fail-fast-state \"/tmp/${CLUSTER_PREFIX}-formation-fail-fast.json\""
else
  echo "Bootstrap host keys, isolated Docker access for \${SSH_USER}, and provider readbacks (put Node >= 22 on the client VM first):"
  echo "  ./docs/benchmarks/cloud/provision-gcp.sh --bootstrap --readback-dir <dir> [--lagrange-image <repo@sha256:...>] [--approval-file <path>]"
  echo "Then place what the campaign needs (the campaign itself never pulls or fetches):"
  echo "  ./docs/benchmarks/cloud/provision-gcp.sh --place --client-checkout <abs path on the client VM> --client-node <node path> [--targets ...] [--lagrange-image <repo@sha256:...>]"
  echo "Then preview and run with the same options:"
  echo "  node docs/benchmarks/cloud/run-comparative-benchmarks.mjs --execution-target gcp --hosts \"\${HOSTS}\" --ssh-hosts \"\${SSH_HOSTS}\" --ssh-user \"\${SSH_USER}\" --dry-run"
  echo "  node docs/benchmarks/cloud/run-comparative-benchmarks.mjs --execution-target gcp --hosts \"\${HOSTS}\" --ssh-hosts \"\${SSH_HOSTS}\" --ssh-user \"\${SSH_USER}\" --formation-fail-fast-state \"/tmp/${CLUSTER_PREFIX}-formation-fail-fast.json\""
fi
echo ""
echo "When finished, tear down all resources with:"
echo "  ./docs/benchmarks/cloud/provision-gcp.sh --teardown"
