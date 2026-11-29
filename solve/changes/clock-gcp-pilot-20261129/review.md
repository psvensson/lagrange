# Controlled GCP clock comparison: scope and transition before implementation

## Assignment and authority

- Date: 2026-11-29; repository rule-set revision: 5.
- Operator instruction: execute a small actual GCP comparison of the clock
  treatment; do not mix historical measurements into the result.
- Integration owner: `/root`; implementation owner: `/root/scenario_b_fairness`;
  independent design/code reviewer: `/root/scenario_b_readiness`.
- Product control: `9798519af93c4f9e16fe27532a5e6e9222863785`.
- Product treatment: `0fc2a2c7c0546fad9c5119d96b1554396f84dc8d`.
- One harness HEAD, including the reviewed pilot orchestration, runs both arms.
- Authorized intermediate writable files only:
  `/workspace/scratch/e7ef5860e49e/clock-gcp-design.md`,
  `/workspace/scratch/e7ef5860e49e/clock-gcp-pilot.yml`, and optionally
  `/workspace/scratch/e7ef5860e49e/clock-gcp-pilot.sh`.
- No repository edit, commit, push, dispatch, cloud call, resource creation or
  numerical publication by this author. Root integrates the reviewed drafts.
- Loaded owners: repository AGENTS, rules/router, Quest workflow, distributed
  operational ground truth, test fixture/harness/regression/proof policies,
  verification templates, comparative CLI, campaign/provisioning/SSH/identity
  owners, GCP shell and Pulumi owners, and existing keyless GCP workflows.

## Bounded outcome and exclusions

Prepare a narrowly scoped workflow which executes one newly measured control
arm and one newly measured treatment arm through the canonical comparative
runner on the same GCP allocation, captures their complete raw evidence, and
cleans up the allocation. One pair establishes a pilot observation, not variance,
capacity, a general speedup, release readiness or an admitted comparative row.

No transaction, Raft, measurement, retry, dataset, oracle, metric or existing VM
lifecycle implementation changes. No reading or editing historical numerical
summary files. No automatic publication of benchmark pages or registry images.
No new four-VM lifecycle: the existing six-VM shell owner is used unchanged.

## Trigger and execution authority

- Push-only trigger on `bench/clock-gcp-20261129` in `psvensson/lagrange`.
- Exact repository/event/ref job conditions exclude forks and other refs from
  reaching the self-hosted runner. No arbitrary shell/commit workflow inputs.
- One fixed concurrency group, `cancel-in-progress: false`.
- Reuse the existing WIF wake job: provider
  `projects/759391918025/locations/global/workloadIdentityPools/github/providers/github-actions`,
  starter account `github-release-starter@something-2e584.iam.gserviceaccount.com`.
  Its only cloud mutation starts the existing `lagrange-ci-runner` when needed,
  in project `something-2e584`, zone `europe-north1-a`.
- Measurement runs on `[self-hosted, gcp]`, with that controller's established GCP
  execution context, not an assumed escalation of the starter identity.
- Exact checkout with full history and no persisted GitHub credentials. Node 22.
  All dynamic values cross shell boundaries as quoted arguments or environment
  variables; no eval of generated exports, credentials or provider responses.

## Transition and owner binding

1. **Producer/consumer:** clean exact Git worktrees and the repository Dockerfile
   produce the two local images. `provision-gcp.sh` owns allocation/teardown;
   `run-comparative-benchmarks.mjs --provision` owns dependency/checkout placement;
   its ordinary research mode owns product deployment, formation, semantic gate,
   workload, verification, telemetry and product cleanup. The workflow only
   sequences these existing boundaries and retains their outputs.
2. **Shapes:** use the CLI's existing flags, provider JSON and canonical raw
   observation/summary files. GCP describe results supply instance IDs and IPs.
   Do not invent readiness, cleanup, accounting or measurement verdicts.
3. **Identity:** verify full control/treatment commit IDs; the same harness HEAD
   for both; Docker OCI revision labels; exact image IDs and ordered RootFS-layer
   content hashes. Every live arm passes its true `--product-commit` and content
   pin, allowing the existing boot fingerprint check to bind source to runtime.
   Host keys come from gcloud-established records for the actual current GCE
   instance ID, never an unchecked scan or disabled host-key verification.
4. **Ordering:** build and capture image identity before allocation. Prepare and
   verify hosts/Node/images before either campaign. Preview both frozen plans.
   Complete control and its cleanup, then attempt treatment only if the control's
   canonical product cleanup is complete, including on a product failure. Keep
   all first failures. Resource/closure ambiguity prevents proceeding on reused
   hosts; it does not become a product success.
5. **Absent/unavailable:** missing tool, image, native dependency, credential,
   key, provider field, lifetime verification, identity, canonical closure or raw
   evidence is a named setup/run/cleanup failure. No alternate host/image, skipped
   semantic gate, guessed identity, synthesized outcome or historical result.
