/**
 * Canonical configuration registry for all 14 comparative benchmark
 * configurations across Scenario A and Scenario B.
 *
 * Separates:
 * 1. Exact configuration/target identity (`targetId`)
 * 2. Engine and protocol family (`engineFamily`, `protocolFamily`, `systemId`)
 * 3. Execution mode (`executionMode`: app coordinator vs server function/procedure
 *    vs colocated compute/service)
 * 4. Truthful replication and availability semantics (`replicationContract`)
 * 5. Topology and resource roles (`topology`, `resourceAccounting`, separating
 *    architecture-native and matched-total-budget views, counting mandatory
 *    application coordinators, database/control processes, and caches while
 *    keeping the common load generator outside the product budget)
 * 6. Deployment and workload adapter identifiers (`adapters`)
 * 7. Supported experimental phases (`supportedPhases`)
 */
import {COMPARISON_VIEW} from './comparative-system-budget.js';
import {
  arrayFilter,
  arrayFind,
  arrayIncludes,
  arrayMap,
  objectFreeze,
  stringTrim,
} from './real-product-captured-intrinsics.js';

const arrayReduce = Function.call.bind(Array.prototype.reduce);
const objectValues = Object.values;

const SCENARIO_B_TARGET_ID = objectFreeze({
  LAGRANGE_3NODE: 'lagrange',
  LAGRANGE_5NODE_RF3: 'lagrange-5node-rf3',
  LAGRANGE_7NODE_RF3: 'lagrange-7node-rf3',
  TIDB_TIKV: 'tidb-tikv',
  TIDB_TIKV_7VM_RF3: 'tidb-tikv-7vm-rf3',
  PG_SINGLE_PRIMARY: 'pg-single-primary',
  PG_SYNC_STANDBY_HA: 'pg-patroni-sync-ha-rf3',
  PG_PLPGSQL_SINGLE_PRIMARY: 'pg-plpgsql-single-primary',
  PG_PLPGSQL_SYNC_STANDBY_HA: 'pg-plpgsql-sync-ha-rf3',
  CITUS_SQL_SERVICE: 'citus-sql-service',
  CITUS_DISTRIBUTED_FUNCTION: 'citus-distributed-function',
  YUGABYTEDB_YSQL_RF3: 'yugabytedb-ysql-rf3',
  YUGABYTEDB_STORED_PROC: 'yugabytedb-stored-proc',
  IGNITE3_COLOCATED_COMPUTE: 'ignite3-colocated-compute',
  PG_VALKEY_SYNC_WRITE_THROUGH: 'pg-valkey-sync-write-through',
  PG_VALKEY_ASYNC_STREAM: 'pg-valkey-async-stream',
});

const SCENARIO_B_ENGINE_FAMILY = objectFreeze({
  LAGRANGE: 'lagrange',
  TIDB_TIKV: 'tidb-tikv',
  POSTGRESQL: 'postgresql',
  CITUS: 'citus',
  YUGABYTEDB: 'yugabytedb',
  IGNITE3: 'ignite3',
  POSTGRESQL_VALKEY: 'postgresql-valkey',
});

const SCENARIO_B_PROTOCOL_FAMILY = objectFreeze({
  LAGRANGE_SERVICE_AND_PGWIRE: 'lagrange-service-and-pgwire',
  MYSQL_WIRE: 'mysql-wire',
  POSTGRESQL_WIRE: 'postgresql-wire',
  IGNITE3_COMPUTE_AND_SQL: 'ignite3-compute-and-sql',
  POSTGRESQL_WIRE_AND_VALKEY_RESP: 'postgresql-wire-and-valkey-resp',
});

const SCENARIO_B_EXECUTION_MODE = objectFreeze({
  COLOCATED_COMPUTE_SERVICE: 'colocated-compute-service',
  APP_COORDINATOR: 'app-coordinator',
  SERVER_FUNCTION_OR_PROCEDURE: 'server-function-or-procedure',
});

const SCENARIO_B_EXPERIMENT_PHASE = objectFreeze({
  STEADY_STATE_BASELINE: 'steady-state-baseline',
  WORKING_SET_PROFILES: 'working-set-profiles',
  LATENCY_GROUP_IMPAIRMENT: 'latency-group-topology-impairment',
  LIVE_MOVEMENT: 'live-movement',
});

const SCENARIO_B_ROLE_CATEGORY = objectFreeze({
  DATABASE_STORAGE: 'database-storage',
  DATABASE_CONTROL: 'database-control',
  SQL_COORDINATOR: 'sql-coordinator',
  APPLICATION_COORDINATOR: 'application-coordinator',
  FEATURE_CACHE: 'feature-cache',
  COLOCATED_SERVICE_RUNTIME: 'colocated-service-runtime',
});

const PG_SYNC_STREAMING_LABEL =
  'PostgreSQL 17 (primary + 2 streaming standbys, synchronous_standby_names)';

const DEFAULT_VM_SPEC = objectFreeze({
  machineType: 'n2-standard-4',
  vcpuPerVm: 4,
  memoryGbPerVm: 16,
});

const DEFAULT_DISK_SPEC = objectFreeze({
  type: 'pd-ssd',
  sizeGbPerDisk: 100,
  provisionedIopsPerDisk: 3000,
  provisionedThroughputMbPerSecPerDisk: 120,
});

function buildRoleEntry(role, category, count, hasPersistentDisk = true) {
  return objectFreeze({role, category, count, hasPersistentDisk, countedInProductBudget: true});
}

