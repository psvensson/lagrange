import {test} from '../../src/test-helpers/tap.js';
import {
  MembershipPublicationCoordinatorReconcile,
} from '../../src/control-plane/membership-publication-coordinator-reconcile.js';
import {
  DEFERRED_CATCHUP_FAILURE_BACKOFF_MAX_MS,
  applyDeferredCatchupFailureBackoff,
  resolveDeferredPropagatedCatchupCooldownMs,
} from '../../src/control-plane/membership-publication-coordinator-reconcile-helpers.js';
import {PRIORITY_CONTROL_PLANE_TABLE_IDS} from
  '../../src/bootstrap/system-partition-classification.js';
import {buildMembershipPublicationRow} from
  '../../src/control-plane/membership-publication-planning-evidence.js';
import {MEMBERSHIP_PUBLICATION_STATUS} from
  '../../src/control-plane/membership-publication-row-contract.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {hydrateCdcPropagatedTablesFromAuthority} from
  '../../src/cdc/cdc-integration-service-authoritative-catchup.js';
import {applyCDCIntegrationServiceCacheVisibilityWait} from
  '../../src/cdc/cdc-integration-service-cache-visibility-wait.js';
import {AUTHORITATIVE_READ_SOURCE} from
  '../../src/cdc/cdc-integration-service-shared-constants.js';
import {TABLES} from '../../src/constants/index.js';
import {CDC_PROPAGATED_TABLES} from '../../src/cache/cdc-table-policy.js';
import {INITIAL_PARTITION_IDS} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {buildControlPlaneReadAuthority} from
  '../../src/control-plane/control-plane-system-table-gateway-read-contracts.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
  CONTROL_PLANE_READ_LEADER_MODE,
} from
  '../../src/control-plane/control-plane-system-table-gateway-constants.js';

// CL-001 variant D — a non-write-leader's control_plane_publications cache is fed
// only by the leader's point-in-time CDC fan-out (leader-gated, no replay). A node
// that missed the fan-out window stays permanently stale: getLatestPublicationRowSync
// freezes at a stale epoch while the cluster advances, surfacing as the harness
// `publication_epochs_disagree` consistency mismatch. The fix makes a DEFERRING
// non-write-leader pull its publications cache forward from the authoritative owner
// (reusing the CL-014 catch-up), rate-limited so it does not read on every tick.
//
// These falsifiers drive the REAL reconcileClusterMembership defer branch, the REAL
// refreshDeferredPublicationsCacheFromAuthority, the REAL CL-014 hydrate, the REAL
// cache-repair mixin + cache merge, and the REAL getLatestPublicationRowSync read —
// the only stub is the authoritative read transport (the owner-RPC lane boundary).

const PUBLICATIONS = TABLES.CONTROL_PLANE_PUBLICATIONS;
const MEMBERS = Object.freeze(['N1', 'N2', 'N3']);

function publicationRow(epoch, nowMs) {
  return buildMembershipPublicationRow({
    candidate: {
      publicationEpoch: epoch,
      publishedActiveNodeIds: MEMBERS,
      publisherNodeId: 'N1',
      requiredAckNodeIds: MEMBERS,
      acknowledgedNodeIds: MEMBERS,
    },
    status: MEMBERSHIP_PUBLICATION_STATUS.PUBLISHED,
    nowMs,
    publicationId: `pub-${epoch}`,
  });
}

// Real applyAuthoritativeCacheRepair / applyAuthoritativeCacheSweep via the
// production mixin (not a hand-rolled mock) bound to a real SystemTableCache.
class CacheRepairHost {}
applyCDCIntegrationServiceCacheVisibilityWait(CacheRepairHost);

function makeAuthorityService(
  cache,
  authorityRows,
  authoritativeTable = PUBLICATIONS,
) {
  const service = Object.create(CacheRepairHost.prototype);
  service.cacheMutationTarget = cache;
  service.getPrimaryKeyField = () => 'publication_id';
  service.executeAuthoritativeSystemTableRead = async (tableName) => ({
    success: true,
    source: AUTHORITATIVE_READ_SOURCE.OWNER_RPC_LANE,
    rows: tableName === authoritativeTable ? authorityRows : [],
    readAuthorityWitness: {
      state: 'observed',
      partitionId: INITIAL_PARTITION_IDS[tableName],
      role: RAFT_ROLE.LEADER,
      servingNodeId: 'N1',
      servingReplicaId: `${INITIAL_PARTITION_IDS[tableName]}-r1`,
      observedAtMs: 5000,
    },
  });
  service.logger = {warn() {}, info() {}, debug() {}, error() {}};
  // The method form the coordinator invokes (CDCIntegrationService exposes this).
  service.hydrateCdcPropagatedTablesFromAuthority = (opts) =>
    hydrateCdcPropagatedTablesFromAuthority(service, opts);
  return service;
}

function makeDeferringCoordinator({cache, cdcIntegrationService, now}) {
  const coordinator = Object.create(MembershipPublicationCoordinatorReconcile.prototype);
  coordinator.nodeId = 'N1';
  coordinator.logger = {warn() {}, info() {}, debug() {}, error() {}};
  coordinator.buildOwnerKey = () => 'owner-key';
  coordinator._emitConvergenceDecisionTrace = () => {};
  // Force the not-write-leader defer branch.
  coordinator.resolveIsControlPlanePublicationsWriteLeader = () => false;
  coordinator.now = now || (() => 1000);
  coordinator.systemTableCache = cache;
  coordinator.cdcIntegrationService = cdcIntegrationService;
  return coordinator;
}

