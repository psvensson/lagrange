---
audience: development
---

# Install the native nightly controller

Run the Bash block below in the trusted operator's terminal. The native
installation requires independently reviewed, published Lagrange and Harnessd
revisions that include the transport and receiver. Use the existing supervised
Harnessd service on the chosen integration controller. If that service already
runs on the workstation, retain its existing personal authority and isolate
the dedicated Lab v3 accounts and state. Reserve heavy test roles for the
approved physical workers.

| Operation | Where and when |
| --- | --- |
| `controller` | Default on the integration controller. Installs and stages with the timer disabled, coordinates the supervised restart, commissions an authorized night and verifies reviewed evidence before enabling the timer. |
| `stage` | Prepare the integration controller and pause with the nightly timer disabled, for example while workers need the new object export. Run `controller` to continue. |
| `worker-runtime` | On each approved test worker. Installs the same runtime and verified MovieLens fixture. Finish the host-specific isolation steps in the lab guide. |
| `commission` | On the installed controller, after the supervised restart and worker isolation checks. Starts one manual admission within its authorized Stockholm window. |
| `activate` | On the installed controller, after independent review of a completed native run and its controls. Verifies its dated evidence and enables the midnight timer. |

## Prepare the supervised service and management worker

1. On the integration host, use the existing Harnessd supervised operator
   installation. Prepare a clean, detached worktree at the reviewed exact
   Harnessd release `c3be2326f40089c018f5a813ef58a03e72b72906`, then follow
   `controlled-upgrades.md` in the `docs` directory of that Harnessd release
   (not of this repository). Agree on a maintenance window, let active turns
   settle, and run from a local terminal or an independent SSH session.

   ```bash
   bash scripts/upgrade-supervised-operator.sh --check &&
     bash scripts/upgrade-supervised-operator.sh --apply --wait &&
     npm run operator:check
   ```

   Confirm the upgrade journal reports `COMPLETE` or `ALREADY_RUNNING` for
   that exact SHA. A running service and a queued upgrade alone do not establish
   that receipt. The existing upgrade retains the live database, policy and
   credentials. Provision the dedicated nightly identities on this host and
   leave the existing personal authority in place.
2. Commission the isolated Lab v3 controller and its single
   `nightly-management` worker under the Lab owner's procedure. Provision the
   controller service account as `harnessd-nightly`, with its own primary
   group, and the worker's dedicated login as `lagrange-nightly-management`
   with its own primary group. The management worker must deliver on the same
   OS instance as the protected Lagrange admission and dated units. Keep the
   execution account, private state and pinned SSH transport separate from the
   integration operator and the ordinary test-worker accounts.
3. Review the Lab installation and observe its actual `hosts` result as
   `harnessd-nightly`. It must report the sole `nightly-management` worker
   ready. The installer checks this again before adding the Harnessd sockets.
   Worker activation, health and transport reachability precede installation.
   The first real dated dispatch proves the fixed delivery capability.

### Commission the dedicated Lab v3 pair

The Lab owner stages the reviewed release under `/opt/harnessd-nightly/lab`.
Install `manifest.json`, `controller.py`, `lab3.py`, `cluster_contract.py`,
`cluster_resource.py`, `cluster_worker.py` and `physical_fence.py` as root
with mode 0644 inside a root-owned, non-writable runtime tree. The reviewed Lab
manifest identity is
`bb6c1c1f31d74d1c9f765f8059b9feca1826277f7e4bc817aa4d4de3c1390c44`.
Use the same verified runtime for the controller and worker. Their data
directories and SSH identities are separate.

- `/etc/harnessd-nightly/controller.json` is mode 0600, owned by
  `harnessd-nightly`. It uses schema `lab3-controller/v1`, private state at
  `/var/lib/harnessd-nightly/controller`, and exactly one
  `workers.nightly-management` record. Its `ssh` is the uniquely pinned
  `lagrange-nightly-management@127.0.0.1` login on the integration controller,
  `entry` is `/opt/harnessd-nightly/lab/lab3.py` and `config` names the
  reviewed `/etc/harnessd-nightly/worker.json`. Set the controller UID's home to
  `/var/lib/harnessd-nightly` and make it mode 0700.
