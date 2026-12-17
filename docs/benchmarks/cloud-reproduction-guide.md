# Reproducing the Comparative Benchmarks

Back to [Comparative Benchmark Landing Page](README.md) ([HTML Dashboard](index.html)) | [Scenario Specifications](tidb-reference-scenarios.md)

This guide explains how a comparative-benchmark campaign is run: Lagrange, TiDB + TiKV and
PostgreSQL deployed as real product containers on real hosts and driven by the canonical
workload from a separate load-generator host. The runner is
[`cloud/run-comparative-benchmarks.mjs`](cloud/run-comparative-benchmarks.mjs).

**Measuring Lagrange on GCP?** Start with [Repeat the Lagrange A and B runs](gcp-lagrange-ab.md).
It fixes the workloads, host counts and disk sizes and shows the offline preview and spend plan.

The default smoke profile checks the deployment and measurement path. Research profiles
measure a single system. Use a paired capacity profile for comparative claims.

---

## 1. What a campaign does

1. Builds a **frozen manifest** (targets x scenario x subkind x offered rate x repetition, in the
   counter-balanced order of the paired sweep owner, with the dataset, workload, measurement,
   semantic-profile and sweep digests from their canonical owners) and digests it before any run.
2. Selects the data hosts for the target topology and one dedicated load-generator host
   that is never a product host.
3. Starts the product for each fresh deployment. Research trials can share a deployment.
   Waits for readiness by the product's own contract
   (Lagrange `/readyz`, membership facts, partition leaders and a healthy public PostgreSQL wire
   listener; TiDB 3 Up stores and table placement; PostgreSQL `pg_isready`, streaming standbys
   and `synchronous_standby_names` read back) and fails closed when readiness is exhausted;
   reads product identity from the running containers (`docker inspect` of each container, image
   id, repo digest, entrypoint, mounts) and the product's version report; binds the client
   endpoint to the container that owns its listening socket.
   Scenario A on Lagrange resets the dataset between semantic cases and checks durability
   across a node restart. Keep its evidence under `test-output/bench/<campaignId>/<runId>/`.
   Scenario B uses its own dataset, service and decision checks. The load generator
   runs the canonical workload from the campaign's commit. The runner re-inspects the
   containers after the measured window and tears down only the
   containers labelled `lagrange.bench.campaign=<campaignId>`, recording what it could not close.
4. Appends a campaign header and one v2 record per attempted run (failed runs included) to
   the selected store. Research runs use a separate directory under
   `test-output/research-sessions/`. The runner preserves earlier attempts and writes a
   campaign summary JSON. A campaign watchdog stops issuing at the profile's budget and records
   the remaining runs as `interrupted`.

Without `--storage-root`, product data lives in the containers' writable layer and every run is
recorded as `smoke`. With `--storage-root <dir>`, each data directory is an explicit host volume
under `<dir>/<campaignId>/` and the deployment records it as `host-volume`. Before a Lagrange
node starts, its directory is created owned by the image's runtime user (10001:10001) through a
throwaway `postgres:17-alpine` container; a directory that already holds data of another owner
is refused (`deployment_command_failed`, reason `storage_foreign_owner`) and never re-owned.

Publishing is not part of the runner: published pages are regenerated from admitted cells only.

---

## 2. Default: the home lab

The lab is the default execution target. Hosts come from the registered lab inventory, never
from the command line. The repository's home-lab guide (`docs/development/home-lab.md`) owns the
inventory, the machine-wide lock and the thermal gate.

### Prerequisites
- Four or more Linux inventory nodes with the `harness` role, Docker reachable by the SSH user,
  and a checkout of this repository (`node scripts/lab.js node add ...`).
- Fresh facts: `node scripts/lab.js fleet` (the live run re-discovers the fleet itself).

### Preview
```sh
node docs/benchmarks/cloud/run-comparative-benchmarks.mjs --dry-run
```
The plan names the lab hosts it would use (3 `data`, 1 `client`), the lock each one would be
held with (purpose `bench:<campaignId>`), the thermal gate and the full frozen manifest.

