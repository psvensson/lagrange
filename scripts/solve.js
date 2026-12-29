#!/usr/bin/env node
// The v2/v3 Solver CLI: start, note, probe, land, evidence add, board.
//
//   node scripts/solve.js start --id <quest>
//   node scripts/solve.js note --id <quest> --finding "<text>" [--kind theory|altitude-check|decision|ruled-out|evidence] [--status active|supported|falsified|superseded] [--evidence <ref>]
//   node scripts/solve.js note --id <quest> --attempt "<what changed>"
//   node scripts/solve.js note --id <quest> --assignment "<reason>" --paths-file <list> --authority "<existing authorization reference>"
//   node scripts/solve.js note --id <quest> --verification "<summary>" --verifier subagent:<id> --verdict approve|reject
//   node scripts/solve.js note --id <quest> --blocked "<why>" --next-owner judgment|verification|authorization
//   node scripts/solve.js note --id <quest> --resolve-hold <ref> --explanation "<why>" --basis "<input-or-decision-ref>"
//   node scripts/solve.js note --id <quest> --exhausted "<why>" | --superseded "<why>" [--by <quest>]
//   node scripts/solve.js probe --id <quest> | --epic <epic>
//   node scripts/solve.js land --id <quest>   (prepares the approved candidate; closure is not
//                                              yet activated, so land on a prepared quest refuses)
//   node scripts/solve.js evidence add <file> --id <quest> [--text "<why>"] [--replace]
//   node scripts/solve.js evidence delete <asset> --authorize-asset <asset>
//   node scripts/solve.js evidence relocate --id <quest> --paths-file <list> --source-commit <sha> [--record-to <quest>] [--label <name>] [--dry-run]
//   node scripts/solve.js board [--id <quest> [--resume | --handoff --json [--revision <rev>]]]
// Every command accepts --json.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {ENTRY_TYPE, QUEST_STATUS} from './solve/schema.js';
import {
  SolveError, board, evidenceAdd, evidenceDelete, evidenceRelocate, land, note,
  probe, start,
} from './solve/commands.js';
import {
  formatRecordedDate, isQuestDetailResult, renderQuestDetail,
} from './solve/board-detail.js';
import {isQuestResumeResult, renderQuestResume} from './solve/board-resume.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JSON_FLAG = '--json';
const JSON_FLAG_NAME = 'json';
const FLAG_PREFIX = '--';
const EXIT_OK = 0;
const EXIT_REFUSED = 1;
const EXIT_USAGE = 2;
const JSON_INDENT = 2;
const LINE_SEPARATOR = '\n';
const EVIDENCE_ADD = 'add';
const EVIDENCE_DELETE = 'delete';
const EVIDENCE_RELOCATE = 'relocate';
const AUTHORIZE_ASSET_FLAG = 'authorize-asset';
const RELOCATE_FLAG = Object.freeze({PATHS_FILE: 'paths-file',
  SOURCE_COMMIT: 'source-commit', RECORD_TO: 'record-to', DRY_RUN: 'dry-run'});
const USAGE = 'usage: solve <start|note|probe|land|evidence|board> [--id <quest>] [--json]';
const NOTE_USAGE = 'note needs exactly one of --finding, --attempt, --verification, --blocked, ' +
  '--resolve-hold, --exhausted, --superseded, --assignment';
const ASSIGNMENT_USAGE = 'note --assignment "<reason>" --paths-file <list> ' +
  '--authority "<existing authorization reference>" records scope, not a grant of authority';
const RESOLVE_HOLD_USAGE = 'note --resolve-hold <ref> --explanation "<why>" ' +
  '--basis "<supplied input or superseding decision reference>" resolves only the matching active hold';
