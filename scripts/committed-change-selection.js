/**
 * Pure committed-object change selection reader.
 *
 * Reads diffs, package/lockfile deltas, and tracked selection manifests
 * strictly from immutable Git commit objects (`baseSha` and `subjectSha`),
 * never touching the working tree or gitignored artifacts. Uses ONLY Node
 * built-ins plus zero-external repository check owners so callers work
 * identically in bare CI before `npm ci`.
 */

import {isDeepStrictEqual} from 'node:util';

import {
  appendArrayValue, copyOwnDataRecord, copyOwnStringArray,
  createOrderedStringSet, orderedStringSetAdd, orderedStringSetHas,
  orderedStringSetValues, sortStrings,
} from './checks/change-proof-string-collections.js';
import {
  isInertPath, packageChangeRequiresRelease, packageDevToolingSubsystem,
  subsystemForSourcePath,
} from './checks/change-selection.js';
import {
  CHANGE_ADDED, CHANGE_DELETED, CHANGE_MODIFIED, CHANGE_RENAMED,
  FULL_CORPUS_TRIGGER_RULES, IMPACT_CONTRACTS_PATH,
  JSON_NUMBER_DECIMAL, JSON_NUMBER_EXPONENT_LOWER, JSON_NUMBER_EXPONENT_UPPER,
  JSON_STRING_QUOTE,
  LOCKFILE_PACKAGES_FIELD, LOCKFILE_ROOT_PACKAGE_KEY,
  PACKAGE_LOCKFILE_PATH, PACKAGE_MANIFEST_PATH,
  REFUSED_UNCLASSIFIED_TEST_PROBLEM, REFUSED_UNKNOWN_OWNER_PROBLEM,
  SAFETY_SPINE_PATH, SAFETY_SPINE_TESTS_FIELD,
  SELECTION_PRECISE, SELECTION_REFUSED, SELECTION_WIDENED,
} from './checks/change-selection-constants.js';
import {semanticPaths, vanishedPaths} from './checks/changed-paths.js';
import {isTestSupportPath} from './checks/helper-import-closure.js';
import {isTestCensusPath} from './checks/test-primary-classification.js';
import {
  CONVERGENCE_PROBES_SHARD_PATH,
} from './checks/test-primary-classification-constants.js';
import {
  observersOf, testsForSubsystem,
} from './checks/test-subsystem-classification.js';
import {
  SUBSYSTEM_MANIFEST_PATH,
} from './checks/test-subsystem-classification-constants.js';

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayIsArray = Array.isArray;
const arrayJoin = Function.call.bind(Array.prototype.join);
const jsonParse = JSON.parse.bind(JSON);
const numberIsSafeInteger = Number.isSafeInteger;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectKeys = Object.keys;
const regExpTest = Function.call.bind(RegExp.prototype.test);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringMatchAll = Function.call.bind(String.prototype.matchAll);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);
const toNumber = Number;

const NUL = '\0';
const NEWLINE = '\n';
const POSIX_SLASH = '/';
const SHARD_COMMENT_PREFIX = '#';
const TEST_SUFFIX = '.test.js';
const JSON_STRING_OR_NUMBER =
  /"(?:\\.|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/gu;
const NEGATIVE_ZERO = -0;
const FIELD_VERSION = 'version';
const FIELD_CLASSES = 'classes';
const FIELD_OBSERVATIONS = 'observations';
const FIELD_CONTRACTS = 'contracts';
const FIELD_COUPLED_PAIRS = 'coupledPairs';
const STATUS_RENAMED_PREFIX = 'R';
const STATUS_DELETED_PREFIX = 'D';
const STATUS_ADDED_PREFIX = 'A';
const GIT_DIFF = 'diff';
const GIT_NAME_STATUS = '--name-status';
const GIT_NULL_TERMINATED = '-z';
const GIT_RENAME_DETECTION = '-M';
const GIT_SHOW = 'show';
const GIT_LS_TREE_ARGS = Object.freeze(['ls-tree', '-r', '--name-only']);
const [TEST_TREE_ROOT] = stringSplit(CONVERGENCE_PROBES_SHARD_PATH, POSIX_SLASH);
const AMBIGUITY_SEPARATOR = ' + ';
const RENAMED_RECORD_STRIDE = 3;
const NO_REASONS = Object.freeze([]);
const NO_FILES = Object.freeze([]);

