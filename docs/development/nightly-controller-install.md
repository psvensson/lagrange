---
audience: development
---

# Install and enable the local nightly timer

Run the Bash block below in the trusted operator's terminal. It prompts for its inputs, installs the reviewed runtime at `6364358117ca5b9e4577fefbbd781208d0569770`, and uses the existing Lagrange services to commission the lab. Keep this terminal open for the commissioning run. A daytime installation waits until midnight in Europe/Stockholm. An interruption leaves recurring admission disabled until activation. If installation stops midway, inspect the reported host state before repeating any privileged step.

| Operation | Where and when |
| --- | --- |
| `controller` | Fresh Linux controller. Installs the runtime, dedicated identities, units, read-only object mount and private NFS export. Continues through commissioning, evidence verification and activation in this terminal. |
| `worker-runtime` | Each approved worker. Installs the same runtime and verified MovieLens fixture. Finish the host-specific isolation steps in the lab guide. |
| `commission` | Controller with installation complete. Runs first admission in an authorized window and proceeds to activation. Inspect any admission already frozen for that date. |
| `activate` | Installed controller with an independently reviewed, completed run. Verifies its dated evidence and enables the midnight timer. |

## Prepare the site inputs

- Use separate controller and worker hosts. Reserve five independent physical workers and their isolated guests for formation. Configure SSH, the private NFS service, worker isolation and guest networking with the existing lab owner. Workers mount the public object export after the controller prints its location. Confirm machine-lock ownership and native CPU and SSD sensors before commissioning. [Worker and guest commissioning](home-lab.md#install-and-commission-the-nightly-controller)
- Use a Linux controller with systemd 249 or newer. Supply a read-only offline bundle built for Linux amd64 and the same trusted Node 22.x executable and ABI as the installation. The guide includes the exact fetch, build, verification and transfer commands. Keep credentials outside the build VM. [Prepare the offline tools](nightly-offline-tools.md)
- Prepare a reviewed controller directory with `workers.json`, `known_hosts`, `guest-known_hosts` and `gitconfig`. Use the host and guest public keys whose fingerprints you verified out of band. Each entry under `{"workers":[...]}` needs a unique `name`, private IPv4 `address` and authorized `roles` from `corpus`, `static`, `models` and `physical`. Physical workers also have a unique private `guestAddress`. Keep the Git config free of credential helpers, hooks, filters, aliases, URL rewrites and wildcard safe directories.
- In the controller's root-only provisioned directory, place five nonempty root-owned files with mode 0400 or 0600. The private SSH keys `worker-identity` and `formation-identity` correspond to the restricted public keys installed on the workers and guests. The three GitHub files each contain one dedicated credential for `psvensson/lagrange`. Give `github-status-token` commit-status write. Give `github-evidence-token` access to upload the existing `solve-evidence` release assets and `github-proof-token` access to write the existing proof refs. Apply repository rules restricting branch, tag and proof writes for these identities. The installer asks for a directory path and never for the tokens themselves. [GitHub credential provisioning](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
- Approve the exact canonical main SHA for the first admission and coordinate the window with the product publication owner. Before activation, independently review the real interruption and failure controls and retained evidence for this lab configuration. A fresh installation without these site inputs cannot commission or enable recurring workloads. [Commissioning controls and recovery](home-lab.md#install-and-commission-the-nightly-controller)

## Operator command

Paste the whole block, including its opening and closing parentheses. At the first prompt choose `controller` for a new controller installation.

```bash
(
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
ask role 'Operation (controller, worker-runtime, commission, activate)'
case "$role" in controller|worker-runtime|commission|activate) ;; *) die 'Unknown operation.' ;; esac
scratch=$(mktemp -d)
trap 'find "$scratch" -type d -exec chmod u+rwx -- {} +; rm -rf -- "$scratch"' EXIT
fresh_install() {
  local asset link target
  [[ ! -e "$prefix" && ! -L "$prefix" ]] || die "Inspect existing installation at $prefix before retrying."
  ask SEALED_TOOLS 'Absolute path to the independently verified read-only tool bundle'
  [[ "$SEALED_TOOLS" == /* && -d "$SEALED_TOOLS" ]] || die 'A verified bundle directory is required.'
  [[ -f "$SEALED_TOOLS/package-lock.json" && -r "$SEALED_TOOLS/package-lock.json" &&
     -d "$SEALED_TOOLS/node_modules" && -s "$SEALED_TOOLS/tools/tla2tools.jar" &&
     -f "$SEALED_TOOLS/tools/tla2tools.jar" && -r "$SEALED_TOOLS/tools/tla2tools.jar" &&
     -f "$SEALED_TOOLS/tools/alloy-6.2.0/bin/alloy" && -x "$SEALED_TOOLS/tools/alloy-6.2.0/bin/alloy" ]] ||
    die 'Bundle needs the lockfile, installed dependencies, TLC JAR and Alloy executable.'
  NODE_BINARY=$(realpath -e -- "$(type -P node)") || die 'Install the trusted Node executable first.'
  GH_BINARY=$(realpath -e -- "$(type -P gh)") || die 'Install the trusted GitHub CLI first.'
  "$NODE_BINARY" --input-type=module -e 'import {registerHooks} from "node:module"; registerHooks({})'
  [[ "$(uname -s):$(uname -m)" == Linux:x86_64 ]] || die 'The documented tool bundle requires Linux amd64.'
  [[ "$("$NODE_BINARY" -p 'process.versions.node.split(".")[0]')" == 22 ]] || die 'Use the reviewed Node 22.x toolchain.'
  "$GH_BINARY" --version >/dev/null
  printf 'Node %s (version %s, ABI %s)\nGitHub CLI %s\n' "$NODE_BINARY" \
    "$("$NODE_BINARY" -p 'process.versions.node')" "$("$NODE_BINARY" -p 'process.versions.modules')" "$GH_BINARY"
  confirm 'Did independent review match this Node version and ABI, OS, architecture and verified bundle manifest to these executables?'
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
  ask COMMISSION 'Absolute path to reviewed controller configuration directory'
  ask PROVISIONED_SECRETS 'Absolute path to root-only provisioned credential directory'
  [[ "$COMMISSION" == /* && "$PROVISIONED_SECRETS" == /* ]] || die 'Use absolute paths.'
  for file in workers.json known_hosts guest-known_hosts gitconfig; do
    [[ -f "$COMMISSION/$file" && -r "$COMMISSION/$file" && ! -L "$COMMISSION/$file" ]] ||
      die "Missing reviewed input: $COMMISSION/$file"
  done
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
  for command in exportfs systemctl systemd-escape systemd-analyze jq curl ssh ssh-keygen mountpoint; do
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
  confirm 'Are these scoped credentials, the configured private network, NFS service and independently verified SSH keys approved for this fleet?'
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
{
  printf '%s' "$mirror/objects"
  for ip in $COMMISSIONED_WORKER_IPS; do printf ' %s(%s)' "$ip" "$opts"; done
  printf '\n'
} | sudo install -m 0644 /dev/stdin /etc/exports.d/lagrange-nightly.exports
for ip in $COMMISSIONED_WORKER_IPS; do sudo exportfs -i -o "$opts" "$ip:$mirror/objects"; done
printf 'Controller installed. The object export for the approved workers is %s\n' "$mirror/objects"
}
commission() {
  [[ "$(systemctl show -p LoadState --value "$timer")" == loaded &&
     "$(systemctl is-enabled "$timer" 2>/dev/null || true)" == disabled &&
     "$(systemctl show -p ActiveState --value "$timer")" == inactive ]] ||
    die 'Commissioning needs the installed, disabled timer.'
  mirror=/var/lib/lagrange-nightly-mirror/repo.git
  hour=$(date +%H)
  if (( 10#$hour >= 6 )); then
    printf 'Waiting until next Stockholm midnight with the timer disabled. Ctrl-C leaves the controller installed.\n'
    midnight=$(date -d 'tomorrow 00:00' +%s)
    sleep "$((midnight - $(date +%s)))"
  fi
  night=$(date +%F)
  closes=$(date -d "$night 06:00" +%s)
  ask REVIEWED_SHA 'Full independently reviewed canonical main SHA for the commissioning run'
  [[ "$REVIEWED_SHA" =~ ^[0-9a-f]{40}$ ]] || die 'A full reviewed commit is required.'
  confirm 'Have all workers and guest boundaries been commissioned, including persistent read-only object mounts, lock identity, thermals, isolation and cleanup?'
  confirm 'Has Agent A released lab capacity for this commissioning window?'
  repo_main=$(cd "$prefix/runtime" && env -i PATH=/usr/bin:/bin HOME=/nonexistent "$prefix/node" --input-type=module -e '
    import {canonicalMainSha} from "./scripts/nightly-lab-admission.js"; console.log(canonicalMainSha());')
  [[ "$repo_main" == "$REVIEWED_SHA" ]] || die 'Approval does not match canonical main.'
  if sudo test -e "/var/lib/lagrange-local-corpus/nightly-admissions/$night.json"; then
    die "Admission for $night already exists. Inspect its frozen evidence before resuming."
  fi
  WINDOW_SECONDS=$((closes - $(date +%s)))
  (( WINDOW_SECONDS > 0 )) || die 'The Stockholm admission window has closed.'
  sudo -u lagrange-observer -g lagrange-nightly-readers env -i PATH=/usr/bin:/bin HOME=/nonexistent \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https \
    timeout "$WINDOW_SECONDS" git -C "$mirror" -c core.hooksPath=/dev/null \
    -c http.followRedirects=false -c credential.helper= -c fetch.fsckObjects=true fetch \
    --no-tags --no-auto-maintenance --refmap= -- https://github.com/psvensson/lagrange.git \
    "+$REVIEWED_SHA:refs/lagrange-nightly/frozen"
  (( $(date +%s) < closes )) || die 'Window closed during mirror seed; no work admitted.'
  approval_tmp=$(sudo mktemp "$conf/.reviewed-main-sha.XXXXXXXX")
  printf '%s\n' "$REVIEWED_SHA" | sudo tee "$approval_tmp" >/dev/null
  sudo chmod 0644 "$approval_tmp"
  sudo mv -T "$approval_tmp" "$conf/reviewed-main-sha"
  sudo systemctl start lagrange-nightly-admission.service
  printf 'Commissioning %s for %s. Follow progress with journalctl -fu lagrange-nightly-observe@%s.service\n' "$night" "$REVIEWED_SHA" "$night"
  while ! sudo test -f "/var/lib/lagrange-local-corpus/nightly-evidence/$night.json"; do
    (( $(date +%s) < closes + 600 )) || die 'Evidence delivery incomplete; inspect the dated units before retrying.'
    sleep 30
  done
  printf 'Evidence retained. Review the dated units, delivery and negative controls before approving cutover.\n'
}
activate() {
[[ "$(systemctl show -p LoadState --value "$timer")" == loaded ]] ||
  die 'Install and commission the timer unit first.'
[[ "$(systemctl is-enabled "$timer" 2>/dev/null || true)" == disabled ]] ||
  die 'Expected an installed, disabled timer.'
[[ "$(systemctl show -p ActiveState --value "$timer")" == inactive ]] ||
  die 'Expected an inactive timer.'
if [[ "$role" == activate ]]; then
  ask night 'Reviewed Stockholm commissioning date (YYYY-MM-DD)'
  ask sha 'Full SHA frozen on that date'
else
  sha=$REVIEWED_SHA
fi
confirm "Has an independent reviewer accepted the actual successful run $night, concurrent-host, disconnect, newer-main, credential isolation, cleanup and failed-delivery controls on this configuration?"
[[ "$night" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ && "$sha" =~ ^[0-9a-f]{40}$ ]] ||
  die 'Enter a commissioning date and full SHA.'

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
ask approval 'With Agent A published and cutover approved, type ENABLE to start the timer'
[[ "$approval" == ENABLE ]] || die 'Activation declined.'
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
  controller)
    fresh_install
    install_controller
    commission
    activate
    ;;
  commission) commission; activate ;;
  activate) activate ;;
esac
)
```
