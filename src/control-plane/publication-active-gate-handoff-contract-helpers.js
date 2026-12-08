import {readUpperStateField} from '../utils/state-field-read.js';
import {
  CONTROL_PLANE_READINESS_REASON,
} from './control-plane-readiness-constants.js';
import {
  PUBLICATION_ACTIVE_GATE_HANDOFF_ABSENT_INTEGER,
  PUBLICATION_ACTIVE_GATE_HANDOFF_ABSENT_RECORD,
  PUBLICATION_ACTIVE_GATE_HANDOFF_EMPTY_LIST,
  PUBLICATION_ACTIVE_GATE_HANDOFF_EMPTY_TEXT,
  PUBLICATION_ACTIVE_GATE_HANDOFF_FIELD,
  PUBLICATION_ACTIVE_GATE_HANDOFF_JOINED_LIST_SEPARATORS,
  PUBLICATION_ACTIVE_GATE_HANDOFF_STALE_MARKER,
  PUBLICATION_ACTIVE_GATE_HANDOFF_UNKNOWN_EPOCH,
} from './publication-active-gate-handoff-contract-constants.js';
import {
  resolvePendingMembershipCandidate,
  resolvePublishedActiveNodeIds,
} from './active-node-publication-snapshots.js';

function isPublicationActiveGateHandoffRecord(value) {
  return Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value);
}

function normalizePublicationActiveGateHandoffNodeId(value) {
  const normalizedValue = String(
    value || PUBLICATION_ACTIVE_GATE_HANDOFF_EMPTY_TEXT,
  ).trim();
  return normalizedValue.length > 0 ? normalizedValue : null;
}

function coercePublicationActiveGateHandoffNodeIdValues(values) {
  if (Array.isArray(values)) {
    return values;
  }
  if (typeof values !== 'string') {
    return PUBLICATION_ACTIVE_GATE_HANDOFF_EMPTY_LIST;
  }
  return PUBLICATION_ACTIVE_GATE_HANDOFF_JOINED_LIST_SEPARATORS.reduce(
    (fragments, separator) =>
      fragments.flatMap((fragment) => fragment.split(separator)),
    [values],
  );
}

function normalizePublicationActiveGateHandoffNodeIdList(
  values = PUBLICATION_ACTIVE_GATE_HANDOFF_EMPTY_LIST,
) {
  return Object.freeze(
    [
      ...new Set(
        coercePublicationActiveGateHandoffNodeIdValues(values)
          .map((value) =>
            normalizePublicationActiveGateHandoffNodeId(value),
          )
          .filter((value) => value !== null),
      ),
    ].sort((left, right) => left.localeCompare(right)),
  );
}

function normalizePublicationActiveGateHandoffText(value) {
  const normalizedValue = String(
    value || PUBLICATION_ACTIVE_GATE_HANDOFF_EMPTY_TEXT,
  ).trim();
  return normalizedValue.length > 0 ?
    normalizedValue :
    PUBLICATION_ACTIVE_GATE_HANDOFF_EMPTY_TEXT;
}

function normalizePublicationActiveGateHandoffInteger(value) {
  const parsedValue = Number(value);
  return Number.isFinite(parsedValue) ? Math.floor(parsedValue) : null;
}

function normalizePublicationActiveGateHandoffDebtCount(
  value,
  nodeIds = PUBLICATION_ACTIVE_GATE_HANDOFF_EMPTY_LIST,
) {
  const normalizedValue = normalizePublicationActiveGateHandoffInteger(value);
  return Math.max(
    0,
    normalizedValue === null ? 0 : normalizedValue,
    normalizePublicationActiveGateHandoffNodeIdList(nodeIds).length,
  );
}

function normalizePublicationActiveGateHandoffStateMarker(value) {
  return String(
    value || PUBLICATION_ACTIVE_GATE_HANDOFF_EMPTY_TEXT,
  ).trim().toLowerCase();
}

function hasPublicationActiveGateHandoffStaleMarker(...values) {
  return values
    .map((value) => normalizePublicationActiveGateHandoffStateMarker(value))
    .some((value) =>
      value === PUBLICATION_ACTIVE_GATE_HANDOFF_STALE_MARKER.STALE ||
      value === PUBLICATION_ACTIVE_GATE_HANDOFF_STALE_MARKER.STALE_USABLE ||
      value === PUBLICATION_ACTIVE_GATE_HANDOFF_STALE_MARKER.BEHIND,
    );
}

