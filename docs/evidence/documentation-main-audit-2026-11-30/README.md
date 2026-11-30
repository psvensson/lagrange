---
audience: development
documentClass: evidence
---

# Documentation and examples audit against main, 2026-11-30

## Verdict

**The original documentation was materially out of sync with main, and not all
examples work as written.** This audit corrects current explanatory documentation,
retains actual failed attempts, and supplies an execution/coverage inventory.
It does **not** certify that every advertised feature works end to end.

Two reproducible implementation defects remain in the source: the relative-path
service builder fails, and the MovieLens top-ten candidate budget can discard
true winners. The portability runner also masks its initial error during cleanup.
Full-node startup is blocked on this audit host by `uv_interface_addresses`;
Docker and Kubernetes execution are unavailable here. Those are recorded as
blocked or failed attempts, never as passing live demonstrations.

The corrected service snippets compile and pass bounded operation checks.
Current-source documentation and proof-guard corrections are on the branch
`docs/source-alignment-20261130`. Product runtime JavaScript and example runtime
JavaScript are unchanged. There was no cloud provisioning, publication, or merge.

## Exact source and change boundary

- Repository: `psvensson/lagrange`.
- Main source inspected and executed:
  `8ad333ff95396d243c1464a3e14455f2f39435e9`.
- Remote main was checked again near the end and still named that SHA.
- Checked-in package and chart: `0.4.2`; this is not a claim about registry
  publication or release acceptance.
- Steering rule-set revision: `5`. Loaded owners included `AGENTS.md`, the
  steering rules/router, documentation lifecycle, Quest workflow, delegation,
  and the development runbook.
- Candidate identity is the commit containing this report. Coverage files retain
  candidate file hashes; runtime source remains at the main SHA above.

The work uses the direct route for explanatory documentation and two bounded
consistency-guard repairs. It changes no owner-boundary runtime contract,
acceptance threshold, sealed benchmark observation, historical Quest log, or
release obligation. The guard changes have a separate
[independent review](proof-guard-independent-review.json). Other independent
review records accompany this report.

## Coverage and what the counts mean

| Surface | Coverage |
| --- | --- |
| Tracked Markdown/text documentation at the base | 1,215 files: 1,127 Markdown and 88 text files, each inventoried and classified |
| Examples | All 77 tracked files, distinguishing entrypoints, helpers, fixtures, configuration, documentation, and generated bridges |
| Node chart | All 11 tracked files; template and lint execution |
| Architecture/source documentation | 126 documents including 57 generated source indexes and 13 additional operator references |
| Workflow and benchmark documentation | 62 maintained workflow/test/agent documents and 16 benchmark documents |
| Historical material | 814 planning/Quest/handover/model Markdown records classified by the workflow audit; other retained evidence/logs classified in the combined census |
| Maintained-document code fences | 362 fences in 79 files inventoried; 195 shell/JavaScript syntax checks passed, 10 expected templates/fragments manually classified, 157 other-language/display fences |
| Changed-page heading links | Current/compatibility/steering links to changed headings reviewed; the stale account-summary link was repaired |

Inventory is not semantic recertification. In the combined census, 809 records
have `inventory_classified_only` status and 145 additional evidence/log records
have `historical_evidence_classified_only` status. They were preserved, not
rewritten or represented as current successful runs. Generated benchmark pages
were recomputed through their owner and source indexes were checked through
their producer. Current documents received the specific reading, source tracing,
and execution described in their per-file records.

The complete [CSV](documentation-coverage.csv) and
[JSON](documentation-coverage.json) distinguish these depths. The repository's
existing Markdown checker scans 1,083 files at the pre-report candidate; it does
not cover every file in this broader census or establish API/runtime correctness.
Its baseline passed even while the semantic mismatches below existed.

## Confirmed failures that remain in implementation

### 1. Relative service build paths fail

The actual source CLI accepts `service generate .`, but `service build .` fails:

```text
The working directory "." is not an absolute path
```

