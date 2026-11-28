// Which failures of a pinned mirror replay's validation mean a malformed
// payload (src/raft/snapshot-application-content.js): every failure the
// payload's own bytes cause carries the mirror codec's BYTES code and refuses
// the payload; a failure that is not about the payload (an I/O error) is the
// host's and propagates instead of being read as a corrupt payload.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import Database from 'better-sqlite3';

import {ENTITY_TYPE} from '../../src/constants/addresses.js';
import {
  MIRROR_RETENTION_CUSTODY_COMMAND_ERROR,
} from '../../src/partition/partition-committed-statement-outcome-constants.js';
import {
  scrubRaftRsCheckpointPayload, validateRaftRsPayloadTables,
} from '../../src/raft/snapshot-application-content.js';
import {
  PINNED_EFFECTS_TABLE, rewriteStoredDefinition, seedPinnedMirrorEffect, storedDefinition,
  unknownCollationEffectsDefinition, unknownModuleEffectsDefinition,
} from './pinned-mirror-payload-fixture.js';

const DESCRIPTOR = Object.freeze({entity: Object.freeze({kind: ENTITY_TYPE.PARTITION})});
const BYTES = Object.freeze({code: MIRROR_RETENTION_CUSTODY_COMMAND_ERROR.BYTES});
const REPLAY_JOIN_MARKER = 'LEFT JOIN';

// A partition payload holding one pinned, applied mirror effect.
function pinnedPayload(file = ':memory:') {
  const db = new Database(file);
  db.exec('CREATE TABLE raft_rs_peer_identity (id TEXT PRIMARY KEY)');
  seedPinnedMirrorEffect(db);
  assert.equal(validateRaftRsPayloadTables(db, DESCRIPTOR), true, 'the payload is valid');
  return db;
}

// The replay read fails with a SQLite result code, as better-sqlite3 raises it.
function failingReplayRead(db, code) {
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    if (String(sql).includes(REPLAY_JOIN_MARKER)) {
      throw Object.assign(new Error(`replay read failed: ${code}`), {code});
    }
    return prepare(sql);
  };
}

test('payload error: a pinned replay without its committed outcome table carries BYTES', () => {
  const db = pinnedPayload();
  try {
    db.exec('DROP TABLE _partition_statement_outcomes');
    assert.equal(validateRaftRsPayloadTables(db, DESCRIPTOR), false, 'the payload is refused');
    assert.throws(() => scrubRaftRsCheckpointPayload(db, ENTITY_TYPE.PARTITION), BYTES);
  } finally {
    db.close();
  }
});

test('payload error: an effects table without a replayed column is refused', () => {
  const db = pinnedPayload();
  try {
    db.exec('ALTER TABLE _partition_statement_outcome_effects DROP COLUMN mutation_kind');
    assert.equal(validateRaftRsPayloadTables(db, DESCRIPTOR), false);
  } finally {
    db.close();
  }
});

test('payload error: a corrupt page in the replay read carries BYTES', () => {
  const db = pinnedPayload();
  try {
    failingReplayRead(db, 'SQLITE_CORRUPT');
    assert.equal(validateRaftRsPayloadTables(db, DESCRIPTOR), false, 'the payload is refused');
    assert.throws(() => scrubRaftRsCheckpointPayload(db, ENTITY_TYPE.PARTITION), BYTES);
  } finally {
    db.close();
  }
});

test('host error: an I/O failure in the replay read propagates, never a corrupt payload', () => {
  const db = pinnedPayload();
  try {
    failingReplayRead(db, 'SQLITE_IOERR_READ');
    assert.throws(() => validateRaftRsPayloadTables(db, DESCRIPTOR),
      {code: 'SQLITE_IOERR_READ'});
  } finally {
    db.close();
  }
});

// A pinned payload file whose effects table definition a hostile producer
// rewrote; reopened read-only, as a receiver validates it.
function hostilePayload(t, rewrite) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostile-payload-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'payload.sqlite');
  const db = pinnedPayload(file);
  rewrite(db);
  db.close();
  const readonly = new Database(file, {readonly: true});
  t.after(() => readonly.close());
  return readonly;
}

test('payload error: an effects table with an unknown collation is refused, not thrown', (t) => {
  const db = hostilePayload(t, (writable) => rewriteStoredDefinition(writable,
    PINNED_EFFECTS_TABLE, unknownCollationEffectsDefinition(
      storedDefinition(writable, PINNED_EFFECTS_TABLE))));
  assert.equal(validateRaftRsPayloadTables(db, DESCRIPTOR), false, 'the payload is refused');
});

test('payload error: an effects table declared as an unknown virtual table is refused, not thrown',
  (t) => {
    const db = hostilePayload(t, (writable) => rewriteStoredDefinition(writable,
      PINNED_EFFECTS_TABLE, unknownModuleEffectsDefinition(), {dropIndexes: true}));
    assert.equal(validateRaftRsPayloadTables(db, DESCRIPTOR), false, 'the payload is refused');
  });
