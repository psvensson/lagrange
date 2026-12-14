import {PARTITION_SERVICE_SHARED} from './partition-service-shared.js';
import {trackSyncSection} from '../diagnostics/event-loop-gap-watchdog.js';
import {
  RAFT_OPERATION_OUTCOME,
} from '../raft/raft-operation-port-constants.js';
import {
  applyPortRaftTimingConfig,
  readPortEffectiveRaftTiming,
} from '../raft/raft-rs-operation-port.js';

// Watchdog sync-section site for the closed-handle partition replica boot
// block (round-10 bootstrap-batch stall attribution).
const PARTITION_REPLICA_INIT_SYNC_SECTION_SITE = 'partition_replica_init';
import {isCatchupLearnerRaftRole} from '../raft/replica-voter-readiness.js';
import {COMMITTED_REPLICA_ROLE} from
  '../raft/raft-rs-committed-membership-read.js';
import {
  redriveAdmissionsOnMembershipChange,
} from './partition-service-raft-peer-cache-reconciliation.js';
import {committedPartitionPeerAddress} from
  './partition-committed-peer-address.js';
import {
  activateDeferredFounderSchedulingIfNeeded,
  relayPartitionConsensusObservations,
  startPartitionElectionScheduling,
  wirePartitionRaftLifecycleEvents,
} from './partition-service-raft-lifecycle-wiring.js';
import {PartitionServiceCoreBase} from './partition-service-core-base.js';
import {warmHlcFromDurableWitnesses} from './partition-hlc-warmup.js';
import {
  createPartitionServiceTable,
  isExactShapeSystemTable,
} from './partition-service-table-bootstrap.js';
import {
  resolvePendingSnapshotInstall,
  resolveReplicaCheckpointsRoot,
} from '../raft/snapshot-install.js';
import {RAFT_EVENT} from '../raft/constants.js';
import {
  RAFT_COMMITTED_ENTRY_APPLY_MODE,
  RAFT_OPERATION_PORT_REQUEST,
  hostedConsensusSubstrate,
} from '../raft/raft-operation-port-request.js';
import {RAFT_SNAPSHOT_INSTALL_OUTCOME} from '../raft/snapshot-install-constants.js';
import {mintStorageIncarnationId} from '../storage/retained-read-view-custody.js';
import {
  cleanupStaleTransferStaging,
} from '../raft/snapshot-transfer-receiver.js';
import {
  cleanupStaleSplitSnapshotFiles,
} from './partition-split-snapshot-reader.js';
import {
  detectLegacyPartitionConsensusState,
  legacyPartitionConsensusStateError,
} from './partition-legacy-consensus-state.js';
import {
  LEGACY_PARTITION_CONSENSUS_OUTCOME,
} from './partition-legacy-consensus-state-constants.js';
import {
  refusePartitionConsensusHeldAtOpen,
  refusePartitionConsensusStartup,
  openPartitionConsensusPort,
} from './partition-consensus-port-opening.js';
import {createCommittedStatementOutcomeTable} from
  './partition-committed-statement-outcome.js';
import {
  ensureMembershipRecoveryTables,
  isLocalReplicaExcludedFenced,
} from './partition-membership-recovery.js';
import {openParticipantTransactionStore} from
  './partition-participant-transaction-store.js';
import {REPLICA_DB_PRAGMA} from '../storage/storage-constants.js';
import {turnChainValue} from '../raft/raft-rs-turn-answer.js';

const {
  CONFIG_KEY,
  ConfigurationManager,
  Database,
  PARTITION_SERVICE_DEFAULT,
  PARTITION_SERVICE_ERROR_MSG,
  PARTITION_SERVICE_EVENT,
  PARTITION_SERVICE_INIT_STAGE,
  PARTITION_SERVICE_LEARNER_PROMOTION_SCHEDULE_REASON,
  PARTITION_SERVICE_LOG_MSG,
  PARTITION_SERVICE_ROLE,
  PARTITION_SERVICE_VALUE,
  RaftRole,
  assertCritical,
  computeReplicaElectionTimeouts,
  fs,
  path,
  sendRaftEnvelope,
} = PARTITION_SERVICE_SHARED;