const COMMITTED_SELECTION_PROBLEM = Object.freeze({
  DIFF_UNAVAILABLE: 'unable to diff incremental commit range',
  MALFORMED_DIFF: 'git returned an incomplete NUL-delimited change record',
  MANIFEST_UNAVAILABLE: 'committed subsystem manifest is unavailable or invalid',
  SAFETY_SPINE_UNAVAILABLE: 'committed safety spine manifest is unavailable or invalid',
  CONTRACTS_UNAVAILABLE: 'committed impact contracts manifest is unavailable or invalid',
  TEST_TREE_UNAVAILABLE: 'committed test tree or convergence probe shard is unavailable',
});

function trimmedText(value) {
  return typeof value === 'string' ? stringTrim(value) : '';
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !arrayIsArray(value);
}

function isLossyJsonNumberToken(token) {
  if (stringIncludes(token, JSON_NUMBER_DECIMAL) ||
      stringIncludes(token, JSON_NUMBER_EXPONENT_LOWER) ||
      stringIncludes(token, JSON_NUMBER_EXPONENT_UPPER)) {
    return true;
  }
  const numericValue = toNumber(token);
  return !numberIsSafeInteger(numericValue) || objectIs(numericValue, NEGATIVE_ZERO);
}

function hasLossyJsonNumber(text) {
  for (const match of stringMatchAll(text, JSON_STRING_OR_NUMBER)) {
    const token = match[0];
    if (token[0] === JSON_STRING_QUOTE) continue;
    if (isLossyJsonNumberToken(token)) return true;
  }
  return false;
}

function parseSafeJson(text, rejectLossyNumbers = false) {
  if (rejectLossyNumbers && hasLossyJsonNumber(text)) {
    return {ok: false, value: null};
  }
  try {
    return {ok: true, value: jsonParse(text)};
  } catch (error) {
    return {ok: false, value: null, detail: error.message};
  }
}

function readJsonFromRevision({
  relativePath, revision, cwd, git, rejectLossyNumbers = false,
}) {
  const shown = git([GIT_SHOW, `${revision}:${relativePath}`], {cwd});
  if (shown.status !== 0) return {ok: false, value: null};
  return parseSafeJson(String(shown.stdout), rejectLossyNumbers);
}

function diffFailure(reason) {
  return {ok: false, records: NO_FILES, reason};
}

function parseNameStatusStep(fields, index) {
  const code = fields[index];
  const firstPath = fields[index + 1];
  if (!firstPath) return {ok: false, nextIndex: index + 2};
  if (stringStartsWith(code, STATUS_RENAMED_PREFIX)) {
    const destination = fields[index + 2];
    if (!destination) return {ok: false, nextIndex: index + RENAMED_RECORD_STRIDE};
    return {
      ok: true,
      nextIndex: index + RENAMED_RECORD_STRIDE,
      record: {status: CHANGE_RENAMED, oldPath: firstPath, path: destination},
    };
  }
  if (stringStartsWith(code, STATUS_DELETED_PREFIX)) {
    return {
      ok: true,
      nextIndex: index + 2,
      record: {status: CHANGE_DELETED, oldPath: firstPath, path: null},
    };
  }
  return {
    ok: true,
    nextIndex: index + 2,
    record: {
      status: stringStartsWith(code, STATUS_ADDED_PREFIX) ? CHANGE_ADDED : CHANGE_MODIFIED,
      oldPath: null,
      path: firstPath,
    },
  };
}

