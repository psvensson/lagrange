/**
 * Seed Registration Phase — handles Phase 4 of seed bootstrap:
 * registering all services, tables, partitions, and configuration
 * in system tables using bootstrap-mode direct writes.
 *
 * Extracted from BootstrapService to keep the orchestrator thin.
 * The class receives required dependencies via constructor injection.
 */

import {seedMessageGroupRow, seedTableRow, seedPartitionRow} from
  '../seed-foundation-rows.js';
import {ORIGINAL_ALLOCATION_REASON, originalAllocationError} from
  '../../raft/raft-rs-original-allocation-constants.js';
import {
  originalSeedServiceRegistration,
  publishOriginalSeedClusterIdentity,
  publishOriginalSeedFormationDeclaration,
} from '../seed-original-registration.js';
import {ConfigurationManager} from '../../config/configuration-manager.js';
import {DynamicConfigService} from '../../config/dynamic-config-service.js';
import {
  CONFIG_SEED_SOURCE,
  CONFIG_VALUE_TYPE,
} from '../../config/config-constants.js';
import {EPOCH_CONFIG_KEY} from '../../cdc/cdc-integration-service.js';
import {
  CLUSTER_ID_CONFIG_KEY,
} from '../cluster-identity-constants.js';
import {
  BootstrapSystemTableWriter,
  RoutedSqlSystemTableWriter,
} from '../system-table-writer.js';
import {MessageGroupServiceRowOwner} from
  '../../message-group/message-group-service-row-owner.js';
import {PartitionServiceRowOwner} from
  '../../partition/partition-service-row-owner.js';
import {activatePartitionServiceRows} from
  '../shared/partition-service-activation.js';
import {
  registerBuiltInMetaServiceDefinitions,
  registerBuiltInMetaServiceEndpoints,
} from '../shared/meta-service-definition-registration.js';
import {
  BOOTSTRAP_EPOCH,
  BOOTSTRAP_LOG_MSG,
  BOOTSTRAP_SQL,
} from '../bootstrap-constants.js';
import {
  SYSTEM_TABLE_NAME,
  SYSTEM_TABLE_SCHEMAS,
  INITIAL_MESSAGE_GROUP_ID,
  INITIAL_PARTITION_IDS,
} from '../system-table-schemas-constants.js';
import {
  COLUMN,
  SERVICE_STATUS,
  SERVICE_TYPE,
} from '../../constants/index.js';
import {
  SeedRegistrationRuntimeOwner,
} from '../owners/seed-registration-runtime-owner.js';
import {createBootstrapCacheHydrationApplier} from
  '../bootstrap-cache-hydration-applier.js';

const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_DEFERRING_SEED_PARTITION_SERVICE_ROW_ACT = 'Deferring seed partition service row activation during startup';
const LOCAL_STR_INSERT = 'INSERT';
const LOCAL_STR_DIRECT_BOOTSTRAP_SEED = 'direct_bootstrap_seed';

const EPOCH_EXISTS_SQL = BOOTSTRAP_SQL.EPOCH_EXISTS;
const CLUSTER_ID_CONFIG_DESCRIPTION =
  'Authoritative durable cluster identity (minted once at first seed bootstrap)';
import {resolveHostedNodeClock} from
  '../shared/hosted-replica-authorities.js';
const REGISTRATION_REQUIRED_LEADER_TABLES = Object.freeze([
  SYSTEM_TABLE_NAME.PARTITIONS,
  SYSTEM_TABLE_NAME.SERVICES,
  SYSTEM_TABLE_NAME.TABLES,
  SYSTEM_TABLE_NAME.MESSAGE_GROUPS,
  SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
  SYSTEM_TABLE_NAME.SERVICE_ENDPOINTS,
  SYSTEM_TABLE_NAME.CONFIG,
  SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS,
]);
const REGISTRATION_REQUIRED_LEADER_PARTITION_IDS = Object.freeze(
  REGISTRATION_REQUIRED_LEADER_TABLES.map((tableName) =>
    INITIAL_PARTITION_IDS[tableName],
  ).filter(Boolean),
);
const SEED_REGISTRATION_YIELD_BATCH_SIZE = 4;

function yieldSeedRegistrationTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function runYieldedSeedBatches(items, worker) {
  for (let index = 0; index < items.length; index += SEED_REGISTRATION_YIELD_BATCH_SIZE) {
    const batch = items.slice(index, index + SEED_REGISTRATION_YIELD_BATCH_SIZE);
    await Promise.all(batch.map(worker));
    if (index + SEED_REGISTRATION_YIELD_BATCH_SIZE < items.length) {
      await yieldSeedRegistrationTurn();
    }
  }
}

/**
 * Handles the registration phase of seed bootstrap.
 */
class SeedRegistrationPhase {
  /**
   * @param {Object} options
   * @param {Object} options.delegates - Callbacks into the bootstrap
   *   service for accessing mutable state.
   */
  constructor(options = {}) {
    this.delegates = options.delegates || {};
    this.messageGroupRegistrationEvidenceByReplicaId = new Map();
    this.runtimeOwner = new SeedRegistrationRuntimeOwner({
      delegates: this.delegates,
    });
  }

  /**
   * Phase 4: Service registration.
   * Register all services in system tables using bootstrap mode.
   * @return {Promise<void>}
   */
  async phaseRegistration() {
    const d = this.delegates;
    d.assertOriginalSeedContinuation();
    const logger = d.getLogger();
    const originalTimestamp = d.getOriginalSeedFoundationTimestamp;
    const timestamp = originalTimestamp === undefined ?
      resolveHostedNodeClock(this.delegates)() : originalTimestamp();
    if (originalTimestamp !== undefined && (!Number.isSafeInteger(timestamp) || timestamp < 0)) {
      throw originalAllocationError(ORIGINAL_ALLOCATION_REASON.IDENTITY);
    }

    await this.waitForRequiredPartitionLeadership();
    const systemTableWriter = this.ensureSystemTableWriter();

    logger.debug(BOOTSTRAP_LOG_MSG.BOOTSTRAP_MODE_ENABLED, {
      nodeId: d.getNodeId(),
      partitionCount: d.getPartitionServices().size,
    });
    systemTableWriter.enable();

    await this.registerMessageGroup(timestamp);
    await this.registerServices(timestamp);
    await yieldSeedRegistrationTurn();
    await this.registerMetaServiceDefinitions();
    await yieldSeedRegistrationTurn();
    await this.registerSystemTables(timestamp);
    await yieldSeedRegistrationTurn();
    await this.updatePartitionSizes();
    await yieldSeedRegistrationTurn();
    await this.seedDynamicConfiguration();
    await yieldSeedRegistrationTurn();
    await this.persistCurrentEpochIfMissing();
    await this.persistClusterIdIfMissing();

    logger.debug(BOOTSTRAP_LOG_MSG.SERVICE_REGISTRATION_COMPLETE, {
      nodeId: d.getNodeId(),
      servicesCreated: d.getServicesCreated(),
    });
  }

  /**
   * Return the exact partition leaders required by direct registration writes.
   * SeedRegistrationPhase owns this dependency cut; election scheduling may
   * read it but must not restate it.
   * @return {string[]}
   */
  getRequiredLeaderPartitionIds() {
    return [...REGISTRATION_REQUIRED_LEADER_PARTITION_IDS];
  }

  /**
   * Consume the partition leadership owner's existing one-time gate for the
   * registration dependency cut. The partition scheduler moves this same gate
   * earlier so the required cohort can form before unrelated FULL-persistence
   * work; SeedPartitionsPhase owns reuse of the satisfied result.
   * @return {Promise<void>}
   */
  async waitForRequiredPartitionLeadership() {
    await this.delegates.waitForPartitionLeadership({
      partitionIds: REGISTRATION_REQUIRED_LEADER_PARTITION_IDS,
    });
  }