const SERVICE_SHUTDOWN = 'partition_service_shutdown';
const USER_TABLE_ABSENT_AT_OPEN = 'partition_user_table_absent_at_open';
const OWN_TABLE_SQL =
  'SELECT 1 FROM sqlite_schema WHERE type = \'table\' AND name = ? COLLATE NOCASE';

// The backstop at the owner of open: a user table without its own table
// (after createTable and the pending snapshot install are resolved) is refused
// typed, never opened without a table, whatever the schema option holds.
function assertUserTableOpenable(service) {
  if (service.isSystemTable ||
      service.db.prepare(OWN_TABLE_SQL).get(service.tableName)) {
    return;
  }
  const error = new Error(`${USER_TABLE_ABSENT_AT_OPEN}: partition ` +
    `${service.partitionId} of table ${service.tableName} has no table`);
  error.code = USER_TABLE_ABSENT_AT_OPEN;
  throw error;
}

function queueInitialPartitionRoleUpdate(service) {
  if (service.identityRecorded === null) {
    service.queueRoleUpdate(service.role);
    return;
  }
  // Wait for recordReplicaIdentity (which writes status=SYNCING + raft_role)
  // before publishing the initial role so we never race it with a services
  // CAS miss. If recordReplicaIdentity already persisted this exact role,
  // skip the redundant write; otherwise publish the live role once settled.
  service.identityRecorded.then(() => {
    if (!service.isShutdown && service.persistedRole !== service.role) {
      service.queueRoleUpdate(service.role);
    }
  }, () => undefined);
}

function reconcileOpenedLearnerRole(service) {
  const openedStatus = service.raft.readStatus();
  const openedAsLearner =
    openedStatus?.memberRole === COMMITTED_REPLICA_ROLE.LEARNER;
  if (openedAsLearner) {
    service.isJoiningExistingGroup = true;
    service.role = RaftRole.LEARNER;
  }
  service.rejoinedAsCommittedRaftLearner =
    openedAsLearner && !service.bootstrapMembership;
  return openedAsLearner;
}

function applyOpenedConsensusScheduling(
  service,
  locallyExcludedFenced,
  shouldDeferScheduling,
  openedAsLearner,
) {
  if (!service.raft) return;
  const shouldStop =
    locallyExcludedFenced || (shouldDeferScheduling && !openedAsLearner);
  if (shouldStop) {
    service.raft.stopScheduling();
    service.logger.debug(
      PARTITION_SERVICE_LOG_MSG.STOPPED_SCHEDULING_FOR_DEFERRED_ELECTION, {
        replicaId: service.replicaId,
        partitionId: service.partitionId,
      });
    return;
  }
  if (openedAsLearner && !locallyExcludedFenced && shouldDeferScheduling) {
    service.raft.startScheduling?.();
  }
}

function registerTransportHandlerIfPermitted(service, locallyExcludedFenced) {
  if (!service.transport || locallyExcludedFenced) return;
  // Kept as this replica's exact handler identity (owner decision N2).
  service.transportHandler = service.handleTransportMessage.bind(service);
  service.transport.register(service.unifiedAddress, service.transportHandler);
}

async function activateInitialReplicaLeadership(service, locallyExcludedFenced) {
  // A lone replica below its participation gate (a restore that has not
  // replayed to its gate) does not campaign; its scheduling is armed for
  // the gate's opening instead (owner decision O1).
  if (locallyExcludedFenced) {
    service.raft.stopScheduling();
    return;
  }
  if (service.replicaIds.length !== 1) {
    queueInitialPartitionRoleUpdate(service);
    return;
  }
  if (service.raft.readStatus()?.gateOpen === false) {
    service.raft.startScheduling();
    return;
  }
  assertCritical(
    Boolean(service.raft?.campaign),
    PARTITION_SERVICE_ERROR_MSG.SINGLE_REPLICA_RAFT_OWNER_REQUIRED,
    {partitionId: service.partitionId, replicaId: service.replicaId},
  );
  // The campaign's outcome is the port's answer to "can this replica
  // lead its own group": a refusal is a partition that can never serve a
  // write, so initialization fails closed with a typed outcome and
  // releases what it acquired (R11) instead of reporting a leader.
  const campaign = await turnChainValue(service.raft.campaign());
  if (campaign?.outcome !== RAFT_OPERATION_OUTCOME.CORE_OK) {
    await refusePartitionConsensusStartup(service, campaign);
  }
  service.logger.info(PARTITION_SERVICE_LOG_MSG.SINGLE_REPLICA_LEADER, {
    replicaId: service.replicaId,
    partitionId: service.partitionId,
  });
}