// A follower exercised through the REAL periodic owner-driver
// (driveOwnerMembershipReconcile). resolveControlPlanePublicationsLeadership reads
// canWriteSystemTableLocally (false here) then the cache PARTITIONS/SERVICES leader
// rows (absent on a publications-only cache) → resolves isLeader=false, the !isLeader
// branch this fix targets. No reconcileQueue / demand-driven reason is enqueued — the
// only thing that can advance a steady follower's stale epoch is this periodic tick.
function makeFollowerDriverCoordinator({cache, cdcIntegrationService, now}) {
  const coordinator = makeDeferringCoordinator({cache, cdcIntegrationService, now});
  coordinator.ownerMembershipReconcileInFlight = false;
  coordinator.ownerDriverPredicateSnapshot = undefined;
  coordinator.ownerDriverSnapSnapshot = undefined;
  return coordinator;
}

test('CL-001 variant D: a deferring non-write-leader pulls its stale publications ' +
  'cache forward to the cluster-committed epoch (end-to-end through the real path)',
async (t) => {
  const cache = new SystemTableCache();
  // This node only ever saw epoch 19 — it missed the fan-out for epochs 20..40.
  cache.applySystemTableChange(
    PUBLICATIONS, 'UPSERT', publicationRow(19, 1000), {causeId: 'seed-stale'});
  // The authoritative owner (current write-leader) is at epoch 40.
  const service = makeAuthorityService(cache, [publicationRow(40, 2000)]);
  const coordinator = makeDeferringCoordinator(
    {cache, cdcIntegrationService: service, now: () => 5000});

  t.equal(coordinator.getLatestPublicationRowSync().publicationEpoch, 19,
    'exposed epoch starts stale at 19 (missed the CDC fan-out window)');

  const result = await coordinator.reconcileClusterMembership();
  t.equal(result.deferred, true, 'a non-write-leader still defers the reconcile');

  t.equal(coordinator.getLatestPublicationRowSync().publicationEpoch, 40,
    'the defer path triggered the authoritative catch-up — exposed epoch converged ' +
    'to the cluster-committed epoch 40');
});

test('CL-001 variant D: the deferred catch-up is rate-limited to one authoritative ' +
  'read per cooldown and scoped to control_plane_publications', async (t) => {
  let clock = 1000;
  const seen = [];
  const spyService = {
    hydrateCdcPropagatedTablesFromAuthority: (opts) => {
      seen.push(opts);
      return Promise.resolve(null);
    },
  };
  const coordinator = makeDeferringCoordinator(
    {cache: new SystemTableCache(), cdcIntegrationService: spyService, now: () => clock});

  const publicationsSweeps = () =>
    seen.filter((opts) => Array.isArray(opts?.tables) &&
      opts.tables.includes(PUBLICATIONS));

  await coordinator.reconcileClusterMembership();
  t.equal(publicationsSweeps().length, 1, 'the first defer triggers a catch-up');
  t.same(publicationsSweeps()[0], {
    tables: [PUBLICATIONS],
    readAuthority: buildControlPlaneReadAuthority({
      authoritativeReadMode:
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_PREFERRED,
      leaderMode: CONTROL_PLANE_READ_LEADER_MODE.PREFERRED,
    }),
  },
  'the catch-up is scoped to control_plane_publications only and routes through ' +
    'the authoritative owner pinned to the leader by one authority token');

  clock += 4000; // still within the 5000ms cooldown
  await coordinator.reconcileClusterMembership();
  t.equal(publicationsSweeps().length, 1,
    'a second defer within the cooldown does NOT issue another authoritative read');

  clock += 2000; // now past the cooldown since the last read
  await coordinator.reconcileClusterMembership();
  t.equal(publicationsSweeps().length, 2,
    'after the cooldown elapses the catch-up runs again');
});

// GCP run 2026-08-30T15-30-04: the one-shot join-time CL-014 catch-up hydrates every
// CDC-propagated table once; the publications sweep above re-reads publications only.
// A `services` row inserted 31 s AFTER a joiner's one-shot hydration, whose leader
// fan-out update was dropped ('No row found for CDC update', no repairing event),
// therefore never converged: that joiner's routing snapshot held
// canonicalLeaderServiceCount 0 for ten minutes and every distributed write it
// coordinated to the partition timed out. These falsifiers drive the REAL defer
// branch, the REAL sibling sweep and the REAL CL-014 hydrate.
test('late-services-row-converges-after-one-shot-hydration: a services row that ' +
  'landed after the one-shot hydration and missed its fan-out converges on the ' +
  'steady-state defer tick', async (t) => {
  const cache = new SystemTableCache();
  const lateServicesRow = {
    service_id: 'svc-tbl-d915-p1-leader',
    partition_id: 'tbl-d915-p1',
    node_id: '20de1da9',
    status: 'ACTIVE',
    role: 'leader',
  };
  const service = makeAuthorityService(
    cache,
    [lateServicesRow],
    TABLES.SERVICES,
  );
  service.getPrimaryKeyField = () => 'service_id';
  const coordinator = makeDeferringCoordinator(
    {cache, cdcIntegrationService: service, now: () => 5000});

  t.equal(cache.getAll(TABLES.SERVICES).length, 0,
    'the joiner has no services row for the result-table partition (the fan-out ' +
    'update was dropped after its one-shot hydration)');

  const result = await coordinator.reconcileClusterMembership();
  t.equal(result.deferred, true, 'a non-write-leader still defers the reconcile');

  const rows = cache.getAll(TABLES.SERVICES);
  t.equal(rows.length, 1,
    'the steady-state defer tick hydrated the missed services row (RED before the ' +
    'fix: the sweep only ever re-read control_plane_publications)');
  t.equal(rows[0].partition_id, 'tbl-d915-p1',
    'the converged row is the canonical leader row the coordinator writes through');
});

