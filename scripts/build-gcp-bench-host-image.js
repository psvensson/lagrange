#!/usr/bin/env node

import {execFileSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {ACTION, authorizeAction, isAuthorized} from './action-authority.js';
import {
  gcpVmLifetimeGcloudArgs,
  parseGcpVmMaxRunDurationSeconds,
} from '../test/distributed/harness/gcp-vm-lifetime.js';

import {
  BOOLEAN_FLAGS, BUILDER_PURPOSE, BUILD_OPTION_DEFAULTS, C, DEFAULT_BOOT_DISK_SIZE_GB,
  DEFAULT_BOOT_DISK_TYPE, DEFAULT_BUILDER_MAX_RUN_DURATION_SECONDS, DEFAULT_MACHINE_TYPE,
  DEFAULT_SOURCE_IMAGE_FAMILY, DEFAULT_SOURCE_IMAGE_PROJECT, DEFAULT_STORAGE_LOCATION,
  DEFAULT_VALIDATOR_MACHINE_TYPE, DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS, DEFAULT_ZONE,
  ERRORS, GCLOUD, GIT_REV_PARSE_HEAD, IMAGE_FAMILY, IMAGE_NAME_PREFIX, IMAGE_PURPOSE, LABEL,
  META, NODE_VERSION, PATTERNS, PLAN_DEFAULTS, PREPARED_VALIDATION_STARTUP_SCRIPT,
  RAW_ARG_DEFAULTS, READY_MARKER, REMOTE_VALIDATION_PROBE_PYTHON, REQUIRED_VALIDATE_FIELDS,
  SSH_FLAGS, STARTUP_SCRIPT_PATH, USAGE_TEXT, VALIDATE_OPTION_DEFAULTS, VALIDATOR_PURPOSE,
  VALUE_FLAGS,
} from './gcp-bench-host-image-constants.js';
import {
  buildCostEstimate,
  buildImageOperationSpendPlan,
  commitImageSpendReservation,
  loadAndVerifySpendCustody,
  reconcileImageSpendReservation,
  recordImageSpendInstance,
} from './gcp-bench-host-image-spend.js';

const roundScaled = (value, scale) => Math.round(value * scale) / scale;
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const delay = (durationMs) => new Promise((resolve) => setTimeout(resolve, durationMs));
const execCmd = (bin, timeout) => (args, opts = {}) =>
  execFileSync(bin, args, {encoding: C.encoding, timeout, ...opts});
const runGcloud = execCmd(GCLOUD.binary, C.commandTimeoutMs);
const runSshCommand = execCmd(C.sshBin, C.sshCommandTimeoutMs);
const recipeSha256 = (script) => createHash(C.hashAlg).update(script).digest(C.hashEnc);
const definitionHash = (script) => recipeSha256(script).slice(0, C.hashLen);
const shellQuote = (v) =>
  `${C.singleQuote}${String(v).split(C.singleQuote).join(C.escapedSingleQuote)}${C.singleQuote}`;

function optionValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith(C.optionPrefix)) throw new Error(`${flag} requires a value`);
  return value;
}

function parsePositiveIntOption(raw, flag) {
  if (typeof raw !== 'string' || !PATTERNS.positiveInt.test(raw)) {
    throw new Error(`${flag} must be a positive whole integer, got ${JSON.stringify(raw)}`);
  }
  return Number(raw);
}

function assertRequiredValidateFlags(raw) {
  for (const [field, flag] of REQUIRED_VALIDATE_FIELDS) {
    if (!raw[field]) throw new Error(`${flag} is required with --validate`);
  }
}

function validateParsedCombinations(raw) {
  if (raw.plan && raw.validate) throw new Error(ERRORS.planAndValidateConflict);
  if (!raw.project) throw new Error(ERRORS.projectRequired);
  if (raw.containerCommand && !raw.containerImage) {
    throw new Error(ERRORS.containerCommandRequiresImage);
  }
  if (raw.compareValidationJson && !raw.validate) {
    throw new Error(ERRORS.compareValidationRequiresValidate);
  }
  if (raw.validate) assertRequiredValidateFlags(raw);
}

function resolveParsedBounds(raw) {
  const defaultDuration = raw.validate ?
    DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS : DEFAULT_BUILDER_MAX_RUN_DURATION_SECONDS;
  const maxRunDurationSeconds = raw.maxRunDurationSecondsRaw === null ? defaultDuration :
    parseGcpVmMaxRunDurationSeconds(raw.maxRunDurationSecondsRaw, C.lifetimeLabel);
  const valRaw = raw.validatorMaxRunDurationSecondsRaw;
  const validatorMaxRunDurationSeconds = valRaw === null ?
    DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS :
    parseGcpVmMaxRunDurationSeconds(valRaw, C.validatorLifetimeLabel);
  const bootDiskSizeGb = raw.bootDiskSizeGbRaw === null ?
    DEFAULT_BOOT_DISK_SIZE_GB : parsePositiveIntOption(raw.bootDiskSizeGbRaw, C.bootDiskSizeFlag);
  return {maxRunDurationSeconds, validatorMaxRunDurationSeconds, bootDiskSizeGb};
}

