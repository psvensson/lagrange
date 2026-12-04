/**
 * GCP Provisioner — provisions Compute Engine VMs running Docker daemons
 * secured with TLS (mutual authentication), using Pulumi. Returns Docker
 * daemon connection targets (tcp://ip:port) plus the client TLS material the
 * harness needs to reach them.
 *
 * Security model: the daemon NEVER listens unauthenticated. An ephemeral CA
 * is generated per provision() call; each VM gets a server certificate
 * (SAN = its external IP) signed by that CA, and the harness gets a client
 * certificate. dockerd runs with --tlsverify. The Docker firewall rule is
 * restricted to the VPC-internal range and the runner's own public IP — never
 * 0.0.0.0/0. Certificates are written to a 0700 temp dir and pushed to VMs
 * over `gcloud compute scp` (SSH), never embedded in instance metadata.
 *
 * Every VM is created with the provider-enforced lifetime bound the run's
 * config names (maxRunDurationSeconds; one definition in gcp-vm-lifetime.js,
 * shared with docs/benchmarks/cloud/provision-gcp.sh): Compute Engine deletes
 * it, boot disk included, when the bound elapses, even if destroy() never
 * runs. A config without a well-formed bound is refused at construction,
 * before any provider call.
 *
 * Requires optional dependencies: @pulumi/pulumi, @pulumi/gcp (loaded
 * dynamically so the module imports without them), the `pulumi` CLI, the
 * `gcloud` CLI (for scp/ssh), and `openssl` (for certificates).
 */

import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile, execFileSync} from 'node:child_process';

import {DOCKER_DEFAULTS} from './constants.js';
import {fixedLocaleCommand} from './real-product-remote-shell.js';
import {gcpVmLifetimeInstanceArgs} from './gcp-vm-lifetime.js';
import {
  reconcileCampaignSpendAllocation,
  reserveCampaignSpendAllocation,
} from './scenario-b-seven-node-budget-preflight.js';

const arrayMap = Function.call.bind(Array.prototype.map);
const stringTrim = Function.call.bind(String.prototype.trim);

// --- GCP Provisioner Constants ---
const DEFAULT_ZONE = 'us-central1-a';
const DEFAULT_MACHINE_TYPE = 'e2-standard-4';
const DEFAULT_VM_COUNT = 1;
const DEFAULT_PREEMPTIBLE = false;
const STACK_PROJECT_NAME = 'ddb-distributed-test';
const NETWORK_NAME = 'ddb-test-vpc';
const FIREWALL_INTERNAL_NAME = 'ddb-allow-internal';
const FIREWALL_DOCKER_NAME = 'ddb-allow-docker';
const FIREWALL_IAP_SSH_NAME = 'ddb-allow-iap-ssh';
const SSH_PORT = 22;
// Google's IAP TCP-forwarding egress range. SSH/scp reach the VMs through IAP
// (--tunnel-through-iap), so port 22 only ever needs to be open to this range
// plus the VPC-internal range — never to 0.0.0.0/0.
const IAP_TCP_FORWARDING_RANGE = '35.235.240.0/20';
const VM_NAME_PREFIX = 'ddb-test-vm';
const DOCKER_PORT = DOCKER_DEFAULTS.remotePort;
const DOCKER_PORT_PROTOCOL = 'tcp';
const NODE_COMM_PORT_START = 8080;
const NODE_COMM_PORT_END = 9090;
const PG_WIRE_PORT_START = 5432;
const PG_WIRE_PORT_END = 5442;
const VPC_INTERNAL_RANGE = '10.128.0.0/9';
const GCP_HARNESS_IMAGE_FAMILY = 'lagrange-distributed-harness';
const DISK_SIZE_GB = 50;
const DISK_TYPE = 'pd-standard';
const NETWORK_TAG = 'ddb-test-node';
const CERT_VALIDITY_DAYS = 2;
const CERT_RSA_BITS = '2048';
const CA_SUBJECT = '/CN=lagrange-distributed-test-ca';
const SERVER_SUBJECT = '/CN=docker-server';
const CLIENT_SUBJECT = '/CN=docker-client';
const VM_CERT_DIR = '/etc/docker/tls';
const VM_DOCKER_OVERRIDE_DIR = '/etc/systemd/system/docker.service.d';
const RUNNER_IP_LOOKUP_URL = 'https://checkip.amazonaws.com';
const GCLOUD_TIMEOUT_MS = 180000;
const GCLOUD_SSH_CONTROL_FLAGS = Object.freeze([
  '--ssh-flag=-o ControlMaster=no',
  '--ssh-flag=-o ControlPath=none',
  '--ssh-flag=-o ControlPersist=no',
]);
const GCLOUD_SCP_CONTROL_FLAGS = Object.freeze([
  '--scp-flag=-o',
  '--scp-flag=ControlMaster=no',
  '--scp-flag=-o',
  '--scp-flag=ControlPath=none',
  '--scp-flag=-o',
  '--scp-flag=ControlPersist=no',
]);