test('steady-state-hydration-covers-routing-tables: the sibling sweep asks for ' +
  'the routing-relevant CDC-propagated tables, on its own cooldown, with an ' +
  'owner-preferred read and one attempt per table', async (t) => {
  let clock = 1000;
  const seen = [];
  const spyService = {
    hydrateCdcPropagatedTablesFromAuthority: (opts) => {
      seen.push(opts);
      return Promise.resolve(null);
    },
  };
  const coordinator = makeDeferringCoordinator(
    {cache: new SystemTableCache(), cdcIntegrationService: spyService,
      now: () => clock});
  const propagatedSweeps = () =>
    seen.filter((opts) => Array.isArray(opts?.tables) &&
      !opts.tables.includes(PUBLICATIONS));

  await coordinator.reconcileClusterMembership();
  t.equal(propagatedSweeps().length, 1, 'the first defer runs the sibling sweep');
  const swept = propagatedSweeps()[0];
  t.ok(swept.tables.includes(TABLES.SERVICES),
    'the services table is swept (the witnessed gap)');
  t.ok(swept.tables.includes(TABLES.PARTITIONS) &&
    swept.tables.includes(TABLES.NODES),
  'the other routing tables a stale row can strand a write on are swept');
  t.equal(swept.tables.includes(PUBLICATIONS), false,
    'publications keeps its own tighter, leader-pinned sweep');
  t.same(swept.readAuthority, buildControlPlaneReadAuthority({
    authoritativeReadMode:
      CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_PREFERRED,
    leaderMode: CONTROL_PLANE_READ_LEADER_MODE.PREFERRED,
  }),
  'the routing sweep prefers the authoritative leader so a witnessed complete ' +
    'result may remove cache-only rows');
  t.ok(swept.tables.every((tableName) =>
    CDC_PROPAGATED_TABLES.includes(tableName)),
  'every swept table is a CDC-propagated table');
  t.equal(swept.maxAttemptsPerTable, 1,
    'a single attempt per table: a slow owner cannot stall the deferral tick ' +
    'behind retry sleeps');
  t.equal(swept.tables.includes(TABLES.REPLICA_OPERATIONS), true,
    'replica_operations is swept so non-leader observers converge ledger in-flight projections');
  t.equal(swept.tables.includes(TABLES.LOGS), false,
    'unbounded-growth non-propagated tables are never swept');

  clock += 20000; // still within the 30000ms sibling cooldown
  await coordinator.reconcileClusterMembership();
  t.equal(propagatedSweeps().length, 1,
    'a defer within the sibling cooldown issues no second authoritative read');

  clock += 15000; // past the sibling cooldown
  await coordinator.reconcileClusterMembership();
  t.equal(propagatedSweeps().length, 2,
    'after the sibling cooldown elapses the sweep runs again');
});

test('propagated-sweep-never-throws: a failing authoritative read fails soft and ' +
  'still defers', async (t) => {
  const failing = {
    hydrateCdcPropagatedTablesFromAuthority: (opts) => (
      Array.isArray(opts?.tables) && opts.tables.includes(PUBLICATIONS) ?
        Promise.resolve(null) :
        Promise.reject(new Error('owner unreachable'))),
  };
  let clock = 5000;
  const coordinator = makeDeferringCoordinator(
    {cache: new SystemTableCache(), cdcIntegrationService: failing,
      now: () => clock});
  const result = await coordinator.reconcileClusterMembership();
  t.equal(result.deferred, true,
    'a rejected sibling sweep never breaks the defer path');
  clock += 40000; // past the sibling cooldown, so this call actually sweeps
  const outcome =
    await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(outcome.swept, false,
    'the failure is recorded and reported as a typed not-swept outcome');
  t.equal(outcome.reason, 'authoritative_read_failed',
    'the typed reason names the authoritative read failure (never a raw null)');
});

test('CL-001 variant D (re-diagnosis 2026-06-18): the PERIODIC owner-driver pulls a ' +
  'steady follower forward — the defer branch is unreachable without a demand-driven ' +
  'reconcile, so the periodic !isLeader tick is the only thing that closes the gap',
async (t) => {
  const cache = new SystemTableCache();
  // A follower that settled at a stale epoch 19 and is now "steady" — nothing left to
  // enqueue a reconcile reason, so reconcileClusterMembership (and its defer-branch
  // catch-up) is never called on demand again.
  cache.applySystemTableChange(
    PUBLICATIONS, 'UPSERT', publicationRow(19, 1000), {causeId: 'seed-stale'});
  const service = makeAuthorityService(cache, [publicationRow(40, 2000)]);
  // resolveControlPlanePublicationsLeadership consults this first; false → fall to the
  // cache tiers, which have no leader row for N1 → isLeader=false.
  service.canWriteSystemTableLocally = () => false;
  const coordinator = makeFollowerDriverCoordinator(
    {cache, cdcIntegrationService: service, now: () => 5000});

  t.equal(coordinator.getLatestPublicationRowSync().publicationEpoch, 19,
    'exposed epoch starts stale at 19 (a steady follower that missed the CDC fan-out)');

  const drove = await coordinator.driveOwnerMembershipReconcile();
  t.equal(drove, false,
    'the follower is not the publications write-leader — the periodic driver does NOT ' +
    'reconcile as owner');

  t.equal(coordinator.getLatestPublicationRowSync().publicationEpoch, 40,
    'the periodic !isLeader tick triggered the authoritative catch-up — the steady ' +
    'follower converged to the cluster-committed epoch 40 (RED before the fix: the ' +
    'driver returned at !isLeader without ever reaching the catch-up)');
});

