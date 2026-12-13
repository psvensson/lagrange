#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CAPABILITIES_PATH = 'docs/current-capabilities.json';
const PORTABILITY_PATH = 'docs/service-portability-capabilities.json';
const OUTPUT_PATH = 'docs/current-capabilities-and-limitations.md';
const TEXT_ENCODING = 'utf8';
const CHECK_FLAG = '--check';

const UNDERSCORE = '_';
const WORD_SEPARATOR = ' ';
const DISPLAY_LABEL = Object.freeze({
  active_sqlite_partition_path: 'Active for file-backed SQLite partitions',
  raft_rs_wasm: 'Raft-rs WASM operation port',
  component_present_integration_unverified:
    'Component exists; integration on raft-rs is unverified',
  not_verified_on_raft_rs: 'Not verified on the raft-rs path',
  unavailable_on_raft_rs: 'Unavailable on the current raft-rs path',
  historical_pre_cutover_only: 'Historical predecessor-path proof only',
  basic_against_configured_pgwire_credentials:
    'HTTP Basic against the configured PostgreSQL-wire credential verifier',
  code_first_javascript_service: 'Code-first JavaScript service compiler',
  descriptor_and_in_memory_lifecycle_scaffold:
    'Descriptor and in-memory lifecycle scaffold only',
  finite_numbers: 'Finite numbers',
  genuine_wasi_component_cell: 'Genuine WASI component Cell',
  literal_single_table_select_fixed_at_deployment:
    'Literal single-table SELECT fixed at deployment',
  plain_websocket_trusted_network_only:
    'Plain WebSocket; trusted private network required',
  serialized_per_component_instance: 'Serialized per component instance',
  sql_install_service: 'External install through lifecycle SQL',
  unauthenticated_loopback_by_default: 'Unauthenticated; loopback by default',
  explicit_insecure_opt_in_requires_authenticated_ingress:
    'Explicit insecure opt-in; authenticated ingress required',
  wasi_component_with_declared_host_capabilities:
    'WASI component with declared host capabilities',
  must_be_disjoint_across_shards: 'Must be disjoint across shards',
  single_node_two_partition_functional_proof:
    'Single-node, two-partition functional proof',
  three_node_local_code_first_call_binding:
    'Three-node local cluster on the code-first WASI call-Binding path',
  active_raft_rs_compaction_and_catchup_suites:
    'Active raft-rs snapshot compaction and lagging-follower catch-up suites',
  progress_proof_after_scheduling_delay:
    'Leader match-index progress proof after initial scheduling delay',
  internal_service_path: 'Internal measurement path',
  five_node_certification_window: 'Five-node certification window',
  not_available: 'Not available',
  unsupported: 'Unsupported',
  peer_gated_log_compaction_unqualified:
    'Peer-progress-gated log compaction implemented; no snapshot-install catch-up and release qualification open',
  partition_local_btree_supported:
    'Partition-local SQLite B-tree indexes supported; no cross-partition routing narrowing',
  partition_row_reservation_fail_fast:
    'Partition-row reservation with fail-fast 55P03 conflict refusal',
  admin_websocket_supported:
    'Admin WebSocket supported',
  raft_promises_synced_before_send:
    'Synced to disk before any dependent message is sent (survives power loss)',
  unsupported_on_0x: 'Unsupported on 0.x',
  hono_fetch_entry_with_scoped_client:
    'Standard Fetch entry (Hono) with request-scoped Lagrange client',
  service_cell_v2_zero_one_or_many_operations:
    'Canonical service-cell-v2 target (zero, one, or many distributed operations)',
  single_table_select_with_typed_positional_parameters:
    'Single-table SELECT with typed positional parameters ($1..$N)',
  bounded_recoverable_page_accumulator:
    'Bounded recoverable page accumulator over a pinned shard read view',
  bounded_canonical_finite_json_v1:
    'Bounded canonical finite JSON (lagrange.partial.v1)',
  semantic_group_keys_with_distinct_delivery_identity:
    'Semantic group keys preserved in deterministic order; distinct delivery identity',
  bounded_sequential_calls_and_explicit_fanout:
    'Await individual calls in sequence. The checked-in Fetch client also exposes an explicit bounded fanOut group. See [execution semantics](execution-semantics.md).',
  invocation_owned_with_waiter_detach:
    'Invocation-owned cancellation with multi-waiter detach',
});