function finalizeParsedArgs(raw) {
  if (raw.help) return {...raw, maxRunDurationSeconds: DEFAULT_BUILDER_MAX_RUN_DURATION_SECONDS};
  validateParsedCombinations(raw);
  const bounds = resolveParsedBounds(raw);
  const defaultMachine = raw.validate ? DEFAULT_VALIDATOR_MACHINE_TYPE : DEFAULT_MACHINE_TYPE;
  const {bootDiskSizeGbRaw: _b, maxRunDurationSecondsRaw: _m,
    validatorMaxRunDurationSecondsRaw: _v, ...rest} = raw;
  return {...rest, ...bounds, machineType: raw.machineType || defaultMachine};
}

function parseArgs(argv = []) {
  const raw = {...RAW_ARG_DEFAULTS};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (Object.hasOwn(BOOLEAN_FLAGS, flag)) raw[BOOLEAN_FLAGS[flag]] = true;
    else if (Object.hasOwn(VALUE_FLAGS, flag)) {
      raw[VALUE_FLAGS[flag]] = optionValue(argv, index, flag);
      index += 1;
    } else throw new Error(`Unknown argument: ${flag}`);
  }
  return finalizeParsedArgs(raw);
}

const defaultImageName = (script, now = new Date()) =>
  `${IMAGE_NAME_PREFIX}-${now.toISOString().slice(0, C.isoDateEnd).replaceAll(C.hyphen, '')}` +
  `-${definitionHash(script)}`;

function resolveGitHeadCommit() {
  const out = execFileSync(C.gitBin, GIT_REV_PARSE_HEAD, {
    encoding: C.encoding, timeout: C.gitTimeoutMs,
  }).trim();
  if (!out) throw new Error(ERRORS.gitCommitMissing);
  return out;
}

function resolveRecipeInfo(args, hooks = {}) {
  const startupScript = hooks.startupScript ?? fs.readFileSync(STARTUP_SCRIPT_PATH, C.encoding);
  const fullSha = recipeSha256(startupScript);
  const commitFn = hooks.resolveRecipeCommit || resolveGitHeadCommit;
  const commit = (args.recipeCommit || commitFn()).trim();
  if (!PATTERNS.recipeCommit.test(commit)) throw new Error(`Invalid --recipe-commit: ${commit}`);
  const shortCommit = commit.slice(0, C.shortCommitLen).toLowerCase();
  if (!PATTERNS.gcpLabelValue.test(shortCommit)) throw new Error(`Invalid recipe commit label value: ${shortCommit}`);
  return {
    startupScript, sha256: fullSha,
    definitionHash: fullSha.slice(0, C.hashLen), commit, shortCommit,
  };
}

function assertCloudProvisionAuthorized(project, env = process.env) {
  const decision = authorizeAction({
    action: ACTION.PROVISION_CLOUD_HOSTS,
    signal: {action: ACTION.PROVISION_CLOUD_HOSTS, project: env[C.cloudAuthEnv]},
    context: {project},
  });
  if (!isAuthorized(decision)) {
    throw new Error(`${C.refusedPrefix}${project} is ${decision.outcome}: ${decision.because}`);
  }
}

function resolveRunId(raw) {
  const runId = raw ?? randomBytes(C.runIdRandomBytes).toString(C.hashEnc);
  if (typeof runId !== 'string' || !PATTERNS.runId.test(runId)) {
    throw new Error(`Invalid runId: ${runId}`);
  }
  return runId;
}

function ownedVmPrefix(imageName, marker, suffixLen) {
  if (!PATTERNS.gceName.test(imageName)) {
    throw new Error(`Invalid --image-name (must be a valid GCE name <= 63 chars): ${imageName}`);
  }
  const maxPrefix = C.maxGceNameLen - marker.length - suffixLen;
  return `${imageName.slice(0, maxPrefix).replace(PATTERNS.trailingHyphens, '')}${marker}`;
}

function buildOwnedVmName(imageName, marker, runId) {
  const name = `${ownedVmPrefix(imageName, marker, runId.length)}${runId}`;
  if (!PATTERNS.gceName.test(name)) {
    throw new Error(`Derived VM name is invalid: ${name}`);
  }
  return name;
}

function pickDefined(source, defaults) {
  const merged = {...defaults};
  for (const key of Object.keys(defaults)) {
    if (source[key] !== undefined && source[key] !== null) merged[key] = source[key];
  }
  return merged;
}