6. **Durability/custody:** the canonical append-only raw records, statement files,
   session summaries, node logs and exit statuses are retained under a dedicated
   artifact directory outside the published data store. The final upload includes
   failures and pre/post provider inventories. An upload failure is distinct from
   product execution and cleanup. No secret/key directory enters the artifact.
7. **Retained obligations:** one allocation of six `e2-standard-4` VMs in
   `europe-north1-a`, 50GB `pd-ssd` boot disks, Ubuntu 24.04 image. Product roles
   use VMs 1–3 and load generator 6; VMs 4–5 are explicitly unused but counted in
   allocation evidence. A unique run/attempt prefix prevents touching another
   allocation. `VM_MAX_RUN_DURATION_SECONDS=7200`, DELETE and boot autoDelete
   must be confirmed in live provider responses before campaigns. The existing
   controller VM is never deleted or stopped by allocation cleanup.
8. **Wake/cleanup:** canonical teardown is an unconditional workflow step, even
   after partial provisioning, timeout or campaign failure. Verify absence of
   the six exact instances, their boot disks and owned firewall afterwards.
   Remove only task-owned local keys/worktrees/temp files after preserving raw
   evidence. Always attempt artifact upload; do not mask cleanup failure with an
   earlier product error. Provider expiry is a backstop, not proof of closure.

## Preparation details fixed before implementation

- Generate one job-local ed25519 key and give its public path to the provisioner.
  Read a complete public host-key block through the authenticated provider serial
  API, checking the current instance ID and selected IPs before and after. Seed
  strict SSH, grant `bench` access to Docker, then verify with new logins. Use a
  job-local `ssh` wrapper and known-hosts file for canonical SSH and git.
- Copy the exact setup-node runtime to load generator 6 at
  `/home/bench/node-runtime`; verify its version. Refuse an unexpected runtime
  prefix rather than archive a broad system directory.
- Invoke canonical `--place` once with immutable bootstrap image
  `psvensson/lagrange@sha256:c0fcc0d3df37e3b1c4760edea289ac5fb9ad9fd745e489b0f1b44b4e31da46fb`
  and version `0.4.0` for required helper images, harness checkout and npm cache.
  This image is never deployed or measured. Stage the exact two measured images
  through documented `docker save`/`docker load`, with content verification.
- Pass selected host CSVs only: VM 1, VM 2, VM 3, VM 6. Retain all six in the
  separate allocation inventory.

## Measurement plan fixed before implementation

- Research profile, Lagrange target, one trial per arm, two workers, five warmup
  operations per worker, 100 measured operations, five offered operations/second.
- Same manifest inputs/dataset seed/hardware/disks for both arms. Formation wait
  is explicitly 600 seconds for both; this is research, not the 240-second
  comparative readiness gate. Existing semantic, retry and watchdog rules remain.
- Separate campaign IDs and evidence stores. A 35-minute outer arm bound sends
  SIGINT and permits 120 seconds for termination/cleanup before forced kill.
  Approximately 110-minute job bound, with allocation lifetime 7200 seconds.
- Report committed requests, failures, unresolved requests and final-state
  verification alongside latency and throughput. No favorable performance claim
  from incomplete accounting or poisoned fast failures.

## Required local review and proof

Design approval precedes workflow code. Then validate Bash syntax, YAML shape,
the exact supported CLI options through a local dry-run, artifact exclusions,
host/commit/image identity handling, timeout ordering, conditional second-arm
execution, and unconditional teardown/upload with independent source review.
Local proof cannot certify the provider, WIF permissions, VM readiness or SQL
execution; those must be observed in the actual dispatched workflow.

Design approval: `/root/scenario_b_readiness` approved implementation on
2026-11-29, requiring explicit time reserved for cleanup/upload, complete Node
runtime, equal Docker/package/lock/vendor/WIT inputs, ownership before any partial
creation, current-instance host-key binding, and separate secret/artifact paths.

Implementation refinement approved by `/root/scenario_b_readiness` and `/root`:
the six-VM creator does not enable guest
attributes. Gcloud's first-use SSH behavior alone is not trusted host-key evidence.
Obtain the Ubuntu VM's public SSH host-key block from its provider serial console
before the first SSH, bind it to the provider instance ID, and fail if absent.
This is a provider read of this allocation, without a VM lifecycle change or
disabled SSH host-key checks. The exact parsing and binding remain part of code
review before integration.

Local validation evidence is in
`/workspace/scratch/e7ef5860e49e/clock-gcp-validation/`: control/treatment CLI
dry-run plans, bootstrap placement option dry-run, and `checks.txt`. Both arm
plans have equal workload/data/measurement/semantic digests, one trial and a
600-second formation bound. Bash syntax, YAML trigger/action structure, and the
canonical provision-option guard pass. These use documentation-only TEST-NET
addresses and synthetic image content pins solely for local CLI validation;
they are not cloud or SQL observations. The provider lifetime jq predicate was
also exercised with a six-instance shape and rejects a missing autoDelete bit.

