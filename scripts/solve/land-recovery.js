// Landing staging, commit, post-commit reconciliation, and safe log recovery.
// Preserves concurrent accepted log entries without erasing, reordering or
// renumbering them, reconciles uncertain commits against HEAD:log.ndjson, and
// avoids double preparation on retry.

import fs from 'node:fs';
import path from 'node:path';

import {spawnGit} from '../checks/git-invocation.js';
import {
  ENTRY_TYPE, LOG_FILE, QUESTS_DIR, QUEST_STATUS, text,
} from './schema.js';
import {
  appendEntry, logFile, parseLogText, questDir, questState, readLog,
} from './store.js';
import {preparedMatchesVoided, preparedVoidRecordOf} from './hold-resolution.js';
import {
  changedPaths, git, headSha, packageScopeProblems, stageablePaths,
} from './guards.js';
import {stagedContentIdentity} from './land-publication.js';
import {withQuestLogLock} from './landing-lock.js';

const TEXT_ENCODING = 'utf8';
const LINE_SEPARATOR = '\n';
const NUL = '\0';
const TAB = '\t';
const SPACE = ' ';
const COMMIT_SUBJECT_LIMIT = 72;
const CHANGE_SET_SAMPLE = 50;
const LANDING_MARKER_ENV = 'LAGRANGE_SOLVER_LANDING';
const LANDING_MARKER_VALUE = '1';
const NO_VERIFY_FLAG = '--no-verify';
const GIT_LITERAL_PATHS = '--literal-pathspecs';
const END_OPTIONS = '--';
const GIT_ADD = Object.freeze(['add', '--all', '--']);
const GIT_ADD_ONE = Object.freeze(['add', '--']);
const GIT_COMMIT = Object.freeze(['commit', '--quiet', '-m']);
const GIT_TREE = Object.freeze(['write-tree']);
const GIT_UNSTAGE = Object.freeze(['reset', '--quiet']);
const STAGED_PATH_DELTA = Object.freeze(['diff', '--cached', '--no-renames', '--name-only', '-z']);
const GIT_HEAD_VERIFY = Object.freeze(['rev-parse', '--verify', 'HEAD^{commit}']);
const GIT_LS_TREE = Object.freeze(['ls-tree', '-z', 'HEAD', '--']);
const GIT_CAT_BLOB = Object.freeze(['cat-file', 'blob']);
const GIT_SHOW_META = Object.freeze(['show', '-s', '--format=%T%n%P']);
const REGULAR_BLOB_MODES = Object.freeze(['100644', '100755']);
const BLOB_TYPE = 'blob';
const SOURCE_OWNER_INDEX_ROOT = 'src/INDEX.md';
const SOURCE_OWNER_INDEX_PATHSPEC = ':(glob)src/**/INDEX.md';
const GENERATED_INVENTORY_PATHS = Object.freeze([
  'test/shards/primary-classes.json',
  'test/shards/resource-classes.json',
  'test/shards/subsystem-classes.json',
  'test/shards/impact-graph-seal.json',
]);
const PROBLEM_SEPARATOR = '; ';
const COMMITTED_LOG_STATUS = Object.freeze({
  PRESENT: 'present',
  ABSENT: 'absent',
  NON_BLOB: 'non-blob',
  ERROR: 'error',
});
const RECOVERY_MODE = Object.freeze({
  TAIL_RESTORED: 'tail-restored',
  TERMINAL_PRESERVED: 'terminal-preserved',
  VOIDED_APPENDED: 'voided-appended',
  ALREADY_SUPERSEDED: 'already-superseded',
});
const RECOVERY_MESSAGE = Object.freeze({
  LS_TREE_FAILED: 'ls-tree failed',
  CAT_FILE_FAILED: 'cat-file failed',
  RECONCILED_STRANDED:
    'land: reconciled uncommitted provisional preparation before retry without erasing later log entries',
  CONCURRENT_BEFORE_STAGE_REASON:
    'land: concurrent log append observed before staging prepared entry; provisional preparation voided',
  CONCURRENT_BEFORE_STAGE_REFUSAL:
    'land: quest log changed concurrently before commit; later entries were preserved and provisional preparation was voided',
  STAGE_PREPARED_FAILED:
    'land: staging prepared entry failed; provisional preparation voided while preserving later entries',
  UNCERTAIN_COMMIT_PREFIX:
    'land: commit outcome is uncertain because HEAD could not be verified after git commit ',
  COMMIT_REFUSED_VOID:
    'land: commit refused; provisional preparation voided while preserving later log entries',
});
const LAND_REFUSED = 'land refused:';

