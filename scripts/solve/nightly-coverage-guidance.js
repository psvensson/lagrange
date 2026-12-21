/**
 * Pure read-only action summary and recovery guidance formatter for nightly
 * coverage reports. Consumes only facts already produced by
 * `readNightlyCoverageStatus` and existing repository nightly owners without
 * altering JSON output, history, or activation semantics.
 */
import {
  NIGHTLY_CITATION_STATUS, NIGHTLY_CONTROLLER_STATE, NIGHTLY_DELIVERY_DISPOSITION,
  NIGHTLY_DISPOSITION, NIGHTLY_FRESHNESS_STATE, NIGHTLY_PHASE_DISPOSITION,
  NIGHTLY_PROOF_SOURCE,
} from './nightly-coverage-constants.js';

const NEWLINE = '\n';
const COMMA_SPACE = ', ';
const SEMICOLON_SPACE = '; ';
const RANGE_SEPARATOR = '..';
const COLON = ':';
const PLUS = '+';
const SHA_PATTERN = /^[a-f0-9]{40}$/u;
const COMPACT_DATE_LIMIT = 4;
const SAMPLE_PROBLEM_LIMIT = 3;
const INDENT_TWO = '  ';
const ACTION_BULLET = '    - ';
const LABEL = Object.freeze({
  NONE: 'none',
  UNKNOWN: 'unknown',
  OPEN: 'open',
  CLOSED: 'closed',
  HEADER: 'Nightly action summary',
  STATES: 'states',
  SIGNALS: 'signals',
  BLOCKERS: 'blockers',
  NEXT_ACTIONS: 'nextActions',
  CLEAN_PROOF_UNKNOWN: 'cleanProof=unknown',
  CITATION_UNKNOWN: 'citationStatus=unknown',
  DEFERRED_WITNESSES_UNKNOWN: 'deferredWitnesses=unknown',
});
const ACTION_STATUS = Object.freeze({
  ATTENTION_REQUIRED: 'attention-required',
  IN_PROGRESS: 'in-progress',
  UNCOMMISSIONED_HOST: 'uncommissioned-host',
  GREEN: 'green',
});
const CATCHUP_STATE = Object.freeze({
  ELIGIBLE: 'eligible',
  BLOCKED_BY_REGISTRY: 'blocked-by-registry',
  INELIGIBLE: 'ineligible',
  NOT_NEEDED: 'not-needed',
});
const BUCKET_KEY = Object.freeze({
  VERIFIED: 'verified',
  VALID_REUSE: 'validReuse',
  MISSED_ADMISSION: 'missedAdmission',
  UNAVAILABLE_STAFF: 'unavailableStaff',
  FAILED_EXECUTION: 'failedExecution',
  DELIVERY_FAILURE: 'deliveryFailure',
  IN_PROGRESS: 'inProgress',
  UNRECOGNIZED: 'unrecognized',
});
const BUCKET_KEYS = Object.freeze(Object.values(BUCKET_KEY));
const DISPOSITION_TO_BUCKET = Object.freeze({
  [NIGHTLY_DISPOSITION.VERIFIED]: BUCKET_KEY.VERIFIED,
  [NIGHTLY_DISPOSITION.VALID_REUSE]: BUCKET_KEY.VALID_REUSE,
  [NIGHTLY_DISPOSITION.MISSED_ADMISSION]: BUCKET_KEY.MISSED_ADMISSION,
  [NIGHTLY_DISPOSITION.UNAVAILABLE_STAFF]: BUCKET_KEY.UNAVAILABLE_STAFF,
  [NIGHTLY_DISPOSITION.FAILED_EXECUTION]: BUCKET_KEY.FAILED_EXECUTION,
  [NIGHTLY_DISPOSITION.DELIVERY_FAILURE]: BUCKET_KEY.DELIVERY_FAILURE,
  [NIGHTLY_DISPOSITION.IN_PROGRESS]: BUCKET_KEY.IN_PROGRESS,
});
const HEALTHY_DISPOSITIONS = new Set([
  NIGHTLY_DISPOSITION.VERIFIED,
  NIGHTLY_DISPOSITION.VALID_REUSE,
]);
const EXECUTION_DISPOSITIONS = new Set([
  NIGHTLY_DISPOSITION.VERIFIED,
  NIGHTLY_DISPOSITION.VALID_REUSE,
  NIGHTLY_DISPOSITION.MISSED_ADMISSION,
  NIGHTLY_DISPOSITION.UNAVAILABLE_STAFF,
  NIGHTLY_DISPOSITION.FAILED_EXECUTION,
  NIGHTLY_DISPOSITION.IN_PROGRESS,
]);
const KNOWN_DELIVERY_DISPOSITIONS = new Set(Object.values(NIGHTLY_DELIVERY_DISPOSITION));
const OWNER_REF = Object.freeze({
  INSTALL_DOC: 'docs/development/nightly-controller-install.md',
  RECOVERY_ANCHOR: 'docs/development/home-lab.md#commission-inspect-and-recover-a-dated-run',
  DELIVERY_SCRIPT: 'scripts/solve/nightly-admission-status.js',
  STATUS_CMD: 'node scripts/solve/nightly-coverage-status.js --json',
  PROOF_FETCH_CMD: 'git fetch origin \'refs/lagrange-proofs/*:refs/lagrange-proofs/*\'',
  METADATA_CMDS: '`npm run test:metadata:refresh` and `npm run audit:shards`',
  FLEET_CMD: 'node scripts/lab.js fleet',
  APPROVAL_FILE: '/etc/lagrange-nightly/reviewed-main-sha',
  OBSERVATIONS_ROOT: '/var/lib/lagrange-local-corpus/nightly-observations/runs/<date>/',
});
const STAFF_DETAIL = Object.freeze({
  UNSTAFFED: 'unstaffed roles',
  UNAVAILABLE: 'busy/thermal/unavailable workers',
  MIXED: 'unstaffed roles and busy/thermal/unavailable workers',
});
const BLOCKER_TEXT = Object.freeze({
  CATCHUP_INELIGIBLE: 'catchUpEligible=false (no immediate run; never backfill prior nights)',
  WINDOW_CLOSED: 'window-closed (no immediate run; never backfill prior nights)',
  NEVER_BACKFILL_TAIL: '; never backfill prior nights)',
  UNCOMMISSIONED_HOST:
    'uncommissioned-host (local workstation has no nightly controller admission directory; ' +
    'not a fleet-wide missed-admission failure)',
});
const GUIDANCE_TEXT = Object.freeze({
  REGISTRY_HOLD: 'do not admit a catch-up run until registry problems are empty.',
  FAILED_NO_DELIVERY_MIX: 'do not confuse with delivery retry.',
  INVALID_CUSTODY_HOLD: 'before retrying delivery.',
  NO_UNREVIEWED_ACTIVATE: 'activating timers without commissioning review.',
  WINDOW_CLOSED_PREFIX: '[window-closed] Do not run catch-up now (windowOpen=false, ',
  CATCHUP_INELIGIBLE_PREFIX: '[catchup-ineligible] Do not run catch-up now (windowOpen=true, ',
  CATCHUP_PRIOR_ONLY: 'prior missed nights are never backfilled and today is not catch-up eligible.',
  UNKNOWN_PREFIX:
    '[incomplete-or-unknown] Coverage, proof freshness, or change history is incomplete/unknown; ' +
    'do not assume green - re-read on the commissioned controller via ',
  IN_PROGRESS_TAIL: 'settle (do not admit a duplicate; if interrupted after close see ',
  GREEN_NO_ACTION: 'no immediate recovery action required.',
  CATCHUP_PARKED_TAIL: 'direct catch-up CLI execution remains parked).',
  CATCHUP_NEVER_BACKFILL: '(never backfill prior nights) on the commissioned controller after verifying ',
  FALLBACK_TAIL: 'outstanding warnings or deferred witnesses.',
  UNCOMMISSIONED_PREFIX:
    '[uncommissioned-host] This workstation is not a commissioned nightly controller ' +
    '(local host absence, not a fleet-wide missed-admission failure); inspect nightly coverage ' +
    'directly on the commissioned controller via ',
  UNREADABLE_PREFIX:
    '[controller-unreadable] Nightly controller directory is unreadable by this account; ' +
    'inspect coverage as an authorized reader on the commissioned controller (',
  PROOF_REF_SYNC_PREFIX:
    '[proof-refs] Refresh read-only local Git proof receipts before inspecting proof freshness: ',
});
const CATCHUP_RULES = Object.freeze([
  {
    matches: (ctx) => ctx.isNonCommissionedController,
    value: CATCHUP_STATE.INELIGIBLE,
  },
  {
    matches: (ctx) => bucketDates(ctx.buckets, BUCKET_KEY.MISSED_ADMISSION).length === 0 &&
      !ctx.reportCatchUpEligible,
    value: CATCHUP_STATE.NOT_NEEDED,
  },
  {
    matches: (ctx) => ctx.windowOpen && ctx.reportCatchUpEligible &&
      ctx.todayMissedAdmission && ctx.hasRegistryBlockers,
    value: CATCHUP_STATE.BLOCKED_BY_REGISTRY,
  },
  {
    matches: (ctx) => ctx.canSuggestCatchUp,
    value: CATCHUP_STATE.ELIGIBLE,
  },
]);
const STATUS_RULES = Object.freeze([
  {
    matches: (ctx) => ctx.isUncommissionedHost,
    value: ACTION_STATUS.UNCOMMISSIONED_HOST,
  },
  {
    matches: (ctx) => ctx.isControllerUnreadable || ctx.hasAttentionSignal,
    value: ACTION_STATUS.ATTENTION_REQUIRED,
  },
  {
    matches: (ctx) => bucketDates(ctx.buckets, BUCKET_KEY.IN_PROGRESS).length > 0,
    value: ACTION_STATUS.IN_PROGRESS,
  },
]);

