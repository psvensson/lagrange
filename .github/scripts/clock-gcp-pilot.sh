#!/usr/bin/env bash
# One newly measured control/treatment pair. Existing owners perform all VM
# lifecycle and benchmark work; this script sequences and records their calls.
set -euo pipefail
umask 077

MODE="${1:?prepare, control, treatment, or cleanup is required}"
case "$MODE" in prepare|control|treatment|cleanup) ;; *) exit 2 ;; esac
[[ "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ && "${GITHUB_RUN_ATTEMPT:-}" =~ ^[0-9]+$ ]]
[[ "${PILOT_STARTED_EPOCH:-}" =~ ^[0-9]+$ ]]
REPO="$(git rev-parse --show-toplevel)"
TASK_DIR="${RUNNER_TEMP:?}/clock-gcp-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
EVIDENCE="$TASK_DIR/evidence"
STATE="$TASK_DIR/state"
mkdir -p "$EVIDENCE" "$STATE"
CONTROL=9798519af93c4f9e16fe27532a5e6e9222863785
TREATMENT=795c1ce1ad33d9a707fdbab9ebd87849b69d554a
BOOTSTRAP=psvensson/lagrange@sha256:c0fcc0d3df37e3b1c4760edea289ac5fb9ad9fd745e489b0f1b44b4e31da46fb
export PROJECT_ID=something-2e584 ZONE=europe-north1-a MACHINE_TYPE=e2-standard-4
export CLUSTER_PREFIX="clock-gcp-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
export NETWORK=default BOOT_DISK_SIZE=50GB BOOT_DISK_TYPE=pd-ssd
export IMAGE_FAMILY=ubuntu-2404-lts-amd64 IMAGE_PROJECT=ubuntu-os-cloud
export FIREWALL_ALLOW=tcp:1-65535,udp:1-65535,icmp VM_MAX_RUN_DURATION_SECONDS=7200
export SSH_USER=bench SSH_PUBLIC_KEY_FILE="$STATE/ssh-key.pub"
export CLOCK_PILOT_KNOWN_HOSTS="$STATE/known_hosts"
SSH_KEY="$STATE/ssh-key"
CLI="$REPO/docs/benchmarks/cloud/run-comparative-benchmarks.mjs"
PROVISIONER="$REPO/docs/benchmarks/cloud/provision-gcp.sh"
cd "$REPO"

record_exit() {
  local status=$?
  printf '{"phase":"%s","exitCode":%d,"endedAtEpoch":%s}\n' \
    "$MODE" "$status" "$(date +%s)" > "$EVIDENCE/$MODE-exit.json"
}
trap record_exit EXIT

fail() { printf 'Pilot unavailable: %s\n' "$*" >&2; exit 1; }

require_time() {
  # Leave 12 minutes for canonical teardown and 3 for artifact upload. A full
  # arm has 35 minutes execution plus 120 seconds for INT/kill closure.
  local required=$1 elapsed
  elapsed=$(( $(date +%s) - PILOT_STARTED_EPOCH ))
  (( elapsed + required + 15 * 60 < 110 * 60 )) ||
    fail "insufficient remaining job time for $MODE and reserved cleanup/upload"
}

inventory() {
  local label=$1
  gcloud compute instances list --project="$PROJECT_ID" --zones="$ZONE" \
    --filter="name~^${CLUSTER_PREFIX}-[1-6]\$" \
    --format='json(name,id,status,zone,machineType,networkInterfaces,disks,scheduling,resourceStatus,creationTimestamp)' \
    > "$EVIDENCE/$label-instances.json" || return
  gcloud compute disks list --project="$PROJECT_ID" --zones="$ZONE" \
    --filter="name~^${CLUSTER_PREFIX}-[1-6]\$" \
    --format='json(name,zone,type,sizeGb,users,sourceImage)' \
    > "$EVIDENCE/$label-disks.json" || return
  gcloud compute firewall-rules list --project="$PROJECT_ID" \
    --filter="name=${CLUSTER_PREFIX}-internal" --format=json \
    > "$EVIDENCE/$label-firewall.json"
}

require_absent_inventory() {
  local label=$1 resource
  for resource in instances disks firewall; do
    jq -e 'type == "array" and length == 0' "$EVIDENCE/$label-$resource.json" > /dev/null ||
      return 1
  done
}

activate_ssh() {
  test -s "$CLOCK_PILOT_KNOWN_HOSTS"
  export PATH="$STATE/bin:$PATH"
}

load_hosts() {
  export HOSTS SSH_HOSTS
  HOSTS="$(jq -r 'map(.internalIp) | join(",")' "$EVIDENCE/selected-hosts.json")"
  SSH_HOSTS="$(jq -r 'map(.externalIp) | join(",")' "$EVIDENCE/selected-hosts.json")"
}

image_ref() { printf 'lagrange-clock:%s-%s-%s' "$1" "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT"; }

content_id() {
  local layers=$1
  printf 'sha256:%s' "$(printf '%s' "$layers" | sha256sum | cut -d ' ' -f 1)"
}

campaign_args() {
  local arm=$1 commit image content
  commit="$CONTROL"; [ "$arm" = treatment ] && commit="$TREATMENT"
  image="$(image_ref "$arm")"
  content="$(cat "$EVIDENCE/$arm-image-content.txt")"
  ARGS=(--execution-target gcp --profile research --targets lagrange
    --hosts "$HOSTS" --ssh-hosts "$SSH_HOSTS" --ssh-user "$SSH_USER" --ssh-key "$SSH_KEY"
    --client-checkout /home/bench/lagrange --client-node /home/bench/node-runtime/bin/node
    --storage-root /var/tmp/lagrange-clock-benchmark --product-commit "$commit"
    --lagrange-image "$image" --lagrange-image-content "$content"
    --formation-wait-seconds 600 --trials 1 --workers 2 --warmup-operations-per-worker 5
    --measured-operations 100 --offered-rate-per-sec 5
    --campaign-id "$CLUSTER_PREFIX-$arm"
    --raw-observations "$EVIDENCE/$arm/raw-observations.ndjson"
    --output "$EVIDENCE/$arm/campaign-summary.json")
}

prepare_images() {
  git diff --quiet
  git diff --cached --quiet
  test "$(git rev-parse HEAD)" = "${GITHUB_SHA:?}"
  git cat-file -e "$CONTROL^{commit}"
  git cat-file -e "$TREATMENT^{commit}"
  git diff --exit-code "$CONTROL" "$TREATMENT" -- Dockerfile .dockerignore package.json package-lock.json wit vendor
  git diff --name-only "$CONTROL" "$TREATMENT" -- src > "$EVIDENCE/product-source-paths.txt"
  test "$(cat "$EVIDENCE/product-source-paths.txt")" = src/raft/raft-rs-operation-port.js
  git diff "$CONTROL" "$TREATMENT" -- Dockerfile .dockerignore package.json package-lock.json src wit vendor \
    > "$EVIDENCE/product-input-diff.patch"
  jq -n --arg control "$CONTROL" --arg treatment "$TREATMENT" --arg harness "$GITHUB_SHA" \
    --arg project "$PROJECT_ID" --arg zone "$ZONE" --arg prefix "$CLUSTER_PREFIX" \
    '{control:$control,treatment:$treatment,harness:$harness,project:$project,zone:$zone,
      prefix:$prefix,allocationVmCount:6,productDataVmSuffixes:[1,2,3],clientVmSuffix:6,
      idleVmSuffixes:[4,5],claim:"one fixed-order research pilot; no variance or general speedup claim"}' \
    > "$EVIDENCE/pilot.json"
  npm ci --no-audit --no-fund
  docker pull node:22-slim
  docker pull gcr.io/distroless/nodejs22-debian12
  docker image inspect node:22-slim gcr.io/distroless/nodejs22-debian12 > "$EVIDENCE/base-images.json"
  local builder runtime build_date arm commit version image layers
  builder="$(jq -r '.[0].RepoDigests[0]' "$EVIDENCE/base-images.json")"
  runtime="$(jq -r '.[1].RepoDigests[0]' "$EVIDENCE/base-images.json")"
  [[ "$builder" =~ @sha256:[0-9a-f]{64}$ && "$runtime" =~ @sha256:[0-9a-f]{64}$ ]]
  awk -v builder="$builder" -v runtime="$runtime" '
    /^FROM node:22-slim AS builder$/ {print "FROM " builder " AS builder"; next}
    /^FROM gcr.io\/distroless\/nodejs22-debian12 AS runtime$/ {print "FROM " runtime " AS runtime"; next}
    {print}
  ' Dockerfile > "$EVIDENCE/Dockerfile.pinned"
  test "$(awk '/^FROM .*@sha256:/ {n++} END {print n+0}' "$EVIDENCE/Dockerfile.pinned")" = 2
  build_date="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  for arm in control treatment; do
    commit="$CONTROL"; [ "$arm" = treatment ] && commit="$TREATMENT"
    git worktree add --detach "$TASK_DIR/$arm-source" "$commit"
    version="$(node -p 'require(process.argv[1]).version' "$TASK_DIR/$arm-source/package.json")"
    image="$(image_ref "$arm")"
    docker build --file "$EVIDENCE/Dockerfile.pinned" \
      --build-arg "VERSION=$version" --build-arg "VCS_REF=$commit" --build-arg "BUILD_DATE=$build_date" \
      --iidfile "$EVIDENCE/$arm-image-id.txt" --tag "$image" "$TASK_DIR/$arm-source"
    docker image inspect "$image" > "$EVIDENCE/$arm-image-inspect.json"
    jq -e --arg commit "$commit" '.[0].Config.Labels["org.opencontainers.image.revision"] == $commit' \
      "$EVIDENCE/$arm-image-inspect.json" > /dev/null
    layers="$(docker image inspect --format '{{json .RootFS.Layers}}' "$image")"
    printf '%s\n' "$layers" > "$EVIDENCE/$arm-rootfs-layers.json"
    content_id "$layers" > "$EVIDENCE/$arm-image-content.txt"
    docker save "$image" | gzip -1 > "$STATE/$arm-image.tar.gz"
  done
}

verify_allocation() {
  inventory created
  jq -e --arg prefix "$CLUSTER_PREFIX" --arg machine "/machineTypes/$MACHINE_TYPE" \
    'length == 6 and ([.[].name] | sort) == ([range(1;7) | $prefix + "-" + tostring] | sort)
    and all(.[]; . as $vm | .status == "RUNNING" and (.machineType | endswith($machine))
      and (.scheduling.maxRunDuration.seconds | tonumber) == 7200
      and .scheduling.instanceTerminationAction == "DELETE"
      and (.resourceStatus.scheduling.terminationTimestamp | type) == "string"
      and ([.disks[] | select(.boot == true)] | length) == 1
      and all(.disks[] | select(.boot == true); .autoDelete == true
        and (.source | endswith("/" + $vm.name))))' "$EVIDENCE/created-instances.json" > /dev/null
  # GCP's derived timestamp is resourceStatus.scheduling.terminationTimestamp,
  # not the mutually exclusive scheduling.terminationTime input.
  node --input-type=module - "$EVIDENCE/created-instances.json" <<'NODE'
import fs from 'node:fs';
for (const vm of JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))) {
  if (!(Date.parse(vm.resourceStatus.scheduling.terminationTimestamp) > Date.now())) {
    throw new Error(`VM ${vm.name} lacks a future provider termination timestamp`);
  }
}
NODE
  jq -e 'length == 6 and all(.[]; (.sizeGb | tonumber) == 50 and (.type | endswith("/pd-ssd")))' \
    "$EVIDENCE/created-disks.json" > /dev/null
  jq --arg prefix "$CLUSTER_PREFIX" '[range(1;7) as $n | .[] | select(.name == ($prefix + "-" + ($n|tostring))) |
    {name,id,internalIp:.networkInterfaces[0].networkIP,
    externalIp:.networkInterfaces[0].accessConfigs[0].natIP,
    role:(if $n <= 3 then "data" elif $n == 6 then "client" else "idle" end)}]' \
    "$EVIDENCE/created-instances.json" > "$EVIDENCE/allocation-roles.json"
  jq '[.[] | select(.role != "idle")]' "$EVIDENCE/allocation-roles.json" > "$EVIDENCE/selected-hosts.json"
  jq -e 'length == 4 and all(.[]; (.id|type)=="string" and (.internalIp|type)=="string"
    and (.externalIp|type)=="string")' "$EVIDENCE/selected-hosts.json" > /dev/null
}