const TEXT_ENCODING = 'utf8';
const PATHS_FILE_FLAG = 'paths-file';
const RESOLVE_HOLD_FLAG = 'resolve-hold';
const ASSIGNMENT_FLAG = 'assignment';
const EXPLANATION_FLAG = 'explanation';
const BASIS_FLAG = 'basis';
const UNRECORDED_LABEL = 'unrecorded';
const EVIDENCE_USAGE = 'usage: solve evidence add <file> --id <quest> ' +
  '[--text "<why>"] [--replace] | ' +
  'solve evidence delete <asset> --authorize-asset <asset> | ' +
  'solve evidence relocate --id <quest> --paths-file <list> --source-commit <sha> ' +
  '[--record-to <quest>] [--label <name>] [--dry-run]';
const NEXT_OWNER_FLAG = 'next-owner';
const LEGACY_TAG = ', legacy';
const LIST_SEPARATOR = ', ';
const NO_QUESTS = '(no quests)';
const FIX_EPIC = '(fix)';
const UNSEALED_TAG = ' (unsealed)';
const PREPARED_BOARD_HINT = ' (publication proof or closure pending)';
const ID_FLAG = 'id';
const RESUME_FLAG = 'resume';
const HANDOFF_FLAG = 'handoff';
const REVISION_FLAG = 'revision';
const BOARD_ALLOWED_FLAGS = Object.freeze([
  ID_FLAG, JSON_FLAG_NAME, RESUME_FLAG, HANDOFF_FLAG, REVISION_FLAG,
]);
const BOARD_USAGE = 'usage: solve board [--id <quest> [--resume | --handoff --json [--revision <rev>]]] [--json]';
const BOARD_HANDOFF_JSON_REQUIRED = 'board: --handoff requires --json';
const BOARD_CONFLICT_FLAGS = 'board: --resume and --handoff cannot be combined';
const BOARD_REQUIRES_ID = 'board: --resume, --handoff and --revision require --id <quest>';
const BOARD_REVISION_REQUIRES_HANDOFF = 'board: --revision requires --handoff --json';
const COMMON_NOTE_FLAGS = Object.freeze([ID_FLAG, JSON_FLAG_NAME]);
const NOTE_ACTIONS = Object.freeze([
  {
    flag: 'finding',
    modifiers: Object.freeze(['kind', 'status', 'evidence']),
    build: (flags) => ({type: ENTRY_TYPE.FINDING, text: flags.finding,
      kind: flags.kind, status: flags.status, evidence: flags.evidence}),
  },
  {
    flag: 'attempt',
    modifiers: Object.freeze([]),
    build: (flags) => ({type: ENTRY_TYPE.ATTEMPT, text: flags.attempt}),
  },
  {
    flag: 'verification',
    modifiers: Object.freeze(['verifier', 'verdict']),
    build: (flags) => ({type: ENTRY_TYPE.VERIFICATION,
      text: flags.verification, verifier: flags.verifier, verdict: flags.verdict}),
  },
  {
    flag: 'blocked',
    modifiers: Object.freeze([NEXT_OWNER_FLAG]),
    build: (flags) => ({type: ENTRY_TYPE.TERMINAL, status: QUEST_STATUS.BLOCKED,
      text: flags.blocked, nextOwner: flags[NEXT_OWNER_FLAG]}),
  },
  {
    flag: RESOLVE_HOLD_FLAG,
    modifiers: Object.freeze([EXPLANATION_FLAG, BASIS_FLAG]),
    build: (flags) => {
      if (typeof flags[EXPLANATION_FLAG] !== 'string' || typeof flags[BASIS_FLAG] !== 'string') {
        throw new SolveError(RESOLVE_HOLD_USAGE);
      }
      return {
        type: ENTRY_TYPE.FINDING,
        text: flags[EXPLANATION_FLAG],
        holdResolution: {holdRef: flags[RESOLVE_HOLD_FLAG], basis: flags[BASIS_FLAG]},
      };
    },
  },
  {
    flag: 'exhausted',
    modifiers: Object.freeze([]),
    build: (flags) => ({type: ENTRY_TYPE.TERMINAL,
      status: QUEST_STATUS.EXHAUSTED, text: flags.exhausted}),
  },
  {
    flag: 'superseded',
    modifiers: Object.freeze(['by']),
    build: (flags) => ({type: ENTRY_TYPE.TERMINAL,
      status: QUEST_STATUS.SUPERSEDED, text: flags.superseded, supersededBy: flags.by}),
  },
  {
    flag: 'assignment',
    modifiers: Object.freeze([PATHS_FILE_FLAG, 'authority']),
    build: (flags) => {
      if (typeof flags[PATHS_FILE_FLAG] !== 'string' || typeof flags.authority !== 'string') {
        throw new SolveError(ASSIGNMENT_USAGE);
      }
      let paths;
      try {
        paths = fs.readFileSync(flags[PATHS_FILE_FLAG], TEXT_ENCODING).split(/\r?\n/u)
          .filter(Boolean);
      } catch (error) {
        throw new SolveError(`assignment paths could not be read: ${error.message}`);
      }
      return {type: ENTRY_TYPE.FINDING, text: flags.assignment,
        assignment: {paths, authority: flags.authority}};
    },
  },
]);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith(FLAG_PREFIX)) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(FLAG_PREFIX.length);
    if (!name) throw new SolveError(`invalid flag ${JSON.stringify(arg)}`);
    if (Object.hasOwn(flags, name)) {
      throw new SolveError(`duplicate flag ${FLAG_PREFIX}${name}`);
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith(FLAG_PREFIX)) {
      flags[name] = true;
    } else {
      flags[name] = next;
      index += 1;
    }
  }
  return {flags, positional};
}

