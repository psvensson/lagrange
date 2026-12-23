// Single controller-owned admission path for actual fleet publication and `--rehearse`.
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {ACTION, authorizeAction, isAuthorized} from '../action-authority.js';
import {ACCEPTANCE_PROOF} from '../checks/acceptance-proof-manifest-constants.js';
import {PROOF_SCOPE_PATH, WORKSPACE_INJECTION_ENV} from '../checks/change-selection-constants.js';
import {spawnGit} from '../checks/git-invocation.js';
import {gitProcessEnvironment} from '../checks/git-process-environment.js';
import {prepareProofCheckout} from '../checks/proof-checkout-preparation.js';
import {
  COMPOSITE_SUBTASKS, STATIC_AUDIT_SCRIPTS, auditIsOwed,
  loadProofObligationsRegistry, skippingIsAdmissible,
} from '../checks/run-static-audits.js';
import {METRIC_REPORTS} from '../metric-report-constants.js';
import {
  EXECUTION_REPORT_PATH, RETRY_POLICY, executionReportProblems, readExecutionReport,
} from '../test-execution-report.js';
import {invalidateRetainedUnits, validateRerunRequest} from '../test-execution-retention.js';
import {
  CONTROLLER_RESERVATION_KIND, CONTROLLER_RESERVATION_OUTCOME,
  CONTROLLER_RESERVATION_REFUSAL_EXIT, acquireExclusiveControllerLease, formatReservationOutcome,
} from './controller-reservation.js';
import {
  FLEET_ACCOUNTING_ENV, FLEET_ATTEMPT_ENV, FLEET_EXPECTATIONS_ENV, FLEET_PLAN_DIGEST_ENV,
  createFleetAccountingLedger, formatAccountingSummary, verifyFleetAccounting,
} from './fleet-accounting.js';
import {
  persistRetainedFleetAccounting, validateFleetPublicationPlanForDispatch,
} from './fleet-busy-reroute.js';
import {
  EXCLUDED_FLEET_HOSTS, FLEET_REFUSAL_CODE, FLEET_SESSION_CACHE_ENV, FleetOnlyRefusalError,
  GATE_RED_MAIN_CHECKED_ENV, PLACEMENT_ENV, PLACEMENT_MODE, PUSH_ON_RED_ENV,
  findForbiddenFleetAmbientEnvs,
} from './fleet-policy.js';
import {OBSERVE_SCOPE, callHarnessdNative, observeNativeFleet} from './harnessd.js';
import {loadState} from './state.js';
const CANONICAL_PREPUSH_STAGES = Object.freeze([
  'unused-files', 'lint', 'corpus-ratchets', 'circular-dependencies', 'unused-exports',
]);
const FLEET_PREPUSH_RESULT_DIR_ENV = 'LAGRANGE_FLEET_PREPUSH_RESULT_DIR';
const GATE_WORKSPACE_DIRECTORIES = Object.freeze(['node_modules', 'data']);
const EXTRA_FORBIDDEN_ENVS = Object.freeze([FLEET_PREPUSH_RESULT_DIR_ENV, FLEET_SESSION_CACHE_ENV]);
const ENV_KEY = Object.freeze({
  NO_SHARED_CACHE: 'LAGRANGE_METRIC_NO_SHARED_CACHE', NO_REUSE: 'LAGRANGE_METRIC_NO_REUSE',
  ALREADY_PROVED: 'LAGRANGE_GATE_ALREADY_PROVED_SHA',
});
const SCHEMA = Object.freeze({
  EXPECTATIONS: 'lagrange-fleet-attempt-expectations/v1', REHEARSAL: 'lagrange-fleet-rehearsal/v2',
});
const CFG = Object.freeze({
  REHEARSE: 'rehearse', PUBLISH: 'publish', DIR_MODE: 0o700, FILE_MODE: 0o600,
  CLK_TCK: 100, MS_PER_S: 1000, PROC_STAT: '/proc/self/stat', CLOSE_PAREN: ')',
  CPU_UNAVAIL: 'unavailable', LIST_SEP: ', ', STATIC_POSTPUSH: 'static-analysis-postpush',
  HEAD: 'HEAD', COMMIT_SFX: '^{commit}', TREE_SFX: '^{tree}', ERR_LBL: 'error',
  UTF8: 'utf8', NL: '\n', EMPTY: '', ON: '1', COMMA: ',', SPACE: ' ', ORIGIN: 'origin',
  MAIN: 'main', MAIN_REF: 'refs/heads/main', GITHUB: 'github', HOOK: '.githooks/pre-push',
  BASH: 'bash', PLAN_SCRIPT: 'scripts/checks/push-gate-change-proof.js', PLAN_JSON: '--plan-json',
  HEAD_FLAG: '--head', BASE_FLAG: '--base', COMMITTED_FLAG: '--committed', READY: 'READY',
  FREE: 'FREE', COOLING: 'COOLING', QUARANTINED: 'QUARANTINED', UNSUPPORTED: 'UNSUPPORTED',
  SENSOR_REQ: 'sensor-required', DIR_LINK: 'dir', FILE_LINK: 'file',
  LINK_ERR: 'publish: pre-push gate mutated the temporary dependency link',
  DIAG_DIR: path.join('test-output', 'push-gate'), DIAG_KEEP: 5,
  DIAG_REPLACED: ' (replacing an earlier failed run of this sha)',
  ACC_DIR: path.join('test-output', 'acceptance'), REPORT_SFX: '.report.json',
  WT_PREFIX: 'head-', ATTEMPT_PREFIX: 'lagrange-fleet-attempt-', PREPUSH_DIR: 'prepush-results',
  CACHE_FILE: 'session-cache.json', EXP_FILE: 'expectations.json', LEDGER_FILE: 'ledger.ndjson',
  SUMMARY_FILE: 'summary.json', PREPUSH_GROUP: 'prepush-static',
  PROOF_PREP_INV: 'proof-checkout:import-graph', RES_MINUTES: 15, SHORT_SHA: 9,
  MAX_BUF: 64 * 1024 * 1024, NPM_RUN: 'npm run ', CORPUS_STAGE: 'corpus-ratchets',
  PFX_MANIFEST: 'manifest:', PFX_CHANGE: 'change-proof:', INV_DUP: 'change-proof:duplication',
  LOCALE: 'C.UTF-8', TZ_UTC: 'UTC',
});
const HOOK_STDIO = Object.freeze(['pipe', 'inherit', 'inherit']);
const MSG = Object.freeze({
  GH_RUNNER_REQ: 'publish: integration CI requires a GitHub-hosted runner',
  NOT_FF: 'publish: HEAD is not a fast-forward of origin/main',
  NO_WORKER: 'no eligible observed fleet worker', PREPUSH_NOT_OK: 'pre-push summary ok is not true',
  PREPUSH_BASE_MISMATCH: 'pre-push summary base mismatch',
  PREPUSH_ATTEMPT_MISMATCH: 'pre-push summary attemptId mismatch',
  PREPUSH_FS_UNVERIFIED: 'pre-push fileSizeReportVerified not true',
  PREPUSH_OUTSTANDING: 'pre-push has outstanding items',
  ACC_MISSING: 'missing acceptance manifest report under test-output/acceptance',
  ACC_NOT_PASSED: 'acceptance manifest report is not cleanly passed',
  PLAN_DIRTY: 'official plan reports dirty worktree', PLAN_MISMATCH: 'official plan head/tree mismatch',
});
const STAT_IDX = Object.freeze({UTIME: 11, STIME: 12, CUTIME: 13, CSTIME: 14});
const WT_PARENT = Object.freeze(['test-output', 'publish-worktrees']);
const COMPOSITE_IDS = Object.freeze(new Set(['static-analysis-postpush', 'change-proof']));
const EXCLUDED_HOSTS = Object.freeze(new Set(EXCLUDED_FLEET_HOSTS));
const DISALLOWED_SCOPES = Object.freeze(new Set([
  OBSERVE_SCOPE.EXCLUDED_CONTROLLER, OBSERVE_SCOPE.EXCLUDED_UNMEASURABLE,
  OBSERVE_SCOPE.EXCLUDED_UNSUPPORTED,
]));
const FILE_SIZE_REL = METRIC_REPORTS.fileSize.reportPath;
const ZERO_SHA = '0'.repeat(40);
const RE = Object.freeze({
  SHA40: /^[0-9a-f]{40}$/u, SHA256: /^[0-9a-f]{64}$/u,
  UUID: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u,
});
const GIT = Object.freeze({
  LS_MAIN: Object.freeze(['ls-remote', CFG.ORIGIN, CFG.MAIN_REF]),
  FETCH: Object.freeze(['fetch', '--quiet', CFG.ORIGIN, CFG.MAIN]),
  ANCESTOR: Object.freeze(['merge-base', '--is-ancestor']),
  WT_ADD: Object.freeze(['worktree', 'add', '--quiet', '--detach']),
  WT_REMOVE: Object.freeze(['worktree', 'remove', '--force']),
  STATUS: Object.freeze(['status', '--porcelain', '--untracked-files=normal']),
  REV_PARSE: Object.freeze(['rev-parse', '--verify', '--quiet']), PUSH: 'push',
});
const DEFAULT_OPTS = Object.freeze({
  throwOnFailure: true, run: spawnSync, call: callHarnessdNative, state: null, observeFleet: null,
  computeEffectivePlan: null, checkStatus: null, removeWorktreeFn: null,
  skipProofCheckoutPrep: false, nativeStateDir: null, reservationDir: undefined,
  reservationOptions: Object.freeze({}), worktreeParent: null, keepAttemptDir: false,
});