function buildPhases(latencyGroupImpairment = true, liveMovement = true) {
  return objectFreeze({
    [SCENARIO_B_EXPERIMENT_PHASE.STEADY_STATE_BASELINE]: true,
    [SCENARIO_B_EXPERIMENT_PHASE.WORKING_SET_PROFILES]: true,
    [SCENARIO_B_EXPERIMENT_PHASE.LATENCY_GROUP_IMPAIRMENT]: latencyGroupImpairment,
    [SCENARIO_B_EXPERIMENT_PHASE.LIVE_MOVEMENT]: liveMovement,
  });
}

function buildAdapters({
  deployerId, workloadAdapterId, scenarioAAdapterId,
  requiresCompiledServiceInstall = false, requiresServerProcedureInstall = false,
  requiresColocatedJobDeployment = false, requiresCachePreloadVerification = false,
}) {
  return objectFreeze({
    deployerId, workloadAdapterId, scenarioAAdapterId,
    requiresCompiledServiceInstall, requiresServerProcedureInstall,
    requiresColocatedJobDeployment, requiresCachePreloadVerification,
  });
}

function summarizeResourceRoles(mandatoryRoles, matchedVmBudgetCount = 5) {
  const nativeVmCount = arrayReduce(mandatoryRoles, (sum, entry) => sum + entry.count, 0);
  const nativeDiskCount = arrayReduce(
    arrayFilter(mandatoryRoles, (entry) => entry.hasPersistentDisk),
    (sum, entry) => sum + entry.count,
    0,
  );
  const hasAppCoordinator = Boolean(arrayFind(
    mandatoryRoles, (entry) => entry.category === SCENARIO_B_ROLE_CATEGORY.APPLICATION_COORDINATOR,
  ));
  const hasFeatureCache = Boolean(arrayFind(
    mandatoryRoles, (entry) => entry.category === SCENARIO_B_ROLE_CATEGORY.FEATURE_CACHE,
  ));
  return objectFreeze({
    loadGeneratorExcluded: true,
    includesMandatoryAppCoordinator: hasAppCoordinator,
    includesMandatoryFeatureCache: hasFeatureCache,
    mandatoryRoles: objectFreeze(mandatoryRoles),
    views: objectFreeze({
      [COMPARISON_VIEW.ARCHITECTURE_NATIVE]: objectFreeze({
        view: COMPARISON_VIEW.ARCHITECTURE_NATIVE,
        loadGeneratorExcluded: true,
        totalProductContainers: nativeVmCount,
        totalPersistentVolumes: nativeDiskCount,
        totalVcpu: nativeVmCount * DEFAULT_VM_SPEC.vcpuPerVm,
        totalMemoryGb: nativeVmCount * DEFAULT_VM_SPEC.memoryGbPerVm,
        totalDiskCapacityGb: nativeDiskCount * DEFAULT_DISK_SPEC.sizeGbPerDisk,
      }),
      [COMPARISON_VIEW.MATCHED_TOTAL_BUDGET]: objectFreeze({
        view: COMPARISON_VIEW.MATCHED_TOTAL_BUDGET,
        loadGeneratorExcluded: true,
        matchedVmCount: matchedVmBudgetCount,
        totalVcpu: matchedVmBudgetCount * DEFAULT_VM_SPEC.vcpuPerVm,
        totalMemoryGb: matchedVmBudgetCount * DEFAULT_VM_SPEC.memoryGbPerVm,
        totalDiskCapacityGb: matchedVmBudgetCount * DEFAULT_DISK_SPEC.sizeGbPerDisk,
      }),
    }),
  });
}

function buildConfigEntry(spec) {
  return objectFreeze({
    targetId: spec.targetId, configurationId: spec.targetId,
    label: spec.label, advertisedLabel: spec.advertisedLabel,
    engineFamily: spec.engineFamily, protocolFamily: spec.protocolFamily,
    systemId: spec.systemId, executionMode: spec.executionMode,
    minDistinctHosts: spec.minDistinctHosts, dataHostCount: spec.dataHostCount,
    replicationContract: objectFreeze(spec.replicationContract),
    topology: objectFreeze(spec.topology),
    resourceAccounting: summarizeResourceRoles(spec.mandatoryRoles, spec.matchedVmBudgetCount ?? 5),
    adapters: spec.adapters, supportedPhases: spec.supportedPhases,
  });
}

