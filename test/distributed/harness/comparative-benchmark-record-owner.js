/**
 * The ONE integration point with stream A's record and admission owners in
 * the campaign layer: the v2 record validator and digest
 * (raw-observation-record.js), and the campaign outcome from admitted cells
 * (benchmark-claim-admission.js over comparative-coverage-manifest.js claims
 * and the invalidation ledger). Loaded on demand so a missing owner is an
 * explicit typed unavailability (R11), never a second record shape.
 */
import fs from 'node:fs';
import path from 'node:path';
import {ADMISSION_REASON} from './benchmark-claim-admission.js';
import {
  DEFAULT_INVALIDATIONS_PATH,
  appendInvalidationEntries,
  readInvalidationLedger,
} from './benchmark-invalidation-ledger.js';
import {writeResearchSessionSummary} from './comparative-benchmark-campaign-runner.js';
import {EXIT_CODES} from './constants.js';
import {
  DEFAULT_RAW_OBSERVATIONS_NDJSON_PATH,
  readRawObservationSources,
} from './raw-observation-store.js';
import {
  arrayFilter,
  arrayIncludes,
  arrayIsArray,
  arrayMap,
  arrayPush,
  arraySome,
} from './real-product-captured-intrinsics.js';
import {deploymentFailure} from './real-product-deployment-contract.js';
import {errorText} from './real-product-remote-shell.js';
import {SCENARIO_OUTCOME} from './scenario-outcome.js';

const RECORD_OWNER_UNAVAILABLE = 'record_owner_unavailable';
const stringPadStart = Function.call.bind(String.prototype.padStart);
const OWNER_MODULES = Object.freeze({
  record: './raw-observation-record.js',
  admission: './benchmark-claim-admission.js',
  coverage: './comparative-coverage-manifest.js',
  invalidations: './benchmark-invalidation-ledger.js',
});

async function importOwner(importModule, specifier) {
  try {
    return await importModule(specifier);
  } catch (error) {
    throw deploymentFailure(RECORD_OWNER_UNAVAILABLE,
      `record/admission owner ${specifier} unavailable: ${errorText(error)}`, {specifier});
  }
}

/**
 * @param {Function} [importModule]
 * @return {Promise<Object>} validateCampaignHeader, validateRunRecord,
 *   computeRunObservationsDigest, campaignOutcome
 */
async function loadRawObservationRecordOwner(importModule = (specifier) => import(specifier)) {
  const record = await importOwner(importModule, OWNER_MODULES.record);
  const admission = await importOwner(importModule, OWNER_MODULES.admission);
  const coverage = await importOwner(importModule, OWNER_MODULES.coverage);
  const ledger = await importOwner(importModule, OWNER_MODULES.invalidations);
  return Object.freeze({
    validateCampaignHeader: record.validateCampaignHeader,
    validateRunRecord: record.validateRunRecord,
    computeRunObservationsDigest: record.computeRunObservationsDigest,
    /**
     * Admit this campaign's runs against the coverage claims of its targets'
     * scenarios and subkinds; an all-non-valid campaign never reads as passed.
     */
    campaignOutcome({header, runs, file, rootDir, manifest}) {
      const claims = arrayFilter(coverage.listManifestClaims(coverage.buildCoverageManifest()),
        (claim) => arrayIncludes(manifest.targets, claim.targetId) &&
          hasRunForClaim(manifest.runs, claim));
      const cells = arrayMap(claims, (claim) => admission.admitClaim({claim,
        runs: arrayMap(runs, (run) => ({file, run})),
        campaignHeaders: new Map([[header.campaignId, header]]), retainedReferences: [],
        invalidations: ledger.readInvalidationLedger(rootDir)}));
      return {outcome: admission.campaignOutcomeOfCells(cells),
        cells: arrayMap(cells, (cell) => ({claimKey: cell.claimKey, status: cell.status,
          reasons: cell.reasons ?? []}))};
    },
  });
}