function resolvePublicationActiveGateHandoffFirstInteger(...values) {
  for (const value of values) {
    const normalizedValue =
      normalizePublicationActiveGateHandoffInteger(value);
    if (normalizedValue !== null) {
      return normalizedValue;
    }
  }
  return PUBLICATION_ACTIVE_GATE_HANDOFF_ABSENT_INTEGER;
}

function resolvePublicationActiveGateHandoffPublicationEpoch(
  publicationConvergence = null,
) {
  const publicationEpoch = Number(
    publicationConvergence?.[
      PUBLICATION_ACTIVE_GATE_HANDOFF_FIELD.PUBLICATION_EPOCH
    ],
  );
  return Number.isFinite(publicationEpoch) ?
    Math.floor(publicationEpoch) :
    PUBLICATION_ACTIVE_GATE_HANDOFF_UNKNOWN_EPOCH;
}

function resolvePublicationActiveGateHandoffPublicationRevision(
  publicationConvergence = null,
) {
  return resolvePublicationActiveGateHandoffFirstInteger(
    publicationConvergence?.[
      PUBLICATION_ACTIVE_GATE_HANDOFF_FIELD.PUBLICATION_REVISION
    ],
    publicationConvergence?.[
      PUBLICATION_ACTIVE_GATE_HANDOFF_FIELD.SOURCE_SNAPSHOT_VERSION
    ],
    publicationConvergence?.[
      PUBLICATION_ACTIVE_GATE_HANDOFF_FIELD.SOURCE_SNAPSHOT_VERSION_SNAKE
    ],
    publicationConvergence?.[
      PUBLICATION_ACTIVE_GATE_HANDOFF_FIELD.UPDATEDAT
    ],
    publicationConvergence?.[
      PUBLICATION_ACTIVE_GATE_HANDOFF_FIELD.UPDATED_AT
    ],
    publicationConvergence?.[
      PUBLICATION_ACTIVE_GATE_HANDOFF_FIELD.PUBLICATION_EPOCH
    ],
  );
}

function resolvePublicationActiveGateHandoffPublicationStatus(
  publicationConvergence = null,
) {
  // Both convergence producers (publication-recovery-convergence-builder,
  // admin convergence diagnostics) set publicationStatus with any status.
  return readUpperStateField(publicationConvergence?.[
    PUBLICATION_ACTIVE_GATE_HANDOFF_FIELD.PUBLICATION_STATUS
  ]);
}

function resolvePublicationActiveGateHandoffQuorumCount(targetNodeIds = []) {
  if (targetNodeIds.length === 0) {
    return 0;
  }
  return Math.floor(targetNodeIds.length / 2) + 1;
}

function buildPublicationActiveGateReadinessByNodeId(planningSnapshot) {
  if (isPublicationActiveGateHandoffRecord(planningSnapshot?.readinessByNodeId)) {
    return planningSnapshot.readinessByNodeId;
  }
  const entries = Array.isArray(planningSnapshot?.readinessEntries) ?
    planningSnapshot.readinessEntries :
    PUBLICATION_ACTIVE_GATE_HANDOFF_EMPTY_LIST;
  if (entries.length === 0) {
    return PUBLICATION_ACTIVE_GATE_HANDOFF_ABSENT_RECORD;
  }
  const byNodeId = Object.create(null);
  let count = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const nodeId = normalizePublicationActiveGateHandoffNodeId(entry?.nodeId);
    if (nodeId && isPublicationActiveGateHandoffRecord(entry)) {
      byNodeId[nodeId] = entry;
      count += 1;
    }
  }
  return count > 0 ?
    Object.freeze(byNodeId) :
    PUBLICATION_ACTIVE_GATE_HANDOFF_ABSENT_RECORD;
}

const ACTIVE_GATE_SNAPSHOT_OBSERVATION_STATUS = Object.freeze({
  FRESH: 'fresh',
  STALE: 'stale',
  MISSING: 'missing',
});

function hasReadinessEntryReasonCode(entry, targetCode) {
  if (!Array.isArray(entry?.reasons)) {
    return false;
  }
  for (let index = 0; index < entry.reasons.length; index += 1) {
    const reason = entry.reasons[index];
    const code = typeof reason === 'string' ? reason : reason?.code;
    if (code === targetCode) {
      return true;
    }
  }
  return false;
}

