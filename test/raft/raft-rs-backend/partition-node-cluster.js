// A cluster whose peers are real partition operation ports: each one is what
// `createRaftRsOperationPort(request)` returned for a request shaped exactly
// as `PartitionService` shapes it.
//
// Nothing here is a raft-rs concept. The driver hands each peer the group's
// own requirements - the RAFT_OPERATION_PORT_REQUEST fields PartitionService
// hands its backend, read off the contract owner so a field renamed or removed
// breaks the driver rather than being silently absent - a database file of
// its own, and a transport
// that moves envelopes between inboxes. It owns no Raft logic, no peer
// identity, no configuration and no expectation: the peer ids the core uses
// are the ones raft-rs registered, and the driver asks the backend for
// them rather than choosing them.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import {SQLITE_STORE_PRAGMA} from '../../../src/storage/sqlite-store-constants.js';
import {RAFT_RS_SYNCHRONOUS_PRAGMA} from
  '../../../src/raft/raft-rs-durable-store-constants.js';

import {
  RAFT_COMMITTED_ENTRY_APPLY_MODE,
  RAFT_OPERATION_PORT_REQUEST,
} from '../../../src/raft/raft-operation-port-request.js';
import {genesisStamp} from
  '../../../src/raft/raft-committed-membership-stamp.js';
import {raftRsLifecycleAdministration} from
  '../../../src/raft/raft-rs-lifecycle-administration.js';
import {setActualCoreEntryObserver} from
  '../../../src/raft/raft-rs-runtime-owner.js';
import {RaftRsPeerIdentityRegistry} from
  '../../../src/raft/raft-rs-peer-identity.js';
import {createRaftRsOperationPort} from '../../../src/raft/raft-rs-operation-port.js';
import {tuningOf} from '../../../src/raft/raft-rs-runtime-tuning.js';
import {VirtualTimeSource} from '../../../src/time/time-source.js';
import {buildDeliveryEnvelope} from
  '../../../src/transport/transport-semantic-outcome.js';

const TEMP_PREFIX = 'raft-rs-real-partition-';
const DB_SUFFIX = '.sqlite';
const ADDRESS_PREFIX = 'raft-rs://replica-';
const NO_LEADER = '0';
// What a fixture's in-process hand-off to a peer answers: the transport
// owner's delivered outcome, as the router answers a delivered message.
const DELIVERED_TO_PEER = buildDeliveryEnvelope({acknowledged: true});

// The timing a partition group hands its backend. Long enough that only the
// peer the test ticks can time out.
const PARTITION_TIMING = Object.freeze({
  heartbeatMs: 50,
  electionMinMs: 150,
  electionMaxMs: 300,
  tickIntervalMs: 10,
});

// The services rows a replica caches. Shaped like Lagrange's own: one row per
// replica of one partition, carrying a lifecycle status. They exist here to
// be hostile - rewritten between settle rounds - and the point of the test is
// that nothing the backend does reads them.
const SERVICES_DDL =
  'CREATE TABLE IF NOT EXISTS services (' +
  'service_id TEXT PRIMARY KEY, partition_id TEXT, service_type TEXT, ' +
  'status TEXT)';

/**
 * One replica: its own database file, the request it was built from, and the
 * node its backend returned.
 */
class PartitionReplica {
  /**
   * @param {Object} parts - The replica's parts.
   */
  constructor({replicaId, dbFile, db, request, node}) {
    this.replicaId = replicaId;
    this.dbFile = dbFile;
    this.db = db;
    this.request = request;
    this.node = node;
    this.inbox = [];
    this.appliedCommands = [];
  }
}

/**
 * A partition on the experimental backend, driven through the real seam.
 */
