// The four v2 commands: start, note, probe, land (+ evidence add, board).
// Every command is a function of (root, options) returning a result object;
// the CLI prints it. Nothing here writes outside solve/quests/<id>/ except
// `land`, which commits. `land` prepares an approved candidate (a local
// commit, recorded `prepared`, tests never executed); closure from the
// publication receipt is not activated, so it never records `solved`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

import {requiresInventoryRefresh} from '../generate-integration-metadata.js';
import {waitForLoadHeadroomSync} from '../checks/wait-for-load-headroom.js';
import {
  HEADROOM, formatThermalOutcome, waitForThermalHeadroom,
} from '../checks/wait-for-thermal-headroom.js';
import {
  CONTROLLER_RESERVATION_KIND, CONTROLLER_RESERVATION_OUTCOME,
  acquireExclusiveControllerLease, formatReservationOutcome,
} from '../lab/controller-reservation.js';
import {isFleetOnlyMode} from '../lab/fleet-policy.js';

import {
  CERTIFICATION_ONLY_PROBES, CLASS_FIX, ENTRY_TYPE, EPIC_PROOF, EPIC_STATUS,
  FINDING_KIND, NEXT_OWNER, QUEST_SCHEMA, QUEST_STATUS, TERMINAL_STATUSES, VERDICT,
  entryProblems, epicProblems, questProblems, text,
} from './schema.js';
import {
  appendEntry, evidenceDir, isOpenEpic, listEpics, listQuestIds, logFile, questDir,
  questExists, questState, readEpic, readLog, readQuest, writeQuest,
} from './store.js';
import {measure, requiredProofArtifacts} from './probes.js';
import {
  canonicalImportGraphProblem, changedPaths, coupledPairProblems,
  epicScopeProblems, git, headSha, packageScopeProblems,
  refreshIntegrationMetadataOnFleet, stageablePaths, staticQualityProblems,
} from './guards.js';
import {
  candidateReviewPaths, computeCandidateDigest, landingLogProblems, landingLogSnapshot,
  pathsOutsideQuest, proofInputProblems,
  stagedCandidateProblems, verificationProblems,
} from './candidate-review.js';
import {
  EVIDENCE_REF_PREFIX, addingCommits, bundleBasename, deleteSharedEvidenceAsset,
  parsePathsList, recordRelocation, relocationManifest, relocationRecordsDir,
  relocationRefusals, relocationShard, removeRelocated, sourceBlobs, sourceRefusals,
  uploadAndVerify,
  verifyRelocationBundle, writeRelocationBundle,
} from './evidence-store.js';
import {
  PUBLICATION_PROBLEM, candidateContentProblems, stagedContentIdentity,
} from './land-publication.js';
import {tryAcquireLandingLock} from './landing-lock.js';
import {boardQuestDetail, latestRecordedAt} from './board-detail.js';

const TEXT_ENCODING = 'utf8';
const LINE_SEPARATOR = '\n';
const ID_OPTION = 'id';
const ALTITUDE_BUDGET = 3;
const RECENT_ENTRIES = 3;
const LANDING_MARKER_ENV = 'LAGRANGE_SOLVER_LANDING';
const LANDING_MARKER_VALUE = '1';
const SKIP_PRECOMMIT_ENV = 'LAGRANGE_SKIP_PRECOMMIT';
const LAND_RESERVATION_PREFIX = 'land ';
const NPM = 'npm';
const INTEGRATION_METADATA_ARGUMENTS = Object.freeze(['run', '-s', 'generate:integration-metadata']);
const SOURCE_OWNER_INDEX_ROOT = 'src/INDEX.md';
const SOURCE_OWNER_INDEX_PATHSPEC = ':(glob)src/**/INDEX.md';
// The lock guards one worktree's index, hook and commit work (minutes at
// most), so it waits no longer than the hook itself may run.
const LAND_LOCK_TIMEOUT_REFUSAL =
  'land: could not acquire the landing lock in this worktree\'s git directory; ' +
  'another landing in this worktree is in progress';