function createDispositionBuckets() {
  return new Map(BUCKET_KEYS.map((key) => [key, []]));
}

function bucketDates(buckets, key) {
  return buckets.get(key);
}

function isKnownExecutionDisposition(value) {
  return typeof value === 'string' && EXECUTION_DISPOSITIONS.has(value);
}

function isKnownDeliveryDisposition(value) {
  return typeof value === 'string' && KNOWN_DELIVERY_DISPOSITIONS.has(value);
}

function hasValidatedAdmissionIdentity(night) {
  return Boolean(
    night &&
    typeof night.sha === 'string' && SHA_PATTERN.test(night.sha) &&
    typeof night.admittedAt === 'string' && Number.isFinite(Date.parse(night.admittedAt)),
  );
}

function resolveNightBucketKey(night, execKnown, deliveryKnown, deliveryFailed) {
  const disposition = night?.disposition;
  const isKnown = typeof disposition === 'string' &&
    Object.hasOwn(DISPOSITION_TO_BUCKET, disposition);
  if (!isKnown) return BUCKET_KEY.UNRECOGNIZED;
  if (HEALTHY_DISPOSITIONS.has(disposition)) {
    const execMatches = execKnown && night.executionDisposition === disposition;
    const admitted = hasValidatedAdmissionIdentity(night);
    if (!execMatches || !admitted || !deliveryKnown || deliveryFailed) {
      return BUCKET_KEY.UNRECOGNIZED;
    }
  }
  return DISPOSITION_TO_BUCKET[disposition];
}

