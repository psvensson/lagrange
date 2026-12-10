#!/usr/bin/env node
/**
 * Comparative benchmark campaign runner: Lagrange, TiDB + TiKV and PostgreSQL
 * deployed as real product containers on real hosts, driven by the canonical
 * workload (stream B1) from a separate load-generator host.
 *
 * The default execution target is the home lab: hosts come from the
 * registered lab inventory (`node scripts/lab.js`, `harness` role, reachable,
 * Docker reachable, machine lock free), each is held with the machine-wide
 * lock under purpose `bench:<campaignId>` and released on exit, and the
 * thermal gate runs on every held host before deployment. GCP is explicit
 * (`--execution-target gcp --hosts ...`) and creates no infrastructure.
 *
 * A campaign never obtains an image, the harness commit or a reference-client
 * package itself. On GCP, `--provision` is the separate, explicit step that
 * places them (comparative-benchmark-provisioning.js) and exits; the campaign
 * is the next invocation with the same options.
 *
 * The campaign runs a frozen manifest (written and digested before any run)
 * and APPENDS a v2 campaign header and one record per attempted run to the
 * raw observation store. When a live campaign records attempted runs to the
 * repository's canonical raw-observations store, it invokes stream A's single
 * regeneration owner so derived JSONs and `docs/benchmarks/` stay in sync.
 */

import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {EXIT_CODES} from '../../../test/distributed/harness/constants.js';
import {DEFAULT_RAW_OBSERVATIONS_NDJSON_PATH} from '../../../test/distributed/harness/raw-observation-store.js';
import {regenerateAllBenchmarkArtifactsFromAdmitted} from '../../../test/distributed/harness/raw-observation-campaign-specs.js';
import {buildFormationDependencyContext} from '../../../test/distributed/harness/comparative-benchmark-campaign-fail-fast.js';
import {
  COMPARATIVE_PROFILES_BY_ID,
  SPEND_CUSTODY_VALUE_FLAGS,
  buildComparativeCampaignManifest,
  buildDryRunBudgetPreflight,
  enforceRunnerGcpSpendAdmission,
  researchProfileWithProduct,
  spendCustodyCliDefaults,
} from '../../../test/distributed/harness/comparative-benchmark-campaign-manifest.js';
import {
  RUN_STATE,
  beginDeploymentRoundTrip,
  campaignEvidenceDirOf,
  createCampaignRecordWriter,
  createTrialStrategyApplicator,
  isStrategyFailure,
  runComparativeCampaign,
} from '../../../test/distributed/harness/comparative-benchmark-campaign-runner.js';
import {
  buildPreTeardownDiagnosticsCollector,
  buildPreparedDeployOpts,
  buildResearchSubstrateDeps,
  campaignImagesByRole,
  collectHostFacts,
  describeLoadGenerator,
  describeSubstrate,
  dryRunSubstrate,
  ensureProductImages,
  recordPendingStorageSubdir,
  resolvePinnedImage,
  roundTripMeasurer,
} from '../../../test/distributed/harness/comparative-benchmark-host-preparation.js';
import {
  THERMAL_GATE,
  checkLabThermalHeadroom,
  holdLabBenchmarkHosts,
  measureLoadGeneratorRequirement,
  plannedLabLocks,
  readLabHolderRecords,
  releaseLabBenchmarkHosts,
  selectLabBenchmarkHosts,
  selectSingleLabBenchmarkHost,
} from '../../../test/distributed/harness/comparative-benchmark-lab-hosts.js';
import {
  createRemoteWorkloadRunner,
  createWorkloadRunExecutor,
  prepareLoadGeneratorCheckout,
} from '../../../test/distributed/harness/comparative-benchmark-workload-call-site.js';
import {
  buildProvisionVmDescriptor,
  comparativeProvisioningPlan,
  harnessCommitPusher,
  provisionComparativeHosts,
  readReferenceClientLock,
} from '../../../test/distributed/harness/comparative-benchmark-provisioning.js';
import {
  finalizePreparedCampaignSummary,
  loadRawObservationRecordOwner,
  researchAdmissionNote,
  shouldRegenerateCanonicalBenchmarkArtifacts,
} from '../../../test/distributed/harness/comparative-benchmark-record-owner.js';
import {composeCampaignHarnessIdentity} from '../../../test/distributed/harness/comparative-benchmark-harness-identity.js';
import {createSemanticGateStage} from '../../../test/distributed/harness/comparative-benchmark-semantic-gate.js';
import {runScenarioASemanticProofJourney} from '../../../test/distributed/scenarios/scenario-a-semantic-proof-journey.js';
import {
  COMPARATIVE_TARGET,
  LAGRANGE_IMAGE_DEFAULT,
  TARGET_DATA_HOSTS,
  deployComparativeTarget,
  teardownCampaignDeployment,
} from '../../../test/distributed/harness/real-product-cluster-deployers.js';
import {
  isKnownScenarioBTargetId,
} from '../../../test/distributed/harness/scenario-b-configuration-registry.js';
import {
  NODE_COUNT,
  SUBSTRATE_KIND,
} from '../../../test/distributed/harness/raw-observation-research-fields.js';
import {
  DEFAULT_INSPECT_TIMEOUT_MS,
  DEPLOYMENT_FAILURE,
  deploymentFailure,
  isDeploymentFailure,
  stripTransientExecutionOptions,
} from '../../../test/distributed/harness/real-product-deployment-contract.js';
import {
  createSshCommandRunner,
  sshOptions,
} from '../../../test/distributed/harness/real-product-remote-shell.js';
import {
  resolveLagrangeContainerImage,
} from '../../../test/distributed/harness/real-product-deployer-lagrange.js';
import {
  observeProductsAfterWindow,
} from '../../../test/distributed/harness/real-product-identity.js';
import {
  UsageError,
  isResearchProfileName,
  productCommitProvenance,
  resolveCheckoutLagrangeProvenance,
  validateProvisionOptions,
  validateSubstrateOptions,
  validateVmImageOptions,
} from '../../../test/distributed/harness/comparative-benchmark-revision-source.js';
import {GIT_OUTPUT_BOUND, execGit} from '../../../scripts/checks/git-invocation.js';
import {
  CONTROLLER_RESERVATION_KIND,
  CONTROLLER_WINDOW_TOKEN_ENV,
  acquireControllerReservation,
} from '../../../scripts/lab/controller-reservation.js';
import {discoverFleet, fleetRequirement} from '../../../scripts/lab/probe.js';
import {loadState, selectNodesByRole} from '../../../scripts/lab/state.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TARGET = Object.freeze({LAB: 'lab', GCP: 'gcp'});
const PROFILES = COMPARATIVE_PROFILES_BY_ID;
const RESEARCH_PROFILE = 'research';
const SCENARIO_B_V3_RESEARCH_PROFILE = 'scenario-b-v3-research';
// The smoke targets of stream A's coverage manifest.
const DEFAULT_TARGETS = Object.freeze([COMPARATIVE_TARGET.LAGRANGE,
  COMPARATIVE_TARGET.TIDB_TIKV, COMPARATIVE_TARGET.PG_SINGLE_PRIMARY]);
