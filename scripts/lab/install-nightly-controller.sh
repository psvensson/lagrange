#!/usr/bin/env bash
# Install one independently reviewed nightly runtime from a detached checkout.
set -euo pipefail
umask 077
prefix=/usr/local/lib/lagrange-nightly
conf=/etc/lagrange-nightly
timer=lagrange-nightly-admission.timer
harnessd=/opt/harnessd/current
harnessd_node=/opt/harnessd/runtime/bin/node
HARNESSD_SHA=c3be2326f40089c018f5a813ef58a03e72b72906
LAB_RELEASE=bb6c1c1f31d74d1c9f765f8059b9feca1826277f7e4bc817aa4d4de3c1390c44
node_binary_hash=3517c2df0b2f8cd7f422b4b8450ef81c6889f08eb03e281d6de9079b15e6a327
harnessd_state=/var/lib/harnessd-nightly
lab_controller=/opt/harnessd-nightly/lab/controller.py
lab_config=/etc/harnessd-nightly/controller.json
delivery=/usr/local/libexec/lagrange-nightly-deliver
delivery_state=/var/lib/lagrange-nightly-dispatches
sudoers=/etc/sudoers.d/lagrange-nightly-deliver
management=lagrange-nightly-management
transport=(harnessd-nightly-dispatch.socket harnessd-nightly-native.socket
  harnessd-nightly-native@.service harnessd-recovery.service.d/nightly-dispatch.conf)
export TZ=Europe/Stockholm
die() { printf 'Stopped: %s\n' "$*" >&2; exit 1; }
ask() { read -r -p "$2: " "$1" </dev/tty || die 'A local operator terminal is required.'; }
confirm() { local answer; ask answer "$1 (type YES)"; [[ "$answer" == YES ]] || die 'Confirmation declined.'; }
(( $# <= 1 )) || die 'Supply at most one operation.'
role=${1-controller}
case "$role" in controller|stage|worker-runtime|commission|activate) ;; *) die 'Unknown operation.' ;; esac
(( EUID != 0 )) || die 'Run the installer as the operator. It uses sudo only for host setup.'
source_root=$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
clean_git() {
  /usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent GIT_CONFIG_GLOBAL=/dev/null \
    GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 /usr/bin/git -c fetch.fsckObjects=true \
    -c http.followRedirects=false -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"
}
CONTROLLER_SHA=$(clean_git -C "$source_root" rev-parse --verify HEAD)
checkout_status=$(clean_git -C "$source_root" status --porcelain)
[[ "$CONTROLLER_SHA" =~ ^[0-9a-f]{40}$ && -z "$checkout_status" &&
   "$(clean_git -C "$source_root" rev-parse --show-toplevel)" == "$source_root" &&
   "$(clean_git -C "$source_root" rev-parse --abbrev-ref HEAD)" == HEAD ]] ||
  die 'Use the clean detached Lagrange release checkout from the installation runbook.'