function recordDeliveryDetail(date, night, deliveryFailed, deliveryKnown, details) {
  if (!deliveryKnown) {
    details.unrecognizedDelivery.push(date);
    return;
  }
  if (!deliveryFailed) return;
  if (night?.delivery?.retryable === true) details.retryableDelivery.push(date);
  else {
    details.nonRetryableDelivery.push({
      date,
      reason: night?.delivery?.failureReason ?? LABEL.UNKNOWN,
    });
  }
}

function recordExecutionDetail(date, night, execKnown, deliveryFailed, details) {
  if (!execKnown) {
    details.unrecognizedExecution.push(date);
    return;
  }
  const exec = night.executionDisposition;
  const compound = `${date}(${exec}${PLUS}${NIGHTLY_DISPOSITION.DELIVERY_FAILURE})`;
  if (exec === NIGHTLY_DISPOSITION.FAILED_EXECUTION) {
    details.failedExecutionDates.push(date);
    details.failedNights.push(night);
    if (deliveryFailed) details.compoundItems.push(compound);
    return;
  }
  if (exec === NIGHTLY_DISPOSITION.UNAVAILABLE_STAFF) {
    details.unavailableStaffDates.push(date);
    details.staffNights.push(night);
    if (deliveryFailed) details.compoundItems.push(compound);
  }
}

function collectNightBuckets(nights) {
  const buckets = createDispositionBuckets();
  const details = {
    retryableDelivery: [],
    nonRetryableDelivery: [],
    failedExecutionDates: [],
    unavailableStaffDates: [],
    failedNights: [],
    staffNights: [],
    compoundItems: [],
    unrecognizedExecution: [],
    unrecognizedDelivery: [],
  };
  for (const night of nights) {
    const date = typeof night?.date === 'string' ? night.date : LABEL.UNKNOWN;
    const execKnown = isKnownExecutionDisposition(night?.executionDisposition);
    const deliveryDisp = night?.delivery?.disposition;
    const deliveryKnown = isKnownDeliveryDisposition(deliveryDisp);
    const deliveryFailed = deliveryDisp === NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE;
    const key = resolveNightBucketKey(night, execKnown, deliveryKnown, deliveryFailed);
    bucketDates(buckets, key).push(date);
    recordExecutionDetail(date, night, execKnown, deliveryFailed, details);
    recordDeliveryDetail(date, night, deliveryFailed, deliveryKnown, details);
  }
  return {buckets, ...details};
}

function formatDateList(dates) {
  if (dates.length === 0) return LABEL.NONE;
  if (dates.length <= COMPACT_DATE_LIMIT) return dates.join(COMMA_SPACE);
  return `${dates[0]}${RANGE_SEPARATOR}${dates[dates.length - 1]}`;
}

function formatProblemSample(problems) {
  const sample = problems.slice(0, SAMPLE_PROBLEM_LIMIT).join(SEMICOLON_SPACE);
  if (problems.length <= SAMPLE_PROBLEM_LIMIT) return sample;
  return `${sample}${SEMICOLON_SPACE}+${problems.length - SAMPLE_PROBLEM_LIMIT} more`;
}