const RAW_CONFIGURATIONS = [
  {
    targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
    label: 'Lagrange 0.4.2 (3 nodes, RF=3 colocated WASI risk services)',
    advertisedLabel: 'Lagrange',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.LAGRANGE,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.LAGRANGE_SERVICE_AND_PGWIRE,
    systemId: 'lagrange',
    executionMode: SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE,
    minDistinctHosts: 3, dataHostCount: 3,
    replicationContract: {
      deployedBehavior: '3 Lagrange nodes with RF=3 partition Raft quorum and colocated services',
      replicationModel: 'raft-partition-quorum-rf3', configuredReplicationFactor: 3,
      quorumDurableCommits: true, haManager: 'lagrange-control-plane',
      claimsPatroni: false, requiresShardReplicationVerification: true,
    },
    topology: {
      description: '3 Lagrange runtime/storage nodes with colocated WASM services and PG wire',
      nodeCount: 3, coordinatorPlacement: 'colocated-lagrange',
      clientPath: 'direct-to-service-and-pgwire',
    },
    mandatoryRoles: [
      buildRoleEntry('lagrange-node', SCENARIO_B_ROLE_CATEGORY.COLOCATED_SERVICE_RUNTIME, 3, true),
    ],
    adapters: buildAdapters({
      deployerId: 'lagrange-3node-deployer',
      workloadAdapterId: 'lagrange-colocated-wasm-risk-service-adapter',
      scenarioAAdapterId: 'lagrange-public-pgwire-oltp-adapter',
      requiresCompiledServiceInstall: true,
    }),
    supportedPhases: buildPhases(true, true),
  },
  {
    targetId: SCENARIO_B_TARGET_ID.LAGRANGE_5NODE_RF3,
    label: 'Lagrange 0.4.2 (5 nodes, RF=3 configured, colocated WASI risk services)',
    advertisedLabel: 'Lagrange (5-Node RF=3)',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.LAGRANGE,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.LAGRANGE_SERVICE_AND_PGWIRE,
    systemId: 'lagrange',
    executionMode: SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE,
    minDistinctHosts: 5, dataHostCount: 5,
    replicationContract: {
      deployedBehavior: '5 Lagrange nodes with RF=3 partition Raft quorum (60% replica coverage)',
      replicationModel: 'raft-partition-quorum-rf3-5node', configuredReplicationFactor: 3,
      quorumDurableCommits: true, haManager: 'lagrange-control-plane',
      claimsPatroni: false, requiresShardReplicationVerification: true,
    },
    topology: {
      description: '5 Lagrange runtime/storage nodes across 3 latency islands under RF=3',
      nodeCount: 5, coordinatorPlacement: 'colocated-lagrange',
      clientPath: 'direct-to-service-and-pgwire',
    },
    mandatoryRoles: [
      buildRoleEntry('lagrange-node', SCENARIO_B_ROLE_CATEGORY.COLOCATED_SERVICE_RUNTIME, 5, true),
    ],
    adapters: buildAdapters({
      deployerId: 'lagrange-5node-rf3-deployer',
      workloadAdapterId: 'lagrange-colocated-wasm-risk-service-adapter',
      scenarioAAdapterId: 'lagrange-public-pgwire-oltp-adapter',
      requiresCompiledServiceInstall: true,
    }),
    supportedPhases: buildPhases(true, true),
  },
  {
    targetId: SCENARIO_B_TARGET_ID.TIDB_TIKV,
    label: 'TiDB + TiKV v8.5.8 (1 PD + 3 TiKV stores + TiDB SQL + App Coordinator)',
    advertisedLabel: 'TiDB + TiKV',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.TIDB_TIKV,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.MYSQL_WIRE,
    systemId: 'tidb-tikv',
    executionMode: SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR,
    minDistinctHosts: 3, dataHostCount: 3,
    replicationContract: {
      deployedBehavior: '1 PD + 3 TiKV stores with RF=3 Raft regions + TiDB stateless SQL',
      replicationModel: 'tikv-raft-region-rf3', configuredReplicationFactor: 3,
      quorumDurableCommits: true, haManager: 'pd',
      claimsPatroni: false, requiresShardReplicationVerification: true,
    },
    topology: {
      description: '1 PD + 3 TiKV stores + 1 TiDB server + external application coordinator',
      nodeCount: 3, coordinatorPlacement: 'distributed-island-tidb-coordinators',
      clientPath: 'app-coordinator-to-tidb',
    },
    mandatoryRoles: [
      buildRoleEntry('pd', SCENARIO_B_ROLE_CATEGORY.DATABASE_CONTROL, 1, true),
      buildRoleEntry('tikv', SCENARIO_B_ROLE_CATEGORY.DATABASE_STORAGE, 3, true),
      buildRoleEntry('tidb', SCENARIO_B_ROLE_CATEGORY.SQL_COORDINATOR, 1, false),
      buildRoleEntry(
        'app-risk-coordinator', SCENARIO_B_ROLE_CATEGORY.APPLICATION_COORDINATOR, 1, false,
      ),
    ],
    adapters: buildAdapters({
      deployerId: 'tidb-tikv-rf3-deployer',
      workloadAdapterId: 'tidb-sql-pushdown-app-coordinator-adapter',
      scenarioAAdapterId: 'tidb-mysql2-oltp-adapter',
    }),
    supportedPhases: buildPhases(true, true),
  },
  {
    targetId: SCENARIO_B_TARGET_ID.PG_SINGLE_PRIMARY,
    label: 'PostgreSQL 17 (single primary + App Coordinator)',
    advertisedLabel: 'PostgreSQL 17 (Single Primary + App Service)',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.POSTGRESQL,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.POSTGRESQL_WIRE,
    systemId: 'postgresql',
    executionMode: SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR,
    minDistinctHosts: 1, dataHostCount: 1,
    replicationContract: {
      deployedBehavior: 'Single PostgreSQL 17 primary with local WAL fsync, no standby replicas',
      replicationModel: 'single-primary-unreplicated', configuredReplicationFactor: 1,
      quorumDurableCommits: false, haManager: null,
      claimsPatroni: false, requiresShardReplicationVerification: false,
    },
    topology: {
      description: 'single PostgreSQL 17 primary + external application coordinator',
      nodeCount: 1, coordinatorPlacement: 'external-app-coordinator',
      clientPath: 'app-coordinator-to-primary',
    },
    mandatoryRoles: [
      buildRoleEntry('postgres-primary', SCENARIO_B_ROLE_CATEGORY.DATABASE_STORAGE, 1, true),
      buildRoleEntry(
        'app-risk-coordinator', SCENARIO_B_ROLE_CATEGORY.APPLICATION_COORDINATOR, 1, false,
      ),
    ],
    adapters: buildAdapters({
      deployerId: 'postgres-single-primary-deployer',
      workloadAdapterId: 'postgres-sql-pushdown-app-coordinator-adapter',
      scenarioAAdapterId: 'postgresql-pgwire-native-for-update',
    }),
    supportedPhases: buildPhases(false, false),
  },
  {
    targetId: SCENARIO_B_TARGET_ID.PG_SYNC_STANDBY_HA,
    label: `${PG_SYNC_STREAMING_LABEL} + App Coordinator`,
    advertisedLabel: 'PostgreSQL 17 (Patroni Sync HA RF=3 + App Service)',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.POSTGRESQL,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.POSTGRESQL_WIRE,
    systemId: 'postgresql',
    executionMode: SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR,
    minDistinctHosts: 3, dataHostCount: 3,
    replicationContract: {
      deployedBehavior:
        'PostgreSQL 17 primary + 2 streaming standbys with synchronous_standby_names ' +
        'FIRST 1 (s1, s2); no Patroni or automatic failover daemon deployed',
      replicationModel: 'synchronous-streaming-replication-first-1-of-2',
      configuredReplicationFactor: 3, quorumDurableCommits: true, haManager: null,
      claimsPatroni: false, requiresShardReplicationVerification: false,
    },
    topology: {
      description: 'primary + 2 synchronous streaming standbys + external app coordinator',
      nodeCount: 3, coordinatorPlacement: 'external-app-coordinator',
      clientPath: 'direct-to-primary',
    },
    mandatoryRoles: [
      buildRoleEntry('postgres-primary', SCENARIO_B_ROLE_CATEGORY.DATABASE_STORAGE, 1, true),
      buildRoleEntry('postgres-standby', SCENARIO_B_ROLE_CATEGORY.DATABASE_STORAGE, 2, true),
      buildRoleEntry(
        'app-risk-coordinator', SCENARIO_B_ROLE_CATEGORY.APPLICATION_COORDINATOR, 1, false,
      ),
    ],
    adapters: buildAdapters({
      deployerId: 'postgres-sync-streaming-standbys-deployer',
      workloadAdapterId: 'postgres-sql-pushdown-app-coordinator-adapter',
      scenarioAAdapterId: 'postgresql-pgwire-native-for-update',
    }),
    supportedPhases: buildPhases(true, false),
  },
  {
    targetId: SCENARIO_B_TARGET_ID.PG_PLPGSQL_SINGLE_PRIMARY,
    label: 'PostgreSQL 17 (single primary, PL/pgSQL server function)',
    advertisedLabel: 'PostgreSQL 17 (Single Primary + PL/pgSQL Function)',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.POSTGRESQL,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.POSTGRESQL_WIRE,
    systemId: 'postgresql',
    executionMode: SCENARIO_B_EXECUTION_MODE.SERVER_FUNCTION_OR_PROCEDURE,
    minDistinctHosts: 1, dataHostCount: 1,
    replicationContract: {
      deployedBehavior:
        'Single PostgreSQL 17 primary executing server-side PL/pgSQL risk decision function',
      replicationModel: 'single-primary-unreplicated', configuredReplicationFactor: 1,
      quorumDurableCommits: false, haManager: null,
      claimsPatroni: false, requiresShardReplicationVerification: false,
    },
    topology: {
      description: 'single PostgreSQL 17 primary with installed PL/pgSQL decision function',
      nodeCount: 1, coordinatorPlacement: 'in-database-plpgsql-function',
      clientPath: 'direct-to-primary-plpgsql',
    },
    mandatoryRoles: [
      buildRoleEntry('postgres-primary', SCENARIO_B_ROLE_CATEGORY.DATABASE_STORAGE, 1, true),
    ],
    adapters: buildAdapters({
      deployerId: 'postgres-single-primary-deployer',
      workloadAdapterId: 'postgres-plpgsql-server-function-adapter',
      scenarioAAdapterId: 'postgresql-pgwire-native-for-update',
      requiresServerProcedureInstall: true,
    }),
    supportedPhases: buildPhases(false, false),
  },
  {
    targetId: SCENARIO_B_TARGET_ID.PG_PLPGSQL_SYNC_STANDBY_HA,
    label: `${PG_SYNC_STREAMING_LABEL}, PL/pgSQL server function`,
    advertisedLabel: 'PostgreSQL 17 (Patroni Sync HA RF=3 + PL/pgSQL Function)',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.POSTGRESQL,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.POSTGRESQL_WIRE,
    systemId: 'postgresql',
    executionMode: SCENARIO_B_EXECUTION_MODE.SERVER_FUNCTION_OR_PROCEDURE,
    minDistinctHosts: 3, dataHostCount: 3,
    replicationContract: {
      deployedBehavior:
        'PostgreSQL 17 primary + 2 streaming standbys with synchronous_standby_names ' +
        'FIRST 1 (s1, s2) and server-side PL/pgSQL decision function; no Patroni deployed',
      replicationModel: 'synchronous-streaming-replication-first-1-of-2',
      configuredReplicationFactor: 3, quorumDurableCommits: true, haManager: null,
      claimsPatroni: false, requiresShardReplicationVerification: false,
    },
    topology: {
      description: 'primary + 2 synchronous streaming standbys with PL/pgSQL decision function',
      nodeCount: 3, coordinatorPlacement: 'in-database-plpgsql-function',
      clientPath: 'direct-to-primary-plpgsql',
    },
    mandatoryRoles: [
      buildRoleEntry('postgres-primary', SCENARIO_B_ROLE_CATEGORY.DATABASE_STORAGE, 1, true),
      buildRoleEntry('postgres-standby', SCENARIO_B_ROLE_CATEGORY.DATABASE_STORAGE, 2, true),
    ],
    adapters: buildAdapters({
      deployerId: 'postgres-sync-streaming-standbys-deployer',
      workloadAdapterId: 'postgres-plpgsql-server-function-adapter',
      scenarioAAdapterId: 'postgresql-pgwire-native-for-update',
      requiresServerProcedureInstall: true,
    }),
    supportedPhases: buildPhases(true, false),
  },
  {
    targetId: SCENARIO_B_TARGET_ID.CITUS_SQL_SERVICE,
    label: 'Citus 13 (1 coordinator + sharded workers + App Coordinator, verified shard layout)',
    advertisedLabel: 'Citus 13 (Sharded SQL RF=3 + App Service)',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.CITUS,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.POSTGRESQL_WIRE,
    systemId: 'citus',
    executionMode: SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR,
    minDistinctHosts: 3, dataHostCount: 3,
    replicationContract: {
      deployedBehavior:
        'Citus 13 coordinator + worker nodes with distributed hash-partitioned tables; ' +
        'shard replication factor and failover semantics verified from pg_dist_placement',
      replicationModel: 'citus-sharded-workers-verified-shard-replication',
      configuredReplicationFactor: 2, quorumDurableCommits: false,
      haManager: 'citus-metadata-coordinator', claimsPatroni: false,
      requiresShardReplicationVerification: true,
    },
    topology: {
      description: '1 Citus coordinator + 2 Citus worker nodes + external app coordinator',
      nodeCount: 3, coordinatorPlacement: 'citus-coordinator-plus-app-tier',
      clientPath: 'app-coordinator-to-citus-coordinator',
    },
    mandatoryRoles: [
      buildRoleEntry('citus-coordinator', SCENARIO_B_ROLE_CATEGORY.SQL_COORDINATOR, 1, true),
      buildRoleEntry('citus-worker', SCENARIO_B_ROLE_CATEGORY.DATABASE_STORAGE, 2, true),
      buildRoleEntry(
        'app-risk-coordinator', SCENARIO_B_ROLE_CATEGORY.APPLICATION_COORDINATOR, 1, false,
      ),
    ],
    adapters: buildAdapters({
      deployerId: 'citus-sharded-cluster-deployer',
      workloadAdapterId: 'citus-sharded-sql-app-coordinator-adapter',
      scenarioAAdapterId: 'citus-pgwire-oltp-adapter',
    }),
    supportedPhases: buildPhases(true, true),
  },
  {
    targetId: SCENARIO_B_TARGET_ID.CITUS_DISTRIBUTED_FUNCTION,
    label: 'Citus 13 (colocated distributed tables + server distributed function)',
    advertisedLabel: 'Citus 13 (Colocated Tables + Distributed Function RF=3)',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.CITUS,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.POSTGRESQL_WIRE,
    systemId: 'citus',
    executionMode: SCENARIO_B_EXECUTION_MODE.SERVER_FUNCTION_OR_PROCEDURE,
    minDistinctHosts: 3, dataHostCount: 3,
    replicationContract: {
      deployedBehavior:
        'Citus 13 coordinator + worker nodes with colocated distributed tables and ' +
        'create_distributed_function; shard placement verified from pg_dist_placement',
      replicationModel: 'citus-sharded-workers-verified-shard-replication',
      configuredReplicationFactor: 2, quorumDurableCommits: false,
      haManager: 'citus-metadata-coordinator', claimsPatroni: false,
      requiresShardReplicationVerification: true,
    },
    topology: {
      description: '1 Citus coordinator + 2 Citus worker nodes with distributed PL/pgSQL function',
      nodeCount: 3, coordinatorPlacement: 'citus-distributed-function',
      clientPath: 'direct-to-citus-coordinator-udf',
    },
    mandatoryRoles: [
      buildRoleEntry('citus-coordinator', SCENARIO_B_ROLE_CATEGORY.SQL_COORDINATOR, 1, true),
      buildRoleEntry('citus-worker', SCENARIO_B_ROLE_CATEGORY.DATABASE_STORAGE, 2, true),
    ],
    adapters: buildAdapters({
      deployerId: 'citus-sharded-cluster-deployer',
      workloadAdapterId: 'citus-distributed-function-adapter',
      scenarioAAdapterId: 'citus-pgwire-oltp-adapter',
      requiresServerProcedureInstall: true,
    }),
    supportedPhases: buildPhases(true, true),
  },
  {
    targetId: SCENARIO_B_TARGET_ID.YUGABYTEDB_YSQL_RF3,
    label: 'YugabyteDB 2024.2 (3-node YSQL RF=3 + App Coordinator)',
    advertisedLabel: 'YugabyteDB 2024.2 (YSQL RF=3 + App Service)',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.YUGABYTEDB,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.POSTGRESQL_WIRE,
    systemId: 'yugabytedb',
    executionMode: SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR,
    minDistinctHosts: 3,
    dataHostCount: 3,
    replicationContract: {
      deployedBehavior: '3 YugabyteDB nodes (YB-Master + YB-TServer) with DocDB Raft RF=3',
      replicationModel: 'yugabyte-docdb-raft-rf3',
      configuredReplicationFactor: 3,
      quorumDurableCommits: true,
      haManager: 'yb-master',
      claimsPatroni: false,
      requiresShardReplicationVerification: true,
    },
    topology: {
      description: '3 YugabyteDB nodes (master + tserver) + external application coordinator',
      nodeCount: 3,
      coordinatorPlacement: 'external-app-coordinator',
      clientPath: 'app-coordinator-to-ysql',
    },
    mandatoryRoles: [
      buildRoleEntry('yugabyted-node', SCENARIO_B_ROLE_CATEGORY.DATABASE_STORAGE, 3, true),
      buildRoleEntry(
        'app-risk-coordinator', SCENARIO_B_ROLE_CATEGORY.APPLICATION_COORDINATOR, 1, false,
      ),
    ],
    adapters: buildAdapters({
      deployerId: 'yugabytedb-rf3-deployer',
      workloadAdapterId: 'yugabytedb-ysql-app-coordinator-adapter',
      scenarioAAdapterId: 'yugabytedb-ysql-oltp-adapter',
    }),
    supportedPhases: buildPhases(true, true),
  },
  {
    targetId: SCENARIO_B_TARGET_ID.YUGABYTEDB_STORED_PROC,
    label: 'YugabyteDB 2024.2 (3-node YSQL RF=3, server stored function/procedure)',
    advertisedLabel: 'YugabyteDB 2024.2 (YSQL Stored Procedure RF=3)',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.YUGABYTEDB,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.POSTGRESQL_WIRE,
    systemId: 'yugabytedb',
    executionMode: SCENARIO_B_EXECUTION_MODE.SERVER_FUNCTION_OR_PROCEDURE,
    minDistinctHosts: 3,
    dataHostCount: 3,
    replicationContract: {
      deployedBehavior:
        '3 YugabyteDB nodes (YB-Master + YB-TServer) with DocDB Raft RF=3 and YSQL stored function',
      replicationModel: 'yugabyte-docdb-raft-rf3',
      configuredReplicationFactor: 3,
      quorumDurableCommits: true,
      haManager: 'yb-master',
      claimsPatroni: false,
      requiresShardReplicationVerification: true,
    },
    topology: {
      description: '3 YugabyteDB nodes (master + tserver) executing YSQL stored function',
      nodeCount: 3,
      coordinatorPlacement: 'in-database-ysql-procedure',
      clientPath: 'direct-to-ysql-procedure',
    },
    mandatoryRoles: [
      buildRoleEntry('yugabyted-node', SCENARIO_B_ROLE_CATEGORY.DATABASE_STORAGE, 3, true),
    ],
    adapters: buildAdapters({
      deployerId: 'yugabytedb-rf3-deployer',
      workloadAdapterId: 'yugabytedb-stored-procedure-adapter',
      scenarioAAdapterId: 'yugabytedb-ysql-oltp-adapter',
      requiresServerProcedureInstall: true,
    }),
    supportedPhases: buildPhases(true, true),
  },
  {
    targetId: SCENARIO_B_TARGET_ID.IGNITE3_COLOCATED_COMPUTE,
    label: 'Apache Ignite 3 (3-node distribution zone RF=3, JobTarget.colocated compute)',
    advertisedLabel: 'Apache Ignite 3 (JobTarget.colocated RF=3)',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.IGNITE3,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.IGNITE3_COMPUTE_AND_SQL,
    systemId: 'ignite3',
    executionMode: SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE,
    minDistinctHosts: 3,
    dataHostCount: 3,
    replicationContract: {
      deployedBehavior:
        '3 Apache Ignite 3 nodes with RF=3 distribution zone and partition-targeted compute job',
      replicationModel: 'ignite3-raft-zone-replicas-rf3',
      configuredReplicationFactor: 3,
      quorumDurableCommits: true,
      haManager: 'ignite-meta-storage',
      claimsPatroni: false,
      requiresShardReplicationVerification: true,
    },
    topology: {
      description: '3 Apache Ignite 3 storage/compute nodes with deployed colocated risk job',
      nodeCount: 3,
      coordinatorPlacement: 'colocated-ignite3-job',
      clientPath: 'direct-to-ignite3-colocated-compute',
    },
    mandatoryRoles: [
      buildRoleEntry('ignite3-node', SCENARIO_B_ROLE_CATEGORY.COLOCATED_SERVICE_RUNTIME, 3, true),
    ],
    adapters: buildAdapters({
      deployerId: 'ignite3-rf3-deployer',
      workloadAdapterId: 'ignite3-colocated-compute-adapter',
      scenarioAAdapterId: 'ignite3-sql-oltp-adapter',
      requiresColocatedJobDeployment: true,
    }),
    supportedPhases: buildPhases(true, true),
  },
  {
    targetId: SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH,
    label: 'PostgreSQL 17 + Valkey 8 (Sync Write-Through Preload + App Coordinator)',
    advertisedLabel: 'PostgreSQL 17 + Valkey 8 (Sync Write-Through + App Service)',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.POSTGRESQL_VALKEY,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.POSTGRESQL_WIRE_AND_VALKEY_RESP,
    systemId: 'postgresql-valkey-sync',
    executionMode: SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR,
    minDistinctHosts: 2,
    dataHostCount: 2,
    replicationContract: {
      deployedBehavior:
        'PostgreSQL 17 primary + Valkey 8 feature cache populated via synchronous ' +
        'write-through preload, verified against PostgreSQL source before measurement',
      replicationModel: 'single-primary-plus-valkey-sync-write-through',
      configuredReplicationFactor: 1,
      quorumDurableCommits: false,
      haManager: null,
      claimsPatroni: false,
      requiresShardReplicationVerification: false,
    },
    topology: {
      description: '1 PostgreSQL 17 primary + 1 Valkey 8 server + external app coordinator',
      nodeCount: 2,
      coordinatorPlacement: 'external-app-coordinator',
      clientPath: 'app-coordinator-to-valkey-and-postgres',
    },
    mandatoryRoles: [
      buildRoleEntry('postgres-primary', SCENARIO_B_ROLE_CATEGORY.DATABASE_STORAGE, 1, true),
      buildRoleEntry('valkey-cache', SCENARIO_B_ROLE_CATEGORY.FEATURE_CACHE, 1, true),
      buildRoleEntry(
        'app-risk-coordinator', SCENARIO_B_ROLE_CATEGORY.APPLICATION_COORDINATOR, 1, false,
      ),
    ],
    adapters: buildAdapters({
      deployerId: 'postgres-valkey-sync-deployer',
      workloadAdapterId: 'postgres-valkey-sync-app-coordinator-adapter',
      scenarioAAdapterId: 'postgresql-pgwire-native-for-update',
      requiresCachePreloadVerification: true,
    }),
    supportedPhases: buildPhases(true, false),
  },
  {
    targetId: SCENARIO_B_TARGET_ID.PG_VALKEY_ASYNC_STREAM,
    label: 'PostgreSQL 17 + Valkey 8 (Async CDC Stream Preload + App Coordinator)',
    advertisedLabel: 'PostgreSQL 17 + Valkey 8 (Async CDC Stream + App Service)',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.POSTGRESQL_VALKEY,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.POSTGRESQL_WIRE_AND_VALKEY_RESP,
    systemId: 'postgresql-valkey-async',
    executionMode: SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR,
    minDistinctHosts: 2,
    dataHostCount: 2,
    replicationContract: {
      deployedBehavior:
        'PostgreSQL 17 primary + Valkey 8 feature cache populated via asynchronous CDC stream ' +
        'preload and verified settled before read-only Scenario B measurement',
      replicationModel: 'single-primary-plus-valkey-async-cdc-preload',
      configuredReplicationFactor: 1,
      quorumDurableCommits: false,
      haManager: null,
      claimsPatroni: false,
      requiresShardReplicationVerification: false,
    },
    topology: {
      description:
        '1 PostgreSQL 17 primary + 1 Valkey 8 server + CDC stream relay + external app coordinator',
      nodeCount: 2,
      coordinatorPlacement: 'external-app-coordinator',
      clientPath: 'app-coordinator-to-valkey-and-postgres',
    },
    mandatoryRoles: [
      buildRoleEntry('postgres-primary', SCENARIO_B_ROLE_CATEGORY.DATABASE_STORAGE, 1, true),
      buildRoleEntry('valkey-cache', SCENARIO_B_ROLE_CATEGORY.FEATURE_CACHE, 1, true),
      buildRoleEntry(
        'app-risk-coordinator', SCENARIO_B_ROLE_CATEGORY.APPLICATION_COORDINATOR, 1, false,
      ),
    ],
    adapters: buildAdapters({
      deployerId: 'postgres-valkey-async-deployer',
      workloadAdapterId: 'postgres-valkey-async-app-coordinator-adapter',
      scenarioAAdapterId: 'postgresql-pgwire-native-for-update',
      requiresCachePreloadVerification: true,
    }),
    supportedPhases: buildPhases(true, false),
  },
];