  /**
   * Register the initial message group.
   * @param {number} now - Current timestamp.
   * @return {Promise<void>}
   */
  async registerMessageGroup(now) {
    const d = this.delegates;
    const logger = d.getLogger();
    const systemTableWriter = this.ensureSystemTableWriter();

    const leaderService = d.getLeaderMessageGroupService();
    const leaderNodeId = leaderService?.nodeId || d.getNodeId();

    const groupData = seedMessageGroupRow(leaderNodeId, now);

    try {
      await systemTableWriter.upsertSystemTableRow(
        SYSTEM_TABLE_NAME.MESSAGE_GROUPS,
        groupData,
      );
      logger.debug(BOOTSTRAP_LOG_MSG.MESSAGE_GROUP_REGISTERED, {
        groupId: INITIAL_MESSAGE_GROUP_ID,
      });
    } catch (error) {
      logger.error(
        BOOTSTRAP_LOG_MSG.MESSAGE_GROUP_REGISTER_FAILED, {
          groupId: INITIAL_MESSAGE_GROUP_ID,
          error: error.message,
        });
      throw error;
    }
  }

  /**
   * Register all services in the services table.
   * @param {number} now - Current timestamp.
   * @return {Promise<void>}
   */
  async registerServices(now) {
    const d = this.delegates;
    const logger = d.getLogger();
    const systemTableWriter = this.ensureSystemTableWriter();
    const nodeId = d.getNodeId();
    const messageGroupServiceRowOwner =
      new MessageGroupServiceRowOwner({
        systemTableWriter,
        now: () => now,
      });
    const partitionServiceRowOwner =
      new PartitionServiceRowOwner({
        systemTableWriter,
        now: () => now,
      });
    const partitionRegistrationEvidenceByReplicaId = new Map();

    // Register message group replicas
    for (const [replicaId, service] of
      d.getMessageGroupServices()) {
      const serviceData =
        MessageGroupServiceRowOwner.buildServiceRow({
          groupId: INITIAL_MESSAGE_GROUP_ID,
          replicaId,
          nodeId,
          service,
          timestamp: now,
        });

      logger.debug(
        BOOTSTRAP_LOG_MSG.REGISTERING_SERVICE, {
          serviceId: replicaId,
          serviceType: SERVICE_TYPE.MESSAGE_GROUP,
          raftRole: serviceData.raft_role,
          address: serviceData.address,
          nodeId,
        });

      try {
        const registrationEvidence =
          await messageGroupServiceRowOwner.registerReplica({
            groupId: INITIAL_MESSAGE_GROUP_ID,
            replicaId,
            nodeId,
            service,
            timestamp: now,
            status: SERVICE_STATUS.STOPPED,
            originalRegistration: originalSeedServiceRegistration(
              d.getOriginalSeedPreparation(), replicaId, systemTableWriter),
          });
        this.messageGroupRegistrationEvidenceByReplicaId.set(
          replicaId,
          registrationEvidence,
        );
      } catch (error) {
        logger.error(
          BOOTSTRAP_LOG_MSG.MESSAGE_GROUP_SERVICE_REGISTER_FAILED,
          {replicaId, error: error.message},
        );
        throw error;
      }
    }

    // Register partition replicas in bounded yielded turns so seed bootstrap
    // never stalls the event loop across all 46+ partitions in one macrotask.
    let registeredPartitionCount = 0;
    for (const [replicaId, service] of
      d.getPartitionServices()) {
      try {
        const registrationEvidence =
          await partitionServiceRowOwner.registerReplica({
            partitionId: service.partitionId,
            replicaId,
            nodeId,
            service,
            timestamp: now,
            status: SERVICE_STATUS.STOPPED,
            originalRegistration: originalSeedServiceRegistration(
              d.getOriginalSeedPreparation(), replicaId, systemTableWriter),
          });
        partitionRegistrationEvidenceByReplicaId.set(
          replicaId,
          registrationEvidence,
        );
      } catch (error) {
        logger.error(
          BOOTSTRAP_LOG_MSG.PARTITION_SERVICE_REGISTER_FAILED,
          {replicaId, error: error.message},
        );
        throw error;
      }
      registeredPartitionCount += 1;
      if (registeredPartitionCount % SEED_REGISTRATION_YIELD_BATCH_SIZE === 0) {
        await yieldSeedRegistrationTurn();
      }
    }

    await yieldSeedRegistrationTurn();
    await activatePartitionServiceRows({
      nodeId,
      systemTableWriter,
      replicaStateMachine: d.getReplicaStateMachine(),
      messageRouter: typeof d.getMessageRouter === LOCAL_STR_FUNCTION ?
        d.getMessageRouter() :
        null,
      onDeferredActivation: ({partitionId, replicaId, error}) => {
        logger.warn(
          LOCAL_STR_DEFERRING_SEED_PARTITION_SERVICE_ROW_ACT,
          {
            nodeId,
            partitionId,
            replicaId,
            error: error?.message || String(error),
          },
        );
      },
      partitionServices: d.getPartitionServices(),
      partitionRegistrationEvidenceByReplicaId,
      now: () => now,
    });

    logger.debug(BOOTSTRAP_LOG_MSG.SERVICES_REGISTERED, {
      messageGroupServices: d.getMessageGroupServices().size,
      partitionServices: d.getPartitionServices().size,
    });
  }