function changeSetRecord(paths) {
  const record = {pathCount: paths.length, paths: paths.slice(0, CHANGE_SET_SAMPLE)};
  return paths.length > CHANGE_SET_SAMPLE ? {...record, truncated: true} : record;
}

function commitSubject(quest) {
  const statement = text(quest.statement).replace(/\s+/gu, SPACE);
  const limit = COMMIT_SUBJECT_LIMIT - quest.id.length - 2;
  return `${quest.id}: ${statement.length > limit ?
    `${statement.slice(0, limit - 1)}…` : statement}`;
}

function stageGeneratedArtifacts(root) {
  for (const generated of GENERATED_INVENTORY_PATHS) {
    if (fs.existsSync(path.join(root, generated))) git(root, [...GIT_ADD_ONE, generated]);
  }
  if (fs.existsSync(path.join(root, SOURCE_OWNER_INDEX_ROOT))) {
    git(root, [...GIT_ADD, SOURCE_OWNER_INDEX_PATHSPEC]);
  }
}

function stageLanding(root, quest, paths, refuse) {
  const scopeProblems = packageScopeProblems(quest, readLog(root, quest.id), changedPaths(root));
  if (scopeProblems.length > 0) refuse(`${LAND_REFUSED} ${scopeProblems.join(PROBLEM_SEPARATOR)}`);
  git(root, [GIT_LITERAL_PATHS, ...GIT_ADD,
    ...stageablePaths(root, paths), questDir(root, quest.id)]);
  stageGeneratedArtifacts(root);
}

function unstageLanding(root, quest, paths, before) {
  const generated = git(root, [...STAGED_PATH_DELTA, before, END_OPTIONS,
    ...GENERATED_INVENTORY_PATHS, SOURCE_OWNER_INDEX_PATHSPEC]).split(NUL).filter(Boolean);
  git(root, [GIT_LITERAL_PATHS, ...GIT_UNSTAGE, before, END_OPTIONS,
    ...paths, questDir(root, quest.id), ...generated]);
}

function unstageSafely(root, quest, paths, before, refuse, causeMessage) {
  try {
    unstageLanding(root, quest, paths, before);
  } catch (unstageError) {
    refuse(`${causeMessage}; additionally failed to restore index: ${unstageError.message}`);
  }
}

function tryHeadSha(root) {
  const result = spawnGit([...GIT_HEAD_VERIFY], {cwd: root, encoding: TEXT_ENCODING});
  if (result.status !== 0) return null;
  const sha = String(result.stdout || '').trim();
  return sha || null;
}

function readCommittedBlob(root, oid) {
  const cat = spawnGit([...GIT_CAT_BLOB, oid], {cwd: root});
  if (cat.status !== 0) {
    return {status: COMMITTED_LOG_STATUS.ERROR,
      reason: String(cat.stderr || RECOVERY_MESSAGE.CAT_FILE_FAILED).trim()};
  }
  return {
    status: COMMITTED_LOG_STATUS.PRESENT,
    bytes: Buffer.isBuffer(cat.stdout) ? cat.stdout : Buffer.from(cat.stdout || ''),
  };
}