function buildBenchHostImagePlan(args, hooks = {}) {
  const recipe = resolveRecipeInfo(args, hooks);
  const merged = pickDefined(args, PLAN_DEFAULTS);
  const imageName = args.imageName || defaultImageName(recipe.startupScript, hooks.nowDate);
  const cfg = {
    ...merged, project: args.project, imageName, builderMaxRunSeconds: args.maxRunDurationSeconds,
    validatorMaxRunSeconds: merged.validatorMaxRunDurationSeconds,
  };
  const buildSpendPlan = buildImageOperationSpendPlan({
    operation: C.spendOpBuild, project: cfg.project, zone: cfg.zone, imageName,
    machineType: cfg.machineType, bootDiskSizeGb: cfg.bootDiskSizeGb,
    bootDiskType: cfg.bootDiskType, maxRunDurationSeconds: cfg.builderMaxRunSeconds,
    recipe, sourceImage: cfg.sourceImage, sourceImageFamily: cfg.sourceImageFamily,
    sourceImageProject: cfg.sourceImageProject, storageLocation: cfg.storageLocation,
  });
  const validateSpendPlan = buildImageOperationSpendPlan({
    operation: C.spendOpValidate, project: cfg.project, zone: cfg.zone, imageName,
    machineType: cfg.validatorMachineType, bootDiskSizeGb: cfg.bootDiskSizeGb,
    bootDiskType: cfg.bootDiskType, maxRunDurationSeconds: cfg.validatorMaxRunSeconds,
  });
  const hexLen = C.runIdRandomBytes * 2;
  return {
    mode: C.modePlan, project: cfg.project, imageName, imageFamily: IMAGE_FAMILY,
    builderNamePrefix: ownedVmPrefix(imageName, C.builderMarker, hexLen),
    validatorNamePrefix: ownedVmPrefix(imageName, C.validatorMarker, hexLen),
    recipeSha256: recipe.sha256, recipeDefinitionHash: recipe.definitionHash,
    recipeCommit: recipe.commit, sourceImage: cfg.sourceImage,
    sourceImageFamily: cfg.sourceImageFamily, sourceImageProject: cfg.sourceImageProject,
    zone: cfg.zone, storageLocation: cfg.storageLocation, machineType: cfg.machineType,
    validatorMachineType: cfg.validatorMachineType, bootDiskSizeGb: cfg.bootDiskSizeGb,
    bootDiskType: cfg.bootDiskType,
    builderLifetimeArgs: [...gcpVmLifetimeGcloudArgs(cfg.builderMaxRunSeconds, C.lifetimeLabel)],
    validatorLifetimeArgs: [
      ...gcpVmLifetimeGcloudArgs(cfg.validatorMaxRunSeconds, C.validatorLifetimeLabel),
    ],
    campaignId: buildSpendPlan.campaignId,
    campaignAllocationId: buildSpendPlan.campaignAllocationId,
    clusterPrefix: buildSpendPlan.clusterPrefix,
    manifestDigest: buildSpendPlan.manifestDigest,
    planDigest: buildSpendPlan.planDigest,
    singleAttemptClusterVmHours: buildSpendPlan.singleAttemptClusterVmHours,
    singleAttemptConservativeUpperBoundUsd: buildSpendPlan.singleAttemptConservativeUpperBoundUsd,
    spendPlans: {build: buildSpendPlan, validate: validateSpendPlan},
    costEstimate: buildCostEstimate(cfg),
  };
}

function describeResource({kind, name, project, zone, formatFlag}, runCommand) {
  const args = [GCLOUD.compute, kind, GCLOUD.describe, name, GCLOUD.projectFlag, project];
  if (zone) args.push(GCLOUD.zoneFlag, zone);
  args.push(formatFlag);
  try {
    return JSON.parse(runCommand(args));
  } catch (error) {
    if (PATTERNS.notFound.test(`${error?.message || ''}\n${error?.stderr || ''}`)) return null;
    throw error;
  }
}

function removeOwnedInstanceAndVerifyAbsent(target, runCommand) {
  const {project, zone, instanceName, expectedPurpose, expectedRunId} = target;
  const instDesc = {
    kind: GCLOUD.instances, name: instanceName, project, zone, formatFlag: GCLOUD.instanceFormat,
  };
  const existing = describeResource(instDesc, runCommand);
  if (existing) {
    const purposeOk = existing?.labels?.[LABEL.purpose] === expectedPurpose;
    const runIdOk = isNonEmptyString(expectedRunId) &&
      existing?.labels?.[LABEL.runId] === expectedRunId;
    if (!purposeOk || !runIdOk) {
      throw new Error(
        `Refusing to delete existing instance ${instanceName}: ` +
        `missing ${LABEL.purpose}=${expectedPurpose} and ${LABEL.runId}=${expectedRunId} labels`,
      );
    }
    runCommand([
      GCLOUD.compute, GCLOUD.instances, GCLOUD.delete, instanceName,
      GCLOUD.projectFlag, project, GCLOUD.zoneFlag, zone, GCLOUD.deleteDisks, GCLOUD.quiet,
    ]);
  }
  if (describeResource(instDesc, runCommand)) {
    throw new Error(`Instance ${instanceName} is still present after cleanup`);
  }
  const diskDesc = {
    kind: GCLOUD.disks, name: instanceName, project, zone, formatFlag: GCLOUD.diskFormat,
  };
  if (describeResource(diskDesc, runCommand)) {
    throw new Error(`Boot disk ${instanceName} is still present after cleanup`);
  }
  return Boolean(existing);
}

function resolveSourceImage(options, runCommand) {
  const subcommand = options.sourceImage ? GCLOUD.describe : GCLOUD.describeFromFamily;
  const target = options.sourceImage || options.sourceImageFamily;
  const parsed = JSON.parse(runCommand([
    GCLOUD.compute, GCLOUD.images, subcommand, target,
    GCLOUD.projectFlag, options.sourceImageProject, GCLOUD.sourceImageFormat,
  ]));
  if (parsed?.status !== C.readyStatus || !parsed?.name || !parsed?.id) {
    throw new Error(`Source image ${target} in ${options.sourceImageProject} is not READY or missing name/id`);
  }
  return {
    name: parsed.name, id: String(parsed.id),
    family: parsed.family || options.sourceImageFamily, status: parsed.status,
  };
}