  /**
   * Register built-in runtime service definitions.
   * @return {Promise<void>}
   */
  async registerMetaServiceDefinitions() {
    const d = this.delegates;
    const logger = d.getLogger();
    const systemTableWriter = this.ensureSystemTableWriter();
    let metaUpsertCount = 0;
    const maybeYieldMetaUpsert = async () => {
      metaUpsertCount += 1;
      if (metaUpsertCount % SEED_REGISTRATION_YIELD_BATCH_SIZE === 0) {
        await yieldSeedRegistrationTurn();
      }
    };
    const metaServices =
      await registerBuiltInMetaServiceDefinitions({
        nowMs: resolveHostedNodeClock(d)(),
        upsertRow: async (tableName, row) => {
          await systemTableWriter.upsertSystemTableRow(
            tableName, row,
          );
          await maybeYieldMetaUpsert();
        },
      });
    await yieldSeedRegistrationTurn();
    const metaEndpoints =
      await registerBuiltInMetaServiceEndpoints({
        upsertRow: async (tableName, row) => {
          await systemTableWriter.upsertSystemTableRow(
            tableName, row,
          );
          this.projectBootstrapRowToCache(tableName, row);
          await maybeYieldMetaUpsert();
        },
        nodeId: d.getNodeId(),
        nodeAddress: d.getNodeAddress(),
        advertisedNodeWsAddress: d.getAdvertisedNodeWsAddress?.() || null,
        wsPort: d.getWsPort(),
        nowMs: resolveHostedNodeClock(d)(),
        // Seed registration runs only on a virgin cluster (no prior endpoint
        // rows exist to replace): the rows are born at this boot.
        bootIncarnation: d.getBootIncarnation(),
      });

    logger.debug(BOOTSTRAP_LOG_MSG.SERVICES_REGISTERED, {
      metaServices,
      metaEndpoints,
    });
  }

  /**
   * Project bootstrap-time system-table rows into the local cache when a
   * writable cache is available so later bootstrap steps observe the same
   * canonical metadata without waiting on cache convergence.
   * @param {string} tableName
   * @param {Object} row
   * @return {void}
   */
  projectBootstrapRowToCache(tableName, row) {
    const systemTableCache =
      this.delegates.getSystemTableCache?.();
    if (!systemTableCache) {
      return;
    }
    const logger = this.delegates.getLogger?.();
    try {
      createBootstrapCacheHydrationApplier(systemTableCache)(
        tableName,
        LOCAL_STR_INSERT,
        row,
      );
    } catch (error) {
      logger?.warn?.(BOOTSTRAP_LOG_MSG.CACHE_PROJECTION_FAILED, {
        tableName,
        error: error?.message,
      });
    }
  }