### Run
```sh
node docs/benchmarks/cloud/run-comparative-benchmarks.mjs
```
A smoke campaign (the default profile) is one run per arm at one offered rate, executed in the
recorded order of its targets and marked `comparable: false`: it shows the chain runs end to end,
not how the products compare. `--profile capacity` runs the counter-balanced paired sweep.

For a publishable run, pin the Lagrange image by content and name its registry provenance:
`--lagrange-image psvensson/lagrange@sha256:<registry digest> --lagrange-image-content
sha256:<content identity> --lagrange-version <version> --storage-root <dir>`. The content
identity is the sha256 of the image's ordered layer diff_ids, which is the same on Docker's
containerd and overlay2 image stores (the image's `.Id` is not: it is the manifest digest on one
and the config digest on the other). Derive it on any host that holds the image:

```sh
printf %s "$(docker image inspect --format '{{json .RootFS.Layers}}' psvensson/lagrange@sha256:c0fcc0d3df37e3b1c4760edea289ac5fb9ad9fd745e489b0f1b44b4e31da46fb)" | sha256sum
```

For the Docker Hub `psvensson/lagrange` 0.4.0 image
(`psvensson/lagrange@sha256:c0fcc0d3df37e3b1c4760edea289ac5fb9ad9fd745e489b0f1b44b4e31da46fb`)
it is `sha256:3c263af6030eea3c663dcd863813bcbcb03acdeb3c7ded8870199f4c251e2270` (26 layers,
read on a containerd-store host on 2026-11-01). Every data host must already hold that content;
the runner never pulls it and never deletes or prunes images. On a host whose daemon cannot pull
from the registry, place the image yourself (`docker save` on a host that has it, `docker load`
on that host); the run then records its provenance as `loaded:<image id>`.
The runner never places any image: every image a host role runs must be on that host before the
campaign (data hosts: the product images, `postgres:17-alpine` and, for TiDB, `mysql:8.4.11`; the
load generator: `postgres:17-alpine`, the psql client the Lagrange arm reads through). An absent
image refuses the campaign with `image_unavailable` naming host, role and image, and every
campaign container runs with `--pull=never`. The load generator installs the reference client
(`test/distributed/reference-client`, mysql2) with `npm ci --offline` from its npm cache; a tarball
the cache lacks refuses the TiDB arm and is named. The load generator's checkout must already hold
the harness commit (`load_generator_commit_absent` otherwise; it is never fetched). On the lab,
placing the images, the commit and the cache is the operator's step (no repository code places
them on lab hosts); on GCP it is `provision-gcp.sh --place` (section 3).
Every selected host is held with the lab's machine-wide `flock` and holder record before any
deployment (a host another run holds refuses the campaign, naming the holder), the thermal gate
`scripts/checks/wait-for-thermal-headroom.js` runs on every held host, and the holds are released
when the campaign ends, however it ends. The holder record and the thermal reading of each host
are part of the campaign header.

---

## 3. Explicit: GCP

