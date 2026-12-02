#!/usr/bin/env node
/**
 * Fail-closed CLI gate for GCP spend custody, atomic reservation/reconciliation,
 * and post-create provider lifetime readback verification.
 *
 * Invoked by `docs/benchmarks/cloud/provision-gcp.sh` before any `gcloud`
 * firewall or VM creation, after VM creation to verify provider-enforced
 * expiry/auto-delete readback, and on teardown/partial-create cleanup to
 * reconcile the spend ledger unconditionally.
 */
import fs from 'node:fs';
import process from 'node:process';

import {
  reconcileCampaignSpendAllocation,
  reserveCampaignSpendAllocation,
} from '../../../test/distributed/harness/scenario-b-seven-node-budget-preflight.js';
import {
  arrayFind,
  arrayIsArray,
  numberIsFinite,
  numberIsSafeInteger,
  stringTrim,
} from '../../../test/distributed/harness/real-product-captured-intrinsics.js';

const USAGE_EXIT_CODE = 2;
const FAILURE_EXIT_CODE = 1;
const REQUIRED_TERMINATION_ACTION = 'DELETE';
const FLAG_MAP = Object.freeze({
  '--approval-file': 'approvalFile',
  '--plan-file': 'planFile',
  '--manifest-file': 'manifestFile',
  '--quota-file': 'quotaFile',
  '--ledger-file': 'ledgerFile',
  '--project': 'project',
  '--account': 'account',
  '--zone': 'zone',
  '--cluster-prefix': 'clusterPrefix',
  '--vm-count': 'vmCount',
  '--vm-max-run-duration-seconds': 'vmMaxRunDurationSeconds',
  '--now-ms': 'nowMs',
  '--reservation-id': 'reservationId',
  '--outcome': 'outcome',
  '--cleanup-verified': 'cleanupVerified',
  '--note': 'note',
  '--expected-max-run-duration-seconds': 'expectedMaxRunDurationSeconds',
  '--expected-instance': 'expectedInstance',
  '--readback-json': 'readbackJson',
});

const MODE_FLAGS = Object.freeze({
  '--admit': 'admit',
  '--reconcile': 'reconcile',
  '--verify-readback': 'verify-readback',
});

function parseArgs(argv) {
  const opts = {mode: 'admit', printReservationId: false};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (MODE_FLAGS[arg]) {
      opts.mode = MODE_FLAGS[arg];
    } else if (arg === '--print-reservation-id') {
      opts.printReservationId = true;
    } else if (FLAG_MAP[arg] && argv[i + 1] !== undefined) {
      opts[FLAG_MAP[arg]] = argv[i + 1];
      i += 1;
    } else {
      throw Object.assign(new Error(`unknown or incomplete argument ${arg}`), {usage: true});
    }
  }
  return opts;
}

