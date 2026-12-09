// Exact corrected-candidate delta continuation evaluator.
//
// When the current candidate (toSha) differs from a retained prior candidate
// (fromSha), this owner evaluates the exact tree-to-tree delta using the
// repository's existing proof authorities (proof-machinery.js,
// daily-change-selection.js, change-selection.js, helper-import-closure.js,
// test-subsystem-classification.js) plus Git blob digests for every test file
// and its transitive import + observation closure.
//
// Fail-closed invariants:
//   - Any edit to proof machinery, continuation owners, test-infrastructure,
//     test support helpers, package/lockfile or release surface refuses delta.
//   - Any unknown owner, unclassified test, observation drift, missing/unsealed
//     import graph, or git diff/ls-tree failure refuses delta.
//   - Any prior non-test obligation failure or untyped failure refuses delta.
//   - Every affected test (direct, transitive importer, file/dir observer,
//     impact/coupled witness, unmapped-source subsystem, or changed dependency
//     blob digest) plus every previously failed/interrupted/unexecuted/new test
//     MUST execute fresh on toSha.
//   - Only unaffected passing tests whose exact dependency closure digest is
//     unchanged between their origin commit and toSha may be reused, carrying
//     their exact original commit/tree/runId/digest provenance.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {isBuiltin} from 'node:module';
import path from 'node:path';

import {orderedStringSetHas} from './checks/change-proof-string-collections.js';
import {
  CATEGORY_RELEASE_PROOF,
  REASON_CHANGED_TEST,
  REASON_COUPLED_WITNESS,
  REASON_IMPACT_WITNESS,
  REASON_OBSERVER,
  SELECTION_REFUSED,
  SUBSYSTEM_TEST_INFRASTRUCTURE,
} from './checks/change-selection-constants.js';
import {categoryForPath, isInertPath, subsystemForSourcePath} from './checks/change-selection.js';
import {
  parseNameStatusStdout, semanticPaths, vanishedPaths,
} from './checks/changed-paths.js';
import {selectDailyProofPlan} from './checks/daily-change-selection.js';
import {spawnGit} from './checks/git-invocation.js';
import {gitProcessEnvironment} from './checks/git-process-environment.js';
import {
  helperImportClosure, isTestSupportPath, loadSealedImporters,
} from './checks/helper-import-closure.js';
import {IMPORT_GRAPH_SEAL_PATH} from './checks/impact-proof-cone-constants.js';
import {proofMachineryChanges} from './checks/proof-machinery.js';
import {isTestCensusPath} from './checks/test-primary-classification.js';
import {observersOf, testsForSubsystem} from './checks/test-subsystem-classification.js';
import {
  OBSERVATION_KIND_DIRECTORY,
  OBSERVATION_KIND_FILE,
  SUBSYSTEM_MANIFEST_PATH,
} from './checks/test-subsystem-classification-constants.js';
import {
  AUTOMATIC_RERUN_MAX_FILES,
  AUTOMATIC_RERUNS_PER_FILE,
  CONTINUATION_OUTCOME,
  CONTINUATION_REFUSAL,
  DELTA_CONTINUATION_COMMAND_LABEL,
  allowedDeltaCommits,
  automaticRunIds,
  commandObligations,
  deltaAutomaticRunIds,
  isCleanPriorCheckout,
  priorAttemptCounts,
  settledResultsOf,
} from './test-execution-continuation.js';
import {describeCheckout} from './test-execution-report.js';
import {describeEnvelope, envelopeForDeltaComparison} from './test-execution-sections.js';

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const objectHasOwn = Object.hasOwn;
const stringSplit = Function.call.bind(String.prototype.split);
const stringIndexOf = Function.call.bind(String.prototype.indexOf);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);