GCP execution requires explicit authorization. For [Lagrange A and B](gcp-lagrange-ab.md),
use the scenario's own environment and commands throughout. The examples below describe the
individual tools. The provisioner defaults to six VMs. Set `CLUSTER_VM_COUNT` explicitly,
including the client. Before creation, [bind the spend plan](gcp-lagrange-ab.md#2-bind-the-image-and-budget-before-creating-vms)
and supply the account, quota, approval, manifest and shared ledger.

### Step 1 - Provision VMs
```sh
export PROJECT_ID="your-gcp-project-id"
export SSH_USER="bench"
export SSH_PUBLIC_KEY_FILE="$HOME/.ssh/id_ed25519.pub"
export VM_MAX_RUN_DURATION_SECONDS=25200   # the agreed allocation lifetime, here seven hours
./docs/benchmarks/cloud/provision-gcp.sh
```
Every value is named by you or is a documented default, and the script prints the values in use
before it creates anything. `PROJECT_ID`, `SSH_USER`, `SSH_PUBLIC_KEY_FILE` and
`VM_MAX_RUN_DURATION_SECONDS` are required (the key is installed for `SSH_USER` on every VM; a
missing or unreadable key file is refused before any `gcloud` call, and the script never searches
for a key). Defaults: `ZONE=us-central1-a`,
`MACHINE_TYPE=e2-standard-4`, `CLUSTER_PREFIX=lagrange-bench`, `NETWORK=default`,
`BOOT_DISK_SIZE=50GB`, `BOOT_DISK_TYPE=pd-ssd` (the disk type bears on results),
`FIREWALL_ALLOW=tcp:1-65535,udp:1-65535,icmp` (between the VMs only), `VM_HOST_MODE=standard`,
and the image `ubuntu-2404-lts-amd64` in `ubuntu-os-cloud` unless you name another with both
`IMAGE_FAMILY` and `IMAGE_PROJECT` (for example a project's pre-baked `lagrange-distributed-harness`
family); naming only one is refused, and the script never switches to an image you did not name. It creates the
VMs (the dedicated client VM last) and an intra-cluster firewall rule. If the name is
already in use, stop and resolve ownership. Teardown can delete that existing rule.
gcloud acts as the account of your gcloud configuration; the script prints that account and the
project before it creates or deletes anything. In `VM_HOST_MODE=standard` (the preserved default),
the startup script installs Docker and git from the image's archive (not pinned;
step 2 records the versions). The script does not open the Docker socket to everyone and does not
add users to the `docker` group: step 1b (`--bootstrap`) verifies host keys through GCP serial
port 1, grants Docker access only to `SSH_USER`, and confirms a fresh isolated SSH login
(`ControlMaster=no`). Put Node at the repository's
engines floor on the client VM in standard mode. Export the `HOSTS`, `SSH_HOSTS`, `SSH_USER`, `IMAGE_FAMILY`,
`IMAGE_PROJECT`, `BOOT_DISK_SIZE`, `BOOT_DISK_TYPE` and `FIREWALL_ALLOW` lines the script prints;
step 2 refuses without any of them and records them for every host.

#### Prepared host image workflow (`VM_HOST_MODE=prepared`)

To avoid first-boot `apt` installation drift and lock contention on benchmark VMs while keeping
the stock Ubuntu workflow (`VM_HOST_MODE=standard`, default) untouched, build or refresh an
immutable Ubuntu 24.04 prepared host image in family `lagrange-bench-host-ubuntu2404` (kept
distinct from `lagrange-distributed-harness`):

```sh
npm run bench:gcp:build-image
```

The prepared host image bakes in the benchmark host prerequisites (`docker`, `git`, Node >= 22
with `npm`, `curl`, `tar`, `ip`, `tc`, `ping`, `awk`). Then provision with explicit
`VM_HOST_MODE=prepared`, an explicit non-stock `IMAGE_PROJECT` (`ubuntu-os-cloud` is refused),
and either an explicit exact `IMAGE_NAME` or an explicit `IMAGE_FAMILY`:

```sh
export PROJECT_ID="your-gcp-project-id"
export SSH_USER="bench"
export SSH_PUBLIC_KEY_FILE="$HOME/.ssh/id_ed25519.pub"
export VM_MAX_RUN_DURATION_SECONDS=25200
export VM_HOST_MODE="prepared"
export IMAGE_PROJECT="your-gcp-project-id"
export IMAGE_FAMILY="lagrange-bench-host-ubuntu2404"   # or set IMAGE_NAME="<exact-image-name>"
./docs/benchmarks/cloud/provision-gcp.sh
```

In `VM_HOST_MODE=prepared`:
- Before spend admission, firewall creation, or VM creation, the script resolves **one** exact
  `READY` immutable image (`gcloud compute images describe` when `IMAGE_NAME` is set, or one
  `gcloud compute images describe-from-family` call for the explicitly named `IMAGE_FAMILY`;
  no silent probing of any other family occurs) and verifies family match when `IMAGE_FAMILY` is
  set. Missing, non-`READY`, or mismatched images fail closed without consuming a spend attempt.
- Every VM in the campaign is created with `--image=<resolved-image-name> --image-project=<IMAGE_PROJECT>`
  (never `--image-family`), so all VMs boot the exact same immutable image.
- The prepared startup script invokes **zero** `apt` / `apt-get` / package-installer commands: it
  checks that `docker`, `git`, `node`, `npm`, `curl`, `tar`, `ip`, `tc`, `ping`, and `awk` are
  present (failing closed non-zero if any is missing, with no automatic install fallback), enables
  and verifies the Docker daemon, and keeps Docker socket access restricted.
