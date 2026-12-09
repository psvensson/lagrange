// Deterministic 4-way repeat classifier, dependency/proof-machinery currency
// evaluator, and 5-invariant adversarial auditor for scripts/execution-census/census.js.

import fs from 'node:fs';
import path from 'node:path';

import {parseNameStatusStdout, semanticPaths} from '../checks/changed-paths.js';
import {spawnGit} from '../checks/git-invocation.js';
import {gitProcessEnvironment} from '../checks/git-process-environment.js';
import {loadSealedImporters} from '../checks/helper-import-closure.js';
import {proofMachineryChanges} from '../checks/proof-machinery.js';
import {
  OBSERVATION_KIND_DIRECTORY, OBSERVATION_KIND_FILE, SUBSYSTEM_MANIFEST_PATH,
} from '../checks/test-subsystem-classification-constants.js';
import {dependencyDigest, treeBlobs} from '../test-execution-delta.js';
import {CONTINUATION_OWNERS} from '../test-execution-retention.js';
import {
  ATTEMPT_TRIGGER, EXECUTION_ITEM_KIND, EXECUTION_SURFACE, EXECUTION_VERDICT, REPEAT_CLASS,
} from '../test-execution-sections.js';
import {
  canonicalItemKey, isNonPassAttempt, isPlainObject, isQualifyingPass, isTestItemKind,
  nonEmptyString,
} from './ingest.js';

const UTF8 = 'utf8';
const POSIX_SLASH = '/';
const EXIT_SUCCESS = 0;
const FULL_SHA = /^[0-9a-f]{40}$/u;
const EDGE_SEP = '->';
const FIELD_SEP = '|';
const PREDECESSOR_PRODUCER_KIND = 'push-gate-predecessor';
const GIT_DIFF_ARGS = Object.freeze(['diff', '--name-status', '-M', '-z']);
const GIT_STDIO = Object.freeze(['ignore', 'pipe', 'pipe']);

const SUB_REASON = Object.freeze({
  FIRST_EXECUTION: 'first-execution',
  IN_RUN_RETRY: 'in-run-retry',
  LAB_FAILOVER: 'lab-failover',
  CONTINUATION_RECOVERY: 'continuation-recovery',
  RECOVERY_AFTER_FAILURE: 'recovery-after-failure',
  RECOVERY_AFTER_INTERRUPTION: 'recovery-after-interruption',
  RECOVERY_AFTER_REFUSAL: 'recovery-after-refusal',
  RECOVERY_AFTER_DIRTY: 'recovery-after-dirty',
  DIRTY_WORKING_TREE: 'dirty-working-tree',
  SAME_SHA: 'same-sha',
  SAME_TREE: 'same-tree',
  GIT_UNAVAILABLE: 'git-unavailable',
  IMPORT_GRAPH_UNAVAILABLE: 'import-graph-unavailable',
  PROOF_MACHINERY_CHANGED: 'proof-machinery-changed',
  DEPENDENCY_DIGEST_CHANGED: 'dependency-digest-changed',
  DEPENDENCY_DIGEST_UNCHANGED: 'dependency-digest-unchanged',
  COMMIT_INPUTS_CHANGED: 'commit-inputs-changed',
  ENVIRONMENT_CHANGED: 'environment-changed',
  EXPLICIT_FORCE: 'explicit-force',
  INDEPENDENT_VERIFIER: 'independent-verifier',
  SAME_INVOCATION_OVERLAP: 'same-invocation-overlap',
  SAME_SHA_CROSS_SURFACE: 'same-sha-cross-surface',
  CROSS_COMMIT_UNCHANGED_DEPS: 'cross-commit-unchanged-deps',
});

const DIMENSION = Object.freeze({
  RUNNER_KIND: 'runner.kind',
  PLATFORM: 'platform',
  ARCH: 'arch',
  NODE: 'node',
  HOST: 'host',
  LOCK_DIGEST: 'lockInstalledDigest',
  INPUTS_PREFIX: 'inputs.',
  ENV_PREFIX: 'env.',
  ENV_FINGERPRINT: 'envFingerprint',
});

