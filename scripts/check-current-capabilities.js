#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {BOOTSTRAP_API_ROUTE} from
  '../src/bootstrap/bootstrap-api-constants.js';
import {DEFAULT_CONFIG} from '../src/config/config-definitions.js';
import {
  LISTENER_PORT_DEFAULT,
  LISTENER_PORT_ENV,
} from '../src/config/listener-port-model.js';
import {
  ALLOWED_AUTH_MODES,
  ALLOWED_TLS_MODES,
} from '../src/runtime/pgwire-descriptor.js';
import {
  SERVICE_LIFECYCLE_SQL_CLASSIFICATION,
  classifyServiceLifecycleSql,
} from '../src/query/service-lifecycle-sql-contract.js';
import {
  CAPABILITIES_PATH,
  OUTPUT_PATH,
  PORTABILITY_PATH,
  generate,
} from './generate-current-capabilities-doc.js';
import {
  validateSupportEnvelopePolicy,
} from '../src/bootstrap/owners/support-envelope-owner.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEXT_ENCODING = 'utf8';
const EN_US_LOCALE = 'en-US';
const EXPECTED_SCHEMA_VERSION = 1;
const DEFAULT_REPLICA_COUNT_MISMATCH =
  'default replica count does not match partition creation configuration';
const CHART_VALUES_PATH = 'charts/lagrange-node/values.yaml';
const PARTITIONING_ARCHITECTURE_PATH = 'architecture/process-partitioning.md';
const REPLICATION_ARCHITECTURE_PATH = 'architecture/process-replication.md';
const SNAPSHOT_CADENCE_PATH = 'src/partition/partition-snapshot-cadence.js';
const PARTITION_BOUNDARY_PATH =
  'src/partition/partition-boundary-representation.js';
const MESSAGE_GROUP_CONSENSUS_PORT_PATH =
  'src/message-group/message-group-consensus-port.js';
const PARTITION_CONSTRUCTOR_PATH = 'src/partition/partition-service-core-base.js';
const TRANSPORT_SERVER_PATH = 'src/transport/router-server-manager.js';
const RAFT_STORE_CONSTANTS_PATH = 'src/raft/raft-rs-durable-store-constants.js';
const HTTP_AUTHENTICATOR_PATH =
  'src/service/request-cell-http-authenticator.js';
const SERVICE_SOURCE_CONTRACT_PATH =
  'src/service/service-source-contract.js';
const SERVICE_ENTRY_GENERATOR_PATH = 'src/service/service-entry-generator.js';
const CALL_BRIDGE_PATH = 'src/service/request-cell-call-bridge.js';
const SUPPORT_ENVELOPE_PATH = 'docs/support-envelope.json';

// Single owner for the fixture's complete file-backed observation surface.
// Add every new readText/readJson or generated-document input here so tests
// exercise the same source graph as the production capability check.
const CHECKED_FILE_PATHS = Object.freeze([
  CAPABILITIES_PATH,
  OUTPUT_PATH,
  PORTABILITY_PATH,
  CHART_VALUES_PATH,
  PARTITIONING_ARCHITECTURE_PATH,
  REPLICATION_ARCHITECTURE_PATH,
  SNAPSHOT_CADENCE_PATH,
  PARTITION_BOUNDARY_PATH,
  MESSAGE_GROUP_CONSENSUS_PORT_PATH,
  PARTITION_CONSTRUCTOR_PATH,
  TRANSPORT_SERVER_PATH,
  RAFT_STORE_CONSTANTS_PATH,
  HTTP_AUTHENTICATOR_PATH,
  SERVICE_SOURCE_CONTRACT_PATH,
  SERVICE_ENTRY_GENERATOR_PATH,
  CALL_BRIDGE_PATH,
  SUPPORT_ENVELOPE_PATH,
]);