trust_host_keys() {
  mkdir -p "$STATE/bin"
  : > "$CLOCK_PILOT_KNOWN_HOSTS"
  local name id internal external found attempt
  while IFS=$'\t' read -r name id internal external; do
    found=false
    for attempt in $(seq 1 30); do
      gcloud compute instances describe "$name" --project="$PROJECT_ID" --zone="$ZONE" \
        --format='json(id,networkInterfaces)' > "$EVIDENCE/$name-identity-before-keys.json"
      jq -e --arg id "$id" --arg internal "$internal" --arg external "$external" \
        '.id == $id and .networkInterfaces[0].networkIP == $internal
         and .networkInterfaces[0].accessConfigs[0].natIP == $external' \
        "$EVIDENCE/$name-identity-before-keys.json" > /dev/null
      gcloud compute instances get-serial-port-output "$name" --project="$PROJECT_ID" --zone="$ZONE" \
        --port=1 --start=0 > "$STATE/$name-serial.txt" 2> "$STATE/$name-serial.stderr"
      # Only retain the last complete cloud-init public host-key block, not
      # the serial log (which can contain unrelated startup material).
      awk '
        /-----BEGIN SSH HOST KEY KEYS-----/ {block=""; active=1; next}
        /-----END SSH HOST KEY KEYS-----/ {if(active) last=block; active=0; next}
        active && /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256) [A-Za-z0-9+\/=]+([[:space:]]|$)/ {block=block $0 "\n"}
        END {printf "%s", last}
      ' "$STATE/$name-serial.txt" > "$STATE/$name-hostkeys.pub"
      if [ -s "$STATE/$name-hostkeys.pub" ]; then found=true; break; fi
      sleep 5
    done
    [ "$found" = true ] || fail "provider serial output has no complete public host-key block for $name"
    gcloud compute instances describe "$name" --project="$PROJECT_ID" --zone="$ZONE" \
      --format='json(id,networkInterfaces)' > "$EVIDENCE/$name-identity-after-keys.json"
    jq -e --arg id "$id" --arg internal "$internal" --arg external "$external" \
      '.id == $id and .networkInterfaces[0].networkIP == $internal
       and .networkInterfaces[0].accessConfigs[0].natIP == $external' \
      "$EVIDENCE/$name-identity-after-keys.json" > /dev/null
    ssh-keygen -l -f "$STATE/$name-hostkeys.pub" > "$EVIDENCE/$name-hostkey-fingerprints.txt"
    awk -v hosts="$internal,$external" '{print hosts " " $1 " " $2}' "$STATE/$name-hostkeys.pub" >> "$CLOCK_PILOT_KNOWN_HOSTS"
    cp "$STATE/$name-hostkeys.pub" "$EVIDENCE/$name-hostkeys.pub"
  done < <(jq -r '.[] | [.name,.id,.internalIp,.externalIp] | @tsv' "$EVIDENCE/selected-hosts.json")
  cat > "$STATE/bin/ssh" <<'SH'