test('CL-001 variant D DEEPER LAYER (2026-06-18): the catch-up routes through the ' +
  'authoritative OWNER, not the node\'s own (frozen) local publications replica — a ' +
  'follower whose local replica stopped applying committed entries still converges ' +
  '(RED on revert: a local-wins read re-serves the stale epoch forever)', async (t) => {
  const cache = new SystemTableCache();
  // The exposed cache AND the node's own local control_plane_publications replica are
  // BOTH frozen at epoch 19 (the publications leadership/handler split: the local
  // replica silently stopped applying committed entries). Only the authoritative OWNER
  // holds the current epoch 40. A local-wins catch-up read would re-read 19 forever.
  cache.applySystemTableChange(
    PUBLICATIONS, 'UPSERT', publicationRow(19, 1000), {causeId: 'seed-stale'});

  const service = Object.create(CacheRepairHost.prototype);
  service.cacheMutationTarget = cache;
  service.getPrimaryKeyField = () => 'publication_id';
  const reads = [];
  service.executeAuthoritativeSystemTableRead =
    async (_tableName, _sql, _params, options = {}) => {
      const owner = options.readAuthority?.authoritativeReadMode ===
        'owner_rpc_preferred';
      reads.push(owner ? 'owner' : 'local');
      return owner ?
        {
          success: true,
          source: AUTHORITATIVE_READ_SOURCE.OWNER_RPC_LANE,
          rows: [publicationRow(40, 2000)],
          readAuthorityWitness: {
            state: 'observed',
            partitionId: INITIAL_PARTITION_IDS[PUBLICATIONS],
            role: RAFT_ROLE.LEADER,
            servingNodeId: 'N2',
            servingReplicaId: `${INITIAL_PARTITION_IDS[PUBLICATIONS]}-r2`,
            observedAtMs: 5000,
          },
        } :
        {
          // The node's own local replica is frozen at the stale epoch.
          success: true,
          source: AUTHORITATIVE_READ_SOURCE.LOCAL_PARTITION_REPLICA,
          rows: [publicationRow(19, 1000)],
        };
    };
  service.logger = {warn() {}, info() {}, debug() {}, error() {}};
  service.hydrateCdcPropagatedTablesFromAuthority = (opts) =>
    hydrateCdcPropagatedTablesFromAuthority(service, opts);

  const coordinator = makeDeferringCoordinator(
    {cache, cdcIntegrationService: service, now: () => 5000});

  t.equal(coordinator.getLatestPublicationRowSync().publicationEpoch, 19,
    'exposed epoch starts stale at 19 (local replica frozen)');

  await coordinator.reconcileClusterMembership();

  t.equal(reads[0], 'owner',
    'the catch-up read was routed through the authoritative OWNER, not local-wins');
  t.equal(coordinator.getLatestPublicationRowSync().publicationEpoch, 40,
    'a follower whose own local replica is frozen still converged to the owner ' +
    'epoch 40 (RED on revert: a local-wins read returns the stale 19 forever)');
  // The owner read is the COMPLETE authoritative set, so the owner-only
  // anti-entropy sweep evicts the stale epoch-19 row (race-guarded, cache-local).
  // Convergence does not depend on the sweep, but pin the sweep contract so a
  // future regression that re-broadens eviction is caught.
  const remaining = cache.getAll(PUBLICATIONS);
  t.equal(remaining.length, 1,
    'the owner-read anti-entropy sweep evicted the stale epoch-19 row — only the ' +
    'current epoch remains');
  t.equal(remaining[0].publication_epoch, 40, 'the surviving row is epoch 40');
});

// A node that resolves as the publications WRITE-LEADER (Tier-0 raft-live via
// canWriteSystemTableLocally=true) drives the OWNER path of the periodic driver,
// NOT the follower catch-up branch. assertSingleMembershipPartition and the
// readiness-trace fields are out of scope here, so they are stubbed; the planning
// snapshot is injected to put the owner on the no-deficit (would-skip) branch.
function makeLeaderDriverCoordinator({cache, cdcIntegrationService, now, planningSnapshot}) {
  const coordinator = makeFollowerDriverCoordinator({cache, cdcIntegrationService, now});
  coordinator.assertSingleMembershipPartition = () => {};
  coordinator._buildPublicationReadinessTraceFields = () => ({});
  coordinator.readPublicationPlanningSnapshot = async () => planningSnapshot;
  return coordinator;
}

test('CL-001 variant D OWNER FACE (2026-06-19): a rejoined publications WRITE-LEADER ' +
  'that believes it is steady at a stale epoch re-validates against authority before ' +
  'skipping on no-deficit — the owner path had NO catch-up, so a frozen owner served ' +
  'its own stale epoch forever (RED on revert)', async (t) => {
  const cache = new SystemTableCache();
  // The owner rejoined and its own publications cache is frozen at epoch 19 while the
  // cluster advanced to 40 under a different owner-incarnation. Its owner-stream shows
  // desired=committed=observed=19 (it BELIEVES it is steady), so missing=0.
  cache.applySystemTableChange(
    PUBLICATIONS, 'UPSERT', publicationRow(19, 1000), {causeId: 'seed-stale'});
  const service = makeAuthorityService(cache, [publicationRow(40, 2000)]);
  // Tier-0 raft-live leadership → the owner driver takes the LEADER path.
  service.canWriteSystemTableLocally = () => true;
  // The owner's own planning snapshot shows NO published deficit at the stale epoch —
  // exactly the freeze: it thinks it is fully published and steady, so it would SKIP.
  const planningSnapshot = {
    latestPublishedPublicationRow: publicationRow(19, 1000),
    latestPublicationRow: publicationRow(19, 1000),
    nodeRows: [],
    readinessByNodeId: {},
  };
  const coordinator = makeLeaderDriverCoordinator(
    {cache, cdcIntegrationService: service, now: () => 5000, planningSnapshot});

  t.equal(coordinator.getLatestPublicationRowSync().publicationEpoch, 19,
    'the owner starts frozen at a stale epoch 19 (believes it is steady)');

  const drove = await coordinator.driveOwnerMembershipReconcile();
  t.equal(drove, false,
    'the owner sees no published deficit, so it does not reconcile this tick');

  t.equal(coordinator.getLatestPublicationRowSync().publicationEpoch, 40,
    'before trusting no-deficit, the owner re-validated against authority (owner-RPC) ' +
    'and its frozen cache converged to the committed epoch 40 (RED on revert: the owner ' +
    'path skipped without ever catching up, serving epoch 19 to the consistency probe ' +
    'forever as publication_epochs_disagree)');
});