const UTF8 = 'utf8';
const NUL = '\0';
const TAB = '\t';
const SPACE = ' ';
const POSIX_SLASH = '/';
const EXIT_SUCCESS = 0;
const DIGEST_ALGORITHM = 'sha256';
const DIGEST_ENCODING = 'hex';
const GIT_DIFF_ARGS = Object.freeze(['diff', '--name-status', '-M', '-z']);
const GIT_LS_TREE_ARGS = Object.freeze(['ls-tree', '-r', '-z']);
const LS_TREE_HEADER_PARTS = 3;
const NODE_MODULES_PREFIX = 'node_modules/';
const EXTERNAL_BUILTIN_TOKEN = 'external:builtin';
const EXTERNAL_NODE_MODULE_TOKEN = 'external:node_module';
const GRAPH_CONSUMER_MODULES = Object.freeze([
  'scripts/checks/helper-import-closure.js',
  'scripts/checks/impact-proof-cone-constants.js',
]);
const REASON_DIRECT_IMPORTER = 'direct-importer';
const AFFECTED_REASON_PREFIXES = Object.freeze([
  REASON_CHANGED_TEST,
  REASON_DIRECT_IMPORTER,
  REASON_OBSERVER,
  REASON_IMPACT_WITNESS,
  REASON_COUPLED_WITNESS,
]);

function refuseDelta(reason) {
  return {outcome: CONTINUATION_OUTCOME.REFUSED, reason};
}

function diffBetweenCommits(root, fromSha, toSha, git) {
  const diff = git([...GIT_DIFF_ARGS, fromSha, toSha], {
    cwd: root, encoding: UTF8, env: gitProcessEnvironment(),
  });
  if (diff?.status !== EXIT_SUCCESS) return {ok: false};
  const parsed = parseNameStatusStdout(diff.stdout);
  if (!parsed.ok) return {ok: false};
  return {
    ok: true,
    changedPaths: semanticPaths(parsed.records),
    vanished: vanishedPaths(parsed.records),
  };
}

/**
 * Map every tracked file path in `sha` to its `mode:type:oid` Git tree entry,
 * or null if git cannot read the commit tree.
 * @param {string} root
 * @param {string} sha
 * @param {Function} [git]
 * @return {Map<string, string>|null}
 */
export function treeBlobs(root, sha, git = spawnGit) {
  const listed = git([...GIT_LS_TREE_ARGS, sha], {
    cwd: root, encoding: UTF8, env: gitProcessEnvironment(),
  });
  if (listed?.status !== EXIT_SUCCESS) return null;
  const blobs = new Map();
  for (const entry of stringSplit(String(listed.stdout || ''), NUL)) {
    if (entry.length === 0) continue;
    const tab = entry.indexOf(TAB);
    if (tab <= 0) return null;
    const parts = stringSplit(entry.slice(0, tab), SPACE);
    if (parts.length !== LS_TREE_HEADER_PARTS) return null;
    blobs.set(entry.slice(tab + 1), `${parts[0]}:${parts[1]}:${parts[2]}`);
  }
  return blobs;
}

/**
 * Invert target -> importers into module -> direct imports.
 * @param {Object<string, string[]>} importers
 * @return {Map<string, string[]>}
 */
export function invertImporters(importers) {
  const imports = new Map();
  for (const [target, consumers] of Object.entries(importers)) {
    if (!Array.isArray(consumers)) continue;
    for (const consumer of consumers) {
      const held = imports.get(consumer) ?? [];
      held.push(target);
      imports.set(consumer, held);
    }
  }
  return imports;
}

/**
 * Index tracked blob paths by every ancestor directory prefix so directory
 * observers resolve in O(matching files) instead of scanning every blob.
 * @param {Map<string, string>|null} blobs
 * @return {Map<string, string[]>}
 */
export function indexBlobsByDirectory(blobs) {
  const index = new Map();
  if (blobs === null) return index;
  for (const tracked of blobs.keys()) {
    let slash = stringIndexOf(tracked, POSIX_SLASH);
    while (slash > 0) {
      const dir = tracked.slice(0, slash);
      const held = index.get(dir);
      if (held === undefined) index.set(dir, [tracked]);
      else held.push(tracked);
      slash = stringIndexOf(tracked, POSIX_SLASH, slash + 1);
    }
  }
  return index;
}

function addObservedDirPaths(observedDirs, blobs, dirIndex, push) {
  if (observedDirs.length === 0 || blobs === null) return;
  const resolvedIndex = dirIndex ?? indexBlobsByDirectory(blobs);
  for (const dir of observedDirs) {
    const trackedList = resolvedIndex.get(dir);
    if (!trackedList) continue;
    for (const tracked of trackedList) push(tracked);
  }
}