class PartitionNodeCluster {
  /**
   * @param {Object} options - The partition's shape.
   * @param {string} options.partitionId - The group.
   * @param {Array<string>} options.replicaIds - Logical Lagrange replica ids.
   * @param {Object} [options.founderNodeIds] - The founding placement the
   *   GENESIS stamp commits ({replicaId: nodeId}); none by default.
   */
  constructor({partitionId, replicaIds, substrateFor = null,
    sendFor = null, resolveFor = null, applyFor = null,
    wrapDatabase = null, timingFor = null, tempRoot = os.tmpdir(),
    founderNodeIds = {}}) {
    this.partitionId = partitionId;
    this.founderNodeIds = Object.freeze({...founderNodeIds});
    this.replicaIds = [...replicaIds];
    this.substrateFor = substrateFor;
    this.sendFor = sendFor;
    this.resolveFor = resolveFor;
    this.applyFor = applyFor;
    this.wrapDatabase = wrapDatabase;
    this.timingFor = timingFor;
    this.coreEntries = [];
    this.isolated = new Set();
    this.directory = fs.mkdtempSync(path.join(tempRoot, TEMP_PREFIX));
    setActualCoreEntryObserver((observation) => {
      this.coreEntries.push(observation);
    });
    this.replicas = new Map();
    for (const replicaId of this.replicaIds) {
      this.replicas.set(replicaId, this.buildReplica(replicaId, replicaIds));
    }
    this.tickers = [replicaIds[0]];
  }

  /**
   * @param {string} replicaId - The logical replica.
   * @return {string} The unified address the partition resolves for it.
   */
  addressOf(replicaId) {
    return `${ADDRESS_PREFIX}${replicaId}`;
  }

  /**
   * @param {string} address - An address this partition resolved.
   * @return {string} The replica behind it.
   * @private
   */
  replicaIdOf(address) {
    return address.slice(ADDRESS_PREFIX.length);
  }

  /**
   * @param {string} replicaId - The replica.
   * @return {string} Its database file.
   */
  dbFileOf(replicaId) {
    return path.join(this.directory, `${replicaId}${DB_SUFFIX}`);
  }

  /**
   * The request one replica hands its backend, in the contract owner's own
   * field names.
   * @param {string} replicaId - The replica.
   * @param {Array<string>} bootstrapReplicaIds - The group's founding members.
   * @param {Object} db - The replica's own database.
   * @return {Object} The request.
   * @private
   */
  requestFor(replicaId, bootstrapReplicaIds, db) {
    const replicaOf = () => this.replicas.get(replicaId);
    return {
      [RAFT_OPERATION_PORT_REQUEST.GROUP_ID]: this.partitionId,
      [RAFT_OPERATION_PORT_REQUEST.PEER_ID]: replicaId,
      [RAFT_OPERATION_PORT_REQUEST.PEER_ADDRESS]: this.addressOf(replicaId),
      [RAFT_OPERATION_PORT_REQUEST.BOOTSTRAP_PEER_IDS]: bootstrapReplicaIds,
      // The founding members' GENESIS stamp, as the founding provisioner and
      // the seed phase hand it (a join passes its own stamp in extraRequest;
      // the port refuses an absent one).
      [RAFT_OPERATION_PORT_REQUEST.BOOTSTRAP_MEMBERSHIP]:
        genesisStamp(bootstrapReplicaIds, Object.fromEntries(
          Object.entries(this.founderNodeIds).filter(([replicaId]) =>
            bootstrapReplicaIds.includes(replicaId)))),
      [RAFT_OPERATION_PORT_REQUEST.DURABLE_STORAGE]: db,
      [RAFT_OPERATION_PORT_REQUEST.TIMING]: this.timingFor === null ?
        PARTITION_TIMING : this.timingFor(replicaId),
      [RAFT_OPERATION_PORT_REQUEST.SUBSTRATE]:
        this.substrateFor === null ? {} : this.substrateFor(replicaId),
      [RAFT_OPERATION_PORT_REQUEST.DEFER_ELECTION]: true,
      [RAFT_OPERATION_PORT_REQUEST.SEND_TO_PEER]: (peerAddress, packet) => {
        if (this.sendFor) {
          const result = this.sendFor(replicaId, peerAddress, packet);
          if (result !== undefined) {
            return result;
          }
        }
        this.queue(replicaId, peerAddress, packet);
        return DELIVERED_TO_PEER;
      },
      [RAFT_OPERATION_PORT_REQUEST.RESOLVE_PEER_ADDRESS]: (peerReplicaId) => {
        if (this.resolveFor) {
          const resolved = this.resolveFor(replicaId, peerReplicaId);
          if (resolved !== undefined) {
            return resolved;
          }
        }
        return this.addressOf(peerReplicaId);
      },
      // The port hands the application one frozen committed record; the
      // driver keeps the decoded command, applied only once its transaction
      // commits.
      [RAFT_OPERATION_PORT_REQUEST.APPLY_COMMITTED_ENTRY]: ({command,
        index, term, effects}) => {
        if (this.applyFor) {
          this.applyFor(replicaId, command, {index, term, effects});
        }
        effects.afterCommit.push(() =>
          replicaOf().appliedCommands.push(command));
      },
      [RAFT_OPERATION_PORT_REQUEST.APPLY_COMMITTED_ENTRY_MODE]:
        RAFT_COMMITTED_ENTRY_APPLY_MODE.SYNCHRONOUS,
      [RAFT_OPERATION_PORT_REQUEST.SNAPSHOT_CATCHUP_NEEDED]: () => undefined,
    };
  }