function phaseFlagsForNight(night) {
  const entries = night?.phases && typeof night.phases === 'object' ?
    Object.values(night.phases) : [];
  return {
    unstaffed: entries.some((phase) => phase?.unstaffed === true),
    unavailable: entries.some((phase) =>
      phase?.disposition === NIGHTLY_PHASE_DISPOSITION.UNAVAILABLE_STAFF),
  };
}

function summarizeStaffCause(staffNights) {
  const flags = staffNights.map(phaseFlagsForNight);
  const hasUnstaffed = flags.some((item) => item.unstaffed);
  const hasUnavailable = flags.some((item) => item.unavailable);
  if (hasUnstaffed && hasUnavailable) return STAFF_DETAIL.MIXED;
  return hasUnstaffed ? STAFF_DETAIL.UNSTAFFED : STAFF_DETAIL.UNAVAILABLE;
}

function sampleFirstFailures(failedNights) {
  const items = [];
  for (const night of failedNights) {
    const first = Array.isArray(night?.firstFailures) ? night.firstFailures[0] : null;
    if (!first) continue;
    const reason = first.failureClass ?? LABEL.UNKNOWN;
    items.push(`${night.date} ${first.phase}${COLON}${first.identity}(${reason})`);
    if (items.length >= SAMPLE_PROBLEM_LIMIT) break;
  }
  return items;
}

function readFreshnessSignals(report, nights) {
  const hasDeferredWitnesses = Boolean(report?.deferredWitnesses &&
    typeof report.deferredWitnesses === 'object');
  const registryProblems = Array.isArray(report?.deferredWitnesses?.registryProblems) ?
    report.deferredWitnesses.registryProblems : [];
  const incompleteCitations = Array.isArray(report?.proofFreshness?.incompleteCitations) ?
    report.proofFreshness.incompleteCitations : [];
  const invalidProofs = Array.isArray(report?.proofFreshness?.invalidProofs) ?
    report.proofFreshness.invalidProofs : [];
  const witnessCount = report?.deferredWitnesses?.outstandingCount;
  const outstandingWitnessCount = Number.isSafeInteger(witnessCount) ? witnessCount : 0;
  const citationStatus = report?.proofFreshness?.citationStatus;
  return {
    registryProblems,
    hasRegistryBlockers: registryProblems.length > 0,
    incompleteCitations,
    invalidProofs,
    outstandingWitnessCount,
    deferredWitnessesUnknown: nights.length > 0 && !hasDeferredWitnesses,
    outstandingChangesUnknown: report?.outstandingChanges?.state !== NIGHTLY_FRESHNESS_STATE.KNOWN,
    cleanProofUnknown: report?.proofFreshness?.lastCleanProofStatus !==
      NIGHTLY_FRESHNESS_STATE.KNOWN,
    citationIncomplete: citationStatus === NIGHTLY_CITATION_STATUS.INCOMPLETE ||
      incompleteCitations.length > 0,
    citationUnknown: citationStatus !== NIGHTLY_CITATION_STATUS.VERIFIED &&
      citationStatus !== NIGHTLY_CITATION_STATUS.INCOMPLETE,
  };
}

function needsAttention(report, nights, collected, freshness) {
  const {buckets} = collected;
  const inProgressCount = bucketDates(buckets, BUCKET_KEY.IN_PROGRESS).length;
  const checks = [
    freshness.hasRegistryBlockers,
    bucketDates(buckets, BUCKET_KEY.FAILED_EXECUTION).length > 0,
    bucketDates(buckets, BUCKET_KEY.DELIVERY_FAILURE).length > 0,
    bucketDates(buckets, BUCKET_KEY.MISSED_ADMISSION).length > 0,
    bucketDates(buckets, BUCKET_KEY.UNAVAILABLE_STAFF).length > 0,
    bucketDates(buckets, BUCKET_KEY.UNRECOGNIZED).length > 0,
    collected.failedExecutionDates.length > 0,
    collected.unavailableStaffDates.length > 0,
    collected.retryableDelivery.length > 0,
    collected.nonRetryableDelivery.length > 0,
    collected.unrecognizedExecution.length > 0,
    collected.unrecognizedDelivery.length > 0,
    nights.length === 0,
    report?.earlyWarning === true,
    report?.investigationRequired === true,
    freshness.deferredWitnessesUnknown,
    freshness.citationIncomplete,
    freshness.invalidProofs.length > 0,
    freshness.citationUnknown,
    freshness.outstandingChangesUnknown,
    freshness.cleanProofUnknown,
    freshness.outstandingWitnessCount > 0 && inProgressCount === 0,
  ];
  return checks.some(Boolean);
}