/**
 * Full transitive dependency closure of one test file: itself, every observed
 * file and observed-directory entry, and every module in the transitive import
 * closure of both the test and any observed JS entrypoint it spawns or reads.
 * @param {string} testPath
 * @param {Map<string, string[]>} imports
 * @param {Object} observations
 * @param {Map<string, string>|null} blobs
 * @param {Map<string, string[]>|null} [dirIndex]
 * @return {string[]}
 */
export function testClosurePaths(testPath, imports, observations, blobs, dirIndex) {
  const visited = new Set([testPath]);
  const frontier = [testPath];
  const push = (entry) => {
    if (!visited.has(entry)) {
      visited.add(entry);
      frontier.push(entry);
    }
  };
  const surfaces = observations?.[testPath] ?? {};
  for (const observedFile of surfaces[OBSERVATION_KIND_FILE] ?? []) push(observedFile);
  addObservedDirPaths(surfaces[OBSERVATION_KIND_DIRECTORY] ?? [], blobs, dirIndex, push);
  for (let cursor = 0; cursor < frontier.length; cursor += 1) {
    for (const imported of imports.get(frontier[cursor]) ?? []) push(imported);
  }
  return [...visited].sort();
}

// Node built-ins and installed node_modules targets are already pinned by
// envelope.node, envelope.lockInstalledDigest, and package/lockfile delta
// refusal; every repository path must exist in the commit tree (fail closed).
function digestEntryForPath(file, blobs) {
  const entry = blobs.get(file);
  if (entry !== undefined) return entry;
  if (isBuiltin(file)) return EXTERNAL_BUILTIN_TOKEN;
  if (stringStartsWith(file, NODE_MODULES_PREFIX)) return EXTERNAL_NODE_MODULE_TOKEN;
  return null;
}

/**
 * Cryptographic digest of a test's dependency closure in one commit tree, or
 * null if any required repository path is absent from `blobs`.
 * @param {string[]} closurePaths
 * @param {Map<string, string>|null} blobs
 * @return {string|null}
 */
export function dependencyDigest(closurePaths, blobs) {
  if (blobs === null || closurePaths.length === 0) return null;
  const hash = createHash(DIGEST_ALGORITHM);
  for (const file of closurePaths) {
    const entry = digestEntryForPath(file, blobs);
    if (entry === null) return null;
    hash.update(`${file}${NUL}${entry}${NUL}`);
  }
  return hash.digest(DIGEST_ENCODING);
}

function readSubsystemManifest(root) {
  const file = path.join(root, SUBSYSTEM_MANIFEST_PATH);
  if (!fs.existsSync(file)) return {ok: false, manifest: null};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, UTF8));
    if (!parsed || typeof parsed !== 'object' || !parsed.classes ||
        typeof parsed.classes !== 'object') {
      return {ok: false, manifest: null};
    }
    return {ok: true, manifest: {classes: parsed.classes, observations: parsed.observations ?? {}}};
  } catch {
    return {ok: false, manifest: null};
  }
}

function classifyDeltaPathRefusal(changedPath, {classes, vanished, continuationOwners}) {
  if (arrayIncludes(continuationOwners, changedPath)) {
    return CONTINUATION_REFUSAL.OWNERS_CHANGED;
  }
  if (isInertPath(changedPath) || changedPath === IMPORT_GRAPH_SEAL_PATH) return null;
  if (isTestCensusPath(changedPath)) {
    if (!orderedStringSetHas(vanished, changedPath) && !objectHasOwn(classes, changedPath)) {
      return CONTINUATION_REFUSAL.DELTA_IMPACT_UNKNOWN;
    }
    return null;
  }
  const verdict = categoryForPath(changedPath, classes);
  if (!verdict.category) return CONTINUATION_REFUSAL.DELTA_IMPACT_UNKNOWN;
  if (verdict.category === CATEGORY_RELEASE_PROOF) {
    return CONTINUATION_REFUSAL.DELTA_INFRA_CHANGED;
  }
  if (verdict.subsystem === SUBSYSTEM_TEST_INFRASTRUCTURE || isTestSupportPath(changedPath)) {
    return CONTINUATION_REFUSAL.DELTA_INFRA_CHANGED;
  }
  return null;
}