The router retains the relative project argument, build-entry resolution does
not normalize it with `path.resolve`, and the bundler passes that directory to
esbuild's `absWorkingDir`. The generated npm build script reproduces the same
failure once the current source CLI is on PATH. An initial missing-binary attempt
is retained separately and is not confused with this source defect.

**Verified workaround:** `service build "$PWD"` from the project directory.
Both revised complete service declarations generated and compiled successfully
with that absolute path. Current guides and chart instructions now use it.

Primary owners: `src/cli/service-pipeline-router.js`,
`src/cli/service-pipeline-command.js`, and
`src/service/service-component-build.js`.

Evidence: [native relative-path failure](runs/examples/native-doc-proof-build.log),
[generated npm-script failure](runs/examples/native-doc-proof-npm-build-current-cli.log),
[native successful build](runs/examples/native-doc-proof-build-absolute.log),
[ranking successful build](runs/examples/hot-path-doc-proof-build-absolute.log).

### 2. MovieLens can discard true top-ten winners

A single ordered shard with twelve movies contains two low-scoring boundary
movies and ten high-scoring interior movies. Calling the actual exported
`topnRun()` and `topnReduce()` gives:

```text
Expected: [2,3,4,5,6,7,8,9,10,11]
Actual:   [2,3,4,5,6,7,8,9,1,12]
```

`topnRun()` reserves two of its ten emission slots for the boundary aggregates,
leaving only eight interior candidates. This counterexample stays inside the
ordered-input assumption. It demonstrates an algorithm defect; it does not
assert that this exact input appears in the downloaded MovieLens dataset.

The runtime example was left unchanged and its README now states the defect.
The hot-path tutorial instead retains every bounded group's count/sum, merges
complete groups, and ranks afterward. Its bounds and non-generalized scope are
explicit: it is not an unrestricted MovieLens-100k recipe.

Primary owner: `examples/service-data-affinity/lagrange.service.js`.
Evidence: [counterexample output](runs/examples/movie-topn-counterexample.log)
and [actual witness source](runs/examples/movie-topn-counterexample.mjs.txt).

A separate synthetic shared-interior overlap probe was initially interpreted too
broadly. The loader sorts by movie ID before assigning ordinal `rating_id`, so
that probe violates this demo's loading assumption. It is retained as a
precondition limitation, **not a second reachable demo defect**.

### 3. Portability cleanup masks the original failure

The actual command exited with `database portability example cleanup failed`
and wrote no failure report. The original catch discards the first error and
cleanup takes precedence. Docker availability is independently missing here;
the opaque CLI message is not proof of a database compatibility failure.

The fixture also injects an in-memory SQLite query executor behind the real
PostgreSQL-wire listener. It can test a client/listener/authentication/TLS slice;
it does not establish distributed SQL or durable transaction portability.

Primary owner: `examples/service-portability/run-database-portability.js`.
See the exact attempt and source references in [examples-audit.json](examples-audit.json).

### 4. Generated Hono tests exercise unused code

The Hono scaffold's routes live in `lagrange.service.js`, but it still generates
an older handler file and a test for that unused handler. Its passing `npm test`
is not a test of the Fetch application. The tutorial now includes a host Fetch
wiring check and separately requires real deployed invocation.

The actual first-hour Fetch block passed. The client was deliberately substituted;
that boundary is documented in the [run log](runs/examples/first-hour-actual-fetch-block.log).

## Important documentation corrections