const PLAN_SCHEMA = 'lagrange-comparative-campaign-plan/v3';
const SUMMARY_SCHEMA = 'lagrange-comparative-campaign-summary/v1';
const SSH_TIMEOUT_MS = 120000;
const SSH_MAX_BUFFER = 64 * 1024 * 1024;
const MS_PER_MINUTE = 60000;
const DEFAULT_LOCK_WAIT_MINUTES = 30;
const HARNESS_ROLE = 'harness';
const BENCHMARK_RESERVATION_PREFIX = 'benchmark ';

const USAGE = `Usage: node docs/benchmarks/cloud/run-comparative-benchmarks.mjs [options]

Options:
  --execution-target <lab|gcp>  Where the campaign runs (default: lab; uses registered lab
                                inventory locked per host). GCP is explicit with --hosts.
  --load-generator <name>       lab only: registered harness host running the workload;
                                refused, never substituted, if ineligible
  --hosts <ip,...>              gcp only: data hosts first, load generator last
  --ssh-hosts <ip,...>          gcp only: external SSH addresses matching --hosts
  --ssh-user <user>             gcp only: SSH user (default: $SSH_USER)
  --ssh-key <path>              gcp only: SSH private key
  --client-checkout <path>      gcp only: checkout on the load generator, at this commit
  --client-node <path>          gcp only: Node >= 22 on the load generator (default: node)
  --vm-host-mode <standard|prepared>, --vm-image-name <n>, --vm-image-id <id>
                                gcp only: explicit prepared host image mode and immutable image
                                identity (with --vm-image-project; recorded in --provision and
                                research substrate.hostImage)
  --vm-image-family <f>, --vm-image-project <p>, --vm-boot-disk-size <s>,
  --vm-boot-disk-type <t>, --vm-firewall-allow <rules>
                                with --provision, required VM creation facts per host (in prepared
                                mode --vm-image-name and --vm-image-id replace required family)
  --provision                   gcp only: place images, harness commit, and reference-client
                                npm cache, verify them, and exit (no campaign)
  --targets <a,b,...>           ${Object.values(COMPARATIVE_TARGET).join(', ')}
                                (default: ${DEFAULT_TARGETS.join(',')})
  --profile <smoke|capacity|research|scenario-b-research|scenario-b-v3-research>
                                smoke (default); capacity (paired sweep);
                                research (Scenario A, needs --storage-root);
                                scenario-b-research (Scenario B warm-cluster research);
                                scenario-b-v3-research (Scenario B v3 partitioned research)
  --substrate <kind>            research only, lab: lab-multi-host (default) or
                                lab-single-host (needs --single-host); gcp is gcp-same-zone
  --single-host <name>          with --substrate lab-single-host: the registered lab host
  --formation-wait-seconds <n>  research only: formation readiness deadline in seconds (1-1800)
  --trials <n>                  research only: consecutive trials in one deployment group (>= 1)
  --strategies <id1,id2,...>    research only: comma-separated runtime strategy identifiers
  --sweep-points <list>         scenario-b-research / scenario-b-v3-research: comma-separated
                                points (w<workers>@<rate>x<decisions> or <workers>:<rate>:<n>)
  --dataset-profile <id>        scenario-b-v3-research only: b0-lab-partitioned-v3 or b1-primary-v3
  --slo-p99-ms <n>              research only: target end-to-end p99 latency bound in ms (> 0)
  --offered-rate-per-sec <n>, --offered-rate <n>  research only: open-loop rate (> 0)
  --workers <n>, --concurrency <n>                research only: concurrent workers (>= 1)
  --measured-operations <n>, --sample-size <n>    research only: total measured ops
  --measurement-operations-per-worker <n>         research only: measured ops per worker (>= 1)
  --warmup-operations-per-worker <n>              research only: warmup ops per worker (>= 0)
  --product-commit <sha>        research only: 40-hex product commit; refused with
                                --lagrange-version/--lagrange-revision/--lagrange-src-fingerprint
  --campaign-id <id>            Campaign id (default: generated)
  --storage-root <path>         Host directory for product data volumes
  --lagrange-image <ref>        Lagrange image (default: ${LAGRANGE_IMAGE_DEFAULT})
  --lagrange-image-content <sha256>  Ordered RootFS diff_ids digest verified on every data host
  --lagrange-version <v>        Product version the image must report
  --lagrange-revision <sha>     org.opencontainers.image.revision the image must carry
  --raw-observations <path>     Append-only record store
  --formation-fail-fast-state <path>  Optional shared session state file for cross-campaign formation fail-fast
  --output <path>               Campaign summary JSON
  --lock-wait-minutes <n>       Bounded wait for each lab host lock (default: 30)
  --dry-run                     Print the manifest and hosts it would lock
  --from-recorded-facts         With --dry-run: plan from recorded inventory facts
  --help                        Show this help
`;