function checkDeltaPathsPolicy(changedPaths, context) {
  if (proofMachineryChanges(changedPaths).length > 0) {
    return CONTINUATION_REFUSAL.OWNERS_CHANGED;
  }
  for (const changedPath of changedPaths) {
    const refusal = classifyDeltaPathRefusal(changedPath, context);
    if (refusal !== null) return refusal;
  }
  return null;
}

function isAffectedReason(reason) {
  for (const prefix of AFFECTED_REASON_PREFIXES) {
    if (stringStartsWith(reason, prefix)) return true;
  }
  return false;
}

function upstreamModules(importers, changedPath) {
  const visited = new Set([changedPath]);
  const frontier = [changedPath];
  for (let cursor = 0; cursor < frontier.length; cursor += 1) {
    for (const consumer of importers[frontier[cursor]] ?? []) {
      if (!visited.has(consumer)) {
        visited.add(consumer);
        frontier.push(consumer);
      }
    }
  }
  return visited;
}

function addObserversForChangedPath(changedPath, {importers, observations, classes, invalidated}) {
  let count = 0;
  for (const target of upstreamModules(importers, changedPath)) {
    for (const entry of observersOf(observations, target, classes)) {
      invalidated.add(entry.test);
      count += 1;
    }
  }
  if (changedPath === IMPORT_GRAPH_SEAL_PATH) {
    for (const modulePath of GRAPH_CONSUMER_MODULES) {
      for (const testPath of helperImportClosure(importers, modulePath, classes)) {
        invalidated.add(testPath);
        count += 1;
      }
    }
  }
  return count;
}

export function collectInvalidatedTests({changedPaths, dailyPlan, importers, manifest}) {
  const {classes, observations} = manifest;
  const invalidated = new Set();
  for (const entry of dailyPlan.tests ?? []) {
    if (Array.isArray(entry?.reasons) && entry.reasons.some(isAffectedReason)) {
      invalidated.add(entry.path);
    }
  }
  for (const changedPath of changedPaths) {
    if (isTestCensusPath(changedPath)) invalidated.add(changedPath);
    const transitive = helperImportClosure(importers, changedPath, classes);
    for (const testPath of transitive) invalidated.add(testPath);
    const observedCount = addObserversForChangedPath(
      changedPath, {importers, observations, classes, invalidated});
    if (!isInertPath(changedPath) && !isTestCensusPath(changedPath) &&
        changedPath !== IMPORT_GRAPH_SEAL_PATH && transitive.length === 0 && observedCount === 0) {
      const owner = subsystemForSourcePath(changedPath);
      if (owner.subsystem) {
        for (const testPath of testsForSubsystem(manifest, owner.subsystem)) {
          invalidated.add(testPath);
        }
      }
    }
  }
  return invalidated;
}

function priorCreditedResult(result, automatic) {
  const attempts = Array.isArray(result?.attempts) ? result.attempts : [];
  const first = attempts[0];
  return automatic && attempts.length > 1 ?
    {...result, ok: first?.ok === true, assertions: Number(first?.assertions) || 0} : result;
}