function assertReusableImage(image, imageName, expectedHash) {
  const ok = image.family === IMAGE_FAMILY && image.status === C.readyStatus &&
    image.labels?.[LABEL.purpose] === IMAGE_PURPOSE &&
    image.labels?.[LABEL.definition] === expectedHash && Boolean(image.id);
  if (!ok) {
    throw new Error(
      `Image ${imageName} exists but does not match family ${IMAGE_FAMILY}, ` +
      `status ${C.readyStatus}, purpose ${IMAGE_PURPOSE}, and definition ${expectedHash}`,
    );
  }
}

const buildRuntimeHooks = (hooks) => ({
  runCommand: hooks.runCommand || runGcloud, runSsh: hooks.runSsh || runSshCommand,
  sleep: hooks.sleep || delay, now: hooks.now || Date.now,
  pollIntervalMs: hooks.pollIntervalMs ?? C.pollIntervalMs,
  buildTimeoutMs: hooks.buildTimeoutMs ?? C.buildTimeoutMs,
  validationPollIntervalMs: hooks.validationPollIntervalMs ?? C.validationPollIntervalMs,
  validationTimeoutMs: hooks.validationTimeoutMs ?? C.validationTimeoutMs,
});

async function pollUntil({timeoutMs, intervalMs, runtime, check, timeoutMessage}) {
  const deadline = runtime.now() + timeoutMs;
  let lastError = null;
  while (runtime.now() < deadline) {
    try {
      const value = check();
      if (value !== undefined) return value;
      lastError = null;
    } catch (error) {
      lastError = error;
    }
    await runtime.sleep(intervalMs);
  }
  throw new Error(`${timeoutMessage}${lastError ? `: ${lastError.message}` : ''}`);
}

const buildVmCreateArgs = (spec) => [
  GCLOUD.compute, GCLOUD.instances, GCLOUD.create, spec.instanceName,
  GCLOUD.projectFlag, spec.project, GCLOUD.zoneFlag, spec.zone,
  GCLOUD.machineTypeFlag, spec.machineType, `${GCLOUD.imageEq}${spec.imageName}`,
  `${GCLOUD.imageProjectEq}${spec.imageProject}`,
  `${GCLOUD.bootDiskSizeEq}${spec.bootDiskSizeGb}${C.gbSuffix}`,
  `${GCLOUD.bootDiskTypeEq}${spec.bootDiskType}`, ...spec.lifetimeArgs,
  `${GCLOUD.labelsEq}${LABEL.purpose}=${spec.purpose}${C.comma}${LABEL.runId}=${spec.runId}`,
  `${GCLOUD.metadataEq}${spec.metadata}`,
  `${GCLOUD.metadataFromFileEq}${META.startupScript}=${spec.startupScriptPath}`, GCLOUD.quiet,
];

function requireReadyImage(project, name, runCommand, errMsg) {
  const img = describeResource(
    {kind: GCLOUD.images, name, project, formatFlag: GCLOUD.formatJson}, runCommand,
  );
  if (!img || img.name !== name || img.status !== C.readyStatus || !img.id) {
    throw new Error(errMsg);
  }
  return img;
}

function stopBuilderAndCreateImage(options, resolvedSource, recipe, runCommand) {
  runCommand([
    GCLOUD.compute, GCLOUD.instances, GCLOUD.stop, options.builderName,
    GCLOUD.projectFlag, options.project, GCLOUD.zoneFlag, options.zone, GCLOUD.quiet,
  ]);
  const labels = [
    `${LABEL.purpose}=${IMAGE_PURPOSE}`, `${LABEL.os}=${C.imageOsLabel}`,
    `${LABEL.node}=${C.imageNodeLabel}`, `${LABEL.definition}=${recipe.definitionHash}`,
    `${LABEL.recipeCommit}=${recipe.shortCommit}`,
    ...(PATTERNS.gcpLabelValue.test(resolvedSource.name) ?
      [`${LABEL.sourceImage}=${resolvedSource.name}`] : []),
    ...(PATTERNS.gcpLabelValue.test(resolvedSource.id) ?
      [`${LABEL.sourceImageId}=${resolvedSource.id}`] : []),
  ].join(C.comma);
  runCommand([
    GCLOUD.compute, GCLOUD.images, GCLOUD.create, options.imageName,
    GCLOUD.projectFlag, options.project, GCLOUD.sourceDiskFlag, options.builderName,
    GCLOUD.sourceDiskZoneFlag, options.zone, GCLOUD.familyFlag, IMAGE_FAMILY,
    GCLOUD.storageLocationFlag, options.storageLocation, `${GCLOUD.labelsEq}${labels}`,
    `${GCLOUD.descriptionEq}${C.imageDescription}`, GCLOUD.quiet,
  ]);
  return requireReadyImage(
    options.project, options.imageName, runCommand,
    `Created image ${options.imageName} could not be verified as READY with an id`,
  );
}

async function runWithCleanup(label, cleanupAction, body) {
  let result = null;
  let primaryError = null;
  try {
    result = await body();
  } catch (error) {
    primaryError = error;
  }
  let cleanupError = null;
  try {
    cleanupAction(primaryError);
  } catch (error) {
    cleanupError = error;
  }
  if (primaryError) {
    if (cleanupError) process.stderr.write(`${label} cleanup failed: ${cleanupError.message}\n`);
    throw primaryError;
  }
  if (cleanupError) throw cleanupError;
  return result;
}