  /**
   * Register system tables metadata.
   * @param {number} now - Current timestamp.
   * @return {Promise<void>}
   */
  async registerSystemTables(now) {
    const d = this.delegates;
    const logger = d.getLogger();
    const systemTableWriter = this.ensureSystemTableWriter();
    const nodeId = d.getNodeId();

    await runYieldedSeedBatches(SYSTEM_TABLE_SCHEMAS, async (schema) => {
      const tableData = seedTableRow(schema, now);
      try {
        await systemTableWriter.upsertSystemTableRow(
          SYSTEM_TABLE_NAME.TABLES,
          tableData,
        );
      } catch (error) {
        logger.error(BOOTSTRAP_LOG_MSG.TABLE_REGISTER_FAILED, {
          tableName: schema.tableName,
          error: error.message,
        });
        throw error;
      }
    });

    await yieldSeedRegistrationTurn();
    await runYieldedSeedBatches(SYSTEM_TABLE_SCHEMAS, async (schema) => {
      const partitionData = seedPartitionRow(schema, nodeId, now);
      try {
        await systemTableWriter.upsertSystemTableRow(
          SYSTEM_TABLE_NAME.PARTITIONS,
          partitionData,
        );
      } catch (error) {
        logger.error(BOOTSTRAP_LOG_MSG.PARTITION_REGISTER_FAILED, {
          partitionId: partitionData.partition_id,
          error: error.message,
        });
        throw error;
      }
    });

    logger.debug(BOOTSTRAP_LOG_MSG.SYSTEM_TABLES_REGISTERED, {
      tableCount: SYSTEM_TABLE_SCHEMAS.length,
    });
  }

  /**
   * Update partition sizes in the partitions table.
   * @return {Promise<void>}
   */
  async updatePartitionSizes() {
    const d = this.delegates;
    const logger = d.getLogger();
    const systemTableWriter = this.ensureSystemTableWriter();

    const updatedPartitions = new Set();
    const uniquePartitionServices = [];
    for (const [_replicaId, partitionService] of d.getPartitionServices()) {
      const partitionId = partitionService.partitionId;
      if (updatedPartitions.has(partitionId)) {
        continue;
      }
      updatedPartitions.add(partitionId);
      uniquePartitionServices.push(partitionService);
    }

    await runYieldedSeedBatches(uniquePartitionServices, async (partitionService) => {
      const partitionId = partitionService.partitionId;
      try {
        const sizeBytes = await partitionService.calculatePartitionSize();
        await systemTableWriter.updateSystemTableRow(
          SYSTEM_TABLE_NAME.PARTITIONS,
          {partition_id: partitionId},
          {size_bytes: sizeBytes, updated_at: resolveHostedNodeClock(this.delegates)()},
        );
        logger.debug(BOOTSTRAP_LOG_MSG.PARTITION_SIZE_UPDATED, {
          partitionId,
          sizeBytes,
        });
      } catch (error) {
        logger.error(
          BOOTSTRAP_LOG_MSG.PARTITION_SIZE_UPDATE_FAILED, {
            partitionId,
            error: error.message,
          });
        throw error;
      }
    });

    logger.debug(BOOTSTRAP_LOG_MSG.PARTITION_SIZES_UPDATED, {
      updatedCount: uniquePartitionServices.length,
      totalPartitions: updatedPartitions.size,
    });
  }