function parseCommittedNameStatus(stdout) {
  const rawFields = stringSplit(String(stdout), NUL);
  const fields = [];
  for (let index = 0; index < rawFields.length; index += 1) {
    if (rawFields[index].length > 0) appendArrayValue(fields, rawFields[index]);
  }
  const records = [];
  for (let index = 0; index < fields.length;) {
    const step = parseNameStatusStep(fields, index);
    if (!step.ok) return diffFailure(COMMITTED_SELECTION_PROBLEM.MALFORMED_DIFF);
    appendArrayValue(records, step.record);
    index = step.nextIndex;
  }
  return {ok: true, records};
}

function committedChangedPaths({baseSha, subjectSha, cwd, git}) {
  const diff = git([
    GIT_DIFF, GIT_NAME_STATUS, GIT_NULL_TERMINATED, GIT_RENAME_DETECTION,
    `${baseSha}..${subjectSha}`,
  ], {cwd});
  const parsed = diff.status === 0 ?
    parseCommittedNameStatus(diff.stdout) :
    diffFailure(COMMITTED_SELECTION_PROBLEM.DIFF_UNAVAILABLE);
  if (!parsed.ok) return diffFailure(parsed.reason);
  return {
    ok: true,
    changedPaths: semanticPaths(parsed.records),
    vanished: vanishedPaths(parsed.records),
  };
}

function committedPackageFields({baseSha, subjectSha, changedPaths, cwd, git}) {
  if (!arrayIncludes(changedPaths, PACKAGE_MANIFEST_PATH)) return [];
  const before = copyOwnDataRecord(readJsonFromRevision({
    relativePath: PACKAGE_MANIFEST_PATH, revision: baseSha, cwd, git, rejectLossyNumbers: true,
  }).value);
  const after = copyOwnDataRecord(readJsonFromRevision({
    relativePath: PACKAGE_MANIFEST_PATH, revision: subjectSha, cwd, git, rejectLossyNumbers: true,
  }).value);
  if (!before || !after) return null;
  const keys = createOrderedStringSet(objectKeys(before));
  const afterKeys = objectKeys(after);
  for (let index = 0; index < afterKeys.length; index += 1) {
    orderedStringSetAdd(keys, afterKeys[index]);
  }
  const changed = createOrderedStringSet();
  const allKeys = orderedStringSetValues(keys);
  for (let index = 0; index < allKeys.length; index += 1) {
    const key = allKeys[index];
    const beforeOwn = objectHasOwn(before, key);
    const afterOwn = objectHasOwn(after, key);
    if (beforeOwn !== afterOwn || (beforeOwn && !isDeepStrictEqual(before[key], after[key]))) {
      orderedStringSetAdd(changed, key);
    }
  }
  return sortStrings(orderedStringSetValues(changed));
}

function lockfileDependencyGraph(lockfile) {
  const graph = copyOwnDataRecord(lockfile);
  if (!graph || !objectHasOwn(graph, LOCKFILE_PACKAGES_FIELD)) return null;
  const packages = copyOwnDataRecord(graph[LOCKFILE_PACKAGES_FIELD]);
  if (!packages || !objectHasOwn(packages, LOCKFILE_ROOT_PACKAGE_KEY)) return null;
  const packagePaths = objectKeys(packages);
  for (let index = 0; index < packagePaths.length; index += 1) {
    const packagePath = packagePaths[index];
    const record = copyOwnDataRecord(packages[packagePath]);
    if (!record) return null;
    packages[packagePath] = record;
  }
  const rootPackage = packages[LOCKFILE_ROOT_PACKAGE_KEY];
  graph[LOCKFILE_PACKAGES_FIELD] = packages;
  delete graph[FIELD_VERSION];
  delete rootPackage[FIELD_VERSION];
  return graph;
}