function resolveTreeRecord(root, record) {
  if (!record) return {status: COMMITTED_LOG_STATUS.ABSENT, bytes: null};
  const [meta] = record.split(TAB);
  const [mode, type, oid] = meta.split(SPACE);
  return REGULAR_BLOB_MODES.includes(mode) && type === BLOB_TYPE && oid ?
    readCommittedBlob(root, oid) :
    {status: COMMITTED_LOG_STATUS.NON_BLOB, bytes: null};
}

function readCommittedLogBytes(root, questId) {
  const relative = `${QUESTS_DIR}/${questId}/${LOG_FILE}`;
  const listed = spawnGit([...GIT_LS_TREE, relative], {cwd: root, encoding: TEXT_ENCODING});
  if (listed.status !== 0) {
    return {status: COMMITTED_LOG_STATUS.ERROR,
      reason: String(listed.stderr || RECOVERY_MESSAGE.LS_TREE_FAILED).trim()};
  }
  const record = String(listed.stdout || '').split(NUL).filter(Boolean)[0];
  return resolveTreeRecord(root, record);
}

function isPreparedCommittedAtHead(root, questId, preparedEntry, refuse) {
  const head = tryHeadSha(root);
  if (!head) {
    refuse(`land: HEAD could not be read while checking committed preparation for ${questId}`);
  }
  const committed = readCommittedLogBytes(root, questId);
  if (committed.status === COMMITTED_LOG_STATUS.ERROR) {
    refuse(`land: committed log could not be read at HEAD for ${questId}: ${committed.reason}`);
  }
  if (committed.status !== COMMITTED_LOG_STATUS.PRESENT) {
    return {committed: false, head, committedBytes: null};
  }
  const voidRecord = preparedVoidRecordOf(preparedEntry);
  const entries = parseLogText(committed.bytes.toString(TEXT_ENCODING));
  const matched = entries.some((entry) => preparedMatchesVoided(entry, voidRecord));
  return {committed: matched, head, committedBytes: committed.bytes};
}

function commitMatchesExpected(root, commitSha, expectedParent, expectedTree) {
  const shown = spawnGit([...GIT_SHOW_META, commitSha], {cwd: root, encoding: TEXT_ENCODING});
  if (shown.status !== 0) return false;
  const [treeLine = '', parentsLine = ''] = String(shown.stdout || '').trimEnd().split(LINE_SEPARATOR);
  const parents = parentsLine.trim() ? parentsLine.trim().split(SPACE) : [];
  return treeLine.trim() === expectedTree &&
    parents.length === 1 && parents[0] === expectedParent;
}

function appendPrepared(root, quest, state, candidate) {
  const {measured, digest, paths} = candidate;
  return appendEntry(root, quest.id, {
    type: ENTRY_TYPE.FINDING,
    text: `prepared: probe ${quest.doneWhen.probe} metric=${measured.metric} ` +
      `target=${measured.target}; ${paths.length} paths; awaiting the publication gate`,
    prepared: {
      parent: headSha(root),
      contentDigest: digest,
      contentIdentity: stagedContentIdentity(root, quest.id),
      reviewedBy: state.lastVerification?.verifier ?? null,
      probe: measured,
      ...changeSetRecord(paths),
    },
  });
}

function appendPreparedVoided(root, questId, preparedEntry, reason) {
  return appendEntry(root, questId, {
    type: ENTRY_TYPE.FINDING,
    text: reason,
    preparedVoided: preparedVoidRecordOf(preparedEntry),
  });
}