const RAW_SCALEOUT_CONFIGURATIONS = [
  {
    targetId: SCENARIO_B_TARGET_ID.LAGRANGE_7NODE_RF3,
    label: 'Lagrange 0.4.2 (7 nodes, RF=3 configured, colocated WASI risk services)',
    advertisedLabel: 'Lagrange (7-Node RF=3 Primary Research Baseline)',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.LAGRANGE,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.LAGRANGE_SERVICE_AND_PGWIRE,
    systemId: 'lagrange',
    executionMode: SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE,
    minDistinctHosts: 7,
    dataHostCount: 7,
    matchedVmBudgetCount: 7,
    replicationContract: {
      deployedBehavior:
        '7 Lagrange nodes with RF=3 partition Raft quorum (~42.9% replica coverage per partition)',
      replicationModel: 'raft-partition-quorum-rf3-7node',
      configuredReplicationFactor: 3,
      quorumDurableCommits: true,
      haManager: 'lagrange-control-plane',
      claimsPatroni: false,
      requiresShardReplicationVerification: true,
    },
    topology: {
      description:
        '7 Lagrange runtime/storage nodes with colocated WASM services and PG wire under RF=3',
      nodeCount: 7,
      coordinatorPlacement: 'colocated-lagrange',
      clientPath: 'direct-to-service-and-pgwire',
    },
    mandatoryRoles: [
      buildRoleEntry('lagrange-node', SCENARIO_B_ROLE_CATEGORY.COLOCATED_SERVICE_RUNTIME, 7, true),
    ],
    adapters: buildAdapters({
      deployerId: 'lagrange-7node-rf3-deployer',
      workloadAdapterId: 'lagrange-colocated-wasm-risk-service-adapter',
      scenarioAAdapterId: 'lagrange-public-pgwire-oltp-adapter',
      requiresCompiledServiceInstall: true,
    }),
    supportedPhases: buildPhases(true, true),
  },
  {
    targetId: SCENARIO_B_TARGET_ID.TIDB_TIKV_7VM_RF3,
    label: 'TiDB + TiKV v8.5.8 (7 VMs: 1 PD + 2 TiDB SQL + 5 TiKV stores RF=3 + App Coordinator)',
    advertisedLabel: 'TiDB + TiKV (7-VM Matched-Budget RF=3)',
    engineFamily: SCENARIO_B_ENGINE_FAMILY.TIDB_TIKV,
    protocolFamily: SCENARIO_B_PROTOCOL_FAMILY.MYSQL_WIRE,
    systemId: 'tidb-tikv',
    executionMode: SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR,
    minDistinctHosts: 7,
    dataHostCount: 7,
    matchedVmBudgetCount: 7,
    replicationContract: {
      deployedBehavior:
        '1 PD + 2 TiDB stateless SQL servers + 5 dedicated TiKV stores with RF=3 Raft regions',
      replicationModel: 'tikv-raft-region-rf3-7vm',
      configuredReplicationFactor: 3,
      quorumDurableCommits: true,
      haManager: 'pd',
      claimsPatroni: false,
      requiresShardReplicationVerification: true,
    },
    topology: {
      description:
        '7 VMs: 1 PD + 2 TiDB SQL servers (hosts 1-2) + 5 dedicated TiKV stores (hosts 3-7) + ' +
        'external application coordinator',
      nodeCount: 7,
      coordinatorPlacement: 'distributed-island-tidb-coordinators',
      clientPath: 'app-coordinator-to-tidb',
    },
    mandatoryRoles: [
      buildRoleEntry('pd', SCENARIO_B_ROLE_CATEGORY.DATABASE_CONTROL, 1, true),
      buildRoleEntry('tikv', SCENARIO_B_ROLE_CATEGORY.DATABASE_STORAGE, 5, true),
      buildRoleEntry('tidb', SCENARIO_B_ROLE_CATEGORY.SQL_COORDINATOR, 2, false),
      buildRoleEntry(
        'app-risk-coordinator', SCENARIO_B_ROLE_CATEGORY.APPLICATION_COORDINATOR, 1, false,
      ),
    ],
    adapters: buildAdapters({
      deployerId: 'tidb-tikv-7vm-rf3-deployer',
      workloadAdapterId: 'tidb-sql-pushdown-app-coordinator-adapter',
      scenarioAAdapterId: 'tidb-mysql2-oltp-adapter',
    }),
    supportedPhases: buildPhases(true, true),
  },
];