// --- Cost estimation (curated, offline) ---
// On-demand Linux $/hr per machine type, us-central1, as of 2026. Curated
// from https://cloud.google.com/compute/vm-instance-pricing — refresh manually
// when adding a machine type. Used only to give the operator a rough cost
// attribution; it is an ESTIMATE, never billed truth. No silent fallback:
// unknown machine types fail closed unless an explicit onDemandUsdPerHour
// rate is supplied.
const MACHINE_TYPE_ON_DEMAND_USD_PER_HOUR = Object.freeze({
  'e2-standard-2': 0.067,
  'e2-standard-4': 0.134,
  'e2-standard-8': 0.268,
  'e2-standard-16': 0.536,
  'e2-highmem-4': 0.180,
  'e2-highcpu-4': 0.098,
  'n2-standard-4': 0.194,
});
// Spot/preemptible VMs are billed at a steep discount; ~31% of on-demand is a
// conservative midpoint of the published 60-91% discount range.
const PREEMPTIBLE_PRICE_FRACTION = 0.31;
const MS_PER_HOUR = 3600000;
// How long to wait for a fresh VM's guest agent + Docker install before
// pushing certs. Fresh-project first boots (image pull, apt mirrors) can be
// slow, so this is generous.
const VM_READY_TIMEOUT_MS = 600000;
const VM_READY_POLL_MS = 15000;
// Pulumi state backend. We pin a LOCAL file backend so stack state never
// leaves the machine: the default (app.pulumi.com) is an external SaaS that
// created an ephemeral account and stored state remotely, which a test
// harness has no business depending on. Overridable for operators who
// deliberately want a shared remote backend.
const PULUMI_BACKEND_URL_ENV = 'PULUMI_BACKEND_URL';
const PULUMI_CONFIG_PASSPHRASE_ENV = 'PULUMI_CONFIG_PASSPHRASE';
const PULUMI_LOCAL_BACKEND_DIRNAME = '.pulumi-local-backend';
const PULUMI_LOCAL_SECRETS_PASSPHRASE = 'lagrange-distributed-local';
const MAX_RUN_DURATION_LABEL = 'GCP config maxRunDurationSeconds';
// Compute Engine deletes a VM whose lifetime bound elapsed without Pulumi, so
// every stack operation first reads the provider's actual resources: a deleted
// VM is dropped from the stale state rather than taken as still present.
const STACK_REFRESH = true;

function harnessImageSource(project) {
  return `projects/${project}/global/images/family/` +
    GCP_HARNESS_IMAGE_FAMILY;
}

function run(cmd, args, options = {}) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    timeout: GCLOUD_TIMEOUT_MS,
    ...options,
  });
}

// Async variant for the image-distribution fan-out: scp/load to every VM
// concurrently instead of serially, which dominates provisioning wall-time.
function runAsync(cmd, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      cmd,
      args,
      {encoding: 'utf8', timeout: GCLOUD_TIMEOUT_MS, ...options},
      (error, stdout, stderr) => {
        if (error) {
          error.stderr = stderr;
          rejectPromise(error);
          return;
        }
        resolvePromise(stdout);
      },
    );
  });
}

function wait(durationMs) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, durationMs);
  });
}

function openssl(args) {
  return run('openssl', args);
}

/**
 * Dynamically imports Pulumi packages.
 * @returns {Promise<{pulumi: Object, gcp: Object}>}
 */
async function loadPulumiDeps() {
  try {
    const [pulumi, gcp] = await Promise.all([
      import('@pulumi/pulumi'),
      import('@pulumi/gcp'),
    ]);
    return {pulumi, gcp};
  } catch (err) {
    throw new Error(
      'Pulumi dependencies not installed. ' +
      'Run: npm install @pulumi/pulumi @pulumi/gcp\n' +
      `Original error: ${err.message}`,
    );
  }
}

/**
 * The Pulumi program of one provisioning run: the VPC, its three firewall
 * rules and `vmCount` instances. Every instance carries the run's
 * provider-enforced lifetime bound (`lifetime`, from gcpVmLifetimeInstanceArgs).
 * @param {{pulumi: Object, gcp: Object}} deps
 * @param {Object} run
 * @return {Function} the program for LocalWorkspace.createOrSelectStack
 */