- In addition to the eight standard exports, create prints `VM_HOST_MODE="prepared"`,
  `IMAGE_NAME="<resolved-name>"`, and `IMAGE_ID="<resolved-id>"`. Export all of them before
  running Step 2 (`--place`) and Step 3 (`--dry-run` / live run).

Every VM is created with a provider-enforced lifetime bound; there is no unbounded creation.
`VM_MAX_RUN_DURATION_SECONDS` is the whole number of seconds each VM may run: the VM creation
call passes `--max-run-duration=<seconds>s`, `--instance-termination-action=DELETE` and
`--boot-disk-auto-delete`, so Compute Engine deletes every VM, boot disk included, when the
duration has elapsed since the VM last started, whether or not `--teardown` ran. An absent or
malformed value (anything but a positive whole number of seconds) is refused before any `gcloud`
call, and the script prints the lifetime arguments it requests before creating anything. The bound
has one definition, `test/distributed/harness/gcp-vm-lifetime.js`, which also bounds every VM the
distributed harness's Pulumi provisioner creates (its configs name `gcp.maxRunDurationSeconds`); the
script renders it with Node (`docs/benchmarks/cloud/gcp-vm-lifetime-args.mjs`). `--place` and
`--teardown` ignore this creation-only input, so a malformed setting cannot block cleanup.

Choose the duration to cover creation, placement, the authorized campaign attempts and teardown;
the script never extends it, and a campaign that outlives it loses its VMs. Google owns the
[admissible range](https://docs.cloud.google.com/compute/docs/instances/limit-vm-runtime) and
refuses a value outside it at creation; local validation proves only that the value is a positive
whole number. After creation, verify every named VM's `scheduling.maxRunDuration`,
`scheduling.instanceTerminationAction`, effective `resourceStatus.scheduling.terminationTimestamp`,
and boot disk `disks[].autoDelete` before placing a campaign, and retain that provider response
with the launch evidence. Printed arguments or a successful local test do not verify the live
schedule. The bound is a backstop: `--teardown` still owns cleanup after success, partial creation
or failure.

### Step 1b - Bootstrap the provisioned VMs
Export the seven required environment variables (`PROJECT_ID`, `ZONE`,
`CLUSTER_PREFIX`, `SSH_HOSTS`, `SSH_USER`, `SSH_KEY` and
`VM_MAX_RUN_DURATION_SECONDS`) before running `--bootstrap`:

```sh
export ZONE="europe-north1-a"
export CLUSTER_PREFIX="lagrange-bench"
export SSH_KEY="$HOME/.ssh/id_ed25519"
./docs/benchmarks/cloud/provision-gcp.sh --bootstrap \
  --readback-dir /tmp/lagrange-readbacks \
  --lagrange-image psvensson/lagrange@sha256:<digest> \
  --approval-file /path/to/approval.json
```
This canonical step bridges creation and `--place` without ad-hoc operator glue:
it retains each VM's provider readback (`name`, `autoDelete`, `DELETE` termination
action, `maxRunDuration`, addresses and effective `terminationTimestamp`),
verifies SSH host keys against a closed GCP serial port 1 block before updating
`known_hosts` atomically, grants Docker access only to `SSH_USER` (`sudo -n`)
and verifies it in a fresh isolated SSH session (`ControlMaster=no`),
authenticates data hosts to Google Artifact Registry (`*-docker.pkg.dev`) via the
VM metadata token when `--lagrange-image` targets Artifact Registry, and prints
`export STOP_EPOCH=...` and `export STOP_TIMESTAMP=...` for the campaign cutoff.