printf 'Reviewed Lagrange runtime candidate %s\n' "$CONTROLLER_SHA"
confirm 'Is this the independently reviewed Lagrange runtime commit?'
scratch=$(mktemp -d)
trap 'find "$scratch" -type d -exec chmod u+rwx -- {} +; rm -rf -- "$scratch"' EXIT
export PATH="$PATH:/usr/sbin:/sbin"
install_os_packages() (
  local ID=
  (( $# > 0 )) || exit 0
  . /etc/os-release
  case "$ID" in
    debian|ubuntu|linuxmint) ;;
    *) die 'Automatic package installation requires Debian, Ubuntu or Linux Mint.' ;;
  esac
  local -a apt=(sudo -n /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root
    DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
    /usr/bin/apt-get
    -o Acquire::AllowInsecureRepositories=false -o Acquire::AllowDowngradeToInsecureRepositories=false
    -o APT::Get::AllowUnauthenticated=false
    -o Acquire::https::Verify-Peer=true -o Acquire::https::Verify-Host=true)
  local -a install_options=(--no-install-recommends --no-remove --no-upgrade)
  sudo -v
  "${apt[@]}" -o APT::Update::Error-Mode=any update
  "${apt[@]}" -s "${install_options[@]}" install "$@"
  sudo -v
  "${apt[@]}" -y "${install_options[@]}" -o Dpkg::Options::=--force-confold install "$@"
)
bootstrap_os_tools() {
  local -a packages=()
  [[ -x /usr/bin/git ]] || packages+=(git)
  [[ -x /usr/bin/curl ]] || packages+=(curl)
  [[ -x /usr/bin/tar ]] || packages+=(tar)
  [[ -x /usr/bin/xz ]] || packages+=(xz-utils)
  [[ -x /usr/bin/sha256sum ]] || packages+=(coreutils)
  [[ -d "$SEALED_TOOLS" || -x /usr/bin/bsdtar ]] || packages+=(libarchive-tools)
  if ! type -P gh >/dev/null; then
    packages+=(gh)
  fi
  if [[ "$role" == controller || "$role" == stage ]]; then
    [[ -x /usr/bin/jq ]] || packages+=(jq)
    [[ -x /usr/bin/ssh && -x /usr/bin/ssh-keygen ]] || packages+=(openssh-client)
  fi
  install_os_packages "${packages[@]}"
}
prepare_private_nfs() {
  local exportfs=/usr/sbin/exportfs
  if systemctl is-active --quiet nfs-server.service; then
    [[ -x "$exportfs" ]] || die 'Inspect the existing NFS server and its exportfs executable.'
    return
  fi
  sudo -v
  sudo -n /bin/sh -eu -c '
    for file in /etc/exports /etc/exports.d/*.exports /var/lib/nfs/etab; do
      [ -e "$file" ] || [ -L "$file" ] || continue
      [ -f "$file" ] || exit 1
      result=$(awk \
        '\''/^[[:space:]]*#/ { next } /[^[:space:]]/ { print "configured"; exit }'\'' "$file")
      [ -z "$result" ] || exit 1
    done
  ' || die 'Existing NFS exports or unreadable export state require the lab owner to commission NFS first.'
  confirm 'Is the private network filtered to the approved workers, and do you authorize starting NFS and its required RPC services on this controller?'
  if [[ ! -x "$exportfs" ]]; then
    install_os_packages nfs-kernel-server
  fi
  [[ -x "$exportfs" ]] || die 'The Ubuntu/Debian NFS server package did not provide exportfs.'
  sudo -v
  sudo -n systemctl enable --now nfs-server.service
  systemctl is-active --quiet nfs-server.service || die 'The approved private NFS service did not start.'
}
prepare_node() {
  local archive="$scratch/node.tar.xz" binary="$scratch/node" current
  local archive_hash=d60acfe00a2932254bb0ad20e01b0d74397a0875595de719654b214f4b03f307
  current=$(type -P node || true)
  if [[ -f "$current" ]] && [[ "$(sha256sum < "$current")" == "$node_binary_hash  -" ]]; then
    cp -- "$current" "$binary"
  else
    curl -qfsSL --proto '=https' --proto-redir '=https' --retry 2 --max-time 180 \
      -o "$archive" https://nodejs.org/dist/v22.23.2/node-v22.23.2-linux-x64.tar.xz
    printf '%s  %s\n' "$archive_hash" "$archive" | sha256sum --check --status ||
      die 'Node distribution digest mismatch.'
    tar -xJOf "$archive" node-v22.23.2-linux-x64/bin/node > "$binary"
  fi
  printf '%s  %s\n' "$node_binary_hash" "$binary" | sha256sum --check --status ||
    die 'Node executable digest mismatch.'
  chmod 0500 -- "$binary"
  NODE_BINARY=$binary
}
get_site_inputs() {
  site=${LAGRANGE_NIGHTLY_SITE:-/etc/lagrange-nightly-provisioning}
  SEALED_TOOLS=${SEALED_TOOLS:-"$site/bundle"}
  COMMISSION=${COMMISSION:-"$site/controller"}
  PROVISIONED_SECRETS=${PROVISIONED_SECRETS:-"$site/credentials"}
  [[ "$site" == /* && "$SEALED_TOOLS" == /* ]] || die 'Supply absolute provisioning paths.'
  if [[ "$role" == controller || "$role" == stage ]]; then
    local file
    for file in workers.json known_hosts gitconfig; do
      [[ -f "$COMMISSION/$file" && -r "$COMMISSION/$file" && ! -L "$COMMISSION/$file" ]] ||
        die "Provision the reviewed worker configuration at $COMMISSION/$file. No nightly workloads have been enabled."
    done
  fi
  if [[ ! -d "$SEALED_TOOLS" ]]; then
    [[ -r "$site/bundle.url" && -r "$site/bundle.sha256" ]] ||
      die "Provision the verified bundle at $SEALED_TOOLS or its approved HTTPS URL and digest in $site/bundle.url and $site/bundle.sha256."
  fi
}
obtain_bundle() {
  [[ ! -d "$SEALED_TOOLS" ]] || return 0
  local url digest archive="$scratch/offline.tar.gz"
  url=$(cat -- "$site/bundle.url")
  digest=$(cat -- "$site/bundle.sha256")
  [[ "$url" == https://* && "$url" != *[$'\r\n\t ']* && "$digest" =~ ^[0-9a-f]{64}$ ]] ||
    die 'Expected an approved HTTPS bundle URL and its independently reviewed SHA-256.'
  curl -qfsSL --proto '=https' --proto-redir '=https' --retry 2 --max-time 900 -o "$archive" -- "$url"
  printf '%s  %s\n' "$digest" "$archive" | sha256sum --check --status || die 'Offline bundle digest mismatch.'
  SEALED_TOOLS="$scratch/bundle"
  mkdir -m 0700 -- "$SEALED_TOOLS"
  /usr/bin/bsdtar -xkf "$archive" --no-same-owner --no-acls --no-fflags --no-xattrs -C "$SEALED_TOOLS"
  find "$SEALED_TOOLS" -type l -print0 > "$scratch/bundle-links"
  local link target
  while IFS= read -r -d '' link; do
    target=$(realpath -e -- "$link")
    [[ "$(readlink -- "$link")" != /* && "$target" == "$SEALED_TOOLS/"* ]] ||
      die "Approved bundle contains an unconfined link: $link"
  done < "$scratch/bundle-links"
}
harnessd_git() {
  sudo /usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent GIT_CONFIG_NOSYSTEM=1 \
    /usr/bin/git -C "$harnessd" -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"
}
native_service_status() {
  sudo -u harnessd-operator /usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent \
    HARNESSD_STATE_DIR=/var/lib/harnessd /usr/bin/timeout 15 "$harnessd_node" \
    "$harnessd/src/entry.js" service admission status > "$scratch/harnessd-admission" ||
    die 'Authenticated Harnessd admissions status could not be read.'
  /usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent "$harnessd_node" \
    "$source_root/scripts/lab/nightly-install-checks.js" harnessd "$scratch/harnessd-admission" "$HARNESSD_SHA" ||
    die 'Harnessd must report the approved running SHA, reconciled state and open admission.'
}
native_release() {
  local asset
  [[ "$(harnessd_git rev-parse --verify HEAD)" == "$HARNESSD_SHA" &&
     "$(sudo stat -c '%u:%a' /etc/harnessd/operator.env)" == 0:600 &&
     "$(sudo sed -n 's/^HARNESSD_PINNED_REVISION=//p' /etc/harnessd/operator.env)" == "$HARNESSD_SHA" ]] ||
    die 'Use the controlled Harnessd upgrade to install the approved release first.'
  [[ -z "$(harnessd_git --no-optional-locks status --porcelain)" ]] ||
    die 'The installed Harnessd release contains unreviewed changes.'
  for asset in scripts/nightly-native-dispatch.mjs scripts/restart-supervised-operator.sh \
      "${transport[@]/#/packaging/systemd/}"; do
    [[ -f "$harnessd/$asset" && ! -L "$harnessd/$asset" &&
       "$(stat -c '%u' "$harnessd/$asset")" == 0 ]] &&
      harnessd_git show "$HARNESSD_SHA:$asset" | cmp -s - "$harnessd/$asset" ||
      die "The reviewed Harnessd release does not provide $asset."
  done
  sudo sha256sum --check --status /etc/harnessd/node-runtime.sha256 ||
    die 'The controlled Harnessd Node runtime fingerprint differs.'
  systemctl is-active --quiet harnessd-recovery.service ||
    die 'The supervised Harnessd service must be active.'
  native_service_status
}
management_ready() {
  local account uid primary group sha_pattern
  for account in "$management" harnessd-nightly; do
    uid=$(id -u "$account") && primary=$(id -gn "$account") &&
      [[ "$uid" -gt 0 && "$primary" == "$account" ]] ||
      die "Commission the dedicated account $account first."
    for group in $(id -nG "$account"); do
      [[ "$group" == "$account" ]] || die "Unexpected group $group for $account."
    done
  done
  [[ "$(id -u "$management")" != "$(id -u harnessd-nightly)" ]] ||
    die 'The controller and management worker require separate UIDs.'
  [[ -x /usr/bin/python3 && -x /usr/sbin/visudo &&
     "$(getent passwd harnessd-nightly | cut -d: -f6)" == "$harnessd_state" &&
     "$(sudo stat -c '%u:%a' "$harnessd_state")" == "$(id -u harnessd-nightly):700" &&
     "$(sudo stat -c '%u:%a' "$lab_config")" == "$(id -u harnessd-nightly):600" &&
     "$(sudo stat -c '%u:%a' "$harnessd_state/controller")" == "$(id -u harnessd-nightly):700" ]] ||
    die 'Commission the isolated Lab v3 runtime, private controller config and state first.'
  /usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent "$harnessd_node" \
    "$source_root/scripts/lab/nightly-install-checks.js" release "$lab_controller" "$LAB_RELEASE" ||
    die 'Installed Lab v3 files do not match the reviewed release manifest.'
  sudo -u harnessd-nightly /usr/bin/env -i PATH=/usr/bin:/bin HOME="$harnessd_state" \
    "$harnessd_node" --input-type=module - controller "$lab_config" "$harnessd_state/controller" \
    "$management" "${lab_controller%/*}/lab3.py" < "$source_root/scripts/lab/nightly-install-checks.js" ||
    die 'Lab v3 configuration does not bind the dedicated management worker.'
  sudo -u harnessd-nightly /usr/bin/env -i PATH=/usr/bin:/bin HOME="$harnessd_state" \
    /usr/bin/timeout 50 /usr/bin/python3 -E -s -B "$lab_controller" hosts --config "$lab_config" > "$scratch/hosts" ||
    die 'The Lab v3 controller did not return its commissioned fleet.'
  /usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent "$harnessd_node" \
    "$source_root/scripts/lab/nightly-install-checks.js" fleet "$scratch/hosts" ||
    die 'Expected a ready nightly-management worker and no other Lab v3 workers.'
  # A fixed-length sudoers argument pattern works with the site's sudo version.
  # The delivery entry validates the argument count and the protected admission.
  printf -v sha_pattern '[0-9a-f]%.0s' {1..40}
  printf '%s ALL=(root) NOPASSWD: %s [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] %s\n' \
    "$management" "$delivery" "$sha_pattern" > "$scratch/sudoers"
  sudo /usr/sbin/visudo -c -q -f "$scratch/sudoers" ||
    die 'The fixed delivery sudo rule failed syntax validation.'
}
native_files() {
  local asset
  for asset in "$delivery" "$delivery_state" "$sudoers" "${transport[@]/#/\/etc\/systemd\/system\/}"; do
    [[ ! -e "$asset" && ! -L "$asset" ]] ||
      die "Inspect existing native installation at $asset."
  done
}
stage_native_transport() {
  local unit directory
  for directory in /usr/local/libexec /etc/systemd/system/harnessd-recovery.service.d; do
    if [[ ! -e "$directory" && ! -L "$directory" ]]; then
      sudo install -d -o root -g root -m 0755 "$directory"
    fi
    [[ -d "$directory" && ! -L "$directory" && "$(stat -c '%u' "$directory")" == 0 &&
       -z "$(find "$directory" -maxdepth 0 -perm /022 -print -quit)" ]] ||
      die "Inspect native installation directory $directory."
  done
  sudo install -d -o root -g root -m 0700 "$delivery_state"
  sudo install -o root -g root -m 0755 \
    "$prefix/runtime/scripts/lab/systemd/lagrange-nightly-deliver" "$delivery"
  sudo install -o root -g root -m 0440 "$scratch/sudoers" "$sudoers"
  sudo /usr/sbin/visudo -c -q
  for unit in "${transport[@]}"; do
    sudo install -o root -g root -m 0644 "$harnessd/packaging/systemd/$unit" "/etc/systemd/system/$unit"
  done
  sudo systemctl daemon-reload
  systemd-analyze verify harnessd-recovery.service harnessd-nightly-dispatch.socket \
    harnessd-nightly-native.socket harnessd-nightly-native@.service \
    /etc/systemd/system/lagrange-nightly-*.{service,timer}
}
native_installed() {
  local unit installed
  for unit in "${transport[@]}"; do
    installed="/etc/systemd/system/$unit"
    [[ -f "$installed" && ! -L "$installed" && "$(stat -c '%u:%a' "$installed")" == 0:644 ]] &&
      cmp -s "$harnessd/packaging/systemd/$unit" "$installed" ||
      die "Inspect the installed native transport file $installed."
  done
  cmp -s "$prefix/runtime/scripts/lab/systemd/lagrange-nightly-deliver" "$delivery" &&
    [[ "$(stat -c '%u:%a' "$delivery")" == 0:755 &&
       "$(sudo stat -c '%u:%a' "$delivery_state")" == 0:700 &&
       "$(sudo stat -c '%u:%a' "$sudoers")" == 0:440 ]] &&
    sudo cmp -s "$scratch/sudoers" "$sudoers" ||
    die 'Inspect the fixed delivery entry, state directory and sudo rule.'
}
effective_native_unit() {
  local unit=$1 fragment=$2 dropins=$3
  [[ "$(systemctl show -p FragmentPath --value "$unit")" == "$fragment" &&
     "$(systemctl show -p DropInPaths --value "$unit")" == "$dropins" &&
     "$(systemctl show -p NeedDaemonReload --value "$unit")" == no ]] ||
    die "Inspect native unit fragment and overrides for $unit."
}
native_running() {
  local socket directory=/etc/systemd/system
  native_installed
  native_service_status
  for socket in dispatch native; do
    effective_native_unit "harnessd-nightly-$socket.socket" "$directory/harnessd-nightly-$socket.socket" ""
    systemctl is-active --quiet "harnessd-nightly-$socket.socket" &&
      [[ -S "/run/harnessd-nightly/$socket.sock" && ! -L "/run/harnessd-nightly/$socket.sock" ]] ||
      die 'Complete the coordinated supervised Harnessd restart before commissioning.'
  done
  effective_native_unit harnessd-nightly-native@verify.service "$directory/harnessd-nightly-native@.service" ""
  effective_native_unit harnessd-recovery.service "$directory/harnessd-recovery.service" \
    "$directory/harnessd-recovery.service.d/nightly-dispatch.conf"
  harnessd_git show "$HARNESSD_SHA:packaging/systemd/harnessd-recovery.service" |
    cmp -s - "$directory/harnessd-recovery.service" ||
    die 'The effective Harnessd recovery unit differs from the reviewed package.'
  [[ "$(stat -c '%U:%G:%a' /run/harnessd-nightly/dispatch.sock)" == root:root:600 &&
     "$(stat -c '%U:%G:%a' /run/harnessd-nightly/native.sock)" == harnessd-operator:harnessd-operator:600 ]] ||
    die 'Inspect active Harnessd socket ownership.'
  sudo /usr/bin/sudo -n -l -U "$management" -- \
    "$delivery" 2000-01-01 "$CONTROLLER_SHA" >/dev/null ||
    die 'The fixed delivery capability is unavailable to the management UID.'
  if sudo /usr/bin/sudo -n -l -U "$management" -- /bin/sh >/dev/null 2>&1 ||
     sudo /usr/bin/sudo -n -l -U "$management" -- "$delivery" malformed "$CONTROLLER_SHA" >/dev/null 2>&1 ||
     sudo -u "$management" /usr/bin/sudo -n -- /usr/bin/true >/dev/null 2>&1; then
    die 'The management UID has an unexpected sudo permission.'
  fi
}
start_native_transport() {
  native_installed
  if ! systemctl is-active --quiet harnessd-nightly-dispatch.socket ||
     ! systemctl is-active --quiet harnessd-nightly-native.socket; then
    confirm 'Are you on a local terminal or an independent SSH session, with active Harnessd turns settled and the controlled restart approved for this maintenance window?'
    /bin/bash "$harnessd/scripts/restart-supervised-operator.sh" --check &&
      /bin/bash "$harnessd/scripts/restart-supervised-operator.sh" --restart ||
      die 'Inspect the supervised Harnessd restart before continuing.'
  fi
  native_running
}
fresh_install() {
  local asset link target
  [[ ! -e "$prefix" && ! -L "$prefix" ]] || die "Inspect existing installation at $prefix before retrying."
  [[ "$(uname -s):$(uname -m)" == Linux:x86_64 ]] || die 'The reviewed executable and bundle require Linux amd64.'
  get_site_inputs
  bootstrap_os_tools
  obtain_bundle
  [[ -f "$SEALED_TOOLS/package-lock.json" && -r "$SEALED_TOOLS/package-lock.json" &&
     -d "$SEALED_TOOLS/node_modules" && -s "$SEALED_TOOLS/tools/tla2tools.jar" &&
     -f "$SEALED_TOOLS/tools/tla2tools.jar" && -r "$SEALED_TOOLS/tools/tla2tools.jar" &&
     -f "$SEALED_TOOLS/tools/alloy-6.2.0/bin/alloy" && -x "$SEALED_TOOLS/tools/alloy-6.2.0/bin/alloy" ]] ||
    die 'Bundle needs the lockfile, installed dependencies, TLC JAR and Alloy executable.'
  prepare_node
  GH_BINARY=$(realpath -e -- "$(type -P gh)") || die 'Install the trusted GitHub CLI first.'
  "$NODE_BINARY" --input-type=module -e 'import {registerHooks} from "node:module"; registerHooks({})'
  [[ "$(uname -s):$(uname -m)" == Linux:x86_64 ]] || die 'The documented tool bundle requires Linux amd64.'
  [[ "$("$NODE_BINARY" -p 'process.versions.node.split(".")[0]')" == 22 ]] || die 'Use the reviewed Node 22.x toolchain.'
  "$GH_BINARY" --version >/dev/null
  printf 'Node %s (version %s, ABI %s)\nGitHub CLI %s\n' "$NODE_BINARY" \
    "$("$NODE_BINARY" -p 'process.versions.node')" "$("$NODE_BINARY" -p 'process.versions.modules')" "$GH_BINARY"

  stage=$scratch
  # Stage an independent checkout of the exact reviewed objects from the bootstrap.
  clean_git init --template= "$stage/runtime"
  clean_git -C "$stage/runtime" fetch --no-tags --depth=1 -- "$source_root" "$CONTROLLER_SHA"
  test "$(clean_git -C "$stage/runtime" rev-parse 'FETCH_HEAD^{commit}')" = "$CONTROLLER_SHA"
  clean_git -C "$stage/runtime" checkout --detach "$CONTROLLER_SHA"
  for asset in scripts/lab/systemd/lagrange-nightly-deliver scripts/lab/nightly-dispatch.js; do
    clean_git -C "$stage/runtime" cat-file -e "$CONTROLLER_SHA:$asset" &&
      [[ -f "$stage/runtime/$asset" && ! -L "$stage/runtime/$asset" ]] ||
      die "The reviewed Lagrange runtime commit must provide $asset."
  done
  cmp -s -- "$stage/runtime/package-lock.json" "$SEALED_TOOLS/package-lock.json" ||
    die 'The bundle lockfile must match the reviewed checkout byte for byte.'
  for asset in node_modules tools/tla2tools.jar tools/alloy-6.2.0; do
    test ! -e "$stage/runtime/$asset"
    mkdir -p "$(dirname "$stage/runtime/$asset")"
    cp -a -- "$SEALED_TOOLS/$asset" "$stage/runtime/$asset"
  done
  find "$stage/runtime" ! -type f ! -type d ! -type l -print -quit > "$stage/special"
  [[ ! -s "$stage/special" ]] || die 'Unsupported filesystem object in runtime.'
  find "$stage/runtime" -type l -print0 > "$stage/links"
  while IFS= read -r -d '' link; do
    [[ "$(readlink -- "$link")" != /* ]] || die "Absolute runtime symlink: $link"
    target=$(realpath -e -- "$link") || die "Broken runtime symlink: $link"
    [[ "$target" == "$stage/runtime/"* ]] || die "Runtime link escapes the installation: $link"
  done < "$stage/links"
  if [[ "$role" == controller || "$role" == stage ]]; then
    controller_inputs
    prepare_private_nfs
  else
    confirm 'Is this the independently verified worker bundle for Node 22.23.2 ABI 127 on this host?'
  fi
  sudo install -d -m 0755 "$conf" /var/lib/lagrange-nightly/source.git/objects
  sudo mkdir -m 0755 -- "$prefix"
  sudo cp -a --no-preserve=ownership -- "$stage/runtime" "$prefix/runtime"
  sudo chown -hR root:root "$prefix/runtime"
  sudo chmod -R a-s,a+rX,go-w "$prefix/runtime"
  sudo install -o root -g root -m 0755 -- "$NODE_BINARY" "$prefix/node"
  sudo install -o root -g root -m 0755 -- "$GH_BINARY" "$prefix/gh"
}
controller_inputs() {
  local file idname ip dst version
  [[ "$COMMISSION" == /* && "$PROVISIONED_SECRETS" == /* ]] || die 'Use absolute provisioning paths.'
  local inventory
  inventory=$(cd "$stage/runtime" && "$NODE_BINARY" --input-type=module - "$COMMISSION/workers.json" <<'NODE'
import fs from 'node:fs';
import {nightlyCommissioningInventory} from './scripts/lab/nightly-worker-config.js';
const {workerAddresses, guestAddresses} = nightlyCommissioningInventory(
  fs.readFileSync(process.argv[2], 'utf8'));
console.log('workers ' + workerAddresses.join(' '));
console.log('guests ' + guestAddresses.join(' '));
NODE
  )
  COMMISSIONED_WORKER_IPS=$(sed -n 's/^workers //p' <<< "$inventory")
  FORMATION_GUEST_IPS=$(sed -n 's/^guests *//p' <<< "$inventory")
  local credentials=(github-status-token github-proof-token github-evidence-token worker-identity)
  # The guest identity and host keys exist only for formation guests.
  [[ -z "$FORMATION_GUEST_IPS" ]] || credentials+=(formation-identity)
  for file in "${credentials[@]}"; do
    sudo test -f "$PROVISIONED_SECRETS/$file" && sudo test ! -L "$PROVISIONED_SECRETS/$file" &&
      [[ "$(sudo stat -c '%u:%a' -- "$PROVISIONED_SECRETS/$file")" =~ ^0:(400|600)$ ]] &&
      sudo test -s "$PROVISIONED_SECRETS/$file" || die "Expected nonempty root-only credential file: $file"
  done
  [[ -z "$FORMATION_GUEST_IPS" || ( -f "$COMMISSION/guest-known_hosts" && -r "$COMMISSION/guest-known_hosts" &&
     ! -L "$COMMISSION/guest-known_hosts" ) ]] ||
    die "Provision the reviewed worker configuration at $COMMISSION/guest-known_hosts. No nightly workloads have been enabled."
  for command in systemctl systemd-escape systemd-analyze mountpoint findmnt; do
    type -P "$command" >/dev/null || die "Missing controller prerequisite: $command"
  done
  version=$(systemctl --version | awk 'NR == 1 { print $2 }')
  [[ "$version" =~ ^[0-9]+$ && "$version" -ge 249 ]] || die 'Linux systemd 249 or newer is required.'
  for ip in $COMMISSIONED_WORKER_IPS; do
    ssh-keygen -F "$ip" -f "$COMMISSION/known_hosts" >/dev/null || die "Missing verified host key for $ip"
  done
  for ip in $FORMATION_GUEST_IPS; do
    ssh-keygen -F "$ip" -f "$COMMISSION/guest-known_hosts" >/dev/null || die "Missing verified guest key for $ip"
  done
  for dst in "$conf" /var/lib/lagrange-nightly-mirror /etc/exports.d/lagrange-nightly.exports \
      /etc/ssh/ssh_config.d/01-lagrange-nightly.conf /etc/systemd/system/lagrange-nightly-*.{timer,service}; do
    [[ ! -e "$dst" && ! -L "$dst" ]] || die "Inspect existing installation at $dst"
  done
  mount_unit=$(systemd-escape -p --suffix=mount /var/lib/lagrange-nightly/source.git/objects)
  [[ "$(systemctl show -p LoadState --value "$mount_unit")" == not-found ]] ||
    die "Existing mount configuration: $mount_unit"
  for idname in lagrange-nightly-readers lagrange-admission lagrange-observer lagrange-evidence lagrange-proof lagrange-nightly-publisher; do
    if getent group "$idname" >/dev/null || getent passwd "$idname" >/dev/null; then
      die "Existing installation identity: $idname"
    fi
  done
  confirm 'Are the supplied bundle for Node 22.23.2 ABI 127, restricted credentials, private network, and verified fleet identities independently approved?'
}
formation_ssh_config() {
  if [[ -z "$FORMATION_GUEST_IPS" ]]; then
    printf '# No formation guests are commissioned; no guest identity is pinned.\n'
  else
    printf 'Match host %s user lagrange-formation\n' "${FORMATION_GUEST_IPS// /,}"
    cat <<'GUEST'
  IdentityFile /etc/lagrange-nightly/formation-identity
  IdentitiesOnly yes
  StrictHostKeyChecking yes
  UserKnownHostsFile /etc/lagrange-nightly/guest-known_hosts
  GlobalKnownHostsFile /dev/null
  ForwardAgent no
  PermitLocalCommand no
  ProxyCommand none
Match all
GUEST
  fi
}
install_formation_inputs() {
  [[ -n "$FORMATION_GUEST_IPS" ]] || return 0
  sudo install -o root -g lagrange-observer -m 0440 "$PROVISIONED_SECRETS/formation-identity" "$conf/formation-identity"
  sudo install -o root -g root -m 0644 "$COMMISSION/guest-known_hosts" "$conf/guest-known_hosts"
}
install_controller() {
  local role ip idname
sudo groupadd --system lagrange-nightly-readers
for role in lagrange-admission lagrange-observer lagrange-evidence lagrange-proof lagrange-nightly-publisher; do
  sudo useradd --system --user-group --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin --groups lagrange-nightly-readers "$role"
done
roles=(lagrange-admission lagrange-observer lagrange-evidence lagrange-proof lagrange-nightly-publisher)
for role in "${roles[@]}"; do
  test "$(id -u "$role")" -gt 0
  for group in $(id -nG "$role"); do
    [[ "$group" == "$role" || "$group" == lagrange-nightly-readers ]]
  done
done
test "$(for role in "${roles[@]}"; do id -u "$role"; done | sort -u | wc -l)" -eq "${#roles[@]}"
sudo install -d -m 0755 /var/lib/lagrange-local-corpus
for name in github-status-token github-evidence-token github-proof-token; do
  sudo install -o root -g root -m 0400 "$PROVISIONED_SECRETS/$name" "$conf/$name"
done
sudo install -o root -g lagrange-observer -m 0440 "$PROVISIONED_SECRETS/worker-identity" "$conf/worker-identity"
sudo install -m 0644 "$COMMISSION/known_hosts" "$conf/known_hosts"
sudo install -m 0644 "$COMMISSION/workers.json" "$conf/workers.json"
sudo install -m 0644 "$COMMISSION/gitconfig" "$conf/gitconfig"
sudo install -m 0644 "$prefix"/runtime/scripts/lab/systemd/lagrange-nightly-*.service /etc/systemd/system/
sudo install -m 0644 "$prefix"/runtime/scripts/lab/systemd/lagrange-nightly-admission.timer /etc/systemd/system/
sudo systemctl daemon-reload
systemd-analyze calendar '*-*-* 00:00:00 Europe/Stockholm'
test "$(systemctl is-enabled lagrange-nightly-admission.timer)" = disabled
install_formation_inputs
formation_ssh_config | sudo install -o root -g root -m 0644 /dev/stdin /etc/ssh/ssh_config.d/01-lagrange-nightly.conf
for ip in $FORMATION_GUEST_IPS; do
  sudo -u lagrange-observer ssh -G "lagrange-formation@$ip" > "$scratch/guest-ssh"
  grep -Fxq 'identitiesonly yes' "$scratch/guest-ssh" && grep -Fxq 'identityfile /etc/lagrange-nightly/formation-identity' "$scratch/guest-ssh" ||
    die "Unexpected effective SSH identity for guest $ip"
done
mirror=/var/lib/lagrange-nightly-mirror/repo.git
view=/var/lib/lagrange-nightly/source.git/objects
sudo install -d -o lagrange-observer -g lagrange-nightly-readers -m 0750 /var/lib/lagrange-nightly-mirror
sudo -u lagrange-observer -g lagrange-nightly-readers env -i PATH=/usr/bin:/bin HOME=/nonexistent \
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
  sh -c 'umask 0027 && exec git init --template= --bare "$1"' sh "$mirror"
sudo chmod 0750 "$mirror"
sudo install -d -m 0755 /etc/exports.d
sudo install -m 0644 /dev/stdin "/etc/systemd/system/$mount_unit" <<UNIT
[Unit]
Description=Read-only public Lagrange nightly Git objects
[Mount]
What=$mirror/objects
Where=$view
Type=none
Options=bind,ro
[Install]
WantedBy=local-fs.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now "$mount_unit"
mountpoint -q "$view" && findmnt -rn -M "$view" -O ro >/dev/null ||
  die 'Public object view must be mounted read-only.'
opts="ro,sync,all_squash,anonuid=$(id -u lagrange-observer),anongid=$(getent group lagrange-nightly-readers | cut -d: -f3),no_subtree_check"
for ip in $COMMISSIONED_WORKER_IPS; do
  sudo /usr/sbin/exportfs -i -o "$opts" "$ip/32:$mirror/objects"
done
verify_private_nfs
{
  printf '%s' "$mirror/objects"
  for ip in $COMMISSIONED_WORKER_IPS; do printf ' %s/32(%s)' "$ip" "$opts"; done
  printf '\n'
} | sudo install -m 0644 /dev/stdin /etc/exports.d/lagrange-nightly.exports
printf 'Controller installed. The object export for the approved workers is %s\n' "$mirror/objects"
}
verify_private_nfs() {
  local exports uid gid
  systemctl is-active --quiet nfs-server.service || die 'The private NFS service is inactive.'
  exports=$(sudo /usr/sbin/exportfs -s) || die 'Cannot read the active NFS export table.'
  uid=$(id -u lagrange-observer)
  gid=$(getent group lagrange-nightly-readers | cut -d: -f3)
  [[ "$uid" =~ ^[1-9][0-9]*$ && "$gid" =~ ^[1-9][0-9]*$ ]] ||
    die 'Cannot resolve the dedicated NFS export identities.'
  (cd "$prefix/runtime" && env -i PATH=/usr/bin:/bin HOME=/nonexistent \
    "$prefix/node" --input-type=module - "$conf/workers.json" "$mirror/objects" "$view" "$uid" "$gid" \
    3<<<"$exports" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import {parseNightlyWorkers} from './scripts/lab/nightly-worker-config.js';

const [inventory, mirror, view, uid, gid] = process.argv.slice(2);
const expected = new Set(parseNightlyWorkers(fs.readFileSync(inventory, 'utf8')).map(w => w.address));
if (!expected.size) throw new Error('The installed nightly worker inventory is empty');
const required = ['ro', 'all_squash', 'no_subtree_check'];
const defaults = ['sync', 'wdelay', 'hide', 'secure', 'root_squash', 'sec=sys'];
for (const [key, id] of [['anonuid', uid], ['anongid', gid]]) {
  (id === '65534' ? defaults : required).push(`${key}=${id}`);
}
const allowed = new Set([...required, ...defaults]);
const overlaps = (a, b) => a === '/' || a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
for (const line of fs.readFileSync(3, 'utf8').trim().split('\n')) {
  const [encodedPath, ...clients] = line.trim().split(/\s+/u);
  if (!encodedPath) continue;
  const directory = path.resolve(encodedPath.replace(/\\([0-7]{3})/gu,
    (_, octal) => String.fromCharCode(Number.parseInt(octal, 8))));
  if (directory !== mirror) {
    if (overlaps(directory, mirror) || overlaps(directory, view)) {
      throw new Error('Another NFS export overlaps the nightly object mirror or its public view');
    }
    continue;
  }
  for (const client of clients) {
    const match = /^(\d+\.\d+\.\d+\.\d+)(?:\/32)?\(([^()]*)\)$/u.exec(client);
    if (!match || !expected.delete(match[1])) throw new Error('Unexpected nightly NFS export client');
    const options = match[2].split(',');
    if (options.some(option => !allowed.has(option)) || required.some(option => !options.includes(option))) {
      throw new Error('Unexpected nightly NFS export options');
    }
  }
}
if (expected.size) throw new Error('The active nightly NFS export is missing approved workers');
NODE
  ) || die 'Inspect the active nightly NFS export before continuing.'
}
trusted_runtime() {
  local directory file target
  for directory in / /usr /usr/local /usr/local/lib "$prefix" "$prefix/runtime"; do
    [[ -d "$directory" && ! -L "$directory" && "$(stat -c '%u' "$directory")" == 0 &&
       -z "$(find "$directory" -maxdepth 0 -perm /022 -print -quit)" ]] ||
      die "Inspect writable or indirect runtime path $directory."
  done
  [[ -f "$prefix/node" && ! -L "$prefix/node" && "$(stat -c '%u:%a' "$prefix/node")" == 0:755 &&
     "$(sha256sum < "$prefix/node")" == "$node_binary_hash  -" ]] ||
    die 'Installed Lagrange Node binary differs from its reviewed bytes.'
  find "$prefix/runtime" ! -type l \( ! -user root -o -perm /022 \) -print -quit > "$scratch/unsafe-runtime"
  [[ ! -s "$scratch/unsafe-runtime" ]] || die 'Installed Lagrange runtime has unsafe file permissions.'
  find "$prefix/runtime" -type l -print0 > "$scratch/runtime-links"
  while IFS= read -r -d '' file; do
    target=$(realpath -e -- "$file") && [[ "$target" == "$prefix/runtime/"* ]] ||
      die "Installed Lagrange runtime contains an unconfined link: $file"
  done < "$scratch/runtime-links"
  clean_git -C "$source_root" ls-files -z > "$scratch/runtime-tracked"
  while IFS= read -r -d '' file; do
    if [[ -L "$source_root/$file" ]]; then
      [[ -L "$prefix/runtime/$file" &&
         "$(readlink -- "$source_root/$file")" == "$(readlink -- "$prefix/runtime/$file")" ]] ||
        die "Installed runtime link differs from the reviewed source: $file."
    else
      [[ -f "$prefix/runtime/$file" && ! -L "$prefix/runtime/$file" ]] &&
        cmp -s -- "$source_root/$file" "$prefix/runtime/$file" ||
        die "Installed runtime file differs from the reviewed source: $file."
    fi
  done < "$scratch/runtime-tracked"
}
# The installed fleet decides which formation files exist, through the same
# inventory owner as installation: guests need an identity and host keys.
installed_controller_inputs() {
  local guests
  installed_inputs=(workers.json known_hosts gitconfig worker-identity
    github-status-token github-proof-token github-evidence-token)
  guests=$(cd "$prefix/runtime" && env -i PATH=/usr/bin:/bin HOME=/nonexistent \
    "$prefix/node" --input-type=module - "$conf/workers.json" <<'NODE'
import fs from 'node:fs';
import {nightlyCommissioningInventory} from './scripts/lab/nightly-worker-config.js';
const {guestAddresses} = nightlyCommissioningInventory(fs.readFileSync(process.argv[2], 'utf8'));
console.log(guestAddresses.length);
NODE
  ) && [[ "$guests" =~ ^[0-9]+$ ]] || die 'Inspect the installed nightly worker inventory.'
  (( guests == 0 )) || installed_inputs+=(guest-known_hosts formation-identity)
}
controller_state() {
  local unit query file load dropins installed=0 expected=0 current
  local installed_inputs
  mirror=/var/lib/lagrange-nightly-mirror/repo.git
  view=/var/lib/lagrange-nightly/source.git/objects
  mount_unit=$(systemd-escape -p --suffix=mount "$view")
  for unit in "$timer" lagrange-nightly-{admission,dispatch,evidence@,observe@,proof@,report@}.service "$mount_unit"; do
    file="/etc/systemd/system/$unit"
    query=${unit/@.service/@2000-01-01.service}
    load=$(systemctl show -p LoadState --value "$query") || die "Cannot determine systemd state for $unit."
    (( expected += 1 ))
    if [[ "$load" == not-found && ! -e "$file" && ! -L "$file" ]]; then
      continue
    fi
    dropins=$(systemctl show -p DropInPaths --value "$query") || die "Cannot inspect overrides for $unit."
    [[ "$load" == loaded && -f "$file" && ! -L "$file" &&
       "$(systemctl show -p FragmentPath --value "$query")" == "$file" &&
       -z "$dropins" &&
       "$(systemctl show -p NeedDaemonReload --value "$query")" == no ]] ||
      die "Inspect the installed unit and overrides for $unit."
    if [[ "$unit" != "$mount_unit" ]]; then
      cmp -s -- "$file" "$prefix/runtime/scripts/lab/systemd/$unit" ||
        die "Installed unit differs from the runtime: $unit. See partial-install recovery."
    fi
    (( installed += 1 ))
  done
  if (( installed == 0 )); then
    for file in "$prefix" "$conf" "${mirror%/*}" /etc/exports.d/lagrange-nightly.exports \
        /etc/ssh/ssh_config.d/01-lagrange-nightly.conf; do
      [[ ! -e "$file" && ! -L "$file" ]] || die "Inspect the partial installation at $file. See partial-install recovery."
    done
    installation=fresh
    return
  fi
  (( installed == expected )) || die 'Inspect the partial systemd installation. See partial-install recovery.'
  trusted_runtime
  [[ "$(clean_git -c safe.directory="$prefix/runtime" -C "$prefix/runtime" rev-parse --verify HEAD)" == "$CONTROLLER_SHA" ]] ||
    die 'Installed Lagrange release differs from the reviewed revision. See partial-install recovery.'
  [[ -x "$prefix/gh" && -f "$prefix/gh" && ! -L "$prefix/gh" &&
     "$(stat -c '%u:%a' "$prefix/gh")" == 0:755 ]] ||
    die 'Inspect the installed GitHub CLI.'
  installed_controller_inputs
  for file in "${installed_inputs[@]}"; do
    sudo test -f "$conf/$file" && sudo test ! -L "$conf/$file" && sudo test -s "$conf/$file" ||
      die "Inspect the installed controller input $file."
  done
  [[ -s /etc/exports.d/lagrange-nightly.exports && -s /etc/ssh/ssh_config.d/01-lagrange-nightly.conf ]] ||
    die 'Inspect the installed NFS and SSH configuration.'
  mountpoint -q "$view" && findmnt -rn -M "$view" -O ro >/dev/null ||
    die 'The public object view must be mounted read-only.'
  local public_inode mirror_inode
  public_inode=$(sudo /usr/bin/stat -Lc '%d:%i' -- "$view") || die 'Cannot inspect the public object view.'
  mirror_inode=$(sudo /usr/bin/stat -Lc '%d:%i' -- "$mirror/objects") || die 'Cannot inspect the private mirror.'
  [[ "$public_inode" == "$mirror_inode" ]] || die 'The public view must expose the installed mirror objects.'
  verify_private_nfs
  case "$(systemctl is-enabled "$timer" 2>/dev/null || true):$(systemctl show -p ActiveState --value "$timer")" in
    enabled:active) installation=active ;;
    disabled:inactive) installation=installed ;;
    *) die 'Inspect the timer enablement and activity before resuming.' ;;
  esac
}
latest_admission() {
  local frozen
  frozen=$(cd "$prefix/runtime" && sudo -u lagrange-evidence -g lagrange-nightly-readers \
    /usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent "$prefix/node" --input-type=module - <<'NODE'
import fs from 'node:fs';
import {assertNightlyDirectory, NIGHTLY_ADMISSIONS_DIRECTORY, readNightlyAdmission}
  from './scripts/nightly-lab-admission.js';
import {nightlyOwner, NIGHTLY_ACCOUNTS} from './scripts/solve/nightly-evidence.js';

const directory = NIGHTLY_ADMISSIONS_DIRECTORY;
if (fs.lstatSync(directory, {throwIfNoEntry: false})) {
  const uid = nightlyOwner(NIGHTLY_ACCOUNTS.admission);
  assertNightlyDirectory(directory, uid);
  const latest = fs.readdirSync(directory).filter(name => /^\d{4}-\d{2}-\d{2}\.json$/u.test(name)).sort().at(-1);
  if (latest) {
    const {date, sha} = readNightlyAdmission(directory, latest.slice(0, -5), uid);
    console.log(date, sha);
  }
}
NODE
  ) || die 'The latest frozen admission could not be verified.'
  night=
  sha=
  if [[ -n "$frozen" ]]; then
    read -r night sha <<<"$frozen"
  fi
}
require_file_mode() {
  local file=$1 policy=$2 mode
  sudo test -f "$file" && sudo test ! -L "$file" &&
    mode=$(sudo stat -c '%u:%g:%a' -- "$file") && [[ "$mode" =~ $policy ]] ||
    die "Unexpected owner, group, or mode for $file."
}
management_ssh_policy() {
  local source=$1 port expected client_key server_key
  sudo -u harnessd-nightly /usr/bin/env -i PATH=/usr/bin:/bin HOME="$harnessd_state" \
    /usr/bin/ssh -G -o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no \
    -o ClearAllForwardings=yes -- "$source" > "$scratch/management-ssh" ||
    die 'Inspect the effective management SSH configuration.'
  [[ "$(awk '$1 == "identityfile" {print $2}' "$scratch/management-ssh")" == "$harnessd_state/.ssh/id_ed25519" &&
     "$(awk '$1 == "userknownhostsfile" {$1=""; sub(/^ /, ""); print}' "$scratch/management-ssh")" == "$harnessd_state/.ssh/known_hosts" ]] &&
    grep -Fxq 'identitiesonly yes' "$scratch/management-ssh" &&
    grep -Fxq 'hostname 127.0.0.1' "$scratch/management-ssh" &&
    grep -Fxq "user $management" "$scratch/management-ssh" &&
    grep -Fxq 'globalknownhostsfile /dev/null' "$scratch/management-ssh" &&
    ! grep -Eq '^(proxy(command|jump)|bindaddress|bindinterface) ' "$scratch/management-ssh" ||
    die 'The management transport must use its single dedicated key and a direct loopback connection.'
  port=$(awk '$1 == "port" {print $2}' "$scratch/management-ssh")
  [[ "$port" =~ ^[0-9]+$ ]] || die 'The management SSH port is unavailable.'
  sudo /usr/sbin/sshd -T -C "user=$management,host=127.0.0.1,addr=127.0.0.1,laddr=127.0.0.1,lport=$port" \
    > "$scratch/management-sshd" || die 'Inspect the effective management sshd Match policy.'
  local -a required_policy=('authorizedkeysfile /etc/harnessd-nightly/management_authorized_keys'
    'authorizedkeyscommand none' 'trustedusercakeys none' 'authorizedprincipalscommand none'
    'authenticationmethods publickey' 'pubkeyauthentication yes' 'passwordauthentication no'
    'kbdinteractiveauthentication no' 'hostbasedauthentication no' 'gssapiauthentication no'
    'disableforwarding yes' 'permittty no' 'permituserrc no' 'usedns no')
  for expected in "${required_policy[@]}"; do
    grep -Fxq "$expected" "$scratch/management-sshd" ||
      die "The effective management sshd policy must specify $expected."
  done
  client_key=$(sudo -u harnessd-nightly /usr/bin/ssh-keygen -y -P '' -f "$harnessd_state/.ssh/id_ed25519") ||
    die 'The dedicated controller key cannot be read unattended.'
  client_key=$(awk '{print $1, $2}' <<<"$client_key")
  server_key=$(sudo /usr/bin/awk '
    NF && $1 !~ /^#/ {
      if ($1 != "restrict,from=\"127.0.0.1\"" || $2 != "ssh-ed25519" || NF < 3) exit 1
      print $2, $3
    }' /etc/harnessd-nightly/management_authorized_keys) ||
    die 'The worker requires a single plain Ed25519 key restricted to loopback.'
  [[ "$client_key" == ssh-ed25519\ * && "$client_key" == "$server_key" ]] ||
    die 'The root-owned authorized key differs from the dedicated controller key.'
}
site_seal() {
  local operation=$1 sealed_sha=$2 config worker_host worker_config worker_home
  local controller_uid worker_uid controller_gid worker_gid observer_gid
  local controller_generation worker_generation file installed_inputs
  management_ready
  controller_uid=$(id -u harnessd-nightly)
  worker_uid=$(id -u "$management")
  controller_gid=$(id -g harnessd-nightly)
  worker_gid=$(id -g "$management")
  observer_gid=$(id -g lagrange-observer)
  config=$(sudo -u harnessd-nightly /usr/bin/jq -ec '.workers["nightly-management"]' "$lab_config")
  worker_host=$(/usr/bin/jq -er '.ssh' <<<"$config")
  worker_config=$(/usr/bin/jq -er '.config | select(. == "/etc/harnessd-nightly/worker.json")' <<<"$config") ||
    die 'Place the approved worker configuration at /etc/harnessd-nightly/worker.json.'
  worker_home=$(getent passwd "$management" | cut -d: -f6)
  controller_generation=$(/usr/bin/jq -er '.generation' "$scratch/hosts")
  worker_generation=$(/usr/bin/jq -er '.hosts["nightly-management"].generation' "$scratch/hosts")
  [[ "$worker_home" == /var/lib/lagrange-nightly-management ]] ||
    die 'The management UID needs its dedicated worker home.'
  management_ssh_policy "$worker_host"
  require_file_mode "$lab_config" "^$controller_uid:$controller_gid:600$"
  require_file_mode "$worker_config" "^$worker_uid:$worker_gid:600$"
  require_file_mode "$harnessd_state/.ssh/id_ed25519" "^$controller_uid:$controller_gid:(400|600)$"
  require_file_mode "$harnessd_state/.ssh/config" "^$controller_uid:$controller_gid:(400|600)$"
  require_file_mode "$harnessd_state/.ssh/known_hosts" "^$controller_uid:$controller_gid:(600|644)$"
  require_file_mode /etc/harnessd-nightly/management_authorized_keys '^0:0:644$'
  sudo -u "$management" /usr/bin/test -r /etc/harnessd-nightly/management_authorized_keys ||
    die 'The management account must be able to read its root-owned SSH public key file.'
  installed_controller_inputs
  for file in worker-identity formation-identity; do
    [[ " ${installed_inputs[*]} " == *" $file "* ]] || continue
    require_file_mode "$conf/$file" "^0:$observer_gid:440$"
  done
  for file in github-status-token github-proof-token github-evidence-token; do
    require_file_mode "$conf/$file" '^0:0:400$'
  done
  sudo /usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent /bin/bash -s -- \
    "$operation" "$delivery_state/$night.site.sha256" \
    "$CONTROLLER_SHA:$HARNESSD_SHA:$LAB_RELEASE:$night:$sealed_sha:$controller_uid:$worker_uid:$controller_generation:$worker_generation" \
    "${installed_inputs[@]/#/$conf/}" \
    "$lab_config" "$worker_config" "$harnessd_state"/.ssh/{id_ed25519,known_hosts,config} \
    /etc/harnessd-nightly/management_authorized_keys "$scratch/management-ssh" "$scratch/management-sshd" \
    "$sudoers" "$delivery" \
    /etc/ssh/ssh_config.d/01-lagrange-nightly.conf /etc/exports.d/lagrange-nightly.exports <<'SEAL' ||
set -euo pipefail
umask 077
operation=$1
receipt=$2
binding=$3
shift 3
for file; do
  [[ -f "$file" && ! -L "$file" ]] || exit 1
done
digest=$({
  printf '%s\n' "$binding"
  stat -c '%u:%g:%a' -- "$@"
  sha256sum -- "$@" | awk '{print $1}'
} | sha256sum)
if [[ "$operation" == create && ! -e "$receipt" && ! -L "$receipt" ]]; then
  (set -o noclobber; printf '%s\n' "$digest" > "$receipt")
else
  [[ -f "$receipt" && ! -L "$receipt" && "$(stat -c '%u:%a' "$receipt")" == 0:600 ]]
  printf '%s\n' "$digest" | cmp -s - "$receipt"
fi
SEAL
    die 'Commissioned site inputs changed or the protected site receipt is missing. Retain the original and commission a new authorized date.'
}
wait_for_evidence() {
  local closes
  closes=$(date -d "$night 06:00" +%s)
  printf 'Observing the frozen admission %s (%s). Follow journalctl -fu lagrange-nightly-dispatch.service.\n' "$night" "$sha"
  while ! sudo test -f "/var/lib/lagrange-local-corpus/nightly-evidence/$night.json"; do
    (( $(date +%s) < closes + 600 )) || die 'Evidence delivery incomplete; inspect the original request and dated units.'
    sudo systemctl is-failed --quiet lagrange-nightly-dispatch.service &&
      die 'Native handoff failed or could not be confirmed. Inspect the original request before recovery.'
    sleep 30
  done
  printf 'Evidence retained. Review the dated units, delivery and negative controls before approving cutover.\n'
}
commission() {
  latest_admission
  local today closes run_date approval_tmp repo_main window_seconds
  today=$(date +%F)
  if [[ "$night" == "$today" ]]; then
    wait_for_evidence
    return
  fi
  night=$today
  closes=$(date -d "$night 06:00" +%s)
  if (( $(date +%s) >= closes )); then
    [[ "$role" == controller ]] ||
      die 'Manual admission requires an attended 00:00–06:00 Stockholm window.'
    confirm 'Wait in this terminal for the next authorized Stockholm midnight with the timer disabled?'
    local midnight
    midnight=$(date -d 'tomorrow 00:00' +%s)
    sleep "$((midnight - $(date +%s)))"
    night=$(date +%F)
    closes=$(date -d "$night 06:00" +%s)
  fi
  ask REVIEWED_SHA 'Full independently reviewed canonical main SHA for the commissioning run'
  [[ "$REVIEWED_SHA" =~ ^[0-9a-f]{40}$ ]] || die 'A full reviewed commit is required.'
  confirm 'Have all worker and guest boundaries been commissioned, including persistent read-only object mounts, lock identity, thermals, isolation and cleanup, and has Agent A released lab capacity for this window?'
  repo_main=$(cd "$prefix/runtime" && env -i PATH=/usr/bin:/bin HOME=/nonexistent "$prefix/node" --input-type=module -e '
    import {canonicalMainSha} from "./scripts/nightly-lab-admission.js"; console.log(canonicalMainSha());')
  [[ "$repo_main" == "$REVIEWED_SHA" ]] || die 'Approval does not match canonical main.'
  site_seal create "$REVIEWED_SHA"
  window_seconds=$((closes - $(date +%s)))
  (( window_seconds > 0 )) || die 'The Stockholm admission window has closed.'
  sudo -u lagrange-observer -g lagrange-nightly-readers env -i PATH=/usr/bin:/bin HOME=/nonexistent \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https \
    timeout "$window_seconds" git -C "$mirror" -c core.hooksPath=/dev/null \
    -c http.followRedirects=false -c credential.helper= -c fetch.fsckObjects=true fetch \
    --no-tags --no-auto-maintenance --refmap= -- https://github.com/psvensson/lagrange.git \
    "+$REVIEWED_SHA:refs/lagrange-nightly/frozen"
  (( $(date +%s) < closes )) || die 'Window closed during mirror seed; no work admitted.'
  run_date=$night
  latest_admission
  if [[ "$night" == "$run_date" ]]; then
    wait_for_evidence
    return
  fi
  night=$run_date
  approval_tmp=$(sudo mktemp "$conf/.reviewed-main-sha.XXXXXXXX")
  printf '%s\n' "$REVIEWED_SHA" | sudo tee "$approval_tmp" >/dev/null
  sudo chmod 0644 "$approval_tmp"
  sudo mv -T "$approval_tmp" "$conf/reviewed-main-sha"
  sudo systemctl start lagrange-nightly-admission.service
  latest_admission
  [[ "$night" == "$run_date" && "$sha" == "$REVIEWED_SHA" ]] ||
    die 'The admission service did not freeze the approved date and commit.'
  wait_for_evidence
}
native_evidence() {
  local checks="$source_root/scripts/lab/nightly-install-checks.js"
  sudo /usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent "$harnessd_node" \
    --input-type=module - claim "$delivery_state" "$night" "$sha" < "$checks" ||
    die 'The original receiver claim could not be verified.'
  sudo -u harnessd-nightly /usr/bin/env -i PATH=/usr/bin:/bin HOME="$harnessd_state" "$harnessd_node" \
    --input-type=module - evidence "$harnessd_state" "$night" "$sha" "$(id -u harnessd-nightly)" < "$checks" ||
    die 'The frozen admission has no verified complete native dispatch.'
}
await_nightly_status() {
  local expected_state=$1 expected_description=$2 asset=$3 corpus_proof=$4
  local page state delivery_deadline
  delivery_deadline=$(( $(date +%s) + 900 ))
  while :; do
    page=1
    state=
    while :; do
      curl -q -fsS --proto '=https' --max-time 30 --output "$work/status.json" \
        "https://api.github.com/repos/psvensson/lagrange/commits/$sha/status?per_page=100&page=$page"
      jq -e --arg sha "$sha" '.sha == $sha and (.statuses | type == "array")' "$work/status.json" >/dev/null
      state=$(jq -r '.statuses[] | select(.context == "nightly/lab") | .state' "$work/status.json")
      [[ -z "$state" && "$(jq '.statuses | length' "$work/status.json")" == 100 ]] || break
      page=$((page+1))
    done
    case "$state" in
      pending|'') ;;
      "$expected_state")
        jq -e --arg asset "$asset" --arg description "$expected_description" 'any(.statuses[];
          .context == "nightly/lab" and .target_url == $asset and .description == $description)' \
          "$work/status.json" >/dev/null ||
          die 'GitHub status belongs to a different dated observation.'
        [[ "$corpus_proof" == required ]] || return 0
        if (cd "$work/proof" && "${clean_git_env[@]}" timeout 90 "$prefix/node" \
            "$prefix/runtime/scripts/proof-authority.js" check corpus-full-v1 "$sha" \
            --remote https://github.com/psvensson/lagrange.git); then return 0; fi
        ;;
      failure|error|success) die "GitHub recorded $state for $sha. Inspect its evidence." ;;
      *) die 'Unexpected GitHub status.' ;;
    esac
    (( $(date +%s) < delivery_deadline )) || die 'Delivery incomplete. Inspect the dated units, then use activate.'
    sleep 30
  done
}
activate() {
latest_admission
[[ -n "$night" ]] || die 'Commissioning has not frozen an admission.'
review_date=$night
review_sha=$sha
native_evidence
site_seal verify "$sha"
cd "$prefix/runtime"
custody=$(sudo -u lagrange-evidence -g lagrange-nightly-readers /usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent \
  "$prefix/node" --input-type=module - "$night" "$sha" <<'NODE'
import {NIGHTLY_ADMISSIONS_DIRECTORY, readNightlyAdmission, readNightlyFile}
  from './scripts/nightly-lab-admission.js';
import {NIGHTLY_OBSERVATIONS_DIRECTORY} from './scripts/nightly-lab-observation.js';
import {evidenceUrl, nightlyOwner, NIGHTLY_ACCOUNTS, nightlyPublicEvidence}
  from './scripts/solve/nightly-evidence.js';
import {NIGHTLY_ACTIVATION, nightlyActivation} from './scripts/solve/nightly-admission-status.js';
import {nightlyPhysicalScenarioConfig, readNightlyCommissionedInventory}
  from './scripts/lab/nightly-worker-config.js';

const [date, sha] = process.argv.slice(2);
const admission = readNightlyAdmission(
  NIGHTLY_ADMISSIONS_DIRECTORY, date, nightlyOwner(NIGHTLY_ACCOUNTS.admission));
if (admission.sha !== sha) throw new Error('Frozen admission SHA differs from reviewed SHA');
const observed = nightlyPublicEvidence(
  admission, NIGHTLY_OBSERVATIONS_DIRECTORY, nightlyOwner(NIGHTLY_ACCOUNTS.observer));
const decision = nightlyActivation(observed, readNightlyCommissionedInventory(),
  nightlyPhysicalScenarioConfig().size);
if (decision.activation === NIGHTLY_ACTIVATION.INCOMPLETE) {
  throw new Error('Protected observation has incomplete obligations');
}
const dir = '/var/lib/lagrange-local-corpus/nightly-evidence';
const uid = nightlyOwner(NIGHTLY_ACCOUNTS.evidence);
const url = evidenceUrl(observed, uid, dir);
const receipt = JSON.parse(readNightlyFile(dir, date + '.json', uid, 1024));
process.stdout.write(JSON.stringify({url, sha256: receipt.sha256, bytes: receipt.bytes,
  activation: decision.activation, state: decision.state, description: decision.description,
  corpusProof: decision.corpusProof}));
NODE
)
asset=$(jq -er '.url' <<<"$custody")
activation=$(jq -er '.activation' <<<"$custody")
expected_state=$(jq -er '.state' <<<"$custody")
expected_description=$(jq -er '.description' <<<"$custody")
corpus_proof=$(jq -er '.corpusProof' <<<"$custody")
[[ "$activation" =~ ^(complete|staffed-complete)$ && "$expected_state" =~ ^(success|error)$ &&
   "$corpus_proof" =~ ^(required|not-required)$ ]] || die 'Unexpected activation decision.'
work=$scratch
curl -q -fsSL --proto '=https' --proto-redir '=https' --max-time 120 \
  "$asset" --output "$work/asset.json"
[[ "$(sha256sum < "$work/asset.json" | cut -d' ' -f1)" == "$(jq -er '.sha256' <<<"$custody")" &&
   "$(wc -c < "$work/asset.json")" == "$(jq -er '.bytes' <<<"$custody")" ]] ||
  die 'Downloaded asset differs from the protected custody record.'
clean_git_env=(/usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https)
"${clean_git_env[@]}" git init --quiet --template= "$work/proof"
await_nightly_status "$expected_state" "$expected_description" "$asset" "$corpus_proof"
printf 'Verified %s commissioning evidence for %s on %s.\n' "$activation" "$sha" "$night"
confirm "Has an independent reviewer accepted the native request status, scope closure, credential isolation, replay and permission refusals, retained delivery, busy-host, disconnect, newer-main, malformed-report and failed-delivery controls for $night ($sha), and has Agent A published and approved cutover?"
confirm 'Has the cutover owner confirmed this will be the sole recurring nightly timer and stopped any retired timer?'
latest_admission
[[ "$night" == "$review_date" && "$sha" == "$review_sha" ]] || die 'Frozen admission changed during review.'
controller_state
[[ "$installation" == installed ]] || die 'Timer state changed during review.'
native_running
native_evidence
site_seal verify "$sha"
sudo systemctl enable --now "$timer"
systemctl is-enabled --quiet "$timer" && systemctl is-active --quiet "$timer" || die 'Check systemd activation state.'
systemctl list-timers "$timer"
}
case "$role" in
  worker-runtime)
    fresh_install
    fixture=$(cd "$prefix/runtime" && "$prefix/node" --input-type=module -e \
      'import {MOVIELENS_FILE} from "./scripts/lab/probe.js"; process.stdout.write(MOVIELENS_FILE)')
    [[ "$(realpath -e -- "$SEALED_TOOLS/$fixture")" == "$(realpath -e -- "$SEALED_TOOLS")/$fixture" ]]
    sudo install -D -o root -g root -m 0444 -- "$SEALED_TOOLS/$fixture" "$prefix/$fixture"
    (cd "$prefix/runtime" && "$prefix/node" --input-type=module -e \
      'import {prepareNightlyCorpusFixture} from "./scripts/lab/nightly-worker.js";
       prepareNightlyCorpusFixture(process.argv[1], 0)' "$prefix")
    printf 'Worker runtime installed. Continue with worker commissioning in home-lab.md.\n'
    ;;
  controller|stage|commission|activate)
    controller_state
    if [[ "$installation" == active ]]; then
      printf 'The nightly timer is enabled and active.\n'
      systemctl list-timers "$timer"
      exit 0
    fi
    if [[ "$installation" == fresh && "$role" != controller && "$role" != stage ]]; then
      die 'Install the controller first.'
    fi
    native_release
    management_ready
    if [[ "$installation" == fresh ]]; then
      native_files
      confirm 'Are the Harnessd upgrade and isolated Lab configuration reviewed, and may the native sockets and fixed delivery sudo rule be staged on this integration host?'
      fresh_install
      install_controller
      stage_native_transport
      controller_state
      [[ "$installation" == installed ]] || die 'Controller did not reach a complete disabled installation.'
    fi
    case "$role" in
      controller)
        start_native_transport
        commission
        activate
        ;;
      stage)
        native_installed
        printf 'Controller staged with the nightly timer disabled. Run the default controller operation to resume.\n'
        ;;
      commission)
        native_running
        commission
        ;;
      activate)
        native_running
        activate
        ;;
    esac
    ;;
esac