const LOAD_GENERATOR_FLAG = '--load-generator';

const VALUE_FLAGS = Object.freeze({
  '--execution-target': 'executionTarget', '--hosts': 'hostsRaw',
  '--ssh-hosts': 'sshHostsRaw', '--ssh-user': 'sshUser', '--ssh-key': 'sshKey',
  '--targets': 'targetsRaw', '--profile': 'profile', '--substrate': 'substrate',
  '--single-host': 'singleHostName', '--product-commit': 'productCommit',
  '--formation-wait-seconds': 'formationWaitRaw', '--trials': 'trialsRaw',
  '--strategies': 'strategiesRaw', '--sweep-points': 'sweepPointsRaw',
  '--dataset-profile': 'datasetProfileRaw', '--slo-p99-ms': 'sloP99MsRaw',
  '--offered-rate-per-sec': 'offeredRateRaw', '--offered-rate': 'offeredRateRaw',
  '--workers': 'workersRaw', '--concurrency': 'workersRaw',
  '--measured-operations': 'measuredOperationsRaw', '--sample-size': 'measuredOperationsRaw',
  '--measurement-operations-per-worker': 'measurementOpsPerWorkerRaw',
  '--warmup-operations-per-worker': 'warmupOpsPerWorkerRaw',
  '--campaign-id': 'campaignId',
  '--storage-root': 'storageRoot', '--lagrange-image': 'lagrangeImage',
  '--raw-observations': 'rawObservationsPath', '--output': 'outputPath',
  '--formation-fail-fast-state': 'formationFailFastStatePath',
  '--lock-wait-minutes': 'lockWaitMinutes', '--client-checkout': 'clientCheckout',
  [LOAD_GENERATOR_FLAG]: 'loadGeneratorName', '--client-node': 'clientNode',
  '--lagrange-version': 'lagrangeVersion',
  '--lagrange-image-digest': 'lagrangeImageDigest',
  '--lagrange-image-content': 'lagrangeImageContent',
  '--lagrange-revision': 'lagrangeRevision',
  '--vm-host-mode': 'vmHostMode', '--vm-image-name': 'vmImageName', '--vm-image-id': 'vmImageId',
  '--vm-image-family': 'vmImageFamily', '--vm-image-project': 'vmImageProject',
  '--vm-boot-disk-size': 'vmBootDiskSize', '--vm-boot-disk-type': 'vmBootDiskType',
  '--vm-firewall-allow': 'vmFirewallAllow',
  '--lagrange-src-fingerprint': 'lagrangeSrcFingerprint',
  ...SPEND_CUSTODY_VALUE_FLAGS,
});

function list(text) {
  return String(text || '').split(',').map((part) => part.trim()).filter(Boolean);
}

function generatedCampaignId() {
  const stamp = new Date().toISOString().replace(/[-:]/gu, '').replace(/\..*$/u, 'Z');
  return `bench-${stamp}-${randomBytes(3).toString('hex')}`;
}

const BOOLEAN_FLAGS = Object.freeze({
  '--help': 'help', '-h': 'help', '--dry-run': 'dryRun',
  '--from-recorded-facts': 'fromRecordedFacts', '--provision': 'provision',
});

function validateLoadGeneratorOption(opts) {
  if (opts.executionTarget !== TARGET.LAB && opts.loadGeneratorName !== null) {
    throw new UsageError('--load-generator is only for --execution-target lab');
  }
  if (opts.loadGeneratorName !== null && !/^[^\s-]\S*$/u.test(opts.loadGeneratorName)) {
    throw new UsageError('--load-generator needs a registered lab host name, got ' +
      JSON.stringify(opts.loadGeneratorName));
  }
}

function validateScenarioBV3ResearchOptions(opts) {
  const targets = list(opts.targetsRaw);
  if (targets.length !== 1 || !isKnownScenarioBTargetId(targets[0])) {
    throw new UsageError(
      `--profile ${opts.profile} measures one registered Scenario B target, got ${opts.targetsRaw}`,
    );
  }
  if ((TARGET_DATA_HOSTS[targets[0]] ?? 0) < NODE_COUNT) {
    throw new UsageError(
      `--profile ${opts.profile} requires a target with at least ${NODE_COUNT} data hosts, ` +
        `got ${targets[0]}`,
    );
  }
  if (opts.productCommit && !hasLagrangeTarget(targets)) {
    throw new UsageError('--product-commit is only valid with a Lagrange target');
  }
  if (opts.substrate === SUBSTRATE_KIND.SINGLE_HOST &&
      targets[0] !== COMPARATIVE_TARGET.LAGRANGE) {
    throw new UsageError('--substrate lab-single-host is only supported with --targets lagrange');
  }
}

function validateResearchProfileOptions(opts) {
  if (!isResearchProfileName(opts.profile)) return;
  if (opts.profile === SCENARIO_B_V3_RESEARCH_PROFILE) {
    validateScenarioBV3ResearchOptions(opts);
    return;
  }
  if (opts.targetsRaw !== COMPARATIVE_TARGET.LAGRANGE) {
    throw new UsageError(`--profile ${opts.profile} measures one product: --targets lagrange`);
  }
  if (opts.profile === RESEARCH_PROFILE && !opts.storageRoot) {
    throw new UsageError('--profile research needs --storage-root: the durability proof of the ' +
      'semantic gate needs storage that survives its container');
  }
}

