// Exact corrected-candidate delta continuation and composition-aware merge proof.
// Evaluates tree-to-tree deltas via proof-machinery, change-selection, import closures,
// subsystem observations, safety-spine, and Git blob digests. Fail-closed throughout.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {isBuiltin} from 'node:module';
import path from 'node:path';

import {orderedStringSetHas} from './checks/change-proof-string-collections.js';
import {
  CATEGORY_RELEASE_PROOF, REASON_CHANGED_TEST, REASON_COUPLED_WITNESS,
  REASON_CROSS_SUBSYSTEM_DIRECT_IMPORTER, REASON_IMPACT_WITNESS, REASON_OBSERVER,
  REASON_PACKAGING_SMOKE, REASON_RUNTIME_COVERAGE, REASON_SAME_DIR_PARENT_IMPORTER,
  SELECTION_REFUSED, SUBSYSTEM_TEST_INFRASTRUCTURE,
} from './checks/change-selection-constants.js';
import {categoryForPath, isInertPath, subsystemForSourcePath} from './checks/change-selection.js';
import {parseNameStatusStdout, semanticPaths, vanishedPaths} from './checks/changed-paths.js';
import {selectDailyProofPlan} from './checks/daily-change-selection.js';
import {runtimeCoveredTestsForChangedPaths} from './checks/change-selection-runtime-coverage.js';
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
  OBSERVATION_KIND_DIRECTORY, OBSERVATION_KIND_FILE, SUBSYSTEM_MANIFEST_PATH,
} from './checks/test-subsystem-classification-constants.js';
import {
  AUTOMATIC_RERUN_MAX_FILES, AUTOMATIC_RERUNS_PER_FILE, CONTINUATION_OUTCOME, CONTINUATION_REFUSAL,
  DELTA_CONTINUATION_COMMAND_LABEL, allowedDeltaCommits, automaticRunIds, commandObligations,
  deltaAutomaticRunIds, isCleanPriorCheckout, priorAttemptCounts, priorAutomaticReruns,
  settledResultsOf,
} from './test-execution-continuation.js';
import {
  applySemanticRunOutcomes, collectParentDeltaOrigins, collectPlannedSemanticObligations,
  excludeInvalidatedReused, isDefaultSingleInvocation, isExecutedDeltaFileInvalidated,
  reconcileDeclaredPriorObligations, resultSemanticIdentity, seedReusedPriorOutcomes,
  serializeSemanticInvocation, sortedObligations,
} from './test-execution-delta-invocations.js';
import {loadSafetySpine} from './select-change-tests.js';
import {describeCheckout} from './test-execution-report.js';
import {describeEnvelope, envelopeForDeltaComparison} from './test-execution-sections.js';

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const objectHasOwn = Object.hasOwn;
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);

const UTF8 = 'utf8';
const CHAR = Object.freeze({NUL: '\0', TAB: '\t', SPACE: ' ', NEWLINE: '\n', SLASH: '/'});
const EXIT_SUCCESS = 0;
const DIGEST = Object.freeze({ALG: 'sha256', ENC: 'hex'});
const FULL_SHA = /^[0-9a-f]{40}$/u;
const WHITESPACE = /\s+/u;
const GIT_ARGS = Object.freeze({
  DIFF: Object.freeze(['diff', '--name-status', '-M', '-z']),
  LS_TREE: Object.freeze(['ls-tree', '-r', '-z']),
  PARENTS: Object.freeze(['rev-list', '--parents', '-n', '1']),
});
const LS_TREE_HEADER_PARTS = 3;
const EXTERNAL = Object.freeze({
  NODE_MODULES_PREFIX: 'node_modules/', BUILTIN: 'external:builtin',
  NODE_MODULE: 'external:node_module',
});
const GRAPH_CONSUMER_MODULES = Object.freeze([
  'scripts/checks/helper-import-closure.js', 'scripts/checks/impact-proof-cone-constants.js',
]);
const AFFECTED_REASON_PREFIXES = Object.freeze([
  REASON_CHANGED_TEST, 'direct-importer', REASON_CROSS_SUBSYSTEM_DIRECT_IMPORTER,
  REASON_SAME_DIR_PARENT_IMPORTER, REASON_PACKAGING_SMOKE, REASON_RUNTIME_COVERAGE,
  REASON_OBSERVER, REASON_IMPACT_WITNESS, REASON_COUPLED_WITNESS,
]);
const REFUSAL = CONTINUATION_REFUSAL;

const refuseDelta = (reason) => ({outcome: CONTINUATION_OUTCOME.REFUSED, reason});
const listOf = (value) => (Array.isArray(value) ? value : []);
const runGit = (root, args, git) => git(args, {cwd: root, encoding: UTF8,
  env: gitProcessEnvironment()});