function committedLockfileGraphChanged({baseSha, subjectSha, changedPaths, cwd, git}) {
  if (!arrayIncludes(changedPaths, PACKAGE_LOCKFILE_PATH)) return false;
  const before = lockfileDependencyGraph(readJsonFromRevision({
    relativePath: PACKAGE_LOCKFILE_PATH, revision: baseSha, cwd, git, rejectLossyNumbers: true,
  }).value);
  const after = lockfileDependencyGraph(readJsonFromRevision({
    relativePath: PACKAGE_LOCKFILE_PATH, revision: subjectSha, cwd, git, rejectLossyNumbers: true,
  }).value);
  if (!before || !after) return null;
  return !isDeepStrictEqual(before, after);
}

function ruleTriggersOn(rule, changedPath) {
  return regExpTest(rule.pattern, changedPath) &&
    !(rule.exempt !== undefined && objectHasOwn(rule.exempt, changedPath));
}

function rangeBlockers({changedPaths, packageFields, lockfileChanged}) {
  const blockers = [];
  for (let ruleIndex = 0; ruleIndex < FULL_CORPUS_TRIGGER_RULES.length; ruleIndex += 1) {
    const rule = FULL_CORPUS_TRIGGER_RULES[ruleIndex];
    for (let pathIndex = 0; pathIndex < changedPaths.length; pathIndex += 1) {
      if (ruleTriggersOn(rule, changedPaths[pathIndex])) {
        appendArrayValue(blockers, `changed ${rule.id}: ${changedPaths[pathIndex]}`);
      }
    }
  }
  for (let index = 0; index < changedPaths.length; index += 1) {
    if (isTestSupportPath(changedPaths[index])) {
      appendArrayValue(blockers,
        `changed test support code requires full-corpus: ${changedPaths[index]}`);
    }
  }
  const releaseProblem = packageChangeRequiresRelease(
    changedPaths, packageFields, lockfileChanged);
  if (releaseProblem) appendArrayValue(blockers, releaseProblem);
  return blockers;
}

function readCommittedSubsystemManifest({subjectSha, cwd, git}) {
  const manifest = copyOwnDataRecord(readJsonFromRevision({
    relativePath: SUBSYSTEM_MANIFEST_PATH, revision: subjectSha, cwd, git,
  }).value);
  const classes = copyOwnDataRecord(manifest?.[FIELD_CLASSES]);
  if (!classes || objectKeys(classes).length === 0) return {ok: false, manifest: null};
  const observations = isPlainRecord(manifest?.[FIELD_OBSERVATIONS]) ?
    manifest[FIELD_OBSERVATIONS] : {};
  return {ok: true, manifest: {classes, observations}, size: objectKeys(classes).length};
}

function readCommittedSafetySpine({subjectSha, cwd, git}) {
  const manifest = copyOwnDataRecord(readJsonFromRevision({
    relativePath: SAFETY_SPINE_PATH, revision: subjectSha, cwd, git,
  }).value);
  const tests = copyOwnStringArray(manifest?.[SAFETY_SPINE_TESTS_FIELD]);
  if (!tests || tests.length === 0) return {ok: false, tests: NO_FILES};
  const unique = createOrderedStringSet(tests);
  if (orderedStringSetValues(unique).length !== tests.length) return {ok: false, tests: NO_FILES};
  return {ok: true, tests, set: unique};
}

function readCommittedContracts({subjectSha, cwd, git}) {
  const parsed = readJsonFromRevision({
    relativePath: IMPACT_CONTRACTS_PATH, revision: subjectSha, cwd, git,
  });
  const contracts = copyOwnDataRecord(parsed.value);
  if (!parsed.ok || !contracts) return {ok: false, contracts: null};
  return {ok: true, contracts};
}