function runOwnedVmWithSpendCustody({
  label, cleanup, spendCustody, reservationId, runtime, preCleanup, body,
}) {
  return runWithCleanup(label, (primaryError) => {
    let cleanupErr = null;
    try {
      removeOwnedInstanceAndVerifyAbsent(cleanup, runtime.runCommand);
    } catch (error) {
      cleanupErr = error;
    } finally {
      if (preCleanup) preCleanup();
    }
    const outcome = cleanupErr ?
      C.spendOutcomeCleanupIncomplete :
      (primaryError ? C.spendOutcomeFailedCleaned : C.spendOutcomeCompleted);
    const note = cleanupErr ? cleanupErr.message : (primaryError ? primaryError.message : null);
    reconcileImageSpendReservation({
      ledgerPath: spendCustody.ledgerPath,
      reservationId,
      outcome,
      cleanupVerified: cleanupErr === null,
      note,
      nowMs: runtime.now(),
    });
    if (cleanupErr) throw cleanupErr;
  }, body);
}

const formatBuildResult = (img, options, recipe, src, reused, spendReservationId) => ({
  imageName: img.name || options.imageName, imageId: String(img.id), imageFamily: IMAGE_FAMILY,
  storageLocation: options.storageLocation, recipeSha256: recipe.sha256,
  recipeCommit: recipe.commit, sourceImage: src.name, sourceImageId: src.id,
  builderName: options.builderName, runId: options.runId,
  spendReservationId, builderCleaned: true, reused,
});

async function runBuilderLifecycle(ctx, runtime) {
  const {options, resolvedSource, recipe, lifetimeArgs, spendCustody, reservationId} = ctx;
  const metadata = [
    `${META.sourceImage}=${resolvedSource.name}`, `${META.sourceImageId}=${resolvedSource.id}`,
    `${META.recipeSha256}=${recipe.sha256}`, `${META.recipeCommit}=${recipe.commit}`,
    META.blockProjectSshKeys, META.enableOsLogin,
  ].join(C.comma);
  runtime.runCommand(buildVmCreateArgs({
    ...options, instanceName: options.builderName, imageName: resolvedSource.name,
    imageProject: options.sourceImageProject, lifetimeArgs, purpose: BUILDER_PURPOSE,
    runId: options.runId, metadata, startupScriptPath: STARTUP_SCRIPT_PATH,
  }));
  recordImageSpendInstance({
    ledgerPath: spendCustody.ledgerPath, reservationId,
    instanceName: options.builderName, nowMs: runtime.now(),
  });
  await pollUntil({
    timeoutMs: runtime.buildTimeoutMs, intervalMs: runtime.pollIntervalMs, runtime,
    timeoutMessage: `Builder ${options.builderName} did not report ${READY_MARKER} within ${runtime.buildTimeoutMs}ms`,
    check: () => PATTERNS.readyMarkerLine.test(runtime.runCommand([
      GCLOUD.compute, GCLOUD.instances, GCLOUD.serialOut, options.builderName,
      GCLOUD.projectFlag, options.project, GCLOUD.zoneFlag, options.zone, GCLOUD.serialPort1,
    ])) ? true : undefined,
  });
  return stopBuilderAndCreateImage(options, resolvedSource, recipe, runtime.runCommand);
}

async function buildBenchHostImage(args, hooks = {}) {
  if (!args?.project) throw new Error(ERRORS.projectRequired);
  const builderLifetimeArgs = gcpVmLifetimeGcloudArgs(args.maxRunDurationSeconds, C.lifetimeLabel);
  const env = hooks.env || process.env;
  assertCloudProvisionAuthorized(args.project, env);
  const recipe = resolveRecipeInfo(args, hooks);
  const runtime = buildRuntimeHooks(hooks);
  const runId = resolveRunId(hooks.runId ?? hooks.builderSuffix);
  const imageName = args.imageName || defaultImageName(recipe.startupScript, hooks.nowDate);
  const builderName = buildOwnedVmName(imageName, C.builderMarker, runId);
  const options = {
    ...pickDefined(args, BUILD_OPTION_DEFAULTS),
    project: args.project, imageName, builderName, runId,
    maxRunDurationSeconds: args.maxRunDurationSeconds,
  };
  const spendPlan = buildImageOperationSpendPlan({
    operation: C.spendOpBuild, ...options, recipe,
  });
  const spendCustody = loadAndVerifySpendCustody({
    args, env, spendPlan, nowMs: runtime.now(),
  });
  const cleanup = {
    project: options.project, zone: options.zone, instanceName: options.builderName,
    expectedPurpose: BUILDER_PURPOSE, expectedRunId: runId,
  };
  const existing = describeResource({
    kind: GCLOUD.images, name: imageName, project: options.project, formatFlag: GCLOUD.imageFormat,
  }, runtime.runCommand);
  if (existing) {
    assertReusableImage(existing, imageName, recipe.definitionHash);
    removeOwnedInstanceAndVerifyAbsent(cleanup, runtime.runCommand);
    const existingSrc = {
      name: existing.labels?.[LABEL.sourceImage] || null,
      id: existing.labels?.[LABEL.sourceImageId] || null,
    };
    return formatBuildResult(existing, options, recipe, existingSrc, true, null);
  }
  const resolvedSource = resolveSourceImage(options, runtime.runCommand);
  removeOwnedInstanceAndVerifyAbsent(cleanup, runtime.runCommand);
  const reservationId = commitImageSpendReservation({
    ledgerPath: spendCustody.ledgerPath, approval: spendCustody.approval,
    spendPlan, instanceName: builderName, nowMs: runtime.now(),
  });
  const createdImage = await runOwnedVmWithSpendCustody({
    label: C.builderCleanupLabel, cleanup, spendCustody, reservationId, runtime,
    body: () => runBuilderLifecycle({
      options, resolvedSource, recipe, lifetimeArgs: builderLifetimeArgs,
      spendCustody, reservationId,
    }, runtime),
  });
  return formatBuildResult(createdImage, options, recipe, resolvedSource, false, reservationId);
}