test('a publications write-leader with a membership deficit still sweeps a ' +
  'missed routing DELETE after driving the higher-priority publication turn',
async (t) => {
  const cache = new SystemTableCache();
  cache.applySystemTableChange(TABLES.SERVICES, 'UPSERT', {
    service_id: 'replica_operations-p1-r4',
    service_type: 'partition',
    partition_id: 'replica_operations-p1',
    node_id: 'N3',
    status: 'failed',
    updated_at: 1000,
  }, {causeId: 'missed-delete'});

  const service = Object.create(CacheRepairHost.prototype);
  service.cacheMutationTarget = cache;
  service.getPrimaryKeyField = () => 'id';
  const readSources = [];
  service.executeAuthoritativeSystemTableRead =
    async (tableName, _sql, _params, options = {}) => {
      const ownerPreferred = options.readAuthority?.authoritativeReadMode ===
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_PREFERRED;
      const leaderPreferred = options.readAuthority?.leaderMode ===
        CONTROL_PLANE_READ_LEADER_MODE.PREFERRED;
      const readsFromLeader = ownerPreferred && leaderPreferred;
      readSources.push(readsFromLeader ? 'leader' : 'follower');
      return readsFromLeader ? {
        success: true,
        source: AUTHORITATIVE_READ_SOURCE.OWNER_RPC_LANE,
        rows: [],
        readAuthorityWitness: {
          state: 'observed',
          partitionId: INITIAL_PARTITION_IDS[tableName],
          role: RAFT_ROLE.LEADER,
          servingNodeId: 'N1',
          servingReplicaId: `${INITIAL_PARTITION_IDS[tableName]}-r1`,
          observedAtMs: 5000,
        },
      } : {
        success: true,
        source: AUTHORITATIVE_READ_SOURCE.OWNER_RPC_LANE,
        rows: cache.getAll(TABLES.SERVICES),
        readAuthorityWitness: {
          state: 'observed',
          partitionId: INITIAL_PARTITION_IDS[tableName],
          role: RAFT_ROLE.FOLLOWER,
          servingNodeId: 'N2',
          servingReplicaId: `${INITIAL_PARTITION_IDS[tableName]}-r2`,
        },
      };
    };
  service.logger = {warn() {}, info() {}, debug() {}, error() {}};
  service.hydrateCdcPropagatedTablesFromAuthority = (opts) =>
    hydrateCdcPropagatedTablesFromAuthority(service, opts);
  service.canWriteSystemTableLocally = () => true;

  const planningSnapshot = {
    latestPublishedPublicationRow: publicationRow(19, 1000),
    latestPublicationRow: publicationRow(19, 1000),
    nodeRows: [...MEMBERS, 'N4'].map((nodeId) => ({node_id: nodeId})),
    readinessByNodeId: {},
  };
  const coordinator = makeLeaderDriverCoordinator({
    cache,
    cdcIntegrationService: service,
    now: () => 5000,
    planningSnapshot,
  });
  let publicationDriveCount = 0;
  coordinator.reconcileActiveGateMembershipPublication = async () => {
    publicationDriveCount += 1;
  };

  t.equal(cache.getAll(TABLES.SERVICES).length, 1,
    'the leader begins with the failed service row whose DELETE fan-out it missed');
  const drove = await coordinator.driveOwnerMembershipReconcile();
  t.equal(drove, true,
    'the publication deficit retains the normal owner drive outcome');
  t.equal(publicationDriveCount, 1,
    'the membership publication turn runs before the catch-up repair');
  t.ok(readSources.length > 0 && readSources.every((source) => source === 'leader'),
    'every routing-table catch-up read prefers its semantic owner leader');
  t.equal(cache.getAll(TABLES.SERVICES).length, 0,
    'the same owner tick sweeps the cache-only failed row from authoritative absence');
});

test('a publications write-leader without a planning snapshot still reaches ' +
  'the shared routing catch-up in its owner-turn release path', async (t) => {
  const seen = [];
  const service = {
    canWriteSystemTableLocally: () => true,
    hydrateCdcPropagatedTablesFromAuthority: async (options) => {
      seen.push(options);
    },
  };
  const coordinator = makeLeaderDriverCoordinator({
    cache: new SystemTableCache(),
    cdcIntegrationService: service,
    now: () => 5000,
    planningSnapshot: null,
  });

  const drove = await coordinator.driveOwnerMembershipReconcile();
  t.equal(drove, false, 'the missing planning snapshot remains a skipped turn');
  t.equal(seen.length, 1,
    'the early owner return cannot bypass the shared routing repair path');
  t.ok(seen[0].tables.includes(TABLES.SERVICES),
    'the release-path repair includes SERVICES delete convergence');
});

test('a publications write-leader whose planning read fails still reaches the ' +
  'shared routing catch-up and releases its in-flight owner turn', async (t) => {
  const seen = [];
  const service = {
    canWriteSystemTableLocally: () => true,
    hydrateCdcPropagatedTablesFromAuthority: async (options) => {
      seen.push(options);
    },
  };
  const coordinator = makeLeaderDriverCoordinator({
    cache: new SystemTableCache(),
    cdcIntegrationService: service,
    now: () => 5000,
    planningSnapshot: null,
  });
  coordinator.readPublicationPlanningSnapshot = async () => {
    throw new Error('owner read failed');
  };

  const drove = await coordinator.driveOwnerMembershipReconcile();
  t.equal(drove, false, 'the failed planning turn retains its typed skipped outcome');
  t.equal(seen.length, 1,
    'the error exit cannot bypass the shared routing repair path');
  t.equal(coordinator.ownerMembershipReconcileInFlight, false,
    'the catch-up release path cannot leave the owner turn latched in flight');
});

test('CL-001 variant D: deferral stays safe when no CDC catch-up is available',
  async (t) => {
    const coordinator = makeDeferringCoordinator({
      cache: new SystemTableCache(),
      cdcIntegrationService: {},
      now: () => 1000,
    });
    const result = await coordinator.reconcileClusterMembership();
    t.equal(result.deferred, true,
      'defers cleanly with no catch-up available (no throw)');
  });