function startJoiningLearnerIfEligible(service, locallyExcludedFenced) {
  if (!service.isJoiningExistingGroup || locallyExcludedFenced) {
    return;
  }
  service.role = RaftRole.LEARNER;
  service.seedLearnerPromotionWakeObservation();
  service.logger.info(PARTITION_SERVICE_LOG_MSG.STARTING_AS_LEARNER, {
    replicaId: service.replicaId,
    partitionId: service.partitionId,
    promotionCheckIntervalMs: service.learnerCatchUpCheckIntervalMs,
  });
  service.scheduleLearnerPromotion(
    PARTITION_SERVICE_LEARNER_PROMOTION_SCHEDULE_REASON.INITIAL_DELAY,
  );
}

class PartitionServiceRaftInitBase extends PartitionServiceCoreBase {
  /**
   * Resolve the current raft term when a live raft instance exists; the
   * leadership-state helper passes it with the leadership event so the
   * owner-local canonical leader projection can mint a tenure claim. A null
   * return simply mints no claim — fail-closed.
   * @return {number|null}
   */
  resolveCurrentTermSafe() {
    if (!this.raft) {
      return null;
    }
    try {
      const term = Number(this.raft.readStatus().term);
      return Number.isFinite(term) ? term : null;
    } catch {
      return null;
    }
  }