| Area | Correction against actual source |
| --- | --- |
| Deployment | `publish` prints JSON and writes a receipt; `deploy` accepts project/receipt, not `--package-id`; inspect uses project/service name |
| SQL lifecycle | `CALL BINDING $1` has a versioned JSON request; function-style syntax is not supported |
| Authoring | Fetch/Hono is explicit `--framework hono`; the default still emits the older handlers DSL |
| Artifact admission | `requireSuccessorArtifact` is opt-in and omitted by production construction; both current paths remain accepted |
| Call execution | Typed positional selector parameters, bounded JSON partials, repeated semantic group keys, explicit paged accumulators, cancellation, and direct-call idempotency are distinguished correctly |
| PostgreSQL wire | `PGWIRE_AUTH_*` configures the server; `PG*` configures clients; the built-in listener must be explicitly activated and observed |
| Kubernetes | Client Service exposes REST only; admin remains pod-local; activate pgwire, discover its actual pod/port, then forward it |
| Containers | Commands set `DATA_DIR=/data`, the image-prepared writable directory for UID 10001, and mount persistence there |
| Readiness | `ready:true` is the response field; node READY, join admission, traffic readiness, write-health classification, and replica target completion are distinct |
| Routing | Declared partition keys and schema types govern routing; numeric keys compare numerically, text by UTF-8 order, binary/composite keys structurally |
| Admin/CLI | Documented controls now match reachable entrypoint/dispatch/keyboard behavior; unsupported flags, disconnected configuration and sort/live-query claims were removed or bounded |
| Ownership | In-process admin/meta dispatch, node publication, lifecycle revisions and snapshot/promotion owners now match production composition |
| Storage | Reservation queries use `target_node_id`; metrics use actual dotted names; TTL expiry alone does not release a live/unresolved operation's reservation |
| Benchmarks | v2 profiles, selected-system semantic gates, recorded ordering, dataset reset, restart target and `comparable:false` smoke limitations match executable owners |
| MovieLens topology | Five local Lagrange node processes, three service replicas, and observed partition count are separate quantities |
| Plans/history | Source version 0.4.2 is separated from old release allocation labels; dated research is explicitly historical |

The two proof repairs correct stale documentation assertions rather than product
behavior. One checker had required the obsolete id-only routing phrase. It now
checks the declared-key and typed-comparator delegation in actual source, with
four negative controls. H6's reference assertion now checks the actual
`legacy_artifact_abi_unsupported` helper error, while retaining its separate
acceptance-receipt vocabulary and obligations.

## What actually ran

### Passing local construction and mechanism checks

- **75 distinct classified test files passed**, with **2,799 runner-reported
  assertions**, deduplicated across overlapping selections and reruns. The
  [file-level history](runs/root/classified-test-summary.json) retains initial
  failures and their superseding runs. This is a targeted selection, not the
  complete repository corpus.
- This includes compiled Hono H1-H5 journeys, H6 contract checks, typed selectors,
  paging, structured partials, multi-operation components, SQL/pgwire behavior,
  authentication/TLS policy, locking reads, live-query wiring, local indexes,
  storage budgets, readiness/meta owners, snapshot catch-up, transaction telemetry,
  registry/dependency helpers and vendored Raft artifact checks.
- **19 documentation-operation cases passed** using exact Markdown declarations,
  independent expected results, the actual partial codec, and real Fetch routes
  with substituted call clients. Native selector filtering was emulated at the
  host boundary; this is not a distributed SQL proof.
- The scaffold and two full documentation services compiled into real components.
  The two declaration components measured 13,233,207 and 13,233,559 bytes. The CLI's
  `sizeBytes:553` describes the OCI top-manifest descriptor, not component length.
- All **47 example JavaScript files** passed syntax checks.
- Standalone example checks additionally passed: **8 Python offline tests**, the
  **90-case helper/evidence suite**, **9 request/portability contract cases**,
  **5 WAT runtime cases**, and compiled account-summary parity
  (**5 cases / 12 assertions**). These use their stated fixture boundaries.
- Helm lint/template, endpoint-chart scenarios, exact new Kubernetes values,
  three lab job-generation variants, source CLI version/dry-run, GCP/local matrix
  dry plans, benchmark recomputation, source indexes, steering generators,
  and architecture contract/statechart/decision-table checkers passed.

Final documentation checks and the repository pre-commit hook passed. The initial
inventory refresh exhausted Node's default heap; rerunning with a 6 GiB heap
completed without bypassing any hook. Generated metadata was refreshed through
its existing producers. The [final validation record](runs/root/final-validation.json)
retains failures and superseding checks.

The environment used Node 24.22.3 and npm 11.19.1. Dependencies were installed,
the native SQLite module built successfully after a retained setup retry, and
checksum-verified Helm 3.17.3 and wasm-tools 1.236.0 were installed. These tools
were not replaced by mocks for compilation/rendering.