// Extract the latest passing/failing state of every file from a retained prior
// report, keeping each passing file's true origin commit/tree/runId.
function extractPriorOutcomes(priorReport, priorSha, priorTree) {
  const runs = Array.isArray(priorReport.runs) ? priorReport.runs : [];
  const priorDelta = priorReport.deltaContinuation ?? null;
  const allowedCommits = priorDelta ? allowedDeltaCommits(priorDelta) : new Map();
  allowedCommits.set(priorSha, priorTree);
  const inAllowed = (run) => isCleanPriorCheckout(run, allowedCommits);
  const owed = commandObligations(priorReport, {inSubject: inAllowed});
  if (owed.untyped.length > 0) return {refusal: CONTINUATION_REFUSAL.UNTYPED_OUTCOME};
  if (owed.obligations.length > 0) return {refusal: CONTINUATION_REFUSAL.OBLIGATION_OUTSTANDING};

  const passed = new Map();
  const failed = new Set();
  const automatic = priorDelta ?
    deltaAutomaticRunIds(priorDelta.rounds ?? [], {countFirstRound: true}) :
    automaticRunIds(priorReport.continuation);
  const priorDeltaRunIds = new Set(priorDelta ?
    priorDelta.rounds.flatMap((round) => round.runs) : []);
  if (priorDelta) {
    for (const entry of priorDelta.reusedFiles ?? []) {
      passed.set(entry.file, {file: entry.file, fromSha: entry.fromSha, fromTree: entry.fromTree,
        runId: entry.runId});
    }
  }
  const activeRuns = priorDelta ?
    runs.filter((run) => priorDeltaRunIds.has(run?.runId) &&
      run?.checkout?.head === priorSha && run?.checkout?.tree === priorTree &&
      run?.checkout?.clean === true) :
    runs.filter((run) => run?.checkout?.head === priorSha &&
      run?.checkout?.tree === priorTree && run?.checkout?.clean === true);
  for (const run of activeRuns) {
    if (run.complete !== true) {
      for (const file of Array.isArray(run.planned) ? run.planned : []) {
        passed.delete(file);
        failed.add(file);
      }
    }
    for (const result of settledResultsOf(run)) {
      const credited = priorCreditedResult(result, automatic.has(run.runId));
      if (credited?.ok === true && Number(credited.assertions) > 0) {
        passed.set(result.file, {file: result.file, fromSha: priorSha, fromTree: priorTree,
          runId: run.runId});
        failed.delete(result.file);
      } else if (result?.file) {
        passed.delete(result.file);
        failed.add(result.file);
      }
    }
  }
  return {refusal: null, passed, failed, allowedCommits};
}

function priorSpentFiles(priorReport, unchangedFailed, allowedCommits) {
  if (unchangedFailed.length === 0) return [];
  const runs = Array.isArray(priorReport.runs) ? priorReport.runs : [];
  const inAllowed = (run) => isCleanPriorCheckout(run, allowedCommits);
  const {totalAttempts} = priorAttemptCounts(runs, inAllowed);
  const priorRounds = new Set([
    ...(Array.isArray(priorReport.continuation?.rounds) ?
      priorReport.continuation.rounds.flatMap((round) => round.runs) : []),
    ...(Array.isArray(priorReport.deltaContinuation?.rounds) ?
      priorReport.deltaContinuation.rounds.flatMap((round) => round.runs) : []),
  ]);
  const failedInRound = new Set(runs
    .filter((run) => priorRounds.has(run?.runId) && inAllowed(run))
    .flatMap((run) => settledResultsOf(run).map((result) => result?.file)));
  return unchangedFailed.filter((file) => failedInRound.has(file) ||
    Math.max(0, (totalAttempts.get(file) ?? 0) - 1) >= AUTOMATIC_RERUNS_PER_FILE);
}

function evaluateOriginDelta({
  root, originSha, toSha, manifest, importers, continuationOwners, git,
}) {
  const diff = diffBetweenCommits(root, originSha, toSha, git);
  if (!diff.ok) return {refusal: CONTINUATION_REFUSAL.DELTA_IMPACT_UNKNOWN};
  const policyRefusal = checkDeltaPathsPolicy(diff.changedPaths, {
    classes: manifest.classes, vanished: diff.vanished, continuationOwners,
  });
  if (policyRefusal !== null) return {refusal: policyRefusal};
  let dailyPlan;
  try {
    dailyPlan = selectDailyProofPlan({
      root, changedPaths: diff.changedPaths, vanishedPaths: diff.vanished,
    });
  } catch {
    return {refusal: CONTINUATION_REFUSAL.DELTA_IMPACT_UNKNOWN};
  }
  if (dailyPlan.kind === SELECTION_REFUSED) {
    return {refusal: CONTINUATION_REFUSAL.DELTA_IMPACT_UNKNOWN};
  }
  return {
    refusal: null,
    changedPaths: diff.changedPaths,
    invalidated: collectInvalidatedTests({
      changedPaths: diff.changedPaths, dailyPlan, importers, manifest,
    }),
  };
}