function resolveStackResourceNames(clusterPrefix) {
  if (!clusterPrefix) {
    return {
      networkName: NETWORK_NAME,
      firewallInternalName: FIREWALL_INTERNAL_NAME,
      firewallDockerName: FIREWALL_DOCKER_NAME,
      firewallIapSshName: FIREWALL_IAP_SSH_NAME,
      networkTag: NETWORK_TAG,
      vmNamePrefix: VM_NAME_PREFIX,
    };
  }
  return {
    networkName: `${clusterPrefix}-vpc`,
    firewallInternalName: `${clusterPrefix}-allow-internal`,
    firewallDockerName: `${clusterPrefix}-allow-docker`,
    firewallIapSshName: `${clusterPrefix}-allow-iap-ssh`,
    networkTag: `${clusterPrefix}-node`,
    vmNamePrefix: `${clusterPrefix}-vm`,
  };
}

function harnessStackProgram({pulumi, gcp}, {
  project, zone, machineType, vmCount, preemptible, lifetime, dockerSourceRanges,
  clusterPrefix = null,
}) {
  const names = resolveStackResourceNames(clusterPrefix);
  return async () => {
    const network = new gcp.compute.Network(names.networkName, {
      project,
      autoCreateSubnetworks: true,
    });

    // Node-comm ports (REST/transport/admin). Node-to-node traffic uses the
    // VPC-internal range; the runner must ALSO reach a node's readiness and
    // admin APIs over the host external IP, so the runner's own IP is
    // included (dockerSourceRanges already = internal + runner /32). Never
    // world-open.
    new gcp.compute.Firewall(names.firewallInternalName, {
      project,
      network: network.selfLink,
      allows: [{
        protocol: DOCKER_PORT_PROTOCOL,
        ports: [
          `${PG_WIRE_PORT_START}-${PG_WIRE_PORT_END}`,
          `${NODE_COMM_PORT_START}-${NODE_COMM_PORT_END}`,
        ],
      }],
      sourceRanges: dockerSourceRanges,
      targetTags: [names.networkTag],
    });

    new gcp.compute.Firewall(names.firewallDockerName, {
      project,
      network: network.selfLink,
      allows: [{
        protocol: DOCKER_PORT_PROTOCOL,
        ports: [`${DOCKER_PORT}`],
      }],
      sourceRanges: dockerSourceRanges,
      targetTags: [names.networkTag],
    });

    // SSH only via IAP TCP forwarding + intra-VPC; never world-open.
    new gcp.compute.Firewall(names.firewallIapSshName, {
      project,
      network: network.selfLink,
      allows: [{
        protocol: DOCKER_PORT_PROTOCOL,
        ports: [`${SSH_PORT}`],
      }],
      sourceRanges: [IAP_TCP_FORWARDING_RANGE, VPC_INTERNAL_RANGE],
      targetTags: [names.networkTag],
    });

    const externalIps = [];
    const internalIps = [];
    const instanceNames = [];

    for (let i = 0; i < vmCount; i++) {
      const vmName = `${names.vmNamePrefix}-${i}`;

      const instance = new gcp.compute.Instance(vmName, {
        project,
        zone,
        machineType,
        tags: [names.networkTag],
        bootDisk: {
          ...lifetime.bootDisk,
          initializeParams: {
            image: harnessImageSource(project),
            size: DISK_SIZE_GB,
            type: DISK_TYPE,
          },
        },
        networkInterfaces: [{
          network: network.selfLink,
          accessConfigs: [{}],
        }],
        scheduling: {
          preemptible,
          automaticRestart: !preemptible,
          ...lifetime.scheduling,
        },
        // SSH via gcloud requires an OS Login or metadata key; gcloud
        // compute scp/ssh handles key injection for the caller's account.
      });

      const natIp = instance.networkInterfaces.apply(
        (ifaces) => ifaces[0].accessConfigs[0].natIp,
      );
      externalIps.push(natIp);
      const internalIp = instance.networkInterfaces.apply(
        (ifaces) => ifaces[0].networkIp,
      );
      internalIps.push(internalIp);
      // Pulumi auto-names the GCP resource with a random suffix
      // (ddb-test-vm-0-1a2b3c); the ONLY correct name to SSH/scp to is the
      // one GCP actually assigned, read back from the instance itself.
      instanceNames.push(instance.name);
    }

    return {
      externalIps: pulumi.all(externalIps),
      internalIps: pulumi.all(internalIps),
      instanceNames: pulumi.all(instanceNames),
    };
  };
}

function generateUniqueClusterPrefix() {
  return `ddb-dist-${randomBytes(4).toString('hex')}`;
}