function deriveControllerFlags(report) {
  const controllerState = report?.controllerState ?? NIGHTLY_CONTROLLER_STATE.COMMISSIONED;
  const isUncommissionedHost = controllerState === NIGHTLY_CONTROLLER_STATE.UNCOMMISSIONED_HOST;
  const isControllerUnreadable = controllerState === NIGHTLY_CONTROLLER_STATE.UNREADABLE;
  return {
    controllerState,
    isUncommissionedHost,
    isControllerUnreadable,
    isNonCommissionedController: isUncommissionedHost || isControllerUnreadable,
  };
}

function deriveContext(report) {
  const nights = Array.isArray(report?.nights) ? report.nights : [];
  const collected = collectNightBuckets(nights);
  const freshness = readFreshnessSignals(report, nights);
  const controller = deriveControllerFlags(report);
  const windowOpen = report?.windowOpen === true;
  const reportCatchUpEligible = report?.catchUpEligible === true;
  const todayNight = nights.find((night) => night?.date === report?.stockholmToday) ?? null;
  const todayMissedAdmission = todayNight?.disposition === NIGHTLY_DISPOSITION.MISSED_ADMISSION;
  const todayHasAdmission = hasValidatedAdmissionIdentity(todayNight);
  const todayAlreadyAdmitted = Boolean(todayNight && !todayMissedAdmission && todayHasAdmission);
  const todayUnconfirmedAdmission = Boolean(
    todayNight && !todayMissedAdmission && !todayHasAdmission,
  );
  const canSuggestCatchUp = Boolean(
    !controller.isNonCommissionedController && windowOpen && reportCatchUpEligible &&
    !freshness.hasRegistryBlockers && todayMissedAdmission,
  );
  const incompleteOrUnknown = bucketDates(collected.buckets, BUCKET_KEY.IN_PROGRESS).length +
    bucketDates(collected.buckets, BUCKET_KEY.UNRECOGNIZED).length;
  return {
    report,
    nights,
    ...collected,
    ...freshness,
    ...controller,
    windowOpen,
    reportCatchUpEligible,
    todayNight,
    todayMissedAdmission,
    todayAlreadyAdmitted,
    todayUnconfirmedAdmission,
    canSuggestCatchUp,
    incompleteOrUnknown,
    hasAttentionSignal: needsAttention(report, nights, collected, freshness),
  };
}

function collectControllerAndProofSignals(ctx) {
  const signals = [];
  if (ctx.isNonCommissionedController) {
    signals.push(`controllerState=${ctx.controllerState}`);
  }
  const freshness = ctx.report?.proofFreshness;
  if (freshness?.proofSource === NIGHTLY_PROOF_SOURCE.LOCAL_GIT_REFS) {
    const refs = freshness.proofRefCount ?? LABEL.UNKNOWN;
    signals.push(`localGitProofs(refs=${refs})`);
  }
  return signals;
}

function collectSignals(ctx) {
  const {report, buckets} = ctx;
  const inProgress = bucketDates(buckets, BUCKET_KEY.IN_PROGRESS);
  const unrecognized = bucketDates(buckets, BUCKET_KEY.UNRECOGNIZED);
  const candidates = [
    ...collectControllerAndProofSignals(ctx),
    report?.earlyWarning === true ?
      `earlyWarning=${report.earlyWarningReason ?? LABEL.UNKNOWN}` : null,
    report?.investigationRequired === true ?
      `investigationRequired=${report.consecutiveUnverifiedNights ?? 0} closed nights` : null,
    ctx.outstandingWitnessCount > 0 ?
      `deferredWitnesses=${ctx.outstandingWitnessCount} outstanding` : null,
    ctx.deferredWitnessesUnknown ? LABEL.DEFERRED_WITNESSES_UNKNOWN : null,
    ctx.incompleteCitations.length > 0 ||
      (ctx.citationIncomplete && ctx.invalidProofs.length === 0) ?
      `incompleteCitations=${ctx.incompleteCitations.length}` : null,
    ctx.invalidProofs.length > 0 ? `invalidProofs=${ctx.invalidProofs.length}` : null,
    ctx.citationUnknown && !ctx.cleanProofUnknown ? LABEL.CITATION_UNKNOWN : null,
    ctx.outstandingChangesUnknown ?
      `outstandingChanges=unknown(${report?.outstandingChanges?.reason ?? LABEL.UNKNOWN})` : null,
    ctx.cleanProofUnknown ? LABEL.CLEAN_PROOF_UNKNOWN : null,
    ctx.compoundItems.length > 0 ? `compoundFailures=${ctx.compoundItems.join(COMMA_SPACE)}` : null,
    inProgress.length > 0 ? `inProgress=${formatDateList(inProgress)}` : null,
    unrecognized.length > 0 ? `unrecognizedDisposition=${formatDateList(unrecognized)}` : null,
    ctx.unrecognizedExecution.length > 0 ?
      `unrecognizedExecution=${formatDateList(ctx.unrecognizedExecution)}` : null,
    ctx.unrecognizedDelivery.length > 0 ?
      `unrecognizedDelivery=${formatDateList(ctx.unrecognizedDelivery)}` : null,
  ];
  return candidates.filter(Boolean);
}