const AUDIT_PROBLEM = Object.freeze({
  UNACCOUNTED_MISSING: 'planned-item-not-executed-or-reused',
  UNACCOUNTED_UNVERIFIED: 'planned-item-has-no-qualifying-pass-or-valid-reuse',
  REUSE_MISSING_ORIGIN: 'reuse-claim-missing-prior-pass',
  REUSE_NON_QUALIFYING: 'reuse-claim-origin-not-qualifying-pass',
  REUSE_DIGEST_MISMATCH: 'reuse-claim-dependency-digest-mismatch',
  REUSE_STALE_DEPS: 'reuse-claim-dependencies-changed',
  SELF_ADMITTED_MACHINERY: 'proof-machinery-or-continuation-owner-changed-without-predecessor',
  INTERRUPTED_GREEN: 'incomplete-or-superseded-run-claimed-green',
});

const RECOVERY_TRIGGERS = Object.freeze([
  ATTEMPT_TRIGGER.IN_RUN_RETRY,
  ATTEMPT_TRIGGER.LAB_FAILOVER,
  ATTEMPT_TRIGGER.CONTINUATION_AUTO,
  ATTEMPT_TRIGGER.CONTINUATION_EXPLICIT,
]);

function isRecoveryTrigger(trigger) {
  return typeof trigger === 'string' && RECOVERY_TRIGGERS.includes(trigger);
}

function diffRecordKeys(left, right, prefix, diffs) {
  if (!isPlainObject(left) || !isPlainObject(right)) return;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of [...keys].sort()) {
    if ((left[key] ?? null) !== (right[key] ?? null)) diffs.push(`${prefix}${key}`);
  }
}

const RUNNER_DIM_FIELDS = Object.freeze([
  ['kind', DIMENSION.RUNNER_KIND],
  ['platform', DIMENSION.PLATFORM],
  ['arch', DIMENSION.ARCH],
  ['node', DIMENSION.NODE],
  ['host', DIMENSION.HOST],
]);

function diffRunnerFields(priorRunner, currentRunner, diffs) {
  for (const [field, label] of RUNNER_DIM_FIELDS) {
    if (priorRunner[field] && currentRunner[field] && priorRunner[field] !== currentRunner[field]) {
      diffs.push(label);
    }
  }
}

function diffEnvelopeFields(priorEnv, currentEnv, diffs) {
  if (!isPlainObject(priorEnv) || !isPlainObject(currentEnv)) return;
  if ((priorEnv.lockInstalledDigest ?? null) !== (currentEnv.lockInstalledDigest ?? null)) {
    diffs.push(DIMENSION.LOCK_DIGEST);
  }
  diffRecordKeys(priorEnv.inputs, currentEnv.inputs, DIMENSION.INPUTS_PREFIX, diffs);
  diffRecordKeys(priorEnv.env, currentEnv.env, DIMENSION.ENV_PREFIX, diffs);
}

function hasEnvFingerprintDiff(prior, current) {
  return Boolean(prior.envFingerprint && current.envFingerprint &&
    prior.envFingerprint !== current.envFingerprint);
}

function diffEnvironmentDimensions(priorObs, currentObs) {
  const prior = priorObs || {};
  const current = currentObs || {};
  const diffs = [];
  diffRunnerFields(prior.runner || {}, current.runner || {}, diffs);
  diffEnvelopeFields(prior.envelope, current.envelope, diffs);
  if (diffs.length === 0 && hasEnvFingerprintDiff(prior, current)) {
    diffs.push(DIMENSION.ENV_FINGERPRINT);
  }
  return diffs;
}

function invertImporters(importers) {
  const imports = new Map();
  for (const [target, consumers] of Object.entries(importers)) {
    if (!Array.isArray(consumers)) continue;
    for (const consumer of consumers) {
      const list = imports.get(consumer) ?? [];
      list.push(target);
      imports.set(consumer, list);
    }
  }
  return imports;
}

