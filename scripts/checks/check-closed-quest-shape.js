#!/usr/bin/env node
/**
 * Closed quests hold their minimal terminal proof
 * (`npm run audit:closed-quest-shape`).
 *
 * The original criterion said a closed quest contains exactly `quest.json`
 * and `log.ndjson`. That confused minimal storage shape with reproducible
 * terminal proof: a quest whose sealed `doneWhen` cites a receipt or an
 * oracle cannot delete that file without making its own terminal claim
 * unverifiable. The invariant is therefore:
 *
 *   a closed quest contains exactly its canonical record, its append-only
 *   log, and the proof artifacts its sealed terminal claim requires, and
 *   those artifacts are neither deleted nor modified after closure.
 *
 * "After closure" is measured at each commit transition, from the quest's own
 * log as it stood there. Asking whether a quest is closed now and applying
 * that answer to every earlier edge would condemn the very commits that built
 * the evidence a quest went on to close upon.
 *
 * Which artifacts a sealed claim requires is derived structurally, by the
 * probe owner, from the sealed `doneWhen`. Nothing is inferred from prose or
 * from a filename, so mentioning `something.json` in a log entry grants it
 * nothing. Retained proof stays counted in the active footprint; this check
 * governs what may exist, not what it costs.
 *
 * Ownership: the store owns quest layout, sealed acceptance owns what proof
 * is required, the probe owner classifies the artifacts, this check enforces
 * the composition, and the size accounting counts them.
 *
 * `--base <ref>` overrides the admitted range, `--metric` prints the number
 * of offending quests and nothing else.
 */

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  LOG_FILE, QUESTS_DIR, QUEST_FILE, QUEST_STATUS,
} from '../solve/schema.js';
import {
  listQuestIds, questState, readLog, readQuest,
} from '../solve/store.js';
import {requiredProofArtifacts} from '../solve/probes.js';
import {
  admittedEdges, baseFromArgv, changedPathsBetween, readBlobs, reportRecordOffences, trackedAt,
} from './quest-record-transitions.js';
import {repositoryCheckBase} from './changed-paths.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PATH_SEPARATOR = '/';
const ARGV_OFFSET = 2;
const WORKING_TREE = 'working tree';
const LINE_SEPARATOR = '\n';
const EMPTY_TEXT = '';
const STATUS_ADDED = 'A';
const STATUS_DELETED = 'D';
const OFFENCE = Object.freeze({
  UNREQUIRED: 'is not required by the sealed terminal claim',
  MISSING: 'is required by the sealed terminal claim and is gone',
  MUTATED: 'is required by the sealed terminal claim and was modified after closure',
});
const CLEAN_MESSAGE = 'closed-quest shape: clean';
const OFFENCE_HEADER = 'closed-quest shape: refusing closed quests that are ' +
  'not their minimal terminal proof';
const REMEDIATION = 'A closed quest holds its record, its log, and exactly ' +
  'the artifacts its sealed doneWhen requires. Remove what the claim does ' +
  'not need; never remove or rewrite what it does.';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFlatMap = Function.call.bind(Array.prototype.flatMap);
const arrayMap = Function.call.bind(Array.prototype.map);
const bufferEquals = Function.call.bind(Buffer.prototype.equals);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);

function walk(root, relative) {
  const absolute = path.join(root, relative);
  if (!fs.existsSync(absolute)) return [];
  return arrayFlatMap(fs.readdirSync(absolute, {withFileTypes: true}), (entry) => {
    const child = `${relative}${PATH_SEPARATOR}${entry.name}`;
    return entry.isDirectory() ? walk(root, child) : [child];
  });
}

// The paths a quest is allowed to hold once closed: its record, its log, and
// whatever the probe owner derives from the sealed claim that lives inside
// the quest's own directory.
function hasSealedClaim(state) {
  return state.status === QUEST_STATUS.SOLVED || state.seal !== null;
}

function allowedPaths(root, id, claimSealed) {
  const quest = readQuest(root, id);
  const directory = `${QUESTS_DIR}${PATH_SEPARATOR}${id}`;
  const prefix = `${directory}${PATH_SEPARATOR}`;
  const required = claimSealed ?
    arrayFilter(requiredProofArtifacts(quest.doneWhen),
      (file) => stringStartsWith(file, prefix)) :
    [];
  return {
    directory,
    required,
    allowed: new Set([
      `${prefix}${QUEST_FILE}`, `${prefix}${LOG_FILE}`, ...required,
    ]),
  };
}

const OPEN_QUEST_CLAIM = Object.freeze({closed: false, sealed: false});

function closedClaimFromState(state) {
  return state.terminal ?
    {closed: true, sealed: hasSealedClaim(state)} :
    OPEN_QUEST_CLAIM;
}

function closedClaim(root, id) {
  return closedClaimFromState(questState(readLog(root, id)));
}

// Whether a quest had already closed at a revision, read from the log as it
// stood there. Present-tense closure is the wrong question for a past edge: a
// quest closing today would otherwise make every earlier edit to its evidence
// look like a post-closure rewrite, including the edits that produced the
// evidence it closed on.
function closedClaimFromLog(log) {
  if (!log) return OPEN_QUEST_CLAIM;
  const entries = [];
  for (const line of stringSplit(String(log), LINE_SEPARATOR)) {
    if (stringTrim(line) === EMPTY_TEXT) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      return OPEN_QUEST_CLAIM;
    }
  }
  return closedClaimFromState(questState(entries));
}

function questRecordFromBlob(record) {
  if (!record) return null;
  try {
    return JSON.parse(String(record));
  } catch {
    return null;
  }
}

