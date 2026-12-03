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

1. Placement - a placed classified run and `lab test` - takes the lock in its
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
2. `lab harness run` holds every node of a formation before any node starts,
   one at a time in name order within one 30-minute budget, with purpose
   `formation:SCENARIO`. A held node refuses the whole formation, releasing
   the nodes already held:
   `harness: node NAME busy, held by AGENT (PROJECT, PURPOSE) since STARTED`.
3. `lab fleet` shows each machine's lock: `busy: held by AGENT (PROJECT,
   PURPOSE) since STARTED, expected N min`, `free`, or `stale record (pid
   dead)`; `lab fleet --json` carries the record as its holder wrote it.
   Placement reads the same facts from discovery and skips a held machine
   before it tries it.

Set `LAGRANGE_LAB_AGENT` to name yourself, for example `claude:SESSION`.

The rule: agents run heavy work on lab hosts only through `lab test`,
placement or `lab harness run` in this repository, or through the recipe above
in another project - never a raw ssh runner invocation such as
`ssh HOST node scripts/run-classified-test-files.js`, which takes no lock and
which no other agent can see. A hardening contract refuses one anywhere in
`scripts/` or `.github/`.

## Local nightly candidate admission

The system timer prepares the nightly candidate at midnight Europe/Stockholm.
The admission service reads a locally approved full SHA, observes the exact
`refs/heads/main` of the canonical repository over anonymous HTTPS, and freezes
their matching identity once per Stockholm date. Install an approval only after
checking independent review of that exact source. A protected local file
supplies this decision even when repository branch protection is unavailable.

The service writes
`/var/lib/lagrange-local-corpus/nightly-admissions/YYYY-MM-DD.json`. Its
`nightly-lab-admission/1` record contains the date, SHA and admission time.
A retry within the window reads the day's frozen SHA, including after main
advances. A late start at or beyond 06:00, unavailable main, or missing or
changed approval refuses a new admission. Systemd records refusals in the
journal. An abrupt shutdown before publication can leave a hidden
`.pending-*` staging file. Only a complete dated record admits a candidate.
The released capacity, deadlines, host accounting and evidence obligations of
a subsequent workload belong to its own execution.

Admission exposes a candidate for the reporting account. Execution and proof
remain outstanding. Keep the timer disabled during commissioning. The home
fleet receives execution authority locally. Keep public GitHub self-hosted
runners off all home machines and run independent integration CI on GitHub
hosted machines.

### Stage the admission unit on a Linux controller

Use systemd 249 or newer. From the independently reviewed controller checkout,
install its exact bytes and a trusted Node executable meeting the repository's
engine floor. Set `CONTROLLER_SHA` to the independently reviewed full commit
containing these files and `NODE_BINARY` to the verified Node executable.
Install the reporting unit from [Quest Artifacts](quest-artifacts.md) before
triggering admission.
These commands stage the service on a new installation.

```bash
set -euo pipefail
test "$(git rev-parse --verify "$CONTROLLER_SHA^{commit}")" = "$CONTROLLER_SHA" || exit 1
sudo groupadd --system lagrange-nightly-readers
sudo useradd --system --no-create-home --home-dir /nonexistent \
  --shell /usr/sbin/nologin --gid lagrange-nightly-readers lagrange-admission
sudo install -d -o root -g root -m 0755 /usr/local/lib/lagrange-nightly /etc/lagrange-nightly
sudo install -o root -g root -m 0755 "$NODE_BINARY" /usr/local/lib/lagrange-nightly/node
git show "$CONTROLLER_SHA:scripts/nightly-lab-admission.js" | \
  sudo install -o root -g root -m 0644 /dev/stdin /usr/local/lib/lagrange-nightly/nightly-lab-admission.js
for unit in lagrange-nightly-admission.service lagrange-nightly-admission.timer; do
  git show "$CONTROLLER_SHA:scripts/lab/systemd/$unit" | \
    sudo install -o root -g root -m 0644 /dev/stdin "/etc/systemd/system/$unit" || exit 1
done
sudo systemctl daemon-reload
systemd-analyze calendar '*-*-* 00:00:00 Europe/Stockholm'
```

For an update, verify the existing account is dedicated to admission, has the
expected group and has no Docker or sudo membership. Preserve the existing
state directory. The system service runs a root-installed program with personal
home directories, the shared project volume and Docker socket hidden. The
readers group grants read access to reviewed admissions. Reserve membership
for the admission service and the credential-isolated reporter. Test workers
must use independent accounts or isolated VMs.

To approve an independently reviewed candidate, set `REVIEWED_SHA` to its
full canonical commit. Publish the approval atomically before midnight.

```sh
approval_tmp=$(sudo mktemp /etc/lagrange-nightly/.reviewed-main-sha.XXXXXXXX) || exit 1
printf '%s\n' "$REVIEWED_SHA" | sudo tee "$approval_tmp" >/dev/null &&
  sudo chmod 0644 "$approval_tmp" &&
  sudo mv -T "$approval_tmp" /etc/lagrange-nightly/reviewed-main-sha
```

Inspect the installed unit and any subsequent invocation with
`systemctl cat lagrange-nightly-admission.service` and
`journalctl -u lagrange-nightly-admission.service`. Enable the timer only
after the independently reviewed deployment and authorized cutover.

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
the ready lab hosts. All five remote hosts are usable - `tv-dator`,
`carinas-windows`, `adam-laptop`, `adams-gamla` and `lenovo-laptop` - and none
is excluded; discovery decides each run which of them are ready. Current
placement in `scripts/lab/probe.js` may reserve or use the controller according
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
  --nodes main-linux,small-linux \
  --dry-run
```

Run it:

```bash
node scripts/lab.js harness run rolling-restart \
  --base test/distributed/config/local.json \
  --nodes main-linux,small-linux
```

Omit the scenario to run the canonical scenario matrix for the selected base
configuration:

```bash
node scripts/lab.js harness run \
  --base test/distributed/config/local-three-node.json \
  --nodes main-linux,small-linux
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
  --nodes tv-dator,carinas-windows,adam-laptop,adams-gamla,lenovo-laptop \
  --certify "$(git rev-parse HEAD)" --dry-run
```

All five remote hosts are usable for it and none is excluded: tv-dator
(192.168.86.32), carinas-windows (192.168.86.26, WSL2 Ubuntu in mirrored
networking), adam-laptop (192.168.86.34), adams-gamla (192.168.86.41) and
lenovo-laptop (192.168.86.27), each its own kernel with its own boot id. In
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

A remote physical harness run needs at least two Linux Docker hosts. A
single-host distributed run should continue to use the existing local Docker
configuration, because the distributed harness only switches to host-network
addressing when more than one Docker provider is present.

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