function resolveMachineTypeOnDemandUsdPerHour(machineType, explicitRate) {
  if (typeof explicitRate === 'number' && Number.isFinite(explicitRate) && explicitRate > 0) {
    return explicitRate;
  }
  if (Object.prototype.hasOwnProperty.call(MACHINE_TYPE_ON_DEMAND_USD_PER_HOUR, machineType)) {
    return MACHINE_TYPE_ON_DEMAND_USD_PER_HOUR[machineType];
  }
  throw new Error(
    `Missing explicit on-demand pricing for GCP machine type "${machineType}"; ` +
    'silent fallback pricing is forbidden',
  );
}

class GCPProvisioner {
  /**
   * @param {Object} config
   * @param {string} config.project - GCP project ID
   * @param {string} [config.zone] - GCP zone (default: us-central1-a)
   * @param {string} [config.machineType] - VM machine type
   * @param {number} [config.vmCount] - Number of VMs to provision
   * @param {boolean} [config.preemptible] - Use preemptible VMs
   * @param {number} config.maxRunDurationSeconds - Whole seconds each VM may
   *   run before Compute Engine deletes it (required; no VM is unbounded)
   * @param {string} [config.clusterPrefix] - Unique prefix for this allocation
   * @param {string} [config.campaignAllocationId] - Unique allocation identifier
   * @param {Object} [config.spendCustody] - Spend admission bundle required by provision()
   * @param {number} [config.onDemandUsdPerHour] - Explicit hourly rate for unlisted machine types
   */
  constructor(config) {
    this._lifetime = gcpVmLifetimeInstanceArgs(
      config.maxRunDurationSeconds, MAX_RUN_DURATION_LABEL);
    this._project = config.project;
    this._zone = config.zone || DEFAULT_ZONE;
    this._machineType = config.machineType || DEFAULT_MACHINE_TYPE;
    this._vmCount = config.vmCount || DEFAULT_VM_COUNT;
    this._preemptible = config.preemptible || DEFAULT_PREEMPTIBLE;
    this._clusterPrefix = config.clusterPrefix || generateUniqueClusterPrefix();
    this._campaignAllocationId = config.campaignAllocationId || this._clusterPrefix;
    this._stackName = this._clusterPrefix;
    this._spendCustody = config.spendCustody || null;
    this._onDemandUsdPerHour = config.onDemandUsdPerHour;
    this._spendReservation = null;
    this._stack = null;
    this._pulumiDeps = null;
    this._certDir = null;
    this._vmNames = [];
    this._provisionedAtMs = null;
    this._destroyedAtMs = null;
  }

  _generateCa() {
    const dir = this._certDir;
    openssl(['genrsa', '-out', path.join(dir, 'ca-key.pem'), CERT_RSA_BITS]);
    openssl([
      'req', '-new', '-x509', '-days', String(CERT_VALIDITY_DAYS),
      '-key', path.join(dir, 'ca-key.pem'), '-sha256',
      '-subj', CA_SUBJECT, '-out', path.join(dir, 'ca.pem'),
    ]);
  }

  _generateSignedCert(namePrefix, subject, sanIps) {
    const dir = this._certDir;
    const keyPath = path.join(dir, `${namePrefix}-key.pem`);
    const csrPath = path.join(dir, `${namePrefix}.csr`);
    const certPath = path.join(dir, `${namePrefix}-cert.pem`);
    openssl(['genrsa', '-out', keyPath, CERT_RSA_BITS]);
    openssl(['req', '-new', '-key', keyPath, '-sha256',
      '-subj', subject, '-out', csrPath]);
    const signArgs = [
      'x509', '-req', '-days', String(CERT_VALIDITY_DAYS),
      '-in', csrPath, '-CA', path.join(dir, 'ca.pem'),
      '-CAkey', path.join(dir, 'ca-key.pem'), '-CAcreateserial', '-sha256',
    ];
    if (sanIps && sanIps.length > 0) {
      const extPath = path.join(dir, `${namePrefix}-ext.cnf`);
      fs.writeFileSync(extPath,
        `subjectAltName=${arrayMap(sanIps, (ip) => `IP:${ip}`).join(',')}\n`);
      signArgs.push('-extfile', extPath);
    }
    signArgs.push('-out', certPath);
    openssl(signArgs);
    return {keyPath, certPath};
  }