  /**
   * Build one replica through the seam.
   * @param {string} replicaId - The replica.
   * @param {Array<string>} bootstrapReplicaIds - The founding members.
   * @return {PartitionReplica} The replica.
   * @private
   */
  buildReplica(replicaId, bootstrapReplicaIds, extraRequest = {}) {
    const dbFile = this.dbFileOf(replicaId);
    const openedDatabase = new Database(dbFile);
    // Use the partition's WAL journal, retaining FULL synchronization for ALL
    // fixture commits, including every reopen. WAL's connection default can
    // be NORMAL, so select FULL explicitly rather than relying on that default.
    openedDatabase.pragma(SQLITE_STORE_PRAGMA.JOURNAL_MODE_WAL);
    openedDatabase.pragma(RAFT_RS_SYNCHRONOUS_PRAGMA.SET_FULL);
    assert.equal(openedDatabase.pragma('journal_mode', {simple: true}), 'wal',
      'partition fixture must use the production WAL journal');
    assert.equal(openedDatabase.pragma(RAFT_RS_SYNCHRONOUS_PRAGMA.READ,
      {simple: true}), RAFT_RS_SYNCHRONOUS_PRAGMA.FULL_LEVEL,
    'partition fixture must retain FULL synchronization');
    const db = this.wrapDatabase ?
      this.wrapDatabase(replicaId, openedDatabase) : openedDatabase;
    db.exec(SERVICES_DDL);
    const request = {
      ...this.requestFor(replicaId, bootstrapReplicaIds, db),
      ...extraRequest,
    };
    const replica = new PartitionReplica({
      replicaId, dbFile, db, request, node: null});
    replica.extraRequest = extraRequest;
    this.replicas.set(replicaId, replica);
    replica.node = createRaftRsOperationPort(request);
    return replica;
  }

  /**
   * @param {string} replicaId - The replica.
   * @return {PartitionReplica} Its parts.
   */
  replica(replicaId) {
    return this.replicas.get(replicaId);
  }

  /**
   * @param {string} replicaId - The replica.
   * @return {Object} The node the operation port for it.
   */
  node(replicaId) {
    return this.replica(replicaId).node;
  }

  /** @return {number} Actual binding entries observed outside the port. */
  coreEntryCount() {
    return this.coreEntries.length;
  }

  /**
   * Tick through whichever semantic boundary the selected tree supplies.
   * @param {string} replicaId - The replica.
   * @return {Object} The port's turn (raft-rs-turn-answer.js).
   */
  tick(replicaId) {
    return this.node(replicaId).tick();
  }

  /**
   * Fixture-only lifecycle actuation, kept separate from the returned value.
   * The redesigned tree replaces the retired backend fallback with the
   * lifecycle-administration test fixture command.
   * @param {string} replicaId - The replica.
   * @param {string} reason - Why its logical identity is terminal.
   */
  retireReplica(replicaId, reason) {
    return raftRsLifecycleAdministration.retireReplica(
      replicaId, reason, {groupId: this.partitionId,
        runtime: this.node(replicaId)});
  }

  /**
   * The raft peer id the BACKEND registered for a replica. The driver never
   * chooses one.
   * @param {string} replicaId - The replica.
   * @return {string} The registered identity.
   */
  raftPeerIdOf(replicaId) {
    return this.node(replicaId).readStatus().peerId;
  }

  /**
   * The transport: hold an envelope for its recipient. An isolated replica
   * neither sends nor receives, which is how a peer is cut off from the
   * cluster without being stopped.
   * @param {string} fromReplicaId - Who sent it.
   * @param {string} address - Where it is going.
   * @param {Object} envelope - The envelope.
   * @private
   */
  queue(fromReplicaId, address, envelope) {
    const toReplicaId = this.replicaIdOf(address);
    if (this.isolated.has(fromReplicaId) || this.isolated.has(toReplicaId)) {
      return;
    }
    const replica = this.replicas.get(toReplicaId);
    if (replica) {
      replica.inbox.push(envelope);
    }
  }