test('concurrent deferred catch-up calls single-flight without overlapping hydrations',
  async (t) => {
    let clock = 1000;
    let releaseHydration = null;
    const calls = [];
    const spyService = {
      hydrateCdcPropagatedTablesFromAuthority: (opts) => {
        calls.push({at: clock, tables: opts.tables});
        return new Promise((resolve) => {
          releaseHydration = () => resolve({swept: true});
        });
      },
    };
    const coordinator = makeDeferringCoordinator({
      cache: new SystemTableCache(),
      cdcIntegrationService: spyService,
      now: () => clock,
    });

    const firstPropagated =
      coordinator.refreshDeferredPropagatedCachesFromAuthority();
    t.ok(coordinator.deferredPropagatedCatchupInFlight,
      'deferredPropagatedCatchupInFlight is latched while hydration is in flight');
    clock = 35000;
    const overlappingPropagated =
      coordinator.refreshDeferredPropagatedCachesFromAuthority();
    t.equal(calls.length, 1,
      'only one propagated hydration is launched while in flight');
    releaseHydration();
    const [firstResult, secondResult] = await Promise.all([
      firstPropagated,
      overlappingPropagated,
    ]);
    t.equal(secondResult, firstResult,
      'overlapping propagated catch-up reuses the in-flight result even past 30s');
    t.equal(coordinator.deferredPropagatedCatchupInFlight, null,
      'deferredPropagatedCatchupInFlight clears after completion');
  });

test('non-services-leader with a syncing service row refreshes propagated caches on the 5s cooldown until active',
  async (t) => {
    let clock = 1000;
    const calls = [];
    const cache = new SystemTableCache();
    cache.applySystemTableChange(TABLES.SERVICES, 'UPSERT', {
      service_id: 'replica_operations-p1-r5',
      service_type: 'partition',
      partition_id: 'replica_operations-p1',
      node_id: 'N2',
      status: 'syncing',
    }, {causeId: 'syncing-row'});
    const spyService = {
      canWriteSystemTableLocally: () => false,
      hydrateCdcPropagatedTablesFromAuthority: async (opts) => {
        calls.push({at: clock, tables: opts.tables});
        return {swept: true};
      },
    };
    const coordinator = makeDeferringCoordinator({
      cache,
      cdcIntegrationService: spyService,
      now: () => clock,
    });

    await coordinator.refreshDeferredPropagatedCachesFromAuthority();
    t.equal(calls.length, 1, 'initial sweep runs at t=1000');

    clock = 6500;
    await coordinator.refreshDeferredPropagatedCachesFromAuthority();
    t.equal(calls.length, 2,
      'syncing service row allows a second sweep after 5.5s (< 30s)');

    cache.applySystemTableChange(TABLES.SERVICES, 'UPSERT', {
      service_id: 'replica_operations-p1-r5',
      service_type: 'partition',
      partition_id: 'replica_operations-p1',
      node_id: 'N2',
      status: 'active',
    }, {causeId: 'active-row'});
    clock = 15000;
    await coordinator.refreshDeferredPropagatedCachesFromAuthority();
    t.equal(calls.length, 2,
      'once service row is active, the 30s cooldown applies again');
  });

test('fast priority-spread propagated catch-up uses 5000ms cooldown when ' +
  '3 eligible nodes have active priority replicas on only 2 holders, ' +
  'and 30000ms once spread across all 3',
async (t) => {
  const cache = new SystemTableCache();
  for (const nodeId of MEMBERS) {
    cache.applySystemTableChange(TABLES.NODES, 'UPSERT', {
      node_id: nodeId,
      status: 'active',
    }, {causeId: `seed-node-${nodeId}`});
  }
  const priorityPartitionIds = [...PRIORITY_CONTROL_PLANE_TABLE_IDS].map(
    (tableId) => `${tableId}-p1`,
  );
  for (const partitionId of priorityPartitionIds) {
    const tableId = partitionId.slice(0, -3);
    cache.applySystemTableChange(TABLES.PARTITIONS, 'UPSERT', {
      partition_id: partitionId,
      table_id: tableId,
      table_name: tableId,
      replica_count: 3,
      leader_node_id: 'N1',
    }, {causeId: `seed-partition-${partitionId}`});
    for (const nodeId of ['N1', 'N2']) {
      cache.applySystemTableChange(TABLES.SERVICES, 'UPSERT', {
        service_id: `${partitionId}-${nodeId}`,
        service_type: 'partition',
        partition_id: partitionId,
        node_id: nodeId,
        raft_role: nodeId === 'N1' ? 'leader' : 'follower',
        status: 'active',
        address: `${nodeId}/partition/${partitionId}-${nodeId}`,
      }, {causeId: `seed-service-${partitionId}-${nodeId}`});
    }
  }
  cache.applySystemTableChange(PUBLICATIONS, 'UPSERT', {
    ...publicationRow(20, 1000),
  }, {causeId: 'seed-pub-gap'});

  let clock = 1000;
  const propagatedSweeps = [];
  const spyService = {
    canWriteSystemTableLocally: () => false,
    hydrateCdcPropagatedTablesFromAuthority: async (opts) => {
      if (Array.isArray(opts?.tables) && !opts.tables.includes(PUBLICATIONS)) {
        propagatedSweeps.push({at: clock, opts});
      }
      return {swept: true};
    },
  };
  const coordinator = makeDeferringCoordinator({
    cache,
    cdcIntegrationService: spyService,
    now: () => clock,
  });

  t.equal(
    resolveDeferredPropagatedCatchupCooldownMs(cache, spyService),
    5000,
    'effective propagated catch-up cooldown is 5000ms when 3 eligible nodes have active priority replicas on only 2 holders',
  );

  await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(propagatedSweeps.length, 1, 'initial sweep runs at t=1000');

  clock = 4000;
  const withinFast =
    await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(withinFast.reason, 'cooldown_active',
    'call within 5000ms fast cooldown is rate-limited');
  t.equal(propagatedSweeps.length, 1);

  clock = 6500;
  await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(propagatedSweeps.length, 2,
    'call after 5000ms fast cooldown runs immediately without waiting 30000ms');

  for (const partitionId of priorityPartitionIds) {
    cache.applySystemTableChange(TABLES.SERVICES, 'UPSERT', {
      service_id: `${partitionId}-N3`,
      service_type: 'partition',
      partition_id: partitionId,
      node_id: 'N3',
      raft_role: 'follower',
      status: 'active',
      address: `N3/partition/${partitionId}-N3`,
    }, {causeId: `seed-service-${partitionId}-N3`});
  }

  t.equal(
    resolveDeferredPropagatedCatchupCooldownMs(cache, spyService),
    30000,
    'effective propagated catch-up cooldown returns to 30000ms once all 6 priority partitions are spread across 3 nodes',
  );

  clock = 15000;
  const withinSteady =
    await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(withinSteady.reason, 'cooldown_active',
    'at t=15000 (+8500ms after t=6500) the 30000ms steady-state cooldown is active');
  t.equal(propagatedSweeps.length, 2);

  clock = 37000;
  await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(propagatedSweeps.length, 3,
    'at t=37000 (+30500ms after t=6500) the steady-state sweep runs again');

  cache.applySystemTableChange(TABLES.REPLICA_OPERATIONS, 'UPSERT', {
    operation_id: 'op-in-flight-1',
    partition_id: 'tables-p1',
    replica_id: 'tables-p1-r3',
    type: 'ADD',
    status: 'syncing',
    workflow_step: 'SYNCING',
  }, {causeId: 'seed-op-in-flight'});
  t.equal(
    resolveDeferredPropagatedCatchupCooldownMs(cache, spyService),
    5000,
    'non-terminal replica_operations row keeps the fast 5000ms catch-up cooldown active',
  );
});

