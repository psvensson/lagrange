/**
 * Durable split/merge overlap guard regression tests (F23).
 *
 * A split and a merge can never be in flight on overlapping key
 * ranges: the workflow owners refuse registration when the candidate
 * source/target key ranges overlap an already-PERSISTED in-flight
 * transition's ranges — validated through the durable tables
 * transition rows (listTableInfos + parsePartitionTransition) and the
 * authoritative partitions rows, never the process-local
 * splitReplication/mergeReplication handle check that dies with a
 * restart.
 *
 * Receipts:
 *   - overlap-refused-at-registration
 *   - durable-overlap-validation
 *   - restart-surviving-guard
 */
import {test} from '../../src/test-helpers/tap.js';
import {
  MANAGED_MERGE_ERROR_MSG,
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
} from '../../src/partition/partition-constants.js';
import {
  QUERY_ERROR_MSG,
} from '../../src/query/query-constants.js';
import {
  findPersistedTransitionOverlap,
} from '../../src/partition/partition-transition-overlap-guard.js';
import {
  buildWorkflow,
} from './managed-split-workflow-test-helpers.js';
import {
  buildMergeWorkflow,
  createThreePartitionInfos,
  FIXTURE_LEFT_PARTITION_ID,
  FIXTURE_RIGHT_PARTITION_ID,
  FIXTURE_TABLE_ID,
  FIXTURE_TABLE_NAME,
} from './managed-merge-workflow-test-helpers.js';

// The overlap refusal is the same durable-transition refusal surface
// as the pre-existing already-in-progress check, qualified by the
// overlap suffix so the refusal reason is distinguishable in logs and
// tests.
const SPLIT_OVERLAP_ERROR =
  QUERY_ERROR_MSG.TABLE_SPLIT_ALREADY_IN_PROGRESS +
  QUERY_ERROR_MSG.TABLE_SPLIT_OVERLAPPING_TRANSITION_SUFFIX;
const MERGE_OVERLAP_ERROR =
  MANAGED_MERGE_ERROR_MSG.ALREADY_IN_PROGRESS +
  MANAGED_MERGE_ERROR_MSG.OVERLAPPING_TRANSITION_SUFFIX;

/**
 * Parse the durable table row's transition columns the way the SQL
 * query engine's parsePartitionTransition does, so the guard reads the
 * recorded durable row exactly like production.
 * @param {Object|null} tableInfo - Table metadata row.
 * @return {Object|null} Parsed transition metadata.
 */
function parseDurableTransition(tableInfo) {
  const state = tableInfo?.partition_transition_state || null;
  const rawMetadata = tableInfo?.partition_transition_metadata || null;
  if (!state || !rawMetadata) {
    return null;
  }
  const metadata = typeof rawMetadata === 'string' ?
    JSON.parse(rawMetadata) :
    rawMetadata;
  return {state, metadata};
}

/**
 * Build one durable tables row (transition columns clean).
 * @param {string} tableId - Table id.
 * @param {string} tableName - Table name.
 * @return {Object} Durable tables row.
 */
function createDurableTableRow(tableId, tableName, partitionCount = 1) {
  return {
    table_id: tableId,
    table_name: tableName,
    primary_key: 'id',
    partition_key: 'id',
    partition_key_type: 'TEXT',
    active_partition_version: 1,
    // The table's committed partition count (its live partitions).
    partition_count: partitionCount,
    partition_transition_state: null,
    partition_transition_metadata: null,
  };
}

/**
 * Persist a FOREIGN in-flight split transition (another node owns the
 * workflow — no local process-local handle ever saw it) directly into
 * the durable rows the guard consults: the tables transition columns
 * plus the topology-snapshot source key range it covers.
 * @param {Object} options
 * @param {Object} options.durableTableRow - Durable tables row.
 * @param {string} options.sourcePartitionId - Split source partition.
 * @param {Object} options.sourceRange - Source key range.
 * @param {string} [options.splitKey] - Persisted split key.
 * @param {string} [options.state] - PARTITION_TRANSITION_STATE value.
 */
