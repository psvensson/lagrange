import {test} from '../../src/test-helpers/tap.js';
import {
  createActiveNode,
  createCache,
  createMessageGroupService,
  createPublicationService,
} from './control-plane-readiness-service-test-support.js';
import {
  CONTROL_PLANE_PUBLICATION_MODE,
} from '../../src/control-plane/control-plane-readiness-constants.js';
import {
  MEMBERSHIP_PUBLICATION_PLANNING_SOURCE,
} from '../../src/control-plane/control-plane-readiness-service.js';

import {
  readSharedNodeRows,
} from '../../src/control-plane/readiness-planning-formation-source.js';
import {COLUMN, TABLES} from '../../src/constants/index.js';

import {createReadinessServiceForTest} from '../helpers/readiness-service-fixture.js';
const READ_AMPLIFICATION_NOW_MS = 620000;
const NODE_COUNT = 3;

function createCountingService() {
  const nodeIds = Array.from(
    {length: NODE_COUNT},
    (_, index) => `node-${index}`,
  );
  const cache = createCache({
    nodes: nodeIds.map((id) => createActiveNode(id)),
    services: [createMessageGroupService(nodeIds[0])],
  });
  const counters = {getAllNodeReads: 0, nodeRowVisits: 0};
  const originalGetAll = cache.getAll.bind(cache);
  cache.getAll = (tableName) => {
    const rows = originalGetAll(tableName);
    if (tableName !== TABLES.NODES) return rows;
    counters.getAllNodeReads += 1;
    return new Proxy(rows, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/u.test(key)) counters.nodeRowVisits++;
        return Reflect.get(target, key, receiver);
      },
    });
  };
  const service = createReadinessServiceForTest({
    nodeId: nodeIds[0],
    systemTableCache: cache,
    cdcGroupPropagationService: createPublicationService({
      currentMode: CONTROL_PLANE_PUBLICATION_MODE.GROUPED,
      reasonCode: null,
      enteredAt: '2026-03-04T00:00:00.000Z',
      recentTransitions: [],
    }),
    now: () => READ_AMPLIFICATION_NOW_MS,
  });
  return {service, cache, counters, nodeIds};
}

test('planning reads share one frozen node-row view instead of strict ' +
  'copies', async (t) => {
  const {service, cache} = createCountingService();
  const shared = cache.getAll(TABLES.NODES);
  const rows = readSharedNodeRows(service);
  t.equal(rows.length, NODE_COUNT, 'every cached node row is served');
  t.equal(rows[0], shared[0],
    'the planning read serves the cache’s own shared rows by reference ' +
      'instead of strict-copying the table per call (the production cache ' +
      'deep-freezes these rows via readView; the test stub does not)');
  t.end();
});

test('one planning enqueue performs one node-table read and the consumed ' +
  'bootstrap never rescans', async (t) => {
  const {service, cache, counters, nodeIds} = createCountingService();
  const owner = service.readinessPlanningSnapshotOwner;
  t.ok(owner, 'the readiness planning snapshot owner is installed');

  counters.getAllNodeReads = 0;
  counters.nodeRowVisits = 0;
  owner.enqueueOwnerKeys('read-amplification-regression');
  t.equal(counters.getAllNodeReads, 1,
    'one enqueue reads the node table exactly once for the owner list and ' +
      'both formation keys');

  t.equal(counters.nodeRowVisits, NODE_COUNT,
    'a global enqueue visits each node row once even when no node is joining');

  owner.initialBootstrapConsumed = true;
  counters.getAllNodeReads = 0;
  t.equal(owner.canConsumeInitialBootstrap(nodeIds[0]), false,
    'a consumed bootstrap answers false');
  t.equal(counters.getAllNodeReads, 0,
    'a consumed bootstrap short-circuits before any node-table scan');

  counters.getAllNodeReads = 0;
  cache.applySystemTableChange(TABLES.NODES, 'UPDATE', {
    [COLUMN.NODE_ID]: nodeIds[1],
    status: 'active',
    revision: 2,
  });
  service.getNodeReadinessSync(nodeIds[1]);
  t.ok(counters.getAllNodeReads <= 3,
    'one cache change plus one readiness read stay within three node-table ' +
      `reads (observed ${counters.getAllNodeReads})`);
  t.end();
});

test('getAllNodeReadinessSync reuses warm owner snapshots and memoizes ' +
  'DIRECT_PUBLICATION_ROW across readinessSnapshotGeneration advances',
async (t) => {
  const {service, cache, nodeIds} = createCountingService();
  t.teardown(() => service.shutdown());
  const owner = service.readinessPlanningSnapshotOwner;
  let buildCount = 0;
  const origBuild = service.buildNodeReadinessSyncCurrent;
  service.buildNodeReadinessSyncCurrent = function(...args) {
    buildCount += 1;
    return origBuild.apply(this, args);
  };

  // Cold DIRECT_PUBLICATION_ROW builds each node once, then repeated calls
  // (including across readinessSnapshotGeneration increments) reuse the memo.
  const firstBulk = service.getAllNodeReadinessSync({
    membershipPublicationPlanningSource:
      MEMBERSHIP_PUBLICATION_PLANNING_SOURCE.DIRECT_PUBLICATION_ROW,
  });
  t.equal(firstBulk.length, NODE_COUNT, 'cold bulk read returns all nodes');
  t.equal(buildCount, NODE_COUNT, 'cold bulk read builds each node once');

  buildCount = 0;
  service.readinessSnapshotGeneration += 1;
  service.getAllNodeReadinessSync({
    membershipPublicationPlanningSource:
      MEMBERSHIP_PUBLICATION_PLANNING_SOURCE.DIRECT_PUBLICATION_ROW,
  });
  t.equal(
    buildCount,
    0,
    'repeated DIRECT_PUBLICATION_ROW bulk read after readinessSnapshotGeneration advance builds 0 times',
  );

  // Semantic node row change invalidates memo for the changed node.
  cache.applySystemTableChange(TABLES.NODES, 'UPDATE', {
    [COLUMN.NODE_ID]: nodeIds[0],
    status: 'active',
    revision: 9,
  });
  service.getAllNodeReadinessSync({
    membershipPublicationPlanningSource:
      MEMBERSHIP_PUBLICATION_PLANNING_SOURCE.DIRECT_PUBLICATION_ROW,
  });
  t.equal(
    buildCount,
    1,
    'single node row update invalidates only the affected node in direct-publication memo',
  );

  // Warm owner completed snapshots satisfy DIRECT_PUBLICATION_ROW with 0 builds
  // even when directPublicationReadinessMemoByNodeId and stored snapshots are empty.
  for (const nodeId of nodeIds) {
    owner.reconcile(nodeId, {options: {}});
  }
  await owner.queue.awaitCurrentWorkIdle();
  service.directPublicationReadinessMemoByNodeId?.clear();
  service.lastReadinessSnapshotByNodeId?.clear();
  buildCount = 0;
  const warmBulk = service.getAllNodeReadinessSync({
    membershipPublicationPlanningSource:
      MEMBERSHIP_PUBLICATION_PLANNING_SOURCE.DIRECT_PUBLICATION_ROW,
  });
  t.equal(warmBulk.length, NODE_COUNT, 'warm owner bulk read returns all nodes');
  t.equal(
    buildCount,
    0,
    'warm owner snapshots satisfy DIRECT_PUBLICATION_ROW bulk read with 0 builds',
  );
  t.end();
});