function recoverRefusedLog(root, questId, {logBefore, preparedBytes, prepared, reason}) {
  const file = logFile(root, questId);
  const logNow = fs.readFileSync(file);
  const exactProvisional = Buffer.concat([logBefore, preparedBytes]);
  if (logNow.equals(exactProvisional)) {
    fs.writeFileSync(file, logBefore);
    return {mode: RECOVERY_MODE.TAIL_RESTORED, laterEntriesPreserved: false};
  }
  const currentState = questState(readLog(root, questId), {questId});
  if (currentState.terminal) {
    return {mode: RECOVERY_MODE.TERMINAL_PRESERVED, laterEntriesPreserved: true};
  }
  const voidRecord = preparedVoidRecordOf(prepared);
  if (currentState.prepared && preparedMatchesVoided(currentState.prepared, voidRecord)) {
    appendPreparedVoided(root, questId, prepared, reason);
    return {mode: RECOVERY_MODE.VOIDED_APPENDED, laterEntriesPreserved: true};
  }
  return {mode: RECOVERY_MODE.ALREADY_SUPERSEDED, laterEntriesPreserved: true};
}

function parseJsonObjectLine(line) {
  try {
    return JSON.parse(line);
  } catch (error) {
    return error instanceof SyntaxError ? null : null;
  }
}

function tryTruncateTrailingUncommittedPrepared(root, questId, preparedEntry, committedBytes) {
  const file = logFile(root, questId);
  const raw = fs.readFileSync(file);
  const textContent = raw.toString(TEXT_ENCODING);
  const trimmed = textContent.endsWith(LINE_SEPARATOR) ? textContent.slice(0, -1) : textContent;
  const lastNewline = trimmed.lastIndexOf(LINE_SEPARATOR);
  const lastLine = lastNewline === -1 ? trimmed : trimmed.slice(lastNewline + 1);
  const prefixText = lastNewline === -1 ? '' : `${trimmed.slice(0, lastNewline)}${LINE_SEPARATOR}`;
  const parsedLast = parseJsonObjectLine(lastLine);
  if (!parsedLast) return false;
  const voidRecord = preparedVoidRecordOf(preparedEntry);
  if (!preparedMatchesVoided(parsedLast, voidRecord)) return false;
  const prefixBytes = Buffer.from(prefixText, TEXT_ENCODING);
  if (committedBytes && (prefixBytes.length < committedBytes.length ||
      !prefixBytes.subarray(0, committedBytes.length).equals(committedBytes))) {
    return false;
  }
  fs.writeFileSync(file, prefixBytes);
  return true;
}

function reconcileStrandedPrepared(root, questId, {withLandingLock, refuse, options}) {
  const initialState = questState(readLog(root, questId), {questId});
  if (initialState.uncertain || !initialState.prepared) {
    return {reconciled: false, committedAtHead: false};
  }
  return withLandingLock(root, options, () => withQuestLogLock(root, questId, () => {
    const currentState = questState(readLog(root, questId), {questId});
    if (currentState.uncertain || !currentState.prepared) {
      return {reconciled: false, committedAtHead: false};
    }
    const check = isPreparedCommittedAtHead(root, questId, currentState.prepared, refuse);
    if (check.committed) return {reconciled: false, committedAtHead: true};
    if (currentState.terminal) return {reconciled: false, committedAtHead: false};
    const truncated = tryTruncateTrailingUncommittedPrepared(
      root, questId, currentState.prepared, check.committedBytes,
    );
    if (!truncated) {
      appendPreparedVoided(
        root,
        questId,
        currentState.prepared,
        RECOVERY_MESSAGE.RECONCILED_STRANDED,
      );
    }
    return {reconciled: true, committedAtHead: false};
  }, {onTimeout: refuse}));
}

function commitLanding(root, quest, hookRan) {
  const env = {...process.env, [LANDING_MARKER_ENV]: LANDING_MARKER_VALUE};
  const message = [commitSubject(quest), '', `Quest: ${quest.id}`,
    quest.epic ? `Epic: ${quest.epic}` : null, `Sealed-At: ${quest.sealedAt}`]
    .filter((line) => line !== null).join(LINE_SEPARATOR);
  const args = [...GIT_COMMIT, message];
  if (hookRan) args.push(NO_VERIFY_FLAG);
  git(root, args, {env});
  return headSha(root);
}