function hasRunForClaim(runs, claim) {
  return arraySome(runs, (run) => run.targetId === claim.targetId &&
    run.scenario === claim.scenario && run.subkind === claim.subkind);
}

const RESEARCH_PROFILE = 'research';
const NOT_ADMISSIBLE_STATUS = 'not-admissible';
const RESEARCH_NOT_ADMISSIBLE = 'research: not admissible, published store refused';
const RESEARCH_PRODUCT_NOTE = '; a run whose product commit differs from the harness commit ' +
  'is research only';
const RECORDED_BY_RUNNER = 'run-comparative-benchmarks';
const ALL_RECEIPTS = 'all';
const INV_PREFIX = 'inv-';
const ZERO_PAD = '0';
const INV_ID_PAD = 4;

function researchAdmissionNote(manifest) {
  return manifest.plan.product ?
    `${RESEARCH_NOT_ADMISSIBLE}${RESEARCH_PRODUCT_NOTE}` : RESEARCH_NOT_ADMISSIBLE;
}

function campaignExitCode(runExitCode, outcome) {
  if (runExitCode !== EXIT_CODES.SUCCESS) return runExitCode;
  if (outcome === SCENARIO_OUTCOME.PASSED) return EXIT_CODES.SUCCESS;
  return outcome === SCENARIO_OUTCOME.REFUSED ? EXIT_CODES.REFUSED : EXIT_CODES.FAILURE;
}

function finalizePreparedCampaignSummary({
  rootDir, summary, manifest, opts, recordOwner, substrate,
}) {
  const {header: _header, records: _records, ...rest} = summary;
  if (manifest.plan.profileClass === RESEARCH_PROFILE) {
    const {sessionSummary, sessionSummaryPath} = writeResearchSessionSummary({
      rootDir,
      rawObservationsPath: opts.rawObservationsPath,
      header: summary.header,
      records: summary.records,
      writeFileSync: fs.writeFileSync,
      mkdirSync: fs.mkdirSync,
    });
    return {
      ...rest,
      admission: {status: NOT_ADMISSIBLE_STATUS, note: researchAdmissionNote(manifest)},
      substrate: {
        kind: substrate.kind,
        evidenceUse: substrate.evidenceUse,
        declaredHostIdentity: substrate.declaredHostIdentity,
        note: substrate.note,
      },
      sessionSummary,
      sessionSummaryPath,
      exitCode: summary.exitCode,
    };
  }
  const admitted = recordOwner.campaignOutcome({
    header: summary.header,
    runs: summary.records,
    file: opts.rawObservationsPath,
    rootDir,
    manifest,
  });
  return {
    ...rest,
    admission: admitted,
    exitCode: campaignExitCode(summary.exitCode, admitted.outcome),
  };
}

function shouldRegenerateCanonicalBenchmarkArtifacts(rootDir, opts, summary) {
  return arrayIsArray(summary?.attempted) && summary.attempted.length > 0 &&
    path.resolve(rootDir, opts.rawObservationsPath) ===
      path.resolve(rootDir, DEFAULT_RAW_OBSERVATIONS_NDJSON_PATH);
}

function isRunCoveredByLedger(entry, gitCommit, ledger) {
  return arraySome(ledger, (inv) =>
    inv.scope.file === entry.file &&
    (inv.scope.campaignGitCommit === null || inv.scope.campaignGitCommit === gitCommit) &&
    (inv.scope.receiptIds === ALL_RECEIPTS ||
      arrayIncludes(inv.scope.receiptIds, entry.run?.runId)));
}

function collectCoveredRunIds(raw, ledger) {
  const coveredRunIds = new Set();
  for (const entry of raw.runs) {
    const header = raw.campaignHeaders.get(entry.run?.campaignId);
    const gitCommit = header?.harness?.gitCommit ?? null;
    if (isRunCoveredByLedger(entry, gitCommit, ledger)) coveredRunIds.add(entry.run.runId);
  }
  return coveredRunIds;
}

