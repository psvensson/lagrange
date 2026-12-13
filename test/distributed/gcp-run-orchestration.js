/**
 * GCP run orchestration for the distributed runner: auto-provisioning of
 * Compute Engine Docker hosts, image distribution onto them, and teardown.
 * Extracted from run.js to keep that file under the test-file size ratchet;
 * behavior is identical, just relocated.
 */

import {ACTION, authorizeAction, isAuthorized} from '../../scripts/action-authority.js';
import {requirePlannedHostCount} from './harness/scenario-host-topology.js';
import {GCPProvisioner} from './harness/gcp-provisioner.js';
import {
  evaluateCampaignSpendAdmission,
} from './harness/scenario-b-seven-node-budget-preflight.js';

// The configuration key says which project; the operator says whether hosts
// may be created in it. A config file cannot authorize its own spend.
const CLOUD_AUTHORIZATION_ENV = 'LAGRANGE_AUTHORIZE_CLOUD_PROJECT';
const GCP_PROVISION_LOG_PREFIX =
  'GCP: provisioning Compute Engine Docker hosts via Pulumi...\n';
const GCP_PROVISIONED_LOG_PREFIX = 'GCP: provisioned Docker hosts: ';
const GCP_TEARDOWN_LOG_PREFIX =
  'GCP: tearing down provisioned infrastructure\n';
const GCP_IMAGE_INSTALL_LOG_PREFIX = 'GCP: installing image ';
const GCP_IMAGE_INSTALL_LOG_SUFFIX = ' on provisioned hosts...\n';
const GCP_TEARDOWN_FAILURE_PREFIX =
  'GCP: teardown failed (infra may leak): ';

function requireGcpSpendCustody(gcpConfig, runConfig) {
  const spendCustody = gcpConfig.spendCustody ?? runConfig.spendCustody ?? null;
  if (!spendCustody || typeof spendCustody !== 'object') {
    throw Object.assign(
      new Error(
        `GCP: provisioning hosts in ${gcpConfig.project} is refused_missing_operator_approval: ` +
        'explicit spendCustody ({manifest, plan, approval, quota, ledgerPath, account}) is required',
      ),
      {code: 'refused_missing_operator_approval'},
    );
  }
  const spendDecision = evaluateCampaignSpendAdmission({
    manifest: spendCustody.manifest,
    plan: spendCustody.plan,
    approval: spendCustody.approval,
    quota: spendCustody.quota,
    runtimeContext: {
      requireVmCreateSpec: true,
      project: gcpConfig.project,
      account: spendCustody.account,
      zone: gcpConfig.zone || 'us-central1-a',
      clusterPrefix: gcpConfig.clusterPrefix,
      campaignAllocationId: gcpConfig.campaignAllocationId,
      stageId: spendCustody.stageId,
      candidate: spendCustody.candidate,
      machineType: gcpConfig.machineType || 'e2-standard-4',
      bootDiskSizeGb: 50,
      bootDiskType: 'pd-standard',
      vmCount: gcpConfig.vmCount || 1,
      vmMaxRunDurationSeconds: gcpConfig.maxRunDurationSeconds,
    },
    nowMs: spendCustody.nowMs,
  });
  if (!spendDecision.admitted) {
    throw Object.assign(
      new Error(
        `GCP: provisioning hosts in ${gcpConfig.project} is ` +
        `${spendDecision.refusalCode}: ${spendDecision.reason}`,
      ),
      {code: spendDecision.refusalCode, decision: spendDecision},
    );
  }
  return spendCustody;
}

function authorizeGcpProvisioning(gcpConfig, runConfig, formation) {
  if (!gcpConfig.project) {
    throw new Error(
      'config.gcp.project is required for GCP auto-provisioning ' +
      '(or set explicit docker.hosts to use existing infrastructure)',
    );
  }
  // A configuration key is not an authorization to create cloud hosts.
  const decision = authorizeAction({
    action: ACTION.PROVISION_CLOUD_HOSTS,
    signal: {action: ACTION.PROVISION_CLOUD_HOSTS,
      project: process.env[CLOUD_AUTHORIZATION_ENV]},
    context: {project: gcpConfig.project},
  });
  if (!isAuthorized(decision)) {
    throw new Error(`GCP: provisioning hosts in ${gcpConfig.project} is ` +
      `${decision.outcome}: ${decision.because}`);
  }
  if (formation) requirePlannedHostCount(runConfig, gcpConfig.vmCount ?? 1);
  return requireGcpSpendCustody(gcpConfig, runConfig);
}

// When a config carries a `gcp` block but no explicit docker.hosts, provision
// the VMs now and inject their daemon addresses (plus client TLS material) as
// docker.hosts/docker.tls so the rest of the run treats them like any other
// remote Docker target. Explicit docker.hosts win: an operator who named
// hosts already has infrastructure and must not trigger provisioning.
// Only the distributed Lagrange runner forms a cluster. Standalone TiDB
// and load-generator runs also use this provisioning and spend boundary.
async function provisionGcpDockerHosts(runConfig, verbose, {formation = false} = {}) {
  const gcpConfig = runConfig?.gcp;
  const hasExplicitHosts = Array.isArray(runConfig?.docker?.hosts) &&
    runConfig.docker.hosts.length > 0;
  if (!gcpConfig || hasExplicitHosts) {
    return {runConfig, provisioner: null};
  }
  const spendCustody = authorizeGcpProvisioning(gcpConfig, runConfig, formation);
  if (verbose) {
    process.stdout.write(GCP_PROVISION_LOG_PREFIX);
  }
  const provisioner = new GCPProvisioner({...gcpConfig, spendCustody});
  const {hosts, hostInfo, tls} = await provisioner.provision();
  if (verbose) {
    process.stdout.write(GCP_PROVISIONED_LOG_PREFIX + hosts.join(', ') + '\n');
  }
  return {
    runConfig: {
      ...runConfig,
      docker: {...runConfig.docker, hosts, hostInfo, tls},
    },
    provisioner,
  };
}

// Distribute the freshly-built image to every provisioned GCP host so the
// per-host daemons can start containers without pulling from a registry.
// No-op when the run did not provision GCP hosts.
async function installGcpImage(provisioner, image, verbose) {
  if (!provisioner) {
    return;
  }
  if (verbose) {
    process.stdout.write(
      GCP_IMAGE_INSTALL_LOG_PREFIX + image + GCP_IMAGE_INSTALL_LOG_SUFFIX,
    );
  }
  await provisioner.installImage(image);
}

// Unconditionally tear down provisioned GCP infra. Never blocked by approval
// expiry or refusal; surfaces destroy closure failures instead of silently
// swallowing them so leaked billable resources are never masked.
async function teardownGcpProvisioner(provisioner, verbose) {
  if (!provisioner) {
    return;
  }
  if (verbose) {
    process.stdout.write(GCP_TEARDOWN_LOG_PREFIX);
  }
  try {
    await provisioner.destroy();
  } catch (teardownErr) {
    const detail = String(teardownErr?.message || teardownErr);
    process.stderr.write(GCP_TEARDOWN_FAILURE_PREFIX + detail + '\n');
    throw Object.assign(
      new Error(`${GCP_TEARDOWN_FAILURE_PREFIX}${detail}`, {cause: teardownErr}),
      {closureIncomplete: true, mayStillBeBilled: true},
    );
  }
}

export {
  provisionGcpDockerHosts,
  installGcpImage,
  teardownGcpProvisioner,
};