function collectPresentNodeRowIdSet(nodeRows) {
  if (!Array.isArray(nodeRows)) {
    return PUBLICATION_ACTIVE_GATE_HANDOFF_ABSENT_RECORD;
  }
  const presentIds = new Set();
  for (let index = 0; index < nodeRows.length; index += 1) {
    const row = nodeRows[index];
    const snakeId = normalizePublicationActiveGateHandoffNodeId(
      row?.[PUBLICATION_ACTIVE_GATE_HANDOFF_FIELD.NODE_ID],
    );
    if (snakeId) {
      presentIds.add(snakeId);
      continue;
    }
    const camelId = normalizePublicationActiveGateHandoffNodeId(
      row?.[PUBLICATION_ACTIVE_GATE_HANDOFF_FIELD.NODEID],
    );
    if (camelId) {
      presentIds.add(camelId);
    }
  }
  return presentIds;
}

function classifyActiveGateSnapshotReadinessEntry(
  nodeId,
  entry,
  presentNodeRowIds,
) {
  if (hasPublicationActiveGateHandoffStaleMarker(
    entry.readinessPlanningTokenStatus,
    entry.projectionReadinessContract?.freshness,
  ) || hasReadinessEntryReasonCode(
    entry,
    CONTROL_PLANE_READINESS_REASON.PLANNING_SNAPSHOT_REFRESH_PENDING,
  )) {
    return ACTIVE_GATE_SNAPSHOT_OBSERVATION_STATUS.STALE;
  }
  if (entry.nodeEvidence === null ||
      hasReadinessEntryReasonCode(
        entry,
        CONTROL_PLANE_READINESS_REASON.NODE_ROW_MISSING,
      )) {
    return ACTIVE_GATE_SNAPSHOT_OBSERVATION_STATUS.MISSING;
  }
  if (presentNodeRowIds !== PUBLICATION_ACTIVE_GATE_HANDOFF_ABSENT_RECORD &&
      !presentNodeRowIds.has(nodeId)) {
    return ACTIVE_GATE_SNAPSHOT_OBSERVATION_STATUS.MISSING;
  }
  return ACTIVE_GATE_SNAPSHOT_OBSERVATION_STATUS.FRESH;
}

function recordActiveGateSnapshotObservation(state, nodeId, entry) {
  if (!nodeId || !isPublicationActiveGateHandoffRecord(entry)) {
    return;
  }
  const status = classifyActiveGateSnapshotReadinessEntry(
    nodeId,
    entry,
    state.presentNodeRowIds,
  );
  if (status === ACTIVE_GATE_SNAPSHOT_OBSERVATION_STATUS.STALE) {
    state.sawStaleEntry = true;
    return;
  }
  if (status === ACTIVE_GATE_SNAPSHOT_OBSERVATION_STATUS.FRESH) {
    state.observedNodeIds.push(nodeId);
  }
}

function collectActiveGateSnapshotObservations(planningSnapshot) {
  const state = {
    presentNodeRowIds: collectPresentNodeRowIdSet(planningSnapshot?.nodeRows),
    observedNodeIds: [],
    sawStaleEntry: false,
  };
  if (Array.isArray(planningSnapshot?.readinessEntries)) {
    for (let index = 0; index < planningSnapshot.readinessEntries.length; index += 1) {
      const entry = planningSnapshot.readinessEntries[index];
      recordActiveGateSnapshotObservation(
        state,
        normalizePublicationActiveGateHandoffNodeId(entry?.nodeId),
        entry,
      );
    }
  }
  if (isPublicationActiveGateHandoffRecord(planningSnapshot?.readinessByNodeId)) {
    for (const [key, entry] of Object.entries(planningSnapshot.readinessByNodeId)) {
      recordActiveGateSnapshotObservation(
        state,
        normalizePublicationActiveGateHandoffNodeId(key),
        entry,
      );
    }
  }
  return state;
}

function resolveActiveGateSnapshotCoverageRevision(planningSnapshot) {
  const latestPublished = planningSnapshot?.latestPublishedPublicationRow;
  const latest = planningSnapshot?.latestPublicationRow;
  return resolvePublicationActiveGateHandoffFirstInteger(
    planningSnapshot?.sourceSnapshotVersion,
    latestPublished?.sourceSnapshotVersion,
    latestPublished?.publicationEpoch,
    latest?.sourceSnapshotVersion,
    latest?.publicationEpoch,
  );
}