function diffBetweenCommits(root, fromSha, toSha, git) {
  const diff = runGit(root, [...GIT_ARGS.DIFF, fromSha, toSha], git);
  const parsed = diff?.status === EXIT_SUCCESS ? parseNameStatusStdout(diff.stdout) : {ok: false};
  return parsed.ok ? {
    ok: true, changedPaths: semanticPaths(parsed.records), vanished: vanishedPaths(parsed.records),
  } : {ok: false};
}

// Map every tracked path in `sha` to `mode:type:oid`, or null on git error.
export function treeBlobs(root, sha, git = spawnGit) {
  const listed = runGit(root, [...GIT_ARGS.LS_TREE, sha], git);
  if (listed?.status !== EXIT_SUCCESS) return null;
  const blobs = new Map();
  for (const entry of stringSplit(String(listed.stdout || ''), CHAR.NUL)) {
    if (entry.length === 0) continue;
    const tab = entry.indexOf(CHAR.TAB);
    if (tab <= 0) return null;
    const parts = stringSplit(entry.slice(0, tab), CHAR.SPACE);
    if (parts.length !== LS_TREE_HEADER_PARTS) return null;
    blobs.set(entry.slice(tab + 1), `${parts[0]}:${parts[1]}:${parts[2]}`);
  }
  return blobs;
}

// Invert target -> importers into module -> direct imports.
function invertImporters(importers) {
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

function addObservedDirEntries(observedDirs, blobs, push) {
  if (observedDirs.length === 0 || blobs === null) return;
  for (const tracked of blobs.keys()) {
    if (observedDirs.some((dir) => stringStartsWith(tracked, `${dir}${CHAR.SLASH}`))) push(tracked);
  }
}

const addUnique = (visited, frontier, entry) => {
  if (!visited.has(entry)) {
    visited.add(entry);
    frontier.push(entry);
  }
};

// Transitive dependency closure: test itself, observed files/dirs, and imports.
function testClosurePaths(testPath, imports, observations, blobs) {
  const visited = new Set([testPath]);
  const frontier = [testPath];
  const push = (entry) => addUnique(visited, frontier, entry);
  const surfaces = observations?.[testPath] ?? {};
  for (const observedFile of surfaces[OBSERVATION_KIND_FILE] ?? []) push(observedFile);
  addObservedDirEntries(surfaces[OBSERVATION_KIND_DIRECTORY] ?? [], blobs, push);
  for (let cursor = 0; cursor < frontier.length; cursor += 1) {
    for (const imported of imports.get(frontier[cursor]) ?? []) push(imported);
  }
  return [...visited].sort();
}

function digestEntryForPath(file, blobs) {
  const entry = blobs.get(file);
  if (entry !== undefined) return entry;
  if (isBuiltin(file)) return EXTERNAL.BUILTIN;
  return stringStartsWith(file, EXTERNAL.NODE_MODULES_PREFIX) ? EXTERNAL.NODE_MODULE : null;
}

export function dependencyDigest(closurePaths, blobs) {
  if (blobs === null || closurePaths.length === 0) return null;
  const hash = createHash(DIGEST.ALG);
  for (const file of closurePaths) {
    const entry = digestEntryForPath(file, blobs);
    if (entry === null) return null;
    hash.update(`${file}${CHAR.NUL}${entry}${CHAR.NUL}`);
  }
  return hash.digest(DIGEST.ENC);
}

function readSubsystemManifest(root) {
  const file = path.join(root, SUBSYSTEM_MANIFEST_PATH);
  if (!fs.existsSync(file)) return {ok: false, manifest: null};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, UTF8));
    if (!parsed?.classes || typeof parsed.classes !== 'object') return {ok: false, manifest: null};
    return {ok: true, manifest: {classes: parsed.classes, observations: parsed.observations ?? {}}};
  } catch {
    return {ok: false, manifest: null};
  }
}

function classifyDeltaPathRefusal(changedPath, {classes, vanished, continuationOwners}) {
  if (arrayIncludes(continuationOwners, changedPath)) return REFUSAL.OWNERS_CHANGED;
  if (isInertPath(changedPath) || changedPath === IMPORT_GRAPH_SEAL_PATH) return null;
  if (isTestCensusPath(changedPath)) {
    return !orderedStringSetHas(vanished, changedPath) && !objectHasOwn(classes, changedPath) ?
      REFUSAL.DELTA_IMPACT_UNKNOWN : null;
  }
  const verdict = categoryForPath(changedPath, classes);
  if (!verdict.category) return REFUSAL.DELTA_IMPACT_UNKNOWN;
  return verdict.category === CATEGORY_RELEASE_PROOF ||
    verdict.subsystem === SUBSYSTEM_TEST_INFRASTRUCTURE || isTestSupportPath(changedPath) ?
    REFUSAL.DELTA_INFRA_CHANGED : null;
}

function checkDeltaPathsPolicy(changedPaths, context) {
  if (proofMachineryChanges(changedPaths).length > 0) return REFUSAL.OWNERS_CHANGED;
  for (const changedPath of changedPaths) {
    const refusal = classifyDeltaPathRefusal(changedPath, context);
    if (refusal !== null) return refusal;
  }
  return null;
}

