// New-process decision of a migration cutover whose answer was lost with its
// process (owner ruling 3: lost-answer recovery). The production decider
// (cutoverCatalog, then resolveUncertainCutover) runs on the migration row read
// from the killed seed's disk. Every write is refused, as on a node whose write
// path is gone; every read is answered from the real post-SIGKILL catalog file.
// This decides the outcome; it does not record COMPLETED or restart the node.
import fs from 'node:fs';
import Database from 'better-sqlite3';
import {createMigrationWorkflowOwners} from
  '../../../src/migration/migration-composition.js';

const QUIET = Object.freeze({info() {}, warn() {}, error() {}, debug() {}});
const {catalogRequest, migrationRow} = JSON.parse(fs.readFileSync(process.stdin.fd, 'utf8'));
const calls = {refusedWrites: 0, diskReads: 0};
const sqlCore = {
  executeQuery: async (sql, params = []) => {
    if (!/^\s*SELECT\b/iu.test(sql)) {
      calls.refusedWrites += 1;
      return {success: false, error: 'the killed node has no write path'};
    }
    calls.diskReads += 1;
    const db = new Database(catalogRequest.dbPath, {readonly: true, fileMustExist: true});
    try {
      return {success: true, rows: db.prepare(sql).all(...params)};
    } finally {
      db.close();
    }
  },
};
const {migrationCoordinator} = createMigrationWorkflowOwners({sqlCore,
  systemTableCache: {}, logger: QUIET, now: () => 0});
let observation = null;
let refusal = null;
try {
  observation = await migrationCoordinator.cutoverCatalog(migrationRow);
} catch (error) {
  refusal = error?.message ?? String(error);
}
process.stdout.write(JSON.stringify({observation, refusal, ...calls}));