function dirIndexLookup(blobsByCommit) {
  const cache = new Map();
  return (sha) => {
    if (!cache.has(sha)) cache.set(sha, indexBlobsByDirectory(blobsByCommit.get(sha) ?? null));
    return cache.get(sha);
  };
}

function verifyCandidateReuses({
  planned, priorPassed, originResults, imports, observations, blobsByCommit, toSha,
}) {
  const reusedFiles = [];
  const digestInvalidated = new Set();
  const blobsTo = blobsByCommit.get(toSha);
  const dirIndexFor = dirIndexLookup(blobsByCommit);
  for (const file of [...planned].sort()) {
    const pass = priorPassed.get(file);
    if (!pass) continue;
    const origin = originResults.get(pass.fromSha);
    if (origin.invalidated.has(file)) continue;
    const blobsFrom = blobsByCommit.get(pass.fromSha);
    const closureFrom = testClosurePaths(
      file, imports, observations, blobsFrom, dirIndexFor(pass.fromSha));
    const closureTo = testClosurePaths(
      file, imports, observations, blobsTo, dirIndexFor(toSha));
    const digestFrom = dependencyDigest(closureFrom, blobsFrom);
    const digestTo = dependencyDigest(closureTo, blobsTo);
    if (digestFrom === null || digestTo === null || digestFrom !== digestTo) {
      digestInvalidated.add(file);
      continue;
    }
    reusedFiles.push({
      file,
      fromSha: pass.fromSha,
      fromTree: pass.fromTree,
      runId: pass.runId,
      dependencyDigest: digestTo,
    });
  }
  return {reusedFiles, digestInvalidated};
}

/**
 * Evaluate whether `toSha` can safely reuse unaffected passing test results
 * from `priorReport` (at `priorSha`) under exact impact-graph, change-selection,
 * and Git blob digest verification.
 * @param {{root: string, priorReport: Object, priorSha: string, priorTree: string,
 *   toSha: string, toTree: string, planned: string[], continuationOwners: readonly string[],
 *   git?: Function}} input
 * @return {Object}
 */
export function evaluateCandidateDelta({
  root,
  priorReport,
  priorSha,
  priorTree,
  toSha,
  planned,
  continuationOwners,
  git = spawnGit,
}) {
  const prior = extractPriorOutcomes(priorReport, priorSha, priorTree);
  if (prior.refusal !== null) return refuseDelta(prior.refusal);

  const plannedSet = new Set(planned);
  // Every prior failed file must remain accounted for in the new plan; never
  // drop a prior failure silently across commits.
  for (const failedFile of prior.failed) {
    if (!plannedSet.has(failedFile)) return refuseDelta(CONTINUATION_REFUSAL.TREE_CHANGED);
  }

  const loadedManifest = readSubsystemManifest(root);
  if (!loadedManifest.ok) return refuseDelta(CONTINUATION_REFUSAL.DELTA_IMPACT_UNKNOWN);
  const {manifest} = loadedManifest;
  const sealed = loadSealedImporters(root);
  if (!sealed.ok) return refuseDelta(CONTINUATION_REFUSAL.DELTA_IMPACT_UNKNOWN);

  const origins = new Set([priorSha]);
  for (const pass of prior.passed.values()) {
    if (plannedSet.has(pass.file)) origins.add(pass.fromSha);
  }

  const originResults = new Map();
  const allChangedPaths = new Set();
  for (const originSha of origins) {
    const evaluated = evaluateOriginDelta({
      root, originSha, toSha, manifest, importers: sealed.importers, continuationOwners, git,
    });
    if (evaluated.refusal !== null) return refuseDelta(evaluated.refusal);
    originResults.set(originSha, evaluated);
    for (const entry of evaluated.changedPaths) allChangedPaths.add(entry);
  }

  const blobsByCommit = new Map();
  for (const sha of [...origins, toSha]) {
    const blobs = treeBlobs(root, sha, git);
    if (blobs === null) return refuseDelta(CONTINUATION_REFUSAL.DELTA_IMPACT_UNKNOWN);
    blobsByCommit.set(sha, blobs);
  }

  const imports = invertImporters(sealed.importers);
  const {reusedFiles, digestInvalidated} = verifyCandidateReuses({
    planned, priorPassed: prior.passed, originResults, imports,
    observations: manifest.observations, blobsByCommit, toSha,
  });

  const reusedSet = new Set(reusedFiles.map((entry) => entry.file));
  const executedFiles = [...plannedSet].filter((file) => !reusedSet.has(file)).sort();
  if (reusedFiles.length === 0 || executedFiles.length === 0) {
    return refuseDelta(CONTINUATION_REFUSAL.TREE_CHANGED);
  }

  // Invalidated files are strictly the subset of executedFiles whose code or
  // dependencies changed since their prior execution (never overlapping a
  // proven reused file whose own origin-to-toSha digest held).
  const priorInvalidated = originResults.get(priorSha).invalidated;
  const invalidatedFiles = executedFiles.filter((file) => {
    if (priorInvalidated.has(file) || digestInvalidated.has(file)) return true;
    const pass = prior.passed.get(file);
    return pass !== undefined && originResults.get(pass.fromSha).invalidated.has(file);
  });
  const invalidatedSet = new Set(invalidatedFiles);
  const unchangedFailed = [...prior.failed]
    .filter((file) => plannedSet.has(file) && !invalidatedSet.has(file))
    .sort();
  const spent = priorSpentFiles(priorReport, unchangedFailed, prior.allowedCommits);
  const outcome = unchangedFailed.length > AUTOMATIC_RERUN_MAX_FILES || spent.length > 0 ?
    CONTINUATION_OUTCOME.INVESTIGATE : CONTINUATION_OUTCOME.CONTINUE;

  return {
    outcome,
    delta: true,
    fromSha: priorSha,
    fromTree: priorTree,
    changedPaths: [...allChangedPaths].sort(),
    invalidatedFiles,
    reusedFiles,
    files: executedFiles,
    failed: unchangedFailed,
    spent,
  };
}

