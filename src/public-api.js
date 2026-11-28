/**
 * Side-effect-free public API for embedding Lagrange components.
 *
 * The daemon lifecycle lives in `src/index.js`. Importing this module must
 * never parse CLI arguments, bind sockets, register process handlers, or start
 * a cluster node.
 */

export * from './query/index.js';
export * from './partition/index.js';
export * from './config/configuration-manager.js';
export {
  NETWORK_TIMING_PROFILE,
  applyStaticNetworkTimingProfile,
  resolveStaticNetworkTimingProfile,
} from './config/network-timing-profile-resolver.js';
export {describeEffectiveRaftRsTiming} from './raft/raft-rs-runtime-tuning.js';
export * from './logging/logging-service.js';
export * from './hlc/index.js';
export * from './cache/index.js';
export * from './address/index.js';
export * from './bootstrap/index.js';
export {
  generateCreateIndexSQL,
  generateCreateTableSQL,
} from './bootstrap/system-table-schema-sql.js';
export * from './cdc/index.js';
export * from './message-group/index.js';
export * from './node/index.js';
export * from './rebalancer/index.js';
export * from './service/index.js';
export * from './threading/index.js';
export * from './transport/index.js';
export * from './storage/index.js';
export {createEmbeddedLagrange} from './embedded-lagrange.js';

export {ENTRYPOINT_VERSION as VERSION} from './constants/entrypoint.js';
