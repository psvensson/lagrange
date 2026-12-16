---
audience: development
---

# Home lab development and test runners

## Purpose

The home lab complements, rather than replaces, the existing local-VM and GCP
validation paths.

Use it for two different kinds of evidence:

1. Native OS and hardware diversity through locally initiated execution on
   authorized Linux, macOS and Windows hosts.
2. Real multi-machine distributed-system behavior through Linux Docker hosts and
   an optional K3s cluster.

Do not make macOS or Windows pretend to be native Kubernetes nodes. Keep their
native operating systems useful for portability checks. If their hardware should
also participate in K3s, run a Linux VM on that machine and register the VM as a
separate Linux lab node.

The command-line owner for this lab is:

```bash
node scripts/lab.js help
```

The lab inventory is user-local. It defaults to
`~/.config/lagrange/lab/inventory.json` on Linux/macOS and the corresponding
`%APPDATA%` location on Windows. Override the directory with
`LAGRANGE_LAB_HOME`. No credentials or K3s tokens are stored in the inventory.

## Workload capability and continuation

The test service must be able to execute the workload currently needed to prove
the repair or service milestone. A reachable host or successful smoke run does
not establish capacity for that workload. Check the actual runner, toolchain,
source/dependency identity, storage, memory, topology, lock, and thermal facts.
The representative public WASI service milestone needs its real public entry
path, production owners, and declared distributed failure domains. Use the
repository's existing scenario and proof owners for the claim.

The commands below describe the repository-owned CLI. The private control
workflow example is a deployment recipe, not evidence that a remote dispatcher
or queue is installed or callable from this session. When using an installed
control service, inspect its actual contract and supported operations before
submission. If a required profile or workload is absent, record the capability
gap and its owner; do not substitute smoke, claim a run was queued, or invent a
command. Lab capacity is an engineering dependency to repair through the
existing service.

Existing authorization to use the lab covers routine preparation, execution,
result collection, and continuation within that scope. Do not ask the user to
reapprove each of those steps. Seek a decision only when scope, spending, or
authority actually exceeds what is already authorized. Machine locks, thermal
admission, trusted-runner boundaries, and required proof remain in force.

Use the execution substrate authorized for the current work. The active epic's
current summary records any lab-only decision and its scope, including generators
or static checks where required; the presence of local, hosted or GCP commands
here does not override that decision. Inspect the installed entrypoint before
submission, including where preparation and fallback execution occur. If it
cannot honor the authorized placement, record the missing capability and route
its repair through the existing service.

Record the request-to-result facts in existing Quest evidence and the epic's
current summary, using the stages the runner actually exposes:

| Stage | Evidence to retain |
| --- | --- |
| Requested/submitted | Exact source, workload/profile, configuration, target, invocation, and request identity or returned receipt. |
| Admitted/queued | Actual admission or queue observation and timestamp; do not infer this from a submission attempt. |
| Running | Observed execution identity, hosts, start time, and result/log source. |
| Terminal | Exit/verdict, first failure, complete artifacts, and whether the target path was reached. |
| Collected/cleaned up | Durable artifact reference and confirmed cleanup/lock release, or the owner of remaining cleanup. |

A synchronous command may not expose a queue; record that honestly. A process
that is running remotely does not imply an agent is still watching it. Before
waiting or handing off, name the actual request, result source, next check, and
continuation owner or supported resumption mechanism. If none exists, state
that collection is blocked and who must resume it. Do not promise polling,
callbacks, or automatic follow-up unless they have actually been established.

Use existing timestamps to identify the current cycle bottleneck: submission,
queue, runtime, review, or result collection. Improve one demonstrated delay at
a time without creating another tracking service. A target duration is an
operating expectation; it does not override a correctness, release, or thermal
requirement.

## Proof coordination and custody

One logical coordinator owns the proof of each candidate through the existing
Quest, selector and runner. It may delegate independent invocations across
authorized machines under their locks. Retain the selected plan, exact source
and comparison base, dependency/runtime identity, configuration and required
invocations, including seeds, repetitions and negative controls. Account for
every planned invocation as executed, refused, interrupted or not run; a file
count alone cannot establish completion. A changed selection input requires
reselection or established applicability through the existing proof owner.

Retain every observed result. For an invocation required to succeed, its first
unexpected failure or interruption remains the primary result of that attempt;
a later green execution cannot replace it. A justified later attempt gets its
own identity, reason and evidence. Expected negative controls retain their
separate purpose and observed rejection. A successful result is provisional
until its required execution, artifact collection and custody postconditions
are satisfied.

Distinguish product, fixture/harness, verifier, infrastructure, and evidence or
cleanup outcomes. Passing product assertions followed by an upload failure
remain passing product assertions with incomplete proof delivery, not a new
product failure or completed acceptance. Preserve uncertain evidence custody
and assign its next action before removing a checkout or releasing the only
remaining artifact copy. Release machine locks once execution and physical
resource obligations settle; an upload failure alone does not justify holding
a healthy host. Dispose of temporary workspaces once their evidence custody
also settles; do not retain every checkout indefinitely. These are acceptance
requirements, not a claim that every installed runner already enforces them automatically.

When nightly execution is commissioned, give a new safety or durability
failure highest priority and hold affected integration and release until its
scope is known. Route a product regression to its owner. A fixture repair
keeps a negative witness for the defect it corrects. Link repeated failures
to the existing owner and use the exact-head, bounded attributed-red process
where applicable. Restore capacity for infrastructure failures. Retain the
original results and retry delivery after a reporting outage. Two consecutive
nights without comprehensive verification require an investigation and an
owner for restoring coverage.

## Recommended topology

A useful initial layout is:

| Machine | Native runner | Distributed harness | K3s |
| --- | --- | --- | --- |
| always-on Linux host | yes | yes | server + worker |
| additional Linux host | yes | yes | worker |
| additional Linux host | optional | yes | worker |
| macOS host | yes | no | Linux VM only |
| Windows host | yes | no | Linux VM only |

The distributed harness and K3s are deliberately separate surfaces. The
existing distributed harness already owns scenario behavior and report shape.
The home-lab adapter only supplies real Docker hosts to that harness; it does
not redefine scenarios or pass/fail rules.

## Prerequisites

On the controller machine:

1. Node.js 22 or later.
2. OpenSSH client.
3. Git.
4. `gh` only when configuring GitHub self-hosted runners.

On Linux nodes with the `harness` role:

1. OpenSSH server reachable from the controller by key authentication.
2. Docker Engine.
3. The SSH user can access the Docker socket, normally through the `docker`
   group.
4. The node's LAN address is stable enough to use for the duration of tests.

On Linux nodes with the `k3s` role:

1. OpenSSH server.
2. `curl`.
3. `sudo`.
4. After the first K3s server installation, non-interactive K3s administration
   expects narrowly scoped passwordless sudo for `k3s` and reading the K3s node
   token. If that is not desirable, perform joins and K3s administration
   manually rather than weakening sudo policy globally.

## Initialize the inventory

```bash
node scripts/lab.js init
```

Register machines once. `--os` and `--arch` can be omitted when SSH probing is
available.

```bash
node scripts/lab.js node add main-linux \
  --ssh peter@main-linux \
  --ip 192.168.1.20 \
  --roles runner,harness,k3s \
  --labels storage=nvme,gpu=rtx3080

node scripts/lab.js node add small-linux \
  --ssh peter@small-linux \
  --ip 192.168.1.21 \
  --roles harness,k3s \
  --labels storage=ssd

node scripts/lab.js node add macbook \
  --ssh peter@macbook.local \
  --roles runner \
  --labels class=laptop

node scripts/lab.js node add windows-box \
  --ssh peter@windows-box \
  --os windows \
  --arch x64 \
  --roles runner \
  --labels class=desktop
```