function readCommittedTestTree({subjectSha, cwd, git}) {
  const listed = git([...GIT_LS_TREE_ARGS, subjectSha, TEST_TREE_ROOT], {cwd});
  if (listed.status !== 0) return {ok: false, census: NO_FILES, probes: createOrderedStringSet()};
  const lines = stringSplit(trimmedText(listed.stdout), NEWLINE);
  const entries = [];
  const census = [];
  for (let index = 0; index < lines.length; index += 1) {
    const entry = stringTrim(lines[index]);
    if (entry.length === 0) continue;
    appendArrayValue(entries, entry);
    if (isTestCensusPath(entry)) appendArrayValue(census, entry);
  }
  const probes = createOrderedStringSet();
  if (!arrayIncludes(entries, CONVERGENCE_PROBES_SHARD_PATH)) {
    return {ok: true, census, probes};
  }
  const shard = git([GIT_SHOW, `${subjectSha}:${CONVERGENCE_PROBES_SHARD_PATH}`], {cwd});
  if (shard.status !== 0) return {ok: false, census: NO_FILES, probes};
  const shardLines = stringSplit(trimmedText(shard.stdout), NEWLINE);
  for (let index = 0; index < shardLines.length; index += 1) {
    const line = stringTrim(shardLines[index]);
    if (line.length > 0 && !stringStartsWith(line, SHARD_COMMENT_PREFIX)) {
      orderedStringSetAdd(probes, line);
    }
  }
  return {ok: true, census, probes};
}

function metadataFailure(reason) {
  return {ok: false, reason};
}

function loadCommittedSelectionMetadata({subjectSha, cwd, git}) {
  const subsystem = readCommittedSubsystemManifest({subjectSha, cwd, git});
  if (!subsystem.ok) return metadataFailure(COMMITTED_SELECTION_PROBLEM.MANIFEST_UNAVAILABLE);
  const spine = readCommittedSafetySpine({subjectSha, cwd, git});
  if (!spine.ok) return metadataFailure(COMMITTED_SELECTION_PROBLEM.SAFETY_SPINE_UNAVAILABLE);
  const contracts = readCommittedContracts({subjectSha, cwd, git});
  if (!contracts.ok) return metadataFailure(COMMITTED_SELECTION_PROBLEM.CONTRACTS_UNAVAILABLE);
  const testTree = readCommittedTestTree({subjectSha, cwd, git});
  if (!testTree.ok) return metadataFailure(COMMITTED_SELECTION_PROBLEM.TEST_TREE_UNAVAILABLE);
  return {
    ok: true,
    subsystemManifest: subsystem.manifest,
    corpusSize: subsystem.size,
    spineTests: spine.tests,
    spineSet: spine.set,
    contracts: contracts.contracts,
    census: testTree.census,
    convergenceProbes: testTree.probes,
  };
}

function hasMatchingOwnerPrefix(owners, changedPath) {
  if (!arrayIsArray(owners)) return false;
  for (let index = 0; index < owners.length; index += 1) {
    if (stringStartsWith(changedPath, owners[index])) return true;
  }
  return false;
}

function expandContractEntries(selected, entries, classes, classPaths) {
  for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
    const entry = entries[entryIndex];
    if (stringEndsWith(entry, TEST_SUFFIX)) {
      if (objectHasOwn(classes, entry)) orderedStringSetAdd(selected, entry);
      continue;
    }
    for (let pathIndex = 0; pathIndex < classPaths.length; pathIndex += 1) {
      if (stringStartsWith(classPaths[pathIndex], entry)) {
        orderedStringSetAdd(selected, classPaths[pathIndex]);
      }
    }
  }
}

function addContractWitnesses(selected, contracts, classes, changedPath) {
  const ownedContracts = isPlainRecord(contracts?.[FIELD_CONTRACTS]) ?
    contracts[FIELD_CONTRACTS] : {};
  const contractIds = objectKeys(ownedContracts);
  const classPaths = objectKeys(classes);
  for (let idIndex = 0; idIndex < contractIds.length; idIndex += 1) {
    const contract = ownedContracts[contractIds[idIndex]];
    if (!hasMatchingOwnerPrefix(contract?.owners, changedPath)) continue;
    const entries = arrayIsArray(contract?.tests) ? contract.tests : NO_FILES;
    expandContractEntries(selected, entries, classes, classPaths);
  }
}

