// Raft snapshot checkpoint vocabulary (quest raft-snapshot-checkpoint-format,
// spec solve/specs/raft-snapshot-transfer-install/ R1). This file owns the
// envelope version, descriptor field sets, payload-kind compatibility matrix,
// applied-watermark state keys, and every typed creation/validation outcome.
// Transfer (S3), install (S2), and retention (S5) own their own vocabulary.

const RAFT_CHECKPOINT_ENVELOPE_VERSION = 1;

// Directory + file layout of one sealed checkpoint generation:
// {checkpointsRoot}/{lastIncludedIndex}/payload.db + checkpoint.json.
// The descriptor is the publication token: it is written (atomic + durable)
// only after the payload bytes are durable, so payload-without-descriptor is
// always a typed PARTIAL, never recovery progress.
const RAFT_CHECKPOINTS_DIRNAME = 'checkpoints';
const RAFT_CHECKPOINT_DESCRIPTOR_FILE = 'checkpoint.json';
const RAFT_CHECKPOINT_PAYLOAD_FILE = 'payload.db';

// SQLite sidecar names whose presence next to a sealed payload means the
// payload bytes on disk do not equal the effective database content.
const RAFT_CHECKPOINT_PAYLOAD_SIDECAR_SUFFIXES = Object.freeze(['-wal', '-shm']);

// Payload-kind compatibility matrix (S1 authoring bar): every kind and its
// state-machine include/exclude rule. One raft group == one SQLite file, so
// the rule is table-name-based; an exclude built as `_%` would silently
// discard application state after install.
// Databases with no durable on-disk file (e.g., `:memory:` SQLite databases)
// are typed UNSUPPORTED_ADAPTER at creation.
const RAFT_CHECKPOINT_PAYLOAD_KIND = Object.freeze({
  SQLITE_STATE_MACHINE_IMAGE: 'sqlite_state_machine_image',
  RAFT_RS_REPLICA_IMAGE: 'raft_rs_replica_image',
});

const RAFT_CHECKPOINT_PAYLOAD_VERSION = Object.freeze({
  [RAFT_CHECKPOINT_PAYLOAD_KIND.SQLITE_STATE_MACHINE_IMAGE]: 1,
  [RAFT_CHECKPOINT_PAYLOAD_KIND.RAFT_RS_REPLICA_IMAGE]: 2,
});

const RAFT_RS_CHECKPOINT_DESCRIPTOR_FIELDS = Object.freeze([
  'groupId', 'appliedIndex', 'appliedTerm', 'membershipGenerationIndex',
  'confState', 'peerReservations',
]);
const RAFT_RS_CHECKPOINT_CONF_STATE_FIELDS = Object.freeze([
  'voters', 'learners', 'votersOutgoing', 'learnersNext', 'autoLeave',
]);
const RAFT_RS_CHECKPOINT_PEER_RESERVATION_FIELDS = Object.freeze([
  'replicaIdentity', 'peerId',
]);
// The two recorded facts a reservation may carry, each present exactly when
// recorded: the committed node identity and the committed learner origin.
const RAFT_RS_CHECKPOINT_PEER_RESERVATION_OPTIONAL_FIELDS = Object.freeze([
  'nodeId', 'learnerAdmission',
]);
const RAFT_RS_CHECKPOINT_REASON = Object.freeze({
  DESCRIPTOR: 'raftRs',
  BOUNDARY: 'raft_rs_boundary',
  PAYLOAD_KIND_REQUIRED: 'raft_rs_payload_kind_required',
  PEER_RESERVATIONS: 'peer_reservations',
  PAYLOAD_TABLES: 'raft_rs_payload_tables',
  PREPARED_TRANSACTIONS: 'prepared_participant_transactions',
  LOCAL_TRANSACTION_OPEN: 'local_transaction_open',
  CATCHUP_INSTALL_ACTIVE: 'catchup_install_active',
  REPLICA_RETIRING: 'replica_retiring',
  DATABASE_CLOSED: 'database_closed',
  GENERATION_BUSY: 'checkpoint_generation_busy',
  GENERATION_CONFLICT: 'checkpoint_generation_conflict',
});