List the resulting inventory:

```bash
node scripts/lab.js list
```

Re-probe a node after an OS or architecture change:

```bash
node scripts/lab.js node probe macbook
```

Run the controller and harness checks:

```bash
node scripts/lab.js doctor
node scripts/lab.js harness doctor
```

## Provision a test worker

A worker that runs test files needs the toolchain the full-corpus canary
installs (helm, wasm-tools, psql, java, ripgrep, jq), node at the engines floor,
a checkout whose dependencies match its lockfile, and the pinned MovieLens
dataset. One generated script installs all of it. It is generated from this
checkout, so its toolchain is the canary workflow's own install step and cannot
drift from CI. Copy it to a registered worker, then run it there yourself; it
asks for sudo once:

```bash
node scripts/lab.js provision --copy small-linux
ssh -t USER@HOST bash lagrange-lab-worker-setup.sh
```

Or write it to a file and copy it yourself:
`node scripts/lab.js provision --output lagrange-lab-worker-setup.sh`. It is
safe to run again: rerun it when `lab fleet` reports that a worker's dependency
graph or installed dependencies differ (`dependency-graph-differs`,
`dependencies-differ-from-lockfile`). The dependency graph is the lockfile less
its two release-version fields, so a version-only release bump never needs a
rerun. `lab fleet` measures against the working tree's lockfile and says so; a
placed run (`lab test`, the change proof) measures against the commit it
places. Then check what every machine can run:

```bash
node scripts/lab.js fleet
```

## Everyday tests and publication

Use `npm run test:file -- test/path/to/file.test.js` for focused feedback.
For a reviewed clean commit with destination authority, run `npm run publish`.
The publisher chooses the proof and enforces the checks. A focused pass
alone cannot authorize publication. Keep the original failed attempt.

Automatic plans estimated at five minutes or more use Harnessd's local
native work client to check ready lab machines. The estimate uses the
controller's actual lane cap. Lagrange checks the commit and prerequisites
and sends up to 48 files per job. Each worker runs the classified runner
locally so it cannot redispatch the same files.
A free host can take compatible queued batches. A busy or overheated host
retires for that run. Timing and namespace controls listed in
`scripts/lab/placement-batches.js` stay on the controller. Small plans stay
local. Changing proof machinery can require the previous runner on the
controller so that a change cannot validate itself. The command reports
the placement decision. Honor any lab-only restriction before starting it.