const isText = (v) => typeof v === 'string' && v.trim().length > 0;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const refusal = (c, m, d = null) => new FleetOnlyRefusalError(c, m, d ? {details: d} : {});
const gitSync = (cwd, args, env = gitProcessEnvironment()) =>
  spawnGit(args, {cwd, env, encoding: CFG.UTF8});
const writePrivateJson = (filePath, value) => {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}${CFG.NL}`,
    {encoding: CFG.UTF8, mode: CFG.FILE_MODE});
  fs.chmodSync(filePath, CFG.FILE_MODE);
};
function linkWorkspaceDependencies(root, worktree) {
  const links = [];
  for (const directory of GATE_WORKSPACE_DIRECTORIES) {
    const source = path.join(root, directory);
    if (!fs.existsSync(source)) continue;
    const link = path.join(worktree, directory);
    if (!fs.existsSync(link)) {
      fs.symlinkSync(source, link, CFG.DIR_LINK);
      links.push({link, source: fs.realpathSync(source)});
      continue;
    }
    for (const entry of fs.readdirSync(source)) {
      const src = path.join(source, entry);
      const dst = path.join(link, entry);
      if (fs.existsSync(dst)) continue;
      fs.symlinkSync(src, dst, fs.statSync(src).isDirectory() ? CFG.DIR_LINK : CFG.FILE_LINK);
      links.push({link: dst, source: fs.realpathSync(src)});
    }
  }
  return links;
}
function assertWorkspaceDependencyLinks(dependencyLinks) {
  for (const dep of dependencyLinks) {
    let valid = false;
    try {
      valid = fs.lstatSync(dep.link).isSymbolicLink() && fs.realpathSync(dep.link) === dep.source;
    } catch {
      valid = false;
    }
    if (!valid) throw new Error(CFG.LINK_ERR);
  }
}
function retainGateDiagnostics(root, worktree, head) {
  let kept = null;
  try {
    const source = path.join(worktree, CFG.ACC_DIR);
    const newest = fs.readdirSync(source).filter((n) => n.endsWith(CFG.REPORT_SFX)).sort().at(-1);
    if (!newest) return null;
    const [parent, dest] = [path.join(root, CFG.DIAG_DIR), path.join(root, CFG.DIAG_DIR, head)];
    const replaced = fs.existsSync(dest);
    fs.rmSync(dest, {recursive: true, force: true});
    fs.mkdirSync(dest, {recursive: true});
    fs.copyFileSync(path.join(source, newest), path.join(dest, newest));
    kept = replaced ? `${dest}${CFG.DIAG_REPLACED}` : dest;
    const age = (n) => -fs.statSync(path.join(parent, n)).mtimeMs;
    for (const n of fs.readdirSync(parent).sort((l, r) => age(l) - age(r)).slice(CFG.DIAG_KEEP)) {
      fs.rmSync(path.join(parent, n), {recursive: true, force: true});
    }
    const rep = JSON.parse(fs.readFileSync(path.join(source, newest), CFG.UTF8));
    const fail = (rep.commands || []).find((c) => c.status === ACCEPTANCE_PROOF.STATUS_FAIL);
    const art = fail && (fail.artifactIdentity || fail.requiredArtifact || {}).path;
    for (const f of art ? [art, `${art}${ACCEPTANCE_PROOF.CAPTURED_STDOUT_SUFFIX}`] : []) {
      fs.copyFileSync(path.join(worktree, f), path.join(dest, path.basename(f)));
    }
  } catch {
    if (!kept) kept = null;
  }
  return kept;
}
function sampleControllerCpuMs() {
  try {
    const raw = fs.readFileSync(CFG.PROC_STAT, CFG.UTF8);
    const closeParen = raw.lastIndexOf(CFG.CLOSE_PAREN);
    if (closeParen < 0) return null;
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/u);
    const ms = (idx) => Math.round((Number(fields[idx] || 0) * CFG.MS_PER_S) / CFG.CLK_TCK);
    return {
      selfUserMs: ms(STAT_IDX.UTIME), selfSysMs: ms(STAT_IDX.STIME),
      childrenUserMs: ms(STAT_IDX.CUTIME), childrenSysMs: ms(STAT_IDX.CSTIME),
    };
  } catch {
    return null;
  }
}
function diffControllerCpuMs(before, after) {
  if (!before || !after) {
    return {
      selfUserMs: 0, selfSysMs: 0, childrenUserMs: 0, childrenSysMs: 0,
      totalUserMs: 0, totalSysMs: 0, totalMs: 0, source: CFG.CPU_UNAVAIL,
    };
  }
  const d = (a, b) => Math.max(0, a - b);
  const [selfUserMs, selfSysMs, childrenUserMs, childrenSysMs] = [
    d(after.selfUserMs, before.selfUserMs), d(after.selfSysMs, before.selfSysMs),
    d(after.childrenUserMs, before.childrenUserMs), d(after.childrenSysMs, before.childrenSysMs),
  ];
  const [totalUserMs, totalSysMs] = [selfUserMs + childrenUserMs, selfSysMs + childrenSysMs];
  return {
    selfUserMs, selfSysMs, childrenUserMs, childrenSysMs,
    totalUserMs, totalSysMs, totalMs: totalUserMs + totalSysMs, source: CFG.PROC_STAT,
  };
}
function rejectForbiddenFleetAmbientEnvs(env = process.env) {
  const present = [
    ...findForbiddenFleetAmbientEnvs(env),
    ...EXTRA_FORBIDDEN_ENVS.filter((name) => isText(env?.[name])),
  ];
  if (present.length > 0) {
    throw refusal(
      FLEET_REFUSAL_CODE.ACCOUNTING_INVALID,
      `refusing untrusted ambient fleet environment variable(s): ${present.join(CFG.LIST_SEP)}`,
      {forbiddenEnvs: present},
    );
  }
}
function createDefaultGitTransport() {
  const runGit = (cwd, args, env = gitProcessEnvironment()) => {
    const res = gitSync(cwd, args, env);
    if (res.error) throw res.error;
    if (res.status !== 0) {
      const detail = String(res.stderr || res.stdout || CFG.EMPTY).trim();
      throw new Error(`git ${args.join(CFG.SPACE)} failed${detail ? `: ${detail}` : CFG.EMPTY}`);
    }
    return String(res.stdout || CFG.EMPTY).trim();
  };
  return {
    remoteMainSha: (root) => runGit(root, [...GIT.LS_MAIN]).split(/\s+/u)[0] || ZERO_SHA,
    fetchMain: (root) => runGit(root, [...GIT.FETCH]),
    push: ({root, refspec, env}) => runGit(root, [GIT.PUSH, CFG.ORIGIN, refspec], env),
  };
}
function resolveGitSha(root, rev, suffix) {
  const res = gitSync(root, [...GIT.REV_PARSE, `${rev}${suffix}`]);
  const sha = !res.error && res.status === 0 ? String(res.stdout || CFG.EMPTY).trim() : CFG.EMPTY;
  return RE.SHA40.test(sha) ? sha : null;
}
function validatePublishAuthorization({runner, fixesRed, reason, remoteSha, rehearse}) {
  if (runner && runner !== CFG.GITHUB) throw new Error(MSG.GH_RUNNER_REQ);
  let redRepairAuthorized = false;
  if (fixesRed) {
    const d = authorizeAction({
      action: ACTION.PUBLISH_HEAD_ON_RED,
      signal: {action: ACTION.PUBLISH_HEAD_ON_RED, head: fixesRed, reason},
      context: {redHead: remoteSha},
    });
    if (!isAuthorized(d)) {
      throw new Error(
        `publish: repairing red branch is ${d.outcome}: ${d.because}. It requires ${d.requires}`,
      );
    }
    redRepairAuthorized = true;
  }
  if (!rehearse) {
    const pushAuth = authorizeAction({action: ACTION.PUBLISH_HEAD});
    if (!isAuthorized(pushAuth)) {
      throw new Error(`publish: pushing the gated head is ${pushAuth.outcome}: ${pushAuth.because}`);
    }
  }
  return {redRepairAuthorized};
}
function assertFastForwardCommit(root, base, head, gitTransport) {
  if (!base || base === ZERO_SHA) return;
  gitTransport.fetchMain(root);
  const res = gitSync(root, [...GIT.ANCESTOR, base, head]);
  if (res.error || res.status !== 0) throw new Error(MSG.NOT_FF);
}
function isDirectObservedWorkerReady(entry) {
  const hasIds = RE.UUID.test(String(entry.worker || CFG.EMPTY)) &&
    RE.UUID.test(String(entry.generation || CFG.EMPTY));
  if (!hasIds || entry.generationMatch === false || entry.eligible === false) return false;
  if (entry.workerState && entry.workerState !== CFG.READY) return false;
  return entry.thermal?.outcome === CFG.READY;
}
function isAllowedMeasuredPeer(entry, peers) {
  const host = entry?.host;
  if (!isText(host) || EXCLUDED_HOSTS.has(host)) return false;
  if (peers && (!peers.has(host) || peers.get(host).ssh !== entry.endpoint)) return false;
  if (entry.executionPolicy?.mode !== CFG.SENSOR_REQ || entry.target != null) return false;
  if (DISALLOWED_SCOPES.has(entry.scope) || entry.workerState === CFG.UNSUPPORTED ||
      entry.workerState === CFG.QUARANTINED) return false;
  return entry.state == null || entry.state === CFG.READY || entry.state === CFG.COOLING;
}
function isObservedWorkerReady(entry, peers) {
  if (!isAllowedMeasuredPeer(entry, peers)) return false;
  if (entry.state != null && entry.state !== CFG.READY) return false;
  if (entry.occupancy?.state != null && entry.occupancy.state !== CFG.FREE) return false;
  if (entry.scope !== undefined) {
    return entry.scope === OBSERVE_SCOPE.MEASURED && entry.eligible === true;
  }
  return isDirectObservedWorkerReady(entry);
}
async function discoverEligibleFleetWorkers({
  call = callHarnessdNative, state = null, observeFleet = null, env = process.env,
} = {}) {
  const raw = typeof observeFleet === 'function' ?
    await observeFleet() : await observeNativeFleet({call, env});
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.hosts) ? raw.hosts : []);
  const loadedState = state || (typeof observeFleet === 'function' ? null : await loadState());
  const peers = loadedState ? new Map(Object.entries(loadedState.nodes || {})
    .filter(([name, node]) => !EXCLUDED_HOSTS.has(name) && isText(node?.ssh))) : null;
  const readyWorkers = list.filter((e) => isObservedWorkerReady(e, peers))
    .sort((l, r) => l.host.localeCompare(r.host));
  const allowedHosts = [...new Set(
    list.filter((e) => isAllowedMeasuredPeer(e, peers)).map((e) => e.host),
  )].sort();
  if (readyWorkers.length === 0 || allowedHosts.length === 0) {
    throw refusal(FLEET_REFUSAL_CODE.NO_ELIGIBLE_HOST, MSG.NO_WORKER);
  }
  return {workers: readyWorkers, readyWorkers, allowedHosts};
}
function resolveOwedStaticLeaves(worktree, changedPaths) {
  let cfg;
  try {
    cfg = loadProofObligationsRegistry(worktree);
  } catch (error) {
    throw refusal(
      FLEET_REFUSAL_CODE.ACCOUNTING_INVALID,
      `failed to load proof-obligations.json: ${error?.message || String(error)}`,
    );
  }
  const [byCmd, paths] = [
    new Map((cfg.registry.obligations || [])
      .filter((o) => isText(o.command) && Array.isArray(o.inputs))
      .map((o) => [o.command, {inputs: o.inputs, wholeTree: o.wholeTree === true}])),
    Array.isArray(changedPaths) ? changedPaths : null,
  ];
  const [maySkip, leaves] = [skippingIsAdmissible(paths, byCmd), []];
  for (const name of cfg.staticAuditScripts || STATIC_AUDIT_SCRIPTS) {
    if (maySkip && !auditIsOwed(byCmd.get(`${CFG.NPM_RUN}${name}`), paths)) continue;
    const subs = cfg.compositeSubtasks?.[name] || COMPOSITE_SUBTASKS[name];
    if (Array.isArray(subs) && subs.length > 0) leaves.push(...subs.map((s) => s.scriptName));
    else leaves.push(name);
  }
  return leaves;
}
function buildAttemptExpectationManifest({
  attemptId, head, tree, base, baseTree, plan, allowedHosts, worktree,
}) {
  const manifestCommands = Array.isArray(plan.staticObligations?.manifestCommandIds) ?
    [...plan.staticObligations.manifestCommandIds] : [];
  const expectedTests = Array.isArray(plan.tests?.effective) ?
    [...new Set(plan.tests.effective)].sort() : [];
  const liveChecks = Array.isArray(plan.liveChecks) ? [...plan.liveChecks] : [];
  const duplicationRequired = plan.staticObligations?.duplicationRequired === true;
  const owedStaticLeaves = manifestCommands.includes(CFG.STATIC_POSTPUSH) ?
    resolveOwedStaticLeaves(worktree, plan.changedPaths) : [];
  const invocations = [
    ...CANONICAL_PREPUSH_STAGES.map((stageId) => ({
      stage: CFG.PREPUSH_GROUP, invocationId: stageId, commands: [stageId],
      requiredArtifacts: stageId === CFG.CORPUS_STAGE ? [FILE_SIZE_REL] : [],
    })),
    ...manifestCommands.filter((id) => !COMPOSITE_IDS.has(id))
      .map((id) => ({invocationId: `${CFG.PFX_MANIFEST}${id}`, commands: [id]})),
    ...(duplicationRequired ? [{invocationId: CFG.INV_DUP, commands: [CFG.INV_DUP]}] : []),
    ...liveChecks.map((c) => ({
      invocationId: `${CFG.PFX_CHANGE}${c}`, commands: [`${CFG.PFX_CHANGE}${c}`],
    })),
  ];
  return {
    schema: SCHEMA.EXPECTATIONS, attemptId, head, tree, base, baseTree, planDigest: plan.planDigest,
    allowedHosts: [...allowedHosts], prepushStages: [...CANONICAL_PREPUSH_STAGES], manifestCommands,
    owedStaticLeaves, invocations, optionalInvocations: [CFG.PROOF_PREP_INV], expectedTests,
    duplicationRequired, liveChecks, inert: plan.inert === true,
    requiredArtifacts: {[CFG.CORPUS_STAGE]: [FILE_SIZE_REL]},
  };
}
function readRegularJsonStrict(filePath) {
  const base = path.basename(filePath);
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return {ok: false, error: `missing file ${base}`, data: null};
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return {ok: false, error: `file must not be symlink: ${base}`, data: null};
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, CFG.UTF8));
    return isObj(parsed) ? {ok: true, error: null, data: parsed} :
      {ok: false, error: `invalid JSON object in ${base}`, data: null};
  } catch (error) {
    return {ok: false, error: `unreadable JSON ${base}: ${error.message}`, data: null};
  }
}
function validatePrepushSummaryDir(prepushResultDir, {head, base, attemptId}) {
  const summaryRes = readRegularJsonStrict(path.join(prepushResultDir, CFG.SUMMARY_FILE));
  if (!summaryRes.ok) return {ok: false, problems: [summaryRes.error], summary: null};
  const s = summaryRes.data;
  const problems = [
    [s.ok !== true, MSG.PREPUSH_NOT_OK],
    [s.firstFailedStage !== null, `pre-push failed stage: ${s.firstFailedStage}`],
    [s.head !== head, `pre-push summary head mismatch (${s.head})`],
    [Boolean(base) && s.base !== base, MSG.PREPUSH_BASE_MISMATCH],
    [s.attemptId !== attemptId, MSG.PREPUSH_ATTEMPT_MISMATCH],
    [s.fileSizeReportVerified !== true, MSG.PREPUSH_FS_UNVERIFIED],
    [!Array.isArray(s.outstanding) || s.outstanding.length > 0, MSG.PREPUSH_OUTSTANDING],
  ].filter(([bad]) => bad).map(([, msg]) => msg);
  for (const stageId of CANONICAL_PREPUSH_STAGES) {
    const res = readRegularJsonStrict(path.join(prepushResultDir, `${stageId}.json`));
    if (!res.ok) {
      problems.push(`pre-push stage ${stageId}: ${res.error}`);
      continue;
    }
    const st = res.data;
    if (st.stage !== stageId || st.exitCode !== 0 || st.head !== head ||
        (base && st.base !== base) || st.attemptId !== attemptId) {
      problems.push(`pre-push stage ${stageId}: invalid or failing stage record`);
    }
  }
  return {ok: problems.length === 0, problems, summary: s};
}
function validateAcceptanceManifestReport(worktree, expectations, problems) {
  const accDir = path.join(worktree, CFG.ACC_DIR);
  const reports = fs.existsSync(accDir) ?
    fs.readdirSync(accDir).filter((n) => n.endsWith(CFG.REPORT_SFX)).sort() : [];
  if (reports.length === 0) {
    problems.push(MSG.ACC_MISSING);
    return null;
  }
  const newest = readRegularJsonStrict(path.join(accDir, reports.at(-1)));
  if (!newest.ok) {
    problems.push(`acceptance manifest report invalid: ${newest.error}`);
    return null;
  }
  const rep = newest.data;
  if (rep.passed !== true || rep.incomplete === true || (rep.validationProblems || []).length > 0) {
    problems.push(MSG.ACC_NOT_PASSED);
  }
  const passed = new Set(
    (rep.commands || []).filter((c) => c.status === ACCEPTANCE_PROOF.STATUS_PASS).map((c) => c.id),
  );
  for (const cmdId of expectations.manifestCommands) {
    if (!passed.has(cmdId)) problems.push(`acceptance manifest missing passing cmd: ${cmdId}`);
  }
  return {passed: rep.passed, summary: rep.summary, incomplete: rep.incomplete};
}
function validateAcceptanceAndExecutionReports(worktree, {head, tree, plan, expectations}) {
  const problems = [];
  const acceptanceSummary = validateAcceptanceManifestReport(worktree, expectations, problems);
  let executionSummary = null;
  if (expectations.expectedTests.length > 0 || plan.inert !== true) {
    const checked = executionReportProblems(
      readExecutionReport(path.join(worktree, EXECUTION_REPORT_PATH)), {
        sha: head, tree, requiredFiles: expectations.expectedTests, allowPlacement: true,
        retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, requireClean: true, root: worktree,
      },
    );
    executionSummary = checked.summary;
    for (const p of checked.problems) problems.push(`execution-report ${p.code}: ${p.detail}`);
  }
  return {ok: problems.length === 0, problems, acceptanceSummary, executionSummary};
}
function parseOfficialPlanSubprocess(worktree, head, base, env) {
  const args = [CFG.PLAN_SCRIPT, CFG.PLAN_JSON, CFG.HEAD_FLAG, head, CFG.COMMITTED_FLAG];
  if (base && base !== ZERO_SHA) args.push(CFG.BASE_FLAG, base);
  const res = spawnSync(process.execPath, args, {
    cwd: worktree, env, encoding: CFG.UTF8, maxBuffer: CFG.MAX_BUF,
  });
  if (res.error) throw res.error;
  try {
    return JSON.parse(String(res.stdout || CFG.EMPTY));
  } catch (error) {
    throw new Error(`failed to parse plan JSON (exit ${res.status}): ${res.stderr || error.message}`);
  }
}
function computeOfficialPlanInWorktree(worktree, {head, tree, base, env, computeEffectivePlan}) {
  const plan = typeof computeEffectivePlan === 'function' ?
    computeEffectivePlan({worktree, head, tree, base, env}) :
    parseOfficialPlanSubprocess(worktree, head, base, env);
  validateFleetPublicationPlanForDispatch(plan);
  if (plan.range?.clean !== true) throw refusal(FLEET_REFUSAL_CODE.DIRTY_CHECKOUT, MSG.PLAN_DIRTY);
  if (plan.range?.head !== head || plan.range?.headTree !== tree) {
    throw refusal(FLEET_REFUSAL_CODE.ACCOUNTING_INVALID, MSG.PLAN_MISMATCH);
  }
  if (!RE.SHA256.test(String(plan.planDigest || CFG.EMPTY))) {
    throw refusal(FLEET_REFUSAL_CODE.ACCOUNTING_INVALID, `invalid planDigest (${plan.planDigest})`);
  }
  return plan;
}
function verifyWorktreeStatusClean(worktree, checkStatus) {
  const res = typeof checkStatus === 'function' ?
    checkStatus(worktree) : gitSync(worktree, [...GIT.STATUS]);
  if (res.error || res.status !== 0) {
    return {clean: false, problem: `git status failed (${res.status ?? CFG.ERR_LBL})`};
  }
  const output = String(res.stdout || CFG.EMPTY).trim();
  return output.length > 0 ?
    {clean: false, problem: `pre-push gate mutated exact-HEAD worktree:\n${output}`} :
    {clean: true, problem: null};
}
function removeAndVerifyWorktree(root, worktree, removeWorktreeFn) {
  const res = typeof removeWorktreeFn === 'function' ?
    removeWorktreeFn(root, worktree) : gitSync(root, [...GIT.WT_REMOVE, worktree]);
  if (res.error || res.status !== 0) {
    return {ok: false, problem: `git worktree remove --force failed (${res.status ?? CFG.ERR_LBL})`};
  }
  return fs.existsSync(worktree) ?
    {ok: false, problem: `worktree directory still exists after removal: ${worktree}`} :
    {ok: true, problem: null};
}
function preparePrivateAttempt() {
  const attemptDir = fs.mkdtempSync(path.join(os.tmpdir(), CFG.ATTEMPT_PREFIX));
  fs.chmodSync(attemptDir, CFG.DIR_MODE);
  const prepushResultDir = path.join(attemptDir, CFG.PREPUSH_DIR);
  fs.mkdirSync(prepushResultDir, {mode: CFG.DIR_MODE});
  return {
    attemptDir, prepushResultDir, sessionCachePath: path.join(attemptDir, CFG.CACHE_FILE),
    expectationsPath: path.join(attemptDir, CFG.EXP_FILE),
    ledgerPath: path.join(attemptDir, CFG.LEDGER_FILE),
  };
}
function checkHookAndLinks(root, worktree, head, dependencyLinks, hookResult, checkStatus) {
  const problems = [];
  if (hookResult.error) problems.push(`pre-push hook error: ${hookResult.error.message}`);
  else if (hookResult.signal) problems.push(`pre-push hook killed by ${hookResult.signal}`);
  else if (hookResult.status !== 0) problems.push(`pre-push hook exited ${hookResult.status}`);
  try {
    assertWorkspaceDependencyLinks(dependencyLinks);
  } catch (error) {
    invalidateRetainedUnits(root, head);
    problems.push(error.message);
  }
  for (const l of dependencyLinks) if (fs.existsSync(l.link)) fs.unlinkSync(l.link);
  const statusCheck = verifyWorktreeStatusClean(worktree, checkStatus);
  if (!statusCheck.clean) {
    invalidateRetainedUnits(root, head);
    problems.push(statusCheck.problem);
  }
  return {problems, trackedClean: statusCheck.clean};
}
function evaluatePostHookEvidence(ctx) {
  const baseCheck = checkHookAndLinks(
    ctx.root, ctx.worktree, ctx.head, ctx.dependencyLinks, ctx.hookResult, ctx.checkStatus,
  );
  const prepushCheck = validatePrepushSummaryDir(
    ctx.attempt.prepushResultDir, {head: ctx.head, base: ctx.base, attemptId: ctx.attemptId},
  );
  const reportsCheck = validateAcceptanceAndExecutionReports(ctx.worktree, ctx);
  const accountingCheck = verifyFleetAccounting({
    ledgerPath: ctx.attempt.ledgerPath, expectedHead: ctx.head, expectedTree: ctx.tree,
    expectedBase: ctx.base, expectedAttemptId: ctx.attemptId,
    expectedPlanDigest: ctx.plan.planDigest, allowedHosts: ctx.discovery.allowedHosts,
    expectations: ctx.expectations, nativeStateDir: ctx.nativeStateDir,
    verifyNativeBindings: ctx.verifyNativeBindings,
  });
  const problems = [
    ...baseCheck.problems, ...prepushCheck.problems,
    ...reportsCheck.problems, ...accountingCheck.problems,
  ];
  if (problems.length > 0) retainGateDiagnostics(ctx.root, ctx.worktree, ctx.head);
  return {
    problems, trackedClean: baseCheck.trackedClean, prepushSummary: prepushCheck.summary,
    acceptanceSummary: reportsCheck.acceptanceSummary,
    executionSummary: reportsCheck.executionSummary, accountingCheck,
  };
}
function pushVerifiedHead({root, head, base, gateEnv, gitTransport}) {
  const remoteNow = gitTransport.remoteMainSha(root);
  if (remoteNow !== base) throw new Error(`publish: remote main drifted (${base} -> ${remoteNow})`);
  const pushAuth = authorizeAction({action: ACTION.PUBLISH_HEAD});
  if (!isAuthorized(pushAuth)) {
    throw new Error(`publish: pushing the gated head is ${pushAuth.outcome}: ${pushAuth.because}`);
  }
  gitTransport.push({
    root, head, base, refspec: `${head}:${CFG.MAIN_REF}`,
    env: {...gateEnv, LAGRANGE_PUSH_SKIP_TESTS: CFG.ON, [ENV_KEY.ALREADY_PROVED]: head},
  });
  const remoteAfter = gitTransport.remoteMainSha(root);
  if (remoteAfter !== head) throw new Error(`publish: remote mismatch (${head} !== ${remoteAfter})`);
  return remoteAfter;
}
function finalizeAdmissionOutcome({
  rehearse, throwOnFailure, reportPath, report, problems, root, head, base, gateEnv, gitTransport,
  attempt,
}) {
  const retain = () => persistRetainedFleetAccounting({
    root, head, base, attemptId: report.attemptId, planDigest: report.planDigest,
    ledgerPath: attempt.ledgerPath, expectationsPath: attempt.expectationsPath, report,
  });
  const writeRep = (payload) => {
    if (!isText(reportPath)) return;
    fs.mkdirSync(path.dirname(reportPath), {recursive: true});
    fs.writeFileSync(reportPath, `${JSON.stringify(payload, null, 2)}${CFG.NL}`, CFG.UTF8);
  };
  if (problems.length > 0) {
    if (rehearse) writeRep(report);
    if (!throwOnFailure) return report;
    throw Object.assign(new Error(`fleet admission refused: ${problems[0]}`), {problems, report});
  }
  if (rehearse) {
    const out = {...report, retainedAccounting: retain(), rehearsed: true, pushed: false};
    writeRep(out);
    return out;
  }
  const remoteAfter = pushVerifiedHead({root, head, base, gateEnv, gitTransport});
  return {...report, retainedAccounting: retain(), pushed: true, remoteBefore: base, remoteAfter};
}
function resolveImmutableRefs(root, args, gitTransport) {
  const head = resolveGitSha(root, args.head || CFG.HEAD, CFG.COMMIT_SFX);
  const tree = head ? resolveGitSha(root, head, CFG.TREE_SFX) : null;
  if (!head || !tree) throw new Error(`cannot resolve immutable head (${args.head || CFG.HEAD})`);
  const rawBase = isText(args.base) ? args.base : gitTransport.remoteMainSha(root);
  const base = rawBase === ZERO_SHA ? ZERO_SHA : resolveGitSha(root, rawBase, CFG.COMMIT_SFX);
  if (!base) throw new Error(`cannot resolve immutable base (${rawBase})`);
  const baseTree = base === ZERO_SHA ? null : resolveGitSha(root, base, CFG.TREE_SFX);
  return {head, tree, base, baseTree};
}
function createDetachedWorktree(root, head, worktreeParent) {
  const parent = worktreeParent || path.join(root, ...WT_PARENT);
  fs.mkdirSync(parent, {recursive: true});
  const worktree = fs.mkdtempSync(path.join(parent, CFG.WT_PREFIX));
  const add = gitSync(root, [...GIT.WT_ADD, worktree, head]);
  if (add.error || add.status !== 0) {
    fs.rmSync(worktree, {recursive: true, force: true});
    throw new Error(`git worktree add failed: ${add.error?.message || add.stderr}`);
  }
  return worktree;
}
function buildPlanAndGateEnvs(ctx) {
  const planEnv = {
    ...gitProcessEnvironment(ctx.env), ...ctx.reservation.env,
    [PLACEMENT_ENV]: PLACEMENT_MODE.FLEET,
    [WORKSPACE_INJECTION_ENV]: GATE_WORKSPACE_DIRECTORIES.join(CFG.COMMA),
    LAGRANGE_GATE_PUSHED_SHA: ctx.head, LAGRANGE_GATE_PUSHED_REF: CFG.MAIN_REF,
    LAGRANGE_CHECK_BASE: ctx.base, [FLEET_ATTEMPT_ENV]: ctx.attemptId,
    [FLEET_SESSION_CACHE_ENV]: ctx.attempt.sessionCachePath,
    [ENV_KEY.NO_SHARED_CACHE]: CFG.ON, [ENV_KEY.NO_REUSE]: CFG.ON,
    LAGRANGE_DISABLE_TELEMETRY: CFG.ON, LC_ALL: CFG.LOCALE, LANG: CFG.LOCALE, TZ: CFG.TZ_UTC,
  };
  delete planEnv[PUSH_ON_RED_ENV];
  delete planEnv[GATE_RED_MAIN_CHECKED_ENV];
  if (ctx.redRepairAuthorized === true) planEnv[PUSH_ON_RED_ENV] = CFG.ON;
  if (!ctx.skipProofCheckoutPrep) {
    const prep = prepareProofCheckout(ctx.worktree, {env: planEnv});
    if (!prep.ok) throw new Error(prep.problem);
  }
  const plan = computeOfficialPlanInWorktree(ctx.worktree, {
    head: ctx.head, tree: ctx.tree, base: ctx.base, env: planEnv,
    computeEffectivePlan: ctx.computeEffectivePlan,
  });
  const expectations = buildAttemptExpectationManifest({
    attemptId: ctx.attemptId, head: ctx.head, tree: ctx.tree, base: ctx.base,
    baseTree: ctx.baseTree, plan, allowedHosts: ctx.discovery.allowedHosts, worktree: ctx.worktree,
  });
  const {attempt} = ctx;
  writePrivateJson(attempt.expectationsPath, expectations);
  createFleetAccountingLedger({
    attemptId: ctx.attemptId, head: ctx.head, tree: ctx.tree, base: ctx.base,
    baseTree: ctx.baseTree, planDigest: plan.planDigest,
    allowedHosts: ctx.discovery.allowedHosts, expectations, outputPath: attempt.ledgerPath,
  });
  const gateEnv = {
    ...planEnv, [FLEET_ACCOUNTING_ENV]: attempt.ledgerPath,
    [FLEET_PLAN_DIGEST_ENV]: plan.planDigest, [FLEET_EXPECTATIONS_ENV]: attempt.expectationsPath,
    [FLEET_PREPUSH_RESULT_DIR_ENV]: attempt.prepushResultDir,
  };
  return {plan, expectations, gateEnv};
}
function buildAdmissionReport(ctx, hookResult, evidence, cleanup, controllerCpuMs, proofScope) {
  return {
    schema: SCHEMA.REHEARSAL, mode: ctx.rehearse ? CFG.REHEARSE : CFG.PUBLISH,
    ok: evidence.problems.length === 0, attemptId: ctx.attemptId, head: ctx.head, tree: ctx.tree,
    base: ctx.base, baseTree: ctx.baseTree, planDigest: ctx.plan.planDigest,
    allowedHosts: ctx.discovery.allowedHosts, expectations: ctx.expectations,
    hookExitCode: typeof hookResult.status === 'number' ? hookResult.status : 1,
    trackedClean: evidence.trackedClean, cleanupVerified: cleanup.ok,
    prepushSummary: evidence.prepushSummary, acceptanceReportSummary: evidence.acceptanceSummary,
    executionReportSummary: evidence.executionSummary,
    accounting: {
      ...evidence.accountingCheck, summaryText: formatAccountingSummary(evidence.accountingCheck),
    },
    controllerCpuMs, workerCpuMs: evidence.accountingCheck.workerCpuMs ?? 0,
    wallMs: Date.now() - ctx.startedAtMs, stageTimings: evidence.prepushSummary?.stages || null,
    firstFailure: evidence.accountingCheck.firstFailure || evidence.problems[0] || null,
    problems: evidence.problems, proofScope, pushed: false,
  };
}
function executeAdmissionAttempt(ctx) {
  const dependencyLinks = linkWorkspaceDependencies(ctx.root, ctx.worktree);
  assertWorkspaceDependencyLinks(dependencyLinks);
  const {plan, expectations, gateEnv} = buildPlanAndGateEnvs(ctx);
  const cpuBefore = sampleControllerCpuMs();
  const hookInput = `${CFG.MAIN_REF} ${ctx.head} ${CFG.MAIN_REF} ${ctx.base}${CFG.NL}`;
  const hookResult = ctx.run(CFG.BASH, [CFG.HOOK], {
    cwd: ctx.worktree, env: gateEnv, input: hookInput, encoding: CFG.UTF8, stdio: [...HOOK_STDIO],
  });
  const controllerCpuMs = diffControllerCpuMs(cpuBefore, sampleControllerCpuMs());
  const evidence = evaluatePostHookEvidence({
    ...ctx, dependencyLinks, hookResult, plan, expectations,
  });
  const scopeRead = readRegularJsonStrict(path.join(ctx.worktree, PROOF_SCOPE_PATH));
  const cleanup = removeAndVerifyWorktree(ctx.root, ctx.worktree, ctx.removeWorktreeFn);
  ctx.onWorktreeRemoved(cleanup.ok);
  if (!cleanup.ok) evidence.problems.push(cleanup.problem);
  const report = buildAdmissionReport(
    {...ctx, plan, expectations}, hookResult, evidence, cleanup, controllerCpuMs,
    scopeRead.ok ? scopeRead.data : null,
  );
  return finalizeAdmissionOutcome({
    rehearse: ctx.rehearse, throwOnFailure: ctx.throwOnFailure,
    reportPath: ctx.args.reportPath || ctx.args.report || null, report,
    problems: evidence.problems, root: ctx.root, head: ctx.head, base: ctx.base,
    gateEnv, gitTransport: ctx.gitTransport, attempt: ctx.attempt,
  });
}
function acquirePublicationLease(head, {reservationDir, reservationOptions}) {
  const reservation = acquireExclusiveControllerLease({
    kind: CONTROLLER_RESERVATION_KIND.PUBLICATION,
    purpose: `publish ${head.slice(0, CFG.SHORT_SHA)}`, sha: head,
    expectedMinutes: CFG.RES_MINUTES, dir: reservationDir,
    log: (line) => process.stderr.write(`${line}${CFG.NL}`), ...reservationOptions,
  });
  if (reservation.outcome === CONTROLLER_RESERVATION_OUTCOME.REFUSED) {
    throw Object.assign(new Error(formatReservationOutcome(reservation)), {
      exitCode: CONTROLLER_RESERVATION_REFUSAL_EXIT,
    });
  }
  return reservation;
}
const normalizeOpts = (options) => {
  const args = options.args || {};
  const run = options.run || DEFAULT_OPTS.run;
  return {
    ...DEFAULT_OPTS, ...options, args, run,
    verifyNativeBindings: options.verifyNativeBindings === undefined ?
      run === spawnSync : options.verifyNativeBindings === true,
    root: options.root || process.cwd(), env: options.env || process.env,
    rehearse: options.rehearse ?? (args.rehearse === true || args.dryRun === true),
    gitTransport: options.gitTransport || createDefaultGitTransport(),
  };
};
async function runFleetPublicationAdmission(options = {}) {
  const opts = normalizeOpts(options);
  const {args} = opts;
  const startedAtMs = Date.now();
  rejectForbiddenFleetAmbientEnvs(opts.env);
  const refs = resolveImmutableRefs(opts.root, args, opts.gitTransport);
  const {redRepairAuthorized} = validatePublishAuthorization({
    runner: args.runner || null, fixesRed: args.fixesRed || null,
    reason: args.reason || null, remoteSha: refs.base, rehearse: opts.rehearse,
  });
  if (!opts.rehearse) {
    assertFastForwardCommit(opts.root, refs.base, refs.head, opts.gitTransport);
    validateRerunRequest(opts.root, refs.head, args.rerunOutstanding);
  }
  const reservation = acquirePublicationLease(refs.head, opts);
  const attemptId = randomUUID();
  let [attempt, worktree, worktreeRemoved] = [null, null, false];
  try {
    const discovery = await discoverEligibleFleetWorkers({
      call: opts.call, state: opts.state, observeFleet: opts.observeFleet, env: opts.env,
    });
    attempt = preparePrivateAttempt();
    worktree = createDetachedWorktree(opts.root, refs.head, opts.worktreeParent);
    return executeAdmissionAttempt({
      ...opts, ...refs, redRepairAuthorized, reservation, attemptId, discovery, attempt, worktree,
      startedAtMs, onWorktreeRemoved: (removed) => {
        worktreeRemoved = removed;
      },
    });
  } finally {
    reservation.release();
    if (worktree && !worktreeRemoved) {
      gitSync(opts.root, [...GIT.WT_REMOVE, worktree]);
      if (fs.existsSync(worktree)) fs.rmSync(worktree, {recursive: true, force: true});
    }
    if (attempt && !opts.keepAttemptDir) {
      fs.rmSync(attempt.attemptDir, {recursive: true, force: true});
    }
  }
}
export {
  CANONICAL_PREPUSH_STAGES, FLEET_PREPUSH_RESULT_DIR_ENV, GATE_WORKSPACE_DIRECTORIES,
  assertWorkspaceDependencyLinks, buildAttemptExpectationManifest, createDefaultGitTransport,
  diffControllerCpuMs, discoverEligibleFleetWorkers, linkWorkspaceDependencies,
  rejectForbiddenFleetAmbientEnvs, retainGateDiagnostics, runFleetPublicationAdmission,
  sampleControllerCpuMs,
};
