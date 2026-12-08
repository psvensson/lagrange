#!/usr/bin/env node
/**
 * Fail-closed CLI gate for GCP spend custody, atomic reservation/reconciliation,
 * tracked resource identity custody, and post-create provider lifetime readback
 * verification.
 *
 * Invoked by `docs/benchmarks/cloud/provision-gcp.sh` before any `gcloud`
 * firewall or VM creation, after creation to record observed provider identities
 * and verify provider-enforced expiry/auto-delete readback, and on teardown /
 * partial-create cleanup to list tracked resources and reconcile the spend ledger.
 */
import fs from 'node:fs';
import process from 'node:process';

import {
  listTrackedCampaignResources,
  reconcileCampaignSpendAllocation,
  recordCampaignSpendResources,
  reserveCampaignSpendAllocation,
} from '../../../test/distributed/harness/scenario-b-seven-node-budget-preflight.js';
import {
  arrayFilter,
  arrayFind,
  arrayIsArray,
  arrayMap,
  numberIsFinite,
  numberIsSafeInteger,
  stringIndexOf,
  stringSlice,
  stringSplit,
  stringTrim,
} from '../../../test/distributed/harness/real-product-captured-intrinsics.js';

const USAGE_EXIT_CODE = 2;
const FAILURE_EXIT_CODE = 1;
const REQUIRED_TERMINATION_ACTION = 'DELETE';
const IMAGE_ID_RE = /^[0-9]+$/u;
const IMAGE_NAME_RE = /^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/u;
const SOURCE_IMAGE_URI_RE =
  /^(?:https:\/\/www\.googleapis\.com\/compute\/v1\/)?projects\/[^/]+\/global\/images\/([a-z](?:[-a-z0-9]{0,61}[a-z0-9])?)$/u;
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
  '--machine-type': 'machineType',
  '--boot-disk-size': 'bootDiskSize',
  '--boot-disk-type': 'bootDiskType',
  '--vm-count': 'vmCount',
  '--vm-max-run-duration-seconds': 'vmMaxRunDurationSeconds',
  '--reservation-id': 'reservationId',
  '--outcome': 'outcome',
  '--cleanup-verified': 'cleanupVerified',
  '--actual-elapsed-seconds': 'actualElapsedSeconds',
  '--note': 'note',
  '--expected-max-run-duration-seconds': 'expectedMaxRunDurationSeconds',
  '--expected-instance': 'expectedInstance',
  '--expected-source-image-id': 'expectedSourceImageId',
  '--expected-source-image-name': 'expectedSourceImageName',
  '--readback-json': 'readbackJson',
  '--firewall-rule': 'firewallRule',
  '--instances': 'instances',
  '--disks': 'disks',
  '--format': 'format',
});

const MODE_FLAGS = Object.freeze({
  '--admit': 'admit',
  '--reconcile': 'reconcile',
  '--verify-readback': 'verify-readback',
  '--verify-readback-batch': 'verify-readback-batch',
  '--record-resources': 'record-resources',
  '--list-resources': 'list-resources',
});