function readRequiredSshKeys(pubPath, privPath) {
  if (!pubPath || !fs.existsSync(pubPath)) throw new Error(`SSH public key file does not exist: ${pubPath}`);
  const pubKey = fs.readFileSync(pubPath, C.encoding).trim();
  if (!pubKey || pubKey.includes(C.nl)) throw new Error(`SSH public key file must contain one non-empty line: ${pubPath}`);
  if (!privPath || !fs.existsSync(privPath)) throw new Error(`SSH private key file does not exist: ${privPath}`);
  fs.accessSync(privPath, fs.constants.R_OK);
  return pubKey;
}

const buildSshArgs = ({sshUser, sshKey, hostIp, knownHostsPath, remoteCommand}) => [
  ...SSH_FLAGS.staticOptions, SSH_FLAGS.opt, `${SSH_FLAGS.knownHostsPrefix}${knownHostsPath}`,
  SSH_FLAGS.key, sshKey, `${sshUser}@${hostIp}`, remoteCommand,
];

function assertProbeToolsAndDocker(probe) {
  if (probe?.dockerActive !== true) throw new Error(ERRORS.dockerNotActive);
  if (Array.isArray(probe.missingTools) && probe.missingTools.length > 0) {
    throw new Error(`${ERRORS.toolsMissing}: ${probe.missingTools.join(C.comma)}`);
  }
  const tools = probe.tools || {};
  const required = [tools.docker, tools.git, tools.node, tools.npm, tools.curl];
  if (required.some((value) => !isNonEmptyString(value))) throw new Error(ERRORS.toolsMissing);
  if (tools.node !== NODE_VERSION) throw new Error(`Validator host Node.js mismatch: expected ${NODE_VERSION}, got ${tools.node}`);
}

function extractValidSshKeyFingerprints(probe, label) {
  const fps = probe?.sshHostPublicKeyFingerprints;
  if (!fps || typeof fps !== 'object' || Array.isArray(fps)) {
    throw new Error(`${label}: ${ERRORS.sshKeyFingerprintsMissing}`);
  }
  const entries = Object.entries(fps);
  if (entries.length === 0) {
    throw new Error(`${label}: ${ERRORS.sshKeyFingerprintsMissing}`);
  }
  for (const [keyName, fp] of entries) {
    if (!isNonEmptyString(keyName) || typeof fp !== 'string' || !PATTERNS.sha256Fingerprint.test(fp)) {
      throw new Error(`${label}: invalid SSH host public key fingerprint for ${keyName}: ${fp}`);
    }
  }
  if (Array.isArray(probe.sshHostPublicKeys) && entries.length !== probe.sshHostPublicKeys.length) {
    throw new Error(
      `${label}: SSH host public key fingerprint count (${entries.length}) ` +
      `!= key file count (${probe.sshHostPublicKeys.length})`,
    );
  }
  return entries;
}

function assertProbeIdentityAndHygiene(probe) {
  if (probe.imageManifest?.schema !== C.imageManifestSchema) {
    throw new Error(`Validator host /etc/lagrange-bench-host-image.json missing schema ${C.imageManifestSchema}`);
  }
  const hasIds = isNonEmptyString(probe.machineId) && isNonEmptyString(probe.bootId);
  if (!hasIds) throw new Error(ERRORS.identityMissing);
  const hasKeys = Array.isArray(probe.sshHostPublicKeys) && probe.sshHostPublicKeys.length > 0;
  if (!hasKeys) throw new Error(ERRORS.sshKeysMissing);
  extractValidSshKeyFingerprints(probe, C.validatorHostLabel);
  const d19Ok = probe.dockerSocketWorldWritable === false && probe.dockerGroupPreGranted === false;
  if (!d19Ok) throw new Error(ERRORS.d19Violation);
  if (probe.aptInvocationsObserved !== 0) {
    throw new Error(`Validator host observed ${probe.aptInvocationsObserved} apt invocation(s) during boot`);
  }
}

function assertValidCloneProbe(probe, label) {
  if (!probe || typeof probe !== 'object' || Array.isArray(probe)) {
    throw new Error(`Clone identity check failed: ${label} must be a probe object`);
  }
  if (!isNonEmptyString(probe.machineId) || !isNonEmptyString(probe.bootId)) {
    throw new Error(`Clone identity check failed: ${label} missing machineId or bootId`);
  }
  return {
    machineId: probe.machineId.trim(),
    bootId: probe.bootId.trim(),
    fingerprints: extractValidSshKeyFingerprints(probe, label),
  };
}

