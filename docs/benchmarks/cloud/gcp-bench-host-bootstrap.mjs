#!/usr/bin/env node
/**
 * Fail-closed CLI wrapper for `provision-gcp.sh --bootstrap`.
 *
 * Delegates all host verification, isolated SSH (`ControlMaster=no`), Docker
 * group grant + fresh-session verification, Artifact Registry metadata-token
 * login, and provider `STOP_EPOCH` computation to the single owner in
 * `test/distributed/harness/gcp-bench-host-bootstrap.js`.
 */
import fs from 'node:fs';
import process from 'node:process';

import {
  BOOTSTRAP_FAILURE,
  bootstrapGcpBenchmarkHosts,
} from '../../../test/distributed/harness/gcp-bench-host-bootstrap.js';

const USAGE_EXIT_CODE = 2;
const FAILURE_EXIT_CODE = 1;
const FORMAT_EXPORTS = 'exports';
const FORMAT_JSON = 'json';

const VALUE_FLAGS = Object.freeze({
  '--project': 'project',
  '--zone': 'zone',
  '--cluster-prefix': 'clusterPrefix',
  '--ssh-hosts': 'sshHosts',
  '--ssh-user': 'sshUser',
  '--ssh-key': 'sshKey',
  '--expected-max-run-duration-seconds': 'expectedMaxRunDurationSeconds',
  '--readback-dir': 'readbackDir',
  '--lagrange-image': 'lagrangeImage',
  '--approval-file': 'approvalFile',
  '--approval-expires-at': 'approvalExpiresAt',
  '--known-hosts-file': 'knownHostsPath',
  '--format': 'format',
});

function usageError(message) {
  return Object.assign(new Error(message), {usage: true});
}

function parseArgs(argv) {
  const opts = {format: FORMAT_EXPORTS};
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!Object.hasOwn(VALUE_FLAGS, flag)) {
      throw usageError(`unknown argument: ${flag}`);
    }
    if (seen.has(flag)) {
      throw usageError(`duplicate argument: ${flag}`);
    }
    const next = argv[i + 1];
    if (next === undefined || Object.hasOwn(VALUE_FLAGS, next)) {
      throw usageError(`${flag} requires a value`);
    }
    seen.add(flag);
    opts[VALUE_FLAGS[flag]] = next;
    i += 1;
  }
  if (opts.format !== FORMAT_EXPORTS && opts.format !== FORMAT_JSON) {
    throw usageError(
      `--format must be "${FORMAT_EXPORTS}" or "${FORMAT_JSON}", got ${opts.format}`,
    );
  }
  return opts;
}

function resolveApprovalExpiresAt(opts) {
  const hasExplicit = Object.hasOwn(opts, 'approvalExpiresAt');
  const hasFile = Object.hasOwn(opts, 'approvalFile');
  if (hasExplicit && hasFile) {
    throw usageError(
      'supply either --approval-file or --approval-expires-at, not both',
    );
  }
  if (hasExplicit) {
    if (opts.approvalExpiresAt.trim() === '') {
      throw usageError('--approval-expires-at cannot be empty');
    }
    return opts.approvalExpiresAt.trim();
  }
  if (!hasFile) return null;
  if (opts.approvalFile.trim() === '' || !fs.existsSync(opts.approvalFile)) {
    throw usageError(`approval file does not exist: ${opts.approvalFile}`);
  }
  let approval;
  try {
    approval = JSON.parse(fs.readFileSync(opts.approvalFile, 'utf8'));
  } catch (error) {
    throw usageError(
      `approval file ${opts.approvalFile} is not valid JSON: ${error.message}`,
    );
  }
  if (typeof approval?.expiresAt !== 'string' || approval.expiresAt.trim() === '') {
    throw usageError(
      `approval file ${opts.approvalFile} is missing a valid expiresAt timestamp`,
    );
  }
  return approval.expiresAt.trim();
}

function writeExportsOutput(summary) {
  for (const host of summary.hosts) {
    const authText = host.registryAuthenticated ? ` registryAuth=${summary.registryAuthHost}` : '';
    process.stdout.write(
      `[gcp] bootstrapped ${host.vmName} (${host.role}, ${host.externalIp}): ` +
      `keys=${host.verifiedKeyTypes.join(',')} docker=${host.dockerServerVersion}` +
      `${authText} expires=${host.terminationTimestamp}\n`,
    );
  }
  process.stdout.write(`export STOP_EPOCH="${summary.stopEpoch}"\n`);
  process.stdout.write(`export STOP_TIMESTAMP="${summary.stopTimestamp}"\n`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const approvalExpiresAt = resolveApprovalExpiresAt(opts);
  const summary = await bootstrapGcpBenchmarkHosts({
    project: opts.project,
    zone: opts.zone,
    clusterPrefix: opts.clusterPrefix,
    sshHosts: opts.sshHosts,
    sshUser: opts.sshUser,
    sshKey: opts.sshKey,
    expectedMaxRunDurationSeconds: opts.expectedMaxRunDurationSeconds,
    readbackDir: opts.readbackDir,
    lagrangeImage: opts.lagrangeImage,
    approvalExpiresAt,
    knownHostsPath: opts.knownHostsPath,
  });
  if (opts.format === FORMAT_JSON) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }
  writeExportsOutput(summary);
}

main().catch((error) => {
  const codePrefix = error?.code ? `${error.code}: ` : '';
  process.stderr.write(`Error: ${codePrefix}${error?.message ?? String(error)}\n`);
  const isUsage = Boolean(error?.usage) || error?.code === BOOTSTRAP_FAILURE.INVALID_INPUT;
  process.exitCode = isUsage ? USAGE_EXIT_CODE : FAILURE_EXIT_CODE;
});