function collectBlockers(ctx) {
  const blockers = [];
  if (ctx.isUncommissionedHost) {
    blockers.push(BLOCKER_TEXT.UNCOMMISSIONED_HOST);
    return blockers;
  }
  if (ctx.isControllerUnreadable) {
    const detail = ctx.report?.controllerAccess?.detail ?? LABEL.UNKNOWN;
    blockers.push(`controller-unreadable (${detail})`);
    return blockers;
  }
  if (ctx.hasRegistryBlockers) {
    blockers.push(
      `registry-problems (${ctx.registryProblems.length}): ` +
      formatProblemSample(ctx.registryProblems),
    );
  }
  const missedCount = bucketDates(ctx.buckets, BUCKET_KEY.MISSED_ADMISSION).length;
  if (missedCount > 0 && !ctx.canSuggestCatchUp) {
    if (!ctx.windowOpen) {
      blockers.push(BLOCKER_TEXT.WINDOW_CLOSED);
    } else if (ctx.todayAlreadyAdmitted) {
      const todayDisp = ctx.todayNight.disposition ?? LABEL.UNKNOWN;
      blockers.push(
        `catchUpEligible=false (${ctx.report.stockholmToday} already admitted as ${todayDisp}` +
        BLOCKER_TEXT.NEVER_BACKFILL_TAIL,
      );
    } else if (ctx.todayUnconfirmedAdmission) {
      const todayDisp = ctx.todayNight.disposition ?? LABEL.UNKNOWN;
      blockers.push(
        `catchUpEligible=false (${ctx.report.stockholmToday} admission is unconfirmed ` +
        `(${todayDisp})${BLOCKER_TEXT.NEVER_BACKFILL_TAIL}`,
      );
    } else if (!ctx.hasRegistryBlockers) {
      blockers.push(BLOCKER_TEXT.CATCHUP_INELIGIBLE);
    }
  }
  if (ctx.nonRetryableDelivery.length > 0) {
    const details = ctx.nonRetryableDelivery
      .map((item) => `${item.date}(${item.reason})`)
      .join(COMMA_SPACE);
    blockers.push(`non-retryable-delivery: ${details}`);
  }
  return blockers;
}

function appendExecutionAndDeliveryActions(ctx, actions) {
  if (ctx.hasRegistryBlockers) {
    actions.push(
      `[registry-blocker] Clear shard registry problem(s) first via ${OWNER_REF.METADATA_CMDS}; ` +
      GUIDANCE_TEXT.REGISTRY_HOLD,
    );
  }
  if (ctx.failedExecutionDates.length > 0) {
    const failedDates = formatDateList(ctx.failedExecutionDates);
    const samples = sampleFirstFailures(ctx.failedNights);
    const detail = samples.length > 0 ? ` (${samples.join(SEMICOLON_SPACE)})` : '';
    actions.push(
      `[failed-execution] Inspect first failures for ${failedDates}${detail} under ` +
      `${OWNER_REF.OBSERVATIONS_ROOT} and fix before re-running; ` +
      GUIDANCE_TEXT.FAILED_NO_DELIVERY_MIX,
    );
  }
  if (ctx.retryableDelivery.length > 0) {
    actions.push(
      `[delivery-failure] Retry delivery only for ${formatDateList(ctx.retryableDelivery)} ` +
      `without re-executing phases (${OWNER_REF.DELIVERY_SCRIPT} / ${OWNER_REF.RECOVERY_ANCHOR}).`,
    );
  }
  if (ctx.nonRetryableDelivery.length > 0) {
    const dates = ctx.nonRetryableDelivery.map((item) => item.date);
    actions.push(
      `[delivery-failure] Inspect invalid custody/delivery state for ${formatDateList(dates)} ` +
      GUIDANCE_TEXT.INVALID_CUSTODY_HOLD,
    );
  }
}

