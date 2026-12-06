/**
 * The one decision whether a partition may be a split source.
 *
 * A system-table partition never splits: the unique migration lane and the
 * single-partition local authoritative observation of system tables rely on
 * each system table keeping one authoritative partition (owner direction
 * 2026-12-05 set 7, item 9). The split owner (ManagedSplitWorkflow) refuses
 * such a source, and the split manager's policy evaluation and outstanding
 * re-drive consult the same predicate, so no caller keeps a copy of the
 * classification. The decision is the canonical classifier's alone; it does
 * not depend on a rebalance coordinator being wired.
 */

import {classifySystemPartition} from '../bootstrap/system-partition-classification.js';

/**
 * Whether a split of this source partition is refused.
 * @param {string} partitionId - Source partition id.
 * @return {boolean} True for every system-table partition.
 */
function refusesSplitSource(partitionId) {
  return classifySystemPartition({partitionId}).systemTable;
}

export {refusesSplitSource};