function touchedEndpointId(endpoints, changedPath) {
  for (let index = 0; index < endpoints.length; index += 1) {
    if (hasMatchingOwnerPrefix(endpoints[index]?.owners, changedPath)) {
      return String(endpoints[index].id);
    }
  }
  return '';
}

function addEndpointOwnerSubsystems(subsystems, owners) {
  for (let index = 0; index < owners.length; index += 1) {
    const opposite = subsystemForSourcePath(owners[index]);
    if (opposite.subsystem) orderedStringSetAdd(subsystems, opposite.subsystem);
  }
}

function addCoupledSubsystems(subsystems, contracts, changedPath) {
  const pairs = isPlainRecord(contracts?.[FIELD_COUPLED_PAIRS]) ?
    contracts[FIELD_COUPLED_PAIRS] : {};
  const pairIds = objectKeys(pairs);
  for (let pairIndex = 0; pairIndex < pairIds.length; pairIndex += 1) {
    const endpoints = arrayIsArray(pairs[pairIds[pairIndex]]?.endpoints) ?
      pairs[pairIds[pairIndex]].endpoints : NO_FILES;
    const touchedId = touchedEndpointId(endpoints, changedPath);
    if (touchedId.length === 0) continue;
    for (let index = 0; index < endpoints.length; index += 1) {
      if (String(endpoints[index]?.id) === touchedId) continue;
      const owners = arrayIsArray(endpoints[index]?.owners) ? endpoints[index].owners : NO_FILES;
      addEndpointOwnerSubsystems(subsystems, owners);
    }
  }
}

function admitCommittedPath(state, changedPath, metadata, vanished, packageSubsystem) {
  const {classes, observations} = metadata.subsystemManifest;
  const observers = observersOf(observations, changedPath, classes);
  for (let index = 0; index < observers.length; index += 1) {
    orderedStringSetAdd(state.selected, observers[index].test);
  }
  if (isInertPath(changedPath)) return;
  if (isTestCensusPath(changedPath)) {
    if (orderedStringSetHas(vanished, changedPath)) return;
    if (!objectHasOwn(classes, changedPath)) {
      appendArrayValue(state.refusals, `${REFUSED_UNCLASSIFIED_TEST_PROBLEM}: ${changedPath}`);
      return;
    }
    orderedStringSetAdd(state.selected, changedPath);
    return;
  }
  if (changedPath === PACKAGE_MANIFEST_PATH && packageSubsystem) {
    state.sourceChanged = true;
    orderedStringSetAdd(state.subsystems, packageSubsystem);
    return;
  }
  const owner = subsystemForSourcePath(changedPath);
  if (!owner.subsystem) {
    const detail = owner.ambiguous ? ` [${arrayJoin(owner.ambiguous, AMBIGUITY_SEPARATOR)}]` : '';
    appendArrayValue(state.refusals, `${REFUSED_UNKNOWN_OWNER_PROBLEM} ${changedPath}${detail}`);
    return;
  }
  state.sourceChanged = true;
  orderedStringSetAdd(state.subsystems, owner.subsystem);
  addContractWitnesses(state.selected, metadata.contracts, classes, changedPath);
  addCoupledSubsystems(state.subsystems, metadata.contracts, changedPath);
}