During the publish gate on a Linux i5-13600KF, the controller verifies the
coretemp package channel and its 100 C critical limit. It uses the hotter
of the verified reading and the normal CPU reading. Hold new work at 86 C,
resume at 82 C and abort at 95 C. These are scheduling margins below
[Intel's junction limit](https://www.intel.com/content/www/us/en/products/sku/230494/intel-core-i513600kf-processor-24m-cache-up-to-5-10-ghz/specifications.html).
Preflight, workers and unrecognized machines keep 75/68/85 C. Storage limits remain
65/57/72 C for NVMe Composite and 76/71/82 C for auxiliary sensors.

An automatic change proof can keep settled first-pass results from a
measured worker abort only if the controller records the interruption and
each missing file passes once later in the same execution. The validator
checks clean checkout, tree, Node version, prepared inputs, installed
dependency records and test settings. Lost custody, conflicting results,
unexplained truncation and final failures block acceptance. Full corpus and
release receipts retain their separate requirements.

### If the lab is unavailable

Use the installed Harnessd client to check the native inventory.

```sh
client="$HOME/.local/share/harnessd/native-work-v1/scripts/native-lab-work.mjs"
echo '{"op":"hosts"}' | node "$client"
```

The client must be installed from a reviewed Harnessd checkout as described
in its shared lab guide. It uses the current user's Lab3 controller.
Both inventories must agree on each endpoint. Check for quarantine and
stale addresses if a machine is absent. Never clear a quarantine by editing
controller state. Until a worker qualifies, the plan stays on the controller
where local execution is allowed.

Each remote check prints a Harnessd host and request UUID. Use that UUID
with the client's status operation. Keep one observer. An unresolved
request blocks credit for its files. Never start another copy by SSH.
The client stores original requests and closed results under
`~/.local/state/harnessd/native-work`. An accepted cancellation alone
does not establish that a machine is free.

Each shard verifies a detached commit from the prepared lab repository
and an incremental Git bundle in a private temporary filesystem. A bundle
over 720 KiB is refused before dispatch. The Lab worker owns the shared
machine lock, physical thermal limits and scope cleanup. The classified
runner retains its own namespace, admission and verdict checks. Manual
`lab test`, formations and commissioned nightly jobs have separate routes.

## Sharing the lab between agents and projects

Several agents, in this repository and in other projects, use the same lab
machines. Every lab host therefore has one machine-wide lock,
`${LAB_LOCK_DIR:-$HOME/.lab}/machine.lock`, and one holder record beside it,
`machine.holder.json`. Whoever runs anything heavy on a lab host - a test
corpus, a formation, a benchmark - first takes the lock with `flock` and a
bounded wait, writes the holder record while holding it, and removes the
record on exit. `flock` is the lock: the kernel releases it when its holder
exits, however it exits. The record is for people and for `lab fleet`; a
record whose lock is free is stale evidence, never a lock. The default lives
in the home directory of the lab user every controller connects as, so every
agent reaching the host as that user shares it; agents that reach it as
different users set `LAB_LOCK_DIR` to one directory all of them can write.

The holder record is one JSON object:

```json
{"project":"lagrange","agent":"claude:SESSION","controller":"workstation","purpose":"test:ordinary","sha":"COMMIT","startedAt":"2026-09-23T10:00:00Z","expectedMinutes":12,"pid":4242}
```

`agent` is free text naming who placed the work (`claude:SESSION`,
`codex:TASK`), `controller` is the machine that placed it, `purpose` says what
runs (`test:LANES`, `formation:SCENARIO`, `bench:NAME`), and `pid` is the
shell that holds the lock.

Another project needs nothing from this repository. On the lab host, start the
heavy work from a POSIX shell with these four lines, giving `flock -w` your
own budget in seconds - never `-n` alone and never an unbounded wait - and
your own values in the record (none may contain a double quote or a
backslash):

```sh
mkdir -p "${LAB_LOCK_DIR:=$HOME/.lab}" && exec 9>"$LAB_LOCK_DIR/machine.lock"
flock -w 600 9 || exit 98
printf '{"project":"%s","agent":"%s","controller":"%s","purpose":"%s","sha":"%s","startedAt":"%s","expectedMinutes":%s,"pid":%s}\n' my-project codex:TASK "$CONTROLLER" test:all "$(git rev-parse HEAD)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" 30 $$ > "$LAB_LOCK_DIR/machine.holder.json"
trap 'rm -f "$LAB_LOCK_DIR/machine.holder.json"' EXIT
```

Exit 98 means another run held the machine for your whole wait: go to another
machine or come back later. Everything the shell starts afterwards inherits
the lock, so a benchmark or corpus started from it is covered. A shell killed
by a signal it does not trap leaves its record behind; that is harmless,
because the lock is released anyway and `lab fleet` shows the record as stale.

In this repository the lab CLI follows the same convention:

1. Manual `lab test` takes the lock in its
   lab-side wrapper, waiting no longer than the shard's own estimate (at most
   30 minutes), and keeps this checkout's own lock inside it. Its record names
   project `lagrange`, the agent from `LAGRANGE_LAB_AGENT` (else
   `lagrange:CONTROLLER:PID`), purpose `test:LANES` and the shard's estimate.
   A host still held after the wait is reported as
   `placement: host-busy NAME held-by AGENT since STARTED`; its shard goes to
   the next ready host, then to the controller, subject to the
   [authorized-substrate policy](#workload-capability-and-continuation). A held
   host is not tried again in the same run. A host too hot to run (`host-thermal-unfit`) is
   re-placed the same way.

   SSH placement requires Linux, readable native sysfs CPU and disk inventory,
   NVMe Composite and exposed auxiliary temperature inputs, and util-linux
   `unshare` with working user and PID namespaces. A machine without NVMe
   needs only CPU temperature readings. An unreadable inventory, missing
   supervisor on the placed commit or unavailable namespace refuses the host.
   Each NVMe block device needs a sensor on its own controller. The
   worker checks before preparing the graph, before every lane, file and
   retry, and every five seconds during work. A hot or missing reading at
   dispatch immediately notifies the supervisor through a private pipe.
   A hold pauses namespace descendants until cool. A critical reading,
   a hold timeout or loss of required sensors stops the supervised worker.
   The wrapper keeps its locks until the namespace exits. A private worker
   treats host controller reservations as read-only. Only a host-side owner
   can establish that a host PID is stale and prune its lease. Reported file
   verdicts keep their ordinary treatment. An interrupted file without a
   verdict remains unproved. Tests require namespace-compatible execution,
   with the caller's mapped user and a private process table. This boundary
   covers descendant processes only. It cannot stop workloads launched
   outside the namespace through an external service. Files declaring a
   Docker prerequisite cannot run on this SSH worker.
2. `lab harness run` holds every node of a formation before any node starts,
   one at a time in name order within one 30-minute budget, with purpose
   `formation:SCENARIO`. A held node refuses the whole formation, releasing
   the nodes already held:
   `harness: node NAME busy, held by AGENT (PROJECT, PURPOSE) since STARTED`.
3. `lab fleet` shows each machine's lock: `busy: held by AGENT (PROJECT,
   PURPOSE) since STARTED, expected N min`, `free`, or `stale record (pid
   dead)`; `lab fleet --json` carries the record as its holder wrote it.
   A Harnessd native command owns the same lock via the Lab keeper.
   The probe runs while that lock is held.

Set `LAGRANGE_LAB_AGENT` to name yourself, for example `claude:SESSION`.

The rule: agents run heavy work on lab hosts only through `lab test`,
placement or `lab harness run` in this repository, or through the recipe above
in another project - never a raw ssh runner invocation such as
`ssh HOST node scripts/run-classified-test-files.js`, which takes no lock and
which no other agent can see. A hardening contract refuses one anywhere in
`scripts/` or `.github/`.

## Local nightly candidate admission

The controller freezes the independently reviewed canonical main SHA at midnight
in Europe/Stockholm. All retries use its dated admission. At 06:00 workers stop
admitting work. A missed timer stays missed. Only the installed controller can
dispatch a run. Main integration, a successful corpus receipt and release
qualification have separate requirements.

### Install and commission the nightly controller

Keep the timer disabled through commissioning. Coordinate machine reservations
with the product publication owner and keep public GitHub runners off the fleet.

1. Prepare and independently verify the [offline tool bundle](nightly-offline-tools.md)
   for each host architecture and the approved controller revision.
2. Follow the [nightly controller installation runbook](nightly-controller-install.md).
   Use `controller` on the controller for the attended installation and
   commissioning, or `stage` to stop after installing the runtime, service
   identities, units, transport configuration and public source-object mirror. Use
   `worker-runtime` on each authorized worker to install the runtime and the pinned corpus fixture.
3. Configure each worker's isolation, SSH, source mount and any physical guest
   below. Coordinate the supervised restart and commission with the timer
   disabled. The runbook's default operation continues through these steps.
   Use `commission` and `activate` to resume separately when needed.

#### Configure worker isolation and SSH

Use an isolated VM or a commissioned Linux lab host with subordinate UID/GID
mappings, util-linux 2.38 or later (its `unshare` maps the subordinate range
with `--map-auto`), Bubblewrap, the `newuidmap` and `newgidmap` helpers,
OpenSSH, `jq`, ACL support with `setfacl`, and the NFS client with `mount.nfs`.
Run each entire Bash block on the worker. Set these variables from its approved
commissioning inputs before running the blocks.

- `COMMISSION` is the absolute directory holding this host's reviewed
  `worker.json`, `gitconfig` and the controller's dedicated worker public key
  in `worker-controller.pub`. Match the worker's name and roles to the
  controller inventory. The Git config may name explicit root-owned safe
  directories. Keep hooks, credential helpers, filters, aliases, URL rewrites
  and wildcard safe directories out of it.
- `SUBUID_RANGE` and `SUBGID_RANGE` are unused inclusive `FIRST-LAST` ranges
  of at least 65536 identities each. Obtain both from the worker administrator,
  who checks the host's subordinate-ID allocations before assigning them. The
  block below refuses a range that overlaps an existing allocation, a
  subordinate-ID name-service source and an existing observer account.
- `SEALED_WORKER_ROOT` is the absolute path to the reviewed minimal worker
  filesystem prepared for this host as a
  [sealed worker root](nightly-offline-tools.md#sealed-worker-root), mounted
  read-only.
- `EXISTING_LAB_LOCK_DIRECTORY` is the absolute path provided by the lab
  reservation owner for this machine's canonical `machine.lock`.
- `LAB_LOCK_VIEW` is a separate root-owned directory, mode 0755, holding only
  an empty root-owned `machine.lock` of mode 0000 as a mount point.
- `SSH_AUTHORIZED_DIRECTORY` is the existing root-owned directory specified
  by sshd's effective `AuthorizedKeysFile` for `lagrange-observer`.
  `CONTROLLER_IP` is the approved controller's private source IPv4 address
  from the lab network inventory.

Create the worker's dedicated observer SSH account. The sealed worker root
needs the system binaries, Node dependency toolchain, Java and the OS
configuration required by Java and its alternatives links.
Keep host SSH keys, tokens, homes, sockets and devices outside the image.
During commissioning, run the installed worker's isolated JVM version check
and a real model before authorizing its model role. Verify that UID 65532 can
read the installed public runtime, dependencies and the two public Git object
stores inside its namespace. Run each worker on a bounded service slice or
dedicated VM. Restrict its network to the
controller, approved lab endpoints and required dependency services. Candidate
processes run in a separate network and PID namespace as UID 65532.

Set `lockDev` and `lockIno` in `worker.json` to the decimal strings returned
by `stat -Lc '%d %i' "$EXISTING_LAB_LOCK_DIRECTORY/machine.lock"`. The worker
reaches that one canonical file through `LAB_LOCK_VIEW`: the block binds the
view directory and then the canonical file onto its mount point, so every
owner locks the same inode and the nightly worker keeps its holder record in
the view directory. The block records the file bind's mount root as `lockRoot`;
the worker refuses the lock once that root changes, which is what a rename or
removal of the canonical file shows. Never grant the observer write access to
the canonical directory or link the lock file: the Lab v3 worker refuses a
lock whose parent is group- or world-writable or whose link count is not one.
Confirm that the ordinary publication and benchmark owners use that same inode.
Keep personal homes and worker credentials outside the bind mounts.

```bash
(
set -euo pipefail
conf=/etc/lagrange-nightly
[[ "${COMMISSION:-}" == /* && -s "$COMMISSION/worker.json" &&
   -r "$COMMISSION/worker.json" && -r "$COMMISSION/gitconfig" && -f "$COMMISSION/gitconfig" ]]
[[ "${SEALED_WORKER_ROOT:-}" == /* && "$SEALED_WORKER_ROOT" != / && -d "$SEALED_WORKER_ROOT" ]]
[[ "${EXISTING_LAB_LOCK_DIRECTORY:-}" == /* && -f "$EXISTING_LAB_LOCK_DIRECTORY/machine.lock" ]]
[[ -d "$conf" ]]
for command in bwrap newuidmap newgidmap setfacl mount.nfs jq; do command -v "$command" >/dev/null; done
[[ "$(/usr/bin/unshare --help)" == *--map-auto* ]]
[[ -z "$(grep -E '^[[:space:]]*subid:' /etc/nsswitch.conf)" && -z "$(getent passwd lagrange-observer)" ]]
[[ "${LAB_LOCK_VIEW:-}" == /* && "$(stat -c '%u %a' "$LAB_LOCK_VIEW")" == "0 755" &&
   "$(stat -c '%u %a %s' "$LAB_LOCK_VIEW/machine.lock")" == "0 0 0" ]]
for range in "${SUBUID_RANGE:-}" "${SUBGID_RANGE:-}"; do
  [[ "$range" =~ ^([1-9][0-9]{0,9})-([1-9][0-9]{0,9})$ ]]
  (( BASH_REMATCH[2] <= 4294967294 && BASH_REMATCH[2] - BASH_REMATCH[1] + 1 >= 65536 ))
  awk -F: -v a="${BASH_REMATCH[1]}" -v b="${BASH_REMATCH[2]}" \
    'NF >= 3 && $2 <= b && $2 + $3 - 1 >= a {exit 1}' /etc/subuid /etc/subgid
done
read -r lock_dev lock_ino < <(stat -Lc '%d %i' "$EXISTING_LAB_LOCK_DIRECTORY/machine.lock")
jq -e --arg dev "$lock_dev" --arg ino "$lock_ino" '
  .lockDev == $dev and .lockIno == $ino and
  (.name | type == "string" and length > 0) and
  (.roles | type == "array" and length > 0 and
    all(.[]; . == "corpus" or . == "static" or . == "models" or . == "physical"))
' "$COMMISSION/worker.json" >/dev/null
sudo useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /bin/sh lagrange-observer
sudo usermod --add-subuids "$SUBUID_RANGE" --add-subgids "$SUBGID_RANGE" lagrange-observer
sudo install -d -o lagrange-observer -g lagrange-observer -m 0700 /var/lib/lagrange-local-corpus/nightly-worker
sudo install -d -m 0755 /var/lib/lagrange-nightly/worker-root /var/lock/lagrange-lab
sudo mount --bind "$SEALED_WORKER_ROOT" /var/lib/lagrange-nightly/worker-root
sudo mount -o remount,bind,ro,nosuid,nodev /var/lib/lagrange-nightly/worker-root
sudo mount --bind "$LAB_LOCK_VIEW" /var/lock/lagrange-lab
sudo mount --bind "$EXISTING_LAB_LOCK_DIRECTORY/machine.lock" /var/lock/lagrange-lab/machine.lock
test "$(stat -Lc '%d:%i' "$EXISTING_LAB_LOCK_DIRECTORY/machine.lock")" = \
  "$(stat -Lc '%d:%i' /var/lock/lagrange-lab/machine.lock)"
lock_root=$(findmnt -n -o FSROOT --mountpoint "$(realpath /var/lock/lagrange-lab/machine.lock)")
[[ "$lock_root" == */machine.lock && "$lock_root" != *$'\n'* ]]
sudo setfacl -m u:lagrange-observer:rwx /var/lock/lagrange-lab
sudo setfacl -m u:lagrange-observer:rw /var/lock/lagrange-lab/machine.lock
jq --arg root "$lock_root" '. + {lockRoot: $root}' "$COMMISSION/worker.json" |
  sudo install -m 0644 /dev/stdin "$conf/worker.json"
sudo install -m 0644 "$COMMISSION/gitconfig" "$conf/gitconfig"
)
```

Persist the sealed root, its read-only bind, the view directory bind and the
lock file bind, in that order, through the host's mount configuration and
verify them after reboot. Confirm native CPU and SSD sensors are visible to
the observer.

Install the controller's dedicated worker **public** key using the host's
root-owned sshd authorized-key directory for `lagrange-observer`. Its complete
entry is constructed below. Use an existing system authorized-key directory
named by the host's effective sshd configuration. Keep a single public key
on one line in `$COMMISSION/worker-controller.pub`.

```bash
(
set -euo pipefail
[[ "${COMMISSION:-}" == /* && -s "$COMMISSION/worker-controller.pub" ]]
[[ "${SSH_AUTHORIZED_DIRECTORY:-}" == /* && -d "$SSH_AUTHORIZED_DIRECTORY" ]]
[[ "$(stat -Lc '%u' "$SSH_AUTHORIZED_DIRECTORY")" == 0 ]]
[[ "${CONTROLLER_IP:-}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]
getent passwd lagrange-observer >/dev/null
test "$(wc -l < "$COMMISSION/worker-controller.pub")" -eq 1
ssh-keygen -l -f "$COMMISSION/worker-controller.pub"
sudo sshd -T -C "user=lagrange-observer,host=localhost,addr=$CONTROLLER_IP"
{ printf '%s ' 'restrict,command="/usr/local/lib/lagrange-nightly/node /usr/local/lib/lagrange-nightly/runtime/scripts/lab/nightly-worker.js"'
  cat "$COMMISSION/worker-controller.pub"
} | sudo install -o root -g root -m 0644 /dev/stdin "$SSH_AUTHORIZED_DIRECTORY/lagrange-observer"
)
```

Restrict sshd authentication for this account to that authorized key, including
SSH certificates, additional authorized-key providers and interactive logins.

#### Configure physical guests

The physical scenario requires five independent machines with dedicated guest
Docker engines. That requirement belongs to the scenario, not to commissioning.
Commissioning needs at least one worker, with no particular count or role.
Activation needs more: at least one commissioned phase that ran on a
commissioned worker that night and passed all of its obligations. A phase
without a worker is reported outstanding with its reason, except the corpus
phase satisfied by an existing exact-SHA proof; neither counts as an executed
scope for activation. A static or models phase without a worker of its role
ends outstanding with `no-commissioned-workers`, and the physical phase with
fewer than five physical workers ends outstanding with
`insufficient-independent-hosts`.

A corpus phase without a corpus worker can end in two ways that activation
accepts, each only when another commissioned phase ran and passed that night:

- outstanding with `no-commissioned-workers`;
- complete from an existing exact-SHA corpus proof
  (`validated-corpus-proof`), which reuses an earlier run and does not count
  as a phase that ran.

Any other ending is refused. The reasons the code can produce are:

- `window-closed`;
- `source-object-unavailable` and `source-unavailable`, when the source cannot
  be fetched or staged;
- `corpus-proof-unavailable`, when the proof store is unreachable;
- `invalid-evidence`, when the proof answer is not recognized, the source
  checkout does not match or a phase record is malformed;
- `evidence-unreadable` and `execution-interrupted`, when a replay finds a
  phase record unreadable or missing.

A fleet with no corpus, static or models worker and fewer than five physical
workers can be commissioned but never activated.

A night in which every staffed phase passed and every other phase is
outstanding with its reason is published as `error`
`<date> Qualification incomplete`, exactly like a night with a real error;
GitHub cannot tell them apart. Read the phases in the linked evidence asset,
or let `activate` decide from the protected observation. The formation
identity and guest host keys are needed only when at least one worker has the
`physical` role. Install the controller-side formation SSH configuration using
the installation runbook. Before commissioning, inspect the controller's
effective SSH configuration for each approved guest with
`sudo -u lagrange-observer ssh -G lagrange-formation@<guest-ip>`. Confirm the
identity, host key checks and forwarding settings. Allow the canonical
harness's local socket forwarding only to its dedicated guest engines.
Guest Docker access grants control of the guest. Keep physical hosts,
personal mounts, management endpoints and credentials outside that boundary.

For each physical worker, obtain these inputs from the network and guest
image owners.

- `NIGHTLY_PRIVATE_BRIDGE` is the existing private bridge interface assigned
  to this worker's dedicated TAP.
- `GUEST_MAC` is the unique MAC assigned to this guest. Use the private
  guest IP mapped to that MAC in the controller's worker inventory.
- Under the same `COMMISSION` directory, `physical-base.qcow2` is the verified
  standalone guest image and `nightly-guest.nft` is the verified firewall
  ruleset for that worker's TAP, bridge and permitted guest addresses.

On each **physical** worker install the fixed, no-argument foreground launcher
below. The host needs KVM, QEMU, a dedicated private bridge, a unique MAC/IP
and a guest image with the commissioned SSH host key, Docker engine and offline
base images. Verify that only the trusted controller's formation public key
authorizes guest access and that Docker will not restore previous workloads on
boot. The lab's other VMs and Docker engines must use different disks, network
identities and credentials. Select the RAM and vCPU limits to fit the machine.

Have the network owner review the packet filter against the assigned interfaces
and addresses. Reference the new TAP by interface name in the rules so the
filter can be checked before the TAP exists. Permit established replies to the
controller and formation traffic among the exact guest addresses. Deny new
connections to other lab systems, host management services, cloud metadata and
the internet. The block creates the TAP, installs the filter, then brings the
TAP up.

```bash
(
set -euo pipefail
conf=/etc/lagrange-nightly
base_disk=/var/lib/lagrange-nightly/physical-base.qcow2
[[ "${COMMISSION:-}" == /* && -r "$COMMISSION/physical-base.qcow2" &&
   -f "$COMMISSION/physical-base.qcow2" && -s "$COMMISSION/nightly-guest.nft" &&
   -r "$COMMISSION/nightly-guest.nft" && -f "$COMMISSION/nightly-guest.nft" ]]
[[ "${GUEST_MAC:-}" =~ ^([[:xdigit:]]{2}:){5}[[:xdigit:]]{2}$ ]]
[[ "${NIGHTLY_PRIVATE_BRIDGE:-}" =~ ^[[:alnum:]_.-]{1,15}$ &&
   -d "/sys/class/net/$NIGHTLY_PRIVATE_BRIDGE/bridge" ]]
[[ -d "$conf" && -c /dev/kvm && -x /usr/bin/qemu-img && -x /usr/bin/qemu-system-x86_64 ]]
[[ ! -e "$base_disk" && ! -L "$base_disk" &&
   ! -e "$conf/physical-guest" && ! -L "$conf/physical-guest" &&
   ! -e /sys/class/net/lagrange-nl0 ]]
getent passwd lagrange-observer >/dev/null
getent group kvm >/dev/null
sudo nft --check --file "$COMMISSION/nightly-guest.nft"
qemu-img info --output=json --backing-chain "$COMMISSION/physical-base.qcow2" |
  jq -e 'length == 1 and .[0].format == "qcow2" and (.[0]["format-specific"].data["data-file"] == null)'
sudo install -o root -g lagrange-observer -m 0440 "$COMMISSION/physical-base.qcow2" "$base_disk"
sudo usermod -aG kvm lagrange-observer
sudo ip tuntap add dev lagrange-nl0 mode tap user lagrange-observer
sudo ip link set dev lagrange-nl0 master "$NIGHTLY_PRIVATE_BRIDGE"
{
  printf '#!/bin/sh\nset -eu\numask 077\n'
  printf '%s\n' 'test "$#" -eq 0 && test ! -e guest.qcow2 || exit 1'
  printf '%s\n' "/usr/bin/qemu-img create -f qcow2 -F qcow2 -b $base_disk guest.qcow2"
  printf '%s\n' "exec /usr/bin/qemu-system-x86_64 -accel kvm -cpu host -smp 2 -m 4096 -display none -monitor none -serial none -drive file=guest.qcow2,if=virtio,format=qcow2,cache=directsync -netdev tap,id=lab,ifname=lagrange-nl0,script=no,downscript=no -device virtio-net-pci,netdev=lab,mac=$GUEST_MAC -add-fd fd=9,set=1,opaque=nightly-machine-lock"
} | sudo install -o root -g root -m 0755 /dev/stdin "$conf/physical-guest"
sudo nft --file "$COMMISSION/nightly-guest.nft"
sudo ip link set dev lagrange-nl0 up
)
```

Persist the TAP and its network restrictions using the host's network owner.
A newly authenticated worker session picks up KVM group membership. The VM
inherits the physical lock. Before the controller receives a lease, the worker
must observe QEMU holding the lock and the new overlay open for writing. Commission abrupt
controller disconnection and guest exit on the actual host, then verify the
lock can be reacquired and the recorded VM process is gone. Each lease starts
the fixed launcher in a new private directory under the worker's state root.
The immutable base supplies the initial guest bytes. Guest writes go to that
lease's `guest.qcow2` with direct synchronous caching. The supervisor removes
the directory after it confirms guest exit. If the supervisor dies first,
the next lease gets a fresh directory. Inspect abandoned `guest-disk-*`
directories under the same machine lock, retain any required diagnostics and
remove only the inspected directory after confirming its guest has exited.
Commission two successive leases by writing a marker in the first guest and
checking its absence in the second. A process rolling restart qualifies only
its observed scenario.

[QEMU invocation and disk cache semantics](https://www.qemu.org/docs/master/system/invocation.html)

#### Mount the public source objects on each worker

Obtain `OBJECT_EXPORT` from the controller or lab network owner after the
controller runbook has provisioned its NFS export. Use the verified private
`server:/exported/object/path` for this worker. The export contains only the
public Git object directory and is read-only and restricted to approved
workers.

```bash
(
set -euo pipefail
target=/var/lib/lagrange-nightly/source.git/objects
[[ "${OBJECT_EXPORT:-}" == ?*:/* && -d "$target" ]]
command -v mount.nfs >/dev/null
if mountpoint -q "$target"; then
  printf 'Inspect the existing object mount before retrying.\n' >&2
  exit 1
fi
sudo mount -t nfs -o ro,nosuid,nodev,noexec "$OBJECT_EXPORT" "$target"
findmnt --target "$target" --output TARGET,SOURCE,OPTIONS
)
```

Persist the mount in the worker's host configuration and verify it after
reboot. Keep the facade directory root-owned and expose only the public
objects to the candidate jail. The observer fetches the exact frozen SHA
anonymously from canonical GitHub into the controller's bare mirror.
Workspace indexes and Git configuration remain private to each checkout.
A missing object or failed fetch leaves the source obligation outstanding.
Candidate dependencies come from the installed worker runtime after the
frozen lockfile check.

#### Approve a later canonical main SHA

Obtain `REVIEWED_SHA` from the independent source review for this controller.
Check that the full reviewed SHA matches canonical main before replacing
the local approval. A later main SHA needs its own review, and a date with
an existing admission retains its frozen SHA.

```bash
(
set -euo pipefail
conf=/etc/lagrange-nightly
[[ "${REVIEWED_SHA:-}" =~ ^[0-9a-f]{40}$ ]] &&
  [[ "$(/usr/local/lib/lagrange-nightly/node --input-type=module -e '
    import {canonicalMainSha} from "file:///usr/local/lib/lagrange-nightly/runtime/scripts/nightly-lab-admission.js";
    console.log(canonicalMainSha());
  ')" == "$REVIEWED_SHA" ]] || { printf 'Reviewed SHA must match canonical main.\n' >&2; exit 1; }
approval_tmp=$(sudo mktemp "$conf/.reviewed-main-sha.XXXXXXXX")
printf '%s\n' "$REVIEWED_SHA" | sudo tee "$approval_tmp" >/dev/null
sudo chmod 0644 "$approval_tmp"
sudo mv -T "$approval_tmp" "$conf/reviewed-main-sha"
)
```

#### Commission, inspect and recover a dated run

With the product owner's lab work complete and the timer disabled, run
`commission` from the [installation runbook](nightly-controller-install.md)
during 00:00–06:00 Stockholm. Use the same mode to observe the current date
after an interrupted terminal. Follow the installation runbook to inspect the
original native request and root delivery claim. Inspect each dated service,
worker locks and holder records, private evidence and guest residual resources. Alongside the successful run, demonstrate a busy host,
an interrupted child, a malformed report, a lost delivery acknowledgement and
advancing main. Retain the first failure and its cause for each control.

On the controller, set `night` to the frozen Stockholm admission date shown in
the admission journal or protected dated record. On restart after a crash,
inspect that date's files under `/var/lib/lagrange-local-corpus/nightly-admissions/`
and `/var/lib/lagrange-local-corpus/nightly-observations/`, including the
raw files in `nightly-observations/runs/<date>/`.

```bash
read -r -p 'Frozen Stockholm admission date (YYYY-MM-DD): ' night
[[ "$night" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || exit 1
journalctl -u lagrange-nightly-admission.service -u lagrange-nightly-dispatch.service \
  -u "lagrange-nightly-observe@$night.service" -u "lagrange-nightly-proof@$night.service" \
  -u "lagrange-nightly-evidence@$night.service" -u "lagrange-nightly-report@terminal-$night.service"
```

Once that date's admission window closes, its dated observer can settle the
interrupted record and trigger delivery without admitting new work. Run this
in the same shell after inspecting the frozen date.

```bash
(
set -euo pipefail
export TZ=Europe/Stockholm LC_ALL=C
[[ "${night:-}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || exit 1
[[ "$(date -d "$night" +%F)" == "$night" && "$(date '+%F %H')" > "$night 05" ]] ||
  { printf 'The frozen date must have a closed admission window.\n' >&2; exit 1; }
sudo systemctl start "lagrange-nightly-observe@$night.service"
)
```

Delivery retries use the frozen date without dispatching more tests. Delivery
services retry after 45 seconds, up to three starts in an hour. After
correcting the recorded delivery error, retry only this date's failed units.

```bash
for unit in "lagrange-nightly-proof@$night.service" "lagrange-nightly-evidence@$night.service" \
  "lagrange-nightly-report@terminal-$night.service"; do
  if systemctl is-failed --quiet "$unit"; then
    sudo systemctl reset-failed "$unit"
    sudo systemctl start "$unit"
  fi
done
```

The linked evidence lists phase durations, static and model obligations, the
twenty slowest observed corpus files, and every observed failed file, including
failed attempts on a retry. The private observer spool retains raw reports and
per-host observations. Public file identifiers are SHA-256 hashes of repository
paths at the frozen SHA. To find the test for an identifier, run this in the
reviewed repository with `REVIEWED_SHA` set to the SHA shown in the status.

```bash
git ls-tree -rz --name-only "$REVIEWED_SHA" -- test | node --input-type=module -e '
  import {createHash} from "node:crypto";
  import {readFileSync} from "node:fs";
  for (const file of readFileSync(0, "utf8").split("\0").filter(Boolean)) {
    console.log(createHash("sha256").update(file).digest("hex"), JSON.stringify(file));
  }'
```

After independent commissioning review, Agent A's publication and operator
cutover approval, use `activate` from the
[installation runbook](nightly-controller-install.md). It verifies custody and
published evidence, and the exact-SHA corpus proof when the corpus phase is
complete, before enabling the timer. It accepts a complete night that the
commissioned workers can staff, or a night whose only open phases are the ones
they cannot staff, provided at least one commissioned phase ran and passed that
night. A night in which nothing ran is refused whatever the worker count.
Coordinate removal of the daytime remainder dispatch and the recurring GCP
schedule at cutover. On-demand cloud qualification retains its explicit
spending authority. Measure the first twenty ordinary publication attempts
after activation, including refusals and retries.

## Existing test entry points

The lab CLI deliberately delegates to the existing test owners:

```bash
node scripts/lab.js test changed
node scripts/lab.js test smoke
node scripts/lab.js test gate
node scripts/lab.js test postpush
node scripts/lab.js test all
```

These map to the existing change selector, smoke manifest, project-hardening
acceptance gate, post-push gate, and classified full test suite. The lab does
not maintain a second test list.

### Measure the change cone from a named commit

`lab test changed --lane LANE` runs the change selector's plan of the commit
(`--sha`, default this checkout's clean `HEAD`). By default the selector
measures the change from the merge base with `origin/main`, which is what a
push would carry. A long unpublished branch - several merged quests waiting for one
publish - then looks like the whole branch changed, and a release-surface file
such as `Dockerfile` changed anywhere on it refuses the run with
`RELEASE_PROOF_REQUIRED`.

Name the comparison commit with `--base-sha` to verify only what changed since
it:

```bash
node scripts/lab.js test changed --lane all --sha HEAD --base-sha <commit>
```

The lab passes the commit to the selector's own `--base`, so the one owner of
the changed set decides it: the cone, and the release-surface check, cover
`<commit>..<sha>` only, and a release-surface file changed before
`<commit>` does not refuse. The flag is `--base-sha` rather than `--base`
because `lab harness run --base CONFIG` already names a harness base
configuration; `--base-sha` pairs with `--sha` as the other end of the range.
It applies only to the `changed` profile. It narrows what the lab runs; the
push gate still proves the full range against `origin/main`.

The same base, resolved on the controller to a commit, reaches every share of
the run as `LAGRANGE_CHECK_BASE` - the range owner's one declaration
(`repositoryCheckBase` in `scripts/checks/changed-paths.js`) - and so does the
controller's own base for a placed `npm test` run. A lab checkout's
`origin/main` is whatever it last fetched, often weeks behind, so a history
walk measured from it (closed-quest shape, quest-log append-only) would cover
a range nobody named; with no base on the controller the lab exports none.
The `placement-env=` line shows the base each host was handed.

### Split a run over authorized lab hosts

Test work is parallelized on the lab machines as much as possible (owner,
2026-10-05). `lab test PROFILE --split` spreads the files by measured cost over
the ready lab hosts. Use current discovery and the authorized host list.
The 2026-12-05 observation that `lenovo-laptop` was unreachable became
stale when it returned test results on 2026-12-16. Reachability alone
does not qualify a host for a manual profile. Automatic placement in `scripts/lab/probe.js` may reserve or use the controller according
to host readiness, expected lock waits, per-file bounds and thermal headroom.
That capability is not authority to execute locally when the current work is
lab-only. Inspect placement before submission and use a supported route that
honors the active restriction; absent that route, record the capability gap.
Do not let a busy or hot host silently change the authorized substrate.

The plan states its placement rule and what the controller kept, for example
`lab test: controller: reserve - 5 free lab hosts; takes 0 file(s), only what
no lab host fits`, before any share starts.

A placement checkout on a lab host links this checkout's ignored workspace
(`node_modules`, `data/` and the model checkers under `tools/`) and declares
every link it makes in `LAGRANGE_WORKSPACE_INJECTIONS`, as the publisher's
gate checkout does, so no link is ever repository content to the change
taxonomy (an ignore rule written for a directory, such as `tools/alloy-*/`,
does not match a link to one).

Harness nodes that share one host's network take ports in blocks of ten:
node `n` serves REST on `8080 + 10n`, with its admin and transport ports
directly above it.

## Run the distributed matrix on local, lab, or GCP targets

The canonical scenario matrix has one owner:
`test/distributed/harness/scenario-registry.js`. Execution targets do not
maintain their own scenario lists. The matrix runner changes only where each
canonical config/scenario pair executes:

```bash
# Existing single-machine Docker path.
node scripts/run-distributed-matrix.js --target local --profile canonical

# Real Docker daemons on registered lab machines.
node scripts/run-distributed-matrix.js --target lab --profile canonical \\
  --nodes main-linux,small-linux,third-linux

# GCP hosts. Scenario semantics still come from the canonical local config;
# the GCP template supplies only the provisioning substrate.
node scripts/run-distributed-matrix.js --target gcp --profile canonical
```

The smaller physical-system certification profile is derived from the unique
real distributed scenarios referenced by `TOPOLOGY_FAILURE_GATE_MATRIX`. It is
not the deterministic `test:topology-failure-gates` command, which remains a
separate invariant-simulation proof:

```bash
node scripts/run-distributed-matrix.js --target lab --profile topology \\
  --nodes main-linux,small-linux,third-linux
```

Convenience npm commands are `distributed:all`, `distributed:lab`,
`distributed:lab:topology`, `distributed:gcp`, and
`distributed:gcp:topology`.

Every matrix report records the execution target and profile. Lab reports also
record the selected physical host names. The matrix runner deliberately has no consensus-backend selector: consensus
implementation choice is not an execution substrate dimension.

Report safety, recovery progress under the scenario's finite-failure assumptions,
and resource behavior separately. Name the actual independent hosts, network
paths, and storage paths used; several Lagrange processes on one machine do not
prove host-failure isolation. Deterministic topology witnesses remain valuable
regressions with a different ceiling from physical certification. A passing
representative scenario is a milestone, not full stable-core or release proof;
see [`release-gate.md`](../../test/guidelines/release-gate.md).

For GCP, the default provisioning template is
`test/distributed/config/gcp-default.json`. The runner overlays its `gcp`
settings onto each canonical scenario config and defaults to one Lagrange node
per VM, preserving the scenario's cluster size and behavioral settings. Use
`--gcp-template` to select another provisioning template.

## Run existing distributed scenarios on physical machines

The existing distributed harness already supports multiple Docker providers.
For the home lab, the adapter opens a temporary SSH forward from a loopback TCP
port on the controller to each remote Linux Docker Unix socket. Nothing listens
on a LAN-facing Docker TCP port.

The generated harness config contains ordinary `docker.hosts` plus aligned
`docker.hostInfo`. It also asks the existing image-build owner to ensure the
current source image exists on every selected Docker host. Because there is
more than one Docker provider, the existing harness automatically uses
host-network mode and advertises each machine's LAN address to its peers.

Preview the generated configuration and tunnel commands:

```bash
node scripts/lab.js harness run rolling-restart \
  --base test/distributed/config/local.json \
  --nodes main-linux,small-linux,third-linux \
  --dry-run
```

Run it:

```bash
node scripts/lab.js harness run rolling-restart \
  --base test/distributed/config/local.json \
  --nodes main-linux,small-linux,third-linux
```

Omit the scenario to run the canonical scenario matrix for the selected base
configuration:

```bash
node scripts/lab.js harness run \
  --base test/distributed/config/local-three-node.json \
  --nodes main-linux,small-linux,third-linux
```

Pass unchanged distributed-runner arguments after `--`:

```bash
node scripts/lab.js harness run node-join-under-load \
  --base test/distributed/config/local.json \
  --nodes main-linux,small-linux,third-linux \
  -- --deterministic-debug
```

Before any node starts, the adapter holds every selected node's machine-wide
lock (see "Sharing the lab between agents and projects"); a node another run
holds refuses the formation, naming the holder.

The adapter always disables fast-local mode for a physical-host run. The source
image is therefore the normal built harness image, rather than a bind mount from
the controller's local source tree.

### Research runs: three nodes on one lab host (a first look)

A benchmark research run (`run-comparative-benchmarks.mjs --profile research --substrate
lab-single-host --single-host <registered host>`) is the one case that puts three Lagrange nodes
and the load generator on a single lab host. The nodes run on a Docker bridge network named for
the campaign, each at its own bridge address on the standard ports. Each node declares its own
synthetic host identity (`<campaign-id>-synthetic-host-<n>`, declared host count 3): a one-host
cluster declared truthfully never becomes ready, and a one-host cluster is only ever a research
artifact. The synthetic identities are for the research class and the first look only, and are
recorded as synthetic, beside the machine's real host name, in the run's header and record.
This is a first look: there is no network between the nodes, so it is never speed or
efficiency evidence. Speed and efficiency work runs on three separate lab hosts
(`--substrate lab-multi-host`) and is verified on same-zone cloud VMs; see
`docs/benchmarks/cloud-reproduction-guide.md`.

### Certification formations: one node per distinct machine

A run is certification evidence only when it asks for it and every
condition is observed in that run (owner rulings 5 and 6, 2026-10-05; owner:
`test/distributed/harness/scenario-certification.js`). The five-node formation
acceptance is `public-path-multinode-baseline` on the five-node base config,
one node on each of the five remote lab machines:

```bash
node scripts/lab.js harness run public-path-multinode-baseline \
  --base test/distributed/config/local.json \
  --nodes tv-dator,carinas-windows,adam-laptop,adams-gamla,FIFTH_MACHINE \
  --certify "$(git rev-parse HEAD)" --dry-run
```

It needs five distinct machines, and four remote hosts are eligible now, so
until `lenovo-laptop` (unreachable, owner ruling 2026-12-05; inventory entry
retained for rediscovery and qualification) or another machine is qualified
as the fifth, no certification run can start. The four: tv-dator
(192.168.86.32), carinas-windows (192.168.86.26, WSL2 Ubuntu in mirrored
networking), adam-laptop (192.168.86.34) and adams-gamla (192.168.86.41), each its own
kernel with its own boot id. In
host-network mode node `i` of the formation listens on REST `8080 + 10*i`,
admin `8081 + 10*i` and transport `8082 + 10*i` (the harness's per-node port
block of 10), so a five-node formation uses 8080-8122 on its machines;
carinas-windows has 8080-8179 open, verified from the controller and from
tv-dator on 2026-10-05. main-linux is the controller's own machine (the same
boot id as the controller's Docker), so it is never a separate machine from
the controller.

`--certify SHA` (a full 40-hex commit) makes the run a certification run.
Before any node is held it refuses, naming the reason, when: the checkout is
dirty or its `HEAD` is not `SHA`; `--nodes-per-host` is anything but 1; the
scenario declares no `SCENARIO_CERTIFICATION_REQUIREMENT`; a selected node's
boot id cannot be read over ssh; two selected nodes share one boot id; or the
generated config cannot place the scenario's nodes one per machine (four
machines for five nodes). Only the first `size` machines of `--nodes` (the
base config's size, one node each) take part: a listed machine beyond them
gets no node and is neither observed, held nor tunneled.

`--dry-run --certify SHA` is the certification PRE-FLIGHT
(`scripts/lab/certification-preflight.js`): it builds nothing, holds nothing
and starts nothing, writes only the generated config under `.tmp/home-lab`,
and runs one read-only ssh command per placed machine. It prints one
`PASS`/`FAIL` line per item and fails on any `FAIL`: a clean checkout at
`SHA` (context roots included); the bounded-wait census present;
`LAGRANGE_LOG_FILE` unset and pretty printing off (environment and base
config); per machine, docker reachable, at least 10 GiB free under the docker
root, its clock within 2 s of the controller's over the ssh round trip, and
every base image of the Dockerfile (`FROM`) present with a registry digest
(`RepoDigests`); the base images' registry digests equal on every machine
(never the image Id: the classic `overlay2` store reports the config digest
and the containerd store the manifest digest for the same pulled content; the
Id and the storage driver are printed as evidence); and as many distinct boot
ids as placed machines. It then
performs the checks above and prints the node-to-machine table, the
certification topology, the runner command and any unplaced machine.

Operating procedure for one certification run:

1. `--dry-run --certify SHA` from a clean checkout at `SHA`: every pre-flight
   line `PASS` (pre-pull identical base images and prune images first if not).
2. Run without `--dry-run`, adding `--quest <id>`. The harness creates
   `test-output/certification/<sha>/<run start>/started.json` BEFORE it holds
   any machine, then holds all five (nothing else may run on them), builds,
   runs, and tears down. A run interrupted anywhere after that (a lost hold, a
   crash, Ctrl-C, a kill) leaves the directory without a manifest, which the
   streak counts as a FAILED run.
3. Whatever the outcome (Ctrl-C and SIGTERM included), the harness prints the
   run's record line (`node scripts/solve.js note --id <quest> --kind evidence
   --finding "certification-run ... manifest=<digest|none (...)>"`); after a
   SIGKILL, `keep-evidence` (step 4) prints it for the directory. Record it after
   EVERY run, certified or not, before anything else: the streak is claimed
   only over recorded runs, and a recorded run whose directory later vanishes
   or changes resets it. A run directory deleted BEFORE its line was recorded
   is the one case nothing can detect.
4. Keep the evidence (owner decision 2026-10-05, option 1):
   `node scripts/lab.js harness keep-evidence test-output/certification/<sha>/<run start> --quest <id>`
   prints the run's record line, then copies the verdict files to
   `solve/epics/raft-rs-full-cutover/evidence/certification/<sha>/<run start>/`
   (commit them) and prints where the node logs are and their digests; copy the
   logs to the retained log store before any checkout cleanup.

What resets a streak: an uncertified or failed certification run, a run
directory that does not verify (interrupted, partial, edited), a recorded run
whose directory is missing or whose digest differs, and a certified run at
another sha (ends it). A refused run is not a sample; an unrecorded certified
run is not counted. See `test/distributed/README.local.md` for the conditions.
A `--certify` passed after `--` is refused: certification is never a
passthrough.

The run passes `--certify SHA` to the distributed runner, which builds the
image fresh on every machine (no label reuse; the shared `distributed-db:test`
tag is relabelled with this run's build id), reads its labels back, and
archives the run's evidence under `test-output/certification/` on the
controller. Each scenario's
report entry then carries a `certification` block: `certified: true|false`,
one record per condition with the evidence observed, the named failures, the
certified `sha` and what is still not certified (see
`test/distributed/README.local.md`). The scenario outcome is unchanged; a run
that requested certification and is not certified exits `4` (`NOT_CERTIFIED`),
never `0`. The same placement without `--certify` is an ordinary run: it may
run five nodes on four machines, and two child leaders on the shared machine
remain a real failure of the host gate, never classified away.

The founding seed declares the number of machines assigned nodes. A
multi-host formation needs at least three distinct Linux Docker machines.
The product rejects a declaration of two hosts. Use the existing local Docker
configuration for a single-host run.

For a diagnostic with seven nodes on three machines, the round-robin
assignment is 3+2+2. Preview it with the following command.

```bash
node scripts/lab.js harness run seven-node-table-partition-distribution \
  --base test/distributed/config/local-benchmark-7node.json \
  --nodes main-linux,small-linux,third-linux --nodes-per-host 3 --dry-run
```

The preview writes addresses without observing live boot IDs. A physical
run requires available capacity, machine locks, distinct observed boot IDs,
and reachable REST, Admin and transport ports. Each node uses its own port
block. This scenario uses Admin queries and leaves PostgreSQL wire disabled.
Scaling a listener on the same address and port twice on one machine would
conflict. A packed diagnostic does not establish certification.

Use `--base` to choose a template. The harness owns the runner's `--config`
so the nodes it locks and observes are the nodes it starts. Passthrough
options such as `--scenario` must include their values.

All selected Linux machines must be able to reach each other's advertised LAN
addresses and the harness port range. Keep this traffic on the trusted home LAN;
do not expose these ports to the Internet.

## K3s setup and administration

K3s is useful for deployment-style tests and experiments that should look like
a Kubernetes installation. It is not inserted underneath the existing
distributed scenario harness.

Initialize the first server:

```bash
node scripts/lab.js k3s init-server main-linux
```

Pin a specific K3s release when desired:

```bash
node scripts/lab.js k3s init-server main-linux --version vX.Y.Z+k3sN
```

Join another registered Linux node. The join uses the server's installed K3s
version so the cluster does not accidentally mix versions:

```bash
node scripts/lab.js k3s join small-linux --server main-linux
```

Inspect the cluster without copying a root kubeconfig onto the controller:

```bash
node scripts/lab.js k3s status --server main-linux
```

Synchronize inventory metadata to Kubernetes node labels:

```bash
node scripts/lab.js k3s labels --server main-linux
```

Operational helpers:

```bash
node scripts/lab.js k3s cordon small-linux --server main-linux
node scripts/lab.js k3s drain small-linux --server main-linux
node scripts/lab.js k3s uncordon small-linux --server main-linux
```

The label namespace is `lagrange.dev/`. Inventory roles become labels such as
`lagrange.dev/role-harness=true`, and custom inventory labels are copied under
the same namespace.

## Storage rule for Lagrange tests

Do not add Ceph, Longhorn, GlusterFS, or another replicated storage layer below
Lagrange merely to make Kubernetes storage convenient. Lagrange's own
replication and failure behavior are the thing being tested. Prefer local disks
or explicitly provisioned local persistent volumes so that a Lagrange replica
still maps to one physical machine and one physical storage path.

Heterogeneous disks are useful test input. Label them in inventory and use
placement rules when a scenario needs a controlled fast/slow storage mix.

## Failure ownership

Keep the boundaries explicit:

1. Inventory and SSH connectivity are owned by the home-lab adapter.
2. Native OS execution is owned by the admitted local runner on that machine.
3. Distributed scenario and matrix semantics remain owned by
   `test/distributed/run.js` and the canonical scenario registry.
4. Local Docker, lab Docker, and GCP are execution substrates for that same
   matrix; none owns a separate scenario list or pass/fail rule.
5. K3s owns only deployment-style Kubernetes scheduling and lifecycle.
6. GCP remains the controlled scale and repeatability surface.

A failure should be repaired at the owner that produced it rather than by
teaching a neighboring layer to compensate for it.

Apply [proof coordination and custody](#proof-coordination-and-custody) before
retrying. A correctly measured product failure remains a failure. Execution
unavailable because of capacity, connectivity, locks or thermal admission is
inconclusive about product behavior and does not satisfy the requested proof.
Route a different causal blocker to the integration owner while retaining any
independently complete repair evidence.