const isAffectedReason = (reason) =>
  AFFECTED_REASON_PREFIXES.some((prefix) => stringStartsWith(reason, prefix));

function upstreamModules(importers, changedPath) {
  const visited = new Set([changedPath]);
  const frontier = [changedPath];
  for (let cursor = 0; cursor < frontier.length; cursor += 1) {
    for (const next of importers[frontier[cursor]] ?? []) addUnique(visited, frontier, next);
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

function addUnmappedSubsystemTests(changedPath, {transitive, observedCount, manifest,
  invalidated}) {
  if (isInertPath(changedPath) || isTestCensusPath(changedPath) ||
      changedPath === IMPORT_GRAPH_SEAL_PATH || transitive.length > 0 || observedCount > 0) {
    return;
  }
  const owner = subsystemForSourcePath(changedPath);
  if (!owner.subsystem) return;
  for (const testPath of testsForSubsystem(manifest, owner.subsystem)) invalidated.add(testPath);
}

function collectInvalidatedTests({root, changedPaths, dailyPlan, importers, manifest}) {
  const {classes, observations} = manifest;
  const invalidated = new Set(runtimeCoveredTestsForChangedPaths(root, changedPaths, classes));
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
    addUnmappedSubsystemTests(changedPath, {transitive, observedCount, manifest, invalidated});
  }
  return invalidated;
}

function priorCreditedResult(result, automatic) {
  const attempts = Array.isArray(result?.attempts) ? result.attempts : [];
  const first = attempts[0];
  return automatic && attempts.length > 1 ?
    {...result, ok: first?.ok === true, assertions: Number(first?.assertions) || 0} : result;
}

const isCleanRunOf = (run, sha, tree) =>
  run?.checkout?.head === sha && run?.checkout?.tree === tree && run?.checkout?.clean === true;

function activePriorRuns(runs, priorDelta, priorSha, priorTree) {
  if (!priorDelta) return runs.filter((run) => isCleanRunOf(run, priorSha, priorTree));
  const deltaIds = new Set((priorDelta.rounds ?? []).flatMap((round) => round.runs));
  return runs.filter((run) => deltaIds.has(run?.runId) && isCleanRunOf(run, priorSha, priorTree));
}

function extractPriorOutcomes(priorReport, priorSha, priorTree) {
  const runs = listOf(priorReport.runs);
  const priorDelta = priorReport.deltaContinuation ?? null;
  const allowedCommits = priorDelta ? allowedDeltaCommits(priorDelta) : new Map();
  allowedCommits.set(priorSha, priorTree);
  const owed = commandObligations(priorReport, {
    inSubject: (run) => isCleanPriorCheckout(run, allowedCommits),
  });
  if (owed.untyped.length > 0) return {refusal: REFUSAL.UNTYPED_OUTCOME};
  if (owed.obligations.length > 0) return {refusal: REFUSAL.OBLIGATION_OUTSTANDING};
  const passed = new Map();
  const failed = new Map();
  const seenByFile = new Map();
  const automatic = priorDelta ?
    deltaAutomaticRunIds(priorDelta.rounds ?? [], {countFirstRound: true}) :
    automaticRunIds(priorReport.continuation);
  seedReusedPriorOutcomes(priorDelta?.reusedFiles, passed, seenByFile);
  for (const run of activePriorRuns(runs, priorDelta, priorSha, priorTree)) {
    applySemanticRunOutcomes(run, {
      priorSha, priorTree, automatic, passed, failed, seenByFile,
      settledResultsOf, creditResult: priorCreditedResult,
    });
  }
  reconcileDeclaredPriorObligations({
    priorReport, priorDelta, passed, failed, seenByFile, settledResultsOf,
  });
  return {refusal: null, passed, failed, seenByFile, allowedCommits};
}

function collectReportRoundIds(report, target) {
  for (const rounds of [report?.continuation?.rounds, report?.deltaContinuation?.rounds]) {
    for (const round of listOf(rounds)) listOf(round?.runs).forEach((id) => target.add(id));
  }
}

function priorSpentFiles(runs, priorRoundIds, unchangedFailedInvocations, allowedCommits) {
  if (unchangedFailedInvocations.length === 0) return [];
  const inAllowed = (run) => isCleanPriorCheckout(run, allowedCommits);
  const counts = priorAttemptCounts(runs, inAllowed);
  const failedInRound = new Set(runs
    .filter((run) => priorRoundIds.has(run?.runId) && inAllowed(run))
    .flatMap((run) => settledResultsOf(run)
      .filter((result) => result?.ok !== true)
      .map((result) => resultSemanticIdentity(result, run).invocationId)));
  return [...new Set(unchangedFailedInvocations
    .filter((identity) => failedInRound.has(identity.invocationId) ||
      priorAutomaticReruns(counts, identity.invocationId) >= AUTOMATIC_RERUNS_PER_FILE)
    .map((identity) => identity.file))].sort();
}

function evaluateOriginDelta({root, originSha, toSha, manifest, importers, continuationOwners,
  git}) {
  const diff = diffBetweenCommits(root, originSha, toSha, git);
  if (!diff.ok) return {refusal: REFUSAL.DELTA_IMPACT_UNKNOWN};
  const policyRefusal = checkDeltaPathsPolicy(diff.changedPaths, {
    classes: manifest.classes, vanished: diff.vanished, continuationOwners,
  });
  if (policyRefusal !== null) return {refusal: policyRefusal};
  let dailyPlan;
  try {
    dailyPlan = selectDailyProofPlan({root, changedPaths: diff.changedPaths,
      vanishedPaths: diff.vanished, baseCommit: originSha});
  } catch {
    return {refusal: REFUSAL.DELTA_IMPACT_UNKNOWN};
  }
  if (dailyPlan.kind === SELECTION_REFUSED) return {refusal: REFUSAL.DELTA_IMPACT_UNKNOWN};
  return {
    refusal: null, changedPaths: diff.changedPaths,
    invalidated: collectInvalidatedTests({root, changedPaths: diff.changedPaths, dailyPlan,
      importers, manifest}),
  };
}

function loadDeltaAuthorities(root, requireSpine) {
  const loadedManifest = readSubsystemManifest(root);
  const sealed = loadedManifest.ok ? loadSealedImporters(root) : {ok: false};
  if (!sealed.ok) return {ok: false};
  try {
    return {
      ok: true, manifest: loadedManifest.manifest, importers: sealed.importers,
      imports: invertImporters(sealed.importers),
      safetySpine: requireSpine ? new Set(loadSafetySpine(root)) : new Set(),
    };
  } catch {
    return {ok: false};
  }
}

function evaluateOriginsAndBlobs({root, origins, toSha, manifest, importers, continuationOwners,
  git}) {
  const originResults = new Map();
  const allChangedPaths = new Set();
  for (const originSha of origins) {
    const evaluated = evaluateOriginDelta({root, originSha, toSha, manifest, importers,
      continuationOwners, git});
    if (evaluated.refusal !== null) return {refusal: evaluated.refusal};
    originResults.set(originSha, evaluated);
    for (const entry of evaluated.changedPaths) allChangedPaths.add(entry);
  }
  const blobsByCommit = new Map();
  for (const sha of [...origins, toSha]) {
    const blobs = treeBlobs(root, sha, git);
    if (blobs === null) return {refusal: REFUSAL.DELTA_IMPACT_UNKNOWN};
    blobsByCommit.set(sha, blobs);
  }
  return {refusal: null, originResults, allChangedPaths, blobsByCommit};
}

function reusedEntryIfDigestHolds({file, pass, originResults, imports, observations,
  blobsByCommit, toSha}) {
  if (originResults.get(pass.fromSha).invalidated.has(file)) {
    return {reused: null, digestMismatch: false};
  }
  const blobsFrom = blobsByCommit.get(pass.fromSha);
  const blobsTo = blobsByCommit.get(toSha);
  const digestFrom = dependencyDigest(
    testClosurePaths(file, imports, observations, blobsFrom), blobsFrom);
  const digestTo = dependencyDigest(
    testClosurePaths(file, imports, observations, blobsTo), blobsTo);
  if (digestFrom === null || digestTo === null || digestFrom !== digestTo) {
    return {reused: null, digestMismatch: true};
  }
  return {reused: {file, fromSha: pass.fromSha, fromTree: pass.fromTree, runId: pass.runId,
    dependencyDigest: digestTo}, digestMismatch: false};
}

function findReusablePass(identity, parentEntries, context) {
  let sawMismatch = false;
  for (const entry of parentEntries) {
    const pass = entry.prior.passed.get(identity.invocationId);
    if (!pass) continue;
    const checked = reusedEntryIfDigestHolds({...context, file: identity.file, pass});
    if (checked.reused !== null) return checked;
    if (checked.digestMismatch) sawMismatch = true;
  }
  return {reused: null, digestMismatch: sawMismatch};
}

function selectReusedInvocations({
  obligationsByKey, keysByFile, parentEntries, anyFailed, safetySpine, ...context
}) {
  const reusedFiles = [];
  const executedInvocations = [];
  const digestInvalidated = new Set();
  for (const identity of sortedObligations(obligationsByKey)) {
    const {file, invocationId: key} = identity;
    if (safetySpine.has(file) || anyFailed.has(key)) {
      executedInvocations.push(identity); continue;
    }
    const checked = findReusablePass(identity, parentEntries, context);
    if (checked.reused !== null) {
      const explicit = !isDefaultSingleInvocation(identity) ||
        (keysByFile.get(file)?.size ?? 0) > 1;
      reusedFiles.push(explicit ?
        {...checked.reused, invocation: serializeSemanticInvocation(identity)} : checked.reused);
    } else {
      if (checked.digestMismatch) digestInvalidated.add(file);
      executedInvocations.push(identity);
    }
  }
  return {reusedFiles, executedInvocations, digestInvalidated};
}

function evaluateParentsDelta({root, parentEntries, runs, priorRoundIds, allowedCommits, toSha,
  planned, plannedInvocations = [], continuationOwners, requireSpine, git}) {
  const {plannedFiles} = collectPlannedSemanticObligations({planned, plannedInvocations});
  const auth = loadDeltaAuthorities(root, requireSpine);
  if (!auth.ok) return refuseDelta(REFUSAL.DELTA_IMPACT_UNKNOWN);
  const {origins, anyFailed, observedByFile} = collectParentDeltaOrigins(
    parentEntries, plannedFiles,
  );
  const {obligationsByKey, keysByFile} = collectPlannedSemanticObligations({
    planned, plannedInvocations, observedByFile,
  });
  const evaluated = evaluateOriginsAndBlobs({root, origins, toSha, manifest: auth.manifest,
    importers: auth.importers, continuationOwners, git});
  if (evaluated.refusal !== null) return refuseDelta(evaluated.refusal);
  const {originResults, allChangedPaths, blobsByCommit} = evaluated;
  const initial = selectReusedInvocations({
    obligationsByKey, keysByFile, parentEntries, anyFailed, safetySpine: auth.safetySpine,
    originResults, imports: auth.imports, observations: auth.manifest.observations,
    blobsByCommit, toSha,
  });
  const initialExecutedFiles = [...new Set(initial.executedInvocations.map((id) => id.file))];
  const invalidatedFiles = initialExecutedFiles.sort().filter((file) =>
    isExecutedDeltaFileInvalidated({
      file, parentEntries, anyFailed, safetySpine: auth.safetySpine,
      digestInvalidated: initial.digestInvalidated, originResults,
    }));
  const invalidatedSet = new Set(invalidatedFiles);
  const {reusedFiles, executedInvocations} = excludeInvalidatedReused(
    initial.reusedFiles, initial.executedInvocations, invalidatedSet,
  );
  const executedFiles = [...new Set(executedInvocations.map((id) => id.file))].sort();
  if (reusedFiles.length === 0 || executedFiles.length === 0) {
    return refuseDelta(REFUSAL.TREE_CHANGED);
  }
  const unchangedFailedInvocations = [...anyFailed.values()]
    .filter((id) => plannedFiles.has(id.file) && !invalidatedSet.has(id.file));
  const unchangedFailed = [...new Set(unchangedFailedInvocations.map((id) => id.file))].sort();
  const spent = priorSpentFiles(runs, priorRoundIds, unchangedFailedInvocations, allowedCommits);
  const outcome = unchangedFailedInvocations.length > AUTOMATIC_RERUN_MAX_FILES ||
      spent.length > 0 ? CONTINUATION_OUTCOME.INVESTIGATE : CONTINUATION_OUTCOME.CONTINUE;
  const needsExplicitExec = executedInvocations.some(
    (id) => !isDefaultSingleInvocation(id) || (keysByFile.get(id.file)?.size ?? 0) > 1,
  );
  return {
    outcome, delta: true, fromSha: parentEntries[0].priorSha, fromTree: parentEntries[0].priorTree,
    changedPaths: [...allChangedPaths].sort(), invalidatedFiles, reusedFiles,
    files: executedFiles, failed: unchangedFailed, spent,
    ...(needsExplicitExec ? {
      executedInvocations: executedInvocations.map(serializeSemanticInvocation),
    } : {}),
  };
}

export function evaluateCandidateDelta({root, priorReport, priorSha, priorTree, toSha, planned,
  plannedInvocations = [], continuationOwners, requireSpine = false, git = spawnGit}) {
  const prior = extractPriorOutcomes(priorReport, priorSha, priorTree);
  if (prior.refusal !== null) return refuseDelta(prior.refusal);
  const {plannedFiles} = collectPlannedSemanticObligations({planned, plannedInvocations});
  if ([...prior.failed.values()].some((id) => !plannedFiles.has(id.file))) {
    return refuseDelta(REFUSAL.TREE_CHANGED);
  }
  const priorRoundIds = new Set();
  collectReportRoundIds(priorReport, priorRoundIds);
  return evaluateParentsDelta({
    root, parentEntries: [{priorSha, priorTree, priorReport, prior}],
    runs: listOf(priorReport.runs), priorRoundIds, allowedCommits: prior.allowedCommits,
    toSha, planned, plannedInvocations, continuationOwners, requireSpine, git,
  });
}

function mergeAllowedCommits(parentEntries) {
  const allowed = new Map();
  for (const entry of parentEntries) {
    for (const [sha, tree] of entry.prior.allowedCommits) {
      if (allowed.has(sha) && allowed.get(sha) !== tree) return null;
      allowed.set(sha, tree);
    }
  }
  return allowed;
}

function mergeOneRun(run, allowedCommits, runsById, runs) {
  if (typeof run?.runId !== 'string' || run.runId.length === 0) return REFUSAL.DELTA_IMPACT_UNKNOWN;
  if (!isCleanPriorCheckout(run, allowedCommits)) return REFUSAL.TREE_CHANGED;
  if (runsById.has(run.runId)) {
    return JSON.stringify(runsById.get(run.runId)) === JSON.stringify(run) ?
      null : REFUSAL.DELTA_IMPACT_UNKNOWN;
  }
  runsById.set(run.runId, run);
  runs.push(run);
  return null;
}

function mergeUniqueRuns(parentEntries, allowedCommits) {
  const runsById = new Map();
  const runs = [];
  for (const {priorReport} of parentEntries) {
    for (const run of listOf(priorReport.runs)) {
      const refusal = mergeOneRun(run, allowedCommits, runsById, runs);
      if (refusal !== null) return {refusal};
    }
  }
  return {refusal: null, runs};
}

function combineParentReports(parentEntries) {
  const allowedCommits = mergeAllowedCommits(parentEntries);
  if (allowedCommits === null) return {refusal: REFUSAL.TREE_CHANGED};
  const mergedRuns = mergeUniqueRuns(parentEntries, allowedCommits);
  if (mergedRuns.refusal !== null) return {refusal: mergedRuns.refusal};
  const commandsByKey = new Map();
  const priorRoundIds = new Set();
  for (const {priorReport} of parentEntries) {
    for (const cmd of listOf(priorReport.commands)) {
      const key = JSON.stringify(cmd);
      if (!commandsByKey.has(key)) commandsByKey.set(key, cmd);
    }
    collectReportRoundIds(priorReport, priorRoundIds);
  }
  const priorCommits = [...allowedCommits.entries()]
    .sort(([left], [right]) => left.localeCompare(right)).map(([sha, tree]) => ({sha, tree}));
  return {
    refusal: null, allowedCommits, priorCommits, runs: mergedRuns.runs, priorRoundIds,
    compositeReport: {candidate: parentEntries[0].priorReport.candidate,
      commands: [...commandsByKey.values()], runs: mergedRuns.runs},
  };
}

const matchesCleanCandidate = (report, sha, tree) =>
  report?.candidate?.sha === sha && report?.candidate?.tree === tree &&
  report?.candidate?.clean === true;

function validateParentReportEntry(entry, toSha, plannedSet) {
  const {priorSha, priorTree, priorReport} = entry ?? {};
  const validIds = FULL_SHA.test(String(priorSha)) && priorSha !== toSha &&
    FULL_SHA.test(String(priorTree));
  if (!validIds || !matchesCleanCandidate(priorReport, priorSha, priorTree)) {
    return {refusal: REFUSAL.TREE_CHANGED};
  }
  const prior = extractPriorOutcomes(priorReport, priorSha, priorTree);
  if (prior.refusal !== null) return {refusal: prior.refusal};
  return [...prior.failed.values()].some((id) => !plannedSet.has(id.file)) ?
    {refusal: REFUSAL.TREE_CHANGED} :
    {refusal: null, entry: {priorSha, priorTree, priorReport, prior}};
}

export function evaluateCompositeMergeDelta({root, parentReports, toSha, planned,
  plannedInvocations = [], continuationOwners, git = spawnGit}) {
  if (!Array.isArray(parentReports) || parentReports.length < 2) {
    return refuseDelta(REFUSAL.TREE_CHANGED);
  }
  const {plannedFiles} = collectPlannedSemanticObligations({planned, plannedInvocations});
  const seenShas = new Set();
  const parentEntries = [];
  for (const raw of parentReports) {
    const validated = validateParentReportEntry(raw, toSha, plannedFiles);
    if (validated.refusal !== null) return refuseDelta(validated.refusal);
    if (seenShas.has(validated.entry.priorSha)) return refuseDelta(REFUSAL.TREE_CHANGED);
    seenShas.add(validated.entry.priorSha);
    parentEntries.push(validated.entry);
  }
  const combined = combineParentReports(parentEntries);
  if (combined.refusal !== null) return refuseDelta(combined.refusal);
  const verdict = evaluateParentsDelta({
    root, parentEntries, runs: combined.runs, priorRoundIds: combined.priorRoundIds,
    allowedCommits: combined.allowedCommits, toSha, planned, plannedInvocations,
    continuationOwners, requireSpine: true, git,
  });
  return verdict.outcome === CONTINUATION_OUTCOME.REFUSED ? verdict : {
    ...verdict, priorCommits: combined.priorCommits,
    mergeParents: parentEntries.map((entry) => entry.priorSha), report: combined.compositeReport,
  };
}

const COMMIT_PAIR = Object.freeze({
  DIRECT: Object.freeze(['sha', 'tree']), REUSED: Object.freeze(['fromSha', 'fromTree']),
});
const addCommitPair = (commits, commitSha, commitTree, excludeSha) => {
  if (FULL_SHA.test(String(commitSha)) && commitSha !== excludeSha &&
      FULL_SHA.test(String(commitTree))) commits.set(commitSha, commitTree);
};
const addCommitPairs = (commits, entries, [shaKey, treeKey], excludeSha) => listOf(entries)
  .forEach((entry) => addCommitPair(commits, entry?.[shaKey], entry?.[treeKey], excludeSha));

function collectPriorCommits(prior, deltaContinued, sha) {
  const commits = new Map();
  for (const source of [prior?.deltaContinuation ?? null, deltaContinued]) {
    addCommitPairs(commits, source?.priorCommits, COMMIT_PAIR.DIRECT, sha);
    addCommitPair(commits, source?.fromSha, source?.fromTree, sha);
    addCommitPairs(commits, source?.reusedFiles, COMMIT_PAIR.REUSED, sha);
  }
  return [...commits.entries()].sort(([left], [right]) => left.localeCompare(right))
    .map(([commitSha, tree]) => ({sha: commitSha, tree}));
}

export function deltaContinuedReportInput(input, deltaContinued, sha) {
  const commands = input.commands.map((cmd) => ({...cmd, label: DELTA_CONTINUATION_COMMAND_LABEL}));
  const prior = deltaContinued.report;
  const earlierDelta = prior.deltaContinuation ?? null;
  const newRound = {...deltaContinued.round, runs: input.runs.map((run) => run.runId)};
  const deltaContinuation = earlierDelta !== null && prior.candidate?.sha === sha ?
    {...earlierDelta, rounds: [...earlierDelta.rounds, newRound]} : {
      fromSha: deltaContinued.fromSha, fromTree: deltaContinued.fromTree,
      priorCommits: collectPriorCommits(prior, deltaContinued, sha),
      ...(deltaContinued.mergeParents ? {mergeParents: [...deltaContinued.mergeParents]} : {}),
      of: deltaContinued.of, changedPaths: [...deltaContinued.changedPaths],
      invalidatedFiles: [...deltaContinued.invalidatedFiles],
      reusedFiles: deltaContinued.reusedFiles.map((entry) => ({...entry})),
      executedFiles: [...deltaContinued.executedFiles],
      ...(Array.isArray(deltaContinued.executedInvocations) ? {
        executedInvocations: deltaContinued.executedInvocations.map((entry) => ({...entry})),
      } : {}),
      rounds: [newRound],
    };
  return {
    ...input, commands: [...listOf(prior.commands), ...commands],
    planned: [...deltaContinued.planned], runs: [...listOf(prior.runs), ...input.runs],
    deltaContinuation,
  };
}

function commitParents(root, sha, git = spawnGit) {
  const listed = runGit(root, [...GIT_ARGS.PARENTS, sha], git);
  const tokens = listed?.status === EXIT_SUCCESS ?
    stringSplit(String(listed.stdout || '').trim(), WHITESPACE)
      .filter((token) => FULL_SHA.test(token)) : [];
  return tokens[0] === sha ? [...new Set(tokens.slice(1))] : [];
}

function isEligibleRetained(retained, {sha, unit, currentEnvelope, now, ttlMs, digestOf}) {
  const {state} = retained;
  const digestHolds = retained.report === null ? state.reportDigest === null :
    digestOf(retained.text) === state.reportDigest;
  return state.unreadable !== true && digestHolds && now - state.retainedAt < ttlMs &&
    FULL_SHA.test(String(state.sha)) && state.sha !== sha && state.label === unit.label &&
    JSON.stringify(envelopeForDeltaComparison(state.envelope)) === currentEnvelope;
}

function unsettledStatusOf(retained, recoveredReport) {
  const report = recoveredReport(retained);
  const prior = report === null ? null :
    extractPriorOutcomes(report, retained.state.sha, retained.state.tree);
  return prior === null || prior.refusal !== null ? {unsettled: true, failed: null} :
    {unsettled: prior.failed.size > 0, failed: prior.failed};
}

const hasUnsharedFailure = (kept, other) => kept.failed === null || other.failed === null ||
  [...other.failed.keys()].some((key) => !kept.failed.has(key));

function mergeShaCandidate(prev, next) {
  if (!prev) return {...next, extraUnsettled: false};
  if (next.unsettled !== prev.unsettled) {
    return next.unsettled ? {...next, extraUnsettled: false} : prev;
  }
  const pickNext = next.retainedAt > prev.retainedAt ||
    (next.retainedAt === prev.retainedAt && next.fromGreen && !prev.fromGreen);
  const kept = pickNext ? next : prev;
  const other = pickNext ? prev : next;
  return {
    ...kept,
    extraUnsettled: prev.extraUnsettled || (kept.unsettled && hasUnsharedFailure(kept, other)),
  };
}

function scanEligibleDirectory(dir, fromGreen, context, bySha) {
  if (dir === null || !fs.existsSync(dir)) return;
  const ownPrefix = `${context.sha}${context.keySeparator}`;
  for (const entry of fs.readdirSync(dir)) {
    if (stringStartsWith(entry, context.replacedPrefix) || stringStartsWith(entry, ownPrefix)) {
      continue;
    }
    const directory = path.join(dir, entry);
    const retained = context.readRetained(directory);
    if (retained === null || !isEligibleRetained(retained, context)) continue;
    const priorSha = retained.state.sha;
    const next = {
      directory, retained, retainedAt: Number(retained.state.retainedAt) || 0, fromGreen,
      ...unsettledStatusOf(retained, context.recoveredReport),
    };
    bySha.set(priorSha, mergeShaCandidate(bySha.get(priorSha), next));
  }
}

function collectEligiblePriorCandidates({greenParent = null, parent = null, ...context}) {
  const bySha = new Map();
  scanEligibleDirectory(greenParent, true, context, bySha);
  scanEligibleDirectory(parent, false, context, bySha);
  return [...bySha.values()].sort((left, right) => right.retainedAt - left.retainedAt);
}

function loadCleanPriorReport(matched, {checkoutRoot, recoveredReport, subjectTree, digestOf}) {
  if (matched.extraUnsettled === true) return {refusal: REFUSAL.TREE_CHANGED};
  const priorReport = recoveredReport(matched.retained);
  if (priorReport === null) return {refusal: REFUSAL.UNREADABLE};
  const priorSha = matched.retained.state.sha;
  const priorTree = subjectTree(checkoutRoot, priorSha);
  if (priorTree === null || !matchesCleanCandidate(priorReport, priorSha, priorTree)) {
    return {refusal: REFUSAL.TREE_CHANGED};
  }
  return {
    refusal: null, priorSha, priorTree, priorReport,
    reportDigest: matched.retained.state.reportDigest ?? digestOf(matched.retained.text),
  };
}

function classifyCompositeMerge(input, matchedParents) {
  const {checkoutRoot, sha, unit, continuationOwners, digestOf} = input;
  const parentReports = [];
  for (const matched of matchedParents) {
    const loaded = loadCleanPriorReport(matched, input);
    if (loaded.refusal !== null) {
      return {verdict: refuseDelta(loaded.refusal), prior: matchedParents[0]};
    }
    parentReports.push(loaded);
  }
  const verdict = evaluateCompositeMergeDelta({root: checkoutRoot, parentReports, toSha: sha,
    planned: unit.planned, continuationOwners});
  const of = digestOf(parentReports
    .map((entry) => `${entry.priorSha}:${entry.reportDigest}`).sort().join(CHAR.NEWLINE));
  return {verdict: {...verdict, of}, prior: matchedParents[0]};
}

export function classifyDeltaCandidate(input) {
  const {checkoutRoot, parent, greenParent = null, plan, sha, unit, env, prepared,
    continuationOwners, subjectTree, changesOwners} = input;
  const currentEnvelope = JSON.stringify(
    envelopeForDeltaComparison(describeEnvelope(checkoutRoot, env, {prepared})));
  const candidates = collectEligiblePriorCandidates({
    ...input, greenParent, parent, currentEnvelope,
  });
  if (candidates.length === 0) return null;
  const bySha = new Map(candidates.map((entry) => [entry.retained.state.sha, entry]));
  const gitParents = commitParents(checkoutRoot, sha);
  const matchedParents = gitParents.map((parentSha) => bySha.get(parentSha)).filter(Boolean);
  const primaryPrior = matchedParents[0] ?? candidates[0];
  if (changesOwners(plan.changedPaths)) {
    return {verdict: refuseDelta(REFUSAL.OWNERS_CHANGED), prior: primaryPrior};
  }
  const checkout = describeCheckout(checkoutRoot);
  const toTree = subjectTree(checkoutRoot, sha);
  if (checkout.head !== sha || checkout.tree !== toTree || checkout.clean !== true) {
    return {verdict: refuseDelta(REFUSAL.TREE_CHANGED), prior: primaryPrior};
  }
  if (gitParents.length >= 2 && matchedParents.length >= 2) {
    return classifyCompositeMerge(input, matchedParents);
  }
  const loaded = loadCleanPriorReport(primaryPrior, input);
  if (loaded.refusal !== null) return {verdict: refuseDelta(loaded.refusal), prior: primaryPrior};
  const verdict = evaluateCandidateDelta({
    root: checkoutRoot, priorReport: loaded.priorReport, priorSha: loaded.priorSha,
    priorTree: loaded.priorTree, toSha: sha, planned: unit.planned, continuationOwners,
    requireSpine: gitParents.length >= 2,
  });
  return {verdict: {...verdict, report: loaded.priorReport}, prior: primaryPrior};
}