function persistForeignInFlightSplit(options) {
  const state = options.state ||
    PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING;
  const metadata = {
    [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]:
      `split-foreign-${options.sourcePartitionId}-v2`,
    [PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_ID]:
      options.sourcePartitionId,
    [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION]: 2,
    [PARTITION_TRANSITION_METADATA_FIELD.SPLIT_KEY]:
      options.splitKey || 'q',
    [PARTITION_TRANSITION_METADATA_FIELD.TOPOLOGY_SNAPSHOT]: {
      sourcePartitionKeyRanges: {
        [options.sourcePartitionId]: {...options.sourceRange},
      },
    },
  };
  options.durableTableRow.partition_transition_state = state;
  options.durableTableRow.partition_transition_metadata =
    JSON.stringify(metadata);
}

/**
 * Build a split workflow wired to the shared durable world: the given
 * tables rows are the durable store (getTableInfo/listTableInfos read
 * them), partition rows come from the merged partition map, and the
 * workflow's own durable writes land on its table's row through the
 * helper's recording CDC seam.
 * @param {Object} options
 * @param {Object} options.tableRow - This workflow's table row.
 * @param {Array<Object>} options.allTableRows - Durable store.
 * @param {Object} options.partitionById - Partition rows by id.
 * @param {string} options.tableId - Table the workflow registers on.
 * @return {Object} buildWorkflow result.
 */
function buildGuardedSplitWorkflow(options) {
  return buildWorkflow({
    ...(options.now ? {now: options.now} : {}),
    durableTableRows: [options.tableRow],
    getTableInfo: () => options.tableRow,
    listTableInfos: () => options.allTableRows,
    parsePartitionTransition: parseDurableTransition,
    getPartitionInfo: (partitionId) =>
      options.partitionById[partitionId] || null,
    listTablePartitionRows: (tableId) =>
      Object.values(options.partitionById).filter(
        (row) => row.table_id === tableId,
      ),
    buildManagedSplitPlan: async (partitionInfo) => ({
      medianKey: 'k',
      leftPartition: {
        partitionId: `${partitionInfo.partition_id}-left`,
        keyRange: {
          start: partitionInfo.partition_key_start,
          end: 'k',
        },
      },
      rightPartition: {
        partitionId: `${partitionInfo.partition_id}-right`,
        keyRange: {
          start: 'k',
          end: partitionInfo.partition_key_end,
        },
      },
    }),
  });
}

test('overlap-refused-at-registration: a split whose source key range ' +
  'overlaps a persisted in-flight transition is refused with the ' +
  'typed outcome; non-overlapping registrations pass', async (t) => {
  const ordersTableRow = createDurableTableRow('tbl-orders', 'orders', 2);
  const allTableRows = [ordersTableRow];
  const partitionById = {
    ...createThreePartitionInfos(),
    'orders-p1': {
      partition_id: 'orders-p1',
      table_id: 'tbl-orders',
      table_name: 'orders',
      partition_key_start: null,
      partition_key_end: 'n',
      partition_key_type: 'TEXT',
      partition_version: 1,
      replica_count: 2,
      leader_node_id: 'node-a',
      size_bytes: 64,
      state: 'NORMAL',
    },
    'orders-p2': {
      partition_id: 'orders-p2',
      table_id: 'tbl-orders',
      table_name: 'orders',
      // Disjoint from every persisted range of the foreign in-flight
      // split (source ['m','t'), children ['m','q') and ['q','t')).
      partition_key_start: 'u',
      partition_key_end: null,
      partition_key_type: 'TEXT',
      partition_version: 1,
      replica_count: 2,
      leader_node_id: 'node-a',
      size_bytes: 64,
      state: 'NORMAL',
    },
  };
  // A foreign in-flight split persisted on the same table ['m','t') — this
  // node never saw it (no process-local handle), only the durable
  // store carries it.
  persistForeignInFlightSplit({
    durableTableRow: ordersTableRow,
    sourcePartitionId: FIXTURE_RIGHT_PARTITION_ID,
    sourceRange: {start: 'm', end: 't'},
    splitKey: 'q',
  });

  // Overlapping candidate: splitting orders-p1 [null,'n') touches the
  // persisted split's target child range ['q','t') ('q' < 'n').
  const overlapping = buildGuardedSplitWorkflow({
    tableRow: ordersTableRow,
    allTableRows,
    partitionById,
    tableId: 'tbl-orders',
  });
  let thrown = null;
  try {
    await overlapping.workflow.execute('orders-p1');
  } catch (error) {
    thrown = error;
  }
  t.equal(thrown?.message, SPLIT_OVERLAP_ERROR,
    'overlapping split registration is refused with the typed outcome');

  // Disjoint candidate on the same table while the foreign transition is
  // still active: refused with the plain already-in-progress error (not the
  // overlap suffix), because a single tables row cannot persist two concurrent
  // active transitions.
  const sameTableDisjoint = buildGuardedSplitWorkflow({
    tableRow: ordersTableRow,
    allTableRows,
    partitionById,
    tableId: 'tbl-orders',
  });
  let disjointThrown = null;
  try {
    await sameTableDisjoint.workflow.execute('orders-p2');
  } catch (error) {
    disjointThrown = error;
  }
  t.equal(disjointThrown?.message,
    QUERY_ERROR_MSG.TABLE_SPLIT_ALREADY_IN_PROGRESS,
    'same-table disjoint split is refused without the overlap suffix');

  // Once the foreign transition on the table row clears, the non-overlapping
  // candidate registers cleanly.
  ordersTableRow.partition_transition_state = null;
  ordersTableRow.partition_transition_metadata = null;
  const nonOverlapping = buildGuardedSplitWorkflow({
    tableRow: ordersTableRow,
    allTableRows,
    partitionById,
    tableId: 'tbl-orders',
  });
  let unexpected = null;
  let result = null;
  try {
    result = await nonOverlapping.workflow.execute('orders-p2');
  } catch (error) {
    unexpected = error;
  }
  t.equal(unexpected, null,
    'non-overlapping split registration is not refused');
  t.equal(result?.success, true,
    'non-overlapping split registration passes');
});