const FULL_SHA = /^[0-9a-f]{40}$/u;

function collectPriorCommits(prior, deltaContinued, sha) {
  const commits = new Map();
  const add = (commitSha, commitTree) => {
    if (FULL_SHA.test(String(commitSha)) && commitSha !== sha &&
        FULL_SHA.test(String(commitTree))) {
      commits.set(commitSha, commitTree);
    }
  };
  const earlierDelta = prior?.deltaContinuation ?? null;
  for (const entry of earlierDelta?.priorCommits ?? []) add(entry?.sha, entry?.tree);
  add(earlierDelta?.fromSha, earlierDelta?.fromTree);
  for (const entry of earlierDelta?.reusedFiles ?? []) add(entry?.fromSha, entry?.fromTree);
  add(deltaContinued.fromSha, deltaContinued.fromTree);
  for (const entry of deltaContinued.reusedFiles ?? []) add(entry?.fromSha, entry?.fromTree);
  return [...commits.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([commitSha, tree]) => ({sha: commitSha, tree}));
}

/**
 * The report input one corrected-candidate delta continuation round writes,
 * preserving every prior run's original commit/tree provenance and never
 * overwriting a prior run's checkout head with the new candidate's SHA.
 * @param {{commands: Object[], runs: Object[]}} input
 * @param {Object} deltaContinued
 * @param {string} sha
 * @return {Object}
 */
export function deltaContinuedReportInput(input, deltaContinued, sha) {
  const commands = input.commands.map((command) => ({
    ...command, label: DELTA_CONTINUATION_COMMAND_LABEL,
  }));
  const prior = deltaContinued.report;
  const earlierDelta = prior.deltaContinuation ?? null;
  const newRound = {...deltaContinued.round, runs: input.runs.map((run) => run.runId)};
  const sameCandidateDelta = earlierDelta !== null && prior.candidate?.sha === sha;
  const deltaContinuation = sameCandidateDelta ?
    {...earlierDelta, rounds: [...earlierDelta.rounds, newRound]} :
    {
      fromSha: deltaContinued.fromSha,
      fromTree: deltaContinued.fromTree,
      priorCommits: collectPriorCommits(prior, deltaContinued, sha),
      of: deltaContinued.of,
      changedPaths: [...deltaContinued.changedPaths],
      invalidatedFiles: [...deltaContinued.invalidatedFiles],
      reusedFiles: deltaContinued.reusedFiles.map((entry) => ({...entry})),
      executedFiles: [...deltaContinued.executedFiles],
      rounds: [newRound],
    };
  return {
    ...input,
    commands: [...(Array.isArray(prior.commands) ? prior.commands : []), ...commands],
    planned: [...deltaContinued.planned],
    runs: [...(Array.isArray(prior.runs) ? prior.runs : []), ...input.runs],
    deltaContinuation,
  };
}

