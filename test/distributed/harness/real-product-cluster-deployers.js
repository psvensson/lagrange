/**
 * The comparative-benchmark deployment layer's one entry point: deploy the
 * real product arm of a campaign target on its hosts and hand back the
 * observed deployment (roles, storage, readiness, identity, endpoint bound to
 * its container), or a typed failure. Per-product owners do the work; this
 * module routes by target id across all 14 canonical configurations and
 * re-exports the layer's public surface.
 */
import {arrayMap} from './real-product-captured-intrinsics.js';
import {deployLagrangeCluster} from './real-product-deployer-lagrange.js';
import {
  POSTGRES_TARGET,
  deployPostgresCluster,
} from './real-product-deployer-postgres.js';
import {deployTiDbCluster} from './real-product-deployer-tidb.js';
import {
  deployCitusCluster,
  deployIgnite3Cluster,
  deployLagrangeFiveNodeCluster,
  deployLagrangeSevenNodeCluster,
  deployPostgresPlpgsqlCluster,
  deployPostgresValkeyCluster,
  deployTiDbSevenVmCluster,
  deployYugabyteDbCluster,
} from './scenario-b-cluster-deployers.js';
import {
  SCENARIO_B_ALL_REGISTERED_CONFIGURATIONS,
  SCENARIO_B_TARGET_ID,
} from './scenario-b-configuration-registry.js';

const COMPARATIVE_TARGET_BASE = {
  LAGRANGE: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
  LAGRANGE_5NODE_RF3: SCENARIO_B_TARGET_ID.LAGRANGE_5NODE_RF3,
  TIDB_TIKV: SCENARIO_B_TARGET_ID.TIDB_TIKV,
  PG_SINGLE_PRIMARY: POSTGRES_TARGET.SINGLE,
  PG_SYNC_STANDBY_HA: POSTGRES_TARGET.SYNC_HA,
  PG_PLPGSQL_SINGLE_PRIMARY: SCENARIO_B_TARGET_ID.PG_PLPGSQL_SINGLE_PRIMARY,
  PG_PLPGSQL_SYNC_STANDBY_HA: SCENARIO_B_TARGET_ID.PG_PLPGSQL_SYNC_STANDBY_HA,
  CITUS_SQL_SERVICE: SCENARIO_B_TARGET_ID.CITUS_SQL_SERVICE,
  CITUS_DISTRIBUTED_FUNCTION: SCENARIO_B_TARGET_ID.CITUS_DISTRIBUTED_FUNCTION,
  YUGABYTEDB_YSQL_RF3: SCENARIO_B_TARGET_ID.YUGABYTEDB_YSQL_RF3,
  YUGABYTEDB_STORED_PROC: SCENARIO_B_TARGET_ID.YUGABYTEDB_STORED_PROC,
  IGNITE3_COLOCATED_COMPUTE: SCENARIO_B_TARGET_ID.IGNITE3_COLOCATED_COMPUTE,
  PG_VALKEY_SYNC_WRITE_THROUGH: SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH,
  PG_VALKEY_ASYNC_STREAM: SCENARIO_B_TARGET_ID.PG_VALKEY_ASYNC_STREAM,
};
Object.defineProperty(COMPARATIVE_TARGET_BASE, 'LAGRANGE_7NODE_RF3', {
  value: SCENARIO_B_TARGET_ID.LAGRANGE_7NODE_RF3,
  enumerable: false,
  writable: false,
  configurable: false,
});
Object.defineProperty(COMPARATIVE_TARGET_BASE, 'TIDB_TIKV_7VM_RF3', {
  value: SCENARIO_B_TARGET_ID.TIDB_TIKV_7VM_RF3,
  enumerable: false,
  writable: false,
  configurable: false,
});
const COMPARATIVE_TARGET = Object.freeze(COMPARATIVE_TARGET_BASE);

// Data hosts each target places replicas on (one failure domain each), apart
// from the load-generator host. Roles are recorded separately per deployment.
const TARGET_DATA_HOSTS = Object.freeze(
  Object.fromEntries(
    arrayMap(SCENARIO_B_ALL_REGISTERED_CONFIGURATIONS, (cfg) => [cfg.targetId, cfg.dataHostCount]),
  ),
);