test('durable-overlap-validation: the refusal is driven by the ' +
  'durable transition rows alone — no process-local handle sees the ' +
  'in-flight transition', async (t) => {
  const partitionInfos = createThreePartitionInfos();
  const durableTableRow = createDurableTableRow(
    FIXTURE_TABLE_ID,
    FIXTURE_TABLE_NAME,
    Object.keys(partitionInfos).length,
  );
  persistForeignInFlightSplit({
    durableTableRow,
    sourcePartitionId: FIXTURE_RIGHT_PARTITION_ID,
    sourceRange: {start: 'm', end: 't'},
    splitKey: 'q',
  });

  // A merge candidate [users-p1, users-p2] overlaps the persisted
  // split's source range ['m','t') at users-p2. This merge workflow
  // instance has NO process-local replication handle for that split —
  // only the durable rows prove it is in flight.
  const {workflow} = buildMergeWorkflow({
    durableTableRow,
    partitionInfos,
    parsePartitionTransition: parseDurableTransition,
  });
  t.equal(workflow.mergeReplication || null, null,
    'no process-local merge replication handle exists');
  const overlappingMerge = () => workflow.execute({
    leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
    rightPartitionId: FIXTURE_RIGHT_PARTITION_ID,
  });
  let thrown = null;
  try {
    await overlappingMerge();
  } catch (error) {
    thrown = error;
  }
  t.equal(thrown?.message, MERGE_OVERLAP_ERROR,
    'merge overlapping a persisted in-flight split is refused durably');

  // Red-on-revert witness: with the guard reverted the same-table
  // already-in-progress check still refuses, but with the UNQUALIFIED
  // legacy message — the durable overlap guard owns the overlap
  // suffix on the typed refusal.
  t.ok(
    String(thrown?.message || '').endsWith(
      MANAGED_MERGE_ERROR_MSG.OVERLAPPING_TRANSITION_SUFFIX,
    ),
    'the refusal carries the overlap qualification',
  );

  // Clearing the durable rows (the transition completed elsewhere)
  // lets the same registration through — proof the durable rows, not
  // any process-local state, drive the refusal.
  durableTableRow.partition_transition_state = null;
  durableTableRow.partition_transition_metadata = null;
  const result = await workflow.execute({
    leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
    rightPartitionId: FIXTURE_RIGHT_PARTITION_ID,
  });
  t.equal(result.success, true,
    'clearing the durable row admits the same registration');
});