const GENERATED_INVENTORY_PATHS = Object.freeze([
  'test/shards/primary-classes.json',
  'test/shards/resource-classes.json',
  'test/shards/subsystem-classes.json',
  'test/shards/impact-graph-seal.json',
]);
const SPAWN_MAX_BUFFER = 64 * 1024 * 1024;
// The commit-time checks: `.githooks/pre-commit` over the staged index
// (file-size ratchets, guideline audits, lint).
const PRE_COMMIT_HOOK = '.githooks/pre-commit';
const SHELL = 'bash';
const PRE_COMMIT_TIMEOUT_MS = 10 * 60 * 1000;
const COMMIT_SUBJECT_LIMIT = 72;
const NO_VERIFY_FLAG = '--no-verify';
// The commit is the change record; the log records what happened. A change
// set is named by its size and a bounded sample, never carried whole: a
// cutover-sized attempt would otherwise write half a megabyte per entry into
// durable memory that git already holds exactly.
const CHANGE_SET_SAMPLE = 50;
const PROBLEM_SEPARATOR = '; ';
const SUMMARY_LENGTH = 160;
const SUMMARY_SEPARATOR = ' ';
const GIT_ADD = Object.freeze(['add', '--all', '--']);
const GIT_ADD_ONE = Object.freeze(['add', '--']);
const GIT_COMMIT = Object.freeze(['commit', '--quiet', '-m']);
const GIT_TREE = Object.freeze(['write-tree']);
const GIT_UNSTAGE = Object.freeze(['reset', '--quiet']);
const STAGED_PATH_DELTA = Object.freeze(['diff', '--cached', '--no-renames', '--name-only', '-z']);
const END_OPTIONS = '--';
const NUL = '\0';
const GIT_LITERAL_PATHS = '--literal-pathspecs';
const MESSAGE = Object.freeze({
  ID_REQUIRED: '--id <quest> is required',
  SOLVED_BY_LAND: 'solved is recorded by land, never by note',
  LAND_REFUSED: 'land refused:',
  PRE_COMMIT_REFUSED: 'land: the commit-time checks refused the staged tree:',
  PROBE_IMMUTABLE: 'the probe is immutable after start (supersede the quest to change it)',
  CANDIDATE_CHANGED: 'candidate digest changed during landing; renew review',
  PROBLEM_BULLET: '- ',
});

class SolveError extends Error {}

function refuse(message) {
  throw new SolveError(message);
}

function loadQuestOrRefuse(root, id) {
  if (!text(id)) refuse(MESSAGE.ID_REQUIRED);
  if (!questExists(root, id)) refuse(`no quest ${id} under ${questDir(root, id)}`);
  return readQuest(root, id);
}

function loadEpic(root, quest) {
  if (quest.class === CLASS_FIX || !quest.epic) return null;
  const epic = readEpic(root, quest.epic);
  if (!epic || !epic.front) refuse(`quest ${quest.id} names epic ${quest.epic}, which has no front-matter`);
  const problems = epicProblems(epic.front);
  if (problems.length > 0) refuse(`epic ${quest.epic}: ${problems.join(PROBLEM_SEPARATOR)}`);
  return epic;
}

function openState(root, id) {
  const quest = loadQuestOrRefuse(root, id);
  const log = readLog(root, id);
  const state = questState(log);
  if (state.terminal) refuse(`quest ${id} is ${state.status}; a terminal quest takes no entries`);
  return {quest, log, state};
}

// --- start ---------------------------------------------------------------------

/**
 * Seal a quest: validate quest.json, check the epic, measure the probe and
 * refuse unless it is red, then record the seal with the seal-time value.
 * @param {string} root
 * @param {{id: string}} options
 * @return {Object}
 */
function start(root, options) {
  const quest = loadQuestOrRefuse(root, options.id);
  const problems = questProblems(quest);
  if (problems.length > 0) refuse(`quest ${quest.id}: ${problems.join(PROBLEM_SEPARATOR)}`);
  const log = readLog(root, quest.id);
  const state = questState(log);
  if (state.seal) refuse(`quest ${quest.id} is already sealed at ${state.seal.seal.sealedAt}`);
  if (state.terminal) refuse(`quest ${quest.id} is ${state.status}`);
  const epic = loadEpic(root, quest);
  if (epic && !isOpenEpic(epic)) refuse(`epic ${epic.id} is ${epic.front.status}, not open`);
  if (epic && epic.front.proof !== EPIC_PROOF.CERTIFICATION &&
    CERTIFICATION_ONLY_PROBES.includes(quest.doneWhen.probe)) {
    refuse(`probe ${quest.doneWhen.probe} is terminal evidence only under a ` +
      `certification epic; ${epic.id} is ${epic.front.proof}`);
  }
  const measured = measure(root, quest.doneWhen);
  if (!measured.measuring) {
    refuse(`quest ${quest.id} cannot start on a probe that does not measure ` +
      `(${measured.reason}); make the probe red first`);
  }
  if (measured.done) {
    refuse(`quest ${quest.id} cannot start on a green probe (metric ` +
      `${measured.metric} <= ${measured.target}); write a probe that is red now`);
  }
  const sealedAt = headSha(root);
  const sealed = {...quest, schema: QUEST_SCHEMA, sealedAt};
  writeQuest(root, sealed);
  fs.mkdirSync(evidenceDir(root, quest.id), {recursive: true});
  const entry = appendEntry(root, quest.id, {
    type: ENTRY_TYPE.FINDING,
    kind: FINDING_KIND.DECISION,
    text: `sealed at ${sealedAt}; seal-time probe ${quest.doneWhen.probe} ` +
      `metric=${measured.metric} target=${measured.target} measuring=${measured.measuring}`,
    seal: {sealedAt, statement: quest.statement, doneWhen: quest.doneWhen,
      metric: measured.metric, target: measured.target, measuring: measured.measuring,
      reason: measured.reason},
  });
  return {id: quest.id, sealedAt, probe: measured, entry};
}