const DEPLOYER_BY_TARGET = Object.freeze({
  [COMPARATIVE_TARGET.LAGRANGE]: (_targetId, input) => deployLagrangeCluster(input),
  [COMPARATIVE_TARGET.LAGRANGE_5NODE_RF3]: (_targetId, input) =>
    deployLagrangeFiveNodeCluster(input),
  [COMPARATIVE_TARGET.LAGRANGE_7NODE_RF3]: (_targetId, input) =>
    deployLagrangeSevenNodeCluster(input),
  [COMPARATIVE_TARGET.TIDB_TIKV]: (_targetId, input) => deployTiDbCluster(input),
  [COMPARATIVE_TARGET.TIDB_TIKV_7VM_RF3]: (_targetId, input) => deployTiDbSevenVmCluster(input),
  [COMPARATIVE_TARGET.PG_SINGLE_PRIMARY]: (targetId, input) =>
    deployPostgresCluster({...input, targetId}),
  [COMPARATIVE_TARGET.PG_SYNC_STANDBY_HA]: (targetId, input) =>
    deployPostgresCluster({...input, targetId}),
  [COMPARATIVE_TARGET.PG_PLPGSQL_SINGLE_PRIMARY]: deployPostgresPlpgsqlCluster,
  [COMPARATIVE_TARGET.PG_PLPGSQL_SYNC_STANDBY_HA]: deployPostgresPlpgsqlCluster,
  [COMPARATIVE_TARGET.CITUS_SQL_SERVICE]: deployCitusCluster,
  [COMPARATIVE_TARGET.CITUS_DISTRIBUTED_FUNCTION]: deployCitusCluster,
  [COMPARATIVE_TARGET.YUGABYTEDB_YSQL_RF3]: deployYugabyteDbCluster,
  [COMPARATIVE_TARGET.YUGABYTEDB_STORED_PROC]: deployYugabyteDbCluster,
  [COMPARATIVE_TARGET.IGNITE3_COLOCATED_COMPUTE]: (_targetId, input) => deployIgnite3Cluster(input),
  [COMPARATIVE_TARGET.PG_VALKEY_SYNC_WRITE_THROUGH]: deployPostgresValkeyCluster,
  [COMPARATIVE_TARGET.PG_VALKEY_ASYNC_STREAM]: deployPostgresValkeyCluster,
});

/**
 * @param {string} targetId one of COMPARATIVE_TARGET
 * @param {Object} input the deployer input (hosts, clientIp, sshRun, opts,
 *   campaignId, sleep)
 * @return {Promise<Object>}
 */
function deployComparativeTarget(targetId, input) {
  const hostCount = TARGET_DATA_HOSTS[targetId];
  const deployer = DEPLOYER_BY_TARGET[targetId];
  if (!Number.isInteger(hostCount) || typeof deployer !== 'function') {
    return Promise.reject(new Error(`unknown comparative target ${targetId}`));
  }
  const hosts = input.hosts.slice(0, hostCount);
  return deployer(targetId, {...input, hosts});
}

export {
  DEFAULT_READINESS,
  LAGRANGE_IMAGE_DEFAULT,
  PD_IMAGE_DEFAULT,
  POSTGRES_IMAGE_DEFAULT,
  TIDB_IMAGE_DEFAULT,
  TIKV_IMAGE_DEFAULT,
} from './real-product-deployment-contract.js';
export {
  removeCampaignContainers,
  teardownCampaignDeployment,
} from './real-product-campaign-cleanup.js';
export {measureComponentRecovery} from './real-product-component-recovery.js';
export {applyNetworkImpairment} from './real-product-network-impairment.js';
export {
  COMPARATIVE_TARGET,
  TARGET_DATA_HOSTS,
  deployComparativeTarget,
  deployLagrangeCluster,
  deployPostgresCluster,
  deployTiDbCluster,
};