function readObservations(root) {
  const file = path.join(root, SUBSYSTEM_MANIFEST_PATH);
  if (!fs.existsSync(file)) return {ok: true, observations: {}};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, UTF8));
    if (!isPlainObject(parsed)) return {ok: false, observations: null};
    return {ok: true, observations: isPlainObject(parsed.observations) ? parsed.observations : {}};
  } catch {
    return {ok: false, observations: null};
  }
}

function addDirectoryTrackedPaths(dirs, blobs, push) {
  if (dirs.length === 0 || blobs === null) return;
  for (const tracked of blobs.keys()) {
    if (dirs.some((dir) => tracked.startsWith(`${dir}${POSIX_SLASH}`))) push(tracked);
  }
}

function testClosurePaths(testPath, imports, observations, blobs) {
  const visited = new Set([testPath]);
  const frontier = [testPath];
  const push = (entry) => {
    if (!visited.has(entry)) {
      visited.add(entry);
      frontier.push(entry);
    }
  };
  const surfaces = observations?.[testPath] ?? {};
  for (const file of surfaces[OBSERVATION_KIND_FILE] ?? []) push(file);
  addDirectoryTrackedPaths(surfaces[OBSERVATION_KIND_DIRECTORY] ?? [], blobs, push);
  for (let cursor = 0; cursor < frontier.length; cursor += 1) {
    for (const imported of imports.get(frontier[cursor]) ?? []) push(imported);
  }
  return [...visited].sort();
}

function createDependencyMemo() {
  return {blobs: new Map(), diffs: new Map(), graphLoaded: false, graph: null};
}

function loadRepoGraph(root, memo) {
  if (memo.graphLoaded) return memo.graph;
  memo.graphLoaded = true;
  const sealed = loadSealedImporters(root);
  const obs = readObservations(root);
  memo.graph = sealed.ok && obs.ok ?
    {ok: true, imports: invertImporters(sealed.importers), observations: obs.observations} :
    {ok: false, imports: null, observations: null};
  return memo.graph;
}

function memoizedBlobs(root, sha, memo, git) {
  if (!memo.blobs.has(sha)) memo.blobs.set(sha, treeBlobs(root, sha, git));
  return memo.blobs.get(sha);
}

function memoizedDiff(root, fromSha, toSha, memo, git) {
  const key = `${fromSha}${EDGE_SEP}${toSha}`;
  if (memo.diffs.has(key)) return memo.diffs.get(key);
  const diff = git([...GIT_DIFF_ARGS, fromSha, toSha], {
    cwd: root, encoding: UTF8, env: gitProcessEnvironment(), stdio: [...GIT_STDIO],
  });
  if (diff?.status !== EXIT_SUCCESS) {
    memo.diffs.set(key, {ok: false, changedPaths: []});
    return memo.diffs.get(key);
  }
  const parsed = parseNameStatusStdout(diff.stdout);
  const entry = parsed.ok ? {ok: true, changedPaths: semanticPaths(parsed.records)} :
    {ok: false, changedPaths: []};
  memo.diffs.set(key, entry);
  return entry;
}

function machineryTouches(changedPaths) {
  const hits = [...proofMachineryChanges(changedPaths)];
  for (const file of changedPaths) {
    if (CONTINUATION_OWNERS.includes(file)) hits.push(file);
  }
  return [...new Set(hits)];
}

function evaluateTestDependencyDigest({root, fromSha, toSha, id, changedPaths, memo, git}) {
  const blobsFrom = memoizedBlobs(root, fromSha, memo, git);
  const blobsTo = memoizedBlobs(root, toSha, memo, git);
  const graph = loadRepoGraph(root, memo);
  if (blobsFrom === null || blobsTo === null) {
    return {changed: true, machineryChanged: false, detail: SUB_REASON.GIT_UNAVAILABLE};
  }
  if (!graph.ok) {
    return {changed: true, machineryChanged: false, detail: SUB_REASON.IMPORT_GRAPH_UNAVAILABLE};
  }
  const closureFrom = testClosurePaths(id, graph.imports, graph.observations, blobsFrom);
  const closureTo = testClosurePaths(id, graph.imports, graph.observations, blobsTo);
  const digestFrom = dependencyDigest(closureFrom, blobsFrom);
  const digestTo = dependencyDigest(closureTo, blobsTo);
  const changed = digestFrom === null || digestTo === null || digestFrom !== digestTo;
  return {
    changed, machineryChanged: false, changedPaths, digestFrom, digestTo,
    detail: changed ? SUB_REASON.DEPENDENCY_DIGEST_CHANGED : SUB_REASON.DEPENDENCY_DIGEST_UNCHANGED,
  };
}

