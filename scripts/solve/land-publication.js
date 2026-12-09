// The one owner of what a prepared candidate is.
//
// A prepared candidate is identified by its CONTENT: every path the landing
// commit changes with its resulting mode and blob, the quest's own log
// excluded, in one canonical list with one digest (`changeSetOf`). `land`
// records that identity when it prepares. Closure from the publication receipt
// is not activated.

import crypto from 'node:crypto';

import {spawnGit} from '../checks/git-invocation.js';
import {LOG_FILE, QUESTS_DIR} from './schema.js';
import {changedPaths, git, latestAssignment} from './guards.js';

const HEAD = 'HEAD';
const LINE_SEPARATOR = '\n';
const NUL = '\0';
const FIELD_SEPARATOR = ' ';
const PATH_SEPARATOR = '/';
const RAW_PREFIX_LENGTH = 1;
const RAW_FIELDS = Object.freeze({MODE: 1, BLOB: 3});
const HASH_ALGORITHM = 'sha256';
const HASH_ENCODING = 'hex';
const TEXT_ENCODING = 'utf8';
const DIFF_TREE = Object.freeze(['diff-tree', '-r', '-z', '--no-renames']);
const WRITE_TREE = Object.freeze(['write-tree']);
const PROBLEM = Object.freeze({
  NOT_ACTIVATED: 'closure from the publication receipt is not activated; the quest stays ' +
    'prepared until the closure rule is independently approved',
  LOG_ONLY: 'the candidate changes nothing but the quest log; there is nothing to prepare',
  RECORD_ONLY: 'the candidate changes nothing outside its quest directory, and the package ' +
    'assignment is not the quest record itself; a record-only candidate is prepared only for ' +
    'a quest whose assignment names paths inside its own directory alone',
});

function questLog(id) {
  return `${QUESTS_DIR}/${id}/${LOG_FILE}`;
}

function sha256(text) {
  return crypto.createHash(HASH_ALGORITHM).update(text).digest(HASH_ENCODING);
}

function byPath(left, right) {
  if (left.path === right.path) return 0;
  return left.path < right.path ? -1 : 1;
}

/**
 * The content `to` introduces over `from`: each changed path with its
 * resulting `mode blob` (zeros for a deletion), the quest's own log excluded,
 * in path order, and one sha256 over that canonical list. The one computation
 * of a candidate's identity, at preparation and at closure.
 * @param {string} root
 * @param {string} id
 * @param {string} from a commit or tree
 * @param {string} to a commit or tree
 * @return {{entries: Array<{path: string, state: string}>, identity: string}|null}
 */
function changeSetOf(root, id, from, to) {
  const listed = spawnGit([...DIFF_TREE, from, to], {cwd: root, encoding: TEXT_ENCODING});
  if (listed.status !== 0) return null;
  const fields = String(listed.stdout).split(NUL);
  const entries = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const raw = fields[index].slice(RAW_PREFIX_LENGTH).split(FIELD_SEPARATOR);
    const filePath = fields[index + 1];
    if (filePath !== questLog(id)) {
      entries.push({path: filePath,
        state: `${raw[RAW_FIELDS.MODE]}${FIELD_SEPARATOR}${raw[RAW_FIELDS.BLOB]}`});
    }
  }
  entries.sort(byPath);
  const canonical = entries.map((entry) => `${entry.state}${FIELD_SEPARATOR}${entry.path}`)
    .join(LINE_SEPARATOR);
  return {entries, identity: sha256(canonical)};
}

/**
 * The identity of the staged candidate: the index against HEAD.
 * @param {string} root
 * @param {string} id
 * @return {string}
 */
function stagedContentIdentity(root, id) {
  return changeSetOf(root, id, HEAD, git(root, WRITE_TREE).trim()).identity;
}

/**
 * Preparation refuses a candidate with nothing to integrate: nothing but the
 * quest log, or nothing outside the quest directory unless the package
 * assignment is the quest record itself (only paths inside its own directory).
 * @param {string} root
 * @param {{id: string}} quest
 * @param {Object[]} log
 * @param {string[]} paths the changed paths outside the quest directory
 * @return {string[]}
 */
function candidateContentProblems(root, quest, log, paths, allChanged = null) {
  if (paths.length > 0) return [];
  const own = `${QUESTS_DIR}/${quest.id}${PATH_SEPARATOR}`;
  const current = allChanged === null ? changedPaths(root) : allChanged;
  const record = current.filter((filePath) => filePath !== questLog(quest.id));
  if (record.length === 0) return [PROBLEM.LOG_ONLY];
  const assigned = latestAssignment(log)?.assignment?.paths ?? [];
  return assigned.length > 0 && assigned.every((filePath) => filePath.startsWith(own)) ?
    [] : [PROBLEM.RECORD_ONLY];
}

export {PROBLEM as PUBLICATION_PROBLEM, candidateContentProblems, stagedContentIdentity};