### Step 2 - Place what the campaign needs
```sh
./docs/benchmarks/cloud/provision-gcp.sh --place --client-checkout /home/$SSH_USER/lagrange \
  --client-node /path/to/node --lagrange-image psvensson/lagrange@sha256:<digest>
```
This is the only step that uses the network on purpose; the campaign never pulls or fetches. It
runs the runner's `--provision` mode with your campaign options (`--targets`, `--lagrange-image`,
`--lagrange-image-content`): it checks Docker on every VM and git and Node (at the engines floor,
plus `curl` in `VM_HOST_MODE=prepared`)
on the load generator first (refusing with `provisioning_tool_unavailable` or
`provisioning_node_below_floor`, never installing anything), then on every VM pulls each
image its role runs, by the reference the
campaign checks (the Lagrange image by its `@sha256` digest; the comparator images by their
pinned tags), pushes a bounded single-commit shallow pack of this checkout's HEAD (the harness
commit) into `--client-checkout` on the load generator, checks it out and runs `npm ci` there,
and adds every tarball of the reference
client's lockfile (at that commit) to the load generator's npm cache. It then verifies each with
the campaign's
own check. A failure names the host and missing input. Preserve the error, check the
remaining budget and confirm authority before any retry. Its
output records, for every host, how the VMs were created (image family and project, boot disk
size and type, firewall rules, plus `hostMode`, `imageName` and `imageId` in prepared mode),
the Docker server version and the id of every image it verified, and for the
load generator the git and Node (and, in prepared mode, curl) versions. This path
is tested through the real CLI with only `ssh` and `git push` scripted, and its generated
commands (storage preparation, image probe, commit push/checkout/probe, offline install) are
executed in tests with the real shell, git and npm. Verify registry access and package
installation on the actual hosts before measuring.

### Step 3 - Preview and run
```sh
node docs/benchmarks/cloud/run-comparative-benchmarks.mjs --execution-target gcp \
  --hosts "$HOSTS" --ssh-hosts "$SSH_HOSTS" --ssh-user "$SSH_USER" --dry-run

node docs/benchmarks/cloud/run-comparative-benchmarks.mjs --execution-target gcp \
  --hosts "$HOSTS" --ssh-hosts "$SSH_HOSTS" --ssh-user "$SSH_USER"
```
List the data hosts first in `--hosts` and the load generator last. Keep the same order in `--ssh-hosts`.
A live GCP run also needs the `--client-checkout` and `--client-node` you placed with. When
running on prepared host VMs, pass `--vm-host-mode "$VM_HOST_MODE" --vm-image-name "$IMAGE_NAME"
--vm-image-id "$IMAGE_ID" --vm-image-project "$IMAGE_PROJECT"` (and `--vm-image-family "$IMAGE_FAMILY"`
when non-empty) so `--dry-run` plans and research campaign headers record `substrate.hostImage`.

### Step 4 - Tear down
```sh
./docs/benchmarks/cloud/provision-gcp.sh --teardown
```
Teardown reports each VM and the firewall rule as deleted, already absent or failed, then asks
again: it prints `Teardown complete` only when no VM of the prefix remains, and otherwise exits
non-zero naming what may still be billed.
Verify cleanup after success, partial creation or failure, even with automatic deletion.
Use teardown only for resources owned by this allocation. A stopped or suspended VM has no active termination timestamp until restarted;
automatic deletion is therefore a backstop, not proof of closure. Independently confirm that
all campaign VMs, their boot disks and the campaign firewall rule are gone. The script's completion
message does not include a disk inventory, and a campaign watchdog does not bound allocation
lifetime.

AWS and Azure provisioning scripts exist in [`cloud/`](cloud/) but are not execution targets of
this runner. Both open SSH (port 22) only to the network you name: `--ssh-cidr <cidr>` is required,
has no default and refuses a `/0` network, so pass your own address, for example
`./docs/benchmarks/cloud/provision-aws.sh --ssh-cidr 203.0.113.7/32`. Neither ever opens SSH to
`0.0.0.0/0`.

---

## 4. Runner options

```sh
node docs/benchmarks/cloud/run-comparative-benchmarks.mjs --help
```
`--targets` selects arms (`lagrange`, `tidb-tikv`, `pg-single-primary`, `pg-patroni-sync-ha-rf3`;
default `lagrange,tidb-tikv,pg-single-primary`). The PostgreSQL HA arm is a primary with two
synchronous streaming standbys; clients connect to the primary directly and no HA manager runs.

### Research runs and the substrate ladder

`--profile research` measures one product (`--targets lagrange`, the default) for speed and
efficiency research. Its records are never admissible (admission names
`research-profile-not-admissible`) and the runner refuses to write them into
`data/tidb-comparison/`: the default store is
`test-output/research-sessions/<campaign-id>/raw-observations.ndjson`, and the statement files
of that session sit beside it as `<runId>/<sha256>.json` (the record's `custody.path` is relative
to that directory). Scenario A needs `--storage-root` and a passed semantic gate. Every
research plan and record names its substrate kind, and each kind states what its evidence is for:

- `lab-single-host` (`--substrate lab-single-host --single-host <registered lab host>`): three
  nodes on one lab host on a campaign-scoped Docker bridge, the load generator on that host. A
  first look: quick, no network between the nodes, and never evidence of speed or efficiency.
  A truthfully declared one-host cluster never becomes ready (the readiness contract demands
  spread priority partitions), so each node declares its own SYNTHETIC host identity
  (`<campaign-id>-synthetic-host-<n>`, declared host count 3). Three guarantees: only the
  research class gets synthetic identities (every non-research and every multi-host plan
  declares each node's observed machine name); only the first look does (`evidenceUse:
  first-look`); and it is recorded as synthetic in the campaign header, the run record and the
  report line, beside each node's observed `machineHostName`.
- `lab-multi-host` (the default on the lab): three separate lab hosts, one node each, the load
  generator on a fourth machine, run repeatedly with the network as it is. Every run records
  the round trip it measured (every ordered node pair and the load generator to the endpoint,
  20 packets each, before and after the measurement window, never during it) under
  `observations.network.roundTrip`. This is the working evidence.
- `gcp-same-zone` (`--execution-target gcp`): the final verification once the problems are
  solved, on same-zone cloud VMs.

A research plan declares its formation wait (`--formation-wait-seconds <n>`, 1 to 1800, default the
shared comparative deadline; refused for other profiles), because formation time is a
measurement there, not a gate: the plan and every run record carry it, with the measured time to
ready. The run's `formation` states its clock: `containersStartedAt` (the containers are up),
`firstPollAt` (the first readiness poll, issued at once), `pollIntervalMs`, `readyObservedAt` (the
readiness owner's verdict) and `readyAfterMs`, defined as `readyObservedAt` minus
`containersStartedAt`; `stages` gives the moment each readiness stage reported ready (nodes,
membership, partition leaders, system tables, write probe) with its own time to ready. The
round-trip matrix of the moment right after the containers start is measured beside the
readiness wait (every pair at once; it never delays a poll) and recorded with its own start, end
and duration as `observations.network.roundTrip.atDeployment`. The complete log of every
product container (up to 48 MiB per node; a log over the cap is recorded as truncated, with the
bytes kept and the bytes it held) is written under the session directory
(`<runId>/node-logs/`) before teardown for every research run, formed or not, and listed in the
run record's `diagnostics` with size and sha256 (a log that could not be collected is a typed
entry).

The dry run (`--dry-run`) prints the frozen plan, the rung and what its evidence may be used for,
and each host's role. The first look removes its Docker network with its containers; a network
left behind is reported as an unclosed resource of the campaign.

---

## 5. Single-machine quick comparison (no cluster)

```sh
npm ci
npm run demo:movielens
```
This runs [`examples/service-data-affinity/run-comparison.js`](../../examples/service-data-affinity/run-comparison.js)
locally; it is a demonstration, not a comparative-benchmark campaign.

---

## 6. Reference files

- Runner and provisioning: [`cloud/run-comparative-benchmarks.mjs`](cloud/run-comparative-benchmarks.mjs), [`cloud/provision-gcp.sh`](cloud/provision-gcp.sh)
- Campaign owners: [`comparative-benchmark-campaign-manifest.js`](../../test/distributed/harness/comparative-benchmark-campaign-manifest.js), [`comparative-benchmark-campaign-runner.js`](../../test/distributed/harness/comparative-benchmark-campaign-runner.js), [`comparative-benchmark-lab-hosts.js`](../../test/distributed/harness/comparative-benchmark-lab-hosts.js), [`comparative-benchmark-workload-call-site.js`](../../test/distributed/harness/comparative-benchmark-workload-call-site.js)
- Deployment layer: [`real-product-cluster-deployers.js`](../../test/distributed/harness/real-product-cluster-deployers.js) and the `real-product-*` owners beside it
- Raw observation store: [`data/tidb-comparison/raw-observations.ndjson`](../../data/tidb-comparison/raw-observations.ndjson)