test('restart-surviving-guard: a fresh workflow instance over the ' +
  'same durable store still refuses the overlapping registration',
async (t) => {
  const partitionInfos = createThreePartitionInfos();
  const durableTableRow = createDurableTableRow(
    FIXTURE_TABLE_ID,
    FIXTURE_TABLE_NAME,
    Object.keys(partitionInfos).length,
  );
  persistForeignInFlightSplit({
    durableTableRow,
    sourcePartitionId: FIXTURE_RIGHT_PARTITION_ID,
    sourceRange: {start: 'm', end: 't'},
    splitKey: 'q',
  });

  // First process: the overlapping merge registration is refused.
  const first = buildMergeWorkflow({
    durableTableRow,
    partitionInfos,
    parsePartitionTransition: parseDurableTransition,
  });
  let firstThrown = null;
  try {
    await first.workflow.execute({
      leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
      rightPartitionId: FIXTURE_RIGHT_PARTITION_ID,
    });
  } catch (error) {
    firstThrown = error;
  }
  t.equal(firstThrown?.message, MERGE_OVERLAP_ERROR,
    'first process refuses the overlapping merge');

  // Simulated restart: a FRESH workflow instance (new process-local
  // state, the same durable rows) still refuses — the guard survived
  // the restart because it consults durable transition rows.
  const restarted = buildMergeWorkflow({
    durableTableRow,
    partitionInfos,
    parsePartitionTransition: parseDurableTransition,
  });
  let restartedThrown = null;
  try {
    await restarted.workflow.execute({
      leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
      rightPartitionId: FIXTURE_RIGHT_PARTITION_ID,
    });
  } catch (error) {
    restartedThrown = error;
  }
  t.equal(restartedThrown?.message, MERGE_OVERLAP_ERROR,
    'fresh instance over the same durable store still refuses');
});

test('restart-surviving-guard (split): a fresh split workflow ' +
  'instance over the same durable store still refuses a split whose ' +
  'range overlaps a persisted in-flight merge', async (t) => {
  const ordersTableRow = createDurableTableRow('tbl-orders', 'orders');
  // A foreign in-flight MERGE persisted on the orders table covering
  // ['a','n') + ['n','z') = ['a','z'); this node never drove it.
  ordersTableRow.partition_transition_state =
    PARTITION_TRANSITION_STATE.MERGE_BACKFILLING;
  ordersTableRow.partition_transition_metadata = JSON.stringify({
    [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]:
      'merge-tbl-orders-orders-p1-orders-p2-v2',
    [PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_IDS]: [
      'orders-p1',
      'orders-p2',
    ],
    [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION]: 2,
    [PARTITION_TRANSITION_METADATA_FIELD.TOPOLOGY_SNAPSHOT]: {
      sourcePartitionKeyRanges: {
        'orders-p1': {start: 'a', end: 'n'},
        'orders-p2': {start: 'n', end: 'z'},
      },
    },
  });
  const candidatePartition = {
    partition_id: 'orders-p9',
    table_id: 'tbl-orders',
    table_name: 'orders',
    partition_key_start: 'k',
    partition_key_end: 'z',
    partition_key_type: 'TEXT',
    replica_count: 2,
    leader_node_id: 'node-a',
    size_bytes: 64,
    state: 'NORMAL',
  };
  const buildFreshSplitWorkflow = () => buildWorkflow({
    durableTableRows: [ordersTableRow],
    getTableInfo: () => ordersTableRow,
    listTableInfos: () => [ordersTableRow],
    parsePartitionTransition: parseDurableTransition,
    getPartitionInfo: (partitionId) =>
      partitionId === candidatePartition.partition_id ?
        candidatePartition :
        null,
  });

  let firstThrown = null;
  try {
    await buildFreshSplitWorkflow().workflow.execute(
      candidatePartition.partition_id,
    );
  } catch (error) {
    firstThrown = error;
  }
  t.equal(firstThrown?.message, SPLIT_OVERLAP_ERROR,
    'split overlapping a persisted in-flight merge is refused');

  let restartedThrown = null;
  try {
    await buildFreshSplitWorkflow().workflow.execute(
      candidatePartition.partition_id,
    );
  } catch (error) {
    restartedThrown = error;
  }
  t.equal(restartedThrown?.message, SPLIT_OVERLAP_ERROR,
    'fresh split instance still refuses after simulated restart');
});

function createTwoOrderPartitions() {
  return {
    'orders-p1': {
      partition_id: 'orders-p1',
      table_id: 'tbl-orders',
      table_name: 'orders',
      partition_key_start: null,
      partition_key_end: 'm',
      partition_key_type: 'TEXT',
      partition_version: 1,
      replica_count: 2,
      leader_node_id: 'node-a',
      size_bytes: 64,
      state: 'NORMAL',
    },
    'orders-p2': {
      partition_id: 'orders-p2',
      table_id: 'tbl-orders',
      table_name: 'orders',
      partition_key_start: 'm',
      partition_key_end: null,
      partition_key_type: 'TEXT',
      partition_version: 1,
      replica_count: 2,
      leader_node_id: 'node-a',
      size_bytes: 64,
      state: 'NORMAL',
    },
  };
}