function buildPublicationActiveGateSnapshotCoverage(planningSnapshot) {
  if (isPublicationActiveGateHandoffRecord(planningSnapshot?.snapshotCoverage)) {
    return planningSnapshot.snapshotCoverage;
  }
  const {observedNodeIds, sawStaleEntry} =
    collectActiveGateSnapshotObservations(planningSnapshot);
  const normalizedNodeIds = normalizePublicationActiveGateHandoffNodeIdList(
    observedNodeIds,
  );
  if (normalizedNodeIds.length === 0 && !sawStaleEntry) {
    return PUBLICATION_ACTIVE_GATE_HANDOFF_ABSENT_RECORD;
  }
  const revision = resolveActiveGateSnapshotCoverageRevision(planningSnapshot);
  return Object.freeze({
    nodeIds: normalizedNodeIds,
    ...(revision !== PUBLICATION_ACTIVE_GATE_HANDOFF_ABSENT_INTEGER ?
      {revision} :
      {}),
    fresh: !sawStaleEntry,
  });
}

function buildActivePublicationRowMetadataFields(activePublicationRow) {
  if (!activePublicationRow) {
    return {};
  }
  const fields = {};
  if (activePublicationRow.status) {
    fields.publicationStatus = activePublicationRow.status;
  }
  if (
    activePublicationRow.sourceSnapshotVersion !== undefined &&
    activePublicationRow.sourceSnapshotVersion !== null
  ) {
    fields.sourceSnapshotVersion = activePublicationRow.sourceSnapshotVersion;
  }
  return fields;
}

function buildPendingCandidateConvergenceFields(pendingCandidate) {
  return {
    pendingCandidateNodeIds: pendingCandidate?.nodeIds ?? [],
    pendingCandidateAcknowledgedNodeIds:
      pendingCandidate?.publicationRow?.acknowledgedNodeIds ?? [],
  };
}

// The active gate's publication convergence from a planning snapshot, by the
// snapshot owner's two reads, each under its own name: (a) published
// membership, which the handoff treats as published and acknowledged, and (b)
// the pending candidate, whose members are not missing (already asked) and
// for whom a reconcile target never acknowledges (the handoff selection).
function buildPublicationActiveGateMembershipConvergence(planningSnapshot) {
  const publicationReads = {
    latestPublicationRow: planningSnapshot?.latestPublicationRow,
    latestPublishedPublicationRow:
      planningSnapshot?.latestPublishedPublicationRow,
  };
  const pendingCandidate = resolvePendingMembershipCandidate(publicationReads);
  const activePublicationRow =
    publicationReads.latestPublishedPublicationRow ||
    publicationReads.latestPublicationRow ||
    null;
  return {
    publicationEpoch:
      publicationReads.latestPublishedPublicationRow?.publicationEpoch ??
      publicationReads.latestPublicationRow?.publicationEpoch ??
      0,
    ...buildActivePublicationRowMetadataFields(activePublicationRow),
    publishedActiveNodeIds: resolvePublishedActiveNodeIds({
      ...publicationReads,
      requirePublishedMembership: true,
    }),
    ...buildPendingCandidateConvergenceFields(pendingCandidate),
  };
}

export {
  buildPublicationActiveGateMembershipConvergence,
  buildPublicationActiveGateReadinessByNodeId,
  buildPublicationActiveGateSnapshotCoverage,
  isPublicationActiveGateHandoffRecord,
  normalizePublicationActiveGateHandoffNodeId,
  coercePublicationActiveGateHandoffNodeIdValues,
  normalizePublicationActiveGateHandoffNodeIdList,
  normalizePublicationActiveGateHandoffText,
  normalizePublicationActiveGateHandoffInteger,
  normalizePublicationActiveGateHandoffDebtCount,
  normalizePublicationActiveGateHandoffStateMarker,
  hasPublicationActiveGateHandoffStaleMarker,
  resolvePublicationActiveGateHandoffFirstInteger,
  resolvePublicationActiveGateHandoffPublicationEpoch,
  resolvePublicationActiveGateHandoffPublicationRevision,
  resolvePublicationActiveGateHandoffPublicationStatus,
  resolvePublicationActiveGateHandoffQuorumCount,
};