const EXPECTED_STATUS = Object.freeze({
  SECONDARY_INDEXES: 'partition_local_btree_supported',
  PARTITION_BACKEND: 'raft_rs_wasm',
  SNAPSHOT_ACTIVE: 'active_sqlite_partition_path',
  SNAPSHOT_PROOF: 'active_raft_rs_compaction_and_catchup_suites',
  MESSAGE_GROUP_COMPACTION: 'peer_gated_log_compaction_unqualified',
  LEARNER_PROMOTION: 'progress_proof_after_scheduling_delay',
  RAFT_PERSIST_DURABILITY: 'raft_promises_synced_before_send',
  NODE_TRANSPORT: 'plain_websocket_trusted_network_only',
  HTTP_AUTHENTICATION: 'basic_against_configured_pgwire_credentials',
  BACKUP_RESTORE_PITR: 'unsupported',
  ROLLING_UPGRADE: 'unsupported_on_0x',
  HTTP_APPLICATION_BOUNDARY: 'hono_fetch_entry_with_scoped_client',
  CANONICAL_COMPONENT_TARGET: 'service_cell_v2_zero_one_or_many_operations',
  CALL_SELECTOR: 'single_table_select_with_typed_positional_parameters',
  SHARD_PAGING: 'bounded_recoverable_page_accumulator',
  PARTIAL_VALUES: 'bounded_canonical_finite_json_v1',
  PARTIAL_KEYS: 'semantic_group_keys_with_distinct_delivery_identity',
  NESTED_CALLS: 'bounded_sequential_calls_and_explicit_fanout',
  CALLER_CANCELLATION: 'invocation_owned_with_waiter_detach',
});