function evaluateNonTestCurrency(params, changedPaths) {
  const fromTree = params.fromTree ?? null;
  const toTree = params.toTree ?? null;
  const sameTree = FULL_SHA.test(String(fromTree)) && fromTree === toTree;
  const unchanged = sameTree || changedPaths.length === 0;
  return {
    changed: !unchanged, machineryChanged: false,
    detail: unchanged ? SUB_REASON.SAME_TREE : SUB_REASON.COMMIT_INPUTS_CHANGED,
    changedPaths,
  };
}

function hasValidRepoAndShas(root, fromSha, toSha) {
  return Boolean(root) && FULL_SHA.test(String(fromSha)) && FULL_SHA.test(String(toSha));
}

function evaluateDependencyCurrency(params) {
  const {root, fromSha, toSha, itemKind, id} = params;
  const memo = params.memo ?? createDependencyMemo();
  const git = params.git ?? spawnGit;
  if (FULL_SHA.test(String(fromSha)) && fromSha === toSha) {
    return {changed: false, machineryChanged: false, detail: SUB_REASON.SAME_SHA, changedPaths: []};
  }
  if (!hasValidRepoAndShas(root, fromSha, toSha)) {
    return {changed: true, machineryChanged: false, detail: SUB_REASON.GIT_UNAVAILABLE};
  }
  const diff = memoizedDiff(root, fromSha, toSha, memo, git);
  if (!diff.ok) {
    return {changed: true, machineryChanged: false, detail: SUB_REASON.GIT_UNAVAILABLE};
  }
  const machineryHits = machineryTouches(diff.changedPaths);
  if (machineryHits.length > 0) {
    return {
      changed: true, machineryChanged: true, detail: SUB_REASON.PROOF_MACHINERY_CHANGED,
      changedPaths: diff.changedPaths, machineryHits,
    };
  }
  if (!isTestItemKind(itemKind)) return evaluateNonTestCurrency(params, diff.changedPaths);
  return evaluateTestDependencyDigest({
    root, fromSha, toSha, id, changedPaths: diff.changedPaths, memo, git,
  });
}

function resolveTriggerRecoveryDetail(obs) {
  if (obs.trigger === ATTEMPT_TRIGGER.LAB_FAILOVER) return SUB_REASON.LAB_FAILOVER;
  if (obs.trigger === ATTEMPT_TRIGGER.IN_RUN_RETRY || obs.attempt > 1) {
    return SUB_REASON.IN_RUN_RETRY;
  }
  if (obs.trigger === ATTEMPT_TRIGGER.CONTINUATION_AUTO ||
      obs.trigger === ATTEMPT_TRIGGER.CONTINUATION_EXPLICIT) {
    return SUB_REASON.CONTINUATION_RECOVERY;
  }
  return null;
}

function resolvePriorRecoveryDetail(prior) {
  if (prior?.verdict === EXECUTION_VERDICT.INTERRUPTED || prior?.complete !== true) {
    return SUB_REASON.RECOVERY_AFTER_INTERRUPTION;
  }
  if (prior?.verdict === EXECUTION_VERDICT.REFUSED) return SUB_REASON.RECOVERY_AFTER_REFUSAL;
  if (prior?.clean !== true) return SUB_REASON.RECOVERY_AFTER_DIRTY;
  return SUB_REASON.RECOVERY_AFTER_FAILURE;
}

function resolveRecoverySubReason(obs, history) {
  return resolveTriggerRecoveryDetail(obs) ?? resolvePriorRecoveryDetail(history.lastAttempt);
}