test('B2: per-table deferred propagated catch-up backoff isolates failing ' +
  'replica_operations (10s -> 20s -> 40s -> 80s -> 120s cap) without starving ' +
  'healthy routing tables and resets immediately on success',
async (t) => {
  const cache = new SystemTableCache();
  cache.applySystemTableChange(TABLES.REPLICA_OPERATIONS, 'UPSERT', {
    operation_id: 'op-stuck-1',
    partition_id: 'tables-p1',
    replica_id: 'tables-p1-r3',
    type: 'ADD',
    status: 'syncing',
    workflow_step: 'SYNCING',
  }, {causeId: 'seed-op-stuck'});

  let clock = 1000;
  let replicaOpsFailing = true;
  let throwAll = false;
  const sweeps = [];
  const spyService = {
    canWriteSystemTableLocally: () => false,
    hydrateCdcPropagatedTablesFromAuthority: async (opts) => {
      sweeps.push({at: clock, tables: [...opts.tables]});
      if (throwAll) {
        throw new Error('simulated remote read failure');
      }
      const failed = replicaOpsFailing &&
        opts.tables.includes(TABLES.REPLICA_OPERATIONS) ?
        [TABLES.REPLICA_OPERATIONS] :
        [];
      return {tablesFailed: failed, tablesAttempted: opts.tables.length};
    },
  };
  const coordinator = makeDeferringCoordinator({
    cache,
    cdcIntegrationService: spyService,
    now: () => clock,
  });

  t.equal(applyDeferredCatchupFailureBackoff(5000, 0), 5000);
  t.equal(applyDeferredCatchupFailureBackoff(5000, 1), 10000);
  t.equal(applyDeferredCatchupFailureBackoff(5000, 2), 20000);
  t.equal(applyDeferredCatchupFailureBackoff(5000, 3), 40000);
  t.equal(applyDeferredCatchupFailureBackoff(5000, 4), 80000);
  t.equal(
    applyDeferredCatchupFailureBackoff(5000, 5),
    DEFERRED_CATCHUP_FAILURE_BACKOFF_MAX_MS,
  );
  t.equal(
    applyDeferredCatchupFailureBackoff(5000, 9),
    DEFERRED_CATCHUP_FAILURE_BACKOFF_MAX_MS,
  );

  // Tick 1 at t=1000: all 7 tables run; only replica_operations fails (next due at t=11000).
  await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(sweeps.length, 1);
  t.equal(sweeps[0].tables.includes(TABLES.REPLICA_OPERATIONS), true);
  t.equal(sweeps[0].tables.includes(TABLES.SERVICES), true);

  // At t=6500 (+5.5s): healthy routing tables refresh immediately without waiting
  // on replica_operations' 10s backoff, while replica_operations is excluded!
  clock = 6500;
  await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(sweeps.length, 2, 'healthy tables are never starved by one failing table');
  t.equal(
    sweeps[1].tables.includes(TABLES.SERVICES),
    true,
    'services refreshes on 5s cadence',
  );
  t.equal(
    sweeps[1].tables.includes(TABLES.PARTITIONS),
    true,
    'partitions refreshes on 5s cadence',
  );
  t.equal(
    sweeps[1].tables.includes(TABLES.NODES),
    true,
    'nodes refreshes on 5s cadence',
  );
  t.equal(
    sweeps[1].tables.includes(TABLES.REPLICA_OPERATIONS),
    false,
    'failing replica_operations is still backed off at +5.5s (10s backoff)',
  );

  // At t=11500 (+10.5s after failure #1): replica_operations is due again and fails #2 -> 20s backoff (due at 31500).
  clock = 11500;
  await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(sweeps.length, 3);
  t.equal(
    sweeps[2].tables.includes(TABLES.REPLICA_OPERATIONS),
    true,
    'replica_operations retries after 10s backoff',
  );

  // At t=26500 (+15s after failure #2): healthy tables still refresh, replica_operations excluded (20s backoff).
  clock = 26500;
  await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(sweeps.length, 4);
  t.equal(sweeps[3].tables.includes(TABLES.SERVICES), true);
  t.equal(
    sweeps[3].tables.includes(TABLES.REPLICA_OPERATIONS),
    false,
    'replica_operations stays backed off at +15s (< 20s)',
  );

  // At t=32000 (+20.5s after failure #2): replica_operations retries and succeeds -> resets to 5s!
  replicaOpsFailing = false;
  clock = 32000;
  await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(sweeps.length, 5);
  t.equal(sweeps[4].tables.includes(TABLES.REPLICA_OPERATIONS), true);

  // At t=37500 (+5.5s after clean recovery): replica_operations runs again at fast 5s cadence.
  clock = 37500;
  await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(sweeps.length, 6);
  t.equal(
    sweeps[5].tables.includes(TABLES.REPLICA_OPERATIONS),
    true,
    'clean success immediately resets per-table backoff back to 5s',
  );

  // When all due tables throw, subsequent calls within 10s return cooldown_active.
  throwAll = true;
  clock = 43000;
  const failedAll = await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(failedAll.reason, 'authoritative_read_failed');
  t.equal(sweeps.length, 7);

  clock = 49000; // +6s < 10s backoff on all tables
  const blockedAll = await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(
    blockedAll.reason,
    'cooldown_active',
    'all tables in cooldown returns COOLDOWN_ACTIVE without invoking hydrate',
  );
  t.equal(sweeps.length, 7);
});