function validateCliOptions(opts) {
  if (!Object.values(TARGET).includes(opts.executionTarget)) {
    throw new UsageError(`--execution-target must be lab or gcp, got ${opts.executionTarget}`);
  }
  if (opts.executionTarget === TARGET.LAB && (opts.hostsRaw || opts.sshHostsRaw)) {
    throw new UsageError('lab hosts come from the registered lab inventory ' +
      '(node scripts/lab.js); --hosts/--ssh-hosts are for --execution-target gcp');
  }
  validateLoadGeneratorOption(opts);
  if (!PROFILES[opts.profile]) throw new UsageError(`unknown profile ${opts.profile}`);
  validateSubstrateOptions(opts);
  validateResearchProfileOptions(opts);
  if (opts.provision) validateProvisionOptions(opts);
  else validateVmImageOptions(opts);
}

// Two explicit load generators are ambiguous operator intent, never "the last one".
function rejectRepeatedLoadGenerator(argv) {
  if (argv.filter((arg) => arg === LOAD_GENERATOR_FLAG).length > 1) {
    throw new UsageError(`${LOAD_GENERATOR_FLAG} may be given once`);
  }
}

function defaultCliOptions(env) {
  return {
    executionTarget: env.EXECUTION_TARGET || TARGET.LAB,
    hostsRaw: '', sshHostsRaw: '', sshUser: env.SSH_USER || '', sshKey: env.SSH_KEY || '',
    targetsRaw: '', profile: 'smoke', campaignId: '',
    storageRoot: '', lagrangeImage: LAGRANGE_IMAGE_DEFAULT,
    rawObservationsPath: '', outputPath: '',
    lockWaitMinutes: String(DEFAULT_LOCK_WAIT_MINUTES), clientCheckout: '', clientNode: 'node',
    loadGeneratorName: null, substrate: '', singleHostName: '', formationWaitRaw: '',
    trialsRaw: '', strategiesRaw: '', sweepPointsRaw: '', datasetProfileRaw: '', sloP99MsRaw: '',
    offeredRateRaw: '', workersRaw: '',
    measuredOperationsRaw: '', measurementOpsPerWorkerRaw: '', warmupOpsPerWorkerRaw: '',
    repetitionsRaw: '', productCommit: '', dryRun: false, provision: false,
    vmHostMode: '', vmImageFamily: '', vmImageProject: '', vmImageName: '', vmImageId: '',
    vmBootDiskSize: '', vmBootDiskType: '', vmFirewallAllow: '',
    ...spendCustodyCliDefaults(env),
    help: false,
  };
}

function parseCliArgs(argv, env) {
  rejectRepeatedLoadGenerator(argv);
  const opts = defaultCliOptions(env);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (BOOLEAN_FLAGS[arg]) opts[BOOLEAN_FLAGS[arg]] = true;
    else if (VALUE_FLAGS[arg] && argv[index + 1] !== undefined) {
      opts[VALUE_FLAGS[arg]] = argv[index + 1];
      index += 1;
    } else throw new UsageError(`unknown or incomplete option ${arg}`);
  }
  const isResearch = isResearchProfileName(opts.profile);
  opts.targetsRaw = opts.targetsRaw || (isResearch ?
    COMPARATIVE_TARGET.LAGRANGE : DEFAULT_TARGETS.join(','));
  validateCliOptions(opts);
  opts.campaignId = opts.campaignId || generatedCampaignId();
  opts.rawObservationsPath = opts.rawObservationsPath || (isResearch ?
    `test-output/research-sessions/${opts.campaignId}/raw-observations.ndjson` :
    DEFAULT_RAW_OBSERVATIONS_NDJSON_PATH);
  opts.targets = list(opts.targetsRaw);
  opts.repetitions = opts.repetitionsRaw ? Number(opts.repetitionsRaw) : undefined;
  opts.outputPath = opts.outputPath ||
    `test-output/cloud-benchmarks/comparative-campaign-${opts.campaignId}.json`;
  return opts;
}

function dataHostCountOf(targets) {
  return Math.max(...targets.map((target) => TARGET_DATA_HOSTS[target]));
}

// The first data-host-count addresses are data hosts and the LAST is the load
// generator (provision-gcp.sh lists its dedicated client VM last); any
// addresses between them are not used by the campaign.
function gcpHosts(opts, dataHostCount) {
  const ips = list(opts.hostsRaw);
  if (ips.length < dataHostCount + 1) {
    throw new UsageError('--execution-target gcp needs --hosts with at least ' +
      `${dataHostCount + 1} internal IPs (${dataHostCount} data hosts + 1 load generator, ` +
      `last), got ${ips.length}`);
  }
  const ssh = list(opts.sshHostsRaw);
  const host = (index, role) => ({name: ips[index], ip: ips[index], role,
    sshTarget: `${opts.sshUser ? `${opts.sshUser}@` : ''}${ssh[index] || ips[index]}`,
    repoPath: role === 'client' ? opts.clientCheckout || null : null,
    nodePath: role === 'client' ? opts.clientNode : null});
  return [...Array.from({length: dataHostCount}, (_unused, index) => host(index, 'data')),
    host(ips.length - 1, 'client')];
}

function createSshRun(hosts, opts) {
  return createSshCommandRunner({hosts, opts, defaultTimeoutMs: SSH_TIMEOUT_MS,
    maxBuffer: SSH_MAX_BUFFER});
}

// The harness identity the campaign header carries (stream A's same-harness
// shape), the commit and checkout state read through the repository's one git
// invocation owner. A git read that fails throws: a campaign never records a
// substitute commit.
function harnessIdentity(manifest) {
  const git = (args) => String(execGit(args, {cwd: REPO_ROOT, encoding: 'utf8',
    bound: GIT_OUTPUT_BOUND.COMMAND})).trim();
  return composeCampaignHarnessIdentity({gitCommit: git(['rev-parse', 'HEAD']),
    checkoutDirty: git(['status', '--porcelain']) !== '',
    scenario: manifest.runs?.[0]?.scenario ?? null,
    systems: manifest.plan.systems, targets: manifest.targets});
}