function parseArgs(argv) {
  const opts = {
    mode: 'admit',
    printReservationId: false,
    readbackEntries: [],
    bootDiskReadbackEntries: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (MODE_FLAGS[arg]) {
      opts.mode = MODE_FLAGS[arg];
    } else if (arg === '--print-reservation-id') {
      opts.printReservationId = true;
    } else if (arg === '--readback-entry' && argv[i + 1] !== undefined) {
      opts.readbackEntries.push(argv[i + 1]);
      i += 1;
    } else if (arg === '--boot-disk-readback-entry' && argv[i + 1] !== undefined) {
      opts.bootDiskReadbackEntries.push(argv[i + 1]);
      i += 1;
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

function parseOptionalNonNegativeNumber(raw, label) {
  if (raw === undefined || raw === null || stringTrim(String(raw)) === '') return null;
  const parsed = Number(raw);
  if (!numberIsFinite(parsed) || parsed < 0) {
    throw Object.assign(new Error(`${label} must be a non-negative number, got ${raw}`), {
      usage: true,
    });
  }
  return parsed;
}

function parseStrictBooleanFlag(raw, label) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw Object.assign(
    new Error(`${label} must be explicitly "true" or "false", got ${JSON.stringify(raw ?? '')}`),
    {usage: true},
  );
}

function parseCsvList(raw) {
  if (typeof raw !== 'string' || stringTrim(raw) === '') return [];
  return arrayFilter(arrayMap(stringSplit(raw, ','), (item) => stringTrim(item)), Boolean);
}

function extractDiskNameFromReadback(disk, instanceName) {
  if (typeof disk?.name === 'string' && stringTrim(disk.name) !== '') {
    return stringTrim(disk.name);
  }
  if (typeof disk?.source === 'string' && stringTrim(disk.source) !== '') {
    const parts = stringSplit(stringTrim(disk.source), '/');
    const leaf = parts[parts.length - 1];
    if (leaf) return leaf;
  }
  if (disk?.boot === true && typeof instanceName === 'string' && stringTrim(instanceName) !== '') {
    return stringTrim(instanceName);
  }
  return null;
}

function extractObservedDiskNames(instance, instanceName) {
  const disks = arrayIsArray(instance?.disks) ? instance.disks : [];
  const names = [];
  for (const disk of disks) {
    const diskName = extractDiskNameFromReadback(disk, instanceName);
    if (diskName) names.push(diskName);
  }
  return names;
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

function runAdmit(opts) {
  const {approval, plan, manifest, quota, ledgerPath} = loadAdmitBundle(opts);
  const decision = reserveCampaignSpendAllocation({
    ledgerPath,
    manifest,
    plan,
    approval,
    quota,
    runtimeContext: {
      requireVmCreateSpec: true,
      project: opts.project,
      account: opts.account,
      zone: opts.zone,
      clusterPrefix: opts.clusterPrefix,
      machineType: opts.machineType,
      bootDiskSize: opts.bootDiskSize,
      bootDiskType: opts.bootDiskType,
      vmCount: opts.vmCount,
      vmMaxRunDurationSeconds: opts.vmMaxRunDurationSeconds,
    },
    nowMs: Date.now(),
  });
  if (!decision.admitted) {
    process.stderr.write(`Error: ${decision.refusalCode}: ${decision.reason}\n`);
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
    resources: decision.reservation.resources,
    ledgerTotals: decision.ledgerTotals,
  })}\n`);
}

function runReconcile(opts) {
  const cleanupVerified = parseStrictBooleanFlag(opts.cleanupVerified, '--cleanup-verified');
  const actualElapsedSeconds = parseOptionalNonNegativeNumber(
    opts.actualElapsedSeconds,
    '--actual-elapsed-seconds',
  );
  const ledgerPath = opts.ledgerFile ?? process.env.GCP_SPEND_LEDGER_FILE;
  if (typeof ledgerPath !== 'string' || stringTrim(ledgerPath) === '') {
    process.stdout.write(`${JSON.stringify({reconciled: false, reason: 'no_ledger_configured'})}\n`);
    return;
  }
  const hasExplicitReservationId =
    typeof opts.reservationId === 'string' && stringTrim(opts.reservationId) !== '';
  const result = reconcileCampaignSpendAllocation({
    ledgerPath,
    reservationId: hasExplicitReservationId ? opts.reservationId : null,
    clusterPrefix: opts.clusterPrefix ?? null,
    outcome: opts.outcome ?? 'torn-down',
    actualElapsedSeconds,
    cleanupVerified,
    note: opts.note ?? null,
  });
  if (!result.reconciled &&
      (hasExplicitReservationId || result.reason === 'already_verified_immutable')) {
    const failedId = opts.reservationId ?? result.reservationId ?? 'unknown';
    process.stderr.write(
      `Error: could not reconcile spend reservation ${failedId}` +
      ` (${result.reason ?? 'not_found'})\n`,
    );
    process.exitCode = FAILURE_EXIT_CODE;
    return;
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function runRecordResources(opts) {
  const ledgerPath = opts.ledgerFile ?? process.env.GCP_SPEND_LEDGER_FILE;
  if (typeof ledgerPath !== 'string' || stringTrim(ledgerPath) === '') {
    throw Object.assign(new Error('GCP_SPEND_LEDGER_FILE is not set'), {usage: true});
  }
  const result = recordCampaignSpendResources({
    ledgerPath,
    reservationId: opts.reservationId ?? null,
    clusterPrefix: opts.clusterPrefix ?? null,
    firewallRule: opts.firewallRule ?? null,
    instances: parseCsvList(opts.instances),
    disks: parseCsvList(opts.disks),
  });
  if (!result.recorded) {
    process.stderr.write(
      `Error: could not record resources; reservation not found (${result.reservationId})\n`,
    );
    process.exitCode = FAILURE_EXIT_CODE;
    return;
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function writeTrackedResourceLines(tracked) {
  if (!tracked.found) return;
  const lines = [];
  if (tracked.reservationId) lines.push(`reservation ${tracked.reservationId}`);
  if (tracked.project) lines.push(`project ${tracked.project}`);
  if (tracked.zone) lines.push(`zone ${tracked.zone}`);
  for (const rule of tracked.firewallRules) lines.push(`firewall ${rule}`);
  for (const instance of tracked.instances) lines.push(`instance ${instance}`);
  for (const disk of tracked.disks) lines.push(`disk ${disk}`);
  if (lines.length > 0) process.stdout.write(`${lines.join('\n')}\n`);
}

function runListResources(opts) {
  const ledgerPath = opts.ledgerFile ?? process.env.GCP_SPEND_LEDGER_FILE;
  if (typeof ledgerPath !== 'string' || stringTrim(ledgerPath) === '') {
    throw Object.assign(new Error('GCP_SPEND_LEDGER_FILE is not set'), {usage: true});
  }
  const tracked = listTrackedCampaignResources({
    ledgerPath,
    reservationId: opts.reservationId ?? null,
    clusterPrefix: opts.clusterPrefix ?? null,
  });
  if (opts.format === 'lines') {
    writeTrackedResourceLines(tracked);
    return;
  }
  process.stdout.write(`${JSON.stringify(tracked)}\n`);
}

function parseExpectedMaxRunDurationSeconds(raw) {
  const expectedSeconds = Number(raw);
  if (!numberIsSafeInteger(expectedSeconds) || expectedSeconds < 1) {
    throw Object.assign(
      new Error(`expected maxRunDuration seconds must be a positive integer, got ${raw}`),
      {usage: true},
    );
  }
  return expectedSeconds;
}

function findInstanceNameViolation(instance, name, expectedInstance) {
  if (!instance || typeof instance !== 'object' || arrayIsArray(instance)) {
    return `VM ${name} readback payload is not a JSON object`;
  }
  const observedName = typeof instance.name === 'string' ? stringTrim(instance.name) : '';
  if (expectedInstance !== null && observedName !== expectedInstance) {
    return `VM ${expectedInstance} readback instance name (${observedName || 'missing'}) ` +
      `!= expected (${expectedInstance})`;
  }
  if (observedName === '') {
    return `VM ${name} readback is missing instance name`;
  }
  return null;
}

function findReadbackViolation(instance, name, expectedSeconds, expectedInstance = null) {
  const nameViolation = findInstanceNameViolation(instance, name, expectedInstance);
  if (nameViolation) return nameViolation;
  const scheduling = instance.scheduling ?? {};
  const actualSeconds = parseSecondsField(scheduling.maxRunDuration);
  if (actualSeconds !== expectedSeconds) {
    return `VM ${name} readback maxRunDuration (${actualSeconds}) != expected (${expectedSeconds})`;
  }
  if (scheduling.instanceTerminationAction !== REQUIRED_TERMINATION_ACTION) {
    return `VM ${name} readback instanceTerminationAction ` +
      `(${scheduling.instanceTerminationAction}) != ${REQUIRED_TERMINATION_ACTION}`;
  }
  const disks = arrayIsArray(instance.disks) ? instance.disks : [];
  const bootDisk = arrayFind(disks, (disk) => disk?.boot === true);
  if (!bootDisk || bootDisk.autoDelete !== true) {
    return `VM ${name} readback bootDisk.autoDelete is not true`;
  }
  return null;
}

function readTrimmedString(value) {
  return typeof value === 'string' ? stringTrim(value) : '';
}

function extractInstanceAddresses(instance, name) {
  const ifaces = arrayIsArray(instance?.networkInterfaces) ? instance.networkInterfaces : [];
  const primary = ifaces[0] ?? null;
  const internalIp = readTrimmedString(primary?.networkIP);
  const accessConfigs = arrayIsArray(primary?.accessConfigs) ? primary.accessConfigs : [];
  const externalIp = readTrimmedString(accessConfigs[0]?.natIP);
  if (!internalIp || !externalIp) {
    return {
      internalIp,
      externalIp,
      error: `VM ${name} has no internal or external address ` +
        `(internal '${internalIp}', external '${externalIp}')`,
    };
  }
  if (/[\s,]/u.test(internalIp) || /[\s,]/u.test(externalIp)) {
    return {
      internalIp,
      externalIp,
      error: `VM ${name} has malformed internal or external address ` +
        `(internal '${internalIp}', external '${externalIp}')`,
    };
  }
  return {internalIp, externalIp, error: null};
}

function parseReadbackEntryArg(raw, flagName = '--readback-entry') {
  const eq = stringIndexOf(raw, '=');
  if (eq <= 0) {
    throw Object.assign(
      new Error(`${flagName} must have form <instance>=<jsonPath>, got ${raw}`),
      {usage: true},
    );
  }
  const expectedInstance = stringTrim(stringSlice(raw, 0, eq));
  const filePath = stringTrim(stringSlice(raw, eq + 1));
  if (!expectedInstance || !filePath) {
    throw Object.assign(
      new Error(`${flagName} must have non-empty instance and path, got ${raw}`),
      {usage: true},
    );
  }
  return {expectedInstance, filePath};
}

function recordObservedReadbackIfConfigured(opts, instances, observedDisks) {
  const ledgerPath = opts.ledgerFile;
  if (typeof ledgerPath !== 'string' || stringTrim(ledgerPath) === '') return true;
  const recorded = recordCampaignSpendResources({
    ledgerPath,
    reservationId: opts.reservationId ?? null,
    clusterPrefix: opts.clusterPrefix ?? null,
    instances,
    disks: observedDisks,
  });
  if (!recorded.recorded) {
    process.stderr.write(
      `Error: could not record observed readback resources for VMs ${instances.join(', ')} ` +
      `in ${ledgerPath}\n`,
    );
    process.exitCode = FAILURE_EXIT_CODE;
    return false;
  }
  return true;
}

function runVerifyReadback(opts) {
  const expectedSeconds = parseExpectedMaxRunDurationSeconds(opts.expectedMaxRunDurationSeconds);
  const rawText = opts.readbackJson !== undefined ?
    opts.readbackJson : fs.readFileSync(0, 'utf8');
  const instance = JSON.parse(rawText);
  const expectedInstance = typeof opts.expectedInstance === 'string' &&
    stringTrim(opts.expectedInstance) !== '' ? stringTrim(opts.expectedInstance) : null;
  const name = expectedInstance ?? instance?.name ?? 'unknown';
  const violation = findReadbackViolation(instance, name, expectedSeconds, expectedInstance);
  if (violation) {
    process.stderr.write(`Error: ${violation}\n`);
    process.exitCode = FAILURE_EXIT_CODE;
    return;
  }
  const observedDisks = extractObservedDiskNames(instance, name);
  if (!recordObservedReadbackIfConfigured(opts, [name], observedDisks)) return;
  process.stdout.write(`${JSON.stringify({
    verified: true,
    instance: name,
    observedDisks,
    maxRunDurationSeconds: expectedSeconds,
    instanceTerminationAction: REQUIRED_TERMINATION_ACTION,
    bootDiskAutoDelete: true,
  })}\n`);
}

function parseBatchEntries(rawEntries) {
  if (!arrayIsArray(rawEntries) || rawEntries.length === 0) {
    throw Object.assign(
      new Error('--verify-readback-batch requires at least one --readback-entry'),
      {usage: true},
    );
  }
  const seen = new Set();
  const entries = [];
  for (const raw of rawEntries) {
    const entry = parseReadbackEntryArg(raw);
    if (seen.has(entry.expectedInstance)) {
      throw Object.assign(
        new Error(`duplicate --readback-entry for instance ${entry.expectedInstance}`),
        {usage: true},
      );
    }
    seen.add(entry.expectedInstance);
    entries.push(entry);
  }
  return entries;
}

function indexBootDiskEntries(rawDiskEntries, entries) {
  const knownInstances = new Set(arrayMap(entries, (entry) => entry.expectedInstance));
  const bootDiskByInstance = new Map();
  for (const raw of rawDiskEntries) {
    const parsed = parseReadbackEntryArg(raw, '--boot-disk-readback-entry');
    if (bootDiskByInstance.has(parsed.expectedInstance)) {
      throw Object.assign(
        new Error(`duplicate --boot-disk-readback-entry for instance ${parsed.expectedInstance}`),
        {usage: true},
      );
    }
    if (!knownInstances.has(parsed.expectedInstance)) {
      throw Object.assign(
        new Error(
          `--boot-disk-readback-entry instance ${parsed.expectedInstance} has no matching ` +
          '--readback-entry',
        ),
        {usage: true},
      );
    }
    bootDiskByInstance.set(parsed.expectedInstance, parsed.filePath);
  }
  return bootDiskByInstance;
}

function parseExpectedSourceImageSpec(opts, entries) {
  const expectedSourceImageId = readTrimmedString(opts.expectedSourceImageId);
  const expectedSourceImageName = readTrimmedString(opts.expectedSourceImageName);
  const rawDiskEntries = arrayIsArray(opts.bootDiskReadbackEntries) ?
    opts.bootDiskReadbackEntries : [];
  if (!expectedSourceImageId && !expectedSourceImageName && rawDiskEntries.length === 0) {
    return null;
  }
  if (!IMAGE_ID_RE.test(expectedSourceImageId)) {
    throw Object.assign(
      new Error(
        '--expected-source-image-id must be a numeric image ID when boot-disk image ' +
        `verification is active, got ${JSON.stringify(opts.expectedSourceImageId ?? '')}`,
      ),
      {usage: true},
    );
  }
  if (!IMAGE_NAME_RE.test(expectedSourceImageName)) {
    throw Object.assign(
      new Error(
        '--expected-source-image-name must be a valid image name when boot-disk image ' +
        `verification is active, got ${JSON.stringify(opts.expectedSourceImageName ?? '')}`,
      ),
      {usage: true},
    );
  }
  return {
    expectedSourceImageId,
    expectedSourceImageName,
    bootDiskByInstance: indexBootDiskEntries(rawDiskEntries, entries),
  };
}

function readBootDiskJson(expectedInstance, diskPath) {
  if (!diskPath) {
    return {
      error: `VM ${expectedInstance} boot-disk readback entry is missing ` +
        '(cannot verify boot-disk sourceImageId)',
    };
  }
  let disk;
  try {
    if (!fs.existsSync(diskPath)) {
      return {
        error: `VM ${expectedInstance} boot-disk readback file ${diskPath} does not exist`,
      };
    }
    disk = JSON.parse(fs.readFileSync(diskPath, 'utf8'));
  } catch (error) {
    return {
      error: `VM ${expectedInstance} boot-disk readback JSON invalid: ${error.message}`,
    };
  }
  if (!disk || typeof disk !== 'object' || arrayIsArray(disk)) {
    return {error: `VM ${expectedInstance} boot-disk readback payload is not a JSON object`};
  }
  return {disk, error: null};
}

function readBootDiskImageId(disk) {
  const raw = disk.sourceImageId;
  return raw !== undefined && raw !== null ? readTrimmedString(String(raw)) : '';
}

function verifyBootDiskSourceImage(
  expectedInstance, expectedBootDiskName, diskPath, expectedImage,
) {
  const loaded = readBootDiskJson(expectedInstance, diskPath);
  if (loaded.error) return {error: loaded.error};
  const {disk} = loaded;
  const observedDiskName = readTrimmedString(disk.name);
  if (observedDiskName !== expectedBootDiskName) {
    return {
      error: `VM ${expectedInstance} boot-disk readback disk name ` +
        `(${observedDiskName || 'missing'}) != expected (${expectedBootDiskName})`,
    };
  }
  const observedImageId = readBootDiskImageId(disk);
  if (observedImageId !== expectedImage.expectedSourceImageId) {
    return {
      error: `VM ${expectedInstance} boot-disk readback sourceImageId ` +
        `(${observedImageId || 'missing'}) != expected (${expectedImage.expectedSourceImageId})`,
    };
  }
  const observedSourceImage = readTrimmedString(disk.sourceImage);
  const uriMatch = SOURCE_IMAGE_URI_RE.exec(observedSourceImage);
  const observedImageName = uriMatch ? uriMatch[1] : '';
  if (observedImageName !== expectedImage.expectedSourceImageName) {
    return {
      error: `VM ${expectedInstance} boot-disk readback sourceImage ` +
        `(${observedSourceImage || 'missing'}) does not match expected image name ` +
        `(${expectedImage.expectedSourceImageName})`,
    };
  }
  return {error: null, sourceImageId: observedImageId, sourceImage: observedSourceImage};
}

function readAndVerifyBatchEntry(entry, expectedSeconds, expectedImageSpec = null) {
  const {expectedInstance, filePath} = entry;
  let instance;
  try {
    if (!fs.existsSync(filePath)) {
      return {error: `VM ${expectedInstance} readback file ${filePath} does not exist`};
    }
    instance = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    return {error: `VM ${expectedInstance} readback JSON invalid: ${error.message}`};
  }
  const nameViolation = findInstanceNameViolation(instance, expectedInstance, expectedInstance);
  if (nameViolation) {
    return {error: nameViolation};
  }
  const observedDisks = extractObservedDiskNames(instance, expectedInstance);
  const observed = {
    instance: expectedInstance,
    observedDisks,
  };
  const violation = findReadbackViolation(
    instance, expectedInstance, expectedSeconds, expectedInstance,
  );
  if (violation) return {error: violation, observed};
  const addresses = extractInstanceAddresses(instance, expectedInstance);
  if (addresses.error) return {error: addresses.error, observed};
  const record = {
    instance: expectedInstance,
    internalIp: addresses.internalIp,
    externalIp: addresses.externalIp,
    observedDisks,
    maxRunDurationSeconds: expectedSeconds,
    instanceTerminationAction: REQUIRED_TERMINATION_ACTION,
    bootDiskAutoDelete: true,
  };
  if (expectedImageSpec !== null) {
    const disks = arrayIsArray(instance.disks) ? instance.disks : [];
    const bootDisk = arrayFind(disks, (disk) => disk?.boot === true);
    const bootDiskName = extractDiskNameFromReadback(bootDisk, expectedInstance) ??
      expectedInstance;
    const diskCheck = verifyBootDiskSourceImage(
      expectedInstance,
      bootDiskName,
      expectedImageSpec.bootDiskByInstance.get(expectedInstance) ?? null,
      expectedImageSpec,
    );
    if (diskCheck.error) return {error: diskCheck.error, observed};
    record.sourceImageId = diskCheck.sourceImageId;
    record.sourceImage = diskCheck.sourceImage;
  }
  return {error: null, observed, record};
}

function runVerifyReadbackBatch(opts) {
  const expectedSeconds = parseExpectedMaxRunDurationSeconds(opts.expectedMaxRunDurationSeconds);
  const format = opts.format ?? 'json';
  if (format !== 'json' && format !== 'addresses') {
    throw Object.assign(
      new Error(`--verify-readback-batch --format must be "json" or "addresses", got ${format}`),
      {usage: true},
    );
  }
  const entries = parseBatchEntries(opts.readbackEntries);
  const expectedImageSpec = parseExpectedSourceImageSpec(opts, entries);
  const verified = [];
  const allInstances = [];
  const allDisks = [];
  let firstError = null;
  for (const entry of entries) {
    const checked = readAndVerifyBatchEntry(entry, expectedSeconds, expectedImageSpec);
    if (checked.observed) {
      allInstances.push(checked.observed.instance);
      for (const disk of checked.observed.observedDisks) allDisks.push(disk);
    }
    if (checked.error) {
      if (firstError === null) firstError = checked.error;
      continue;
    }
    verified.push(checked.record);
  }
  if (allInstances.length > 0 || allDisks.length > 0) {
    if (!recordObservedReadbackIfConfigured(opts, allInstances, allDisks)) return;
  }
  if (firstError !== null) {
    process.stderr.write(`Error: ${firstError}\n`);
    process.exitCode = FAILURE_EXIT_CODE;
    return;
  }
  if (format === 'addresses') {
    const lines = arrayMap(verified, (item) => `${item.internalIp} ${item.externalIp}`);
    process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify({
    verified: true,
    count: verified.length,
    instances: verified,
  })}\n`);
}

const MODE_HANDLERS = Object.freeze({
  'admit': runAdmit,
  'reconcile': runReconcile,
  'verify-readback': runVerifyReadback,
  'verify-readback-batch': runVerifyReadbackBatch,
  'record-resources': runRecordResources,
  'list-resources': runListResources,
});

try {
  const opts = parseArgs(process.argv.slice(2));
  MODE_HANDLERS[opts.mode](opts);
} catch (error) {
  process.stderr.write(`Error: ${error.message}\n`);
  process.exitCode = error?.usage ? USAGE_EXIT_CODE : FAILURE_EXIT_CODE;
}