  /**
   * Seed dynamic configuration into the config system table.
   * @return {Promise<void>}
   */
  async seedDynamicConfiguration() {
    const d = this.delegates;
    const logger = d.getLogger();

    const configPartition =
      this.runtimeOwner.findLeaderPartition(SYSTEM_TABLE_NAME.CONFIG);
    if (configPartition?.isLeader) {
      try {
        const result = await configPartition.executeQuery(
          BOOTSTRAP_SQL.CONFIG_COUNT,
        );
        if (result && result.rows && result.rows.length > 0 &&
            result.rows[0].count > 0) {
          logger.info(BOOTSTRAP_LOG_MSG.CONFIG_ALREADY_SEEDED, {
            existingCount: result.rows[0].count,
          });
          return;
        }
      } catch (error) {
        logger.debug(BOOTSTRAP_LOG_MSG.CONFIG_CHECK_FAILED, {
          error: error.message,
        });
        throw error;
      }
    } else {
      logger.debug(BOOTSTRAP_LOG_MSG.CONFIG_LEADER_MISSING, {
        strategy: LOCAL_STR_DIRECT_BOOTSTRAP_SEED,
      });
    }

    const systemTableCache = d.getSystemTableCache();
    const cdcIntegrationService =
      d.ensureBootstrapCdcIntegrationService();

    const configManager = ConfigurationManager.getInstance();
    const dynamicConfigService = new DynamicConfigService({
      cdcIntegrationService,
      systemTableCache,
      configManager,
      networkTimingProfile: configManager.networkTimingProfile ?? null,
      nodeId: d.getNodeId(),
      now: resolveHostedNodeClock(d),
    });
    await dynamicConfigService.initialize();

    try {
      const result = await dynamicConfigService.seedConfiguration(
        CONFIG_SEED_SOURCE.SYSTEM,
        {
          nowMs: resolveHostedNodeClock(d)(),
        },
      );
      logger.info(BOOTSTRAP_LOG_MSG.CONFIG_SEEDED, {
        seeded: result.seeded.length,
        alreadyPresent: result.alreadyPresent.length,
        refused: result.refused.length,
        unknown: result.unknown.length,
      });
    } catch (error) {
      logger.error(BOOTSTRAP_LOG_MSG.CONFIG_SEED_FAILED, {
        error: error.message,
        stack: error.stack,
      });
      throw error;
    }
  }

  /**
   * Persist the authoritative assignment epoch in config table.
   * @return {Promise<void>}
   */
  async persistCurrentEpochIfMissing() {
    const d = this.delegates;
    const epochManager = d.getEpochManager();
    if (!epochManager) {
      return;
    }

    const configPartition =
      this.runtimeOwner.findLeaderPartition(SYSTEM_TABLE_NAME.CONFIG);
    if (configPartition?.isLeader) {
      const result = await configPartition.executeQuery(
        EPOCH_EXISTS_SQL,
        [EPOCH_CONFIG_KEY],
      );
      const hasEpoch = result?.success &&
        Array.isArray(result.rows) &&
        result.rows.length > 0;
      if (hasEpoch) {
        return;
      }
    }

    const epoch = epochManager.getCurrentEpoch();
    const serializedEpoch = epoch.toJSON();
    const now = resolveHostedNodeClock(this.delegates)();
    const systemTableWriter = this.ensureSystemTableWriter();

    await systemTableWriter.upsertSystemTableRow(
      SYSTEM_TABLE_NAME.CONFIG, {
        [COLUMN.CONFIG_KEY]: EPOCH_CONFIG_KEY,
        [COLUMN.CONFIG_VALUE]: serializedEpoch,
        [COLUMN.VALUE_TYPE]: CONFIG_VALUE_TYPE.JSON,
        [COLUMN.REQUIRES_RESTART]: 0,
        [COLUMN.DESCRIPTION]:
          BOOTSTRAP_EPOCH.CONFIG_DESCRIPTION,
        [COLUMN.DEFAULT_VALUE]: serializedEpoch,
        [COLUMN.UPDATED_BY]: d.getNodeId(),
        [COLUMN.UPDATED_AT]: now,
        [COLUMN.CREATED_AT]: now,
      });
  }