  /**
   * Cut one replica off from the cluster.
   * @param {string} replicaId - The replica.
   */
  isolate(replicaId) {
    this.isolated.add(replicaId);
    this.replica(replicaId).inbox.length = 0;
  }

  /**
   * Let it talk again.
   * @param {string} replicaId - The replica.
   */
  heal(replicaId) {
    this.isolated.delete(replicaId);
  }

  /** Deliver everything the transport is holding. */
  deliverAll() {
    for (const replica of this.replicas.values()) {
      const pending = replica.inbox.splice(0, replica.inbox.length);
      for (const envelope of pending) {
        replica.node.step(envelope);
      }
      if (pending.length > 0) {
        replica.node.tick();
      }
    }
  }

  /**
   * Tick the chosen replicas, deliver, and run `between` each round, until a
   * predicate holds.
   * @param {Function} untilTrue - What the partition is waiting for.
   * @param {Object} [options] - {rounds, between}.
   * @return {boolean} Whether it held.
   */
  settle(untilTrue, {rounds = 200, between = null} = {}) {
    for (let round = 0; round < rounds; round += 1) {
      if (untilTrue()) {
        return true;
      }
      for (const replicaId of this.tickers) {
        this.node(replicaId).tick();
      }
      this.deliverAll();
      if (between) {
        between(round);
      }
    }
    return untilTrue();
  }

  /**
   * What the core itself says about a replica.
   * @param {string} replicaId - The replica.
   * @return {Object} The core's own status.
   */
  coreStatus(replicaId) {
    const status = this.node(replicaId).readStatus();
    const raftState = {
      'follower': 0,
      'candidate': 1,
      'leader': 2,
      'pre-candidate': 3,
    }[status.role];
    return {
      id: status.peerId,
      term: String(status.term),
      commit: String(status.commitIndex),
      lead: status.leaderId === null ? NO_LEADER :
        this.raftPeerIdOf(status.leaderId),
      raftState,
      promotable: status.confState.voters.includes(status.peerId),
    };
  }

  /**
   * The configuration the core holds for a replica.
   * @param {string} replicaId - The replica.
   * @return {Object} The ConfState.
   */
  coreConfState(replicaId) {
    return this.node(replicaId).readStatus().confState;
  }

  /**
   * Propose one configuration change on the current leader, through the core
   * primitive. Membership POLICY is the caller's; this only carries it.
   * @param {Array<Object>} changes - ConfChangeSingle shapes.
   * @param {number} transition - The ConfChangeTransition.
   * @param {string} leader - The replica the caller measured as leading.
   */
  proposeConfigurationChange(changes, transition, leader) {
    this.node(leader).proposeConfChange({transition, changes});
    this.node(leader).tick();
  }

  /**
   * @return {string|null} The replica every peer agrees leads, or null.
   */
  leaderReplicaId() {
    const leads = new Set([...this.replicas.keys()]
      .map((replicaId) => this.coreStatus(replicaId).lead));
    if (leads.size !== 1 || leads.has(NO_LEADER)) {
      return null;
    }
    const [lead] = [...leads];
    return [...this.replicas.keys()]
      .find((replicaId) => this.raftPeerIdOf(replicaId) === lead) ?? null;
  }

  /**
   * Propose one command through the node the operation port.
   * @param {string} replicaId - The proposing replica.
   * @param {*} command - The command (a JSON value).
   * @return {Object} The port's turn (raft-rs-turn-answer.js).
   */
  propose(replicaId, command) {
    return this.node(replicaId).propose(command);
  }