function assertCloneIdentityUniqueness(probeA, probeB) {
  const a = assertValidCloneProbe(probeA, C.cloneALabel);
  const b = assertValidCloneProbe(probeB, C.cloneBLabel);
  if (a.machineId === b.machineId) {
    throw new Error(`Clone identity check failed: duplicate machineId (${a.machineId})`);
  }
  if (a.bootId === b.bootId) {
    throw new Error(`Clone identity check failed: duplicate bootId (${a.bootId})`);
  }
  const seenA = new Set(a.fingerprints.map(([, fp]) => fp));
  const shared = b.fingerprints
    .filter(([, fp]) => seenA.has(fp))
    .map(([keyName, fp]) => `${keyName}=${fp}`);
  if (shared.length > 0) {
    throw new Error(
      `Clone identity check failed: shared SSH host public key fingerprint(s): ${shared.join(C.comma)}`,
    );
  }
  return {
    unique: true,
    comparedKeyCountA: a.fingerprints.length,
    comparedKeyCountB: b.fingerprints.length,
  };
}

function readComparisonValidationJson(filePath) {
  if (!filePath) return null;
  if (!fs.existsSync(filePath)) {
    throw new Error(`Comparison validation JSON file does not exist: ${filePath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, C.encoding));
  } catch (error) {
    throw new Error(`Comparison validation JSON invalid (${filePath}): ${error.message}`);
  }
  assertValidCloneProbe(parsed, `reference validation (${filePath})`);
  return parsed;
}

function runOptionalContainerCheck(spec, runSsh) {
  if (!spec.containerImage) return null;
  const grantCmd = `${C.grantDockerPrefix}${shellQuote(spec.sshUser)}${C.grantDockerSuffix}`;
  runSsh(buildSshArgs({...spec, remoteCommand: grantCmd}));
  const quotedImage = shellQuote(spec.containerImage);
  const runSegment = spec.containerCommand ?
    `${C.dockerRunPrefix}${quotedImage}${C.space}` +
      spec.containerCommand.trim().split(PATTERNS.whitespace).map(shellQuote).join(C.space) :
    `${C.dockerRunPrefix}${C.dockerRunDefaultEntrypoint}${quotedImage}${C.dockerRunDefaultCmd}`;
  const containerCmd = `${C.dockerPullPrefix}${quotedImage} && ${runSegment}`;
  const output = runSsh(buildSshArgs({...spec, remoteCommand: containerCmd})).trim();
  return {image: spec.containerImage, command: spec.containerCommand || C.containerSmokeOk, output};
}

async function runValidatorSession(ctx, runtime) {
  const {
    options, imageDesc, sshPublicKey, validatorLifetimeArgs, startupPath,
    knownHostsPath, spendCustody, reservationId, referenceValidation,
  } = ctx;
  const createStartedAtMs = runtime.now();
  runtime.runCommand(buildVmCreateArgs({
    ...options, instanceName: options.validatorName, imageName: imageDesc.name,
    imageProject: options.project, lifetimeArgs: validatorLifetimeArgs, purpose: VALIDATOR_PURPOSE,
    runId: options.runId, metadata: `${META.sshKeys}=${options.sshUser}:${sshPublicKey}`,
    startupScriptPath: startupPath,
  }));
  recordImageSpendInstance({
    ledgerPath: spendCustody.ledgerPath, reservationId,
    instanceName: options.validatorName, nowMs: runtime.now(),
  });
  const createdVm = describeResource({
    kind: GCLOUD.instances, name: options.validatorName,
    project: options.project, zone: options.zone, formatFlag: GCLOUD.formatJson,
  }, runtime.runCommand);
  const hostIp = createdVm?.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP?.trim();
  if (!hostIp) throw new Error(`Validator VM ${options.validatorName} has no external IP address`);
  const remoteCommand = `${C.remoteProbePrefix}${shellQuote(REMOTE_VALIDATION_PROBE_PYTHON)}`;
  const sshCtx = {sshUser: options.sshUser, sshKey: options.sshKey, hostIp, knownHostsPath};
  const probe = await pollUntil({
    timeoutMs: runtime.validationTimeoutMs, intervalMs: runtime.validationPollIntervalMs, runtime,
    timeoutMessage: `Validator VM ${hostIp} did not pass SSH readiness probe within ${runtime.validationTimeoutMs}ms`,
    check: () => JSON.parse(runtime.runSsh(buildSshArgs({...sshCtx, remoteCommand}))),
  });
  const elapsedSec = roundScaled(
    (runtime.now() - createStartedAtMs) / C.msPerSecond, C.secondsScale,
  );
  assertProbeToolsAndDocker(probe);
  assertProbeIdentityAndHygiene(probe);
  const cloneComparison = referenceValidation ?
    assertCloneIdentityUniqueness(referenceValidation, probe) : null;
  const containerCheck = runOptionalContainerCheck({
    ...sshCtx, containerImage: options.containerImage, containerCommand: options.containerCommand,
  }, runtime.runSsh);
  return {probe, elapsedSec, containerCheck, cloneComparison};
}

function validateValidationInputs(args) {
  if (!args?.project) throw new Error(ERRORS.projectRequired);
  assertRequiredValidateFlags(args);
  if (!PATTERNS.sshUser.test(args.sshUser)) throw new Error(`Invalid --ssh-user: ${args.sshUser}`);
  return {
    validatorLifetimeArgs: gcpVmLifetimeGcloudArgs(args.maxRunDurationSeconds, C.lifetimeLabel),
    sshPublicKey: readRequiredSshKeys(args.sshPublicKeyFile, args.sshKey),
    referenceValidation: readComparisonValidationJson(args.compareValidationJson),
  };
}

async function validateBenchHostImage(args, hooks = {}) {
  const {validatorLifetimeArgs, sshPublicKey, referenceValidation} = validateValidationInputs(args);
  const env = hooks.env || process.env;
  assertCloudProvisionAuthorized(args.project, env);
  if (PATTERNS.aptCommand.test(PREPARED_VALIDATION_STARTUP_SCRIPT)) {
    throw new Error(ERRORS.preparedStartupHasApt);
  }
  const runtime = buildRuntimeHooks(hooks);
  const runId = resolveRunId(hooks.runId ?? hooks.validatorSuffix);
  const validatorName = buildOwnedVmName(args.image, C.validatorMarker, runId);
  const options = {
    ...pickDefined(args, VALIDATE_OPTION_DEFAULTS),
    project: args.project, sshUser: args.sshUser, sshKey: args.sshKey, validatorName, runId,
    maxRunDurationSeconds: args.maxRunDurationSeconds,
  };
  const spendPlan = buildImageOperationSpendPlan({
    operation: C.spendOpValidate, ...options, imageName: args.image,
  });
  const spendCustody = loadAndVerifySpendCustody({
    args, env, spendPlan, nowMs: runtime.now(),
  });
  const imageDesc = requireReadyImage(
    args.project, args.image, runtime.runCommand,
    `Image ${args.image} in ${args.project} is not READY or does not exist`,
  );
  const cleanup = {
    project: options.project, zone: options.zone, instanceName: validatorName,
    expectedPurpose: VALIDATOR_PURPOSE, expectedRunId: runId,
  };
  const reservationId = commitImageSpendReservation({
    ledgerPath: spendCustody.ledgerPath, approval: spendCustody.approval,
    spendPlan, instanceName: validatorName, nowMs: runtime.now(),
  });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), C.tempDirPrefix));
  const startupPath = path.join(tempDir, C.preparedStartupFile);
  const knownHostsPath = path.join(tempDir, C.knownHostsFile);
  fs.writeFileSync(startupPath, PREPARED_VALIDATION_STARTUP_SCRIPT, C.encoding);
  const session = await runOwnedVmWithSpendCustody({
    label: C.validatorCleanupLabel, cleanup, spendCustody, reservationId, runtime,
    preCleanup: () => fs.rmSync(tempDir, {recursive: true, force: true}),
    body: () => runValidatorSession({
      options, imageDesc, sshPublicKey, validatorLifetimeArgs, startupPath, knownHostsPath,
      spendCustody, reservationId, referenceValidation,
    }, runtime),
  });
  const {dockerActive: _d, ...probeFields} = session.probe;
  return {
    mode: C.modeValidate, imageName: imageDesc.name, imageId: String(imageDesc.id), validatorName,
    runId, spendReservationId: reservationId, zone: options.zone, machineType: options.machineType,
    readyElapsedSeconds: session.elapsedSec, preparedStartupAptFree: true, ...probeFields,
    ...(session.cloneComparison ? {
      cloneIdentityComparison: {
        comparedAgainst: args.compareValidationJson, ...session.cloneComparison,
      },
    } : {}),
    containerCheck: session.containerCheck, validatorCleaned: true,
  };
}

async function main(argv = process.argv.slice(C.cliArgOffset)) {
  const args = parseArgs(argv);
  if (args.help) return process.stdout.write(`${USAGE_TEXT}\n`);
  const result = args.plan ? buildBenchHostImagePlan(args) :
    await (args.validate ? validateBenchHostImage(args) : buildBenchHostImage(args));
  process.stdout.write(`${JSON.stringify(result, null, C.jsonIndent)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`GCP bench host image operation failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}

export {
  BUILDER_PURPOSE, DEFAULT_BOOT_DISK_SIZE_GB, DEFAULT_BOOT_DISK_TYPE,
  DEFAULT_BUILDER_MAX_RUN_DURATION_SECONDS, DEFAULT_MACHINE_TYPE,
  DEFAULT_SOURCE_IMAGE_FAMILY, DEFAULT_SOURCE_IMAGE_PROJECT, DEFAULT_STORAGE_LOCATION,
  DEFAULT_VALIDATOR_MACHINE_TYPE, DEFAULT_VALIDATOR_MAX_RUN_DURATION_SECONDS,
  DEFAULT_ZONE, IMAGE_FAMILY, IMAGE_PURPOSE, NODE_VERSION,
  PREPARED_VALIDATION_STARTUP_SCRIPT, READY_MARKER, STARTUP_SCRIPT_PATH, VALIDATOR_PURPOSE,
  assertCloneIdentityUniqueness, buildBenchHostImage, buildBenchHostImagePlan, defaultImageName,
  definitionHash, parseArgs, recipeSha256, validateBenchHostImage,
};