const SCENARIO_B_CONFIGURATIONS = objectFreeze(arrayMap(RAW_CONFIGURATIONS, buildConfigEntry));
const SCENARIO_B_SCALEOUT_CONFIGURATIONS = objectFreeze(
  arrayMap(RAW_SCALEOUT_CONFIGURATIONS, buildConfigEntry),
);
const SCENARIO_B_ALL_REGISTERED_CONFIGURATIONS = objectFreeze([
  ...SCENARIO_B_CONFIGURATIONS,
  ...SCENARIO_B_SCALEOUT_CONFIGURATIONS,
]);

const SCENARIO_B_CONFIGURATION_BY_TARGET_ID = objectFreeze(Object.fromEntries(
  arrayMap(SCENARIO_B_ALL_REGISTERED_CONFIGURATIONS, (cfg) => [cfg.targetId, cfg]),
));

const ALL_SCENARIO_B_TARGET_IDS = objectFreeze(
  arrayMap(SCENARIO_B_CONFIGURATIONS, (cfg) => cfg.targetId),
);

function isKnownScenarioBTargetId(targetId) {
  return typeof targetId === 'string' &&
    Object.hasOwn(SCENARIO_B_CONFIGURATION_BY_TARGET_ID, targetId);
}

function getScenarioBConfiguration(targetId) {
  const key = typeof targetId === 'string' ? stringTrim(targetId) : '';
  if (!isKnownScenarioBTargetId(key)) {
    throw new Error(`Unknown comparative configuration targetId: ${targetId}`);
  }
  return SCENARIO_B_CONFIGURATION_BY_TARGET_ID[key];
}

