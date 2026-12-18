// Independently derived semantic invocation plan and identity verification
// owner for test execution reports, continuation, and CI summaries.
// Leaf module: Node built-ins only (`node:crypto`), strictly acyclic and bare-CI safe.

import {createHash} from 'node:crypto';

const DIGEST_ALGORITHM = 'sha256';
const DIGEST_ENCODING = 'hex';
const DEFAULT_STAGE = 'test';
const DEFAULT_PURPOSE = 'verification';
const DEFAULT_RUN_ID = 'run';
const BACKSLASH = '\\';
const FORWARD_SLASH = '/';
const EQUALS_SIGN = '=';
const FLAG_PREFIX = '-';
const ARG_TERMINATOR = '--';
const SPACE = ' ';
const FIELD_SEPARATOR = ', ';
const DIGEST_MISMATCH_TEXT = 'invocationId digest mismatch';
const INVOCATION_IDENTITY_VERSION = 2;
const LEGACY_INVOCATION_IDENTITY_VERSION = 1;
const INVOCATION_PLAN_LEVEL = Object.freeze({
  INVOCATION: 'invocation-level',
  HISTORICAL_FILE: 'historical-file-level',
});

const SCHEDULING_VALUE_FLAGS = new Set([
  '--jobs', '-j', '--timeout', '--timeout-ms', '--lane', '--shard', '--shards',
  '--worker', '--workers', '--concurrency', '--reporter', '--output', '--results',
  '--sections', '--report', '--base-sha', '--sha', '--host', '--on',
  '--max-failures', '--retry-failed-once',
]);
const SCHEDULING_BOOL_FLAGS = new Set([
  '--stdin', '--split', '--bail', '--verbose', '--quiet', '--silent',
  '--no-color', '--color', '--parallel', '--serial', '--retry-failed-once',
]);
const SEMANTIC_FIELD_FLAGS = Object.freeze({
  SEED: '--seed',
  STAGE: '--stage',
  PURPOSE: '--purpose',
  REPETITION: '--repetition',
});
const TEST_PATH_ARG_PATTERN = /^(?:test\/|scripts\/).+\.[cm]?js$|\.test\.[cm]?js$/u;