function classifyDuplicateSubReason(obs, lastPass) {
  if (obs.invocationId && lastPass.invocationId && obs.invocationId === lastPass.invocationId) {
    return SUB_REASON.SAME_INVOCATION_OVERLAP;
  }
  if (obs.sha && lastPass.sha && obs.sha === lastPass.sha) {
    return SUB_REASON.SAME_SHA_CROSS_SURFACE;
  }
  return SUB_REASON.CROSS_COMMIT_UNCHANGED_DEPS;
}

function isIndependentVerifierReproduction(obs, lastPass) {
  if (obs.surface !== EXECUTION_SURFACE.INDEPENDENT_REVIEW) return false;
  const currentActor = nonEmptyString(obs.verifier) ?? nonEmptyString(obs.actor);
  const priorActor = nonEmptyString(lastPass.verifier) ?? nonEmptyString(lastPass.actor);
  return Boolean(currentActor && (!priorActor || currentActor !== priorActor));
}

function evaluateCrossCommitDependency(obs, lastPass, context) {
  if (obs.sha === lastPass.sha) return {changed: false, detail: SUB_REASON.SAME_SHA};
  const evaluator = context.dependencyEvaluator ?? evaluateDependencyCurrency;
  return evaluator({
    root: context.root, fromSha: lastPass.sha, toSha: obs.sha,
    fromTree: lastPass.tree, toTree: obs.tree, itemKind: obs.itemKind, id: obs.id,
    memo: context.memo, git: context.git,
  });
}

function classifyAgainstPriorPass(obs, lastPass, context) {
  const dep = evaluateCrossCommitDependency(obs, lastPass, context);
  const differingDimensions = diffEnvironmentDimensions(lastPass, obs);
  if (dep.changed) {
    return {
      repeatClass: REPEAT_CLASS.REQUIRED_REVERIFICATION,
      subReason: dep.detail, differingDimensions: [], priorObservation: lastPass,
    };
  } else if (differingDimensions.length > 0) {
    return {
      repeatClass: REPEAT_CLASS.ENVIRONMENT_QUALIFICATION,
      subReason: SUB_REASON.ENVIRONMENT_CHANGED, differingDimensions, priorObservation: lastPass,
    };
  } else if (obs.force === true || obs.trigger === ATTEMPT_TRIGGER.FORCE) {
    return {
      repeatClass: REPEAT_CLASS.DELIBERATE_INDEPENDENT_REPRODUCTION,
      subReason: SUB_REASON.EXPLICIT_FORCE, differingDimensions: [], priorObservation: lastPass,
    };
  } else if (isIndependentVerifierReproduction(obs, lastPass)) {
    return {
      repeatClass: REPEAT_CLASS.DELIBERATE_INDEPENDENT_REPRODUCTION,
      subReason: SUB_REASON.INDEPENDENT_VERIFIER, differingDimensions: [],
      priorObservation: lastPass,
    };
  }
  return {
    repeatClass: REPEAT_CLASS.UNNECESSARY_DUPLICATE,
    subReason: classifyDuplicateSubReason(obs, lastPass),
    differingDimensions: [], priorObservation: lastPass,
  };
}

function needsRecoveryAttempt(obs, lastPass, lastAttempt) {
  const invalidated = lastPass !== null && lastAttempt !== null &&
    lastAttempt !== lastPass && isNonPassAttempt(lastAttempt);
  return isRecoveryTrigger(obs.trigger) || obs.attempt > 1 || !lastPass || invalidated;
}