test('same-partition retryable durable transitions resume while foreign-partition ' +
  'retryable transitions refuse cross-partition hijacking', async (t) => {
  const ordersTableRow = createDurableTableRow('tbl-orders', 'orders', 2);
  const allTableRows = [ordersTableRow];
  const partitionById = {
    ...createThreePartitionInfos(),
    ...createTwoOrderPartitions(),
  };
  // A DEFERRED transition owned by orders-p1 resumes cleanly for orders-p1.
  persistForeignInFlightSplit({
    durableTableRow: ordersTableRow,
    sourcePartitionId: 'orders-p1',
    sourceRange: {start: null, end: 'm'},
    splitKey: 'f',
    state: PARTITION_TRANSITION_STATE.DEFERRED,
  });
  const {workflow} = buildGuardedSplitWorkflow({
    tableRow: ordersTableRow,
    allTableRows,
    partitionById,
    tableId: 'tbl-orders',
  });
  // A sibling partition (orders-p2) MUST NOT hijack orders-p1's DEFERRED split.
  await t.rejects(
    workflow.execute('orders-p2'),
    new RegExp(QUERY_ERROR_MSG.TABLE_SPLIT_ALREADY_IN_PROGRESS, 'u'),
    'sibling partition is refused from hijacking a DEFERRED transition owned by another partition',
  );
  // The owning partition (orders-p1) resumes its own DEFERRED transition.
  const result = await workflow.execute('orders-p1');
  t.equal(result.success, true,
    'owning partition resumes its own retryable durable transition');
});

test('P0 cross-partition split hijack witness: sibling 7d74fbb9_left cannot adopt ' +
  'DEFERRED/BLOCKED/expired SPLIT_PREPARING owned by 42a4d0a6_right', async (t) => {
  const nowMs = 50_000;
  const deviceTableRow = createDurableTableRow('device_events', 'device_events', 7);
  const siblingLeft = {
    partition_id: 'device_events_p_7d74fbb9_left',
    table_id: 'device_events',
    table_name: 'device_events',
    partition_key_start: null,
    partition_key_end: 'dev-08192',
    partition_key_type: 'TEXT',
    partition_version: 7,
    replica_count: 3,
    leader_node_id: 'node-a',
    size_bytes: 64_000_000,
    state: 'NORMAL',
  };
  const ownerRight = {
    partition_id: 'device_events_p_42a4d0a6_right',
    table_id: 'device_events',
    table_name: 'device_events',
    partition_key_start: 'dev-08192',
    partition_key_end: null,
    partition_key_type: 'TEXT',
    partition_version: 7,
    replica_count: 3,
    leader_node_id: 'node-a',
    size_bytes: 64_000_000,
    state: 'NORMAL',
  };
  const partitionById = {
    [siblingLeft.partition_id]: siblingLeft,
    [ownerRight.partition_id]: ownerRight,
  };
  const hijackStates = [
    PARTITION_TRANSITION_STATE.DEFERRED,
    PARTITION_TRANSITION_STATE.BLOCKED,
    PARTITION_TRANSITION_STATE.SPLIT_PREPARING,
  ];
  for (const state of hijackStates) {
    deviceTableRow.partition_transition_state = state;
    deviceTableRow.partition_transition_metadata = JSON.stringify({
      [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]:
        `split-device_events-${ownerRight.partition_id}-v8`,
      [PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_ID]:
        ownerRight.partition_id,
      [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION]: 8,
      [PARTITION_TRANSITION_METADATA_FIELD.SPLIT_KEY]: 'dev-16347',
      [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS]: [
        'device_events_p_child_left',
        'device_events_p_child_right',
      ],
      [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_LEASE_EXPIRES_AT]: nowMs - 1,
      [PARTITION_TRANSITION_METADATA_FIELD.TOPOLOGY_SNAPSHOT]: {
        sourcePartitionKeyRanges: {
          [ownerRight.partition_id]: {start: 'dev-08192', end: null},
        },
      },
    });
    const {workflow} = buildGuardedSplitWorkflow({
      tableRow: deviceTableRow,
      allTableRows: [deviceTableRow],
      partitionById,
      tableId: 'device_events',
      now: () => nowMs,
    });
    await t.rejects(
      workflow.execute(siblingLeft.partition_id),
      new RegExp(QUERY_ERROR_MSG.TABLE_SPLIT_ALREADY_IN_PROGRESS, 'u'),
      `sibling 7d74fbb9_left refused when 42a4d0a6_right owns ${state} transition`,
    );
    const parsed = parseDurableTransition(deviceTableRow);
    t.throws(
      () => workflow.resolvePersistedSplitPlan(parsed, siblingLeft),
      {code: 'SPLIT_TRANSITION_SOURCE_PARTITION_MISMATCH'},
      `resolvePersistedSplitPlan fails closed for sibling on ${state}`,
    );
    t.throws(
      () => workflow.resolveWorkflowId(
        'device_events',
        siblingLeft.partition_id,
        8,
        parsed,
      ),
      {code: 'SPLIT_TRANSITION_SOURCE_PARTITION_MISMATCH'},
      `resolveWorkflowId fails closed for sibling on ${state}`,
    );
  }
});