function noteOptions(flags = {}, positional = []) {
  if (Array.isArray(positional) && positional.length > 0) {
    throw new SolveError(`note accepts no positional arguments: ${positional.join(LIST_SEPARATOR)}`);
  }
  if (Object.hasOwn(flags, JSON_FLAG_NAME) && flags[JSON_FLAG_NAME] !== true) {
    throw new SolveError(`${JSON_FLAG} takes no value`);
  }
  const matched = NOTE_ACTIONS.filter((candidate) => Object.hasOwn(flags, candidate.flag));
  if (matched.length === 0) throw new SolveError(NOTE_USAGE);
  if (matched.length > 1) {
    const names = matched.map((item) => `${FLAG_PREFIX}${item.flag}`).join(LIST_SEPARATOR);
    throw new SolveError(`conflicting note flags (${names}); ${NOTE_USAGE}`);
  }
  const action = matched[0];
  const allowed = new Set([...COMMON_NOTE_FLAGS, action.flag, ...action.modifiers]);
  const unexpected = Object.keys(flags).filter((key) => !allowed.has(key));
  if (unexpected.length > 0) {
    const formatted = unexpected.map((key) => `${FLAG_PREFIX}${key}`).join(LIST_SEPARATOR);
    throw new SolveError(
      `unexpected or conflicting flag(s) for ${FLAG_PREFIX}${action.flag}: ${formatted}`,
    );
  }
  if (typeof flags[action.flag] !== 'string') {
    if (action.flag === RESOLVE_HOLD_FLAG) throw new SolveError(RESOLVE_HOLD_USAGE);
    if (action.flag === ASSIGNMENT_FLAG) throw new SolveError(ASSIGNMENT_USAGE);
    throw new SolveError(`${FLAG_PREFIX}${action.flag} requires a value`);
  }
  for (const modifier of action.modifiers) {
    if (Object.hasOwn(flags, modifier) && typeof flags[modifier] !== 'string') {
      throw new SolveError(`${FLAG_PREFIX}${modifier} requires a value`);
    }
  }
  return {id: flags[ID_FLAG], ...action.build(flags)};
}

function cmdStart(root, {flags}) {
  return start(root, {id: flags[ID_FLAG]});
}

function cmdNote(root, {flags, positional}) {
  return note(root, noteOptions(flags, positional));
}