function readJson(relativePath, root = REPO_ROOT) {
  return JSON.parse(fs.readFileSync(
    path.join(root, relativePath),
    TEXT_ENCODING,
  ));
}

function displayCapability(value) {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return DISPLAY_LABEL[value] ??
    String(value).replaceAll(UNDERSCORE, WORD_SEPARATOR);
}

function renderList(values) {
  return values.map((value) => `\`${value}\``).join(', ');
}

function renderCurrentCapabilitiesDocument(capabilities, portability) {
  const runtimeRows = Object.entries(portability.runtimes)
    .filter(([runtime]) => runtime !== 'native_js')
    .map(([runtime, contract]) =>
      `| \`${runtime}\` | ${displayCapability(contract.externalInstall)} | ` +
      `${displayCapability(contract.managedExecution)} |`)
    .join('\n');

  const lifecycleRows = capabilities.deployment.lifecycleSql
    .map((statement) => `- \`${statement};\``)
    .join('\n');

  const limitationRows = capabilities.limitations
    .map((limitation) =>
      `| ${limitation.area} | ${limitation.summary} |`)
    .join('\n');

  const call = capabilities.callExecution;
  const security = capabilities.security;
  const operations = capabilities.operations;
  const evidence = capabilities.evidence;

  return `---
documentClass: current
generated: true
---

<!-- Generated by scripts/generate-current-capabilities-doc.js. -->

# Current Capabilities And Limitations

This page is generated from the checked-in capability declaration and
source-consistency checks. It distinguishes available components, integrated
behavior, original proof and unverified gaps. A generated label alone is
not a runtime owner or exact-candidate acceptance witness; roadmaps and
architecture intent do not override current source.

**Maturity:** ${capabilities.productMaturity.summary}

## Product boundary

${capabilities.productBoundary.summary}

${capabilities.productBoundary.dataLocalRequirement}

## Data and query model

| Capability | Current state |
| --- | --- |
| Table partitioning | ${capabilities.dataAndQueries.tablePartitioning}-based |
| Default replica count | ${capabilities.dataAndQueries.defaultReplicaCount} |
| Partition consensus | ${capabilities.replication.partitionConsensus} |
| Partition consensus backend | ${displayCapability(capabilities.replication.partitionConsensusBackend)} |
| Runtime-service Cell consensus | ${capabilities.replication.runtimeCellConsensus}; durable state uses ${capabilities.replication.runtimeCellDurableState} |
| Secondary indexes | ${displayCapability(capabilities.dataAndQueries.secondaryIndexes)} |
| Global secondary indexes | ${displayCapability(capabilities.dataAndQueries.globalSecondaryIndexes)} |
| Locking reads | ${displayCapability(capabilities.dataAndQueries.lockingReads)} |
| Live query subscriptions | ${displayCapability(capabilities.dataAndQueries.liveQuerySubscriptions)} |

## Public service path

The deployment model is [Artifact / Binding / Cell](vocabulary.md#service-deployment-hierarchy).
Recommended authoring: **${displayCapability(capabilities.deployment.recommendedAuthoring)}**.
Managed WASM execution: **${displayCapability(portability.runtimes.wasm_component.managedExecution)}**.

Lagrange exposes one service API across execution providers. Provider choice may
change packaging, isolation, and the final runtime adapter; it must not create a
second Artifact / Binding / Cell model or change handler, distributed-call,
\`run\`, \`emit\`, reduction, routing, budget, retry, or invocation-identity
semantics.

Binding source kinds are publicly invocable: ${renderList(capabilities.deployment.publicInvocation)}; accepted
${renderList(capabilities.deployment.acceptedButNotPubliclyInvocable)} kinds
may be declared but have no public invocation adapter.
Managed OCI activation remains unsupported. When OCI execution is implemented,
it must project the same service API rather than introduce a provider-specific
programming model.

| Call property | Current state |
| --- | --- |
| HTTP application boundary | ${displayCapability(capabilities.deployment.httpApplicationBoundary)} |
| Canonical component target | ${displayCapability(capabilities.deployment.canonicalComponentTarget)} |
| Selector | ${displayCapability(call.selector)} |
| Selector interpolation | ${displayCapability(call.selectorInterpolation)} |
| Default rows per shard | ${call.defaultShardRowBound} |
| Shard paging | ${displayCapability(call.shardPaging)} |
| Default emits per shard run | ${call.defaultEmitBound} |
| Default coordinated partial entries | ${call.defaultPartialEntryBound} |
| Default concurrent shard runs | ${call.defaultConcurrentShardRuns} |
| Same-host shard runs | ${displayCapability(call.sameHostShardConcurrency)} |
| Partial values | ${displayCapability(call.partialValues)} |
| Partial keys | ${displayCapability(call.partialKeys)} |
| Nested calls per HTTP request | ${displayCapability(call.nestedCallsPerRequest)} |
| Global cross-partition snapshot | ${displayCapability(call.globalCrossPartitionSnapshot)} |
| Caller cancellation | ${displayCapability(call.callerCancellation)} |
| Direct-call caller idempotency key | ${displayCapability(call.directCallCallerIdempotencyKey)} |

Supported lifecycle SQL:

${lifecycleRows}

| Execution provider | External installation | Managed execution |
| --- | --- | --- |
${runtimeRows}

WASM is the current supported execution provider. OCI remains a future provider;
its packaging and isolation differ, but its application semantics do not.

## Embedded application sessions

The package exports a side-effect-free \`createEmbeddedLagrange\` factory. A
started handle opens application sessions over the runtime's canonical SQL
engine and supports callback transactions with serialized statements, typed
failures, rollback before commit, and expired callback handles. Application
identifiers isolate transaction session identity; they are not table, tenant,
schema, or authorization boundaries. Transaction-control SQL is reserved for
the callback API. The current lifecycle permits one runtime start per process
lifetime. A start requires the node's host identity (\`NODE_HOST_ID\` or
configuration \`node.hostId\`, the machine it runs on) and is refused without it.

Rejected queries and callback transactions surface a frozen, Core-branded
\`ApplicationDatabaseError\` carrying immutable \`provenance\`,
\`transactionOutcome\`, \`transactionSettlement\`, and \`storageRetrySafe\`
fields alongside \`recoverApplicationCallbackError(error)\`. Storage-level
retry safety (\`storageRetrySafe: true\`) establishes only that storage did not
commit (completed rollback or an irrevocable durable \`ROLLBACK\` retained
under recovery custody); it never implies callback replay safety for external
side effects, and Core never auto-replays user callbacks. Callback exceptions
unwrap through \`recoverApplicationCallbackError(error)\` only when rollback
completed cleanly (\`transactionSettlement: 'rolled_back'\`,
\`rollbackError: null\`).

Code that constructs \`BootstrapService\` or \`NodeJoiningService\` directly
must first reserve the node's boot incarnation with the exported
\`reserveBootIncarnation(dataDir)\` and pass it as \`bootIncarnation\`; both
constructors refuse its absence. They also pass the declared \`hostId\`, without
which the node's registration is refused.

## Replication and recovery

| Capability | Current state |
| --- | --- |
| SQLite partition checkpoint creation | ${displayCapability(capabilities.replication.snapshotCheckpointCreation)} |
| SQLite partition snapshot transfer/install | ${displayCapability(capabilities.replication.snapshotTransferInstall)} |
| SQLite partition proof-gated log compaction | ${displayCapability(capabilities.replication.physicalLogCompaction)} |
| Automatic partition checkpoint cadence | ${displayCapability(capabilities.replication.automaticSnapshotCadence)} |
| Integrated replica recovery on raft-rs | ${displayCapability(capabilities.replication.integratedReplicaRecovery)} |
| Message-group log compaction | ${displayCapability(capabilities.replication.messageGroupLogCompaction)} |
| Learner promotion | ${displayCapability(capabilities.replication.learnerPromotion)} |
| Raft votes, appended entries and snapshots | ${displayCapability(capabilities.replication.raftPersistDurability)} |

Component presence, automatic execution, and published recovery SLAs are distinct
claims. File-backed SQLite user partitions and four allowlisted high-churn
control-plane partitions (\`TABLES\`, \`LOGS\`, \`REPLICA_OPERATIONS\`, \`SERVICES\`)
run automatic raft-rs checkpoint cadence, proof-gated log compaction, and
lagging-follower snapshot catch-up; \`nodes-p1\` and \`partitions-p1\` remain
excluded, message groups implement peer-progress-gated log compaction without
snapshot-install catch-up or full release qualification, and snapshot recovery
is internal replica repair rather than a user backup or PITR product.

## PostgreSQL wire

- Authentication modes: ${renderList(capabilities.postgresWire.authenticationModes)}
- TLS modes: ${renderList(capabilities.postgresWire.tlsModes)}
- SCRAM: ${displayCapability(capabilities.postgresWire.scramSupported)}
- Compatibility claim: ${capabilities.postgresWire.compatibilityClaim}

## Security boundary

| Surface | Current state |
| --- | --- |
| HTTP request authentication | ${displayCapability(security.requestHttpAuthentication)} |
| Node transport | ${displayCapability(security.nodeTransport)} |
| Admin WebSocket | ${displayCapability(security.adminWebSocket)} |
| External admin bind | ${displayCapability(security.externalAdminBind)} |
| Service isolation | ${displayCapability(security.serviceIsolation)} |
| OIDC / SSO | ${displayCapability(security.oidcOrSso)} |
| Cryptographic node identity / mTLS | ${displayCapability(security.mtlsNodeIdentity)} |

## Operations

| Capability | Current state |
| --- | --- |
| Storage admission default | \`${operations.storageAdmissionDefault}\` |
| Backup / restore / PITR | ${displayCapability(operations.backupRestorePitr)} |
| Rolling-upgrade contract | ${displayCapability(operations.rollingUpgradeContract)} |
| Cross-region replication | ${displayCapability(operations.crossRegionReplication)} |
| General production support | ${displayCapability(operations.generalProductionSupport)} |

## Evidence level

| Evidence | Current state |
| --- | --- |
| Code-first public service demo | ${displayCapability(evidence.publicCodeFirstDemo)} |
| Multi-node data-local comparison | ${displayCapability(evidence.multiNodeDataLocalComparison)} |
| Historical SQLite snapshot live rebuild | ${displayCapability(evidence.sqliteSnapshotLiveRebuild)} |
| Public-path scale benchmark | ${displayCapability(evidence.publicPathScaleBenchmark)} |

Functional tests, a demo, and a certification scenario are not the same as a
supported deployment envelope. Read the [evaluation brief](evaluate.md) before
turning evidence into a product claim.

## Important limitations

| Area | Limitation |
| --- | --- |
${limitationRows}

Continue with [security](security.md), [operations readiness](operations-readiness.md),
[execution semantics](execution-semantics.md), and the
[architecture index](../architecture/INDEX.md).
`;
}

function generate(root = REPO_ROOT) {
  const capabilities = readJson(CAPABILITIES_PATH, root);
  const portability = readJson(PORTABILITY_PATH, root);
  return renderCurrentCapabilitiesDocument(capabilities, portability);
}

function runCli() {
  const output = generate();
  const absoluteOutputPath = path.join(REPO_ROOT, OUTPUT_PATH);
  if (process.argv.includes(CHECK_FLAG)) {
    const current = fs.existsSync(absoluteOutputPath) ?
      fs.readFileSync(absoluteOutputPath, TEXT_ENCODING) :
      '';
    if (current !== output) {
      process.stderr.write(
        `${OUTPUT_PATH} is stale; run npm run docs:capabilities:generate\n`,
      );
      process.exitCode = 1;
      return;
    }
    process.stdout.write('current capabilities document is up to date\n');
    return;
  }
  fs.writeFileSync(absoluteOutputPath, output, TEXT_ENCODING);
  process.stdout.write(`generated ${OUTPUT_PATH}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runCli();
}

export {
  CAPABILITIES_PATH,
  OUTPUT_PATH,
  PORTABILITY_PATH,
  generate,
  renderCurrentCapabilitiesDocument,
};
