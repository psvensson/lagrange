// Observation and report normalization helpers for scripts/execution-census/ingest.js.
// Maps execution reports, runs, direct audit/item events, and reuse claims into
// canonical census observations with explicit null durations (never fabricated 0).

import {settledResultsOf} from '../test-execution-continuation.js';
import {
  ATTEMPT_TRIGGER, EXECUTION_ITEM_KIND, EXECUTION_SURFACE, EXECUTION_VERDICT,
  PROOF_OBLIGATION, REUSE_MODE, RUNNER_KIND, envelopeFingerprint,
} from '../test-execution-sections.js';

const EXIT_SUCCESS = 0;
const CONTINUATION_EXPLICIT = 'explicit';
const INTERRUPTED_DEDUP_TAG = 'interrupted';
const UNKNOWN_LABEL = 'unknown';
const ITEM_KEY_SEP = ':';
const SUBTEST_KEY_SEP = '#';
const FIELD_SEP = '|';

const VALID_REUSE_MODES = Object.freeze(Object.values(REUSE_MODE));
const TEST_ITEM_KINDS = Object.freeze([
  EXECUTION_ITEM_KIND.TEST_FILE,
  EXECUTION_ITEM_KIND.TEST_SUBTEST,
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function firstNonEmpty(...values) {
  for (const value of values) {
    const trimmed = nonEmptyString(value);
    if (trimmed !== null) return trimmed;
  }
  return null;
}

function isTestItemKind(itemKind) {
  return TEST_ITEM_KINDS.includes(itemKind);
}

function canonicalItemKey({itemKind, id, subtestPattern = null}) {
  const resolvedKind = nonEmptyString(itemKind) ?? EXECUTION_ITEM_KIND.TEST_FILE;
  const item = nonEmptyString(id) ?? UNKNOWN_LABEL;
  const sub = nonEmptyString(subtestPattern);
  return sub ? `${resolvedKind}${ITEM_KEY_SEP}${item}${SUBTEST_KEY_SEP}${sub}` :
    `${resolvedKind}${ITEM_KEY_SEP}${item}`;
}

function isQualifyingPass(obs) {
  if (!obs || typeof obs !== 'object') return false;
  const passed = obs.verdict === EXECUTION_VERDICT.PASS ||
    obs.verdict === EXECUTION_VERDICT.RETRIED_PASS;
  if (!passed || obs.complete !== true || obs.superseded === true || obs.clean !== true) {
    return false;
  }
  return isTestItemKind(obs.itemKind) ? Number(obs.assertions) > 0 : true;
}

function isNonPassAttempt(obs) {
  if (!obs) return false;
  if (obs.verdict === EXECUTION_VERDICT.FAIL || obs.verdict === EXECUTION_VERDICT.INTERRUPTED ||
      obs.verdict === EXECUTION_VERDICT.REFUSED || obs.complete !== true ||
      obs.superseded === true || obs.clean !== true) {
    return true;
  }
  return isTestItemKind(obs.itemKind) && !(Number(obs.assertions) > 0);
}

function runnerMetaFromEnvelope(envelope, defaultRunner = RUNNER_KIND.LOCAL_CONTROLLER) {
  return {
    kind: nonEmptyString(envelope?.runnerKind) ?? defaultRunner,
    host: nonEmptyString(envelope?.host),
    platform: nonEmptyString(envelope?.platform),
    arch: nonEmptyString(envelope?.arch),
    node: nonEmptyString(envelope?.node),
  };
}

function cpuTotalMs(attempt) {
  const user = finiteNonNegative(attempt?.cpuUserMs);
  const sys = finiteNonNegative(attempt?.cpuSystemMs);
  return user === null && sys === null ? null : (user ?? 0) + (sys ?? 0);
}

function resolveAttemptVerdict(attempt, attemptNumber, hadEarlierFailure) {
  if (attempt?.ok === true && Number(attempt.assertions) > 0) {
    return attemptNumber > 1 && hadEarlierFailure ?
      EXECUTION_VERDICT.RETRIED_PASS : EXECUTION_VERDICT.PASS;
  }
  return EXECUTION_VERDICT.FAIL;
}

function resolveAttemptTrigger(attempt, attemptNumber, runTrigger) {
  return nonEmptyString(attempt?.trigger) ??
    (attemptNumber > 1 ? ATTEMPT_TRIGGER.IN_RUN_RETRY : runTrigger);
}

function addContinuationRounds(triggers, rounds) {
  if (!Array.isArray(rounds)) return;
  for (const round of rounds) {
    const trig = round?.trigger === CONTINUATION_EXPLICIT ?
      ATTEMPT_TRIGGER.CONTINUATION_EXPLICIT : ATTEMPT_TRIGGER.CONTINUATION_AUTO;
    for (const runId of Array.isArray(round?.runs) ? round.runs : []) triggers.set(runId, trig);
  }
}

function continuationTriggerMap(report) {
  const triggers = new Map();
  addContinuationRounds(triggers, report?.continuation?.rounds);
  addContinuationRounds(triggers, report?.deltaContinuation?.rounds);
  return triggers;
}

function nonEmptyArray(value) {
  return Array.isArray(value) && value.length > 0 ? value : null;
}

function obligationsForFile(file, run, defaultSurface) {
  const rec = run || {};
  const inv = rec.invocation || {};
  const mapped = nonEmptyArray(rec.obligationMap?.[file]) ??
    nonEmptyArray(inv.obligationMap?.[file]);
  if (mapped) return [...new Set(mapped)];
  const invObs = nonEmptyArray(inv.obligations);
  if (invObs) return [...invObs];
  return defaultSurface === EXECUTION_SURFACE.LOCAL_CORPUS ?
    [PROOF_OBLIGATION.FULL_CORPUS] : [PROOF_OBLIGATION.UNCLASSIFIED_DIRECT];
}

function resolveRunCheckout(run, ctx) {
  const checkout = isPlainObject(run.checkout) ? run.checkout : ctx.candidate;
  return {
    sha: firstNonEmpty(checkout?.head, checkout?.sha, ctx.sha),
    tree: firstNonEmpty(checkout?.tree, ctx.tree),
    clean: checkout?.clean === true && ctx.candidateClean !== false,
  };
}

function buildRunEnvelopeContext(run, ctx) {
  const invocation = isPlainObject(run.invocation) ? run.invocation : ctx.invocation;
  const inv = invocation || {};
  const envelope = isPlainObject(run.envelope) ? run.envelope : null;
  const defaultRunner = firstNonEmpty(run.runnerKind, inv.runnerKind, RUNNER_KIND.LOCAL_CONTROLLER);
  return {
    invocation, envelope, ...resolveRunCheckout(run, ctx),
    surface: firstNonEmpty(inv.surface, ctx.surface),
    invocationId: firstNonEmpty(inv.invocationId, ctx.invocationId, run.runId, ctx.source),
    runner: runnerMetaFromEnvelope(envelope, defaultRunner),
    envFp: envelope ? envelopeFingerprint(envelope) : null,
    runComplete: run.complete === true,
    runTrigger: ctx.runTriggers?.get(run.runId) ?? nonEmptyString(inv.trigger),
  };
}

function buildSettledAttemptObservation(att, attemptNum, verdict, {
  file, itemKey, obligations, run, meta, ctx,
}) {
  return {
    source: ctx.source,
    dedupKey: run.runId ? `${run.runId}${FIELD_SEP}${itemKey}${FIELD_SEP}${attemptNum}` : null,
    timestamp: firstNonEmpty(att?.startedAt, run.startedAt, ctx.timestamp),
    itemKind: EXECUTION_ITEM_KIND.TEST_FILE, id: file, subtestPattern: null, itemKey,
    sha: meta.sha, tree: meta.tree, clean: meta.clean, surface: meta.surface,
    invocationId: meta.invocationId, runId: nonEmptyString(run.runId),
    actor: nonEmptyString(meta.invocation?.actor),
    verifier: nonEmptyString(meta.invocation?.verifier),
    runner: meta.runner, envelope: meta.envelope, envFingerprint: meta.envFp,
    verdict, complete: meta.runComplete, superseded: ctx.superseded === true,
    assertions: Number(att?.assertions) || 0, attempt: attemptNum,
    trigger: resolveAttemptTrigger(att, attemptNum, meta.runTrigger),
    force: meta.invocation?.force === true,
    durationMs: finiteNonNegative(att?.durationMs ?? att?.elapsedMs),
    cpuMs: cpuTotalMs(att), obligations,
  };
}

function ingestRunSettledFile(result, run, meta, ctx, collector) {
  const hasAttempts = Array.isArray(result.attempts) && result.attempts.length > 0;
  const attempts = hasAttempts ?
    result.attempts : [{attempt: 1, ok: result.ok === true, assertions: result.assertions ?? 0}];
  const itemKey = canonicalItemKey({itemKind: EXECUTION_ITEM_KIND.TEST_FILE, id: result.file});
  const obligations = obligationsForFile(result.file, run, meta.surface);
  let hadFail = false;
  for (let idx = 0; idx < attempts.length; idx += 1) {
    const att = attempts[idx];
    const attemptNum = Number.isInteger(att?.attempt) ? att.attempt : idx + 1;
    const verdict = resolveAttemptVerdict(att, attemptNum, hadFail);
    if (verdict === EXECUTION_VERDICT.FAIL) hadFail = true;
    collector.addObservation(buildSettledAttemptObservation(att, attemptNum, verdict, {
      file: result.file, itemKey, obligations, run, meta, ctx,
    }));
  }
}

function ingestInterruptedPlannedFiles(run, settledFiles, meta, ctx, collector) {
  if (!Array.isArray(run.planned)) return;
  for (const file of run.planned) {
    if (settledFiles.has(file)) continue;
    const itemKey = canonicalItemKey({itemKind: EXECUTION_ITEM_KIND.TEST_FILE, id: file});
    collector.addObservation({
      source: ctx.source,
      dedupKey: run.runId ?
        `${run.runId}${FIELD_SEP}${itemKey}${FIELD_SEP}${INTERRUPTED_DEDUP_TAG}` : null,
      timestamp: firstNonEmpty(run.startedAt, ctx.timestamp),
      itemKind: EXECUTION_ITEM_KIND.TEST_FILE, id: file, subtestPattern: null, itemKey,
      sha: meta.sha, tree: meta.tree, clean: meta.clean, surface: meta.surface,
      invocationId: meta.invocationId, runId: nonEmptyString(run.runId),
      actor: nonEmptyString(meta.invocation?.actor),
      verifier: nonEmptyString(meta.invocation?.verifier),
      runner: meta.runner, envelope: meta.envelope, envFingerprint: meta.envFp,
      verdict: EXECUTION_VERDICT.INTERRUPTED, complete: false,
      superseded: ctx.superseded === true, assertions: 0, attempt: 1,
      trigger: meta.runTrigger, force: meta.invocation?.force === true,
      durationMs: null, cpuMs: null, obligations: obligationsForFile(file, run, meta.surface),
    });
  }
}

function ingestRunObject(run, ctx, collector) {
  if (!isPlainObject(run)) return;
  const meta = buildRunEnvelopeContext(run, ctx);
  const wallMs = finiteNonNegative(run.durationMs ?? run.elapsedMs);
  if (wallMs !== null) collector.recordInvocationWall(meta.invocationId, wallMs);
  const settledFiles = new Set();
  for (const result of settledResultsOf(run)) {
    if (!nonEmptyString(result?.file)) continue;
    settledFiles.add(result.file);
    ingestRunSettledFile(result, run, meta, ctx, collector);
  }
  if (!meta.runComplete) ingestInterruptedPlannedFiles(run, settledFiles, meta, ctx, collector);
}

function ingestDeltaReusedFiles(report, runCtx, producer, collector) {
  for (const reused of report.deltaContinuation?.reusedFiles ?? []) {
    collector.reuseClaims.push({
      source: runCtx.source, sha: runCtx.sha, tree: runCtx.tree, surface: runCtx.surface,
      invocationId: runCtx.invocationId,
      itemKey: canonicalItemKey({itemKind: EXECUTION_ITEM_KIND.TEST_FILE, id: reused.file}),
      itemKind: EXECUTION_ITEM_KIND.TEST_FILE, id: reused.file,
      reuseMode: REUSE_MODE.DELTA_CONTINUATION, fromSha: nonEmptyString(reused.fromSha),
      fromTree: nonEmptyString(reused.fromTree), originRunId: nonEmptyString(reused.runId),
      dependencyDigest: nonEmptyString(reused.dependencyDigest), producerKind: producer,
      obligation: PROOF_OBLIGATION.INCREMENTAL_AFFECTED,
    });
  }
}

function buildReusedProofClaim(proof, runCtx, producer) {
  const rec = proof || {};
  const inferred = rec.ancestorSha ?
    REUSE_MODE.INCREMENTAL_ANCESTOR_CORPUS : REUSE_MODE.EXACT_SHA_RECEIPT;
  const mode = nonEmptyString(rec.reuseMode) ?? inferred;
  const id = nonEmptyString(rec.proofId) ?? UNKNOWN_LABEL;
  return {
    source: runCtx.source, sha: runCtx.sha, tree: runCtx.tree, surface: runCtx.surface,
    invocationId: runCtx.invocationId,
    itemKey: canonicalItemKey({itemKind: EXECUTION_ITEM_KIND.MANIFEST_COMMAND, id}),
    itemKind: EXECUTION_ITEM_KIND.MANIFEST_COMMAND, id,
    reuseMode: VALID_REUSE_MODES.includes(mode) ? mode : REUSE_MODE.EXACT_SHA_RECEIPT,
    fromSha: firstNonEmpty(rec.ancestorSha, rec.subjectSha, runCtx.sha),
    fromTree: null, originRunId: null, dependencyDigest: null, producerKind: producer,
    obligation: PROOF_OBLIGATION.FULL_CORPUS,
    proofId: nonEmptyString(rec.proofId), objectSha: nonEmptyString(rec.objectSha),
  };
}

function ingestReusedProofClaims(report, runCtx, producer, collector) {
  for (const proof of Array.isArray(report.reusedProofs) ? report.reusedProofs : []) {
    collector.reuseClaims.push(buildReusedProofClaim(proof, runCtx, producer));
  }
}

function ingestReportReuses(report, runCtx, collector) {
  const producer = nonEmptyString(report.producer?.kind);
  ingestDeltaReusedFiles(report, runCtx, producer, collector);
  ingestReusedProofClaims(report, runCtx, producer, collector);
}

function resolveDirectItemClean(item, ctx) {
  if (item.clean !== undefined) return item.clean === true;
  return item.checkout ? item.checkout.clean === true : ctx.candidateClean === true;
}

function resolveDirectItemObligations(item) {
  if (Array.isArray(item.obligations) && item.obligations.length > 0) return item.obligations;
  return [nonEmptyString(item.obligation) ?? PROOF_OBLIGATION.STATIC_AUDIT];
}

function resolveDirectItemIdentity(item, ctx) {
  const itemKind = firstNonEmpty(
    item.itemKind, ctx.defaultItemKind, EXECUTION_ITEM_KIND.STATIC_AUDIT);
  const id = firstNonEmpty(item.id, item.file, UNKNOWN_LABEL);
  const subtestPattern = nonEmptyString(item.subtestPattern);
  const itemKey = canonicalItemKey({itemKind, id, subtestPattern});
  const invocation = isPlainObject(item.invocation) ? item.invocation : ctx.invocation;
  const surface = firstNonEmpty(item.surface, invocation?.surface, ctx.surface);
  const invocationId = firstNonEmpty(
    item.invocationId, invocation?.invocationId, ctx.invocationId, ctx.source);
  const timestamp = firstNonEmpty(item.startedAt, item.recordedAt, ctx.timestamp);
  const dedupKey = item.dedupKey ??
    (timestamp ? `${invocationId}${FIELD_SEP}${itemKey}${FIELD_SEP}${timestamp}` : null);
  return {itemKind, id, subtestPattern, itemKey, invocation, surface, invocationId, timestamp,
    dedupKey};
}

function resolveDirectItemRunner(item, inv) {
  const envelope = isPlainObject(item.envelope) ? item.envelope : null;
  const defaultRunner = firstNonEmpty(
    item.runnerKind, inv.runnerKind, RUNNER_KIND.LOCAL_CONTROLLER);
  return {
    envelope,
    runner: runnerMetaFromEnvelope(envelope, defaultRunner),
    envFingerprint: nonEmptyString(item.envFingerprint) ??
      (envelope ? envelopeFingerprint(envelope) : null),
  };
}

function resolveDirectItemFields(item, inv) {
  const verdict = nonEmptyString(item.verdict) ??
    (item.ok === true ? EXECUTION_VERDICT.PASS : EXECUTION_VERDICT.FAIL);
  return {
    verdict, complete: item.complete !== false, superseded: item.superseded === true,
    assertions: item.assertions !== undefined ? Number(item.assertions) || 0 : null,
    attempt: Number.isInteger(item.attempt) ? item.attempt : 1,
    trigger: firstNonEmpty(item.trigger, inv.trigger),
    force: item.force === true || inv.force === true,
    durationMs: finiteNonNegative(item.durationMs ?? item.elapsedMs), cpuMs: cpuTotalMs(item),
    obligations: resolveDirectItemObligations(item),
  };
}

function ingestDirectItem(item, ctx, collector) {
  if (!isPlainObject(item)) return;
  const meta = resolveDirectItemIdentity(item, ctx);
  const inv = meta.invocation || {};
  const checkout = item.checkout || {};
  collector.addObservation({
    source: ctx.source, dedupKey: meta.dedupKey, timestamp: meta.timestamp,
    itemKind: meta.itemKind, id: meta.id, subtestPattern: meta.subtestPattern,
    itemKey: meta.itemKey,
    sha: firstNonEmpty(item.sha, checkout.head, ctx.sha),
    tree: firstNonEmpty(item.tree, checkout.tree, ctx.tree),
    clean: resolveDirectItemClean(item, ctx), surface: meta.surface,
    invocationId: meta.invocationId, runId: nonEmptyString(item.runId),
    actor: firstNonEmpty(item.actor, inv.actor),
    verifier: firstNonEmpty(item.verifier, inv.verifier),
    ...resolveDirectItemRunner(item, inv),
    ...resolveDirectItemFields(item, inv),
  });
}

function ingestReuseClaim(claim, ctx, collector) {
  if (!isPlainObject(claim)) return;
  const itemKind = nonEmptyString(claim.itemKind) ?? EXECUTION_ITEM_KIND.TEST_FILE;
  const id = firstNonEmpty(claim.id, claim.file, UNKNOWN_LABEL);
  const subtestPattern = nonEmptyString(claim.subtestPattern);
  collector.reuseClaims.push({
    source: ctx.source,
    sha: firstNonEmpty(claim.sha, claim.checkout?.head, ctx.sha),
    tree: firstNonEmpty(claim.tree, claim.checkout?.tree, ctx.tree),
    surface: firstNonEmpty(claim.surface, claim.invocation?.surface, ctx.surface),
    invocationId: firstNonEmpty(
      claim.invocationId, claim.invocation?.invocationId, ctx.invocationId, ctx.source),
    itemKey: nonEmptyString(claim.itemKey) ?? canonicalItemKey({itemKind, id, subtestPattern}),
    itemKind, id,
    reuseMode: nonEmptyString(claim.reuseMode) ?? REUSE_MODE.EXACT_SHA_RECEIPT,
    fromSha: nonEmptyString(claim.fromSha), fromTree: nonEmptyString(claim.fromTree),
    originRunId: firstNonEmpty(claim.originRunId, claim.runId),
    dependencyDigest: nonEmptyString(claim.dependencyDigest),
    producerKind: nonEmptyString(claim.producerKind),
    obligation: nonEmptyString(claim.obligation) ?? PROOF_OBLIGATION.UNCLASSIFIED_DIRECT,
  });
}

function resolveReportChangedPaths(report) {
  if (Array.isArray(report.deltaContinuation?.changedPaths)) {
    return report.deltaContinuation.changedPaths;
  }
  return Array.isArray(report.changedPaths) ? report.changedPaths : [];
}

function isReportClaimedGreen(report, ctx) {
  if (ctx.claimedGreen !== undefined) return ctx.claimedGreen;
  const commandsOk = Array.isArray(report.commands) && report.commands.length > 0 &&
    report.commands.every((cmd) => cmd?.exitStatus === EXIT_SUCCESS);
  return commandsOk && report.runs.every((run) => run?.exitStatus === EXIT_SUCCESS);
}

function ingestReportExtras(report, runCtx, collector) {
  for (const audit of Array.isArray(report.audits) ? report.audits : []) {
    ingestDirectItem(audit, {...runCtx, defaultItemKind: EXECUTION_ITEM_KIND.STATIC_AUDIT},
      collector);
  }
  for (const claim of Array.isArray(report.reuses) ? report.reuses : []) {
    ingestReuseClaim(claim, runCtx, collector);
  }
}

function buildExecutionReportRecord(report, ctx, {sha, tree, surface, invocationId}) {
  return {
    source: ctx.source, sha, tree, surface, invocationId,
    claimedGreen: isReportClaimedGreen(report, ctx),
    superseded: ctx.superseded === true, producerKind: nonEmptyString(report.producer?.kind),
    planned: Array.isArray(report.planned) ? [...report.planned] : [], runs: report.runs,
    changedPaths: resolveReportChangedPaths(report),
    deltaContinuation: report.deltaContinuation ?? null,
    reusedProofs: Array.isArray(report.reusedProofs) ? report.reusedProofs : [],
  };
}

function ingestExecutionReportObject(report, ctx, collector) {
  if (!isPlainObject(report) || !Array.isArray(report.runs)) return;
  const invocation = isPlainObject(report.invocation) ? report.invocation : ctx.invocation;
  const inv = invocation || {};
  const cand = report.candidate || {};
  const surface = firstNonEmpty(inv.surface, ctx.surface);
  const invocationId = firstNonEmpty(inv.invocationId, ctx.invocationId, ctx.source);
  const sha = firstNonEmpty(cand.sha, ctx.sha);
  const tree = firstNonEmpty(cand.tree, ctx.tree);
  const reportWall = finiteNonNegative(report.timing?.durationMs);
  if (reportWall !== null) collector.recordInvocationWall(invocationId, reportWall);
  collector.reportRecords.push(buildExecutionReportRecord(
    report, ctx, {sha, tree, surface, invocationId}));
  const runCtx = {
    source: ctx.source, invocation, surface, invocationId, sha, tree,
    candidate: report.candidate, candidateClean: cand.clean,
    superseded: ctx.superseded === true, timestamp: ctx.timestamp,
    runTriggers: continuationTriggerMap(report),
  };
  for (const run of report.runs) ingestRunObject(run, runCtx, collector);
  ingestReportReuses(report, runCtx, collector);
  ingestReportExtras(report, runCtx, collector);
}

export {
  canonicalItemKey, finiteNonNegative, firstNonEmpty, ingestDirectItem,
  ingestExecutionReportObject, ingestReuseClaim, ingestRunObject, isNonPassAttempt,
  isPlainObject, isQualifyingPass, isTestItemKind, nonEmptyString, runnerMetaFromEnvelope,
};