function appendIneligibleCatchUpAction(ctx, missedList, actions) {
  if (!ctx.windowOpen) {
    actions.push(
      `${GUIDANCE_TEXT.WINDOW_CLOSED_PREFIX}` +
      `catchUpEligible=${ctx.reportCatchUpEligible}); admit one fresh night inside the next ` +
      `authorized 00:00-06:00 Europe/Stockholm window after verifying ${OWNER_REF.APPROVAL_FILE}.`,
    );
    return;
  }
  if (ctx.todayAlreadyAdmitted) {
    const todayDisp = ctx.todayNight.disposition ?? LABEL.UNKNOWN;
    actions.push(
      `[catchup-ineligible] Do not run catch-up now: ${ctx.report.stockholmToday} is already ` +
      `admitted (${todayDisp}, windowOpen=true, catchUpEligible=${ctx.reportCatchUpEligible}) ` +
      `and prior missed nights (${missedList}) are never backfilled.`,
    );
    return;
  }
  if (ctx.todayUnconfirmedAdmission) {
    const todayDisp = ctx.todayNight.disposition ?? LABEL.UNKNOWN;
    actions.push(
      `[catchup-ineligible] Do not run catch-up now: ${ctx.report.stockholmToday} admission is ` +
      `unconfirmed (${todayDisp}, windowOpen=true, catchUpEligible=${ctx.reportCatchUpEligible}); ` +
      `inspect the admission record and never backfill prior missed nights (${missedList}).`,
    );
    return;
  }
  if (!ctx.hasRegistryBlockers) {
    actions.push(
      `${GUIDANCE_TEXT.CATCHUP_INELIGIBLE_PREFIX}` +
      `catchUpEligible=${ctx.reportCatchUpEligible}); ${GUIDANCE_TEXT.CATCHUP_PRIOR_ONLY}`,
    );
  }
}

function appendStaffAndAdmissionActions(ctx, actions) {
  if (ctx.unavailableStaffDates.length > 0) {
    const cause = summarizeStaffCause(ctx.staffNights);
    actions.push(
      `[unavailable-staff] Resolve ${cause} for ${formatDateList(ctx.unavailableStaffDates)} ` +
      `(${OWNER_REF.FLEET_CMD}, worker commissioning and thermal headroom) before the next window.`,
    );
  }
  const missedDates = bucketDates(ctx.buckets, BUCKET_KEY.MISSED_ADMISSION);
  if (missedDates.length === 0) return;
  const missedList = formatDateList(missedDates);
  if (ctx.canSuggestCatchUp) {
    actions.push(
      `[missed-admission] ${missedDates.length} night(s) missed admission ` +
      `(${missedList}); bounded catch-up is eligible for ${ctx.report.stockholmToday} only ` +
      `${GUIDANCE_TEXT.CATCHUP_NEVER_BACKFILL}${OWNER_REF.APPROVAL_FILE} and commissioning ` +
      `review (${OWNER_REF.INSTALL_DOC} / ${OWNER_REF.RECOVERY_ANCHOR}; ` +
      GUIDANCE_TEXT.CATCHUP_PARKED_TAIL,
    );
    return;
  }
  actions.push(
    `[missed-admission] ${missedDates.length} night(s) missed admission ` +
    `(${missedList}); inspect controller/timer state (${OWNER_REF.INSTALL_DOC}) without ` +
    GUIDANCE_TEXT.NO_UNREVIEWED_ACTIVATE,
  );
  appendIneligibleCatchUpAction(ctx, missedList, actions);
}

function hasUnknownCoverageState(ctx) {
  return bucketDates(ctx.buckets, BUCKET_KEY.UNRECOGNIZED).length > 0 ||
    ctx.unrecognizedExecution.length > 0 || ctx.unrecognizedDelivery.length > 0 ||
    ctx.nights.length === 0 || ctx.deferredWitnessesUnknown ||
    ctx.outstandingChangesUnknown || ctx.cleanProofUnknown ||
    ctx.citationIncomplete || ctx.invalidProofs.length > 0 || ctx.citationUnknown;
}

function appendNonCommissionedControllerActions(ctx, actions) {
  if (ctx.isUncommissionedHost) {
    actions.push(`${GUIDANCE_TEXT.UNCOMMISSIONED_PREFIX}\`${OWNER_REF.STATUS_CMD}\`.`);
  } else {
    actions.push(
      `${GUIDANCE_TEXT.UNREADABLE_PREFIX}${OWNER_REF.INSTALL_DOC}) via \`${OWNER_REF.STATUS_CMD}\`.`,
    );
  }
  actions.push(`${GUIDANCE_TEXT.PROOF_REF_SYNC_PREFIX}\`${OWNER_REF.PROOF_FETCH_CMD}\`.`);
}

function appendIncompleteActions(ctx, actions) {
  if (ctx.isNonCommissionedController) {
    appendNonCommissionedControllerActions(ctx, actions);
    return;
  }
  const inProgress = bucketDates(ctx.buckets, BUCKET_KEY.IN_PROGRESS);
  if (inProgress.length > 0) {
    actions.push(
      `[in-progress] Wait for active run(s) on ${formatDateList(inProgress)} to ` +
      `${GUIDANCE_TEXT.IN_PROGRESS_TAIL}${OWNER_REF.RECOVERY_ANCHOR}).`,
    );
  }
  if (hasUnknownCoverageState(ctx)) {
    actions.push(`${GUIDANCE_TEXT.UNKNOWN_PREFIX}\`${OWNER_REF.STATUS_CMD}\`.`);
  }
}