test('P0 cross-partition merge hijack witness: foreign merge pair or split cannot ' +
  'adopt a DEFERRED merge transition', async (t) => {
  const tableRow = createDurableTableRow('tbl-users', 'users', 1);
  const partitionById = {
    'users-p1': {
      partition_id: 'users-p1', table_id: 'tbl-users', table_name: 'users',
      partition_key_start: null, partition_key_end: 'g',
      partition_key_type: 'TEXT', partition_version: 1,
      replica_count: 2, leader_node_id: 'node-a', size_bytes: 16, state: 'NORMAL',
    },
    'users-p2': {
      partition_id: 'users-p2', table_id: 'tbl-users', table_name: 'users',
      partition_key_start: 'g', partition_key_end: 'n',
      partition_key_type: 'TEXT', partition_version: 1,
      replica_count: 2, leader_node_id: 'node-a', size_bytes: 16, state: 'NORMAL',
    },
    'users-p3': {
      partition_id: 'users-p3', table_id: 'tbl-users', table_name: 'users',
      partition_key_start: 'n', partition_key_end: 't',
      partition_key_type: 'TEXT', partition_version: 1,
      replica_count: 2, leader_node_id: 'node-a', size_bytes: 16, state: 'NORMAL',
    },
    'users-p4': {
      partition_id: 'users-p4', table_id: 'tbl-users', table_name: 'users',
      partition_key_start: 't', partition_key_end: null,
      partition_key_type: 'TEXT', partition_version: 1,
      replica_count: 2, leader_node_id: 'node-a', size_bytes: 16, state: 'NORMAL',
    },
  };
  tableRow.partition_transition_state = PARTITION_TRANSITION_STATE.DEFERRED;
  tableRow.partition_transition_metadata = JSON.stringify({
    [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]:
      'merge-tbl-users-users-p1-users-p2-v2',
    [PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_IDS]: [
      'users-p1',
      'users-p2',
    ],
    [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS]: [
      'tbl-users_p_deadbeef_merged',
    ],
    [PARTITION_TRANSITION_METADATA_FIELD.TOPOLOGY_SNAPSHOT]: {
      sourcePartitionKeyRanges: {
        'users-p1': {start: null, end: 'g'},
        'users-p2': {start: 'g', end: 'n'},
      },
    },
  });
  const {workflow: mergeWorkflow} = buildMergeWorkflow({
    durableTableRows: [tableRow],
    getTableInfo: () => tableRow,
    listTableInfos: () => [tableRow],
    parsePartitionTransition: parseDurableTransition,
    getPartitionInfo: (partitionId) => partitionById[partitionId] || null,
    listTablePartitionRows: (tableId) =>
      Object.values(partitionById).filter((row) => row.table_id === tableId),
  });
  await t.rejects(
    mergeWorkflow.execute({
      leftPartitionId: 'users-p3',
      rightPartitionId: 'users-p4',
    }),
    new RegExp(MANAGED_MERGE_ERROR_MSG.ALREADY_IN_PROGRESS, 'u'),
    'sibling merge pair [users-p3, users-p4] cannot hijack DEFERRED merge [users-p1, users-p2]',
  );
  const parsedMerge = parseDurableTransition(tableRow);
  t.throws(
    () => mergeWorkflow.resolveMergedPartitionId('tbl-users', parsedMerge, ['users-p3', 'users-p4']),
    {code: 'MERGE_TRANSITION_SOURCE_PARTITIONS_MISMATCH'},
    'resolveMergedPartitionId fails closed on mismatched source pair',
  );
  t.throws(
    () => mergeWorkflow.resolveWorkflowId('tbl-users', ['users-p3', 'users-p4'], 2, parsedMerge),
    {code: 'MERGE_TRANSITION_SOURCE_PARTITIONS_MISMATCH'},
    'merge resolveWorkflowId fails closed on mismatched source pair',
  );
  const {workflow: splitWorkflow} = buildGuardedSplitWorkflow({
    tableRow,
    allTableRows: [tableRow],
    partitionById,
    tableId: 'tbl-users',
  });
  await t.rejects(
    splitWorkflow.execute('users-p1'),
    new RegExp(QUERY_ERROR_MSG.TABLE_SPLIT_ALREADY_IN_PROGRESS, 'u'),
    'split on users-p1 cannot hijack DEFERRED merge [users-p1, users-p2]',
  );
});