function classifyExecutionRepeat(obs, history, context = {}) {
  const allAttempts = history?.allAttempts ?? [];
  const lastPass = history?.lastPass ?? null;
  const lastAttempt = history?.lastAttempt ?? null;
  if (allAttempts.length === 0) {
    return {
      repeatClass: REPEAT_CLASS.INITIAL, subReason: SUB_REASON.FIRST_EXECUTION,
      differingDimensions: [], priorObservation: null,
    };
  } else if (needsRecoveryAttempt(obs, lastPass, lastAttempt)) {
    return {
      repeatClass: REPEAT_CLASS.NECESSARY_RETRY,
      subReason: resolveRecoverySubReason(obs, history),
      differingDimensions: [], priorObservation: lastAttempt,
    };
  } else if (obs.clean !== true) {
    return {
      repeatClass: REPEAT_CLASS.REQUIRED_REVERIFICATION,
      subReason: SUB_REASON.DIRTY_WORKING_TREE,
      differingDimensions: [], priorObservation: lastPass,
    };
  }
  return classifyAgainstPriorPass(obs, lastPass, context);
}

// --- 5-Invariant Adversarial Auditor ---------------------------------------

function findOriginPass(claim, obsByKey) {
  const candidates = obsByKey.get(claim.itemKey) ?? [];
  return candidates.find((obs) => {
    if (claim.originRunId && obs.runId !== claim.originRunId) return false;
    if (claim.fromSha && obs.sha !== claim.fromSha) return false;
    return true;
  }) ?? null;
}

function auditCrossCommitReuse(claim, audit, context) {
  const evaluator = context.dependencyEvaluator ?? evaluateDependencyCurrency;
  const dep = evaluator({
    root: context.root, fromSha: claim.fromSha, toSha: claim.sha,
    fromTree: claim.fromTree, toTree: claim.tree, itemKind: claim.itemKind, id: claim.id,
    memo: context.memo, git: context.git,
  });
  if (dep.machineryChanged && claim.producerKind !== PREDECESSOR_PRODUCER_KIND) {
    audit.selfAdmittedProofMachinery.push({
      invocationId: claim.invocationId, sha: claim.sha, fromSha: claim.fromSha,
      itemKey: claim.itemKey, machineryHits: dep.machineryHits ?? [],
      detail: AUDIT_PROBLEM.SELF_ADMITTED_MACHINERY,
    });
    return false;
  }
  if (dep.changed) {
    audit.staleDependencyReuses.push({
      invocationId: claim.invocationId, sha: claim.sha, itemKey: claim.itemKey,
      fromSha: claim.fromSha, detail: dep.detail ?? AUDIT_PROBLEM.REUSE_STALE_DEPS,
    });
    return false;
  }
  if (claim.dependencyDigest && dep.digestTo && claim.dependencyDigest !== dep.digestTo) {
    audit.staleDependencyReuses.push({
      invocationId: claim.invocationId, sha: claim.sha, itemKey: claim.itemKey,
      fromSha: claim.fromSha, detail: AUDIT_PROBLEM.REUSE_DIGEST_MISMATCH,
    });
    return false;
  }
  return true;
}

function auditReuseClaim(claim, obsByKey, validReuses, audit, context) {
  const origin = findOriginPass(claim, obsByKey);
  if (!origin || !isQualifyingPass(origin)) {
    audit.invalidReuseClaims.push({
      invocationId: claim.invocationId, sha: claim.sha, itemKey: claim.itemKey,
      reuseMode: claim.reuseMode, fromSha: claim.fromSha,
      detail: origin ? AUDIT_PROBLEM.REUSE_NON_QUALIFYING : AUDIT_PROBLEM.REUSE_MISSING_ORIGIN,
    });
    return;
  }
  if (claim.fromSha && claim.sha && claim.fromSha !== claim.sha) {
    if (!auditCrossCommitReuse(claim, audit, context)) return;
  }
  validReuses.add(`${claim.invocationId}${FIELD_SEP}${claim.itemKey}`);
}

function auditPlannedObligations(rec, invObs, validReuses, audit) {
  const passKeys = new Set(invObs.filter(isQualifyingPass).map((obs) => obs.itemKey));
  const seenKeys = new Set(invObs.map((obs) => obs.itemKey));
  for (const file of rec.planned) {
    const itemKey = canonicalItemKey({itemKind: EXECUTION_ITEM_KIND.TEST_FILE, id: file});
    if (passKeys.has(itemKey) || validReuses.has(`${rec.invocationId}${FIELD_SEP}${itemKey}`)) {
      continue;
    }
    audit.unaccountedObligations.push({
      invocationId: rec.invocationId, sha: rec.sha, itemKey,
      detail: seenKeys.has(itemKey) ?
        AUDIT_PROBLEM.UNACCOUNTED_UNVERIFIED : AUDIT_PROBLEM.UNACCOUNTED_MISSING,
    });
  }
}