function appendGreenOrFallbackAction(ctx, status, actions) {
  if (status === ACTION_STATUS.GREEN) {
    const coverageParts = [];
    const verifiedDates = bucketDates(ctx.buckets, BUCKET_KEY.VERIFIED);
    const validReuseDates = bucketDates(ctx.buckets, BUCKET_KEY.VALID_REUSE);
    if (verifiedDates.length > 0) {
      coverageParts.push(`verified: ${formatDateList(verifiedDates)}`);
    }
    if (validReuseDates.length > 0) {
      coverageParts.push(`valid-reuse: ${formatDateList(validReuseDates)}`);
    }
    actions.push(
      `[green] All expected nights are covered (${coverageParts.join(SEMICOLON_SPACE)}); ` +
      GUIDANCE_TEXT.GREEN_NO_ACTION,
    );
    return;
  }
  if (actions.length === 0) {
    actions.push(
      `[attention-required] Re-read coverage via \`${OWNER_REF.STATUS_CMD}\` and clear ` +
      GUIDANCE_TEXT.FALLBACK_TAIL,
    );
  }
}

/**
 * Derive a read-only action summary from an existing `nightly-coverage-status/1`
 * report object without mutating or re-deriving upstream authority.
 * @param {Object} report
 * @return {Object}
 */
export function buildNightlyActionSummary(report) {
  const ctx = deriveContext(report);
  const catchUpMatch = CATCHUP_RULES.find((rule) => rule.matches(ctx));
  const catchUp = catchUpMatch ? catchUpMatch.value : CATCHUP_STATE.INELIGIBLE;
  const statusMatch = STATUS_RULES.find((rule) => rule.matches(ctx));
  const status = statusMatch ? statusMatch.value : ACTION_STATUS.GREEN;
  const signals = collectSignals(ctx);
  const blockers = collectBlockers(ctx);
  const nextActions = [];
  appendExecutionAndDeliveryActions(ctx, nextActions);
  appendStaffAndAdmissionActions(ctx, nextActions);
  appendIncompleteActions(ctx, nextActions);
  appendGreenOrFallbackAction(ctx, status, nextActions);
  return {
    status,
    stockholmToday: report?.stockholmToday ?? LABEL.UNKNOWN,
    window: ctx.windowOpen ? LABEL.OPEN : LABEL.CLOSED,
    catchUp,
    canSuggestCatchUp: ctx.canSuggestCatchUp,
    states: {
      verified: bucketDates(ctx.buckets, BUCKET_KEY.VERIFIED).length,
      validReuse: bucketDates(ctx.buckets, BUCKET_KEY.VALID_REUSE).length,
      missedAdmission: bucketDates(ctx.buckets, BUCKET_KEY.MISSED_ADMISSION).length,
      unavailableStaff: bucketDates(ctx.buckets, BUCKET_KEY.UNAVAILABLE_STAFF).length,
      failedExecution: bucketDates(ctx.buckets, BUCKET_KEY.FAILED_EXECUTION).length,
      deliveryFailure: bucketDates(ctx.buckets, BUCKET_KEY.DELIVERY_FAILURE).length,
      incompleteOrUnknown: ctx.incompleteOrUnknown,
    },
    signals,
    blockers,
    nextActions,
  };
}

/**
 * Render the concise top-of-report human action summary for a nightly coverage
 * report.
 * @param {Object} report
 * @return {string}
 */
export function formatNightlyActionSummary(report) {
  const summary = buildNightlyActionSummary(report);
  const {states} = summary;
  const lines = [
    `${LABEL.HEADER}: status=${summary.status} (Stockholm ${summary.stockholmToday}, ` +
      `window=${summary.window}, catchUp=${summary.catchUp})`,
    `${INDENT_TWO}${LABEL.STATES}: verified=${states.verified}, ` +
      `valid-reuse=${states.validReuse}, missed-admission=${states.missedAdmission}, ` +
      `unavailable-staff=${states.unavailableStaff}, ` +
      `failed-execution=${states.failedExecution}, delivery-failure=${states.deliveryFailure}, ` +
      `incomplete-or-unknown=${states.incompleteOrUnknown}`,
    `${INDENT_TWO}${LABEL.SIGNALS}: ${summary.signals.join(SEMICOLON_SPACE) || LABEL.NONE}`,
    `${INDENT_TWO}${LABEL.BLOCKERS}: ${summary.blockers.join(SEMICOLON_SPACE) || LABEL.NONE}`,
    `${INDENT_TWO}${LABEL.NEXT_ACTIONS}:`,
    ...summary.nextActions.map((action) => `${ACTION_BULLET}${action}`),
  ];
  return lines.join(NEWLINE) + NEWLINE;
}