test('B2: slow timeout failure enforces full backoff quiet window after ' +
  'completion for both propagated and publications catch-up',
async (t) => {
  const cache = new SystemTableCache();
  cache.applySystemTableChange(TABLES.REPLICA_OPERATIONS, 'UPSERT', {
    operation_id: 'op-slow-1',
    partition_id: 'tables-p1',
    replica_id: 'tables-p1-r3',
    type: 'ADD',
    status: 'syncing',
    workflow_step: 'SYNCING',
  }, {causeId: 'seed-op-slow'});

  let clock = 1000;
  const propSweeps = [];
  const pubSweeps = [];
  const spyService = {
    canWriteSystemTableLocally: () => false,
    hydrateCdcPropagatedTablesFromAuthority: async (opts) => {
      if (opts.tables.includes(PUBLICATIONS)) {
        pubSweeps.push({startedAt: clock, tables: [...opts.tables]});
        // Simulate a 15s slow timeout failure before returning.
        clock += 15000;
        return {tablesFailed: [PUBLICATIONS], tablesAttempted: 1};
      }
      propSweeps.push({startedAt: clock, tables: [...opts.tables]});
      clock += 15000;
      throw new Error('simulated 15s RPC timeout');
    },
  };
  const coordinator = makeDeferringCoordinator({
    cache,
    cdcIntegrationService: spyService,
    now: () => clock,
  });

  // Propagated slow timeout: starts at t=1000, finishes at t=16000 -> 10s backoff until t=26000.
  const propOutcome = await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(propOutcome.reason, 'authoritative_read_failed');
  t.equal(clock, 16000);
  t.equal(propSweeps.length, 1);

  clock = 16001; // +1ms after completion (+15001ms after start) -> MUST still be backed off!
  const propImmediate = await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(
    propImmediate.reason,
    'cooldown_active',
    'slow propagated timeout still enforces quiet window immediately after completion',
  );
  t.equal(propSweeps.length, 1);

  clock = 25999; // +9999ms after completion (< 10000ms backoff)
  const propStillQuiet = await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(propStillQuiet.reason, 'cooldown_active');
  t.equal(propSweeps.length, 1);

  clock = 26000; // +10000ms after completion -> eligible again
  await coordinator.refreshDeferredPropagatedCachesFromAuthority();
  t.equal(propSweeps.length, 2, 'propagated catch-up resumes after full post-completion quiet window');

  // Publications slow failure: starts at t=41000, finishes at t=56000 -> 10s backoff until t=66000.
  await coordinator.refreshDeferredPublicationsCacheFromAuthority();
  t.equal(clock, 56000);
  t.equal(pubSweeps.length, 1);

  clock = 56001; // +1ms after completion (+15001ms after start) -> MUST still be backed off!
  const pubImmediate = await coordinator.refreshDeferredPublicationsCacheFromAuthority();
  t.equal(
    pubImmediate,
    null,
    'slow publications failure still enforces quiet window immediately after completion',
  );
  t.equal(pubSweeps.length, 1);

  clock = 65999;
  await coordinator.refreshDeferredPublicationsCacheFromAuthority();
  t.equal(pubSweeps.length, 1);

  clock = 66000; // +10000ms after completion -> eligible again
  await coordinator.refreshDeferredPublicationsCacheFromAuthority();
  t.equal(pubSweeps.length, 2, 'publications catch-up resumes after full post-completion quiet window');
});

test('consecutive deferred publications catch-up failures back off ' +
  'exponentially and reset on success',
async (t) => {
  let clock = 1000;
  let shouldFail = true;
  const sweeps = [];
  const spyService = {
    hydrateCdcPropagatedTablesFromAuthority: async (opts) => {
      sweeps.push({at: clock, tables: opts.tables});
      if (shouldFail) {
        return {tablesFailed: [PUBLICATIONS], tablesAttempted: 1};
      }
      return {tablesFailed: [], tablesAttempted: 1};
    },
  };
  const coordinator = makeDeferringCoordinator({
    cache: new SystemTableCache(),
    cdcIntegrationService: spyService,
    now: () => clock,
  });

  await coordinator.refreshDeferredPublicationsCacheFromAuthority();
  t.equal(sweeps.length, 1);

  clock += 6000; // >5s base cooldown, but <10s backoff after 1 failure
  await coordinator.refreshDeferredPublicationsCacheFromAuthority();
  t.equal(sweeps.length, 1, 'publications catch-up backs off to 10s after 1 failure');

  shouldFail = false;
  clock += 5000; // +11s >= 10s backoff -> succeeds and resets
  await coordinator.refreshDeferredPublicationsCacheFromAuthority();
  t.equal(sweeps.length, 2);

  clock += 5500; // +5.5s -> base 5s cooldown restored immediately
  await coordinator.refreshDeferredPublicationsCacheFromAuthority();
  t.equal(sweeps.length, 3, 'publications catch-up resets to 5s cooldown after success');
});