test('cross-table isolation: an in-flight transition on another table ' +
  'covering [null, null) does not block split registration on an ' +
  'unrelated table', async (t) => {
  const logsTableRow = createDurableTableRow('logs', 'logs', 1);
  const ordersTableRow = createDurableTableRow('tbl-orders', 'orders', 1);
  const allTableRows = [logsTableRow, ordersTableRow];
  const partitionById = {
    'logs-p1': {
      partition_id: 'logs-p1',
      table_id: 'logs',
      table_name: 'logs',
      partition_key_start: null,
      partition_key_end: null,
      partition_key_type: 'TEXT',
      partition_version: 1,
      replica_count: 2,
      leader_node_id: 'node-a',
      size_bytes: 64,
      state: 'NORMAL',
    },
    'orders-p1': {
      partition_id: 'orders-p1',
      table_id: 'tbl-orders',
      table_name: 'orders',
      partition_key_start: null,
      partition_key_end: null,
      partition_key_type: 'TEXT',
      partition_version: 1,
      replica_count: 2,
      leader_node_id: 'node-a',
      size_bytes: 64,
      state: 'NORMAL',
    },
  };
  persistForeignInFlightSplit({
    durableTableRow: logsTableRow,
    sourcePartitionId: 'logs-p1',
    sourceRange: {start: null, end: null},
    splitKey: '7e530709',
  });
  const {workflow} = buildGuardedSplitWorkflow({
    tableRow: ordersTableRow,
    allTableRows,
    partitionById,
    tableId: 'tbl-orders',
  });
  const result = await workflow.execute('orders-p1');
  t.equal(result.success, true,
    'in-flight split on logs [null, null) does not block tbl-orders split');
});

test('overlap guard honors nowMs for expired-lease pre-cutover transitions', (t) => {
  const nowMs = 50_000;
  const tableRow = createDurableTableRow('tbl-orders', 'orders');
  tableRow.partition_transition_state = PARTITION_TRANSITION_STATE.SPLIT_PREPARING;
  tableRow.partition_transition_metadata = JSON.stringify({
    [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]: 'split-tbl-orders-orders-p1-v2',
    [PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_ID]: 'orders-p1',
    [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_LEASE_EXPIRES_AT]: nowMs - 1,
    [PARTITION_TRANSITION_METADATA_FIELD.TOPOLOGY_SNAPSHOT]: {
      sourcePartitionKeyRanges: {'orders-p1': {start: null, end: null}},
    },
  });
  const baseGuardOptions = {
    candidateRanges: [{start: null, end: null}],
    sourcePartitionIds: ['orders-p1'],
    tableId: 'tbl-orders',
    workflowId: 'split-tbl-orders-orders-p1-v3',
    listTableInfos: () => [tableRow],
    parsePartitionTransition: parseDurableTransition,
    getPartitionInfo: () => null,
  };
  t.equal(
    findPersistedTransitionOverlap({...baseGuardOptions, nowMs}),
    null,
    'expired-lease pre-cutover transition is not treated as an active overlap conflict',
  );
  const liveConflict = findPersistedTransitionOverlap({...baseGuardOptions, nowMs: nowMs - 100});
  t.equal(
    liveConflict?.conflictingWorkflowId,
    'split-tbl-orders-orders-p1-v2',
    'live-lease pre-cutover transition remains an active overlap conflict',
  );
  const omittedSourcesConflict = findPersistedTransitionOverlap({
    ...baseGuardOptions,
    sourcePartitionIds: undefined,
    nowMs,
  });
  t.equal(
    omittedSourcesConflict?.conflictingWorkflowId,
    'split-tbl-orders-orders-p1-v2',
    'omitted sourcePartitionIds fails closed and treats retryable transition as blocking',
  );
  const emptySourcesConflict = findPersistedTransitionOverlap({
    ...baseGuardOptions,
    sourcePartitionIds: [],
    nowMs,
  });
  t.equal(
    emptySourcesConflict?.conflictingWorkflowId,
    'split-tbl-orders-orders-p1-v2',
    'empty sourcePartitionIds fails closed and treats retryable transition as blocking',
  );
  t.end();
});