function cmdProbe(root, {flags}) {
  return probe(root, {id: flags[ID_FLAG], epic: typeof flags.epic === 'string' ? flags.epic : null});
}

function cmdLand(root, {flags}) {
  return land(root, {id: flags[ID_FLAG]});
}

function cmdEvidenceRelocate(root, flags) {
  return evidenceRelocate(root, {id: flags[ID_FLAG],
    pathsFile: flags[RELOCATE_FLAG.PATHS_FILE],
    sourceCommit: flags[RELOCATE_FLAG.SOURCE_COMMIT],
    recordTo: flags[RELOCATE_FLAG.RECORD_TO], label: flags.label,
    dryRun: flags[RELOCATE_FLAG.DRY_RUN] === true, tmpdir: os.tmpdir()});
}

function cmdEvidence(root, {flags, positional}) {
  if (positional[0] === EVIDENCE_RELOCATE) return cmdEvidenceRelocate(root, flags);
  if (!positional[1]) throw new SolveError(EVIDENCE_USAGE);
  if (positional[0] === EVIDENCE_DELETE) {
    return evidenceDelete(root, {asset: positional[1],
      authorizedAsset: flags[AUTHORIZE_ASSET_FLAG]});
  }
  if (positional[0] !== EVIDENCE_ADD) throw new SolveError(EVIDENCE_USAGE);
  return evidenceAdd(root, {id: flags[ID_FLAG], file: positional[1], text: flags.text,
    replace: flags.replace === true,
    tmpdir: os.tmpdir()});
}

function validateBoardFlags(flags, positional) {
  if (Array.isArray(positional) && positional.length > 0) {
    throw new SolveError(`board accepts no positional arguments: ${positional.join(LIST_SEPARATOR)}; ${BOARD_USAGE}`);
  }
  const unknown = Object.keys(flags).filter((key) => !BOARD_ALLOWED_FLAGS.includes(key));
  if (unknown.length > 0) {
    const formatted = unknown.map((key) => `${FLAG_PREFIX}${key}`).join(LIST_SEPARATOR);
    throw new SolveError(`board: unknown flag(s): ${formatted}; ${BOARD_USAGE}`);
  }
  for (const boolFlag of [JSON_FLAG_NAME, RESUME_FLAG, HANDOFF_FLAG]) {
    if (Object.hasOwn(flags, boolFlag) && flags[boolFlag] !== true) {
      throw new SolveError(`board: ${FLAG_PREFIX}${boolFlag} takes no value`);
    }
  }
  if (Object.hasOwn(flags, REVISION_FLAG) &&
      (typeof flags[REVISION_FLAG] !== 'string' || !flags[REVISION_FLAG].trim())) {
    throw new SolveError(`board: ${FLAG_PREFIX}${REVISION_FLAG} requires a commit revision`);
  }
}

function cmdBoard(root, {flags = {}, positional = []} = {}) {
  validateBoardFlags(flags, positional);
  const hasId = Object.hasOwn(flags, ID_FLAG);
  const wantResume = flags[RESUME_FLAG] === true;
  const wantHandoff = flags[HANDOFF_FLAG] === true;
  const hasRevision = Object.hasOwn(flags, REVISION_FLAG);
  if (wantResume && wantHandoff) throw new SolveError(BOARD_CONFLICT_FLAGS);
  if ((wantResume || wantHandoff || hasRevision) && !hasId) {
    throw new SolveError(BOARD_REQUIRES_ID);
  }
  if (hasRevision && !wantHandoff) throw new SolveError(BOARD_REVISION_REQUIRES_HANDOFF);
  if (wantHandoff && flags[JSON_FLAG_NAME] !== true) {
    throw new SolveError(BOARD_HANDOFF_JSON_REQUIRED);
  }
  if (hasId) {
    return board(root, {
      id: flags[ID_FLAG],
      resume: wantResume,
      handoff: wantHandoff,
      revision: flags[REVISION_FLAG],
    });
  }
  return board(root);
}