  /**
   * Report partition initialization progress stage.
   * @param {string} stage - Initialization stage.
   * @param {Object} details - Additional stage details.
   * @private
   */
  reportInitializationStage(stage, details = {}) {
    if (!this.onInitializationStage) {
      return;
    }
    try {
      this.onInitializationStage({
        stage,
        partitionId: this.partitionId,
        replicaId: this.replicaId,
        ...details,
      });
    } catch (error) {
      this.logger.warn(PARTITION_SERVICE_LOG_MSG.INIT_STAGE_CALLBACK_FAILED, {
        partitionId: this.partitionId,
        replicaId: this.replicaId,
        stage,
        error: error.message,
      });
    }
  }
  /**
   * Warm the partition HLC from the maximum HLC over the committed commands of
   * the rs-raft durable store, so a restarted node never emits an HLC below one
   * it previously committed. One-time full scan of the committed prefix at
   * init. NOTE: the rs-raft log is not compacted, so this is
   * O(committed-log-size); it is acceptable because init is not re-entered.
   * A database without the rs-raft record is a no-op; an undecodable
   * committed command fails init closed (the durable log is not trustworthy).
   */
  warmHlcFromCommittedLog() {
    warmHlcFromDurableWitnesses({
      service: this,
      hlcClock: this.hlcClock,
    });
  }
  /**
   * Initialize the partition service.
   * Opens the partition's raft-rs consensus port over its durable store.
   * Requirements: 8.1, 10.1, 10.2, 10.3, 10.4, 10.5
   * @return {Promise<void>}
   */
  initialize() {
    if (this.startupFailure !== null) {
      return Promise.reject(this.startupFailure);
    }
    if (this.isShutdown) {
      return Promise.reject(
        Object.assign(new Error(SERVICE_SHUTDOWN), {code: SERVICE_SHUTDOWN}));
    }
    if (this.initializationSettlement) {
      return this.initializationSettlement;
    }
    if (this.initialized) {
      return Promise.resolve();
    }
    const {promise, resolve, reject} = Promise.withResolvers();
    this.initializationSettlement = promise;
    this.initializeUnserialized().then(resolve, reject).finally(() => {
      if (this.initializationSettlement === promise) {
        this.initializationSettlement = null;
      }
    });
    return promise;
  }
  async initializeUnserialized() {
    if (this.startupFailure !== null) {
      throw this.startupFailure;
    }
    if (this.isShutdown) {
      throw Object.assign(new Error(SERVICE_SHUTDOWN), {code: SERVICE_SHUTDOWN});
    }
    if (this.initialized) {
      return;
    }
    this.reportInitializationStage(PARTITION_SERVICE_INIT_STAGE.STARTING, {
      partitionId: this.partitionId,
      tableId: this.tableId,
      replicaId: this.replicaId,
      nodeId: this.nodeId,
      replicaCount: this.replicaIds.length,
      dbPath: this.dbPath,
    });
    if (!this.suppressLifecycleLogs) {
      this.logger.info(PARTITION_SERVICE_LOG_MSG.INITIALIZING, {
        partitionId: this.partitionId,
        tableId: this.tableId,
        replicaId: this.replicaId,
        nodeId: this.nodeId,
        replicaCount: this.replicaIds.length,
        dbPath: this.dbPath,
      });
    }
    // The whole closed-handle boot block (dir/snapshot fs work, db open +
    // pragmas, legacy-state refusal, schema DDL) is synchronous by design; tag it
    // so bootstrap-batch stalls attribute in the watchdog's siteDeltas
    // instead of reporting as unexplained gaps (round-10).
    trackSyncSection(PARTITION_REPLICA_INIT_SYNC_SECTION_SITE, () => {
      if (this.dbPath !== PARTITION_SERVICE_DEFAULT.MEMORY_DB_PATH) {
        const dbDir = path.dirname(this.dbPath);
        if (!fs.existsSync(dbDir)) {
          fs.mkdirSync(dbDir, {recursive: true});
          this.logger.debug(PARTITION_SERVICE_LOG_MSG.CREATED_PARTITION_DIR, {
            path: dbDir,
          });
        }
      }
      // Snapshot-install boot boundary: resolve pending install remnants
      // while NO handle is open; a nonce conflict fails the boot closed.
      if (this.dbPath !== PARTITION_SERVICE_DEFAULT.MEMORY_DB_PATH) {
        const installResolution = resolvePendingSnapshotInstall({
          replicaDbPath: this.dbPath,
        });
        if (installResolution.outcome ===
            RAFT_SNAPSHOT_INSTALL_OUTCOME.INSTALL_STATE_CONFLICT) {
          throw new Error(
            `${PARTITION_SERVICE_ERROR_MSG.SNAPSHOT_INSTALL_STATE_CONFLICT}: ` +
            `${installResolution.detail}`,
          );
        }
        // Recorded-gap closure (S4): sweep stale transfer staging at the
        // same closed-handle boot boundary — no transfer is in flight
        // during init, so every staged transfer directory here is a
        // leftover.
        cleanupStaleTransferStaging(
          resolveReplicaCheckpointsRoot(this.dbPath));
        cleanupStaleSplitSnapshotFiles(this.dbPath);
      }
      this.reportInitializationStage(PARTITION_SERVICE_INIT_STAGE.OPENING_DB, {
        dbPath: this.dbPath,
      });
      this.db = new Database(this.dbPath);
      this.storageIncarnationId = mintStorageIncarnationId(this.dbPath);
      this.checkpointGeneration = this.checkpointGeneration ?? 0;
      this.db.pragma(REPLICA_DB_PRAGMA.AUTO_VACUUM);
      this.db.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
      this.db.pragma(REPLICA_DB_PRAGMA.SYNCHRONOUS);
      this.db.pragma(REPLICA_DB_PRAGMA.WAL_AUTOCHECKPOINT);
      // Before any DDL and before the port: a database holding the retired
      // backend's consensus state and no rs-raft record is never reused.
      const legacyConsensusState = detectLegacyPartitionConsensusState({
        db: this.db, partitionId: this.partitionId});
      if (legacyConsensusState.outcome ===
          LEGACY_PARTITION_CONSENSUS_OUTCOME.DETECTED) {
        this.db.close();
        this.db = null;
        throw legacyPartitionConsensusStateError(
          legacyConsensusState, this.partitionId);
      }
      // The outcome owner's one format decision, before any DDL: an outcome
      // table of another format (a store written by another build format, or
      // reached through a snapshot image of one) is refused typed, never
      // migrated, and the handle is closed with the refusal.
      try {
        createCommittedStatementOutcomeTable(this.db, this.partitionId, this.tableName);
        openParticipantTransactionStore(this.db);
        ensureMembershipRecoveryTables(this.db);
        if (this.schema || isExactShapeSystemTable(this.tableName)) {
          this.createTable();
        }
        assertUserTableOpenable(this);
      } catch (error) {
        this.db.close();
        this.db = null;
        throw error;
      }
    });
    const locallyExcludedFenced = isLocalReplicaExcludedFenced(this);
    const shouldDeferScheduling = locallyExcludedFenced || this.defersElectionScheduling();
    registerTransportHandlerIfPermitted(this, locallyExcludedFenced);
    this.role = RaftRole.FOLLOWER;
    const config = ConfigurationManager.getInstance();
    const heartbeatMs =
      config.get(CONFIG_KEY.RAFT_HEARTBEAT_INTERVAL_MS) ||
      PARTITION_SERVICE_VALUE.RAFT_HEARTBEAT_DEFAULT_MS;
    const baseElectionMinMs =
      config.get(CONFIG_KEY.RAFT_ELECTION_TIMEOUT_MIN_MS) ||
      PARTITION_SERVICE_VALUE.RAFT_ELECTION_MIN_DEFAULT_MS;
    const baseElectionMaxMs =
      config.get(CONFIG_KEY.RAFT_ELECTION_TIMEOUT_MAX_MS) ||
      PARTITION_SERVICE_VALUE.RAFT_ELECTION_MAX_DEFAULT_MS;
    const tickIntervalMs = config.get(CONFIG_KEY.RAFT_TICK_INTERVAL_MS);
    const {electionMinMs, electionMaxMs} = computeReplicaElectionTimeouts({
      replicaId: this.replicaId,
      replicaIds: this.replicaIds,
      baseElectionMinMs,
      baseElectionMaxMs,
      electionJitterPerReplicaMs:
        PARTITION_SERVICE_VALUE.ELECTION_JITTER_PER_REPLICA_MS,
    });
    this.raftTimingConfig = {
      heartbeatMs,
      baseElectionMinMs,
      baseElectionMaxMs,
      electionMinMs,
      electionMaxMs,
      tickIntervalMs: Number.isFinite(tickIntervalMs) ? tickIntervalMs : null,
    };
    if (this.deferElection) {
      this.logger.debug(
        PARTITION_SERVICE_LOG_MSG.DEFERRING_ELECTION_START,
        {replicaId: this.replicaId, partitionId: this.partitionId},
      );
    }
    // Restart recovery reloads committed state from the durable DB without
    // re-applying entries through applyCommittedEntry, so a fresh HLC clock would
    // not witness already-committed HLCs and could regress below a value this node
    // previously committed. Warm the clock from the max committed HLC on the log.
    this.warmHlcFromCommittedLog();
    // The backend boundary (binding direction addendum §1): the group states
    // its own requirements and the rs-raft backend builds the port. Nothing
    // is read from a global - a backend that needs something absent from
    // this request changes the boundary rather than reaching around it.
    this.raft = await openPartitionConsensusPort(this, {
      [RAFT_OPERATION_PORT_REQUEST.GROUP_ID]: this.partitionId,
      [RAFT_OPERATION_PORT_REQUEST.PEER_ID]: this.replicaId,
      [RAFT_OPERATION_PORT_REQUEST.PEER_ADDRESS]: this.unifiedAddress,
      [RAFT_OPERATION_PORT_REQUEST.BOOTSTRAP_PEER_IDS]: this.replicaIds,
      ...(this.bootstrapMembership === null ? {} : {
        [RAFT_OPERATION_PORT_REQUEST.BOOTSTRAP_MEMBERSHIP]:
          this.bootstrapMembership,
      }),
      [RAFT_OPERATION_PORT_REQUEST.IDENTITY_EXISTED]: this.identityExisted,
      ...(this.identityRecorded === null ? {} : {
        [RAFT_OPERATION_PORT_REQUEST.IDENTITY_RECORDED]:
          this.identityRecorded,
      }),
      [RAFT_OPERATION_PORT_REQUEST.DURABLE_STORAGE]: this.db,
      [RAFT_OPERATION_PORT_REQUEST.TIMING]: this.raftTimingConfig,
      [RAFT_OPERATION_PORT_REQUEST.SUBSTRATE]: hostedConsensusSubstrate(this),
      [RAFT_OPERATION_PORT_REQUEST.DEFER_ELECTION]: shouldDeferScheduling,
      [RAFT_OPERATION_PORT_REQUEST.SEND_TO_PEER]: (peerAddress, envelope) =>
        sendRaftEnvelope(this.transport, peerAddress, envelope),
      // Every peer is addressed from its committed node (C3): never a row.
      [RAFT_OPERATION_PORT_REQUEST.RESOLVE_PEER_ADDRESS]:
        committedPartitionPeerAddress,
      // One committed record per applied entry, inside the transaction
      // that also advances the rs-raft applied state.
      [RAFT_OPERATION_PORT_REQUEST.APPLY_COMMITTED_ENTRY]: (committed) =>
        this.applyCommittedEntry(committed),
      [RAFT_OPERATION_PORT_REQUEST.APPLY_COMMITTED_ENTRY_MODE]:
        RAFT_COMMITTED_ENTRY_APPLY_MODE.SYNCHRONOUS,
      // The seam is a function or null (partition-service-core-base.js); the
      // dispatch's answer settles the runtime's pending snapshot entry
      // (raft-rs-pending-snapshot.js).
      [RAFT_OPERATION_PORT_REQUEST.SNAPSHOT_CATCHUP_NEEDED]: (decision) =>
        this.onSnapshotCatchupNeeded?.(decision) ?? null,
    });
    await this.refuseConsensusHeldAtOpen();
    const openedAsLearner = reconcileOpenedLearnerRole(this);
    // Committed-prefix divergence witness (quest raft-committed-prefix-
    // conflict-livelock): the follower's consensus core surfaces a poisoned
    // committed prefix exactly once per conflict identity instead of
    // retrying an impossible truncation every heartbeat. Log it as the
    // durable operator-visible signal; repair itself rides the existing
    // typed append-fail -> leader catch-up/install route.
    relayPartitionConsensusObservations(this);
    redriveAdmissionsOnMembershipChange(this);
    this.raft.subscribe(
      RAFT_EVENT.COMMITTED_PREFIX_DIVERGENCE,
      (observation) => {
        this.logger.error(
          PARTITION_SERVICE_LOG_MSG.COMMITTED_PREFIX_DIVERGENCE,
          {
            replicaId: this.replicaId,
            partitionId: this.partitionId,
            ...observation,
          },
        );
      },
    );
    applyOpenedConsensusScheduling(
      this,
      locallyExcludedFenced,
      shouldDeferScheduling,
      openedAsLearner,
    );
    // A demotion the port announces is the core's: a lone leader whose group
    // becomes unusable is announced without a role and must stop leading
    // (its writes are refused, not proposed into a broken group). Only a
    // joining learner's catch-up keeps its learner role. Its ticks keep
    // running: the core decides whether it may campaign (a learner never
    // does), and a replica whose ticks stop keeps a stale leader lease.
    const shouldIgnoreDemotionEvent = (eventName) => {
      const isJoiningLearner =
        this.isJoiningExistingGroup === true &&
        isCatchupLearnerRaftRole(this.role);
      return isJoiningLearner && (
        eventName === PARTITION_SERVICE_ROLE.FOLLOWER ||
        eventName === PARTITION_SERVICE_ROLE.CANDIDATE);
    };
    startJoiningLearnerIfEligible(this, locallyExcludedFenced);
    wirePartitionRaftLifecycleEvents(this, shouldIgnoreDemotionEvent);
    // The peers this replica joins are the ones its opened configuration
    // names (owner decision O1), each addressed from its committed node by
    // the port (C3); nothing here reads a row or proposes an admission:
    // a configured peer is a member already.
    const configuredPeers = this.raft.readStatus()?.peers || [];
    const totalPeerCount = configuredPeers.length;
    let joinedPeerCount = 0;
    this.reportInitializationStage(PARTITION_SERVICE_INIT_STAGE.JOINING_PEERS, {
      peerTotal: totalPeerCount,
      peerJoined: joinedPeerCount,
    });
    for (const peer of configuredPeers) {
      if (!this.suppressLifecycleLogs) {
        this.logger.info(PARTITION_SERVICE_LOG_MSG.JOINING_PEER_ADDRESS, {
          peerId: peer.replicaIdentity,
          peerAddress: peer.address,
          addressStatus: peer.addressStatus,
          replicaId: this.replicaId,
          partitionId: this.partitionId,
        });
      }
      joinedPeerCount += 1;
      this.reportInitializationStage(
        PARTITION_SERVICE_INIT_STAGE.JOINED_PEER,
        {
          peerId: peer.replicaIdentity,
          peerAddress: peer.address,
          peerTotal: totalPeerCount,
          peerJoined: joinedPeerCount,
        },
      );
    }
    this.maybeInitializeRebalancer();
    await activateInitialReplicaLeadership(this, locallyExcludedFenced);
    this.startPeriodicSizeUpdates();
    this.startPreparedStateHoldTimeoutSweep();
    await this.updatePartitionSize();
    if (this.isShutdown) {
      throw Object.assign(new Error(SERVICE_SHUTDOWN), {code: SERVICE_SHUTDOWN});
    }
    this.initialized = true;
    this.reportInitializationStage(PARTITION_SERVICE_INIT_STAGE.READY, {
      sizeBytes: this.sizeBytes,
      peerTotal: totalPeerCount,
      peerJoined: joinedPeerCount,
    });
    if (!this.suppressLifecycleLogs) {
      this.logger.info(PARTITION_SERVICE_LOG_MSG.INITIALIZED, {
        partitionId: this.partitionId,
        replicaId: this.replicaId,
        sizeBytes: this.sizeBytes,
      });
    }
    this.emit(PARTITION_SERVICE_EVENT.INITIALIZED, {
      partitionId: this.partitionId,
      replicaId: this.replicaId,
    });
  }
  /**
   * Whether this replica's tick scheduling waits for startElection(): a
   * founder's or a restored voter's deferred election does; a joiner's does
   * not - its core is a learner of its own configuration until the AddNode
   * that admits it is applied, so it cannot campaign, and it is ticked from
   * its opening so its election timer never freezes.
   * @return {boolean}
   * @private
   */
  defersElectionScheduling() {
    return this.deferElection === true && !this.isJoiningExistingGroup;
  }
  /**
   * Refuse initialization when the port opened the group held by its host
   * failure (its durable record could not be read at open), whatever the
   * replica count, releasing what initialization acquired (R11): a replica
   * serves nothing from a record it could not read. Healing in place is for
   * a group that fails while it runs.
   * @return {Promise<void>}
   * @private
   */
  async refuseConsensusHeldAtOpen() {
    await refusePartitionConsensusHeldAtOpen(this, this.raft.readStatus());
  }
  /**
   * Start the Raft election timer.
   * Call this after all replicas in the group have been created and registered.
   * This prevents election storms when multiple replicas are created on the same node.
   * If deferElection was false, this is a no-op (election already started).
   */
  startElection() {
    if (isLocalReplicaExcludedFenced(this)) return;
    startPartitionElectionScheduling(this);
  }
  /**
   * Apply raft timing configuration to this live replica.
   * @param {Object} timingConfig
   * @param {number} timingConfig.heartbeatIntervalMs
   * @param {number} timingConfig.electionTimeoutMinMs
   * @param {number} timingConfig.electionTimeoutMaxMs
   * @param {number} [timingConfig.tickIntervalMs]
   * @return {boolean} True when applied to an initialized raft instance.
   */
  applyRaftTimingConfig(timingConfig = {}) {
    const heartbeatMs = timingConfig.heartbeatIntervalMs;
    const baseElectionMinMs = timingConfig.electionTimeoutMinMs;
    const baseElectionMaxMs = timingConfig.electionTimeoutMaxMs;
    const previousTickIntervalMs =
      this.raftTimingConfig?.tickIntervalMs || null;
    const hasTickInterval = Object.prototype.hasOwnProperty.call(
      timingConfig,
      'tickIntervalMs',
    );
    const tickIntervalMs = timingConfig.tickIntervalMs;
    if (
      !Number.isFinite(heartbeatMs) ||
      !Number.isFinite(baseElectionMinMs) ||
      !Number.isFinite(baseElectionMaxMs) ||
      (hasTickInterval &&
        (!Number.isFinite(tickIntervalMs) || tickIntervalMs <= 0)) ||
      baseElectionMinMs > baseElectionMaxMs
    ) {
      return false;
    }
    const {electionMinMs, electionMaxMs, jitterMs} =
      computeReplicaElectionTimeouts({
        replicaId: this.replicaId,
        replicaIds: this.replicaIds,
        baseElectionMinMs,
        baseElectionMaxMs,
        electionJitterPerReplicaMs:
          PARTITION_SERVICE_VALUE.ELECTION_JITTER_PER_REPLICA_MS,
      });
    this.raftTimingConfig = {
      heartbeatMs,
      baseElectionMinMs,
      baseElectionMaxMs,
      electionMinMs,
      electionMaxMs,
      tickIntervalMs: hasTickInterval ?
        tickIntervalMs :
        this.raftTimingConfig?.tickIntervalMs || null,
    };
    activateDeferredFounderSchedulingIfNeeded(this);
    const shouldRearmTimer =
      !this.defersElectionScheduling() || this.electionStarted;
    const outcome = applyPortRaftTimingConfig(this, {
      heartbeatMs,
      electionMinMs,
      electionMaxMs,
      hasTickInterval,
      tickIntervalMs,
      previousTickIntervalMs,
      rearmTimer: shouldRearmTimer,
    });
    if (outcome.logExtra) {
      this.logger.info(PARTITION_SERVICE_LOG_MSG.APPLIED_RUNTIME_RAFT_TIMING, {
        partitionId: this.partitionId,
        replicaId: this.replicaId,
        heartbeatMs,
        electionMinMs,
        electionMaxMs,
        tickIntervalMs: hasTickInterval ? tickIntervalMs : null,
        ...outcome.logExtra,
        jitterMs,
        rearmTimer: shouldRearmTimer,
      });
    }
    return outcome.applied;
  }
  effectiveRaftTiming() {
    return readPortEffectiveRaftTiming(this.raft);
  }
  /**
   * Apply raft provider tick interval when supported by the active provider.
   * @param {number} tickIntervalMs
   * @return {boolean} True when applied to a live raft instance.
   */
  applyRuntimeTickInterval(tickIntervalMs) {
    if (
      !this.raft ||
      !Number.isFinite(tickIntervalMs) ||
      tickIntervalMs <= 0
    ) {
      return false;
    }
    // Reconfiguring the tick is synchronous work: its turn settles here.
    const configured = this.raft.configureTick({tickIntervalMs});
    return configured.settled &&
      configured.result.outcome === RAFT_OPERATION_OUTCOME.CORE_OK;
  }
  /**
   * Create the table based on schema (DDL owner:
   * partition-service-table-bootstrap.js).
   * @private
   */
  createTable() {
    createPartitionServiceTable(this);
  }
}
export {PartitionServiceRaftInitBase};