#!/usr/bin/env bash
exec /usr/bin/ssh -o StrictHostKeyChecking=yes -o UserKnownHostsFile="${CLOCK_PILOT_KNOWN_HOSTS:?}" -o GlobalKnownHostsFile=/dev/null -o IdentitiesOnly=yes "$@"
SH
  chmod 700 "$STATE/bin/ssh"
  activate_ssh
}

prepare_hosts() {
  local name id internal external prefix client
  while IFS=$'\t' read -r name id internal external; do
    timeout --signal=TERM --kill-after=10s 6m ssh -n -i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=15 \
      "$SSH_USER@$external" 'set -eu; n=0; until command -v docker >/dev/null && command -v git >/dev/null && sudo docker info >/dev/null 2>&1; do n=$((n+1)); [ "$n" -lt 60 ]; sleep 5; done; sudo usermod -aG docker bench'
    ssh -n -i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=15 "$SSH_USER@$external" 'set -eu; docker info >/dev/null; git --version'
  done < <(jq -r '.[] | [.name,.id,.internalIp,.externalIp] | @tsv' "$EVIDENCE/selected-hosts.json")
  prefix="$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")"
  case "$prefix" in /|/usr|/usr/local|/opt) fail "unexpected broad Node runtime prefix $prefix" ;; esac
  test -x "$prefix/bin/node" && test -e "$prefix/bin/npm" && test -e "$prefix/bin/npx"
  test -d "$prefix/lib/node_modules/npm"
  "$prefix/bin/node" -p 'process.versions.node' > "$EVIDENCE/controller-node-version.txt"
  [[ "$(cat "$EVIDENCE/controller-node-version.txt")" == 22.* ]]
  tar -C "$prefix" -czf "$STATE/node-runtime.tar.gz" .
  client="$(jq -r '.[] | select(.role == "client") | .externalIp' "$EVIDENCE/selected-hosts.json")"
  ssh -i "$SSH_KEY" -o BatchMode=yes "$SSH_USER@$client" \
    'mkdir -p /home/bench/node-runtime; tar -xzf - -C /home/bench/node-runtime' < "$STATE/node-runtime.tar.gz"
  ssh -i "$SSH_KEY" -o BatchMode=yes "$SSH_USER@$client" \
    'PATH=/home/bench/node-runtime/bin:$PATH; node --version; npm --version; npx --version' > "$EVIDENCE/client-runtime-versions.txt"
  load_hosts
  bash "$PROVISIONER" --place --profile research --targets lagrange \
    --storage-root /var/tmp/lagrange-clock-benchmark --lagrange-image "$BOOTSTRAP" --lagrange-version 0.4.0 \
    --ssh-key "$SSH_KEY" --client-checkout /home/bench/lagrange --client-node /home/bench/node-runtime/bin/node \
    > "$EVIDENCE/placement.log" 2>&1
  local arm image layers
  for arm in control treatment; do
    image="$(image_ref "$arm")"
    while IFS=$'\t' read -r name external; do
      ssh -i "$SSH_KEY" -o BatchMode=yes "$SSH_USER@$external" docker load < "$STATE/$arm-image.tar.gz"
      # The image reference is a locally constructed alphanumeric Docker tag.
      layers="$(ssh -n -i "$SSH_KEY" -o BatchMode=yes "$SSH_USER@$external" \
        "docker image inspect --format '{{json .RootFS.Layers}}' '$image'")"
      test "$(content_id "$layers")" = "$(cat "$EVIDENCE/$arm-image-content.txt")"
      printf '%s\n' "$layers" > "$EVIDENCE/$arm-$name-rootfs-layers.json"
    done < <(jq -r '.[] | select(.role == "data") | [.name,.externalIp] | @tsv' "$EVIDENCE/selected-hosts.json")
    mkdir -p "$EVIDENCE/$arm"
    campaign_args "$arm"
    node "$CLI" --dry-run "${ARGS[@]}" > "$EVIDENCE/$arm/frozen-plan.json"
  done
  jq -s -e '.[0].manifest.plan.workload == .[1].manifest.plan.workload
    and .[0].manifest.plan.datasetDigest == .[1].manifest.plan.datasetDigest
    and .[0].manifest.plan.workloadPlanDigest == .[1].manifest.plan.workloadPlanDigest
    and .[0].manifest.plan.measurementPlanDigest == .[1].manifest.plan.measurementPlanDigest
    and .[0].manifest.plan.semanticProfileDigest == .[1].manifest.plan.semanticProfileDigest
    and .[0].formationWaitSeconds == .[1].formationWaitSeconds' \
    "$EVIDENCE/control/frozen-plan.json" "$EVIDENCE/treatment/frozen-plan.json" > /dev/null
}

