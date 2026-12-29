// The four v2/v3 commands: start, note, probe, land (+ evidence add, board).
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
  FINDING_KIND, ID_PATTERN, NEXT_OWNER, QUEST_SCHEMA, QUEST_STATUS,
  TERMINAL_STATUSES, VERDICT, entryProblems, epicProblems, parseHoldRef,
  questProblems, text,
} from './schema.js';
import {
  appendEntry, evidenceDir, isOpenEpic, listEpics, listQuestIds, questDir,
  questExists, questState, readEpic, readLog, readQuest, writeQuest,
} from './store.js';
import {
  holdRefsMatch, isExactResolutionDuplicate, stampBlockedEntry,
} from './hold-resolution.js';
import {measure, requiredProofArtifacts} from './probes.js';
import {
  canonicalImportGraphProblem, changedPaths, coupledPairProblems,
  epicScopeProblems, git, headSha, packageScopeProblems,
  refreshIntegrationMetadataOnFleet, staticQualityProblems,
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
  PUBLICATION_PROBLEM, candidateContentProblems,
} from './land-publication.js';
import {tryAcquireLandingLock, withQuestLogLock} from './landing-lock.js';
import {
  changeSetRecord, commitPreparedCandidate, reconcileStrandedPrepared,
  stageGeneratedArtifacts, stageLanding, unstageLanding,
} from './land-recovery.js';
import {boardQuestDetail, latestRecordedAt} from './board-detail.js';
import {boardQuestResume} from './board-resume.js';
import {exportCommittedQuestHandoff} from './board-handoff.js';

const TEXT_ENCODING = 'utf8';
const LINE_SEPARATOR = '\n';
const ID_OPTION = 'id';
const BOARD_CONFLICT_REFUSAL = 'board: --resume and --handoff cannot be combined';
const BOARD_ID_REQUIRED_REFUSAL = 'board: --resume and --handoff require --id <quest>';
const ALTITUDE_BUDGET = 3;
const RECENT_ENTRIES = 3;
const LANDING_MARKER_ENV = 'LAGRANGE_SOLVER_LANDING';
const LANDING_MARKER_VALUE = '1';
const SKIP_PRECOMMIT_ENV = 'LAGRANGE_SKIP_PRECOMMIT';
const LAND_RESERVATION_PREFIX = 'land ';
const NPM = 'npm';
const INTEGRATION_METADATA_ARGUMENTS = Object.freeze(['run', '-s', 'generate:integration-metadata']);
const LAND_LOCK_TIMEOUT_REFUSAL =
  'land: could not acquire the landing lock in this worktree\'s git directory; ' +
  'another landing in this worktree is in progress';
const SPAWN_MAX_BUFFER = 64 * 1024 * 1024;
const PRE_COMMIT_HOOK = '.githooks/pre-commit';
const SHELL = 'bash';
const PRE_COMMIT_TIMEOUT_MS = 10 * 60 * 1000;
const PROBLEM_SEPARATOR = '; ';
const SUMMARY_LENGTH = 160;
const SUMMARY_SEPARATOR = ' ';
const GIT_TREE = Object.freeze(['write-tree']);
const MESSAGE = Object.freeze({
  ID_REQUIRED: '--id <quest> is required',
  SOLVED_BY_LAND: 'solved is recorded by land, never by note',
  LAND_REFUSED: 'land refused:',
  PRE_COMMIT_REFUSED: 'land: the commit-time checks refused the staged tree:',
  PROBE_IMMUTABLE: 'the probe is immutable after start (supersede the quest to change it)',
  CANDIDATE_CHANGED: 'candidate digest changed during landing; renew review',
  PROBLEM_BULLET: '- ',
  PREPARED_BENEATH_HOLD: ' (a prepared candidate remains recorded beneath this hold)',
  RESOLVE_HOLD_ARGS_HINT: '--explanation "<why>" --basis "<input-or-decision>"`',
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

function withValidatedLogLock(root, id, work) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    refuse(`invalid quest id ${JSON.stringify(id)}: must be a kebab-case slug`);
  }
  return withQuestLogLock(root, id, work, {onTimeout: refuse});
}