  /**
   * Add a replica to this partition after formation: its own file, its own
   * request, built through the same seam with the committed voters as its
   * bootstrap members.
   * @param {string} replicaId - The joining replica.
   * @param {Array<string>} bootstrapReplicaIds - What it starts from.
   * @param {Object} [extraRequest] - Further request fields in the contract
   *   owner's names (a bootstrap membership stamp).
   * @return {PartitionReplica} The new replica.
   */
  addReplica(replicaId, bootstrapReplicaIds, extraRequest = {}) {
    // Lagrange's own workflow step: every existing peer is told the joining
    // replica's logical name, so it can address the identity that name
    // derives to. Nothing discovers the joiner from a row.
    const identities = new Set();
    for (const existing of this.replicas.values()) {
      identities.add(new RaftRsPeerIdentityRegistry(existing.db)
        .registerReplica(replicaId));
    }
    this.replicaIds.push(replicaId);
    const joined = this.buildReplica(replicaId, bootstrapReplicaIds,
      extraRequest);
    identities.add(joined.node.readStatus().peerId);
    if (identities.size !== 1) {
      throw new Error('every peer must derive the same identity for one ' +
        `replica; they derived ${[...identities].join(', ')}`);
    }
    return joined;
  }

  /**
   * Restart one replica: close the node and its database, then build it again
   * from the SAME file through the same seam.
   * @param {string} replicaId - The replica.
   * @return {PartitionReplica} The restarted replica.
   */
  restart(replicaId) {
    const replica = this.replica(replicaId);
    const bootstrap =
      replica.request[RAFT_OPERATION_PORT_REQUEST.BOOTSTRAP_PEER_IDS];
    if (typeof replica.node.close === 'function') {
      replica.node.close();
    } else {
      replica.node.end();
    }
    replica.db.close();
    return this.buildReplica(replicaId, bootstrap, replica.extraRequest);
  }

  /**
   * Write one replica's services rows. They are cache rows, and nothing the
   * backend does may read them.
   * @param {string} replicaId - Whose cache.
   * @param {Array<Object>} rows - {serviceId, status}.
   */
  writeServiceRows(replicaId, rows) {
    const {db} = this.replica(replicaId);
    db.prepare('DELETE FROM services').run();
    const insert = db.prepare(
      'INSERT INTO services (service_id, partition_id, service_type, status) ' +
      'VALUES (?, ?, ?, ?)');
    for (const row of rows) {
      insert.run(row.serviceId, this.partitionId, 'PARTITION', row.status);
    }
  }

  /** Close every node and database and remove the directory. */
  dispose() {
    for (const replica of this.replicas.values()) {
      try {
        if (typeof replica.node.close === 'function') {
          replica.node.close();
        } else {
          replica.node.end();
        }
      } catch {
        // A trapped runtime cannot free a handle; the files still close.
      }
      try {
        replica.db.close();
      } catch {
        // Already closed by a restart.
      }
    }
    fs.rmSync(this.directory, {recursive: true, force: true});
  }
}

// The queued-delivery scaffolding two scenario harnesses shared: a virtual
// clock, an envelope queue the cluster's `sendFor` fills through `enqueue`, and
// delivery, settling and heartbeat driving over the leader's port. A scenario
// subclass builds its own `this.cluster` and measurement counters.
class QueuedPartitionScenario {
  constructor({leaderId, settleLimit}) {
    this.clock = new VirtualTimeSource({startMs: 0});
    this.queue = [];
    this.leaderId = leaderId;
    this.settleLimit = settleLimit;
  }

  enqueue(from, address, envelope) {
    this.queue.push({from, to: this.cluster.replicaIdOf(address), envelope});
    return DELIVERED_TO_PEER;
  }

  port(replicaId) {
    return this.cluster.node(replicaId);
  }

  deliver(predicate) {
    const selected = [];
    const kept = [];
    for (const item of this.queue.splice(0)) {
      (predicate(item) ? selected : kept).push(item);
    }
    this.queue.push(...kept);
    for (const item of selected) {
      this.port(item.to).step(item.envelope);
    }
    this.clock.advance(0);
    return selected;
  }

  settle() {
    for (let round = 0; round < this.settleLimit; round += 1) {
      if (this.queue.length === 0) return;
      this.deliver(() => true);
    }
    throw new Error('the partition did not settle');
  }

  leaderTicksOneHeartbeat() {
    const heartbeatTicks = tuningOf(
      this.cluster.replica(this.leaderId).request.timing,
    ).heartbeatTick;
    for (let tick = 0; tick < heartbeatTicks; tick += 1) {
      this.port(this.leaderId).tick();
    }
  }
}

export {
  DELIVERED_TO_PEER, PARTITION_TIMING, PartitionNodeCluster,
  QueuedPartitionScenario,
};