const AUDIT_MARKER = Object.freeze({
  DECLARED_PARTITION_KEY_ARCH: 'declared primary/partition-key columns',
  DECLARED_PARTITION_KEY_SOURCE:
    'export function resolveDeclaredPrimaryKeyColumns(',
  NO_GLOBAL_SECONDARY_INDEX: 'no global secondary index support',
  SECONDARY_INDEX_ID: 'secondary-indexes',
  SECONDARY_INDEX_CONTRADICTION:
    'secondary-index capability contradicts the active architecture',
  RAFT_RS_SNAPSHOT_ACTIVE:
    'Automatic rs-raft partition checkpoint cadence and proof-gated log compaction are active',
  CADENCE_COMPACTION: 'compactRaftRsCommittedEntries(',
  CADENCE_CONTROL_PLANE_ALLOWLIST:
    'const COMPACTABLE_CONTROL_PLANE_PARTITION_IDS = Object.freeze(',
  CADENCE_BYTE_THRESHOLD_SOURCE: 'BYTE_THRESHOLD_BYTES: 16 * CADENCE_MIB',
  CADENCE_LIMITATION_ID: 'raft-rs-recovery-cadence',
  CADENCE_BYTE_THRESHOLD_TEXT: '16 MiB',
  BLANKET_COMPACTION_EXCLUSION:
    'control-plane partitions and message groups remain excluded from compaction',
  CADENCE_CONTRADICTION:
    'raft-rs recovery cadence declaration contradicts source thresholds or scope',
  PARTITION_RAFT_RS_CONSTRUCTOR: 'createRaftRsOperationPort(request)',
  PARTITION_NO_ALTERNATE_BACKEND:
    'there is no selection and no injected provider',
  MESSAGE_GROUP_COMPACTION_ARCH: 'threshold-triggered log compaction',
  MESSAGE_GROUP_QUALIFICATION_LIMIT_ARCH: 'not universal snapshot-install',
  MESSAGE_GROUP_COMPACTION_SOURCE:
    'const MESSAGE_GROUP_COMPACTION_DEFAULT = Object.freeze(',
  LEARNER_PROGRESS_PROOF: 'current leader\'s progress proof',
  RAFT_SYNCED_BEFORE_SENT: 'synced to disk before they are sent',
  RAFT_SYNC_SOURCE: 'SET_FULL: \'synchronous = FULL\'',
  RAFT_DURABILITY_CONTRADICTION:
    'Raft persist durability no longer matches the durable store',
  REPLICATION_CONTRADICTION:
    'replication capability fields contradict the active snapshot path',
  WEBSOCKET_SERVER: 'new WebSocketServer(serverOptions)',
  HTTPS_SERVER: 'https.createServer',
  TRANSPORT_MISMATCH:
    'node transport security status no longer matches the server composition',
  BASIC_PREFIX_SOURCE: 'const BASIC_PREFIX = \'Basic \'',
  HTTP_AUTH_MISMATCH:
    'request HTTP authentication status no longer matches its owner',
  OPERATIONS_OVERCLAIM:
    'operations status must not imply backup or upgrade guarantees',
  CALL_BOUNDS_POSITIVE: 'call execution bounds must be positive',
  SERVICE_V2_TARGET_SOURCE: 'SERVICE_CELL_V2: \'service-cell-v2\'',
  SCOPED_FETCH_GROUPED_CALL: /\blagrange:\s*Object\.freeze\(\{[^}]*\bfanOut:\s*fanOutOperation\b/u,
  BRIDGE_GROUPED_CALL: 'await executeFanOutEnvelope(validated, bridgeCall)',
  SERVICE_CONTRACT_MISMATCH:
    'service deployment and callExecution capabilities no longer match the successor contract',
});

function readText(relativePath, root = REPO_ROOT) {
  return fs.readFileSync(path.join(root, relativePath), TEXT_ENCODING);
}

function readJson(relativePath, root = REPO_ROOT) {
  return JSON.parse(readText(relativePath, root));
}

function sameValues(actual, expected) {
  return JSON.stringify([...actual].sort()) ===
    JSON.stringify([...expected].sort());
}

function addProblem(problems, condition, message) {
  if (!condition) problems.push(message);
}

function limitationById(capabilities, id) {
  return capabilities.limitations.find((limitation) => limitation.id === id) ||
    null;
}

// The Raft durability claim holds only while the architecture states it and
// the durable store still raises its persist commit to synchronous FULL.
function raftDurabilityMatchesStore(capabilities, replication, root) {
  return capabilities.replication.raftPersistDurability ===
      EXPECTED_STATUS.RAFT_PERSIST_DURABILITY &&
    replication.includes(AUDIT_MARKER.RAFT_SYNCED_BEFORE_SENT) &&
    readText(RAFT_STORE_CONSTANTS_PATH, root)
      .includes(AUDIT_MARKER.RAFT_SYNC_SOURCE);
}

function serviceContractMatchesSource(capabilities, root) {
  const sourceContract = readText(SERVICE_SOURCE_CONTRACT_PATH, root);
  const deployment = capabilities.deployment;
  const call = capabilities.callExecution;
  return sourceContract.includes(AUDIT_MARKER.SERVICE_V2_TARGET_SOURCE) &&
    AUDIT_MARKER.SCOPED_FETCH_GROUPED_CALL.test(readText(SERVICE_ENTRY_GENERATOR_PATH, root)) &&
    readText(CALL_BRIDGE_PATH, root).includes(AUDIT_MARKER.BRIDGE_GROUPED_CALL) &&
    deployment.httpApplicationBoundary ===
      EXPECTED_STATUS.HTTP_APPLICATION_BOUNDARY &&
    deployment.canonicalComponentTarget ===
      EXPECTED_STATUS.CANONICAL_COMPONENT_TARGET &&
    call.selector === EXPECTED_STATUS.CALL_SELECTOR &&
    call.shardPaging === EXPECTED_STATUS.SHARD_PAGING &&
    call.partialValues === EXPECTED_STATUS.PARTIAL_VALUES &&
    call.partialKeys === EXPECTED_STATUS.PARTIAL_KEYS &&
    call.nestedCallsPerRequest === EXPECTED_STATUS.NESTED_CALLS &&
    call.callerCancellation === EXPECTED_STATUS.CALLER_CANCELLATION &&
    call.directCallCallerIdempotencyKey === true;
}

function checkListenerAndProbeContracts(capabilities, root, problems) {
  const listeners = capabilities.listeners;
  addProblem(problems,
    listeners.rest.defaultPort === LISTENER_PORT_DEFAULT.REST_API,
    'REST default does not match listener-port owner');
  addProblem(problems,
    listeners.adminWebSocket.defaultPort ===
      LISTENER_PORT_DEFAULT.ADMIN_WEBSOCKET,
    'admin WebSocket default does not match listener-port owner');
  addProblem(problems,
    listeners.transportWebSocket.defaultPort ===
      LISTENER_PORT_DEFAULT.TRANSPORT_WEBSOCKET,
    'transport WebSocket default does not match listener-port owner');
  addProblem(problems,
    listeners.rest.environmentVariable === LISTENER_PORT_ENV.REST_API &&
      listeners.adminWebSocket.environmentVariable ===
        LISTENER_PORT_ENV.ADMIN_WEBSOCKET &&
      listeners.transportWebSocket.environmentVariable ===
        LISTENER_PORT_ENV.TRANSPORT_WEBSOCKET,
    'listener environment variables do not match listener-port owner');

  const probes = capabilities.probes;
  addProblem(problems,
    probes.liveness === BOOTSTRAP_API_ROUTE.LIVEZ &&
      probes.startup === BOOTSTRAP_API_ROUTE.STARTUPZ &&
      probes.readiness === BOOTSTRAP_API_ROUTE.READYZ &&
      probes.compatibility === BOOTSTRAP_API_ROUTE.HEALTH,
    'probe endpoints do not match bootstrap API route owner');

  const chartValues = readText(CHART_VALUES_PATH, root);
  addProblem(problems,
    chartValues.includes(`path: ${probes.liveness}`) &&
      chartValues.includes(`path: ${probes.readiness}`),
    'Helm probe defaults do not match the canonical capability contract');
}

function checkPartitionRoutingContracts(capabilities, root, problems) {
  const partitioning = readText(PARTITIONING_ARCHITECTURE_PATH, root);
  const partitionBoundary = readText(PARTITION_BOUNDARY_PATH, root);
  addProblem(problems,
    partitioning.includes(AUDIT_MARKER.DECLARED_PARTITION_KEY_ARCH) &&
      partitionBoundary.includes(AUDIT_MARKER.DECLARED_PARTITION_KEY_SOURCE) &&
      partitioning.includes(AUDIT_MARKER.NO_GLOBAL_SECONDARY_INDEX),
    'partition-routing limitations lost their current architecture evidence');
  addProblem(problems,
    capabilities.dataAndQueries.secondaryIndexes ===
      EXPECTED_STATUS.SECONDARY_INDEXES &&
      limitationById(capabilities, AUDIT_MARKER.SECONDARY_INDEX_ID) !== null,
    AUDIT_MARKER.SECONDARY_INDEX_CONTRADICTION);
}

function snapshotStatusesMatch(capabilities) {
  const active = EXPECTED_STATUS.SNAPSHOT_ACTIVE;
  const rep = capabilities.replication;
  return rep.partitionConsensusBackend === EXPECTED_STATUS.PARTITION_BACKEND &&
    rep.snapshotCheckpointCreation === active &&
    rep.snapshotTransferInstall === active &&
    rep.physicalLogCompaction === active &&
    rep.automaticSnapshotCadence === active &&
    rep.integratedReplicaRecovery === active &&
    capabilities.evidence.sqliteSnapshotLiveRebuild ===
      EXPECTED_STATUS.SNAPSHOT_PROOF &&
    rep.messageGroupLogCompaction === EXPECTED_STATUS.MESSAGE_GROUP_COMPACTION &&
    rep.learnerPromotion === EXPECTED_STATUS.LEARNER_PROMOTION;
}

function checkRecoveryCadenceContract(capabilities, cadence, problems) {
  const cadenceLimitation = limitationById(
    capabilities, AUDIT_MARKER.CADENCE_LIMITATION_ID,
  );
  const expectedEntries =
    DEFAULT_CONFIG.raft.snapshotThreshold.toLocaleString(EN_US_LOCALE);
  addProblem(problems,
    cadence.includes(AUDIT_MARKER.CADENCE_BYTE_THRESHOLD_SOURCE) &&
      cadenceLimitation !== null &&
      cadenceLimitation.summary.includes(expectedEntries) &&
      cadenceLimitation.summary.includes(AUDIT_MARKER.CADENCE_BYTE_THRESHOLD_TEXT) &&
      !cadenceLimitation.summary.toLowerCase().includes(
        AUDIT_MARKER.BLANKET_COMPACTION_EXCLUSION,
      ),
    AUDIT_MARKER.CADENCE_CONTRADICTION);
}

function checkReplicationContracts(capabilities, root, problems) {
  const replication = readText(REPLICATION_ARCHITECTURE_PATH, root);
  const messageGroupPort = readText(MESSAGE_GROUP_CONSENSUS_PORT_PATH, root);
  const cadence = readText(SNAPSHOT_CADENCE_PATH, root);
  const partitionConstructor = readText(PARTITION_CONSTRUCTOR_PATH, root);

  addProblem(problems,
    replication.includes(AUDIT_MARKER.RAFT_RS_SNAPSHOT_ACTIVE) &&
      replication.includes(AUDIT_MARKER.MESSAGE_GROUP_COMPACTION_ARCH) &&
      replication.includes(
        AUDIT_MARKER.MESSAGE_GROUP_QUALIFICATION_LIMIT_ARCH,
      ) &&
      replication.includes(AUDIT_MARKER.LEARNER_PROGRESS_PROOF),
    'replication limitations lost their current architecture evidence');

  addProblem(problems,
    partitionConstructor.includes(AUDIT_MARKER.PARTITION_RAFT_RS_CONSTRUCTOR) &&
      partitionConstructor.includes(
        AUDIT_MARKER.PARTITION_NO_ALTERNATE_BACKEND,
      ) &&
      cadence.includes(AUDIT_MARKER.CADENCE_COMPACTION) &&
      cadence.includes(AUDIT_MARKER.CADENCE_CONTROL_PLANE_ALLOWLIST) &&
      messageGroupPort.includes(AUDIT_MARKER.MESSAGE_GROUP_COMPACTION_SOURCE) &&
      snapshotStatusesMatch(capabilities),
    AUDIT_MARKER.REPLICATION_CONTRADICTION);

  checkRecoveryCadenceContract(capabilities, cadence, problems);

  addProblem(problems,
    raftDurabilityMatchesStore(capabilities, replication, root),
    AUDIT_MARKER.RAFT_DURABILITY_CONTRADICTION);
}

function checkSecurityAndOperationContracts(capabilities, root, problems) {
  const transportServer = readText(TRANSPORT_SERVER_PATH, root);
  addProblem(problems,
    transportServer.includes(AUDIT_MARKER.WEBSOCKET_SERVER) &&
      !transportServer.includes(AUDIT_MARKER.HTTPS_SERVER) &&
      capabilities.security.nodeTransport === EXPECTED_STATUS.NODE_TRANSPORT,
    AUDIT_MARKER.TRANSPORT_MISMATCH);

  const httpAuthenticator = readText(HTTP_AUTHENTICATOR_PATH, root);
  addProblem(problems,
    httpAuthenticator.includes(AUDIT_MARKER.BASIC_PREFIX_SOURCE) &&
      capabilities.security.requestHttpAuthentication ===
        EXPECTED_STATUS.HTTP_AUTHENTICATION,
    AUDIT_MARKER.HTTP_AUTH_MISMATCH);

  addProblem(problems,
    capabilities.operations.backupRestorePitr ===
      EXPECTED_STATUS.BACKUP_RESTORE_PITR &&
      capabilities.operations.rollingUpgradeContract ===
        EXPECTED_STATUS.ROLLING_UPGRADE,
    AUDIT_MARKER.OPERATIONS_OVERCLAIM);

  addProblem(problems,
    capabilities.callExecution.defaultShardRowBound > 0 &&
      capabilities.callExecution.defaultEmitBound > 0 &&
      capabilities.callExecution.defaultPartialEntryBound > 0 &&
      capabilities.callExecution.defaultConcurrentShardRuns > 0,
    AUDIT_MARKER.CALL_BOUNDS_POSITIVE);
  addProblem(problems,
    serviceContractMatchesSource(capabilities, root),
    AUDIT_MARKER.SERVICE_CONTRACT_MISMATCH);
}

function checkCurrentCapabilities(root = REPO_ROOT) {
  const capabilities = readJson(CAPABILITIES_PATH, root);
  const problems = [];

  addProblem(
    problems,
    capabilities.schemaVersion === EXPECTED_SCHEMA_VERSION,
    `current capabilities schemaVersion must be ${EXPECTED_SCHEMA_VERSION}`,
  );
  checkListenerAndProbeContracts(capabilities, root, problems);

  addProblem(problems,
    capabilities.operations.storageAdmissionDefault ===
      DEFAULT_CONFIG.rebalancer.storageAdmissionMode,
    'storage admission default does not match configuration owner');
  addProblem(problems,
    capabilities.dataAndQueries.defaultReplicaCount ===
      DEFAULT_CONFIG.partition.defaultReplicaCount,
    DEFAULT_REPLICA_COUNT_MISMATCH);
  addProblem(problems,
    sameValues(
      capabilities.postgresWire.authenticationModes,
      ALLOWED_AUTH_MODES,
    ),
    'PostgreSQL authentication modes do not match descriptor owner');
  addProblem(problems,
    sameValues(capabilities.postgresWire.tlsModes, ALLOWED_TLS_MODES),
    'PostgreSQL TLS modes do not match descriptor owner');

  for (const statement of capabilities.deployment.lifecycleSql) {
    const classification = classifyServiceLifecycleSql(statement);
    addProblem(
      problems,
      classification.kind === SERVICE_LIFECYCLE_SQL_CLASSIFICATION.LIFECYCLE,
      `lifecycle statement is not recognized by the SQL owner: ${statement}`,
    );
  }

  checkPartitionRoutingContracts(capabilities, root, problems);
  checkReplicationContracts(capabilities, root, problems);
  checkSecurityAndOperationContracts(capabilities, root, problems);

  const supportEnvelope = readJson(SUPPORT_ENVELOPE_PATH, root);
  const envelopeValidation = validateSupportEnvelopePolicy(supportEnvelope);
  addProblem(
    problems,
    envelopeValidation.valid,
    `support envelope policy is invalid (${envelopeValidation.reasonCode})`,
  );

  const expectedDocument = generate(root);
  addProblem(problems,
    !expectedDocument.toLowerCase().includes(
      AUDIT_MARKER.BLANKET_COMPACTION_EXCLUSION,
    ),
    AUDIT_MARKER.CADENCE_CONTRADICTION);
  const currentDocument = readText(OUTPUT_PATH, root);
  addProblem(problems, currentDocument === expectedDocument,
    `${OUTPUT_PATH} is stale`);

  return {valid: problems.length === 0, problems};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = checkCurrentCapabilities();
  if (!result.valid) {
    for (const problem of result.problems) {
      process.stderr.write(`current capability violation: ${problem}\n`);
    }
    process.exitCode = 1;
  } else {
    process.stdout.write('current capabilities: valid\n');
  }
}

export {CHECKED_FILE_PATHS, checkCurrentCapabilities};