function readRequiredJsonFile(filePath, label) {
  if (typeof filePath !== 'string' || stringTrim(filePath) === '') {
    throw Object.assign(new Error(`${label} is not set`), {usage: true});
  }
  if (!fs.existsSync(filePath)) {
    throw Object.assign(new Error(`${label} ${filePath} does not exist`), {usage: true});
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function parseSecondsField(raw) {
  if (numberIsSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw === 'string') {
    const trimmed = stringTrim(raw);
    const match = /^([1-9][0-9]*)s?$/u.exec(trimmed);
    if (match) return Number(match[1]);
  }
  if (raw && typeof raw === 'object') {
    return parseSecondsField(raw.seconds);
  }
  return null;
}

function loadAdmitBundle(opts) {
  return {
    approval: readRequiredJsonFile(
      opts.approvalFile ?? process.env.GCP_SPEND_APPROVAL_FILE,
      'GCP_SPEND_APPROVAL_FILE',
    ),
    plan: readRequiredJsonFile(
      opts.planFile ?? process.env.GCP_SPEND_PLAN_FILE,
      'GCP_SPEND_PLAN_FILE',
    ),
    manifest: readRequiredJsonFile(
      opts.manifestFile ?? process.env.GCP_SPEND_MANIFEST_FILE,
      'GCP_SPEND_MANIFEST_FILE',
    ),
    quota: readRequiredJsonFile(
      opts.quotaFile ?? process.env.GCP_SPEND_QUOTA_FILE,
      'GCP_SPEND_QUOTA_FILE',
    ),
    ledgerPath: opts.ledgerFile ?? process.env.GCP_SPEND_LEDGER_FILE,
  };
}

function checkRuntimeVmCountAndLifetime(opts, decision, ledgerPath, nowMs) {
  const plannedVms = decision.recomputedPlan.topology.totalClusterVmCount;
  if (opts.vmCount !== undefined && Number(opts.vmCount) !== plannedVms) {
    reconcileCampaignSpendAllocation({
      ledgerPath,
      reservationId: decision.reservation.reservationId,
      outcome: 'vm-count-mismatch-aborted',
      cleanupVerified: true,
      note: `CLUSTER_VM_COUNT ${opts.vmCount} != planned ${plannedVms}`,
      nowMs,
    });
    return `refused_plan_integrity_mismatch: CLUSTER_VM_COUNT (${opts.vmCount}) ` +
      `does not match planned cluster VM count (${plannedVms})`;
  }
  const plannedLifetime = decision.recomputedPlan.providerLifetimeContract.vmMaxRunDurationSeconds;
  if (opts.vmMaxRunDurationSeconds !== undefined &&
      Number(opts.vmMaxRunDurationSeconds) !== plannedLifetime) {
    reconcileCampaignSpendAllocation({
      ledgerPath,
      reservationId: decision.reservation.reservationId,
      outcome: 'lifetime-mismatch-aborted',
      cleanupVerified: true,
      note: `VM_MAX_RUN_DURATION_SECONDS ${opts.vmMaxRunDurationSeconds} != ${plannedLifetime}`,
      nowMs,
    });
    return 'refused_over_budget_lifetime: VM_MAX_RUN_DURATION_SECONDS ' +
      `(${opts.vmMaxRunDurationSeconds}) does not match planned lifetime (${plannedLifetime})`;
  }
  return null;
}

function runAdmit(opts) {
  const {approval, plan, manifest, quota, ledgerPath} = loadAdmitBundle(opts);
  const parsedNow = opts.nowMs !== undefined ? Number(opts.nowMs) : Date.now();
  const nowMs = numberIsFinite(parsedNow) ? parsedNow : Date.now();
  const decision = reserveCampaignSpendAllocation({
    ledgerPath,
    manifest,
    plan,
    approval,
    quota,
    runtimeContext: {
      project: opts.project,
      account: opts.account,
      zone: opts.zone,
      clusterPrefix: opts.clusterPrefix,
    },
    nowMs,
  });
  if (!decision.admitted) {
    process.stderr.write(`Error: ${decision.refusalCode}: ${decision.reason}\n`);
    process.exitCode = USAGE_EXIT_CODE;
    return;
  }
  const mismatch = checkRuntimeVmCountAndLifetime(opts, decision, ledgerPath, nowMs);
  if (mismatch) {
    process.stderr.write(`Error: ${mismatch}\n`);
    process.exitCode = USAGE_EXIT_CODE;
    return;
  }
  if (opts.printReservationId) {
    process.stdout.write(`${decision.reservation.reservationId}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify({
    admitted: true,
    reservationId: decision.reservation.reservationId,
    planDigest: decision.planDigest,
    manifestDigest: decision.manifestDigest,
    ledgerTotals: decision.ledgerTotals,
  })}\n`);
}

function runReconcile(opts) {
  const ledgerPath = opts.ledgerFile ?? process.env.GCP_SPEND_LEDGER_FILE;
  if (typeof ledgerPath !== 'string' || stringTrim(ledgerPath) === '') {
    process.stdout.write(`${JSON.stringify({reconciled: false, reason: 'no_ledger_configured'})}\n`);
    return;
  }
  const result = reconcileCampaignSpendAllocation({
    ledgerPath,
    reservationId: opts.reservationId ?? null,
    clusterPrefix: opts.clusterPrefix ?? null,
    outcome: opts.outcome ?? 'torn-down',
    cleanupVerified: opts.cleanupVerified !== 'false',
    note: opts.note ?? null,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function findReadbackViolation(instance, name, expectedSeconds) {
  const scheduling = instance?.scheduling ?? {};
  const actualSeconds = parseSecondsField(scheduling.maxRunDuration);
  if (actualSeconds !== expectedSeconds) {
    return `VM ${name} readback maxRunDuration (${actualSeconds}) != expected (${expectedSeconds})`;
  }
  if (scheduling.instanceTerminationAction !== REQUIRED_TERMINATION_ACTION) {
    return `VM ${name} readback instanceTerminationAction ` +
      `(${scheduling.instanceTerminationAction}) != ${REQUIRED_TERMINATION_ACTION}`;
  }
  const disks = arrayIsArray(instance?.disks) ? instance.disks : [];
  const bootDisk = arrayFind(disks, (disk) => disk?.boot === true);
  if (!bootDisk || bootDisk.autoDelete !== true) {
    return `VM ${name} readback bootDisk.autoDelete is not true`;
  }
  return null;
}

function runVerifyReadback(opts) {
  const expectedSeconds = Number(opts.expectedMaxRunDurationSeconds);
  if (!numberIsSafeInteger(expectedSeconds) || expectedSeconds < 1) {
    throw Object.assign(
      new Error(`expected maxRunDuration seconds must be a positive integer, got ${opts.expectedMaxRunDurationSeconds}`),
      {usage: true},
    );
  }
  const rawText = opts.readbackJson !== undefined ?
    opts.readbackJson : fs.readFileSync(0, 'utf8');
  const instance = JSON.parse(rawText);
  const name = opts.expectedInstance ?? instance?.name ?? 'unknown';
  const violation = findReadbackViolation(instance, name, expectedSeconds);
  if (violation) {
    process.stderr.write(`Error: ${violation}\n`);
    process.exitCode = FAILURE_EXIT_CODE;
    return;
  }
  process.stdout.write(`${JSON.stringify({
    verified: true,
    instance: name,
    maxRunDurationSeconds: expectedSeconds,
    instanceTerminationAction: REQUIRED_TERMINATION_ACTION,
    bootDiskAutoDelete: true,
  })}\n`);
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.mode === 'admit') {
    runAdmit(opts);
  } else if (opts.mode === 'reconcile') {
    runReconcile(opts);
  } else {
    runVerifyReadback(opts);
  }
} catch (error) {
  process.stderr.write(`Error: ${error.message}\n`);
  process.exitCode = error?.usage ? USAGE_EXIT_CODE : FAILURE_EXIT_CODE;
}