function auditReportMachinery(rec, audit) {
  const reused = Boolean(rec.deltaContinuation) || rec.reusedProofs.length > 0;
  if (rec.changedPaths.length === 0 || !reused || rec.producerKind === PREDECESSOR_PRODUCER_KIND) {
    return;
  }
  const hits = machineryTouches(rec.changedPaths);
  if (hits.length > 0) {
    audit.selfAdmittedProofMachinery.push({
      invocationId: rec.invocationId, sha: rec.sha,
      fromSha: rec.deltaContinuation?.fromSha ?? null, itemKey: null, machineryHits: hits,
      detail: AUDIT_PROBLEM.SELF_ADMITTED_MACHINERY,
    });
  }
}

function hasIncompleteRunOrObs(rec, invObs) {
  if (rec.superseded || rec.runs.some((run) => run?.complete !== true)) return true;
  return invObs.some((obs) => obs.verdict === EXECUTION_VERDICT.INTERRUPTED ||
    obs.verdict === EXECUTION_VERDICT.NOT_RUN || obs.superseded);
}

function auditReportRecord(rec, obsByInvocation, validReuses, audit) {
  const invObs = obsByInvocation.get(rec.invocationId) ?? [];
  auditPlannedObligations(rec, invObs, validReuses, audit);
  auditReportMachinery(rec, audit);
  if (rec.claimedGreen && hasIncompleteRunOrObs(rec, invObs)) {
    audit.interruptedClaimedGreen.push({
      invocationId: rec.invocationId, sha: rec.sha,
      runId: rec.runs.find((run) => run?.complete !== true)?.runId ?? null,
      detail: AUDIT_PROBLEM.INTERRUPTED_GREEN,
    });
  }
}

function indexObservations(observations) {
  const obsByKey = new Map();
  const obsByInvocation = new Map();
  for (const obs of observations) {
    const byK = obsByKey.get(obs.itemKey) ?? [];
    byK.push(obs);
    obsByKey.set(obs.itemKey, byK);
    const byI = obsByInvocation.get(obs.invocationId) ?? [];
    byI.push(obs);
    obsByInvocation.set(obs.invocationId, byI);
  }
  return {obsByKey, obsByInvocation};
}

function auditCensusInvariants(options = {}) {
  const observations = options.observations ?? [];
  const reuseClaims = options.reuseClaims ?? [];
  const reportRecords = options.reportRecords ?? [];
  const audit = {
    unaccountedObligations: [], invalidReuseClaims: [], staleDependencyReuses: [],
    selfAdmittedProofMachinery: [], interruptedClaimedGreen: [],
  };
  const {obsByKey, obsByInvocation} = indexObservations(observations);
  const validReuses = new Set();
  const ctx = {
    root: options.root ?? process.cwd(), memo: options.memo ?? createDependencyMemo(),
    git: options.git ?? spawnGit, dependencyEvaluator: options.dependencyEvaluator ?? null,
  };
  for (const claim of reuseClaims) auditReuseClaim(claim, obsByKey, validReuses, audit, ctx);
  for (const rec of reportRecords) auditReportRecord(rec, obsByInvocation, validReuses, audit);
  const violations = audit.unaccountedObligations.length + audit.invalidReuseClaims.length +
    audit.staleDependencyReuses.length + audit.selfAdmittedProofMachinery.length +
    audit.interruptedClaimedGreen.length;
  return {ok: violations === 0, ...audit};
}

export {
  AUDIT_PROBLEM, DIMENSION, SUB_REASON, auditCensusInvariants, classifyExecutionRepeat,
  diffEnvironmentDimensions, evaluateDependencyCurrency,
};