function listScenarioBConfigurations(filter = {}) {
  let list = filter.includeScaleout === true ?
    SCENARIO_B_ALL_REGISTERED_CONFIGURATIONS : SCENARIO_B_CONFIGURATIONS;
  if (typeof filter.engineFamily === 'string') {
    list = arrayFilter(list, (cfg) => cfg.engineFamily === filter.engineFamily);
  }
  if (typeof filter.executionMode === 'string') {
    list = arrayFilter(list, (cfg) => cfg.executionMode === filter.executionMode);
  }
  if (typeof filter.phase === 'string') {
    list = arrayFilter(list, (cfg) => cfg.supportedPhases[filter.phase] === true);
  }
  return objectFreeze([...list]);
}

function isKnownScenarioBEngineSystem(system) {
  if (typeof system !== 'string' || system === '') return false;
  if (arrayIncludes(objectValues(SCENARIO_B_ENGINE_FAMILY), system)) return true;
  return Boolean(arrayFind(
    SCENARIO_B_ALL_REGISTERED_CONFIGURATIONS,
    (cfg) => cfg.systemId === system || cfg.targetId === system,
  ));
}

const SCENARIO_B_REALIZED_PROFILE_TOPOLOGY_BINDINGS = objectFreeze({
  'b0-lab-partitioned-v3': objectFreeze({
    applicationPartitions: 16,
    defaultLagrangeTargetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
    isPrimaryB1Profile: false,
    profileId: 'b0-lab-partitioned-v3',
    profileRole: 'lab-diagnostic-partitioned',
    replicationFactor: 3,
    requiresStreamingLoader: true,
    targetClusterNodeCount: 3,
    targetLogicalDatasetBytes: 47448064,
  }),
  'b1-primary-v3': objectFreeze({
    applicationPartitions: 48,
    defaultLagrangeTargetId: SCENARIO_B_TARGET_ID.LAGRANGE_7NODE_RF3,
    isPrimaryB1Profile: true,
    profileId: 'b1-primary-v3',
    profileRole: 'primary-b1-realized',
    replicationFactor: 3,
    requiresStreamingLoader: true,
    targetClusterNodeCount: 7,
    targetLogicalDatasetBytes: 1073741824,
  }),
});

function getScenarioBRealizedProfileBinding(profileId) {
  const key = typeof profileId === 'string' ? stringTrim(profileId) : '';
  return Object.hasOwn(SCENARIO_B_REALIZED_PROFILE_TOPOLOGY_BINDINGS, key) ?
    SCENARIO_B_REALIZED_PROFILE_TOPOLOGY_BINDINGS[key] : null;
}

export {
  ALL_SCENARIO_B_TARGET_IDS,
  SCENARIO_B_ALL_REGISTERED_CONFIGURATIONS,
  SCENARIO_B_CONFIGURATIONS,
  SCENARIO_B_ENGINE_FAMILY,
  SCENARIO_B_EXECUTION_MODE,
  SCENARIO_B_PROTOCOL_FAMILY,
  SCENARIO_B_REALIZED_PROFILE_TOPOLOGY_BINDINGS,
  SCENARIO_B_TARGET_ID,
  getScenarioBConfiguration,
  getScenarioBRealizedProfileBinding,
  isKnownScenarioBEngineSystem,
  isKnownScenarioBTargetId,
  listScenarioBConfigurations,
};