function mergeSelectedWithSpine(selected, subsystems, metadata) {
  for (let index = 0; index < subsystems.length; index += 1) {
    const members = testsForSubsystem(metadata.subsystemManifest, subsystems[index]);
    for (let memberIndex = 0; memberIndex < members.length; memberIndex += 1) {
      orderedStringSetAdd(selected, members[memberIndex]);
    }
  }
  const merged = createOrderedStringSet(metadata.spineTests);
  const selectedPaths = orderedStringSetValues(selected);
  for (let index = 0; index < selectedPaths.length; index += 1) {
    const testPath = selectedPaths[index];
    if (orderedStringSetHas(metadata.convergenceProbes, testPath) &&
        !orderedStringSetHas(metadata.spineSet, testPath)) {
      continue;
    }
    orderedStringSetAdd(merged, testPath);
  }
  return sortStrings(orderedStringSetValues(merged));
}

function selectCommittedTests({changedPaths, vanished, packageFields, metadata}) {
  const state = {
    selected: createOrderedStringSet(),
    subsystems: createOrderedStringSet(),
    refusals: [],
    sourceChanged: false,
  };
  const {classes} = metadata.subsystemManifest;
  for (let index = 0; index < metadata.census.length; index += 1) {
    const testPath = metadata.census[index];
    if (!objectHasOwn(classes, testPath)) {
      appendArrayValue(state.refusals, `${REFUSED_UNCLASSIFIED_TEST_PROBLEM}: ${testPath}`);
    }
  }
  const packageSubsystem = packageDevToolingSubsystem(packageFields);
  for (let index = 0; index < changedPaths.length; index += 1) {
    admitCommittedPath(state, changedPaths[index], metadata, vanished, packageSubsystem);
  }
  if (state.refusals.length > 0) {
    return {kind: SELECTION_REFUSED, refusals: state.refusals, files: NO_FILES};
  }
  const files = mergeSelectedWithSpine(
    state.selected, orderedStringSetValues(state.subsystems), metadata);
  return {
    kind: state.sourceChanged ? SELECTION_WIDENED : SELECTION_PRECISE,
    refusals: NO_REASONS,
    files,
  };
}

/**
 * Evaluate the committed change selection for `baseSha..subjectSha` using
 * strictly committed Git objects.
 * @param {{baseSha: string, subjectSha: string, cwd: string, git: Function}} input
 * @return {{ok: boolean, changedPaths: string[], rangeProblems: string[],
 *   corpusSize: number, selection: {kind: string, refusals: string[], files: string[]},
 *   metadataProblem?: string}}
 */
function evaluateCommittedChangeSelection({baseSha, subjectSha, cwd, git}) {
  const diff = committedChangedPaths({baseSha, subjectSha, cwd, git});
  if (!diff.ok) {
    return {
      ok: false,
      changedPaths: NO_FILES,
      rangeProblems: [diff.reason],
      corpusSize: 0,
      selection: {kind: SELECTION_REFUSED, refusals: NO_REASONS, files: NO_FILES},
    };
  }
  const packageFields = committedPackageFields({
    baseSha, subjectSha, changedPaths: diff.changedPaths, cwd, git,
  });
  const lockfileChanged = committedLockfileGraphChanged({
    baseSha, subjectSha, changedPaths: diff.changedPaths, cwd, git,
  });
  const rangeProblems = rangeBlockers({
    changedPaths: diff.changedPaths, packageFields, lockfileChanged,
  });
  const metadata = loadCommittedSelectionMetadata({subjectSha, cwd, git});
  if (!metadata.ok) {
    return {
      ok: false,
      changedPaths: diff.changedPaths,
      rangeProblems: [metadata.reason, ...rangeProblems],
      corpusSize: 0,
      selection: {kind: SELECTION_REFUSED, refusals: NO_REASONS, files: NO_FILES},
    };
  }
  const selection = selectCommittedTests({
    changedPaths: diff.changedPaths, vanished: diff.vanished, packageFields, metadata,
  });
  return {
    ok: true,
    changedPaths: diff.changedPaths,
    rangeProblems,
    corpusSize: metadata.corpusSize,
    selection,
  };
}

export {
  evaluateCommittedChangeSelection,
};