function loadEpic(root, quest) {
  if (quest.class === CLASS_FIX || !quest.epic) return null;
  const epic = readEpic(root, quest.epic);
  if (!epic || !epic.front) refuse(`quest ${quest.id} names epic ${quest.epic}, which has no front-matter`);
  const problems = epicProblems(epic.front);
  if (problems.length > 0) refuse(`epic ${quest.epic}: ${problems.join(PROBLEM_SEPARATOR)}`);
  return epic;
}

function assertLogCertain(id, state) {
  if (state.uncertain) {
    refuse(`quest ${id} has log integrity or record-version uncertainty: ` +
      `${state.integrityProblems.join(PROBLEM_SEPARATOR)}`);
  }
}

function openState(root, id) {
  const quest = loadQuestOrRefuse(root, id);
  const log = readLog(root, id);
  const state = questState(log, {questId: id});
  if (state.terminal) refuse(`quest ${id} is ${state.status}; a terminal quest takes no entries`);
  assertLogCertain(id, state);
  return {quest, log, state};
}

// --- start ---------------------------------------------------------------------

/**
 * Seal a quest: validate quest.json, check the epic, measure the probe and
 * refuse unless it is red, then record the seal with the seal-time value.
 * Preserves any active pre-seal hold (recordVersion 3 seal does not clear it).
 * @param {string} root
 * @param {{id: string}} options
 * @return {Object}
 */
function start(root, options) {
  const quest = loadQuestOrRefuse(root, options.id);
  const problems = questProblems(quest);
  if (problems.length > 0) refuse(`quest ${quest.id}: ${problems.join(PROBLEM_SEPARATOR)}`);
  const initialState = questState(readLog(root, quest.id), {questId: quest.id});
  if (initialState.seal) refuse(`quest ${quest.id} is already sealed at ${initialState.seal.seal.sealedAt}`);
  if (initialState.terminal) refuse(`quest ${quest.id} is ${initialState.status}`);
  assertLogCertain(quest.id, initialState);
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
  return withValidatedLogLock(root, quest.id, () => {
    const freshQuest = loadQuestOrRefuse(root, quest.id);
    const freshState = questState(readLog(root, quest.id), {questId: quest.id});
    if (freshState.seal) refuse(`quest ${quest.id} is already sealed at ${freshState.seal.seal.sealedAt}`);
    if (freshState.terminal) refuse(`quest ${quest.id} is ${freshState.status}`);
    assertLogCertain(quest.id, freshState);
    const sealedAt = headSha(root);
    const sealed = {...freshQuest, schema: QUEST_SCHEMA, sealedAt};
    writeQuest(root, sealed);
    fs.mkdirSync(evidenceDir(root, quest.id), {recursive: true});
    const entry = appendEntry(root, quest.id, {
      type: ENTRY_TYPE.FINDING,
      kind: FINDING_KIND.DECISION,
      text: `sealed at ${sealedAt}; seal-time probe ${freshQuest.doneWhen.probe} ` +
        `metric=${measured.metric} target=${measured.target} measuring=${measured.measuring}`,
      seal: {sealedAt, statement: freshQuest.statement, doneWhen: freshQuest.doneWhen,
        metric: measured.metric, target: measured.target, measuring: measured.measuring,
        reason: measured.reason},
    });
    return {id: quest.id, sealedAt, probe: measured, entry};
  });
}

// --- note ----------------------------------------------------------------------