// Composition: every file the closed quest holds must be one the sealed
// claim justifies, and every artifact it justifies must still be there.
// An unsealed superseded/exhausted quest has no sealed claim, so it holds
// only its record and log.
function compositionOffences(root, id, claimSealed) {
  const {directory, required, allowed} = allowedPaths(root, id, claimSealed);
  const present = walk(root, directory);
  const offences = arrayMap(arrayFilter(present, (file) => !allowed.has(file)),
    (file) => ({quest: id, path: file, reason: OFFENCE.UNREQUIRED, at: WORKING_TREE}));
  for (const file of required) {
    if (!fs.existsSync(path.join(root, file))) {
      offences.push({quest: id, path: file, reason: OFFENCE.MISSING, at: WORKING_TREE});
    }
  }
  return offences;
}

// Immutability: once a quest is closed, a commit may not change an artifact
// its sealed claim requires. Deletion is caught by composition; this catches
// rewriting, which would otherwise leave the terminal claim standing on
// evidence that no longer says what it said.
function mutationOffences(root, edge, closedRequirements) {
  const changed = arrayFilter(changedPathsBetween(root, edge.parent, edge.child),
    (entry) => entry.status !== STATUS_ADDED && closedRequirements.has(entry.path));
  if (changed.length === 0) return [];
  const blobs = readBlobs(root, arrayFlatMap(changed, (entry) => [
    {key: `${edge.parent}:${entry.path}`, rev: `${edge.parent}:${entry.path}`},
    {key: `${edge.child}:${entry.path}`, rev: `${edge.child}:${entry.path}`},
  ]));
  const offences = [];
  for (const entry of changed) {
    const before = blobs.get(`${edge.parent}:${entry.path}`);
    if (!before) continue;
    const after = entry.status === STATUS_DELETED ? null :
      blobs.get(`${edge.child}:${entry.path}`) || null;
    if (after === null || !bufferEquals(after, before)) {
      offences.push({quest: closedRequirements.get(entry.path), path: entry.path,
        reason: after === null ? OFFENCE.MISSING : OFFENCE.MUTATED, at: edge.child});
    }
  }
  return offences;
}

// Every artifact required by a quest that is already closed at `rev`, mapped
// to the quest that requires it.
// The reads are batched per revision - every quest's log in one cat-file
// batch, then the closed quests' records in one more - because this runs
// once per admitted edge, and a branch carrying many unpublished commits
// used to pay two git spawns per quest per edge (tens of thousands of
// spawns; minutes) for the same answer.
function closedRequirementsAt(root, rev) {
  const requirements = new Map();
  const questFiles = trackedAt(root, rev, (file) =>
    stringStartsWith(file, `${QUESTS_DIR}${PATH_SEPARATOR}`) &&
    stringEndsWith(file, `${PATH_SEPARATOR}${QUEST_FILE}`));
  const quests = [];
  for (const file of questFiles) {
    const id = stringSlice(file, `${QUESTS_DIR}${PATH_SEPARATOR}`.length,
      file.length - `${PATH_SEPARATOR}${QUEST_FILE}`.length);
    if (stringIncludes(id, PATH_SEPARATOR)) continue;
    const logFile = `${QUESTS_DIR}${PATH_SEPARATOR}${id}` +
      `${PATH_SEPARATOR}${LOG_FILE}`;
    quests.push({id, file, logFile});
  }
  const logs = readBlobs(root, arrayMap(quests,
    (quest) => ({key: quest.logFile, rev: `${rev}:${quest.logFile}`})));
  const sealed = arrayFilter(quests, (quest) => {
    const claim = closedClaimFromLog(logs.get(quest.logFile));
    return claim.closed && claim.sealed;
  });
  const records = readBlobs(root, arrayMap(sealed,
    (quest) => ({key: quest.file, rev: `${rev}:${quest.file}`})));
  for (const quest of sealed) {
    const record = questRecordFromBlob(records.get(quest.file));
    if (!record) continue;
    for (const artifact of requiredProofArtifacts(record.doneWhen)) {
      requirements.set(artifact, quest.id);
    }
  }
  return requirements;
}

/**
 * Every closed quest that is not exactly its minimal terminal proof.
 * @param {{root?: string, base?: string}} [options]
 * @return {Array<{quest: string, path: string, reason: string, at: string}>}
 */
function closedQuestShapeOffences(options = {}) {
  const root = options.root || REPO_ROOT;
  const base = options.base || repositoryCheckBase(root);
  const closedQuests = arrayFilter(
    arrayMap(listQuestIds(root), (id) => ({id, claim: closedClaim(root, id)})),
    (entry) => entry.claim.closed,
  );
  const composition = arrayFlatMap(closedQuests,
    (entry) => compositionOffences(root, entry.id, entry.claim.sealed));
  // The requirement set is asked for at each edge's parent, not at HEAD. A
  // quest that closes today would otherwise make every earlier edit to the
  // evidence it closed on look like a post-closure rewrite - including the
  // edits that produced that evidence.
  const mutations = arrayFlatMap(admittedEdges(root, base), (edge) => {
    const requirements = closedRequirementsAt(root, edge.parent);
    return requirements.size === 0 ? [] :
      mutationOffences(root, edge, requirements);
  });
  return [...composition, ...mutations];
}

function main(argv) {
  const base = baseFromArgv(argv);
  return reportRecordOffences({argv,
    offences: closedQuestShapeOffences(base ? {base} : {}),
    cleanMessage: CLEAN_MESSAGE, header: OFFENCE_HEADER, remediation: REMEDIATION});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(ARGV_OFFSET));
}

export {OFFENCE, closedQuestShapeOffences};
