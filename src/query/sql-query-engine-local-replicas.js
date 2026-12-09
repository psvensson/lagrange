/**
 * The partition replicas an engine's own node hosts: through the CDC
 * integration service's hosted-replica owner and the engine's partition
 * services provider. One version for every engine-side owner that works on
 * the node's local replicas of a system table (schema-job recovery leaders,
 * transaction recovery discovery).
 * @module query/sql-query-engine-local-replicas
 */
import {hostedPartitionReplicasOf} from '../cdc/cdc-hosted-replica-owner.js';
import {
  isLocalReplicaExcludedFenced,
} from '../partition/partition-membership-recovery-store.js';

/**
 * The node's local replicas of one partition.
 * @param {Object} engine - The SQL query engine.
 * @param {string} partitionId - The partition.
 * @return {Object[]} Its hosted replicas, each once.
 */
function resolveEngineLocalPartitionReplicas(engine, partitionId) {
  const seen = new Set();
  const replicas = [];
  const addReplica = (service) => {
    if (!service || service.partitionId !== partitionId ||
        service.isShutdown === true || isLocalReplicaExcludedFenced(service) ||
        seen.has(service)) {
      return;
    }
    seen.add(service);
    replicas.push(service);
  };
  if (engine.cdcIntegrationService) {
    for (const service of hostedPartitionReplicasOf(
      engine.cdcIntegrationService,
      partitionId,
    )) {
      addReplica(service);
    }
  }
  const provided = engine.partitionServicesProvider?.() ?? null;
  if (provided instanceof Map) {
    for (const service of provided.values()) {
      addReplica(service);
    }
  }
  return replicas;
}

/**
 * The node's local replicas of every partition of one system table, leader or
 * follower; callers select by role.
 * @param {Object} engine - The SQL query engine.
 * @param {string} tableName - The system table.
 * @return {Object[]} The hosted replicas.
 */
function resolveEngineLocalSystemTableReplicas(engine, tableName) {
  const partitionIds =
    engine.cdcIntegrationService?.resolveSystemTablePartitionIds?.(tableName) || [];
  return partitionIds.flatMap((partitionId) =>
    resolveEngineLocalPartitionReplicas(engine, partitionId));
}

export {
  resolveEngineLocalPartitionReplicas,
  resolveEngineLocalSystemTableReplicas,
};