// Typed creation outcomes. CREATED is the only success; every other outcome
// must never be advertised as recovery progress.
const RAFT_CHECKPOINT_CREATION_OUTCOME = Object.freeze({
  IMAGE_REJECTED: 'image_rejected',
  CREATED: 'created',
  UNSUPPORTED_ADAPTER: 'unsupported_adapter',
  APPLY_WATERMARK_DIVERGENCE: 'apply_watermark_divergence',
  PREPARED_TRANSACTIONS_PENDING: 'prepared_transactions_pending',
  PUBLISH_FENCED: 'publish_fenced',
  GENERATION_UNAVAILABLE: 'generation_unavailable',
});

// Typed validation outcomes (R1: partial, corrupt, unsupported, stale, and
// foreign checkpoints SHALL be typed and never advertised as progress).
const RAFT_CHECKPOINT_VALIDATION_OUTCOME = Object.freeze({
  VALID: 'valid',
  PARTIAL: 'partial',
  PUBLICATION_ACTIVE: 'publication_active',
  CORRUPT_DESCRIPTOR: 'corrupt_descriptor',
  CORRUPT_PAYLOAD: 'corrupt_payload',
  UNSUPPORTED_ENVELOPE_VERSION: 'unsupported_envelope_version',
  UNSUPPORTED_PAYLOAD_KIND: 'unsupported_payload_kind',
  FOREIGN_CLUSTER: 'foreign_cluster',
  FOREIGN_GROUP: 'foreign_group',
  FOREIGN_ENTITY: 'foreign_entity',
  STALE_EPOCH: 'stale_epoch',
});

// Descriptor shape (exact-object: unknown or missing fields are typed
// CORRUPT_DESCRIPTOR). Identity fields are supplied by the creating owner;
// the authoritative production sources for clusterId and membershipEpoch are
// pinned when S2/S3 wire real callers (recorded in the design note).
const RAFT_CHECKPOINT_DESCRIPTOR_FIELDS = Object.freeze([
  'envelopeVersion',
  'clusterId',
  'raftGroupId',
  'entity',
  'membershipEpoch',
  'lastIncludedIndex',
  'lastIncludedTerm',
  'maxCommittedHlc',
  'payloadKind',
  'payloadVersion',
  'payloadByteLength',
  'payloadDigest',
]);
const RAFT_RS_CHECKPOINT_ENVELOPE_FIELDS = Object.freeze([
  ...RAFT_CHECKPOINT_DESCRIPTOR_FIELDS, 'raftRs',
]);

const RAFT_CHECKPOINT_ENTITY_FIELDS = Object.freeze(['kind', 'id']);

export {
  RAFT_CHECKPOINTS_DIRNAME,
  RAFT_CHECKPOINT_CREATION_OUTCOME,
  RAFT_CHECKPOINT_DESCRIPTOR_FIELDS,
  RAFT_CHECKPOINT_DESCRIPTOR_FILE,
  RAFT_CHECKPOINT_ENTITY_FIELDS,
  RAFT_CHECKPOINT_ENVELOPE_VERSION,
  RAFT_CHECKPOINT_PAYLOAD_FILE,
  RAFT_CHECKPOINT_PAYLOAD_KIND,
  RAFT_CHECKPOINT_PAYLOAD_SIDECAR_SUFFIXES,
  RAFT_CHECKPOINT_PAYLOAD_VERSION,
  RAFT_CHECKPOINT_VALIDATION_OUTCOME,
  RAFT_RS_CHECKPOINT_CONF_STATE_FIELDS,
  RAFT_RS_CHECKPOINT_DESCRIPTOR_FIELDS,
  RAFT_RS_CHECKPOINT_ENVELOPE_FIELDS,
  RAFT_RS_CHECKPOINT_PEER_RESERVATION_FIELDS,
  RAFT_RS_CHECKPOINT_PEER_RESERVATION_OPTIONAL_FIELDS,
  RAFT_RS_CHECKPOINT_REASON,
};