const COMMANDS = {
  'start': cmdStart,
  'note': cmdNote,
  'probe': cmdProbe,
  'land': cmdLand,
  'evidence': cmdEvidence,
  'board': cmdBoard,
};

function renderProbe(result) {
  const lines = [];
  if (result.epic) {
    lines.push(`epic ${result.epic}: ${result.status}`);
    if (result.probe) {
      lines.push(`  probe: metric ${result.probe.metric} target ${result.probe.target} ` +
        `done=${result.probe.done} (${result.probe.reason})`);
    }
    return lines.join(LINE_SEPARATOR);
  }
  const blockedSuffix = result.blocked ?
    ` (ref=${result.blocked.ref || UNRECORDED_LABEL}, next owner ${result.blocked.nextOwner}: ${result.blocked.text})` : '';
  lines.push(`quest ${result.id}: ${result.status}${blockedSuffix}`);
  if (result.uncertain && Array.isArray(result.integrityProblems) &&
      result.integrityProblems.length > 0) {
    lines.push(`  uncertainty: ${result.integrityProblems.join(LIST_SEPARATOR)}`);
  }
  lines.push(`  probe: metric ${result.probe.metric} target ${result.probe.target} ` +
    `done=${result.probe.done} measuring=${result.probe.measuring} (${result.probe.reason})`);
  lines.push(`  seal-time metric ${result.sealMetric}; delta ${result.delta}; attempts ` +
    `${result.attempts} (${result.attemptsSinceAltitudeCheck} since the last altitude check)`);
  for (const line of result.recent) lines.push(`  ${line}`);
  return lines.join(LINE_SEPARATOR);
}

function renderBoard(result) {
  if (isQuestResumeResult(result)) return renderQuestResume(result);
  if (isQuestDetailResult(result)) return renderQuestDetail(result);
  const lines = [`epics open: ${result.epics.length} of ${result.counts.epics}`];
  for (const epic of result.epics) {
    lines.push(`  ${epic.id} [${epic.proof}${epic.legacy ? LEGACY_TAG : ''}] ` +
      `${epic.quests.length ? epic.quests.join(LIST_SEPARATOR) : NO_QUESTS}`);
  }
  lines.push(`quests open: ${result.quests.length} of ${result.counts.quests}`);
  for (const quest of result.quests) {
    const prepared = quest.status === QUEST_STATUS.PREPARED ? PREPARED_BOARD_HINT : '';
    const next = quest.nextOwner ? ` -> ${quest.nextOwner}` : '';
    const recordedDate = formatRecordedDate(quest.lastRecordedAt);
    lines.push(`  ${quest.id} ${quest.status}${prepared}${next} ` +
      `epic=${quest.epic || FIX_EPIC} attempts=${quest.attempts}` +
      `${quest.sealed ? '' : UNSEALED_TAG} last-recorded=${recordedDate}`);
  }
  return lines.join(LINE_SEPARATOR);
}

const RENDERERS = {probe: renderProbe, board: renderBoard};

function render(command, result) {
  const renderer = RENDERERS[command];
  return renderer ? renderer(result) : JSON.stringify(result, null, JSON_INDENT);
}

function main(argv, root = REPO_ROOT) {
  const [command, ...rest] = argv;
  const handler = COMMANDS[command];
  if (!handler) {
    process.stderr.write(`${USAGE}${LINE_SEPARATOR}`);
    return EXIT_USAGE;
  }
  try {
    const parsed = parseArgs(rest);
    const result = handler(root, parsed);
    const output = parsed.flags[JSON_FLAG_NAME] === true ?
      JSON.stringify(result, null, JSON_INDENT) : render(command, result);
    process.stdout.write(`${output}${LINE_SEPARATOR}`);
    return EXIT_OK;
  } catch (error) {
    if (error instanceof SolveError) {
      process.stderr.write(`${error.message}${LINE_SEPARATOR}`);
      return EXIT_REFUSED;
    }
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}

export {COMMANDS, main, parseArgs};