- The worker config is mode 0600, owned by `lagrange-nightly-management`.
  Set this UID's home to `/var/lib/lagrange-nightly-management`. It uses schema `lab3/v1`, a separate absolute private state path and the
  worker's observed CPU and SSD thermal bindings. Keep the worker away from
  personal configuration, the fleet's test credentials, shared Docker
  authority and the existing Harnessd state directory. Commission its own
  systemd user manager and native sensor bindings. The Lab worker launches
  execution scopes through `systemd-run --user` and needs its manager to
  survive SSH disconnects. The site owner can enable it with
  `sudo loginctl enable-linger lagrange-nightly-management` and verify
  `Linger=yes` with `loginctl show-user -p Linger lagrange-nightly-management`.
- Provision a dedicated Ed25519 SSH key and verify the host key out of band.
  The controller's `/var/lib/harnessd-nightly/.ssh/config` uses that home's
  absolute `.ssh/id_ed25519` and `.ssh/known_hosts` paths, `IdentitiesOnly yes`
  and `GlobalKnownHostsFile /dev/null` for the management host. Use strict
  host-key checking and disable the agent, forwarding, and proxies. For the
  management UID, use the reviewed SSH server Match policy with
  `AuthorizedKeysFile /etc/harnessd-nightly/management_authorized_keys` (root:root, mode 0644, inside a root-controlled directory traversable by the management account),
  `AuthenticationMethods publickey`, `DisableForwarding yes`, `PermitTTY no`
  and `PermitUserRC no`. Keep alternative key sources, CAs, and authentication
  methods disabled. Install only the dedicated public key in the root-owned
  authorized keys file, with the options `restrict,from="127.0.0.1"`. Use the
  management Match policy for this user on every source address. The installer seals the effective client and
  server settings for that loopback connection. A stock SSH `restrict` key can still run
  commands with the worker UID, so verify that UID's isolation and effective
  permissions. The only approved sudo capability is the fixed delivery
  entry and the installer installs that rule after commissioning.

Run these once for the dedicated private state after providing the reviewed
configs. On a retry observe the existing state with `hosts` and `host-status`.

```bash
sudo -u lagrange-nightly-management -H /usr/bin/python3 -E -s -B \
  /opt/harnessd-nightly/lab/lab3.py init --config /etc/harnessd-nightly/worker.json \
  --generation "$(cat /proc/sys/kernel/random/uuid)" &&
sudo -u harnessd-nightly -H /usr/bin/python3 -E -s -B \
  /opt/harnessd-nightly/lab/controller.py init --config /etc/harnessd-nightly/controller.json &&
sudo -u harnessd-nightly -H /usr/bin/python3 -E -s -B \
  /opt/harnessd-nightly/lab/controller.py activate --config /etc/harnessd-nightly/controller.json \
  --host nightly-management &&
sudo -u harnessd-nightly -H /usr/bin/python3 -E -s -B \
  /opt/harnessd-nightly/lab/controller.py hosts --config /etc/harnessd-nightly/controller.json
```

## Prepare the site inputs