function collectExplicitRunsToSupersede(raw, currentCampaignId, targetRunIdSet, coveredRunIds) {
  const toSupersedeByCommit = new Map();
  for (const entry of raw.runs) {
    const run = entry.run;
    if (!run || run.campaignId === currentCampaignId || coveredRunIds.has(run.runId)) continue;
    if (!targetRunIdSet.has(run.runId)) continue;
    const header = raw.campaignHeaders.get(run.campaignId);
    const gitCommit = header?.harness?.gitCommit ?? null;
    const list = toSupersedeByCommit.get(gitCommit) || [];
    arrayPush(list, run.runId);
    toSupersedeByCommit.set(gitCommit, list);
  }
  return toSupersedeByCommit;
}

function formatInvId(num) {
  return `${INV_PREFIX}${stringPadStart(String(num), INV_ID_PAD, ZERO_PAD)}`;
}

function buildExplicitSupersessionEntries({
  toSupersedeByCommit, ledger, currentCampaignId, reasons, defectIds, note,
}) {
  let nextNum = ledger.length + 1;
  const existingIds = new Set(arrayMap(ledger, (e) => e.id));
  const entries = [];
  const supersededRunIds = [];
  for (const [gitCommit, runIds] of toSupersedeByCommit.entries()) {
    while (existingIds.has(formatInvId(nextNum))) nextNum += 1;
    const id = formatInvId(nextNum);
    existingIds.add(id);
    supersededRunIds.push(...runIds);
    arrayPush(entries, {
      id,
      recordedAt: new Date().toISOString(),
      scope: {
        file: DEFAULT_RAW_OBSERVATIONS_NDJSON_PATH,
        campaignGitCommit: gitCommit,
        receiptIds: runIds,
      },
      reasons,
      defectIds,
      note: note ??
        `Explicitly superseded by campaign ${currentCampaignId} for named invalid/replaced runs.`,
      recordedBy: RECORDED_BY_RUNNER,
    });
  }
  return {entries, supersededRunIds};
}

/**
 * Explicitly supersede named invalid/replaced run IDs in the append-only
 * invalidation ledger. Never auto-invalidates valid older campaigns merely
 * because a newer campaign ran; cohort coexistence preserves valid history.
 * @param {string} rootDir
 * @param {string} currentCampaignId
 * @param {Object} [options]
 * @return {{supersededRunIds: Array<string>, appendedEntries: Array<Object>,
 *   skippedReason: string|null}}
 */
function supersedePriorCampaignRuns(rootDir, currentCampaignId, options = {}) {
  const {
    explicit = false,
    targetRunIds = [],
    reasons = [ADMISSION_REASON.DUPLICATE_CLAIM],
    defectIds = [],
    note = null,
  } = options;
  if (explicit !== true || !arrayIsArray(targetRunIds) || targetRunIds.length === 0) {
    return {
      supersededRunIds: [],
      appendedEntries: [],
      skippedReason: 'auto_supersession_disabled',
    };
  }
  const raw = readRawObservationSources(rootDir);
  const ledger = readInvalidationLedger(rootDir);
  const coveredRunIds = collectCoveredRunIds(raw, ledger);
  const toSupersedeByCommit = collectExplicitRunsToSupersede(
    raw, currentCampaignId, new Set(targetRunIds), coveredRunIds);
  if (toSupersedeByCommit.size === 0) {
    return {supersededRunIds: [], appendedEntries: [], skippedReason: 'no_matching_uncovered_runs'};
  }
  const {entries, supersededRunIds} = buildExplicitSupersessionEntries({
    toSupersedeByCommit, ledger, currentCampaignId, reasons, defectIds, note,
  });
  appendInvalidationEntries(path.resolve(rootDir, DEFAULT_INVALIDATIONS_PATH), entries);
  return {supersededRunIds, appendedEntries: entries, skippedReason: null};
}

export {
  finalizePreparedCampaignSummary,
  loadRawObservationRecordOwner,
  researchAdmissionNote,
  shouldRegenerateCanonicalBenchmarkArtifacts,
  supersedePriorCampaignRuns,
};
