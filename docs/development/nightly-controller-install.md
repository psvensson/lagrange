---
audience: development
---

# Install and enable the local nightly timer

Run the Bash block below in the trusted operator's terminal. It obtains the provisioned site inputs, installs missing host tools and the reviewed runtime at `6364358117ca5b9e4577fefbbd781208d0569770`, and uses the existing Lagrange services to commission the lab. Keep this terminal open for the commissioning run. A daytime installation waits until midnight in Europe/Stockholm. An interruption leaves recurring admission disabled until activation. If installation stops midway, inspect the reported host state before repeating any privileged step.

| Operation | Where and when |
| --- | --- |
| `controller` | Fresh Linux controller. Installs the runtime, dedicated identities, units, read-only object mount and private NFS export. Continues through commissioning, evidence verification and activation in this terminal. |
| `worker-runtime` | Each approved worker. Installs the same runtime and verified MovieLens fixture. Finish the host-specific isolation steps in the lab guide. |
| `commission` | Controller with installation complete. Runs first admission in an authorized window and proceeds to activation. Inspect any admission already frozen for that date. |
| `activate` | Installed controller with an independently reviewed, completed run. Verifies its dated evidence and enables the midnight timer. |

## Prepare the site inputs

- Use separate controller and worker hosts. Reserve five independent physical workers and their isolated guests for formation. Configure SSH, the private NFS service, worker isolation and guest networking with the existing lab owner. Workers mount the public object export after the controller prints its location. Confirm machine-lock ownership and native CPU and SSD sensors before commissioning. [Worker and guest commissioning](home-lab.md#install-and-commission-the-nightly-controller)
- Use a Linux controller with systemd 249 or newer. Supply the reviewed worker tools for Linux amd64 and Node 22.23.2 (ABI 127). The guide includes the exact fetch, build, verification and transfer commands. Keep credentials outside the build VM. [Prepare the offline tools](nightly-offline-tools.md)
- Prepare a reviewed controller directory with `workers.json`, `known_hosts`, `guest-known_hosts` and `gitconfig`. Use the host and guest public keys whose fingerprints you verified out of band. Each entry under `{"workers":[...]}` needs a unique `name`, private IPv4 `address` and authorized `roles` from `corpus`, `static`, `models` and `physical`. Physical workers also have a unique private `guestAddress`. Keep the Git config free of credential helpers, hooks, filters, aliases, URL rewrites and wildcard safe directories.
- In the controller's root-only provisioned directory, place five nonempty root-owned files with mode 0400 or 0600. The private SSH keys `worker-identity` and `formation-identity` correspond to the restricted public keys installed on the workers and guests. The three GitHub files each contain one dedicated credential for `psvensson/lagrange`. Give `github-status-token` commit-status write. Give `github-evidence-token` access to upload the existing `solve-evidence` release assets and `github-proof-token` access to write the existing proof refs. Apply repository rules restricting branch, tag and proof writes for these identities. The installer reads only the provisioned paths and keeps tokens out of its arguments and output. [GitHub credential provisioning](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
- Approve the exact canonical main SHA for the first admission and coordinate the window with the product publication owner. Before activation, independently review the real interruption and failure controls and retained evidence for this lab configuration. A fresh installation without these site inputs cannot commission or enable recurring workloads. [Commissioning controls and recovery](home-lab.md#install-and-commission-the-nightly-controller)

The default site directory is `/etc/lagrange-nightly-provisioning`. Its `controller/` contains the four public configuration files above, `credentials/` holds the five restricted files, and `bundle/` holds the independently verified Linux amd64 bundle for Node 22.23.2 (ABI 127). An existing provisioner can supply `LAGRANGE_NIGHTLY_SITE` or the individual `COMMISSION`, `PROVISIONED_SECRETS` and `SEALED_TOOLS` paths. Workers consume only the bundle. Keep the staging area under administrator control, readable as needed by the installing operator, and inaccessible for modification by test processes.

For automatic delivery from an approved HTTPS store, supply two files in the site directory instead of staging `bundle/`. Put the archive URL in `bundle.url` and its independently approved 64-character SHA-256 in `bundle.sha256`. Package the verified bundle on the isolated builder with `tar -czf nightly-tools.tar.gz -C "$BUILD/bundle" .` and record `sha256sum nightly-tools.tar.gz` in its existing review. Use an access-controlled store authorized for these assets. The installer verifies the digest before extracting anything as the unprivileged operator. Distribution packages use the OS trust store. The Node archive and executable are pinned to the official Linux amd64 release. [Node 22.23.2 checksums](https://nodejs.org/dist/v22.23.2/SHASUMS256.txt)

## Operator command

The package setup uses the configured signed Debian, Ubuntu or Linux Mint repositories and their existing trust keys. It shows the simulated transaction before installing missing runtime tools. Run on a trusted Linux amd64 base OS with Bash, sudo, CA certificates and systemd 249 or newer on the controller. Configure private-network filtering before approving NFS. The controller checks existing exports before installing or starting the NFS server. Worker-runtime mode installs the runtime tools. The worker administrator provisions NFS client support, SSH restrictions and the guest isolation packages during worker commissioning.

Paste the whole block, including the final command. With no arguments, it installs a fresh controller or resumes commissioning on a complete installation. To select a mode explicitly, add `worker-runtime`, `commission` or `activate` to the final command.

```bash
lagrange_nightly() (
set -euo pipefail
umask 077
prefix=/usr/local/lib/lagrange-nightly
conf=/etc/lagrange-nightly
timer=lagrange-nightly-admission.timer
CONTROLLER_SHA=6364358117ca5b9e4577fefbbd781208d0569770
export TZ=Europe/Stockholm
die() { printf 'Stopped: %s\n' "$*" >&2; exit 1; }
ask() { read -r -p "$2: " "$1" </dev/tty || die 'A local operator terminal is required.'; }
confirm() { local answer; ask answer "$1 (type YES)"; [[ "$answer" == YES ]] || die 'Confirmation declined.'; }
(( $# <= 1 )) || die 'Supply at most one operation.'
role=${1-controller}
case "$role" in controller|worker-runtime|commission|activate) ;; *) die 'Unknown operation.' ;; esac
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
  if [[ "$role" == controller ]]; then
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
  local binary_hash=3517c2df0b2f8cd7f422b4b8450ef81c6889f08eb03e281d6de9079b15e6a327
  current=$(type -P node || true)
  if [[ -f "$current" ]] && [[ "$(sha256sum < "$current")" == "$binary_hash  -" ]]; then
    cp -- "$current" "$binary"
  else
    curl -qfsSL --proto '=https' --proto-redir '=https' --retry 2 --max-time 180 \
      -o "$archive" https://nodejs.org/dist/v22.23.2/node-v22.23.2-linux-x64.tar.xz
    printf '%s  %s\n' "$archive_hash" "$archive" | sha256sum --check --status ||
      die 'Node distribution digest mismatch.'
    tar -xJOf "$archive" node-v22.23.2-linux-x64/bin/node > "$binary"
  fi
  printf '%s  %s\n' "$binary_hash" "$binary" | sha256sum --check --status ||
    die 'Node executable digest mismatch.'
  chmod 0500 -- "$binary"
  NODE_BINARY=$binary
}
get_site_inputs() {
  (( EUID != 0 )) || die 'Run the installer as the operator. It uses sudo only for host setup.'
  site=${LAGRANGE_NIGHTLY_SITE:-/etc/lagrange-nightly-provisioning}
  SEALED_TOOLS=${SEALED_TOOLS:-"$site/bundle"}
  COMMISSION=${COMMISSION:-"$site/controller"}
  PROVISIONED_SECRETS=${PROVISIONED_SECRETS:-"$site/credentials"}
  [[ "$site" == /* && "$SEALED_TOOLS" == /* ]] || die 'Supply absolute provisioning paths.'
  if [[ "$role" == controller ]]; then
    local file
    for file in workers.json known_hosts guest-known_hosts gitconfig; do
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
  # The private Git directory starts empty, including configuration and hooks.
  clean_git() {
    env -i PATH=/usr/bin:/bin HOME=/nonexistent GIT_CONFIG_GLOBAL=/dev/null \
      GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 git -c fetch.fsckObjects=true -c http.followRedirects=false -c core.hooksPath=/dev/null "$@"
  }
  clean_git init --template= "$stage/runtime"
  clean_git -C "$stage/runtime" fetch --no-tags --depth=1 https://github.com/psvensson/lagrange.git "$CONTROLLER_SHA"
  test "$(clean_git -C "$stage/runtime" rev-parse 'FETCH_HEAD^{commit}')" = "$CONTROLLER_SHA"
  clean_git -C "$stage/runtime" checkout --detach "$CONTROLLER_SHA"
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
  if [[ "$role" == controller ]]; then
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
import {parseNightlyWorkers} from './scripts/lab/nightly-worker-config.js';
const workers = parseNightlyWorkers(fs.readFileSync(process.argv[2], 'utf8'));
const physical = workers.filter(w => w.roles.includes('physical'));
if (physical.length < 5 || ['corpus','static','models'].some(r => !workers.some(w => w.roles.includes(r)))) {
  throw new Error('Full commissioning requires all roles and five independent physical workers');
}
console.log(workers.map(w => w.address).join(' '));
console.log(physical.map(w => w.guestAddress).join(' '));
NODE
  )
  COMMISSIONED_WORKER_IPS=$(head -1 <<< "$inventory")
  FORMATION_GUEST_IPS=$(tail -1 <<< "$inventory")
  for file in github-status-token github-proof-token github-evidence-token worker-identity formation-identity; do
    sudo test -f "$PROVISIONED_SECRETS/$file" && sudo test ! -L "$PROVISIONED_SECRETS/$file" &&
      [[ "$(sudo stat -c '%u:%a' -- "$PROVISIONED_SECRETS/$file")" =~ ^0:(400|600)$ ]] &&
      sudo test -s "$PROVISIONED_SECRETS/$file" || die "Expected nonempty root-only credential file: $file"
  done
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
systemd-analyze verify /etc/systemd/system/lagrange-nightly-*.{service,timer}
systemd-analyze calendar '*-*-* 00:00:00 Europe/Stockholm'
test "$(systemctl is-enabled lagrange-nightly-admission.timer)" = disabled
sudo install -o root -g lagrange-observer -m 0440 "$PROVISIONED_SECRETS/formation-identity" "$conf/formation-identity"
sudo install -o root -g root -m 0644 "$COMMISSION/guest-known_hosts" "$conf/guest-known_hosts"
{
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
} | sudo install -o root -g root -m 0644 /dev/stdin /etc/ssh/ssh_config.d/01-lagrange-nightly.conf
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
controller_state() {
  local unit query file load dropins installed=0 expected=0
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
        die "Installed unit differs from the runtime: $unit."
    fi
    (( installed += 1 ))
  done
  if (( installed == 0 )); then
    for file in "$prefix" "$conf" "${mirror%/*}" /etc/exports.d/lagrange-nightly.exports \
        /etc/ssh/ssh_config.d/01-lagrange-nightly.conf; do
      [[ ! -e "$file" && ! -L "$file" ]] || die "Inspect the partial installation at $file."
    done
    installation=fresh
    return
  fi
  (( installed == expected )) || die 'Inspect the partial systemd installation.'
  [[ -x "$prefix/node" && -x "$prefix/gh" &&
     "$(env -i PATH=/usr/bin:/bin HOME=/nonexistent GIT_CONFIG_NOSYSTEM=1 \
       git -c safe.directory="$prefix/runtime" -C "$prefix/runtime" rev-parse HEAD)" == "$CONTROLLER_SHA" ]] ||
    die 'Installed runtime does not match the reviewed controller revision.'
  for file in workers.json known_hosts guest-known_hosts gitconfig worker-identity formation-identity \
      github-status-token github-proof-token github-evidence-token; do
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
resume_admission() {
  latest_admission
  [[ -n "$night" ]] || return 1
  if [[ "$role" == commission && "$night" < "$(date +%F)" ]]; then
    return 1
  fi
  printf 'Resuming evidence verification for the frozen admission %s (%s).\n' "$night" "$sha"
}
commission() {
  if resume_admission; then
    return
  fi
  hour=$(date +%H)
  if (( 10#$hour >= 6 )); then
    printf 'Waiting until next Stockholm midnight with the timer disabled. Ctrl-C leaves the controller installed.\n'
    midnight=$(date -d 'tomorrow 00:00' +%s)
    sleep "$((midnight - $(date +%s)))"
  fi
  if resume_admission; then
    return
  fi
  night=$(date +%F)
  closes=$(date -d "$night 06:00" +%s)
  ask REVIEWED_SHA 'Full independently reviewed canonical main SHA for the commissioning run'
  [[ "$REVIEWED_SHA" =~ ^[0-9a-f]{40}$ ]] || die 'A full reviewed commit is required.'
  confirm 'Have all worker and guest boundaries been commissioned, including persistent read-only object mounts, lock identity, thermals, isolation and cleanup, and has Agent A released lab capacity for this window?'
  repo_main=$(cd "$prefix/runtime" && env -i PATH=/usr/bin:/bin HOME=/nonexistent "$prefix/node" --input-type=module -e '
    import {canonicalMainSha} from "./scripts/nightly-lab-admission.js"; console.log(canonicalMainSha());')
  [[ "$repo_main" == "$REVIEWED_SHA" ]] || die 'Approval does not match canonical main.'
  WINDOW_SECONDS=$((closes - $(date +%s)))
  (( WINDOW_SECONDS > 0 )) || die 'The Stockholm admission window has closed.'
  sudo -u lagrange-observer -g lagrange-nightly-readers env -i PATH=/usr/bin:/bin HOME=/nonexistent \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https \
    timeout "$WINDOW_SECONDS" git -C "$mirror" -c core.hooksPath=/dev/null \
    -c http.followRedirects=false -c credential.helper= -c fetch.fsckObjects=true fetch \
    --no-tags --no-auto-maintenance --refmap= -- https://github.com/psvensson/lagrange.git \
    "+$REVIEWED_SHA:refs/lagrange-nightly/frozen"
  (( $(date +%s) < closes )) || die 'Window closed during mirror seed; no work admitted.'
  run_date=$night
  if resume_admission; then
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
  printf 'Commissioning %s for %s. Follow progress with journalctl -fu lagrange-nightly-observe@%s.service\n' "$night" "$REVIEWED_SHA" "$night"
  while ! sudo test -f "/var/lib/lagrange-local-corpus/nightly-evidence/$night.json"; do
    (( $(date +%s) < closes + 600 )) || die 'Evidence delivery incomplete; inspect the dated units before retrying.'
    sleep 30
  done
  printf 'Evidence retained. Review the dated units, delivery and negative controls before approving cutover.\n'
}
activate() {
latest_admission
[[ -n "$night" ]] || die 'Commissioning has not frozen an admission.'
review_date=$night
review_sha=$sha
cd "$prefix/runtime"
custody=$(sudo -u lagrange-evidence -g lagrange-nightly-readers /usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent \
  "$prefix/node" --input-type=module - "$night" "$sha" <<'NODE'
import {NIGHTLY_ADMISSIONS_DIRECTORY, readNightlyAdmission, readNightlyFile}
  from './scripts/nightly-lab-admission.js';
import {NIGHTLY_OBSERVATIONS_DIRECTORY} from './scripts/nightly-lab-observation.js';
import {evidenceUrl, nightlyOwner, NIGHTLY_ACCOUNTS, nightlyPublicEvidence}
  from './scripts/solve/nightly-evidence.js';

const [date, sha] = process.argv.slice(2);
const admission = readNightlyAdmission(
  NIGHTLY_ADMISSIONS_DIRECTORY, date, nightlyOwner(NIGHTLY_ACCOUNTS.admission));
if (admission.sha !== sha) throw new Error('Frozen admission SHA differs from reviewed SHA');
const observed = nightlyPublicEvidence(
  admission, NIGHTLY_OBSERVATIONS_DIRECTORY, nightlyOwner(NIGHTLY_ACCOUNTS.observer));
if (Object.values(observed.phases).some(({outcome}) => outcome !== 'complete') ||
    observed.corpus?.problem || Object.values(observed.phaseDetails).some((detail) => detail?.problem)) {
  throw new Error('Protected observation has incomplete obligations');
}
const dir = '/var/lib/lagrange-local-corpus/nightly-evidence';
const uid = nightlyOwner(NIGHTLY_ACCOUNTS.evidence);
const url = evidenceUrl(observed, uid, dir);
const receipt = JSON.parse(readNightlyFile(dir, date + '.json', uid, 1024));
process.stdout.write(JSON.stringify({url, sha256: receipt.sha256, bytes: receipt.bytes}));
NODE
)
asset=$(jq -er '.url' <<<"$custody")
work=$scratch
curl -q -fsSL --proto '=https' --proto-redir '=https' --max-time 120 \
  "$asset" --output "$work/asset.json"
[[ "$(sha256sum < "$work/asset.json" | cut -d' ' -f1)" == "$(jq -er '.sha256' <<<"$custody")" &&
   "$(wc -c < "$work/asset.json")" == "$(jq -er '.bytes' <<<"$custody")" ]] ||
  die 'Downloaded asset differs from the protected custody record.'
clean_git_env=(/usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https)
"${clean_git_env[@]}" git init --quiet --template= "$work/proof"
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
    failure|error) die "GitHub recorded $state for $sha. Inspect its evidence." ;;
    success)
      jq -e --arg asset "$asset" --arg night "$night" 'any(.statuses[];
        .context == "nightly/lab" and .target_url == $asset and
        .description == ($night + " Verified all lab obligations"))' "$work/status.json" >/dev/null ||
        die 'GitHub success belongs to a different dated observation.'
      if (cd "$work/proof" && "${clean_git_env[@]}" timeout 90 "$prefix/node" \
          "$prefix/runtime/scripts/proof-authority.js" check corpus-full-v1 "$sha" \
          --remote https://github.com/psvensson/lagrange.git); then break; fi
      ;;
    pending|'') ;;
    *) die 'Unexpected GitHub status.' ;;
  esac
  (( $(date +%s) < delivery_deadline )) || die 'Delivery incomplete. Inspect the dated units, then use activate.'
  sleep 30
done
printf 'Verified commissioning evidence for %s on %s.\n' "$sha" "$night"
confirm "Has an independent reviewer accepted the run $night ($sha) and its busy-host, disconnect, newer-main, malformed-report, credential isolation, cleanup and failed-delivery controls, and has Agent A published and approved cutover?"
latest_admission
[[ "$night" == "$review_date" && "$sha" == "$review_sha" ]] || die 'Frozen admission changed during review.'
controller_state
[[ "$installation" == installed ]] || die 'Timer state changed during review.'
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
  controller|commission|activate)
    controller_state
    case "$installation" in
      active)
        printf 'The nightly timer is enabled and active.\n'
        systemctl list-timers "$timer"
        exit 0
        ;;
      fresh)
        [[ "$role" == controller ]] || die 'Install the controller first.'
        fresh_install
        install_controller
        controller_state
        [[ "$installation" == installed ]] || die 'Controller did not reach a complete disabled installation.'
        ;;
    esac
    if [[ "$role" != activate ]]; then
      commission
    fi
    activate
    ;;
esac
)
lagrange_nightly "$@"
```