// --- note ----------------------------------------------------------------------

function changeSetRecord(paths) {
  const record = {pathCount: paths.length, paths: paths.slice(0, CHANGE_SET_SAMPLE)};
  return paths.length > CHANGE_SET_SAMPLE ? {...record, truncated: true} : record;
}

function defined(fields) {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

// The fields each entry type takes from the note options.
const ENTRY_FIELDS = Object.freeze({
  [ENTRY_TYPE.FINDING]: (options) => defined({kind: options.kind, status: options.status,
    evidence: options.evidence, assignment: options.assignment}),
  [ENTRY_TYPE.ATTEMPT]: () => ({}),
  [ENTRY_TYPE.VERIFICATION]: (options) => ({verifier: options.verifier, verdict: options.verdict}),
  [ENTRY_TYPE.TERMINAL]: (options) => defined({status: options.status,
    nextOwner: options.nextOwner, supersededBy: options.supersededBy}),
});

function noteEntry(options) {
  const fields = ENTRY_FIELDS[options.type];
  return {type: options.type, text: text(options.text), ...(fields ? fields(options) : {})};
}

/**
 * Append one entry: finding (kinds), attempt, verification, or a terminal
 * entry other than solved (solved is only ever written by land).
 * @param {string} root
 * @param {Object} options
 * @return {Object}
 */
function note(root, options) {
  const {quest, state} = openState(root, options.id);
  const entry = noteEntry(options);
  const problems = entryProblems(entry);
  if (problems.length > 0) refuse(`note: ${problems.join(PROBLEM_SEPARATOR)}`);
  if (entry.type === ENTRY_TYPE.TERMINAL && entry.status === QUEST_STATUS.SOLVED) {
    refuse(MESSAGE.SOLVED_BY_LAND);
  }
  if (entry.type === ENTRY_TYPE.ATTEMPT && !state.seal) {
    refuse(`quest ${quest.id} is not sealed; run start first`);
  }
  if (entry.type === ENTRY_TYPE.ATTEMPT) {
    entry.at = headSha(root);
    Object.assign(entry, changeSetRecord(pathsOutsideQuest(root, quest.id)));
  }
  if (entry.assignment) entry.at = headSha(root);
  if (entry.type === ENTRY_TYPE.VERIFICATION) {
    const inputProblems = proofInputProblems(root, quest);
    if (entry.verdict === VERDICT.APPROVE && inputProblems.length > 0) {
      refuse(`note: ${inputProblems.join(PROBLEM_SEPARATOR)}`);
    }
    entry.at = headSha(root);
    entry.candidateDigest = computeCandidateDigest(root, quest, undefined, entry.at);
  }
  return {id: quest.id, entry: appendEntry(root, quest.id, entry)};
}

// --- probe ---------------------------------------------------------------------

function summarize(entry) {
  const head = [entry.ts, entry.type, entry.kind || entry.verdict || entry.status]
    .filter(Boolean).join(SUMMARY_SEPARATOR);
  return `${head}: ${String(entry.text || entry.summary || '').slice(0, SUMMARY_LENGTH)}`;
}

/**
 * Measure a quest's (or, with --epic, an epic's) doneWhen and show the delta
 * from the seal-time value and the last three log entries.
 * @param {string} root
 * @param {{id?: string, epic?: string}} options
 * @return {Object}
 */
function probe(root, options) {
  if (options.epic) {
    const epic = readEpic(root, options.epic);
    if (!epic || !epic.front) refuse(`no epic ${options.epic}`);
    const problems = epicProblems(epic.front);
    if (problems.length > 0) refuse(`epic ${epic.id}: ${problems.join(PROBLEM_SEPARATOR)}`);
    return {epic: epic.id, status: epic.front.status,
      probe: epic.front.doneWhen ? measure(root, epic.front.doneWhen) : null};
  }
  const quest = loadQuestOrRefuse(root, options.id);
  const log = readLog(root, quest.id);
  const state = questState(log);
  const measured = measure(root, quest.doneWhen);
  const sealMetric = state.seal?.seal?.metric ?? null;
  return {
    id: quest.id,
    status: state.status,
    blocked: state.blocked ? {nextOwner: state.blocked.nextOwner,
      text: state.blocked.text} : null,
    probe: measured,
    sealMetric,
    delta: sealMetric === null || measured.metric === null ? null :
      measured.metric - sealMetric,
    attempts: state.attempts.length,
    attemptsSinceAltitudeCheck: state.attemptsSinceAltitudeCheck.length,
    recent: log.slice(-RECENT_ENTRIES).map(summarize),
  };
}

// --- land ----------------------------------------------------------------------

function altitudeProblems(state) {
  return state.attemptsSinceAltitudeCheck.length > ALTITUDE_BUDGET ? [
    `${state.attemptsSinceAltitudeCheck.length} attempts since the last ` +
    `altitude-check finding (budget ${ALTITUDE_BUDGET}); record one before landing`,
  ] : [];
}

function refreshIntegrationMetadata(root, env = process.env) {
  if (isFleetOnlyMode(env)) {
    try {
      refreshIntegrationMetadataOnFleet(root, env);
      return;
    } catch (error) {
      refuse(`integration metadata refresh failed: ${error.message}`);
    }
  }
  const refreshed = spawnSync(NPM, INTEGRATION_METADATA_ARGUMENTS,
    {cwd: root, encoding: TEXT_ENCODING, maxBuffer: SPAWN_MAX_BUFFER, env});
  if (refreshed.status !== 0) {
    refuse(`integration metadata refresh failed: ${refreshed.error || refreshed.stderr || refreshed.stdout}`);
  }
}

function commitSubject(quest) {
  const statement = text(quest.statement).replace(/\s+/gu, ' ');
  const limit = COMMIT_SUBJECT_LIMIT - quest.id.length - 2;
  return `${quest.id}: ${statement.length > limit ?
    `${statement.slice(0, limit - 1)}…` : statement}`;
}

// The index IS the change set being checked and committed: a checker that
// reads the repository through `git ls-files` (test taxonomy liveness, the
// classification shards) must see the post-landing tree, not the pre-landing
// one. Only the `prepared` log entry is staged after the checks: restaging
// reviewed files then would replace the tree that was actually checked.
function stageLanding(root, quest, paths) {
  const scopeProblems = packageScopeProblems(quest, readLog(root, quest.id), changedPaths(root));
  if (scopeProblems.length > 0) refuse(`${MESSAGE.LAND_REFUSED} ${scopeProblems.join(PROBLEM_SEPARATOR)}`);
  git(root, [GIT_LITERAL_PATHS, ...GIT_ADD,
    ...stageablePaths(root, paths), questDir(root, quest.id)]);
  stageGeneratedArtifacts(root);
}

// The refresh's outputs are not in the quest's recorded paths: they are
// written after the change set is measured, so they are staged by name.
function stageGeneratedArtifacts(root) {
  for (const generated of GENERATED_INVENTORY_PATHS) {
    if (fs.existsSync(path.join(root, generated))) git(root, [...GIT_ADD_ONE, generated]);
  }
  if (fs.existsSync(path.join(root, SOURCE_OWNER_INDEX_ROOT))) {
    git(root, [...GIT_ADD, SOURCE_OWNER_INDEX_PATHSPEC]);
  }
}

// Restore only paths staged for this candidate, including newly generated
// files. A refused attempt must preserve the index the operator brought in.
function unstageLanding(root, quest, paths, before) {
  const generated = git(root, [...STAGED_PATH_DELTA, before, END_OPTIONS,
    ...GENERATED_INVENTORY_PATHS, SOURCE_OWNER_INDEX_PATHSPEC]).split(NUL).filter(Boolean);
  git(root, [GIT_LITERAL_PATHS, ...GIT_UNSTAGE, before, END_OPTIONS,
    ...paths, questDir(root, quest.id), ...generated]);
}

function usesStagedPreCommitOwner(root) {
  return fs.existsSync(path.join(root, PRE_COMMIT_HOOK));
}
function preLandingStaticProblems(root, paths) {
  return usesStagedPreCommitOwner(root) ? [] : staticQualityProblems(root, paths);
}
function runStagedPreCommitCheck(root, baseEnv = process.env) {
  if (!usesStagedPreCommitOwner(root)) return false;
  const hookProblem = preCommitProblem(root, baseEnv);
  if (hookProblem) {
    refuse(hookProblem);
  }
  return true;
}

// Acquire exclusive controller admission and check thermal headroom, then
// refresh generated inventories, verify the canonical import graph, stage
// the change set, and run the staged commit-time checks. A refused check gives
// the index back and always releases the exclusive controller lease.
function stageCandidate(root, quest, paths, candidate, options = {}) {
  const shouldRefresh = requiresInventoryRefresh(paths);
  recheckLandingCandidate(root, quest.id, candidate);
  const env = options.env ?? process.env;
  const stderrLog = (line) => process.stderr.write(`${line}${LINE_SEPARATOR}`);
  const lease = acquireExclusiveControllerLease({
    kind: CONTROLLER_RESERVATION_KIND.LANDING,
    purpose: `${LAND_RESERVATION_PREFIX}${quest.id}`,
    env,
    log: stderrLog,
    ...(options.reservationOptions ?? {}),
  });
  if (lease.outcome === CONTROLLER_RESERVATION_OUTCOME.REFUSED) {
    refuse(`${MESSAGE.LAND_REFUSED} ${formatReservationOutcome(lease)}`);
  }
  try {
    const fleetOnly = isFleetOnlyMode(env);
    const thermal = fleetOnly ? {outcome: HEADROOM.OK} : waitForThermalHeadroom({
      env,
      log: stderrLog,
      ...(options.thermalOptions ?? {}),
    });
    if (thermal.outcome === HEADROOM.EXHAUSTED) {
      refuse(`${MESSAGE.LAND_REFUSED} ${formatThermalOutcome(thermal)}`);
    }
    const childEnv = {...env, ...lease.env};
    const before = git(root, GIT_TREE).trim();
    try {
      stageLanding(root, quest, paths);
      if (shouldRefresh) {
        refreshIntegrationMetadata(root, childEnv);
        const graphProblem = canonicalImportGraphProblem(
          root, undefined, undefined, (gateOptions) => waitForLoadHeadroomSync({
            ...gateOptions,
            env: childEnv,
          }), childEnv);
        if (graphProblem) refuse(graphProblem);
        recheckLandingCandidate(root, quest.id, candidate, true);
      }
      const hookRan = runStagedPreCommitCheck(root, childEnv);
      const current = recheckLandingCandidate(root, quest.id, candidate, true);
      return {hookRan, quest: current.quest, before};
    } catch (error) {
      unstageLanding(root, quest, paths, before);
      throw error;
    }
  } finally {
    lease.release();
  }
}

// Staged pre-commit hook with landing marker; strips LAGRANGE_SKIP_PRECOMMIT.
function preCommitProblem(root, baseEnv = process.env) {
  const hook = path.join(root, PRE_COMMIT_HOOK);
  if (!fs.existsSync(hook)) return null;
  const env = {...baseEnv, [LANDING_MARKER_ENV]: LANDING_MARKER_VALUE};
  delete env[SKIP_PRECOMMIT_ENV];
  const result = spawnSync(SHELL, [hook], {cwd: root, encoding: TEXT_ENCODING,
    maxBuffer: SPAWN_MAX_BUFFER, timeout: PRE_COMMIT_TIMEOUT_MS, env});
  if (result.status === 0) return null;
  return `${MESSAGE.PRE_COMMIT_REFUSED}${LINE_SEPARATOR}` +
    `${result.stdout || ''}${result.stderr || ''}`;
}

function acquireLandingLock(root, options = {}) {
  const lock = tryAcquireLandingLock(root,
    {...options, lockTimeoutMs: options.lockTimeoutMs ?? PRE_COMMIT_TIMEOUT_MS});
  return lock ?? refuse(LAND_LOCK_TIMEOUT_REFUSAL);
}

// `checks` runs after the log is staged and answers whether the staged hook
// ran on the tree being committed (then the commit does not run it again).
function commitLanding(root, quest, checks) {
  const env = {...process.env, [LANDING_MARKER_ENV]: LANDING_MARKER_VALUE};
  git(root, [GIT_LITERAL_PATHS, ...GIT_ADD_ONE, logFile(root, quest.id)]);
  const hookRan = checks();
  const message = [commitSubject(quest), '', `Quest: ${quest.id}`,
    quest.epic ? `Epic: ${quest.epic}` : null, `Sealed-At: ${quest.sealedAt}`]
    .filter((line) => line !== null).join(LINE_SEPARATOR);
  const args = [...GIT_COMMIT, message];
  if (hookRan) args.push(NO_VERIFY_FLAG);
  git(root, args, {env});
  return headSha(root);
}

function landingState(root, id) {
  const current = openState(root, id);
  const {quest, state} = current;
  if (!state.seal) refuse(`quest ${quest.id} is not sealed; run start first`);
  if (state.status === QUEST_STATUS.BLOCKED) {
    refuse(`quest ${quest.id} is blocked (next owner ${state.blocked.nextOwner}): ` +
      `${state.blocked.text}; record the attempt or typed finding that clears it`);
  }
  if (JSON.stringify(quest.doneWhen) !== JSON.stringify(state.seal.seal.doneWhen)) {
    refuse(`quest ${quest.id}: doneWhen differs from the sealed probe; ${MESSAGE.PROBE_IMMUTABLE}`);
  }
  const problems = proofInputProblems(root, quest);
  if (problems.length > 0) refuse(`${MESSAGE.LAND_REFUSED} ${problems.join(PROBLEM_SEPARATOR)}`);
  return current;
}

function recheckLandingCandidate(root, id, expected, checkIndex = false, expectedTree) {
  const logProblems = landingLogProblems(root, id, expected.log);
  if (logProblems.length > 0) refuse(`${MESSAGE.LAND_REFUSED} ${logProblems.join(PROBLEM_SEPARATOR)}`);
  const current = landingState(root, id);
  const {quest, state, log} = current;
  const allChanged = changedPaths(root);
  const paths = pathsOutsideQuest(root, id, allChanged);
  const digest = computeCandidateDigest(root, quest, allChanged);
  const problems = [
    ...packageScopeProblems(quest, log, allChanged),
    ...epicScopeProblems(quest, loadEpic(root, quest), paths),
    ...verificationProblems(state, candidateReviewPaths(root, quest, paths, allChanged), digest),
    ...altitudeProblems(state),
    ...(checkIndex ? stagedCandidateProblems(root, id, expectedTree) : []),
  ];
  if (digest !== expected.digest) problems.push(MESSAGE.CANDIDATE_CHANGED);
  if (problems.length > 0) refuse(`${MESSAGE.LAND_REFUSED} ${problems.join(PROBLEM_SEPARATOR)}`);
  return current;
}

function notGreenProblem(measured) {
  return `doneWhen is not green: metric ${measured.metric} target ` +
    `${measured.target} (${measured.reason})`;
}

// An untyped finding, so it never clears a hold. The record cannot hold its
// own commit's sha; it names the base it was prepared on, the reviewed digest
// and the identity of the committed content, by which closure finds the commit.
function appendPrepared(root, quest, state, candidate) {
  const {measured, digest, paths} = candidate;
  return appendEntry(root, quest.id, {
    type: ENTRY_TYPE.FINDING,
    text: `prepared: probe ${quest.doneWhen.probe} metric=${measured.metric} ` +
      `target=${measured.target}; ${paths.length} paths; awaiting the publication gate`,
    prepared: {parent: headSha(root), contentDigest: digest,
      contentIdentity: stagedContentIdentity(root, quest.id),
      reviewedBy: state.lastVerification?.verifier ?? null, probe: measured,
      ...changeSetRecord(paths)},
  });
}

// One landing's index, hook and commit work holds the lock; the hold time is
// returned so a long hold is measured, not guessed.
function withLandingLock(root, options, work) {
  const landingLock = acquireLandingLock(root, options);
  const acquiredAt = Date.now();
  try {
    return {...work(), lockHeldMs: Date.now() - acquiredAt};
  } finally {
    landingLock.release();
  }
}

// Commit with the log entry just appended; a refused commit takes the entry
// back out so the quest keeps its state and land can be retried.
function commitEntry(root, quest, checks, {logBefore, undo, remains}) {
  try {
    return commitLanding(root, quest, checks);
  } catch (error) {
    fs.writeFileSync(logFile(root, quest.id), logBefore);
    undo();
    return refuse(`land: the commit was refused, the quest stays ${remains}: ${error.message}`);
  }
}

function prepareCandidate(root, landing, options) {
  const {quest, state, log} = landing;
  const initialLog = landingLogSnapshot(root, quest.id);
  if (initialLog.problem) refuse(`${MESSAGE.LAND_REFUSED} ${initialLog.problem}`);
  const epic = loadEpic(root, quest);
  const measured = measure(root, quest.doneWhen);
  const problems = [];
  if (!measured.done) problems.push(notGreenProblem(measured));
  const allChanged = changedPaths(root);
  const paths = pathsOutsideQuest(root, quest.id, allChanged);
  const digest = computeCandidateDigest(root, quest, allChanged);
  problems.push(...packageScopeProblems(quest, log, allChanged));
  problems.push(...verificationProblems(
    state, candidateReviewPaths(root, quest, paths, allChanged), digest));
  problems.push(...altitudeProblems(state));
  problems.push(...epicScopeProblems(quest, epic, paths));
  problems.push(...coupledPairProblems(root, paths));
  problems.push(...preLandingStaticProblems(root, paths));
  problems.push(...candidateContentProblems(root, quest, log, paths, allChanged));
  if (problems.length > 0) {
    refuse(`${MESSAGE.LAND_REFUSED}${LINE_SEPARATOR}${MESSAGE.PROBLEM_BULLET}` +
      problems.join(`${LINE_SEPARATOR}${MESSAGE.PROBLEM_BULLET}`));
  }
  return withLandingLock(root, options, () => {
    const staged = stageCandidate(root, quest, paths, {digest, log: initialLog}, options);
    const logBefore = fs.readFileSync(logFile(root, quest.id));
    const prepared = appendPrepared(root, quest, state, {measured, digest, paths});
    const commit = commitEntry(root, staged.quest, () => staged.hookRan,
      {logBefore, remains: QUEST_STATUS.OPEN,
        undo: () => unstageLanding(root, quest, paths, staged.before)});
    return {id: quest.id, phase: QUEST_STATUS.PREPARED, commit, paths, probe: measured, prepared};
  });
}

/**
 * Land: on an open quest, every guard, the staged commit-time checks and the
 * commit, recorded `prepared`; on a prepared quest, a refusal: closure is not
 * activated. Never executes a test and never pushes.
 * @param {string} root
 * @param {{id: string}} options
 * @return {Object}
 */
function land(root, options) {
  const landing = landingState(root, options.id);
  if (landing.state.status === QUEST_STATUS.PREPARED) {
    refuse(`${MESSAGE.LAND_REFUSED} ${PUBLICATION_PROBLEM.NOT_ACTIVATED}`);
  }
  return prepareCandidate(root, landing, options);
}

// --- evidence add ----------------------------------------------------------------

/**
 * Remove one published evidence asset the operator authorized removing. The
 * quest record is not touched: a deletion undoes an upload that should not have
 * happened, and inventing a log entry for it would be recording work.
 * @param {string} root
 * @param {{asset: string, authorizedAsset: ?string, run?: Function}} options
 * @return {{asset: string}}
 */
function evidenceDelete(root, options) {
  return deleteSharedEvidenceAsset({asset: options.asset,
    authorizedAsset: options.authorizedAsset, run: options.run});
}

function evidenceAdd(root, options) {
  const {quest} = openState(root, options.id);
  const file = path.resolve(root, options.file);
  if (!fs.existsSync(file)) refuse(`no file ${options.file}`);
  const uploaded = uploadAndVerify({file, questId: quest.id,
    replace: options.replace === true, run: options.run,
    tmpdir: options.tmpdir, root});
  const entry = appendEntry(root, quest.id, {
    type: ENTRY_TYPE.FINDING,
    kind: FINDING_KIND.EVIDENCE,
    text: text(options.text) || `evidence ${uploaded.asset} uploaded and verified`,
    evidence: `${EVIDENCE_REF_PREFIX}${uploaded.sha256}`,
    asset: uploaded.asset,
    url: uploaded.url,
    bytes: uploaded.bytes,
  });
  return {id: quest.id, uploaded, entry};
}

// --- evidence relocate -----------------------------------------------------------

const RELOCATE_MESSAGE = Object.freeze({
  PATHS_FILE_REQUIRED: 'evidence relocate: --paths-file <list> is required',
  SOURCE_COMMIT_REQUIRED: 'evidence relocate: --source-commit <sha> is required',
  EMPTY: 'evidence relocate: the paths file names no path',
  REFUSED: 'evidence relocate: refusing',
  UNVERIFIED: 'evidence relocate: the re-downloaded bundle did not verify; ' +
    'nothing was removed and no inventory entry was written:',
});
const RELOCATE_SCRATCH_PREFIX = 'solve-relocate-';
const RELOCATE_REFUSAL_SAMPLE = 20;
const LABEL_SUFFIX = '-evidence';
const ISO_DATE_LENGTH = 10;
const COMMIT_SUFFIX = '^{commit}';

function requiredArtifactSet(root) {
  return new Set(listQuestIds(root).flatMap((id) =>
    requiredProofArtifacts(readQuest(root, id).doneWhen)));
}

function refuseListed(refusals) {
  if (refusals.length === 0) return;
  const sample = refusals.slice(0, RELOCATE_REFUSAL_SAMPLE)
    .map((entry) => `${MESSAGE.PROBLEM_BULLET}${entry.path}: ${entry.reason}`);
  refuse([`${RELOCATE_MESSAGE.REFUSED} ${refusals.length} path(s):`, ...sample]
    .join(LINE_SEPARATOR));
}

function relocationInputs(root, options) {
  if (!text(options.pathsFile)) refuse(RELOCATE_MESSAGE.PATHS_FILE_REQUIRED);
  if (!text(options.sourceCommit)) refuse(RELOCATE_MESSAGE.SOURCE_COMMIT_REQUIRED);
  const sourceCommit = git(root, ['rev-parse', '--verify',
    `${options.sourceCommit}${COMMIT_SUFFIX}`]).trim();
  const paths = parsePathsList(fs.readFileSync(path.resolve(root, options.pathsFile),
    TEXT_ENCODING));
  if (paths.length === 0) refuse(RELOCATE_MESSAGE.EMPTY);
  return {sourceCommit, paths};
}

// Everything decided before anything leaves the machine: the upload quest
// and the record quest are open, every path is relocatable, every path is a
// blob at the source commit whose bytes the working tree still holds.
function relocationPlan(root, options) {
  const {quest} = openState(root, options.id);
  const recordTo = text(options.recordTo) || quest.id;
  openState(root, recordTo);
  const {sourceCommit, paths} = relocationInputs(root, options);
  refuseListed(relocationRefusals(paths, requiredArtifactSet(root)));
  const blobs = sourceBlobs(root, sourceCommit, paths);
  refuseListed(sourceRefusals(root, paths, blobs));
  const manifest = relocationManifest({paths, sourceCommit, blobs,
    adds: addingCommits(root, sourceCommit, paths)});
  const basename = bundleBasename({label: text(options.label) ||
    `${quest.id}${LABEL_SUFFIX}`, sourceCommit,
  date: options.date || new Date().toISOString().slice(0, ISO_DATE_LENGTH)});
  const bytes = manifest.files.reduce((total, entry) => total + entry.bytes, 0);
  const records = path.relative(root, relocationRecordsDir(root, recordTo));
  return {id: quest.id, recordTo, sourceCommit, blobs, manifest, basename,
    summary: {id: quest.id, recordTo, records, sourceCommit, bundle: basename,
      files: manifest.files.length, bytes}};
}

function bundleVerified(verification, uploaded) {
  return verification.downloadedSha256 === uploaded.sha256 &&
    verification.extracted && verification.manifestMatches &&
    verification.unexpectedMembers.length === 0 && verification.mismatches.length === 0;
}

function uploadRelocation(root, plan, options, scratch) {
  const bundle = writeRelocationBundle({root, manifest: plan.manifest, scratch,
    basename: plan.basename});
  return evidenceAdd(root, {id: plan.id, file: bundle, run: options.run,
    tmpdir: options.tmpdir,
    text: `relocated ${plan.summary.files} files (${plan.summary.bytes} B) at ` +
      `${plan.sourceCommit} into ${plan.basename}; inventory and verification ` +
      `under ${plan.summary.records}`});
}

/**
 * Relocate committed bulk evidence to the store: bundle with a manifest,
 * upload through `evidence add`, re-download and verify every member against
 * the manifest and the source-commit blob, record the inventory and the
 * verification in the record quest's relocation records directory (never its
 * evidence/), and only then `git rm` the paths.
 * `--dry-run` stops after the plan.
 * @param {string} root
 * @param {{id: string, pathsFile: string, sourceCommit: string,
 *   recordTo?: string, label?: string, date?: string, dryRun?: boolean,
 *   run?: Function, tmpdir?: string}} options
 * @return {Object}
 */
function evidenceRelocate(root, options) {
  const plan = relocationPlan(root, options);
  if (options.dryRun) return {...plan.summary, dryRun: true};
  const tmpdir = options.tmpdir || os.tmpdir();
  const scratch = fs.mkdtempSync(path.join(tmpdir, RELOCATE_SCRATCH_PREFIX));
  try {
    const added = uploadRelocation(root, plan, {...options, tmpdir}, scratch);
    const verification = verifyRelocationBundle({asset: added.uploaded.asset,
      manifest: plan.manifest, blobs: plan.blobs, run: options.run, tmpdir});
    const verified = bundleVerified(verification, added.uploaded);
    const shard = relocationShard({manifest: plan.manifest, uploaded: added.uploaded});
    if (!verified) {
      refuse(`${RELOCATE_MESSAGE.UNVERIFIED} ${JSON.stringify({...verification,
        results: undefined})}`);
    }
    const recorded = recordRelocation({
      recordsRoot: relocationRecordsDir(root, plan.recordTo), shard,
      verification: {...verification, verified}, verifiedAt: new Date().toISOString()});
    const removed = removeRelocated(root, plan.manifest.files.map((entry) => entry.path));
    return {...plan.summary, uploaded: added.uploaded, entry: added.entry,
      recorded, removed};
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

// --- board ------------------------------------------------------------------------

/**
 * Open epics with their open quests (or one named quest when `options.id` is
 * provided), computed on demand; nothing is written.
 * @param {string} root
 * @param {{id?: string}} [options]
 * @return {Object}
 */
function board(root, options) {
  if (options && Object.hasOwn(options, ID_OPTION)) {
    return boardQuestDetail(root, options[ID_OPTION],
      {refuse, altitudeBudget: ALTITUDE_BUDGET});
  }
  const quests = listQuestIds(root).map((id) => {
    const quest = readQuest(root, id);
    const entries = readLog(root, id);
    const state = questState(entries);
    return {id, epic: quest.epic || null, class: quest.class || null,
      status: state.status, sealed: Boolean(state.seal),
      attempts: state.attempts.length,
      nextOwner: state.blocked?.nextOwner || null,
      lastRecordedAt: latestRecordedAt(entries)};
  });
  const openQuests = quests.filter((quest) => !TERMINAL_STATUSES.includes(quest.status));
  const epics = listEpics(root).map((epic) => ({
    id: epic.id, status: epic.front.status, proof: epic.front.proof,
    legacy: epic.front.legacy === true,
    quests: openQuests.filter((quest) => quest.epic === epic.id).map((quest) => quest.id),
  }));
  return {
    epics: epics.filter((epic) => epic.status === EPIC_STATUS.OPEN),
    quests: openQuests,
    counts: {epics: epics.length, quests: quests.length},
  };
}

export {
  ALTITUDE_BUDGET, LAND_LOCK_TIMEOUT_REFUSAL,
  NEXT_OWNER, SolveError, acquireLandingLock, board, computeCandidateDigest, evidenceAdd,
  evidenceDelete, evidenceRelocate, land, note, probe, requiresInventoryRefresh,
  stageGeneratedArtifacts, start, verificationProblems,
};