  // The Docker firewall rule must not be world-open. Restrict it to the VPC
  // plus the runner's current public IP (the only place that must reach the
  // daemons). Best-effort lookup; on failure we still exclude 0.0.0.0/0 by
  // using only the internal range and warn loudly.
  _runnerSourceRanges() {
    try {
      const ip = stringTrim(
        run('curl', ['-fsS', '-m', '10', RUNNER_IP_LOOKUP_URL]),
      );
      if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
        return [VPC_INTERNAL_RANGE, `${ip}/32`];
      }
    } catch (_err) {
      // fall through to internal-only
      process.stderr.write(
        'GCP provisioner: runner public IP lookup failed: ' +
        String(_err?.message || _err) + '\n');
    }
    process.stderr.write(
      'GCP provisioner: could not determine runner public IP; restricting ' +
      'Docker firewall to the VPC-internal range only. Remote docker from ' +
      'this machine may be unreachable.\n');
    return [VPC_INTERNAL_RANGE];
  }

  /**
   * Provision GCP VMs with TLS-secured Docker daemons.
   * @returns {Promise<{hosts: Array<string>, tls: {ca: string, cert: string, key: string}}>}
   *   hosts are tcp://ip:2376; tls holds client PEM bytes for the harness.
   */
  // Force Pulumi onto a local file backend unless the operator explicitly
  // pointed PULUMI_BACKEND_URL somewhere. Returns the backend URL in use.
  _configureLocalBackend() {
    if (!process.env[PULUMI_BACKEND_URL_ENV]) {
      const backendDir = path.join(
        os.tmpdir(), PULUMI_LOCAL_BACKEND_DIRNAME);
      fs.mkdirSync(backendDir, {recursive: true});
      process.env[PULUMI_BACKEND_URL_ENV] = `file://${backendDir}`;
    }
    // The local backend encrypts stack secrets with a passphrase; the
    // Automation API needs one set or it prompts (and hangs non-interactive).
    if (!process.env[PULUMI_CONFIG_PASSPHRASE_ENV]) {
      process.env[PULUMI_CONFIG_PASSPHRASE_ENV] =
        PULUMI_LOCAL_SECRETS_PASSPHRASE;
    }
    return process.env[PULUMI_BACKEND_URL_ENV];
  }

  _admitAndReserveSpend(spendCustody) {
    if (!spendCustody || typeof spendCustody !== 'object') {
      throw Object.assign(
        new Error(
          'refused_missing_operator_approval: GCPProvisioner.provision() requires explicit ' +
          'spendCustody ({manifest, plan, approval, quota, ledgerPath, account}) before stack.up()',
        ),
        {code: 'refused_missing_operator_approval'},
      );
    }
    const decision = reserveCampaignSpendAllocation({
      ledgerPath: spendCustody.ledgerPath,
      manifest: spendCustody.manifest,
      plan: spendCustody.plan,
      approval: spendCustody.approval,
      quota: spendCustody.quota,
      runtimeContext: {
        requireVmCreateSpec: true,
        project: this._project,
        account: spendCustody.account,
        zone: this._zone,
        clusterPrefix: this._clusterPrefix,
        campaignAllocationId: this._campaignAllocationId,
        stageId: spendCustody.stageId,
        candidate: spendCustody.candidate,
        machineType: this._machineType,
        bootDiskSizeGb: DISK_SIZE_GB,
        bootDiskType: DISK_TYPE,
        vmCount: this._vmCount,
        vmMaxRunDurationSeconds: this._lifetime.scheduling.maxRunDuration.seconds,
      },
      nowMs: spendCustody.nowMs,
    });
    if (!decision.admitted) {
      throw Object.assign(
        new Error(`${decision.refusalCode}: ${decision.reason}`),
        {code: decision.refusalCode, decision},
      );
    }
    this._spendReservation = {
      ledgerPath: spendCustody.ledgerPath,
      reservationId: decision.reservation.reservationId,
      clusterPrefix: this._clusterPrefix,
    };
    return decision;
  }

  _reconcileSpendReservation(outcome, cleanupVerified, note) {
    if (!this._spendReservation) return;
    const {ledgerPath, reservationId, clusterPrefix} = this._spendReservation;
    reconcileCampaignSpendAllocation({
      ledgerPath,
      reservationId,
      clusterPrefix,
      outcome,
      cleanupVerified,
      note,
    });
    if (cleanupVerified) this._spendReservation = null;
  }

  async _updateStack(stack, project, zone) {
    // Track the stack before any operation that can partially create cloud
    // resources. Pulumi can persist a partial update when a subset of VMs is
    // created before a zonal stockout; cleanup must still own that stack.
    this._stack = stack;
    try {
      await stack.setConfig('gcp:project', {value: project});
      await stack.setConfig('gcp:zone', {value: zone});
      return await stack.up({refresh: STACK_REFRESH, onOutput: () => {}});
    } catch (error) {
      await this._cleanupAfterProvisionFailure(error);
      throw error;
    }
  }

  async provision(options = {}) {
    // Validate machine type pricing up front BEFORE reserving spend so unpriced
    // machine types fail closed without burning an attempt or reservation.
    resolveMachineTypeOnDemandUsdPerHour(this._machineType, this._onDemandUsdPerHour);
    this._admitAndReserveSpend(options.spendCustody ?? this._spendCustody);

    let stack;
    try {
      this._pulumiDeps = await loadPulumiDeps();
      const {pulumi} = this._pulumiDeps;
      this._configureLocalBackend();

      // Ephemeral PKI for this provisioning run, in a 0700 temp dir.
      this._certDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'lagrange-gcp-docker-tls-'));
      fs.chmodSync(this._certDir, 0o700);
      this._generateCa();

      const project = this._project;
      const zone = this._zone;
      const program = harnessStackProgram(this._pulumiDeps, {
        project,
        zone,
        machineType: this._machineType,
        vmCount: this._vmCount,
        preemptible: this._preemptible,
        lifetime: this._lifetime,
        dockerSourceRanges: this._runnerSourceRanges(),
        clusterPrefix: this._clusterPrefix,
      });

      stack = await pulumi.automation.LocalWorkspace.createOrSelectStack({
        stackName: this._stackName,
        projectName: STACK_PROJECT_NAME,
        program,
      });
    } catch (err) {
      await this._cleanupAfterProvisionFailure(err);
      throw err;
    }

    // _updateStack owns its own failure cleanup so stack.up() errors clean up
    // exactly once rather than double-destroying or double-reconciling.
    const result = await this._updateStack(stack, this._project, this._zone);

    const ips = result.outputs.externalIps.value;
    const internalIps = result.outputs.internalIps.value;
    this._vmNames = result.outputs.instanceNames.value;
    this._provisionedAtMs = Date.now();
    try {
      const clientTls = await this._distributeCertificates(ips);
      return {
        hosts: arrayMap(
          ips,
          (ip) => `${DOCKER_PORT_PROTOCOL}://${ip}:${DOCKER_PORT}`,
        ),
        // Per-host reachability for host-network multi-host runs: the runner
        // reaches a host's daemon/containers via the external IP; nodes reach
        // each other via the VPC-internal IP (firewall allows 8080-9090
        // internal). hostInfo[i] aligns with hosts[i].
        hostInfo: arrayMap(ips, (externalIp, i) => ({
          externalIp,
          internalIp: internalIps[i],
          // The VM's name, which GCE also makes its hostname: the host
          // identity its nodes declare (scenario-host-topology.js
          // resolveProviderHostName).
          hostName: this._vmNames[i],
        })),
        tls: clientTls,
      };
    } catch (err) {
      // Cert distribution / readiness failed AFTER the VMs were created. Tear
      // the stack down here so a failed provision never leaks billable VMs,
      // surfacing any destroy closure failure on the thrown error.
      await this._cleanupAfterProvisionFailure(err);
      throw err;
    }
  }

  _wipeCertDir() {
    if (!this._certDir) return;
    try {
      fs.rmSync(this._certDir, {recursive: true, force: true});
    } catch (err) {
      process.stderr.write(
        'GCP provisioner: cert dir cleanup failed: ' +
        String(err?.message || err) + '\n');
    }
    this._certDir = null;
  }

  // Unconditional teardown after a partial provisioning failure: destroys the
  // stack, reconciles spend ledger, wipes certs, and surfaces any destroy
  // failure on the original error rather than silently swallowing it.
  async _cleanupAfterProvisionFailure(originalError) {
    let destroyErr = null;
    try {
      if (this._stack) {
        await this._stack.destroy({refresh: STACK_REFRESH, onOutput: () => {}});
        this._destroyedAtMs = Date.now();
        this._stack = null;
      }
    } catch (err) {
      destroyErr = err;
      process.stderr.write(
        'GCP provisioner: stack destroy after provisioning failure also failed ' +
        '(infra may still be billed): ' +
        String(err?.message || err) + '\n');
    }
    const outcome = destroyErr ? 'cleanup-incomplete' : 'partial-create-cleaned';
    const note = destroyErr ?
      String(destroyErr?.message || destroyErr) : 'partial provision destroyed';
    this._reconcileSpendReservation(outcome, destroyErr === null, note);
    this._wipeCertDir();
    if (destroyErr && originalError && typeof originalError === 'object') {
      Object.assign(originalError, {
        destroyFailure: destroyErr,
        closureIncomplete: true,
        mayStillBeBilled: true,
      });
    }
  }

  _gcloudScpAsync(vmName, local, remote) {
    return runAsync('gcloud', [
      'compute', 'scp',
      '--project', this._project,
      '--zone', this._zone,
      '--tunnel-through-iap',
      '--quiet',
      ...GCLOUD_SCP_CONTROL_FLAGS,
      local, `${vmName}:${remote}`,
    ]);
  }

  // gcloud's ssh forwards the operator's locale like ssh does; the remote
  // command runs in the harness's fixed locale (real-product-remote-shell.js).
  _gcloudSshAsync(vmName, remoteCmd) {
    return runAsync('gcloud', [
      'compute', 'ssh',
      '--project', this._project,
      '--zone', this._zone,
      '--tunnel-through-iap',
      '--quiet',
      ...GCLOUD_SSH_CONTROL_FLAGS,
      vmName, '--command', fixedLocaleCommand(remoteCmd),
    ]);
  }

  // stack.up() returns as soon as the image-backed instance exists, before its
  // guest agent necessarily accepts SSH. Probe both SSH and the baked Docker
  // unit. All VMs run this wait concurrently during certificate distribution.
  async _waitForVmReady(vmName) {
    const deadline = Date.now() + VM_READY_TIMEOUT_MS;
    const probe =
      'systemctl list-unit-files docker.service >/dev/null 2>&1 && ' +
      'systemctl cat docker.service >/dev/null 2>&1 && echo ready';
    let lastErr = null;
    while (Date.now() < deadline) {
      try {
        await this._gcloudSshAsync(vmName, probe);
        return;
      } catch (err) {
        lastErr = err;
        await wait(VM_READY_POLL_MS);
      }
    }
    throw new Error(
      `VM ${vmName} did not become ready within ` +
      `${VM_READY_TIMEOUT_MS}ms: ${lastErr ? lastErr.message : 'unknown'}`,
    );
  }

  // Push the CA + a per-VM server cert (SAN = that VM's external IP) to each
  // VM, then start docker and verify it is serving. Returns the client TLS
  // material for the harness. Any per-VM failure throws so provisioning fails
  // loudly at the point of cause rather than as an opaque TLS error later.
  async _distributeCertificates(externalIps) {
    const dir = this._certDir;
    const client = this._generateSignedCert('client', CLIENT_SUBJECT, null);
    const serverCertificates = arrayMap(externalIps, (ip, i) =>
      this._generateSignedCert(
        `server-${i}`, SERVER_SUBJECT, [ip, '127.0.0.1']),
    );
    await Promise.all(arrayMap(externalIps, async (_ip, i) => {
      const vmName = this._vmNames[i];
      const server = serverCertificates[i];
      await this._waitForVmReady(vmName);
      await this._gcloudSshAsync(
        vmName, `sudo mkdir -p ${VM_CERT_DIR} && sudo chmod 755 ${VM_CERT_DIR}`,
      );
      await this._gcloudScpAsync(
        vmName, path.join(dir, 'ca.pem'), '/tmp/ca.pem');
      await this._gcloudScpAsync(
        vmName, server.certPath, '/tmp/server-cert.pem');
      await this._gcloudScpAsync(
        vmName, server.keyPath, '/tmp/server-key.pem');
      await this._gcloudSshAsync(
        vmName,
        'sudo mv /tmp/ca.pem /tmp/server-cert.pem /tmp/server-key.pem ' +
        `${VM_CERT_DIR}/ && ` +
        `sudo chmod 600 ${VM_CERT_DIR}/server-key.pem && ` +
        `sudo chmod 644 ${VM_CERT_DIR}/ca.pem ` +
        `${VM_CERT_DIR}/server-cert.pem && ` +
        `sudo test -s ${VM_CERT_DIR}/server-key.pem && ` +
        `sudo test -s ${VM_CERT_DIR}/ca.pem && ` +
        `sudo mkdir -p ${VM_DOCKER_OVERRIDE_DIR} && ` +
        'printf \'%s\\n\' \'[Service]\' \'ExecStart=\' ' +
        '\'ExecStart=/usr/bin/dockerd -H fd:// ' +
        `-H tcp://0.0.0.0:${DOCKER_PORT} --tlsverify ` +
        `--tlscacert=${VM_CERT_DIR}/ca.pem ` +
        `--tlscert=${VM_CERT_DIR}/server-cert.pem ` +
        `--tlskey=${VM_CERT_DIR}/server-key.pem' | ` +
        `sudo tee ${VM_DOCKER_OVERRIDE_DIR}/override.conf >/dev/null && ` +
        'sudo systemctl daemon-reload && ' +
        'sudo systemctl restart docker || { ' +
        'sudo systemctl status docker --no-pager; ' +
        'sudo journalctl -u docker --no-pager -n 80; exit 1; }; ' +
        // Verify the daemon is actually serving before we hand its address
        // back; surfaces a broken cert/config here instead of downstream.
        'sudo systemctl is-active --quiet docker',
      );
    }));
    return {
      ca: fs.readFileSync(path.join(dir, 'ca.pem'), 'utf8'),
      cert: fs.readFileSync(client.certPath, 'utf8'),
      key: fs.readFileSync(client.keyPath, 'utf8'),
    };
  }

  /**
   * Install a locally-built Docker image onto every provisioned VM.
   * Exports the image from the runner's local daemon (`docker save`), pushes
   * the tarball to each VM over scp, and loads it into the VM's daemon
   * (`docker load`). This avoids a registry and avoids rebuilding per host.
   * Must be called after provision().
   * @param {string} image - Image tag as it exists in the local daemon
   */
  // Compress the image tarball and fan out scp/load to every VM concurrently.
  // The uncompressed docker-save tarball for distributed-db:test is ~341MB but
  // gzips to ~114MB (the Docker-Hub compressed size is ~68MB); shipping gzip
  // and loading in parallel cuts per-run distribution from ~30min to ~2min.
  async installImage(image) {
    if (this._vmNames.length === 0) {
      throw new Error(
        'installImage requires provision() to have completed first',
      );
    }
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-image-'));
    const rawTarball = path.join(tempDir, 'image.tar');
    const tarball = `${rawTarball}.gz`;
    try {
      // Separate argv-safe commands preserve docker-save failures and avoid
      // interpreting the image name or temporary path as shell syntax.
      run('docker', ['save', '--output', rawTarball, image]);
      run('gzip', ['-1', rawTarball]);
      await Promise.all(arrayMap(this._vmNames, async (vmName) => {
        await this._gcloudScpAsync(vmName, tarball, '/tmp/lagrange-image.tar.gz');
        // Always remove the remote tarball, even if docker load fails, so a
        // multi-hundred-MB artifact is never orphaned on the VM's disk.
        await this._gcloudSshAsync(
          vmName,
          'sudo docker load -i /tmp/lagrange-image.tar.gz; ' +
          'rc=$?; rm -f /tmp/lagrange-image.tar.gz; exit $rc',
        );
      }));
    } finally {
      try {
        fs.rmSync(tempDir, {recursive: true, force: true});
      } catch (_err) {
        // Best-effort tarball cleanup.
        process.stderr.write(
          'GCP provisioner: local image tarball cleanup failed: ' +
          String(_err?.message || _err) + '\n');
      }
    }
  }

  /**
   * Unconditionally tear down all provisioned GCP infrastructure, reconcile
   * spend ledger state, and wipe local certificates. Never blocked by approval
   * expiry or refusal; surfaces destroy closure failures loudly.
   */
  async destroy() {
    if (!this._stack) {
      throw new Error(
        'No active Pulumi stack. Call provision() before destroy().',
      );
    }
    let stackError = null;
    try {
      await this._stack.destroy({refresh: STACK_REFRESH, onOutput: () => {}});
      this._destroyedAtMs = Date.now();
      this._stack = null;
    } catch (err) {
      stackError = err;
    }
    this._reconcileSpendReservation(
      stackError ? 'cleanup-incomplete' : 'torn-down',
      stackError === null,
      stackError ? String(stackError?.message || stackError) : 'stack destroyed',
    );
    if (this._certDir) {
      try {
        fs.rmSync(this._certDir, {recursive: true, force: true});
      } catch (err) {
        process.stderr.write(
          'GCP provisioner: cert dir cleanup failed: ' +
          String(err?.message || err) + '\n');
      }
      this._certDir = null;
    }
    if (stackError) {
      stackError.closureIncomplete = true;
      stackError.mayStillBeBilled = true;
      throw stackError;
    }
  }

  /**
   * Estimate the total compute cost of the provisioned VMs for their uptime.
   * This is a coarse ESTIMATE from the curated price table — it covers VM
   * compute only (not disk, egress, or image storage) and is never billed
   * truth. Fails closed when machine type pricing is absent.
   * @returns {{totalUsd: number, uptimeMs: number, vmCount: number,
   *   machineType: string, usdPerHourPerVm: number, preemptible: boolean,
   *   estimated: true} | null}
   */
  estimateCost() {
    if (this._provisionedAtMs === null) {
      return null;
    }
    const endMs = this._destroyedAtMs !== null ?
      this._destroyedAtMs :
      Date.now();
    const uptimeMs = Math.max(0, endMs - this._provisionedAtMs);
    const onDemand = resolveMachineTypeOnDemandUsdPerHour(
      this._machineType,
      this._onDemandUsdPerHour,
    );
    const usdPerHourPerVm = this._preemptible ?
      onDemand * PREEMPTIBLE_PRICE_FRACTION :
      onDemand;
    const totalUsd =
      (uptimeMs / MS_PER_HOUR) * usdPerHourPerVm * this._vmCount;
    return {
      totalUsd,
      uptimeMs,
      vmCount: this._vmCount,
      machineType: this._machineType,
      usdPerHourPerVm,
      preemptible: this._preemptible,
      estimated: true,
    };
  }
}

export {
  GCP_HARNESS_IMAGE_FAMILY,
  GCPProvisioner,
  harnessImageSource,
  harnessStackProgram,
};