- Use separate controller and worker hosts. Commissioning needs at least one worker; no particular count or role is required. Activation also needs at least one commissioned phase that ran and passed on the commissioning night; a corpus phase completed from an existing exact-SHA proof does not count. A fleet with no corpus, static or models worker and fewer than five physical workers can be commissioned but never activated. A static or models phase whose role has no worker is reported as outstanding with its reason (`no-commissioned-workers`) in the published evidence, never as passed; the same holds for a corpus phase without a worker, except when an existing exact-SHA proof completes it, and neither counts as an executed scope for activation. The physical formation scenario needs five independent physical workers with isolated guests, and with fewer it ends outstanding (`insufficient-independent-hosts`). A corpus phase without a worker can end in two ways that activation accepts, each only when another commissioned phase ran and passed that night: outstanding with `no-commissioned-workers`, or complete from an existing exact-SHA proof (`validated-corpus-proof`). Any other ending is refused. The reasons the code can produce are `window-closed`, `source-object-unavailable`, `source-unavailable`, `corpus-proof-unavailable` (proof store unreachable), `invalid-evidence` (proof answer not recognized, source checkout mismatch or malformed phase record), `evidence-unreadable` and `execution-interrupted` (a replay finds a phase record unreadable or missing). A night in which every staffed phase passed and the other phases are outstanding with their reasons is published as `error` `<date> Qualification incomplete`, exactly like a night with a real error, and GitHub cannot tell them apart. Read the phases in the linked evidence asset, or let `activate` decide from the protected observation. Configure SSH, the private NFS service, worker isolation and guest networking with the existing lab owner. Workers mount the public object export after the controller prints its location. Confirm machine-lock ownership and native CPU and SSD sensors before commissioning. [Worker and guest commissioning](home-lab.md#install-and-commission-the-nightly-controller)
- Use a Linux controller with systemd 249 or newer. Supply the reviewed worker tools for Linux amd64 and Node 22.23.2 (ABI 127). The guide includes the exact fetch, build, verification and transfer commands. Keep credentials outside the build VM. [Prepare the offline tools](nightly-offline-tools.md)
- Prepare a reviewed controller directory with `workers.json`, `known_hosts` and `gitconfig`, plus `guest-known_hosts` when any worker has the `physical` role. Use the host and guest public keys whose fingerprints you verified out of band. Each entry under `{"workers":[...]}` needs a unique `name`, private IPv4 `address` and authorized `roles` from `corpus`, `static`, `models` and `physical`. Physical workers also have a unique private `guestAddress`. List at least one worker. Keep the Git config free of credential helpers, hooks, filters, aliases, URL rewrites and wildcard safe directories.
- In the controller's root-only provisioned directory, place the nonempty root-owned credential files with mode 0400 or 0600: four, or five when any worker has the `physical` role. The private SSH keys `worker-identity` and, for physical workers only, `formation-identity` correspond to the restricted public keys installed on the workers and guests. The three GitHub files each contain one dedicated credential for `psvensson/lagrange`. Give `github-status-token` commit-status write. Give `github-evidence-token` access to upload the existing `solve-evidence` release assets and `github-proof-token` access to write the existing proof refs. Apply repository rules restricting branch, tag and proof writes for these identities. The installer reads only the provisioned paths and keeps tokens out of its arguments and output. [GitHub credential provisioning](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
- Approve the exact canonical main SHA for the first admission and coordinate the window with the product publication owner. Before activation, independently review the real interruption and failure controls and retained evidence for this lab configuration. A fresh installation without these site inputs cannot commission or enable recurring workloads. [Commissioning controls and recovery](home-lab.md#install-and-commission-the-nightly-controller)

The default site directory is `/etc/lagrange-nightly-provisioning`. Its `controller/` contains the public configuration files above, `credentials/` holds the restricted files, and `bundle/` holds the independently verified Linux amd64 bundle for Node 22.23.2 (ABI 127). Without a physical worker, neither `controller/guest-known_hosts` nor `credentials/formation-identity` is provided, and neither is installed. An existing provisioner can supply `LAGRANGE_NIGHTLY_SITE` or the individual `COMMISSION`, `PROVISIONED_SECRETS` and `SEALED_TOOLS` paths. Workers consume only the bundle. Keep the staging area under administrator control, readable as needed by the installing operator, and inaccessible for modification by test processes.

For automatic delivery from an approved HTTPS store, supply two files in the site directory instead of staging `bundle/`. Put the archive URL in `bundle.url` and its independently approved 64-character SHA-256 in `bundle.sha256`. Package the verified bundle on the isolated builder with `tar -czf nightly-tools.tar.gz -C "$BUILD/bundle" .` and record `sha256sum nightly-tools.tar.gz` in its existing review. Use an access-controlled store authorized for these assets. The installer verifies the digest before extracting anything as the unprivileged operator. Distribution packages use the OS trust store. The Node archive and executable are pinned to the official Linux amd64 release. [Node 22.23.2 checksums](https://nodejs.org/dist/v22.23.2/SHASUMS256.txt)

## Operator command

The package setup uses the configured signed Debian, Ubuntu or Linux Mint repositories and their existing trust keys. It shows the simulated transaction before installing missing runtime tools. Run on a trusted Linux amd64 base OS with Bash, sudo, CA certificates and systemd 249 or newer on the controller. Configure private-network filtering before approving NFS. The controller checks existing exports before installing or starting the NFS server. Worker-runtime mode installs the runtime tools. The worker administrator provisions NFS client support, SSH restrictions and the guest isolation packages during worker commissioning.

Paste the whole block, including the final command. Enter the reviewed
40-character Lagrange release SHA when prompted. The installer checks the
pinned Harnessd and Lab v3 releases on the controller. To select a mode
explicitly, replace the final command with `lagrange_nightly stage`,
`lagrange_nightly worker-runtime`, `lagrange_nightly commission` or
`lagrange_nightly activate`. Keep the attended terminal open through
commissioning and independent review. Pause at a prompt if the site owner
needs time to commission test workers or review evidence.

```bash
lagrange_nightly() (
  set -euo pipefail
  umask 077
  release=4fbcbc9676dd7ed9e1c76d10db6402dcfaa5b90b
  stage=$(mktemp -d)
  trap 'rm -rf -- "$stage"' EXIT
  clean_git=(/usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent GIT_CONFIG_GLOBAL=/dev/null
    GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https
    /usr/bin/git -c fetch.fsckObjects=true -c http.followRedirects=false -c core.hooksPath=/dev/null)
  "${clean_git[@]}" init --quiet --template= "$stage"
  "${clean_git[@]}" -C "$stage" fetch --no-tags --depth=1 -- https://github.com/psvensson/lagrange.git "$release"
  [[ "$("${clean_git[@]}" -C "$stage" rev-parse 'FETCH_HEAD^{commit}')" == "$release" ]]
  "${clean_git[@]}" -C "$stage" checkout --quiet --detach "$release"
  installer="$stage/scripts/lab/install-nightly-controller.sh"
  [[ -f "$installer" && ! -L "$installer" ]] ||
    { printf 'The reviewed commit lacks the native nightly installer.\n' >&2; exit 1; }
  /bin/bash "$installer" "$@"
)
lagrange_nightly controller
```

The checkout used by the command is temporary. Run the same block for each
operation. The installation command uses Git, Bash, sudo and the configured OS
trust store. The pinned revision supplies the reviewed installer. During
commissioning, enter the canonical main SHA approved for that night.

## Restart and verify the supervised transport

The default `controller` operation asks for approval to use the existing
Harnessd `restart-supervised-operator.sh` owner (in the `scripts` directory of
the approved Harnessd release, not of this repository) when the sockets are
inactive.
Run from a local terminal or an independent SSH session. Coordinate and drain
active turns before approving the restart. If a staged installation needs a
restart outside this command, use the same detached Harnessd release approved
above, run its restart script with `--check` then `--restart`, and verify with
`npm run operator:check`.

The daemon configuration pulls in both sockets. The dispatcher socket is
root-owned mode 0600. The backend socket is mode 0600 and owned by
`harnessd-operator`. Inspect the loaded units, socket ownership, authenticated
running SHA and effective worker permissions before the first admission.
The midnight timer stays disabled through the restart and commissioning.

```bash
sudo systemctl status harnessd-recovery.service harnessd-nightly-dispatch.socket harnessd-nightly-native.socket
sudo stat -c '%U:%G %a %n' /run/harnessd-nightly/{dispatch,native}.sock
sudo -u harnessd-operator env HARNESSD_STATE_DIR=/var/lib/harnessd \
  /opt/harnessd/runtime/bin/node /opt/harnessd/current/src/entry.js service admission status
sudo -l -U lagrange-nightly-management
systemctl is-enabled lagrange-nightly-admission.timer
```

Require the exact reviewed Harnessd revision and open reconciled admission.
The worker's sudo listing must grant only the narrow fixed delivery invocation
with one date and one SHA. Confirm the dedicated Lab state and effective SSH
key and host pin are accessible to the native unit. Lab `READY` is a
commissioning prerequisite. The attended run proves that the sandboxed
controller can reach the worker, its lingering user manager can start and
close the execution scope, and the fixed sudo entry can deliver to PID 1.

## Commission and review

Commission the test workers and formation guests using the
[lab guide](home-lab.md#install-and-commission-the-nightly-controller) before
confirming admission. The default `controller` operation can wait in the
attended terminal until the next midnight with the timer disabled. To
commission separately, run `lagrange_nightly commission` within the authorized
00:00–06:00 Stockholm window. Record the frozen date and SHA, the native request and generation, the
root-owned delivery claim, the original successful result with closed
execution scope, the dated Lagrange services and published evidence. Verify
refusals for unrelated local UIDs, the worker's forbidden sudo commands,
admission mismatch and replay. Retain the permission, interruption and
delivery controls required by the lab guide. The installer stores a root-only
digest of the reviewed revisions, commissioned generations, effective
management SSH settings, dedicated keys, site configuration and credential
files for the frozen date. Activation compares the site against that digest.

After the admission window or a lost acknowledgement, inspect the original
intent and dated journals. The commands below read the durable original
before using Lab `status`. For `QUEUED` or `COOLING` with no cancellation
request, retain the local original record only. On the reviewed Lab release,
asking the worker for status after an affirmative non-start can quarantine
that generation. For an original that may have started, Lab `status` can
reconcile its observed state and cleanup.

```bash
(
  set -euo pipefail
  read -r -p 'Frozen Stockholm date (YYYY-MM-DD): ' night </dev/tty
  [[ "$night" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ && "$(date -d "$night" +%F)" == "$night" ]]
  sudo journalctl -u harnessd-recovery.service -u 'harnessd-nightly-native@*.service' \
    -u lagrange-nightly-admission.service -u lagrange-nightly-dispatch.service \
    -u "lagrange-nightly-observe@$night.service" -u "lagrange-nightly-report@terminal-$night.service"
  intent="/var/lib/harnessd-nightly/$night.intent.json"
  if sudo test -f "$intent"; then
    request=$(sudo jq -er --arg date "$night" 'select(.date == $date) | .intent.requestId |
      select(test("^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$"))' "$intent")
    original="/var/lib/harnessd-nightly/controller/requests/${request//-/}/request.json"
    if ! sudo test -f "$original"; then
      printf 'The intent has no retained native original. Preserve the uncertainty.\n'
      exit 0
    fi
    disposition=$(sudo jq -er --arg request "$request" '
      select(.request.requestId == $request and .host == "nightly-management") |
      if .cancelRequested == true then "CANCELLATION_LATCHED"
      elif (.cancelRequested == null or .cancelRequested == false) then .dispatch
      else error("Invalid cancellation latch") end' "$original")
    case "$disposition" in
      QUEUED|COOLING)
        printf 'Original %s is %s. Retain the local native record.\n' "$request" "$disposition"
        ;;
      PENDING|CANCELLATION_LATCHED|CANCELLED)
        sudo -u harnessd-nightly -H /usr/bin/python3 -E -s -B \
          /opt/harnessd-nightly/lab/controller.py status --config /etc/harnessd-nightly/controller.json --id "$request"
        ;;
      *) printf 'Inspect the unexpected native original state.\n' >&2; exit 1 ;;
    esac
  fi
)
```

Retain uncertainty for the original request. Keep its intent, worker state
and dated custody. Follow the [dated recovery procedure](home-lab.md#commission-inspect-and-recover-a-dated-run)
for evidence delivery retries and closed-window settlement. A failed
commission stays ineligible for activation. Use a later authorized Stockholm
date for a new commissioning run.

The default command waits for independent review and cutover approval.
Use `lagrange_nightly activate` to resume at this step after an interruption.
It requires the native observation and matching receiver claim for the frozen
date, accepted published evidence and, when the corpus phase is complete, the
exact corpus proof. The protected observation must be complete, or
staffed-complete: at least one commissioned phase ran on a commissioned worker
that night and passed all of its obligations, every other phase the commissioned
workers can staff is complete, and every remaining phase is outstanding with
the reason those workers imply (or, for corpus, complete from an existing
exact-SHA proof, which does not count as a phase that ran). A night in which
no phase ran is refused whatever the worker count, and a night that shows a
phase complete which the commissioned workers cannot staff is refused too.
GitHub must show the status delivered for that observation, either `Verified
all lab obligations` or, for a staffed-complete night, `Qualification
incomplete`. Keep recurring admission disabled until that point.

## Recover a partial or retired installation

The installer stops on a partial installation or a mismatched runtime.
Identify the failing step and inspect the current timer, loaded unit
fragments, active jobs, mounts, export and custody before moving files.

```bash
systemctl list-timers --all 'lagrange-nightly*'
systemctl list-units --all 'lagrange-nightly*'
systemctl list-jobs
findmnt --mountpoint /var/lib/lagrange-nightly/source.git/objects
sudo /usr/sbin/exportfs -s
sudo ls -ld /usr/local/lib/lagrange-nightly /etc/lagrange-nightly \
  /var/lib/lagrange-nightly-mirror /var/lib/lagrange-nightly-dispatches
```

If the failed attempt created only the runtime prefix, establish that the
timer, dated units, mount, export, dedicated controller accounts, and dated
custody were never installed. Then, with the site owner's explicit approval,
rename `/usr/local/lib/lagrange-nightly` to an unused sibling on the same
filesystem. One reviewed destination is
`/usr/local/lib/lagrange-nightly.retained-YYYY-MM-DD`. Use `sudo mv -T` after
checking that the destination is absent, then rerun `controller`. Preserve the protected credentials
and evidence in any more advanced partial installation. Review the exact host
state with the responsible owner and have them prepare a clean controller or
approve a coordinated recovery. An active retired installation continues under
its owner until a replacement is commissioned and cutover is approved. The
cutover owner must stop the retired timer before enabling the commissioned one
on any host.