test('terminal FAILED split transition permits successor merge and sibling split ' +
  'with fresh workflow identities while DEFERRED still blocks hijack', async (t) => {
  const ordersTableRow = createDurableTableRow('tbl-orders', 'orders', 2);
  const allTableRows = [ordersTableRow];
  const partitionById = createTwoOrderPartitions();
  const seedSettledFailedSplit = () => {
    persistForeignInFlightSplit({
      durableTableRow: ordersTableRow,
      sourcePartitionId: 'orders-p1',
      sourceRange: {start: null, end: 'm'},
      splitKey: 'f',
      state: PARTITION_TRANSITION_STATE.FAILED,
    });
    const metadata = JSON.parse(ordersTableRow.partition_transition_metadata);
    metadata.workflowAttempt = 1;
    metadata.splitIssuedChildren = [];
    metadata.splitIssuedSiblings = [];
    metadata.splitDescriptorCleanup = {
      tableId: 'tbl-orders',
      workflowAttempt: 1,
      decisionFence: 1,
      pendingChildren: [],
      pendingSiblings: [],
      receipts: [],
    };
    ordersTableRow.partition_transition_metadata = JSON.stringify(metadata);
  };
  seedSettledFailedSplit();
  const siblingOverlap = findPersistedTransitionOverlap({
    candidateRanges: [{start: 'm', end: null}],
    sourcePartitionIds: ['orders-p2'],
    tableId: 'tbl-orders',
    workflowId: 'split-tbl-orders-orders-p2-v2',
    listTableInfos: () => allTableRows,
    parsePartitionTransition: parseDurableTransition,
    getPartitionInfo: (id) => partitionById[id] || null,
  });
  t.equal(siblingOverlap, null, 'terminal FAILED split does not conflict with sibling split');
  const mergeOverlap = findPersistedTransitionOverlap({
    candidateRanges: [{start: null, end: 'm'}, {start: 'm', end: null}],
    sourcePartitionIds: ['orders-p1', 'orders-p2'],
    tableId: 'tbl-orders',
    workflowId: 'merge-tbl-orders-orders-p1-orders-p2-v2',
    listTableInfos: () => allTableRows,
    parsePartitionTransition: parseDurableTransition,
    getPartitionInfo: (id) => partitionById[id] || null,
  });
  t.equal(mergeOverlap, null, 'terminal FAILED split does not conflict with successor merge');
  const {workflow: siblingSplit} = buildGuardedSplitWorkflow({
    tableRow: ordersTableRow,
    allTableRows,
    partitionById,
    tableId: 'tbl-orders',
  });
  const siblingResult = await siblingSplit.execute('orders-p2');
  t.equal(siblingResult.success, true, 'sibling split executes cleanly after FAILED split');
  t.equal(
    siblingResult.workflowId,
    'split-tbl-orders-orders-p2-v2',
    'sibling split mints its own fresh workflowId instead of reusing FAILED split workflowId',
  );
  // Reset to FAILED split and verify successor merge executes with fresh workflowId.
  seedSettledFailedSplit();
  const {workflow: successorMerge} = buildMergeWorkflow({
    durableTableRow: ordersTableRow,
    partitionInfos: partitionById,
    parsePartitionTransition: parseDurableTransition,
  });
  const mergeResult = await successorMerge.execute({
    leftPartitionId: 'orders-p1',
    rightPartitionId: 'orders-p2',
  });
  t.equal(mergeResult.success, true, 'successor merge executes cleanly after FAILED split');
  t.equal(
    mergeResult.workflowId,
    'merge-tbl-orders-orders-p1-orders-p2-v2',
    'successor merge mints its own fresh workflowId instead of reusing FAILED split workflowId',
  );
});