  /**
   * Transfer the already reserved cluster identity. Missing answers retain
   * the submitted right; no later call may mint or insert another identity.
   * @return {Promise<void>}
   */
  async persistClusterIdIfMissing() {
    const d = this.delegates;
    const preparation = d.getOriginalSeedPreparation();
    const {clusterId, timestamp: now} = preparation.clusterIdentity();
    const systemTableWriter = this.ensureSystemTableWriter();

    await publishOriginalSeedClusterIdentity(preparation, systemTableWriter, {
      [COLUMN.CONFIG_KEY]: CLUSTER_ID_CONFIG_KEY,
      [COLUMN.CONFIG_VALUE]: clusterId,
      [COLUMN.VALUE_TYPE]: CONFIG_VALUE_TYPE.STRING,
      [COLUMN.REQUIRES_RESTART]: 0,
      [COLUMN.DESCRIPTION]: CLUSTER_ID_CONFIG_DESCRIPTION,
      [COLUMN.DEFAULT_VALUE]: clusterId,
      [COLUMN.UPDATED_BY]: d.getNodeId(),
      [COLUMN.UPDATED_AT]: now,
      [COLUMN.CREATED_AT]: now,
    });
    await this.persistFormationDeclarationIfMissing(systemTableWriter);
  }

  /**
   * Transfer the founding formation declaration to control_plane_publications.
   * @param {BootstrapSystemTableWriter|RoutedSqlSystemTableWriter} [writer]
   * @return {Promise<void>}
   */
  async persistFormationDeclarationIfMissing(writer = null) {
    const d = this.delegates;
    const preparation = d.getOriginalSeedPreparation?.();
    const formation = preparation?.formationDeclaration?.();
    if (!formation) {
      return;
    }
    const publicationsPartition =
      await this.resolvePublicationsLeaderPartition();
    if (!publicationsPartition) {
      return;
    }
    await publishOriginalSeedFormationDeclaration(
      preparation,
      writer || this.ensureSystemTableWriter(),
      publicationsPartition,
      {
        clusterId: formation.clusterId,
        declaredHostCount: formation.declaredHostCount,
        declaredByNodeId: formation.declaredByNodeId,
        declaredAt: formation.timestamp,
      },
    );
  }

  async resolvePublicationsLeaderPartition() {
    const existing = this.runtimeOwner.findLeaderPartition(
      SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS,
    );
    if (existing || !this.hasPublicationsReplicaService()) {
      return existing;
    }
    await this.delegates.waitForPartitionLeadership?.({
      partitionIds: [
        INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS],
      ],
    });
    return this.runtimeOwner.findLeaderPartition(
      SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS,
    );
  }

  hasPublicationsReplicaService() {
    const publicationsPartitionId =
      INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS];
    const services =
      Array.from(this.delegates.getPartitionServices?.()?.values?.() || []);
    return services.some(
      (service) =>
        service?.tableName === SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS ||
        service?.partitionId === publicationsPartitionId,
    );
  }

  /**
   * Ensure system table writer is initialized.
   * @return {BootstrapSystemTableWriter|RoutedSqlSystemTableWriter}
   */
  ensureSystemTableWriter() {
    const d = this.delegates;
    d.assertOriginalSeedContinuation();
    let systemTableWriter = d.getSystemTableWriter();
    if (!systemTableWriter) {
      const cdcIntegrationService =
        d.ensureBootstrapCdcIntegrationService();
      systemTableWriter = new BootstrapSystemTableWriter(
        cdcIntegrationService,
        d.getPartitionServices(),
      );
      d.setSystemTableWriter(systemTableWriter);
    }
    return systemTableWriter;
  }

  /**
   * Swap writer to routed SQL implementation once cache is hydrated.
   */
  swapSystemTableWriter() {
    const d = this.delegates;
    const logger = d.getLogger();
    const cdcIntegrationService = d.getCdcIntegrationService();
    if (!cdcIntegrationService) {
      return;
    }

    const currentWriter = d.getSystemTableWriter();
    if (currentWriter && currentWriter.disable) {
      currentWriter.disable();
      logger.debug(BOOTSTRAP_LOG_MSG.BOOTSTRAP_MODE_DISABLED, {
        nodeId: d.getNodeId(),
      });
    }

    const newWriter = new RoutedSqlSystemTableWriter(
      cdcIntegrationService,
    );
    newWriter.enable();
    d.setSystemTableWriter(newWriter);
  }
}

export {SeedRegistrationPhase};