function hasLagrangeTarget(targets) {
  return targets.some((target) => target === COMPARATIVE_TARGET.LAGRANGE ||
    target === 'lagrange-5node-rf3' || target === 'lagrange-7node-rf3');
}

async function runCampaign({opts, manifest, hosts, physicalExtras}) {
  if (hasLagrangeTarget(manifest.targets)) {
    opts.lagrangeImage = resolveLagrangeContainerImage(opts);
  }
  const sshRun = createSshRun(hosts, opts);
  const facts = await collectHostFacts({hosts, sshRun, opts, substrate: opts.substrate});
  const physicalHosts = facts.map((fact, index) => ({...fact, name: hosts[index].name,
    role: hosts[index].role, ...(physicalExtras[hosts[index].name] || {})}));
  const pinned = hasLagrangeTarget(manifest.targets) && opts.lagrangeImageContent ?
    await resolvePinnedImage({
      hosts: hosts.filter((host) => host.role === 'data'),
      contentIdentity: opts.lagrangeImageContent, registryRef: opts.lagrangeImage, sshRun,
      opts}) : null;
  const images = campaignImagesByRole({targets: manifest.targets,
    lagrangeImage: opts.lagrangeImage});
  await ensureProductImages({hosts: hosts.filter((host) => host.role === 'data'), role: 'data',
    sshRun, opts,
    images: images.data.filter((image) => !(pinned && image === opts.lagrangeImage))});
  await ensureProductImages({hosts: hosts.filter((host) => host.role === 'client'),
    role: 'client', sshRun, opts, images: images.client});
  const recordOwner = await loadRawObservationRecordOwner();
  const client = hosts.find((host) => host.role === 'client');
  if (!client.repoPath || !client.nodePath) {
    throw new UsageError('the load generator needs a checkout at the harness commit: ' +
      'lab hosts record one; for gcp pass --client-checkout <path>');
  }
  const harness = await harnessIdentity(manifest);
  // The CLI runs from a worktree of the load generator's checkout at the
  // harness commit; the checkout itself is never moved.
  const loadGenerator = await prepareLoadGeneratorCheckout({sshRun, opts, host: client,
    harnessCommit: harness.gitCommit, campaignId: manifest.campaignId});
  // The worktree's removal is part of the campaign's closure: a failure is
  // recorded in the summary (or on the campaign's own error), never swallowed.
  let summary;
  try {
    summary = await runPreparedCampaign({opts, manifest, hosts, sshRun, facts, physicalHosts,
      pinned, recordOwner, client, harness, loadGeneratorHost: loadGenerator.host});
  } catch (error) {
    throw Object.assign(error, {loadGeneratorWorktree: await loadGenerator.release()});
  }
  return {...summary, closure: {loadGeneratorWorktree: await loadGenerator.release()}};
}