### Actual live attempts and their outcomes

| Command / journey | Observed outcome |
| --- | --- |
| Original and corrected first-hour node startup | Failed at Fastify's network-interface enumeration: `ERR_SYSTEM_ERROR`, `uv_interface_addresses` |
| Account-summary demonstration | Component compilation succeeded; same node-startup restriction |
| JavaScript request demonstration | Component compilation succeeded; same node-startup restriction |
| WAT request demonstration | Initial missing compiler retained; after installation, compilation succeeded, startup hit the same restriction |
| Standalone affinity demonstration | Seed log contains the same fatal restriction; audit stopped the process group at its bound |
| MovieLens comparison and PostgreSQL baseline | Dataset verified where reached; Docker socket access failed with `EPERM` |
| Formation probe and public-request workload | Docker unavailable; no successful cluster execution |
| Portability example | Cleanup masked the initial error; no failure report was produced |
| Endpoint-sync controller | Kubernetes API DNS unavailable; bounded stop, no successful reconciliation |
| Lab job generators and cloud dry plans | Plans generated successfully; no remote workload or provisioning |
| Context-dependent observers/Python comparison | Prerequisite-blocked: required running endpoints or cluster absent |

There is no successful end-to-end deployment, distributed recovery, live
Kubernetes reconciliation, or admitted cloud comparison from this environment.

## Reproduce the remaining work on a capable host

Use the same main SHA and a normal Node host with Docker access. Install the
required compiler and chart tools, then run the corrected first-hour tutorial
and the actual entrypoints from [examples-audit.json](examples-audit.json).
Core reruns include:

```bash
npm run demo:account-summary
node examples/js-request-binding-deployment/run-js-request-binding-deployment.js
node examples/request-binding-deployment/run-request-binding-deployment.js
npm run demo:formation-probe
node examples/service-data-affinity/run-affinity-demo.js
node examples/service-data-affinity/run-postgres-baseline.js
npm run demo:movielens
node examples/service-data-affinity/run-movielens-public-request-workload.js
node examples/service-portability/run-database-portability.js
```

Run them separately with their documented resource, timeout, configuration and
cleanup requirements. Fix the ranking and builder defects through their source
owners before claiming those failures repaired; this documentation candidate
only states their verified limits/workaround.

Kubernetes requires an actual cluster and the documented Secret/image/listener
setup. The cloud/lab campaigns remain with the operator/local agent and their
existing campaign owners. No new background run has been submitted by this audit.
Do not convert a dry plan, rendered chart, fixture success, or retained historical
receipt into a live acceptance result.

## Evidence and review index

- [Documentation coverage CSV](documentation-coverage.csv)
- [Documentation coverage JSON](documentation-coverage.json)
- [Examples and chart audit, including 42 command attempts](examples-audit.json)
- [Architecture and operator audit](architecture-audit.json)
- [Workflow and benchmark audit](workflow-audit.json)
- [Public-document independent review](public-docs-independent-review.json)
- [Architecture integration independent review](architecture-integration-review.json)
- [Proof-guard independent review](proof-guard-independent-review.json)
- [Audit-report independent review](audit-report-independent-review.json)
- [Retained evidence hashes](retained-evidence.json)
- [Document-fence inventory](runs/root/documented-fence-inventory.json)
- [Documentation-operation oracle results](runs/examples/document-operation-oracle-results.json)

Original logs keep their original workspace paths and command arguments for
provenance. Text containing Unicode em dashes or whitespace flagged by repository
checks is stored losslessly in an ASCII-escaped JSON envelope; the
retained-evidence index records its original hash, and decoded bytes were checked. Witness source is retained as `.mjs.txt` evidence; it is not a newly
installed test runner. Reproduction requires adjusting checkout paths. Large
compiled artifacts and downloaded datasets are not duplicated in this report.

Two premature interpretations are explicitly withdrawn throughout the evidence:
legacy descriptors are not rejected by default production, and arbitrary interior
movie overlap is not reachable under this example's sorted loader. Their
corrections were established by complete production/loader tracing, not by
changing the product to fit an earlier conclusion.