function defined(fields) {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

// The fields each entry type takes from the note options.
// `prepared` and `preparedVoided` are never copied by note.
const ENTRY_FIELDS = Object.freeze({
  [ENTRY_TYPE.FINDING]: (options) => defined({kind: options.kind, status: options.status,
    evidence: options.evidence, assignment: options.assignment,
    holdResolution: options.holdResolution}),
  [ENTRY_TYPE.ATTEMPT]: () => ({}),
  [ENTRY_TYPE.VERIFICATION]: (options) => ({verifier: options.verifier, verdict: options.verdict}),
  [ENTRY_TYPE.TERMINAL]: (options) => defined({status: options.status,
    nextOwner: options.nextOwner, supersededBy: options.supersededBy}),
});

function noteEntry(options) {
  const fields = ENTRY_FIELDS[options.type];
  return {type: options.type, text: text(options.text), ...(fields ? fields(options) : {})};
}

function appendHoldResolutionNote(root, quest, state, entry) {
  const resolution = entry.holdResolution;
  const parsed = parseHoldRef(resolution.holdRef);
  if (!parsed || parsed.questId !== quest.id) {
    refuse(`note: hold reference ${JSON.stringify(resolution.holdRef)} does not belong to quest ${quest.id}`);
  }
  if (state.status === QUEST_STATUS.BLOCKED) {
    if (!holdRefsMatch(resolution.holdRef, state.holdRef, quest.id)) {
      refuse(`note: hold reference ${resolution.holdRef} does not match active hold ` +
        `${state.holdRef} on quest ${quest.id}`);
    }
    const written = appendEntry(root, quest.id, {
      ...entry,
      holdResolution: {holdRef: resolution.holdRef, basis: text(resolution.basis)},
    });
    return {id: quest.id, resolved: true, idempotent: false, holdRef: resolution.holdRef,
      entry: written};
  }
  const existing = state.resolvedHolds.find((item) => {
    const parsedExisting = parseHoldRef(item.holdRef);
    return parsedExisting && parsedExisting.suffix === parsed.suffix;
  });
  if (existing) {
    if (isExactResolutionDuplicate(existing, entry)) {
      return {id: quest.id, resolved: true, idempotent: true, holdRef: existing.holdRef,
        entry: existing.entry};
    }
    refuse(`note: hold ${resolution.holdRef} was already resolved with a different basis or explanation`);
  }
  refuse(`note: quest ${quest.id} has no active hold matching ${resolution.holdRef}`);
}

function appendBlockedNote(root, quest, log, state, entry) {
  if (state.status === QUEST_STATUS.BLOCKED) {
    refuse(`note: quest ${quest.id} already has active hold ${state.holdRef} ` +
      `(next owner ${state.blocked.nextOwner}: ${state.blocked.text}); resolve it with ` +
      `--resolve-hold ${state.holdRef} before recording another hold`);
  }
  const stamped = stampBlockedEntry(quest.id, log, entry);
  const written = appendEntry(root, quest.id, stamped);
  return {id: quest.id, holdRef: written.holdRef, entry: written};
}

/**
 * Append one entry: finding (kinds), hold resolution, attempt, verification,
 * blocked hold, or terminal entry other than solved (solved is only ever
 * written by land).
 * @param {string} root
 * @param {Object} options
 * @return {Object}
 */
function note(root, options) {
  const initialQuest = loadQuestOrRefuse(root, options.id);
  return withValidatedLogLock(root, initialQuest.id, () => {
    const {quest, log, state} = openState(root, initialQuest.id);
    const entry = noteEntry(options);
    const problems = entryProblems(entry);
    if (problems.length > 0) refuse(`note: ${problems.join(PROBLEM_SEPARATOR)}`);
    if (entry.type === ENTRY_TYPE.TERMINAL && entry.status === QUEST_STATUS.SOLVED) {
      refuse(MESSAGE.SOLVED_BY_LAND);
    }
    if (entry.holdResolution !== undefined) {
      return appendHoldResolutionNote(root, quest, state, entry);
    }
    if (entry.type === ENTRY_TYPE.TERMINAL && entry.status === QUEST_STATUS.BLOCKED) {
      return appendBlockedNote(root, quest, log, state, entry);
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
  });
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
  const state = questState(log, {questId: quest.id});
  const measured = measure(root, quest.doneWhen);
  const sealMetric = state.seal?.seal?.metric ?? null;
  return {
    id: quest.id,
    status: state.status,
    blocked: state.blocked ? {ref: state.holdRef, nextOwner: state.blocked.nextOwner,
      text: state.blocked.text} : null,
    uncertain: state.uncertain,
    integrityProblems: state.integrityProblems,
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

function withLandingLock(root, options, work) {
  const landingLock = acquireLandingLock(root, options);
  const acquiredAt = Date.now();
  try {
    return {...work(), lockHeldMs: Date.now() - acquiredAt};
  } finally {
    landingLock.release();
  }
}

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
      stageLanding(root, quest, paths, refuse);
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

function landingState(root, id) {
  const current = openState(root, id);
  const {quest, state} = current;
  if (!state.seal) refuse(`quest ${quest.id} is not sealed; run start first`);
  if (state.status === QUEST_STATUS.BLOCKED) {
    const preparedSuffix = state.prepared ? MESSAGE.PREPARED_BENEATH_HOLD : '';
    refuse(`quest ${quest.id} is blocked on ${state.holdRef} (next owner ${state.blocked.nextOwner}): ` +
      `${state.blocked.text}${preparedSuffix}; record explicit resolution with ` +
      `\`node scripts/solve.js note --id ${quest.id} --resolve-hold ${state.holdRef} ` +
      `${MESSAGE.RESOLVE_HOLD_ARGS_HINT}`);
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
    const committed = commitPreparedCandidate(root, {
      quest,
      paths,
      candidate: {measured, digest, paths},
      staged,
      recheck: () => recheckLandingCandidate(root, quest.id, {digest, log: initialLog}, true),
      refuse,
    });
    return {
      id: quest.id,
      phase: QUEST_STATUS.PREPARED,
      commit: committed.commit,
      paths,
      probe: measured,
      prepared: committed.prepared,
    };
  });
}

/**
 * Land: reconciles any stranded uncommitted preparation first, then on an open
 * quest runs every guard, the staged commit-time checks and the commit,
 * recorded `prepared`; on a committed prepared quest, refuses (closure is not
 * activated). Never executes a test and never pushes.
 * @param {string} root
 * @param {{id: string}} options
 * @return {Object}
 */
function land(root, options) {
  const quest = loadQuestOrRefuse(root, options.id);
  reconcileStrandedPrepared(root, quest.id, {withLandingLock, refuse, options});
  const landing = landingState(root, quest.id);
  if (landing.state.status === QUEST_STATUS.PREPARED) {
    refuse(`${MESSAGE.LAND_REFUSED} ${PUBLICATION_PROBLEM.NOT_ACTIVATED}`);
  }
  return prepareCandidate(root, landing, options);
}

// --- evidence add ----------------------------------------------------------------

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
  return withValidatedLogLock(root, quest.id, () => {
    openState(root, quest.id);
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
  });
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

function board(root, options) {
  const hasId = Boolean(options && Object.hasOwn(options, ID_OPTION));
  const wantResume = options?.resume === true;
  const wantHandoff = options?.handoff === true;
  if (wantResume && wantHandoff) refuse(BOARD_CONFLICT_REFUSAL);
  if ((wantResume || wantHandoff) && !hasId) refuse(BOARD_ID_REQUIRED_REFUSAL);
  if (wantHandoff) {
    return exportCommittedQuestHandoff(root, options[ID_OPTION],
      {refuse, revision: options.revision});
  }
  if (wantResume) {
    return boardQuestResume(root, options[ID_OPTION],
      {refuse, altitudeBudget: ALTITUDE_BUDGET});
  }
  if (hasId) {
    return boardQuestDetail(root, options[ID_OPTION],
      {refuse, altitudeBudget: ALTITUDE_BUDGET});
  }
  const quests = listQuestIds(root).map((id) => {
    const quest = readQuest(root, id);
    const entries = readLog(root, id);
    const state = questState(entries, {questId: id});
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