function prepareCommitUnderLogLock(root, {quest, candidate, recheck, refuse}) {
  const file = logFile(root, quest.id);
  return withQuestLogLock(root, quest.id, () => {
    const current = recheck();
    const logBefore = fs.readFileSync(file);
    const parentBefore = headSha(root);
    const prepared = appendPrepared(root, current.quest, current.state, candidate);
    const preparedBytes = Buffer.from(`${JSON.stringify(prepared)}${LINE_SEPARATOR}`, TEXT_ENCODING);
    const expectedLog = Buffer.concat([logBefore, preparedBytes]);
    const afterAppend = fs.readFileSync(file);
    if (!afterAppend.equals(expectedLog)) {
      recoverRefusedLog(root, quest.id, {
        logBefore,
        preparedBytes,
        prepared,
        reason: RECOVERY_MESSAGE.CONCURRENT_BEFORE_STAGE_REASON,
      });
      refuse(RECOVERY_MESSAGE.CONCURRENT_BEFORE_STAGE_REFUSAL);
    }
    try {
      git(root, [GIT_LITERAL_PATHS, ...GIT_ADD_ONE, file]);
      const expectedCommitTree = git(root, GIT_TREE).trim();
      return {
        currentQuest: current.quest,
        logBefore,
        parentBefore,
        prepared,
        preparedBytes,
        expectedCommitTree,
      };
    } catch (stageError) {
      recoverRefusedLog(root, quest.id, {
        logBefore,
        preparedBytes,
        prepared,
        reason: RECOVERY_MESSAGE.STAGE_PREPARED_FAILED,
      });
      refuse(`${RECOVERY_MESSAGE.STAGE_PREPARED_FAILED}: ${stageError.message}`);
    }
  }, {onTimeout: refuse});
}

function commitPreparedCandidate(root, {quest, paths, candidate, staged, recheck, refuse}) {
  let preparedContext;
  try {
    preparedContext = prepareCommitUnderLogLock(
      root, {quest, candidate, recheck, refuse},
    );
  } catch (error) {
    unstageSafely(root, quest, paths, staged.before, refuse, error.message);
    throw error;
  }
  const {
    currentQuest, logBefore, parentBefore, prepared, preparedBytes, expectedCommitTree,
  } = preparedContext;
  try {
    const commit = commitLanding(root, currentQuest, staged.hookRan);
    return {commit, prepared};
  } catch (error) {
    const currentHead = tryHeadSha(root);
    if (currentHead === null) {
      refuse(
        `${RECOVERY_MESSAGE.UNCERTAIN_COMMIT_PREFIX}` +
        `(working log and index were preserved): ${error.message}`,
      );
    }
    if (currentHead !== parentBefore) {
      if (commitMatchesExpected(root, currentHead, parentBefore, expectedCommitTree)) {
        return {commit: currentHead, prepared, reconciledAfterReadFailure: true};
      }
      refuse(
        `land: HEAD advanced unexpectedly during commit (${parentBefore} -> ${currentHead}); ` +
        `working log and index were preserved: ${error.message}`,
      );
    }
    const recovery = withQuestLogLock(root, quest.id, () => recoverRefusedLog(root, quest.id, {
      logBefore,
      preparedBytes,
      prepared,
      reason: RECOVERY_MESSAGE.COMMIT_REFUSED_VOID,
    }), {onTimeout: refuse});
    const postState = questState(readLog(root, quest.id), {questId: quest.id});
    const remains = postState.status || QUEST_STATUS.OPEN;
    const baseMessage = recovery.laterEntriesPreserved ?
      `land: the commit was refused, later log entries were preserved, and the quest stays ${remains}: ${error.message}` :
      `land: the commit was refused, the quest stays ${remains}: ${error.message}`;
    unstageSafely(root, quest, paths, staged.before, refuse, baseMessage);
    return refuse(baseMessage);
  }
}

export {
  changeSetRecord, commitPreparedCandidate,
  reconcileStrandedPrepared, stageGeneratedArtifacts, stageLanding, unstageLanding,
};