## Integration evidence

The local validation files above are retained alongside this record in
`local-validation/`. Root independently checked the two product input trees:
only `src/raft/raft-rs-operation-port.js` differs across Dockerfile, package
manifests, source, WIT and vendor inputs. The treatment product is
`0fc2a2c7c0546fad9c5119d96b1554396f84dc8d`. Root inspected the dry-run manifests,
including their present and equal workload, dataset, measurement and semantic
digests. An independent census found that no other existing workflow matches
the isolated `bench/clock-gcp-20261129` push.

The reviewed implementation pins both base images to the same resolved digests,
retains the pinning Dockerfile, checks live boot/config/source identity through
the canonical harness, and preserves both raw research evidence and the exact
semantic-gate subtree before cloud cleanup. This record establishes preparation
and local option validation only. Live run identities and results must come from
the actual GitHub Actions job; no cloud measurement or speedup is claimed here.

Independent implementation approval: `/root/scenario_b_readiness`, 2026-11-29.
Final SHA-256 values:

- Workflow: `c3492306f6539480c4dfa2ab8fdbae3f5afe314fd8279ebf3d92aeea914f6e2d`.
- Script: `3321c162b861060e9a5978688a3b90c546bb66e13b629c0bd4435532ed6a530d`.

The reviewer checked the corrected provider predicate against missing-instance,
STOP-action and non-autoDelete negatives, and exercised the exact closure
function in its OR-list caller context. Complete closure was accepted; incomplete
raw status, storage errors, unclosed containers and incomplete client worktrees
were rejected. Two final Bash failure-propagation fixes explicitly return the
raw closure failure and check tracked/index cleanliness in standalone commands.
The earlier script approval was superseded by this exact final digest.

## Connected publication and immutable product pin

The local Git push could not authenticate because no CLI credential helper was
available. No authorization or proof gate was rejected. The existing connected
GitHub publisher is the documented route for this case in
`docs/development/cloud-github-publication.md`.

The connected publisher created product commit
`795c1ce1ad33d9a707fdbab9ebd87849b69d554a`, with the intended control parent
`9798519af93c4f9e16fe27532a5e6e9222863785`. Its complete tree is
`fe116f875b770373d018ec99d5ceea55b700409e`, exactly equal to the locally proven
`0fc2a2c7c0546fad9c5119d96b1554396f84dc8d` tree. Root fetched the actual API
commit and verified both its tree ID and an empty whole-tree diff. The commit
identity differs because the publisher supplies commit metadata; product,
harness, tests, generated metadata and evidence bytes are unchanged.

The pilot now builds treatment commit
`795c1ce1ad33d9a707fdbab9ebd87849b69d554a`; the control remains unchanged.
The exact final launch commit must pass the normal non-main benchmark freshness
guard before its branch ref is created. This publication does not merge PR #240
or modify its head.

## First live attempt and SSH loop repair

Actual workflow run: https://github.com/psvensson/lagrange/actions/runs/46275383803
at launch `d17e37afa8e452fc580cd5372fe97a94a1c2a457`, 2026-11-29.
Artifact `15315784508`, ZIP SHA-256
`965fe9043cda5d3fdfd147ced79e47369458006a882e8fa316ae026cad2c8c6f`.

Both exact images built, the six VM allocation passed its lifetime checks, and
all selected hosts supplied trusted public host keys. Preparation then failed
before either workload: the canonical placement owner reported
`provisioning_docker_unreachable` for VM 2 (`10.166.0.24`) because `bench` lacked
Docker socket permission. The preparation log contains only the VM 1 fresh-login
Git-version confirmation. Its SSH process inherited and consumed the host-list
loop's standard input, so the remaining Docker grants were never performed.

Repair at the launcher: pass `ssh -n` for both nonstreaming host-preparation
commands and for the image-inspection call inside the staging loop. Keep the
explicit archive input on streaming Node and Docker transfers. Make the
fresh-login Docker check fail before reporting Git success if Docker is unusable.
Product commits, workload, hardware and semantic requirements remain the same.

Canonical cleanup completed with exit 0; the post-cleanup instance, disk and
firewall arrays are all empty. The retained `first-run-*` files preserve those
facts. This attempt produced no OLTP measurements and supplies no performance
comparison.

Independent repair approval: `/root/scenario_b_readiness`, script SHA-256
`f8dae44b480d948edddabf900f3a73b6dca6d3f82cf9fcb27708a0a1611e72dc`.
The reviewer executed the exact extracted Bash loops with an SSH boundary that
consumes input. Before the repair, the loops returned success after preparing
only 1/4 hosts and staging only 1/3 hosts per arm. Afterward they visited all 4/4
preparation hosts and all 3/3 image hosts in each arm, preserving all six Docker
archive transfer hashes. A failing Docker probe stopped at host 2 and prevented
Git success from masking it. This proves the Bash input boundary, not cloud or
OLTP success; the subsequent actual workflow supplies those observations.