function normalizePosixPath(file) {
  return String(file || '').replaceAll(BACKSLASH, FORWARD_SLASH);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

function positiveRepetition(repetition) {
  const numeric = Number(repetition);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : 1;
}

function nonEmptyStringOr(value, fallback) {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function normalizeSeedValue(seed) {
  if (seed === null || seed === undefined) return null;
  const text = String(seed).trim();
  return text.length > 0 ? text : null;
}

function splitFlagToken(token) {
  const eq = token.indexOf(EQUALS_SIGN);
  if (eq <= 0) return {flag: token, value: null, hasInline: false};
  return {flag: token.slice(0, eq), value: token.slice(eq + 1), hasInline: true};
}

function isBatchTestPathArg(token) {
  return !token.startsWith(FLAG_PREFIX) && TEST_PATH_ARG_PATTERN.test(normalizePosixPath(token));
}

function consumeFlagValue(tokens, index, parsed) {
  if (parsed.hasInline) return {value: parsed.value, nextIndex: index};
  const next = tokens[index + 1];
  if (next !== undefined && !String(next).startsWith(FLAG_PREFIX)) {
    return {value: String(next), nextIndex: index + 1};
  }
  return {value: null, nextIndex: index};
}

function arraysEqual(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function extractSemanticFieldToken(tokens, index, parsed, extracted) {
  if (parsed.flag === SEMANTIC_FIELD_FLAGS.SEED) {
    const consumed = consumeFlagValue(tokens, index, parsed);
    extracted.seed = normalizeSeedValue(consumed.value);
    return consumed.nextIndex;
  }
  if (parsed.flag === SEMANTIC_FIELD_FLAGS.STAGE) {
    const consumed = consumeFlagValue(tokens, index, parsed);
    extracted.stage = nonEmptyStringOr(consumed.value, null);
    return consumed.nextIndex;
  }
  if (parsed.flag === SEMANTIC_FIELD_FLAGS.PURPOSE) {
    const consumed = consumeFlagValue(tokens, index, parsed);
    extracted.purpose = nonEmptyStringOr(consumed.value, null);
    return consumed.nextIndex;
  }
  if (parsed.flag === SEMANTIC_FIELD_FLAGS.REPETITION) {
    const consumed = consumeFlagValue(tokens, index, parsed);
    extracted.repetition = consumed.value !== null ? positiveRepetition(consumed.value) : null;
    return consumed.nextIndex;
  }
  return -1;
}

function extractSemanticInvocationFromArgv(argv) {
  const tokens = listOf(argv).map(String);
  const extracted = {stage: null, purpose: null, seed: null, repetition: null};
  const semantic = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === ARG_TERMINATOR || isBatchTestPathArg(token)) continue;
    const parsed = splitFlagToken(token);
    if (SCHEDULING_VALUE_FLAGS.has(parsed.flag)) {
      if (!parsed.hasInline && tokens[index + 1] !== undefined &&
          !tokens[index + 1].startsWith(FLAG_PREFIX)) {
        index += 1;
      }
      continue;
    }
    if (SCHEDULING_BOOL_FLAGS.has(parsed.flag)) continue;
    const semanticNext = extractSemanticFieldToken(tokens, index, parsed, extracted);
    if (semanticNext >= 0) {
      index = semanticNext;
      continue;
    }
    if (token.startsWith(FLAG_PREFIX) && !parsed.hasInline && tokens[index + 1] !== undefined &&
        !tokens[index + 1].startsWith(FLAG_PREFIX) && !isBatchTestPathArg(tokens[index + 1])) {
      semantic.push(`${token}=${tokens[index + 1]}`);
      index += 1;
      continue;
    }
    semantic.push(token);
  }
  semantic.sort();
  return {...extracted, parameters: semantic};
}

export function buildInvocationIdentity({
  candidateSha = null, stage = undefined, file, parameters = [],
  seed = undefined, repetition = undefined, purpose = undefined,
} = {}) {
  const fromParams = extractSemanticInvocationFromArgv(parameters);
  const resolvedStage = stage !== undefined && stage !== null ?
    nonEmptyStringOr(String(stage), DEFAULT_STAGE) : (fromParams.stage ?? DEFAULT_STAGE);
  const resolvedPurpose = purpose !== undefined && purpose !== null ?
    nonEmptyStringOr(String(purpose), DEFAULT_PURPOSE) : (fromParams.purpose ?? DEFAULT_PURPOSE);
  const resolvedSeed = seed !== undefined ? normalizeSeedValue(seed) : fromParams.seed;
  const resolvedRepetition = repetition !== undefined && repetition !== null ?
    positiveRepetition(repetition) : (fromParams.repetition ?? 1);
  const normalized = {
    candidateSha: candidateSha ?? null, stage: resolvedStage, file: normalizePosixPath(file),
    parameters: fromParams.parameters, seed: resolvedSeed,
    repetition: resolvedRepetition, purpose: resolvedPurpose,
  };
  const invocationId = createHash(DIGEST_ALGORITHM)
    .update(JSON.stringify(normalized)).digest(DIGEST_ENCODING);
  return Object.freeze({invocationId, identityVersion: INVOCATION_IDENTITY_VERSION, ...normalized});
}

/**
 * Extract the semantic invocation context carried by a recorded runner section.
 * Excludes scheduling flags and unrelated batch test file names.
 * @param {Object} run
 * @return {{stage: string, purpose: string, seed: string|null,
 *   repetition: number, parameters: string[]}}
 */
export function extractRunInvocationContext(run) {
  const parsed = extractSemanticInvocationFromArgv(run?.argv);
  const explicit = isPlainObject(run?.invocationContext) ? run.invocationContext : {};
  return {
    stage: nonEmptyStringOr(explicit.stage, parsed.stage ?? DEFAULT_STAGE),
    purpose: nonEmptyStringOr(explicit.purpose, parsed.purpose ?? DEFAULT_PURPOSE),
    seed: explicit.seed !== undefined ? normalizeSeedValue(explicit.seed) : parsed.seed,
    repetition: Number.isSafeInteger(explicit.repetition) && explicit.repetition > 0 ?
      explicit.repetition :
      (parsed.repetition ?? 1),
    parameters: Array.isArray(explicit.parameters) ?
      extractSemanticInvocationFromArgv(explicit.parameters).parameters :
      parsed.parameters,
  };
}

/**
 * Normalize one planned entry (plain file path string or structured invocation
 * descriptor) into a canonical invocation identity bound to `sha`.
 * @param {string|Object} entry
 * @param {{sha?: string|null, context?: Object|null}} [options]
 * @return {Object|null}
 */
export function normalizePlannedInvocation(entry, {sha = null, context = null} = {}) {
  if (typeof entry === 'string' && entry.trim().length > 0) {
    return buildInvocationIdentity({
      candidateSha: sha,
      file: entry,
      stage: context?.stage ?? DEFAULT_STAGE,
      purpose: context?.purpose ?? DEFAULT_PURPOSE,
      seed: context?.seed ?? null,
      repetition: context?.repetition ?? 1,
      parameters: context?.parameters ?? [],
    });
  }
  if (isPlainObject(entry) && typeof entry.file === 'string' && entry.file.trim().length > 0) {
    return buildInvocationIdentity({
      candidateSha: entry.candidateSha ?? sha,
      file: entry.file,
      stage: entry.stage ?? context?.stage ?? DEFAULT_STAGE,
      purpose: entry.purpose ?? context?.purpose ?? DEFAULT_PURPOSE,
      seed: entry.seed !== undefined ? entry.seed : (context?.seed ?? null),
      repetition: entry.repetition ?? context?.repetition ?? 1,
      parameters: entry.parameters ?? context?.parameters ?? [],
    });
  }
  return null;
}

/**
 * Format a compact human-readable label for an invocation obligation.
 * Preserves bare file path for default single-pass invocations while
 * disambiguating non-default stage, purpose, seed, repetition, or parameters.
 * @param {Object} identity
 * @return {string}
 */
export function formatInvocationLabel(identity) {
  if (!identity) return '';
  const qualifiers = [];
  if (identity.stage !== DEFAULT_STAGE) qualifiers.push(`stage=${identity.stage}`);
  if (identity.purpose !== DEFAULT_PURPOSE) qualifiers.push(`purpose=${identity.purpose}`);
  if (identity.seed !== null) qualifiers.push(`seed=${identity.seed}`);
  if (identity.repetition > 1) qualifiers.push(`repetition=${identity.repetition}`);
  if (identity.parameters.length > 0) {
    qualifiers.push(`params=${identity.parameters.join(SPACE)}`);
  }
  return qualifiers.length === 0 ?
    identity.file :
    `${identity.file} [${qualifiers.join(FIELD_SEPARATOR)}]`;
}

function computeLegacyV1InvocationDigest(carried) {
  const rawNormalized = {
    candidateSha: carried.candidateSha ?? null,
    stage: nonEmptyStringOr(String(carried.stage || ''), DEFAULT_STAGE),
    file: normalizePosixPath(carried.file ?? ''),
    parameters: Array.isArray(carried.parameters) ? carried.parameters.map(String) : [],
    seed: carried.seed ?? null,
    repetition: positiveRepetition(carried.repetition),
    purpose: nonEmptyStringOr(String(carried.purpose || ''), DEFAULT_PURPOSE),
  };
  return createHash(DIGEST_ALGORITHM)
    .update(JSON.stringify(rawNormalized))
    .digest(DIGEST_ENCODING);
}

function resolveIdentityVersionCompatibility(carried, recomputed) {
  const version = carried.identityVersion;
  if (version === INVOCATION_IDENTITY_VERSION) {
    const rawParams = Array.isArray(carried.parameters) ? carried.parameters.map(String) : [];
    const digestOk = typeof carried.invocationId === 'string' &&
      carried.invocationId === recomputed.invocationId &&
      arraysEqual(rawParams, recomputed.parameters);
    return {version: INVOCATION_IDENTITY_VERSION, unsupported: false, digestOk};
  }
  if (version === undefined) {
    const digestMatchesV2 = typeof carried.invocationId === 'string' &&
      carried.invocationId === recomputed.invocationId;
    const digestMatchesV1 = typeof carried.invocationId === 'string' &&
      carried.invocationId === computeLegacyV1InvocationDigest(carried);
    return {
      version: digestMatchesV2 ? INVOCATION_IDENTITY_VERSION : LEGACY_INVOCATION_IDENTITY_VERSION,
      unsupported: false,
      digestOk: digestMatchesV2 || digestMatchesV1,
    };
  }
  return {version, unsupported: true, digestOk: false};
}

function collectIdentityMismatches(carried, recomputed, expected) {
  const mismatches = [];
  const compat = resolveIdentityVersionCompatibility(carried, recomputed);
  if (compat.unsupported) {
    mismatches.push(`unsupported identityVersion=${String(compat.version)}`);
  } else if (!compat.digestOk) {
    mismatches.push(DIGEST_MISMATCH_TEXT);
  }
  if (expected.sha && recomputed.candidateSha !== expected.sha) {
    mismatches.push(`candidateSha=${recomputed.candidateSha} != ${expected.sha}`);
  }
  if (recomputed.file !== expected.file) {
    mismatches.push(`file=${recomputed.file} != ${expected.file}`);
  }
  if (recomputed.stage !== expected.runContext.stage) {
    mismatches.push(`stage=${recomputed.stage} != ${expected.runContext.stage}`);
  }
  if (recomputed.purpose !== expected.runContext.purpose) {
    mismatches.push(`purpose=${recomputed.purpose} != ${expected.runContext.purpose}`);
  }
  if (recomputed.seed !== expected.runContext.seed) {
    mismatches.push(`seed=${recomputed.seed} != ${expected.runContext.seed}`);
  }
  if (recomputed.repetition !== expected.runContext.repetition) {
    mismatches.push(`repetition=${recomputed.repetition} != ${expected.runContext.repetition}`);
  }
  if (!arraysEqual(recomputed.parameters, expected.runContext.parameters)) {
    mismatches.push(
      `parameters=${JSON.stringify(recomputed.parameters)} != ` +
      `${JSON.stringify(expected.runContext.parameters)}`,
    );
  }
  return mismatches;
}

/**
 * Validate a recorded per-file result's `invocation` identity against the
 * subject candidate SHA, result file, recomputed digest, and the containing
 * run's semantic invocation context. Historical file-level results without an
 * `invocation` field remain readable and are explicitly labelled.
 * @param {Object} result
 * @param {{sha: string|null, runContext: Object, runId?: string,
 *   mismatchCode: string}} options
 * @return {{identity: Object, historicalFileLevel: boolean, problems: Array<Object>}}
 */
export function verifyResultInvocationIdentity(result, {
  sha, runContext, runId = DEFAULT_RUN_ID, mismatchCode,
}) {
  const file = normalizePosixPath(result?.file);
  const derived = buildInvocationIdentity({
    candidateSha: sha,
    file,
    stage: runContext.stage,
    purpose: runContext.purpose,
    seed: runContext.seed,
    repetition: runContext.repetition,
    parameters: runContext.parameters,
  });
  const carried = result?.invocation;
  if (carried === undefined || carried === null) {
    return {identity: derived, historicalFileLevel: true, problems: []};
  }
  if (!isPlainObject(carried)) {
    return {
      identity: derived,
      historicalFileLevel: false,
      problems: [{code: mismatchCode, detail: `${runId}:${file} invocation is not an object`}],
    };
  }
  const recomputed = buildInvocationIdentity({
    candidateSha: carried.candidateSha ?? null,
    stage: carried.stage,
    file: carried.file ?? '',
    parameters: carried.parameters ?? [],
    seed: carried.seed ?? null,
    repetition: carried.repetition,
    purpose: carried.purpose,
  });
  const mismatches = collectIdentityMismatches(carried, recomputed, {sha, file, runContext});
  const problems = mismatches.length === 0 ? [] : [{
    code: mismatchCode,
    detail: `${runId}:${file} (${mismatches.join(FIELD_SEPARATOR)})`,
  }];
  return {identity: derived, historicalFileLevel: false, problems};
}

function collectRunPlannedInvocationsByFile(runs, sha) {
  const byFile = new Map();
  const seenIds = new Set();
  for (const run of listOf(runs)) {
    const context = extractRunInvocationContext(run);
    for (const entry of listOf(run?.planned)) {
      const identity = normalizePlannedInvocation(entry, {sha, context});
      if (!identity || seenIds.has(identity.invocationId)) continue;
      seenIds.add(identity.invocationId);
      const list = byFile.get(identity.file) || [];
      list.push(identity);
      byFile.set(identity.file, list);
    }
  }
  return byFile;
}

function countPlannedFileSlots(entries) {
  const counts = new Map();
  for (const entry of listOf(entries)) {
    if (typeof entry !== 'string' || entry.trim().length === 0) continue;
    const file = normalizePosixPath(entry);
    counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  return counts;
}

function addObligationIfNew(obligations, byId, identity, origin) {
  if (!identity) return;
  const existing = byId.get(identity.invocationId);
  if (existing) {
    existing.required = existing.required || origin.required;
    existing.planned = existing.planned || origin.planned;
    return;
  }
  const record = {identity, required: Boolean(origin.required), planned: Boolean(origin.planned)};
  byId.set(identity.invocationId, record);
  obligations.push(record);
}

function appendStructuredPlanEntries(entries, sha, obligations, byId, origin) {
  for (const entry of listOf(entries)) {
    if (typeof entry === 'string') continue;
    const identity = normalizePlannedInvocation(entry, {sha});
    addObligationIfNew(obligations, byId, identity, origin);
  }
}

function appendStringSlotsForFile(file, slotCount, runInvocations, sha, obligations, byId, origin) {
  const candidates = listOf(runInvocations.get(file));
  const used = new Set();
  const take = Math.min(slotCount, candidates.length);
  for (let index = 0; index < take; index += 1) {
    addObligationIfNew(obligations, byId, candidates[index], origin);
    used.add(candidates[index].invocationId);
  }
  let nextRepetition = 1;
  for (let remaining = slotCount - take; remaining > 0; remaining -= 1) {
    let candidate = null;
    while (candidate === null || used.has(candidate.invocationId)) {
      candidate = buildInvocationIdentity({
        candidateSha: sha, file, repetition: nextRepetition,
      });
      nextRepetition += 1;
    }
    addObligationIfNew(obligations, byId, candidate, origin);
    used.add(candidate.invocationId);
  }
}

function appendRemainingStartedRuns(runInvocations, allFiles, obligations, byId) {
  for (const [file, list] of runInvocations.entries()) {
    if (allFiles.has(file)) continue;
    for (const identity of list) {
      addObligationIfNew(obligations, byId, identity, {planned: false, required: false});
    }
  }
}

/**
 * Independently derive the required semantic invocation plan from planned
 * obligations, externally required files/invocations, and started runs.
 * Preserves multi-seed / multi-purpose / multi-repetition multiplicity while
 * coalescing explicitly equivalent re-batched invocations onto one identity.
 * @param {{report: Object, sha: string|null, requiredFiles?: Array<string|Object>,
 *   requiredInvocations?: Array<Object>, includeStartedRuns?: boolean}} input
 * @return {{obligations: Array<{identity: Object, required: boolean, planned: boolean}>,
 *   plannedCount: number, plannedIds: Set<string>, level: string}}
 */
export function deriveIndependentInvocationPlan({
  report,
  sha,
  requiredFiles = [],
  requiredInvocations = [],
  includeStartedRuns = true,
}) {
  const obligations = [];
  const byId = new Map();
  const runInvocations = collectRunPlannedInvocationsByFile(report?.runs, sha);

  appendStructuredPlanEntries(report?.planned, sha, obligations, byId,
    {planned: true, required: false});
  appendStructuredPlanEntries(report?.plannedInvocations, sha, obligations, byId,
    {planned: true, required: false});
  appendStructuredPlanEntries(requiredFiles, sha, obligations, byId,
    {planned: false, required: true});
  appendStructuredPlanEntries(requiredInvocations, sha, obligations, byId,
    {planned: false, required: true});

  const plannedCounts = countPlannedFileSlots(report?.planned);
  const requiredCounts = countPlannedFileSlots(requiredFiles);
  const allFiles = new Set([...plannedCounts.keys(), ...requiredCounts.keys()]);
  for (const file of [...allFiles].sort()) {
    const pCount = plannedCounts.get(file) ?? 0;
    const rCount = requiredCounts.get(file) ?? 0;
    const totalSlots = Math.max(pCount, rCount);
    const candidates = listOf(runInvocations.get(file));
    if (pCount > 0) {
      appendStringSlotsForFile(file, pCount, runInvocations, sha, obligations, byId,
        {planned: true, required: rCount > 0});
    }
    if (rCount > pCount) {
      appendStringSlotsForFile(file, totalSlots, runInvocations, sha, obligations, byId,
        {planned: false, required: true});
    }
    if (includeStartedRuns && candidates.length > totalSlots) {
      for (let index = totalSlots; index < candidates.length; index += 1) {
        addObligationIfNew(obligations, byId, candidates[index],
          {planned: pCount > 0, required: false});
      }
    }
  }
  if (includeStartedRuns) {
    appendRemainingStartedRuns(runInvocations, allFiles, obligations, byId);
  }
  obligations.sort((left, right) => {
    const fileCmp = left.identity.file.localeCompare(right.identity.file);
    return fileCmp !== 0 ? fileCmp :
      left.identity.invocationId.localeCompare(right.identity.invocationId);
  });
  const plannedIds = new Set(
    obligations.filter((entry) => entry.planned).map((entry) => entry.identity.invocationId),
  );
  const hasExplicitInvocation = listOf(report?.runs).some((run) =>
    listOf(run?.results ?? run?.settled).some((res) => isPlainObject(res?.invocation)));
  const declaredPlannedLength = listOf(report?.plannedInvocations).length > 0 ?
    listOf(report.plannedInvocations).length :
    listOf(report?.planned).length;
  return {
    obligations,
    plannedCount: Math.max(plannedIds.size, declaredPlannedLength),
    plannedIds,
    level: hasExplicitInvocation ?
      INVOCATION_PLAN_LEVEL.INVOCATION :
      INVOCATION_PLAN_LEVEL.HISTORICAL_FILE,
  };
}

/**
 * Determine the canonical obligation identity for one settled result inside a
 * run (used by continuation and report coalescing). Re-batched runs with
 * identical semantic identity map to the exact same `invocationId`.
 * @param {Object} result
 * @param {Object} run
 * @param {string|null} sha
 * @return {Object}
 */
export function invocationIdentityOfResult(result, run, sha) {
  const context = extractRunInvocationContext(run);
  return buildInvocationIdentity({
    candidateSha: sha ?? run?.checkout?.head ?? null,
    file: result?.file ?? '',
    stage: context.stage,
    purpose: context.purpose,
    seed: context.seed,
    repetition: context.repetition,
    parameters: context.parameters,
  });
}

/**
 * Collect per-invocation results across runs, enforcing result-level invocation
 * identity consistency on every subject (and allowed prior) run while keeping
 * historical file-level receipts readable.
 * @param {Object} input
 * @return {{byInvocation: Map<string, Object>, identityProblems: Array<Object>}}
 */
export function collectInvocationResults({
  runs,
  sha,
  continuation,
  inSubject,
  settledResultsOf,
  laterSide,
  earlierSide,
  mismatchCode,
  merge,
}) {
  const sided = new Map();
  const identityProblems = [];
  for (const run of listOf(runs)) {
    const subject = inSubject(run);
    const allowedPrior = continuation.allowedPriorRuns.has(run?.runId);
    const side = subject && continuation.active && continuation.runIds.has(run?.runId) ?
      laterSide : earlierSide;
    const runContext = extractRunInvocationContext(run);
    const expectedSha = subject ? sha : (allowedPrior ? (run?.checkout?.head ?? null) : sha);
    for (const result of settledResultsOf(run)) {
      if (subject || allowedPrior) {
        const verified = verifyResultInvocationIdentity(result, {
          sha: expectedSha, runContext, runId: run?.runId, mismatchCode,
        });
        identityProblems.push(...verified.problems);
      }
      if (!subject && result?.ok === true && Number(result?.assertions) > 0) continue;
      const identity = buildInvocationIdentity({
        candidateSha: sha,
        file: result?.file ?? '',
        stage: runContext.stage,
        purpose: runContext.purpose,
        seed: runContext.seed,
        repetition: runContext.repetition,
        parameters: runContext.parameters,
      });
      const held = sided.get(identity.invocationId) || {identity, earlier: [], later: []};
      held[side].push(result);
      sided.set(identity.invocationId, held);
    }
  }
  const byInvocation = new Map();
  for (const [invocationId, {identity, earlier, later}] of sided) {
    byInvocation.set(invocationId, {...merge(identity.file, earlier, later), invocation: identity});
  }
  return {byInvocation, identityProblems};
}

const CUT_SHORT_MARKER = Object.freeze({cutShort: true});
const OUTSTANDING_KIND = Object.freeze({
  FAILED: 'failed',
  INTERRUPTED: 'interrupted',
  UNEXECUTED: 'unexecuted',
});

function outstandingKindOf(result) {
  if (result === undefined) return OUTSTANDING_KIND.UNEXECUTED;
  if (result === CUT_SHORT_MARKER) return OUTSTANDING_KIND.INTERRUPTED;
  return result.ok !== true || !(Number(result.assertions) > 0) ? OUTSTANDING_KIND.FAILED : null;
}

const NEWLINE = '\n';

/**
 * Canonical sorted signature of a planned list (strings or structured
 * invocation descriptors) bound to `sha`, preventing `[object Object]` collisions.
 * @param {Array<string|Object>} entries
 * @param {string|null} sha
 * @return {string}
 */
export function canonicalPlanSignature(entries, sha = null) {
  return listOf(entries)
    .map((entry) => normalizePlannedInvocation(entry, {sha})?.invocationId ?? String(entry))
    .sort()
    .join(NEWLINE);
}

/**
 * Count automatic re-runs per semantic `invocationId` across subject runs.
 * Preserves independent retry budgets for distinct seeds/purposes/repetitions
 * of the same file.
 * @param {Object} input
 * @return {Map<string, {identity: Object, count: number}>}
 */
export function automaticRerunsByInvocation({
  runs, inSubject, automatic, settledResultsOf, sha = null,
}) {
  const spent = new Map();
  for (const run of listOf(runs).filter(inSubject)) {
    const runSha = sha ?? run?.checkout?.head ?? null;
    const round = automatic.has(run?.runId) ? 1 : 0;
    for (const result of settledResultsOf(run)) {
      const identity = invocationIdentityOfResult(result, run, runSha);
      const prev = spent.get(identity.invocationId) ?? {identity, count: 0};
      const retries = Math.max(listOf(result?.attempts).length, 1) - 1 + round;
      spent.set(identity.invocationId, {identity, count: prev.count + retries});
    }
  }
  return spent;
}

export function computeOutstandingObligations({
  planned, runs, inSubject, settledResultsOf, creditResult, automatic = new Set(), sha = null,
  includeStartedRuns = true,
}) {
  const subjectRuns = listOf(runs).filter(inSubject);
  const resolvedSha = sha ?? subjectRuns[0]?.checkout?.head ?? null;
  const plan = deriveIndependentInvocationPlan({
    report: {planned, runs: subjectRuns},
    sha: resolvedSha,
    includeStartedRuns,
  });
  const latestById = new Map();
  for (const run of subjectRuns) {
    const runSha = resolvedSha ?? run?.checkout?.head ?? null;
    const context = extractRunInvocationContext(run);
    if (run?.complete !== true) {
      for (const entry of listOf(run?.planned)) {
        const identity = normalizePlannedInvocation(entry, {sha: runSha, context});
        if (identity) latestById.set(identity.invocationId, CUT_SHORT_MARKER);
      }
    }
    for (const result of settledResultsOf(run)) {
      const credited = creditResult(result, automatic.has(run?.runId));
      latestById.set(invocationIdentityOfResult(result, run, runSha).invocationId, credited);
    }
  }
  const outstanding = {
    failed: [], interrupted: [], unexecuted: [], invocations: [], failedInvocations: [],
  };
  for (const {identity} of plan.obligations) {
    const kind = outstandingKindOf(latestById.get(identity.invocationId));
    if (kind === null) continue;
    if (!outstanding[kind].includes(identity.file)) outstanding[kind].push(identity.file);
    outstanding.invocations.push(identity);
    if (kind === OUTSTANDING_KIND.FAILED) outstanding.failedInvocations.push(identity);
  }
  outstanding.failed.sort();
  outstanding.interrupted.sort();
  outstanding.unexecuted.sort();
  const files = [...new Set([
    ...outstanding.failed, ...outstanding.interrupted, ...outstanding.unexecuted,
  ])].sort();
  return {...outstanding, files};
}

function deltaRunSideOf(run, continuation, inSubject, laterSide, earlierSide) {
  if (continuation.runIds.has(run?.runId) && inSubject(run)) return laterSide;
  return continuation.allowedPriorRuns.has(run?.runId) ? earlierSide : null;
}

function addPriorPlanFile(byRun, run, file) {
  if (!run || !file) return;
  const files = byRun.get(run) || new Set();
  files.add(file);
  byRun.set(run, files);
}

export function deltaPlanRuns(runs, continuation, settledResultsOf) {
  const planRuns = listOf(runs).filter((run) => continuation.runIds.has(run?.runId));
  const priorFilesByRun = new Map();
  for (const [file, {run}] of continuation.reusedByFile) {
    addPriorPlanFile(priorFilesByRun, run, file);
  }
  for (const run of listOf(runs)) {
    if (!continuation.allowedPriorRuns.has(run?.runId)) continue;
    for (const res of settledResultsOf(run)) {
      const keepFailed = res?.ok !== true && !continuation.reusedByFile.has(res?.file) &&
        !continuation.invalidatedFiles.has(res?.file);
      if (keepFailed) addPriorPlanFile(priorFilesByRun, run, res.file);
    }
  }
  for (const [run, files] of priorFilesByRun) planRuns.push({...run, planned: [...files]});
  return planRuns;
}

function mergeDeltaExecuted(executed, continuation, merge, byInvocation) {
  for (const [id, {identity, earlier, later}] of executed) {
    const keepEarlier = !continuation.invalidatedFiles.has(identity.file);
    if (later.length === 0) {
      if (keepEarlier && earlier.length > 0 && earlier.at(-1)?.ok !== true) {
        byInvocation.set(id, {...merge(identity.file, earlier, []), invocation: identity});
      }
      continue;
    }
    const merged = merge(identity.file, earlier, later, keepEarlier);
    byInvocation.set(id, {...merged, invocation: identity});
  }
}

export function collectDeltaInvocationResults({
  runs, sha, continuation, inSubject, settledResultsOf, laterSide, earlierSide, merge,
}) {
  const byInvocation = new Map();
  for (const [file, {run, earlier, result}] of continuation.reusedByFile) {
    const identity = invocationIdentityOfResult(result, run, sha);
    const merged = earlier.length > 0 ? merge(file, earlier, [result]) : merge(file, [result]);
    byInvocation.set(identity.invocationId, {...merged, invocation: identity});
  }
  const executed = new Map();
  for (const run of listOf(runs)) {
    const side = deltaRunSideOf(run, continuation, inSubject, laterSide, earlierSide);
    if (side === null) continue;
    for (const result of settledResultsOf(run)) {
      if (continuation.reusedByFile.has(result?.file)) continue;
      const identity = invocationIdentityOfResult(result, run, sha);
      const held = executed.get(identity.invocationId) || {identity, earlier: [], later: []};
      held[side].push(result);
      executed.set(identity.invocationId, held);
    }
  }
  mergeDeltaExecuted(executed, continuation, merge, byInvocation);
  return byInvocation;
}

export {INVOCATION_IDENTITY_VERSION, INVOCATION_PLAN_LEVEL};