function findLatestPriorCandidate({
  parent, sha, unit, currentEnvelope, now, ttlMs, replacedPrefix, keySeparator,
  readRetained, digestOf,
}) {
  if (parent === null || !fs.existsSync(parent)) return null;
  const ownPrefix = `${sha}${keySeparator}`;
  const candidates = [];
  for (const entry of fs.readdirSync(parent)) {
    if (stringStartsWith(entry, replacedPrefix) || stringStartsWith(entry, ownPrefix)) continue;
    const directory = path.join(parent, entry);
    const retained = readRetained(directory);
    if (retained === null) continue;
    const {state} = retained;
    const digestHolds = retained.report === null ? state.reportDigest === null :
      digestOf(retained.text) === state.reportDigest;
    if (state.unreadable === true || !digestHolds) continue;
    if (!(now - state.retainedAt < ttlMs)) continue;
    if (!FULL_SHA.test(String(state.sha)) || state.sha === sha) continue;
    if (state.label !== unit.label) continue;
    if (JSON.stringify(envelopeForDeltaComparison(state.envelope)) !== currentEnvelope) continue;
    candidates.push({directory, retained, retainedAt: Number(state.retainedAt) || 0});
  }
  candidates.sort((left, right) => right.retainedAt - left.retainedAt);
  return candidates[0] ?? null;
}

/**
 * Find the newest eligible retained prior candidate and evaluate whether `sha`
 * can safely delta-continue from it.
 * @param {Object} input
 * @return {{verdict: Object, prior: Object}|null}
 */
export function classifyDeltaCandidate({
  checkoutRoot, parent, plan, sha, unit, env, prepared, now, ttlMs,
  replacedPrefix, keySeparator, continuationOwners, readRetained, recoveredReport,
  subjectTree, changesOwners, digestOf,
}) {
  const currentEnvelope = JSON.stringify(
    envelopeForDeltaComparison(describeEnvelope(checkoutRoot, env, {prepared})));
  const prior = findLatestPriorCandidate({
    parent, sha, unit, currentEnvelope, now, ttlMs, replacedPrefix, keySeparator,
    readRetained, digestOf,
  });
  if (prior === null) return null;
  if (changesOwners(plan.changedPaths)) {
    return {verdict: refuseDelta(CONTINUATION_REFUSAL.OWNERS_CHANGED), prior};
  }
  const checkout = describeCheckout(checkoutRoot);
  const toTree = subjectTree(checkoutRoot, sha);
  if (checkout.head !== sha || checkout.tree !== toTree || checkout.clean !== true) {
    return {verdict: refuseDelta(CONTINUATION_REFUSAL.TREE_CHANGED), prior};
  }
  const priorReport = recoveredReport(prior.retained);
  if (priorReport === null) {
    return {verdict: refuseDelta(CONTINUATION_REFUSAL.UNREADABLE), prior};
  }
  const priorSha = prior.retained.state.sha;
  const priorTree = subjectTree(checkoutRoot, priorSha);
  if (priorTree === null || priorReport.candidate?.sha !== priorSha ||
      priorReport.candidate?.tree !== priorTree || priorReport.candidate?.clean !== true) {
    return {verdict: refuseDelta(CONTINUATION_REFUSAL.TREE_CHANGED), prior};
  }
  const verdict = evaluateCandidateDelta({
    root: checkoutRoot, priorReport, priorSha, priorTree, toSha: sha,
    planned: unit.planned, continuationOwners,
  });
  return {verdict: {...verdict, report: priorReport}, prior};
}