async function runPreparedCampaign({opts, manifest, hosts, sshRun, facts, physicalHosts,
  pinned, recordOwner, client, harness, loadGeneratorHost}) {
  const dataIps = hosts.filter((host) => host.role === 'data').map((host) => host.ip);
  const single = opts.substrate === SUBSTRATE_KIND.SINGLE_HOST;
  // The first look places all three nodes on its one host.
  const nodeIps = single ? Array.from({length: NODE_COUNT}, () => dataIps[0]) : dataIps;
  const substrate = manifest.plan.profileClass === RESEARCH_PROFILE ?
    await describeSubstrate({opts, hosts, facts, sshRun}) : null;
  // The semantic proof journey runs here, on the controller; PostgreSQL admits
  // the controller's address (as the data host sees it) next to the load generator.
  const controllerIp = (await sshRun(dataIps[0], opts, 'echo "${SSH_CLIENT%% *}"')).trim();
  const deployOpts = buildPreparedDeployOpts({opts, manifest, pinned, controllerIp});
  const evidenceDir = campaignEvidenceDirOf({rootDir: REPO_ROOT,
    profileClass: manifest.plan.profileClass, rawObservationsPath: opts.rawObservationsPath,
    campaignId: manifest.campaignId});
  // What the network looked like right after the containers started, kept per run even if
  // the formation then fails (the seed node stands for the endpoint, which is not yet bound).
  // All round-trip matrices run strictly outside the measurement window; per-source chains run
  // in parallel across distinct source hosts while preserving identical ordered entries.
  const atDeployment = new Map();
  const roundTrip = substrate ?
    roundTripMeasurer({opts, manifest, sshRun, client, parallel: true}) : null;
  const measureAtDeployment = (run, roles) => beginDeploymentRoundTrip(atDeployment, run.runId,
    () => roundTrip({deployment: {roles, endpoint: {host: roles[0].address || roles[0].host}}}));
  const recordWriter = createCampaignRecordWriter({rootDir: REPO_ROOT,
    file: opts.rawObservationsPath, profileClass: manifest.plan.profileClass});
  let deploymentSeq = 0;
  const pendingStorageByHost = new Map();
  const datasetByRunId = new Map();
  const datasetOfRun = (run) => datasetByRunId.get(run?.runId) ?? null;
  const deployArm = (run, {signal = null, deadlineAtMs = null} = {}) => {
    deploymentSeq += 1;
    const subDir = opts.storageRoot ? `${run.runId}-d${deploymentSeq}` : null;
    const targetHostCount = TARGET_DATA_HOSTS[run.targetId] ?? dataIps.length;
    recordPendingStorageSubdir(pendingStorageByHost, dataIps.slice(0, targetHostCount), subDir);
    const cleanOpts = stripTransientExecutionOptions({
      ...deployOpts,
      ...(subDir ? {storageRoot: `${opts.storageRoot}/${subDir}`} : {}),
    });
    return deployComparativeTarget(run.targetId, {
      hosts: nodeIps,
      clientIp: client.ip,
      sshRun,
      opts: cleanOpts,
      signal,
      deadlineAtMs,
      campaignId: manifest.campaignId,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      ...(substrate ? {onNodesStarted: ({roles}) => measureAtDeployment(run, roles)} : {}),
    });
  };
  const teardown = async () => teardownCampaignDeployment({
    hosts: hosts.map((host) => host.ip),
    campaignId: manifest.campaignId,
    campaignNetwork: single,
    storageRoot: opts.storageRoot,
    pendingStorageByHost,
    sshRun,
    opts,
  });
  const semanticGate = createSemanticGateStage({journey: runScenarioASemanticProofJourney,
    sshRun, opts, loadGeneratorHost, now: Date.now,
    redeploy: async (run, {signal = null, deadlineAtMs = null} = {}) => {
      const closed = await teardown();
      if (!closed.complete) {
        const message = closed.containersClosed === false ?
          'cannot redeploy while prior campaign containers remain unclosed' :
          'cannot redeploy while prior campaign storage cleanup is incomplete';
        throw deploymentFailure(
          DEPLOYMENT_FAILURE.DEPLOYMENT_COMMAND_FAILED,
          message,
          {closure: closed},
        );
      }
      return deployArm(run, {signal, deadlineAtMs});
    },
    evidenceDirOf: (run) => path.resolve(REPO_ROOT,
      `test-output/bench/${manifest.campaignId}/${run.runId}/semantic-gate`)});
  const deps = {
    runSemanticGate: ({run, manifest, deployment, signal, deadlineAtMs, deadlineAt}) =>
      semanticGate({
        run,
        manifest,
        deployment,
        signal,
        deadlineAtMs: deadlineAtMs ?? deadlineAt ?? deps.deadlineAt,
      }),
    recordOwner,
    now: Date.now,
    deadlineAt: Date.now() + manifest.campaignBudgetMinutes * MS_PER_MINUTE,
    deployRun: deployArm,
    executeWorkloadRun: (() => {
      const remoteRunner = createRemoteWorkloadRunner({
        sshRun,
        opts,
        host: loadGeneratorHost,
        harnessCommit: harness.gitCommit,
        campaignId: manifest.campaignId,
        // The retained statement files of every run come into the campaign evidence.
        campaignEvidenceDir: evidenceDir,
      });
      const executor = createWorkloadRunExecutor({
        clientHost: client.ip,
        colocationAllowed: single,
        runWorkload: (request, run, callOpts = {}) => remoteRunner(request, run, callOpts),
        evidenceDirOf: (run) =>
          `test-output/bench/${manifest.campaignId}/${run.runId}/evidence`,
        describeLoadGenerator: () => describeLoadGenerator({
          host: client,
          hostFacts: facts[hosts.indexOf(client)],
        }),
      });
      return async (params) => {
        const result = await executor(params);
        if (params?.run?.runId && result?.dataset) {
          datasetByRunId.set(params.run.runId, result.dataset);
        }
        return result;
      };
    })(),
    inspectProducts: (deployment) => observeProductsAfterWindow({
      sshRun,
      opts,
      products: deployment.identity.products,
      timeoutMs: DEFAULT_INSPECT_TIMEOUT_MS,
    }),
    applyTrialStrategy: createTrialStrategyApplicator({now: Date.now}),
    ...(opts.executionTarget === TARGET.LAB ? {
      checkThermalHeadroom: () => checkLabThermalHeadroom({
        hosts: distinctHosts(hosts),
        sshRun,
        opts,
      }),
    } : {}),
    teardownRun: teardown,
    appendRecords: (records) => recordWriter.appendRecords(records),
    collectNodeLogs: buildPreTeardownDiagnosticsCollector({
      includeNodeLogs: false, evidenceDir, sshRun, opts, datasetOfRun,
    }),
    ...buildResearchSubstrateDeps({
      substrate, roundTrip, atDeployment, sshRun, opts, client, manifest, evidenceDir, datasetOfRun,
    }),
    formationFailFastStatePath: opts.formationFailFastStatePath ?
      path.resolve(REPO_ROOT, opts.formationFailFastStatePath) : null,
    formationDependencyContext: buildFormationDependencyContext({
      opts, manifest, dataHosts: nodeIps, pinned,
    }),
  };
  // A signal stops issuing new runs; the run in flight finishes its teardown.
  const stop = () => {
    deps.deadlineAt = 0;
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const summary = await runComparativeCampaign({manifest,
      header: {executionTarget: opts.executionTarget, physicalHosts, harness,
        ...(substrate ? {substrate} : {}),
        ...(manifest.plan.product ? {product: {...manifest.plan.product,
          harnessCommit: harness.gitCommit}} : {})}, deps});
    return finalizePreparedCampaignSummary({
      rootDir: REPO_ROOT, summary, manifest, opts, recordOwner, substrate,
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

// The explicit GCP provisioning step: what the campaign with these options will
// check for, placed and verified on its hosts. The harness commit is the
// controller's HEAD (the commit the campaign records), pushed over the same ssh.
async function provisionGcpHosts({opts, manifest, dataHostCount}) {
  const hosts = gcpHosts(opts, dataHostCount);
  if (hasLagrangeTarget(manifest.targets)) {
    opts.lagrangeImage = resolveLagrangeContainerImage(opts);
  }
  // The same harness identity the campaign records (awaited, as runCampaign does).
  const {gitCommit} = await harnessIdentity(manifest);
  enforceRunnerGcpSpendAdmission({opts, manifest, gitCommit, deploymentFailure});
  const plan = comparativeProvisioningPlan({targets: manifest.targets,
    lagrangeImage: opts.lagrangeImage, harnessCommit: gitCommit,
    referenceClientLock: readReferenceClientLock(REPO_ROOT, gitCommit),
    vm: buildProvisionVmDescriptor(opts),
    nodeMinimum: fleetRequirement(REPO_ROOT, gitCommit).nodeMinimum});
  return provisionComparativeHosts({hosts, plan, sshRun: createSshRun(hosts, opts), opts,
    pushHarnessCommit: harnessCommitPusher({controllerRoot: REPO_ROOT,
      sshCommand: ['ssh', ...sshOptions(opts)]})});
}

// The lab hosts a campaign runs on: the named single host (as data host and as
// load generator) for the first look, the usual selection otherwise.
function selectCampaignLabHosts({opts, state, fleet, dataHostCount, requirement,
  loadGeneratorRequirement}) {
  return opts.substrate === SUBSTRATE_KIND.SINGLE_HOST ?
    selectSingleLabBenchmarkHost({state, fleet, hostName: opts.singleHostName,
      nodeMinimum: requirement.nodeMinimum, loadGeneratorRequirement}) :
    selectLabBenchmarkHosts({state, fleet, dataHostCount, nodeMinimum: requirement.nodeMinimum,
      loadGeneratorRequirement, loadGeneratorName: opts.loadGeneratorName});
}

// One entry per machine: the first look names its host twice (data and load generator).
function distinctHosts(hosts) {
  return hosts.filter((host, index) => hosts.findIndex((one) => one.name === host.name) === index);
}

function restoreControllerWindowToken(previousToken) {
  if (previousToken === undefined) delete process.env[CONTROLLER_WINDOW_TOKEN_ENV];
  else process.env[CONTROLLER_WINDOW_TOKEN_ENV] = previousToken;
}

async function runLabCampaign({opts, manifest, dataHostCount}) {
  const state = await loadState({allowMissing: false});
  const {requirement, fleet} = await discoverLabFleet(state);
  // Measured now, from the tree the load generator will check out; recorded
  // with the load generator in the campaign header.
  const loadGeneratorRequirement = measureLoadGeneratorRequirement(REPO_ROOT);
  const hosts = selectCampaignLabHosts({opts, state, fleet, dataHostCount, requirement,
    loadGeneratorRequirement});
  const budgetMs = manifest.campaignBudgetMinutes * MS_PER_MINUTE;
  const reservation = acquireControllerReservation({
    kind: CONTROLLER_RESERVATION_KIND.BENCHMARK,
    purpose: `${BENCHMARK_RESERVATION_PREFIX}${manifest.campaignId}`,
    expectedMinutes: manifest.campaignBudgetMinutes,
  });
  const previousToken = process.env[CONTROLLER_WINDOW_TOKEN_ENV];
  process.env[CONTROLLER_WINDOW_TOKEN_ENV] = reservation.token;
  let sessions = [];
  try {
    sessions = await holdLabBenchmarkHosts({hosts: distinctHosts(hosts),
      campaignId: manifest.campaignId,
      waitMs: Number(opts.lockWaitMinutes) * MS_PER_MINUTE, expectedMs: budgetMs});
    const sshRun = createSshRun(hosts, opts);
    const held = distinctHosts(hosts);
    const thermal = await checkLabThermalHeadroom({hosts: held, sshRun, opts});
    const holders = await readLabHolderRecords({hosts: held, sshRun, opts});
    const extras = Object.fromEntries(held.map((host) => [host.name,
      {lab: {holder: holders[host.name], thermal: thermal[host.name],
        ...(host.role === 'client' ? {loadGeneratorDiskRequirement: loadGeneratorRequirement} :
          {})}}]));
    return await runCampaign({opts, manifest, hosts, physicalExtras: extras});
  } finally {
    restoreControllerWindowToken(previousToken);
    try {
      await releaseLabBenchmarkHosts(sessions);
    } finally {
      reservation.release();
    }
  }
}

// The fleet's current facts through the lab owner's discovery (read-only).
async function discoverLabFleet(state) {
  const requirement = fleetRequirement(REPO_ROOT);
  return {requirement, fleet: await discoverFleet({nodes: selectNodesByRole(state, HARNESS_ROLE),
    controllerRepoPath: REPO_ROOT, lockGraphSha256: requirement.lockGraphSha256,
    nodeMinimum: requirement.nodeMinimum})};
}

function buildResearchDryRunFields(opts, manifest, hosts) {
  if (manifest.plan.profileClass !== RESEARCH_PROFILE) return {};
  return {
    admission: {status: 'not-admissible', note: researchAdmissionNote(manifest)},
    storageRoot: opts.storageRoot || null,
    substrate: dryRunSubstrate(opts, hosts),
    formationWaitSeconds: manifest.plan.formationWaitSeconds,
    ...(manifest.plan.sweepPoints ? {sweepPoints: manifest.plan.sweepPoints} : {}),
    ...(manifest.plan.product ? {product: manifest.plan.product} : {}),
  };
}

function buildDryRunHostFields(lab, opts, hosts, campaignId) {
  const hostSource = lab ?
    `registered lab inventory (${opts.fromRecordedFacts ?
      'recorded facts' : 'facts discovered now'})` :
    '--hosts (no infrastructure is created)';
  return {
    hostSource,
    ...(lab ? {labHosts: hosts.map(({name, ip, role, lock}) => ({name, ip, role, lock}))} :
      {hosts: hosts.map(({ip, sshTarget, role}) => ({ip, sshTarget, role}))}),
    wouldLock: lab ? plannedLabLocks(hosts, campaignId) : [],
    thermalGate: lab ? THERMAL_GATE : null,
  };
}

async function dryRunPlan({opts, manifest, dataHostCount}) {
  const lab = opts.executionTarget === TARGET.LAB;
  let hosts;
  let loadGeneratorRequirement = null;
  if (lab) {
    const state = await loadState({allowMissing: false});
    const {requirement, fleet} = opts.fromRecordedFacts ?
      {requirement: fleetRequirement(REPO_ROOT), fleet: null} : await discoverLabFleet(state);
    loadGeneratorRequirement = measureLoadGeneratorRequirement(REPO_ROOT);
    hosts = selectCampaignLabHosts({opts, state, fleet, dataHostCount, requirement,
      loadGeneratorRequirement});
  } else {
    hosts = gcpHosts(opts, dataHostCount);
  }
  const budgetPreflight = buildDryRunBudgetPreflight(opts, manifest);
  return {
    schema: PLAN_SCHEMA, executionTarget: opts.executionTarget,
    campaignId: manifest.campaignId, manifestDigest: manifest.manifestDigest,
    rawObservationsPath: opts.rawObservationsPath,
    ...(opts.formationFailFastStatePath ?
      {formationFailFastStatePath: opts.formationFailFastStatePath} : {}),
    ...buildResearchDryRunFields(opts, manifest, hosts),
    ...(budgetPreflight ? {budgetPreflight} : {}),
    ...buildDryRunHostFields(lab, opts, hosts, manifest.campaignId),
    loadGeneratorRequirement,
    manifest,
  };
}

function buildMainManifest(opts, product) {
  const baseProfile = opts.profileOverride ?? PROFILES[opts.profile];
  const profile = product ? researchProfileWithProduct(baseProfile, product) : baseProfile;
  return buildComparativeCampaignManifest({
    campaignId: opts.campaignId,
    profile,
    targets: opts.targets,
    ...(opts.repetitions !== undefined ? {repetitions: opts.repetitions} : {}),
  });
}

async function runLiveCampaignForTarget({opts, manifest, dataHostCount}) {
  if (opts.executionTarget === TARGET.LAB) return runLabCampaign({opts, manifest, dataHostCount});
  if (hasLagrangeTarget(manifest.targets)) {
    opts.lagrangeImage = resolveLagrangeContainerImage(opts);
  }
  const {gitCommit} = await harnessIdentity(manifest);
  enforceRunnerGcpSpendAdmission({opts, manifest, gitCommit, deploymentFailure});
  return runCampaign({
    opts, manifest, hosts: gcpHosts(opts, dataHostCount), physicalExtras: {},
  });
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2), process.env);
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  // The declared product commit is read from the repository before any host is touched.
  const product = opts.productCommit ?
    productCommitProvenance(REPO_ROOT, opts.productCommit) : null;
  const manifest = buildMainManifest(opts, product);
  // The store refusal of a research campaign is met before any host is touched.
  createCampaignRecordWriter({rootDir: REPO_ROOT, file: opts.rawObservationsPath,
    profileClass: manifest.plan.profileClass});
  Object.assign(opts, await resolveCheckoutLagrangeProvenance(REPO_ROOT, opts, manifest, product));
  const dataHostCount = dataHostCountOf(manifest.targets);
  if (opts.dryRun) {
    const plan = await dryRunPlan({opts, manifest, dataHostCount});
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    return;
  }
  if (opts.provision) {
    const placed = await provisionGcpHosts({opts, manifest, dataHostCount});
    process.stdout.write(`${JSON.stringify({provisioned: placed}, null, 2)}\n`);
    return;
  }
  const summary = await runLiveCampaignForTarget({opts, manifest, dataHostCount});
  const output = path.resolve(REPO_ROOT, opts.outputPath);
  fs.mkdirSync(path.dirname(output), {recursive: true});
  fs.writeFileSync(output, `${JSON.stringify({schema: SUMMARY_SCHEMA,
    executionTarget: opts.executionTarget, rawObservationsPath: opts.rawObservationsPath,
    ...summary}, null, 2)}\n`);
  if (shouldRegenerateCanonicalBenchmarkArtifacts(REPO_ROOT, opts, summary)) {
    await regenerateAllBenchmarkArtifactsFromAdmitted(REPO_ROOT);
    process.stdout.write('[bench] regenerated comparative benchmark artifacts in ' +
      'data/tidb-comparison and docs/benchmarks\n');
  }
  if (summary.substrate) {
    process.stdout.write(`[bench] ${summary.substrate.kind} (host identities ` +
      `${summary.substrate.declaredHostIdentity}): ${summary.substrate.note}\n`);
  }
  const notExec = summary.attempted.filter((e) => e.state === RUN_STATE.NOT_EXECUTED).length;
  const runText = notExec > 0 ? `${summary.attempted.length - notExec} runs executed, ` +
    `${notExec} not-executed` : `${summary.attempted.length} runs attempted`;
  process.stdout.write(`[bench] campaign ${summary.campaignId}: ${runText}, ` +
    `summary ${opts.outputPath}\n`);
  process.exitCode = summary.exitCode;
}

main().catch((error) => {
  const codeLabel = isDeploymentFailure(error) || isStrategyFailure(error) ? error.code : 'error';
  process.stderr.write(`${error instanceof UsageError ? '' : `${codeLabel}: `}` +
    `${error.message}\n`);
  if (error.loadGeneratorWorktree) {
    process.stderr.write('load generator worktree closure: ' +
      `${JSON.stringify(error.loadGeneratorWorktree)}\n`);
  }
  if (error instanceof UsageError) process.stderr.write(USAGE);
  // A typed failure's diagnostic (which hosts were excluded, each target's
  // failure) is the operator's only evidence of a campaign that wrote nothing.
  if (error?.diagnostic != null) {
    process.stderr.write(`diagnostic: ${JSON.stringify(error.diagnostic)}\n`);
  }
  process.exitCode = isDeploymentFailure(error) && error.code.startsWith('refused_') ?
    EXIT_CODES.REFUSED : EXIT_CODES.FAILURE;
});