verify_control_closure() {
  jq -s -e '[.[] | select(.recordType == "run")] as $runs |
    ($runs | length) == 1 and all($runs[];
      (.cleanup // .deployment.closure) as $c | $c.status == "complete"
      and $c.error == null and ($c.unclosed | length) == 0
      and (($c.storageCleanup.errors // []) | length) == 0
      and (($c.storageCleanup.deferredHosts // []) | length) == 0)' \
    "$EVIDENCE/control/raw-observations.ndjson" > /dev/null || return
  jq -e '.closure.loadGeneratorWorktree.status == "complete"
    and .closure.loadGeneratorWorktree.error == null' \
    "$EVIDENCE/control/campaign-summary.json" > /dev/null
}

run_arm() {
  require_time $((37 * 60))
  if [ "$MODE" = treatment ]; then
    verify_control_closure || fail 'control canonical product/worktree closure is absent or incomplete; treatment not started'
  fi
  activate_ssh
  load_hosts
  campaign_args "$MODE"
  local status=0
  timeout --signal=INT --kill-after=120s 35m node "$CLI" "${ARGS[@]}" \
    > "$EVIDENCE/$MODE/campaign.log" 2>&1 || status=$?
  printf 'Canonical %s campaign exit code: %d\n' "$MODE" "$status"
  return "$status"
}

cleanup() {
  local status=0 arm image
  # The semantic proof owner writes this exact subtree even when the research
  # raw store is elsewhere. Preserve it before attempting any cloud cleanup.
  for arm in control treatment; do
    if [ -d "$REPO/test-output/bench/$CLUSTER_PREFIX-$arm" ]; then
      mkdir -p "$EVIDENCE/$arm/bench" || status=1
      cp -a "$REPO/test-output/bench/$CLUSTER_PREFIX-$arm/." "$EVIDENCE/$arm/bench/" || status=1
    fi
  done
  # Cloud teardown does not use SSH; remove the private key before waiting for it.
  rm -f "$SSH_KEY" "$SSH_KEY.pub"
  if [ -f "$STATE/allocation-owned" ]; then
    bash "$PROVISIONER" --teardown || status=1
    inventory after-cleanup || status=1
    require_absent_inventory after-cleanup || status=1
  else
    printf 'No allocation ownership was acquired; no cloud resource is deleted.\n'
  fi
  for arm in control treatment; do
    if [ -d "$TASK_DIR/$arm-source" ]; then
      git worktree remove --force "$TASK_DIR/$arm-source" || status=1
    fi
    image="$(image_ref "$arm")"
    if command -v docker > /dev/null && docker image inspect "$image" > /dev/null 2>&1; then
      docker image rm "$image" || status=1
    fi
  done
  rm -f "$SSH_KEY" "$SSH_KEY.pub" "$STATE/node-runtime.tar.gz" \
    "$STATE/control-image.tar.gz" "$STATE/treatment-image.tar.gz" "$STATE/"*-serial.txt
  return "$status"
}

case "$MODE" in
  prepare)
    require_time $((20 * 60))
    for tool in node npm docker gcloud git jq ssh ssh-keygen gzip tar timeout; do command -v "$tool"; done
    node --version; npm --version; docker version; gcloud --version
    prepare_images
    ssh-keygen -q -t ed25519 -N '' -f "$SSH_KEY"
    inventory before-create
    require_absent_inventory before-create || fail 'run namespace already contains resources; ownership not acquired'
    touch "$STATE/allocation-owned"
    bash "$PROVISIONER" > "$EVIDENCE/provision.log" 2>&1
    verify_allocation
    trust_host_keys
    prepare_hosts
    ;;
  control|treatment) run_arm ;;
  cleanup) cleanup ;;
esac
