// Tamper-evident hash-chained NDJSON execution accounting for Harnessd fleet gates.
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EXCLUDED_FLEET_HOSTS, FLEET_ACCOUNTING_PATH_ENV, FLEET_ATTEMPT_ID_ENV,
  FLEET_REFUSAL_CODE, FleetOnlyRefusalError,
} from './fleet-policy.js';

const FLEET_ACCOUNTING_SCHEMA = 'lagrange-fleet-accounting/v2';
const FLEET_ACCOUNTING_ENV = FLEET_ACCOUNTING_PATH_ENV;
const FLEET_ATTEMPT_ENV = FLEET_ATTEMPT_ID_ENV;
const FLEET_PLAN_DIGEST_ENV = 'LAGRANGE_FLEET_PLAN_DIGEST';
const FLEET_EXPECTATIONS_ENV = 'LAGRANGE_FLEET_EXPECTATIONS_PATH';
const RECONCILE_PHASE_PROBE = 'preparation-probe';
const RE = Object.freeze({
  UUID: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u,
  SHA40: /^[a-f0-9]{40}$/u, SHA256: /^[a-f0-9]{64}$/u,
});
const CFG = Object.freeze({
  SCHEMA_VERSION: 2, HASH_ALG: 'sha256', HASH_ENC: 'hex', UTF8: 'utf8', NEWLINE: '\n',
  EMPTY: '', COMMA: ',', COLON: ':', SEMI: '; ', FILE_MODE: 0o600, LOCK_EXT: '.lock',
  LOCK_FLAG: 'wx', LOCK_TIMEOUT_MS: 15_000, LOCK_POLL_MS: 15, LOCK_BYTES: 4,
  ESRCH: 'ESRCH', EEXIST: 'EEXIST', ENOENT: 'ENOENT', MAX_EXIT: 255, MIN_EXIT: 0,
  PASS: 'PASS', FAIL: 'FAIL', UNKNOWN_INV: 'unknown-invocation', UNKNOWN: 'unknown',
  PROVEN_BUSY: 'PROVEN_BUSY',
});
const KIND = Object.freeze({
  HEADER: 'header', INVOCATION: 'invocation', RECONCILIATION: 'reconciliation',
  PREPARATION: 'preparation', OUTSTANDING: 'outstanding',
});
const STATE = Object.freeze({
  COMPLETE: 'COMPLETE', FAILED: 'FAILED', CANCELLED: 'CANCELLED', BUSY: 'BUSY',
});
const VALID_STATES = Object.freeze(new Set(Object.values(STATE)));
const RETRY_CLASSES = Object.freeze(new Set(['PROVEN_BUSY', 'RETRYABLE_BUSY']));
const STAGE = Object.freeze({
  STATIC: 'static-audits', STATIC_SERIAL: 'static-audits-serial',
  PREDECESSOR: 'predecessor-base-proof', SHARD: 'classified-test-shard',
});
const COMPOSITE_ID = Object.freeze({STATIC: 'static-analysis-postpush', CHANGE: 'change-proof'});
const PREFIX = Object.freeze({
  MANIFEST: 'manifest:', STATIC: 'static:', CHANGE: 'change-proof:',
  DUPLICATION: 'change-proof:duplication',
});
const NATIVE_DIR_REL = Object.freeze(['.local', 'state', 'harnessd', 'native-work']);
const NATIVE_EXT = Object.freeze({
  BINDING: '.binding', TERMINAL: '.terminal', UNRESOLVED: '.unresolved',
});
const INV_NULL_KEYS = Object.freeze([
  'attemptId', 'head', 'tree', 'base', 'planDigest', 'lockGraphSha256', 'stage', 'invocationId',
  'inputs', 'preparedBaseKey', 'host', 'controllerGeneration', 'workerGeneration', 'bootId',
  'requestId', 'intentDigest', 'terminalState', 'controllerCpuMs', 'firstFailure', 'failureReason',
]);
const REC_NULL_KEYS = Object.freeze(['attemptId', 'requestId', 'host', 'state', 'reason', 'phase']);
const HDR_NULL_KEYS = Object.freeze([
  'schema', 'schemaVersion', 'attemptId', 'head', 'tree', 'base', 'baseTree', 'planDigest',
  'expectations',
]);
const MSG = Object.freeze({
  EMPTY_LEDGER: 'ledger is empty', HEADER_REQUIRED: 'ledger line 0 must be header',
  HEADER_SEQ_BAD: 'header seq/prevDigest invalid', LEDGER_PATH_REQ: 'ledgerPath is required',
  HEADER_DIGEST_BAD: 'header entryDigest tamper mismatch',
  ENTRY_NOT_OBJ: 'entry is not a JSON object', BASE_MISMATCH: 'ledger base mismatch',
  RECORD_TARGET_BAD: 'recordFleetInvocation requires a ledgerPath string or ledger handle',
  EMPTY_HOST: 'allowedHosts contains empty host name', EXP_PLAN_BAD: 'expectedPlanDigest bad',
  HOSTS_EMPTY: 'allowedHosts must be non-empty', ATTEMPT_MISMATCH: 'attemptId mismatch',
  PLAN_MISMATCH: 'planDigest mismatch', EMPTY_EXP: 'missing or empty expectations manifest',
  LBL_PREPUSH: 'pre-push stage', LBL_MANIFEST: 'manifest command',
  LBL_DUP: 'duplication check', LBL_LIVE: 'live check',
});
const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(CFG.LOCK_BYTES));
const EXCLUDED_HOSTS = Object.freeze(new Set(EXCLUDED_FLEET_HOSTS));
const APPEND_FLAGS = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW;
const CREATE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT |
  fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW;
const sha256Hex = (value) => createHash(CFG.HASH_ALG).update(value).digest(CFG.HASH_ENC);
const isText = (value) => typeof value === 'string' && value.trim().length > 0;
const isObj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPass = (inv) => inv.exitCode === 0 && inv.terminalState === STATE.COMPLETE;
const matchesRe = (re, val) => re.test(String(val || CFG.EMPTY));
const boolOr = (val, fallback) => (typeof val === 'boolean' ? val : fallback);
const arrCopy = (val, fallback = []) => (Array.isArray(val) ? [...val] : fallback);
const objCopy = (val) => (isObj(val) ? {...val} : {});
const intOr = (val, fallback) => (Number.isInteger(val) ? val : fallback);
const pickNullable = (src, keys) =>
  Object.fromEntries(keys.map((k) => [k, src?.[k] === undefined ? null : src[k]]));
const accountingErr = (msg) =>
  new FleetOnlyRefusalError(FLEET_REFUSAL_CODE.ACCOUNTING_INVALID, msg);
const collectChecks = (checks) => checks.filter(([bad]) => bad).map(([, msg]) => msg);
const cmdPassedOnInv = (cmd, inv) => cmd.exitCode === 0 || (cmd.exitCode === null && isPass(inv));
const envCheckOf = (env) => ({
  attemptId: env?.[FLEET_ATTEMPT_ENV] || null, planDigest: env?.[FLEET_PLAN_DIGEST_ENV] || null,
});
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(CFG.COMMA)}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}${CFG.COLON}${canonicalJson(value[k])}`).join(CFG.COMMA)}}`;
}
const computeRecordDigest = (r) => {
  if (!isObj(r)) return null;
  const {recordDigest: _rd, entryDigest: _ed, seq: _seq, prevDigest: _prev, ...payload} = r;
  return sha256Hex(canonicalJson(payload));
};
const computeEntryDigest = (e) => {
  if (!isObj(e)) return null;
  const {entryDigest: _ed, ...withoutEntry} = e;
  return sha256Hex(canonicalJson(withoutEntry));
};
const sealRecordEntry = (base) => {
  const withRecord = {...base, recordDigest: computeRecordDigest(base)};
  return {...withRecord, entryDigest: computeEntryDigest(withRecord)};
};
function isPidDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === CFG.ESRCH;
  }
}
function unlinkQuiet(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if (error?.code !== CFG.ENOENT) throw error;
  }
}
function tryEvictStaleLock(lockPath) {
  try {
    const stat = fs.lstatSync(lockPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    if (!isPidDead(JSON.parse(fs.readFileSync(lockPath, CFG.UTF8))?.pid)) return false;
    unlinkQuiet(lockPath);
    return true;
  } catch {
    return false;
  }
}
function withLedgerLock(ledgerPath, fn, timeoutMs = CFG.LOCK_TIMEOUT_MS) {
  const lockPath = `${ledgerPath}${CFG.LOCK_EXT}`;
  fs.mkdirSync(path.dirname(ledgerPath), {recursive: true});
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, CFG.LOCK_FLAG, CFG.FILE_MODE);
      try {
        const meta = JSON.stringify({pid: process.pid, createdAt: new Date().toISOString()});
        fs.writeSync(fd, `${meta}${CFG.NEWLINE}`, null, CFG.UTF8);
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (error) {
      if (error?.code !== CFG.EEXIST) throw error;
      if (tryEvictStaleLock(lockPath)) continue;
      if (Date.now() >= deadline) throw accountingErr(`timed out acquiring lock: ${lockPath}`);
      Atomics.wait(SLEEP_VIEW, 0, 0, CFG.LOCK_POLL_MS);
    }
  }
  try {
    return fn();
  } finally {
    unlinkQuiet(lockPath);
  }
}
function assertRegularNonSymlink(filePath, mustExist) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (!mustExist && error?.code === CFG.ENOENT) return;
    throw accountingErr(`fleet accounting ledger missing or unreadable: ${filePath}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw accountingErr(`fleet accounting ledger must be a regular non-symlink file: ${filePath}`);
  }
}
function writeChainedLine(filePath, entry, createNew) {
  assertRegularNonSymlink(filePath, !createNew);
  const fd = fs.openSync(filePath, createNew ? CREATE_FLAGS : APPEND_FLAGS, CFG.FILE_MODE);
  try {
    fs.writeSync(fd, `${JSON.stringify(entry)}${CFG.NEWLINE}`, null, CFG.UTF8);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (createNew) fs.chmodSync(filePath, CFG.FILE_MODE);
}
function normalizeCommands(commands) {
  return Array.isArray(commands) ? commands.map((cmd) => ({
    id: isText(cmd?.id) ? cmd.id : null,
    executable: isText(cmd?.executable) ? cmd.executable : null,
    argv: arrCopy(cmd?.argv), exitCode: intOr(cmd?.exitCode, null),
    durationMs: Number.isFinite(cmd?.durationMs) ? cmd.durationMs :
      (Number.isFinite(cmd?.wallMs) ? cmd.wallMs : null),
  })) : [];
}
function deriveWorkerCpuMs(input) {
  if (Number.isFinite(input.workerCpuMs)) return input.workerCpuMs;
  const t = input.timingMs;
  if (!isObj(t)) return null;
  const sum = (Number.isFinite(t.workerUserCpuMs) ? t.workerUserCpuMs : 0) +
    (Number.isFinite(t.workerSysCpuMs) ? t.workerSysCpuMs : 0);
  return sum > 0 ? sum : null;
}
const buildHeaderEntry = ({
  attemptId, head, tree, base = null, baseTree = null,
  planDigest = null, allowedHosts = [], expectations = null,
}) => {
  const header = {
    schema: FLEET_ACCOUNTING_SCHEMA, schemaVersion: CFG.SCHEMA_VERSION, kind: KIND.HEADER,
    seq: 0, prevDigest: null, attemptId, head, tree, base, baseTree, planDigest,
    allowedHosts: arrCopy(allowedHosts),
    expectations: isObj(expectations) ? expectations : null, createdAt: new Date().toISOString(),
  };
  return {...header, entryDigest: computeEntryDigest(header)};
};
function buildInvocationEntry(input, seq, prevDigest) {
  const trackedClean = boolOr(input.trackedClean, input.trackedMutationDetected !== true);
  const [closed, tc] = [input.executionScopeClosed === true, objCopy(input.toolchain)];
  const files = Array.isArray(input.files) ? [...input.files].sort() : null;
  return sealRecordEntry({
    ...pickNullable(input, INV_NULL_KEYS), kind: KIND.INVOCATION, seq, prevDigest,
    nodeVersion: input.nodeVersion ?? tc.nodeVersion ?? null,
    nodeAbi: input.nodeAbi ?? tc.nodeAbi ?? null,
    attemptNumber: intOr(input.attemptNumber, 1), commands: normalizeCommands(input.commands),
    files, argv: arrCopy(input.argv), executionScopeClosed: closed,
    leaseReleased: boolOr(input.leaseReleased, closed),
    workloadStarted: boolOr(input.workloadStarted, true), exitCode: intOr(input.exitCode, null),
    artifactDigests: objCopy(input.artifactDigests), timingMs: objCopy(input.timingMs),
    workerCpuMs: deriveWorkerCpuMs(input), trackedClean,
    trackedMutationDetected: input.trackedMutationDetected === true || !trackedClean,
    cleanupVerified: input.cleanupVerified === true, retryable: input.retryable === true,
    cancelled: input.cancelled === true, recordedAt: input.recordedAt || new Date().toISOString(),
  });
}
function buildReconciliationEntry(input, seq, prevDigest) {
  const [outcomeClass, closed, term] = [
    input.outcomeClass ?? input.failureClass ?? null,
    input.executionScopeClosed === true, objCopy(input.terminal),
  ];
  return sealRecordEntry({
    ...pickNullable(input, REC_NULL_KEYS), kind: KIND.RECONCILIATION, seq, prevDigest,
    executionScopeClosed: closed, outcomeClass,
    workloadStarted: boolOr(input.workloadStarted ?? term.workload_started, null),
    leaseReleased: boolOr(input.leaseReleased ?? term.lease_released, null),
    retryable: input.retryable === true || outcomeClass === CFG.PROVEN_BUSY,
    busyVerified: input.busyVerified === true || (outcomeClass === CFG.PROVEN_BUSY && closed),
    hostSkipped: input.hostSkipped === true, resolved: input.resolved === true,
    recordedAt: input.recordedAt || new Date().toISOString(),
  });
}
const isSupersededBusy = (inv, idx, list) => inv.terminalState === STATE.BUSY &&
  inv.retryable === true && isRetryableSuperseded(inv, idx, list);
function assembleLedgerFromEntries(entries) {
  const header = entries[0] || null;
  const invocations = entries.filter((e) => e.kind === KIND.INVOCATION);
  const failed = invocations.find((e, idx) =>
    e.exitCode !== 0 && !isSupersededBusy(e, idx, invocations));
  const tail = entries.at(-1) || null;
  return {
    ...pickNullable(header, HDR_NULL_KEYS), allowedHosts: arrCopy(header?.allowedHosts),
    header, entries, invocations,
    reconciliations: entries.filter((e) => e.kind === KIND.RECONCILIATION),
    preparations: entries.filter((e) => e.kind === KIND.PREPARATION).map((e) => e.payload),
    outstanding: entries.filter((e) => e.kind === KIND.OUTSTANDING).map((e) => e.payload),
    firstFailure: failed ? {
      stage: failed.stage, invocationId: failed.invocationId, host: failed.host,
      requestId: failed.requestId, exitCode: failed.exitCode,
      reason: failed.failureReason || `exit ${failed.exitCode}`,
    } : null,
    tailSeq: tail ? tail.seq : -1, tailDigest: tail ? tail.entryDigest : null,
  };
}
function verifyChainedEntry(entry, idx, prevDigest) {
  const tag = `line ${idx} (${entry?.invocationId || entry?.kind || CFG.UNKNOWN})`;
  if (!isObj(entry)) return [`${tag}: malformed entry`];
  const badRecord = !matchesRe(RE.SHA256, entry.recordDigest) ||
    computeRecordDigest(entry) !== entry.recordDigest;
  const badEntry = !matchesRe(RE.SHA256, entry.entryDigest) ||
    computeEntryDigest(entry) !== entry.entryDigest;
  return collectChecks([
    [entry.seq !== idx, `${tag}: broken seq (${idx} !== ${entry.seq})`],
    [entry.prevDigest !== prevDigest, `${tag}: broken prevDigest chain link`],
    [badRecord, `${tag}: recordDigest tamper mismatch`],
    [badEntry, `${tag}: entryDigest tamper mismatch`],
  ]);
}
function verifyChainIntegrity(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return [MSG.EMPTY_LEDGER];
  const header = entries[0];
  if (!isObj(header) || header.kind !== KIND.HEADER) return [MSG.HEADER_REQUIRED];
  const badHdr = !matchesRe(RE.SHA256, header.entryDigest) ||
    computeEntryDigest(header) !== header.entryDigest;
  const problems = collectChecks([
    [header.schema !== FLEET_ACCOUNTING_SCHEMA, `invalid schema (${String(header.schema)})`],
    [header.seq !== 0 || header.prevDigest !== null, MSG.HEADER_SEQ_BAD],
    [badHdr, MSG.HEADER_DIGEST_BAD],
  ]);
  let prevDigest = header.entryDigest;
  for (let idx = 1; idx < entries.length; idx += 1) {
    problems.push(...verifyChainedEntry(entries[idx], idx, prevDigest));
    prevDigest = entries[idx]?.entryDigest ?? prevDigest;
  }
  return problems;
}
function readFleetAccountingLedger(ledgerPath) {
  if (!isText(ledgerPath)) throw accountingErr(MSG.LEDGER_PATH_REQ);
  assertRegularNonSymlink(ledgerPath, true);
  const lines = fs.readFileSync(ledgerPath, CFG.UTF8)
    .split(/\r?\n/u).filter((line) => line.trim().length > 0);
  if (lines.length === 0) throw accountingErr(`fleet accounting ledger is empty: ${ledgerPath}`);
  const entries = lines.map((line, idx) => {
    try {
      const parsed = JSON.parse(line);
      if (!isObj(parsed)) throw new Error(MSG.ENTRY_NOT_OBJ);
      return parsed;
    } catch (error) {
      throw accountingErr(`corrupt NDJSON line ${idx} in ${ledgerPath}: ${error.message}`);
    }
  });
  const chainProblems = verifyChainIntegrity(entries);
  return {
    ...assembleLedgerFromEntries(entries), chainProblems, chainValid: chainProblems.length === 0,
  };
}
function appendEntryToDiskLedger(ledgerPath, builderFn, envCheck = null) {
  return withLedgerLock(ledgerPath, () => {
    const cur = readFleetAccountingLedger(ledgerPath);
    if (!cur.chainValid) throw accountingErr(`corrupt ledger: ${cur.chainProblems.join(CFG.SEMI)}`);
    if (isText(envCheck?.attemptId) && cur.attemptId !== envCheck.attemptId) {
      throw accountingErr(`attemptId mismatch on append (${envCheck.attemptId})`);
    }
    if (isText(envCheck?.planDigest) && cur.planDigest !== envCheck.planDigest) {
      throw accountingErr(`planDigest mismatch on append (${envCheck.planDigest})`);
    }
    const nextEntry = builderFn(cur, cur.tailSeq + 1, cur.tailDigest);
    writeChainedLine(ledgerPath, nextEntry, false);
    return nextEntry;
  });
}
const invocationBuilder = (entry) => (cur, seq, prev) => buildInvocationEntry({
  ...entry, attemptId: entry.attemptId ?? cur.attemptId, head: entry.head ?? cur.head,
  tree: entry.tree ?? cur.tree, base: entry.base ?? cur.base,
  planDigest: entry.planDigest ?? cur.planDigest,
}, seq, prev);
const reconciliationBuilder = (entry) => (cur, seq, prev) =>
  buildReconciliationEntry({attemptId: cur.attemptId, ...entry}, seq, prev);
function createFleetAccountingLedger(opts = {}) {
  const {attemptId = randomUUID(), outputPath = null} = opts;
  const header = buildHeaderEntry({...opts, attemptId});
  const entries = [header];
  if (isText(outputPath)) {
    withLedgerLock(outputPath, () => writeChainedLine(outputPath, header, true));
  }
  const syncState = () => assembleLedgerFromEntries(
    isText(outputPath) ? readFleetAccountingLedger(outputPath).entries : entries,
  );
  const appendNext = (builderFn) => {
    const next = isText(outputPath) ? appendEntryToDiskLedger(outputPath, builderFn) :
      builderFn(assembleLedgerFromEntries(entries), entries.length, entries.at(-1).entryDigest);
    entries.push(next);
    return next;
  };
  const aux = (kind, payload) => (_c, seq, prev) => sealRecordEntry({
    kind, seq, prevDigest: prev, payload, recordedAt: new Date().toISOString(),
  });
  return {
    outputPath, attemptId,
    get ledger() {
      return syncState();
    },
    recordInvocation: (entry) => appendNext(invocationBuilder(entry)),
    recordReconciliation: (entry) => appendNext(reconciliationBuilder(entry)),
    recordPreparation: (entry) => appendNext(aux(KIND.PREPARATION, entry)),
    recordOutstanding: (items) => {
      for (const item of items || []) appendNext(aux(KIND.OUTSTANDING, item));
    },
    read: syncState, finalize: syncState,
  };
}
const recordFleetInvocation = (target, entry) => {
  if (typeof target === 'string') return appendEntryToDiskLedger(target, invocationBuilder(entry));
  if (typeof target?.recordInvocation === 'function') return target.recordInvocation(entry);
  throw accountingErr(MSG.RECORD_TARGET_BAD);
};
const recordToEnvLedger = (entry, env = process.env) => (isText(env?.[FLEET_ACCOUNTING_ENV]) ?
  appendEntryToDiskLedger(env[FLEET_ACCOUNTING_ENV], invocationBuilder(entry), envCheckOf(env)) :
  null);
const appendReconciliationToEnvLedger = (entry, env = process.env) => (
  isText(env?.[FLEET_ACCOUNTING_ENV]) && entry ? appendEntryToDiskLedger(
    env[FLEET_ACCOUNTING_ENV], reconciliationBuilder(entry), envCheckOf(env),
  ) : null);
const checkHeaderAllowedHosts = (headerHosts, allowedSet) => headerHosts
  .filter((h) => EXCLUDED_HOSTS.has(h) || (allowedSet.size > 0 && !allowedSet.has(h)))
  .map((h) => `header allowedHosts includes unauthorized host: ${h}`);
function resolveAllowedHostSet(callerHosts, headerHosts) {
  const problems = [];
  const raw = callerHosts != null ? [...callerHosts] : arrCopy(headerHosts);
  const set = new Set();
  for (const h of raw) {
    if (!isText(h)) problems.push(MSG.EMPTY_HOST);
    else if (EXCLUDED_HOSTS.has(h)) problems.push(`allowedHosts must never contain ${h}`);
    else set.add(h);
  }
  if (set.size === 0) problems.push(MSG.HOSTS_EMPTY);
  if (callerHosts && Array.isArray(headerHosts)) {
    problems.push(...checkHeaderAllowedHosts(headerHosts, set));
  }
  return {allowedSet: set, problems};
}
function validateHeaderFields(h, exp, allowedProblems) {
  const badPlan = !matchesRe(RE.SHA256, h.planDigest);
  return [...allowedProblems, ...collectChecks([
    [!matchesRe(RE.SHA40, exp.head) || h.head !== exp.head, `head mismatch (${h.head})`],
    [!matchesRe(RE.SHA40, exp.tree) || h.tree !== exp.tree, `tree mismatch (${h.tree})`],
    [Boolean(exp.base) && h.base !== exp.base, MSG.BASE_MISMATCH],
    [Boolean(exp.attemptId) && h.attemptId !== exp.attemptId, MSG.ATTEMPT_MISMATCH],
    [badPlan, `ledger planDigest missing or invalid (${String(h.planDigest)})`],
    [!badPlan && Boolean(exp.planDigest) && h.planDigest !== exp.planDigest, MSG.PLAN_MISMATCH],
    [Boolean(exp.planDigest) && !matchesRe(RE.SHA256, exp.planDigest), MSG.EXP_PLAN_BAD],
  ])];
}
function validateInvocationIdentity(inv, exp, seen, tag) {
  const reqId = String(inv.requestId || CFG.EMPTY);
  const [badReq, dupReq] = [!RE.UUID.test(reqId), RE.UUID.test(reqId) && seen.has(reqId)];
  const replay = !badReq && !dupReq && Boolean(exp.priorRequestIds?.has(reqId));
  if (!badReq && !dupReq && !replay) seen.add(reqId);
  const badHost = !isText(inv.host) || EXCLUDED_HOSTS.has(inv.host) ||
    !exp.allowedSet.has(inv.host);
  return collectChecks([
    [inv.attemptId !== exp.attemptId, `${tag}: stale or mismatched attemptId`],
    [inv.head !== exp.head, `${tag}: head mismatch`],
    [inv.tree !== exp.tree, `${tag}: tree mismatch`],
    [Boolean(exp.base) && inv.base !== exp.base, `${tag}: base mismatch`],
    [inv.planDigest !== exp.planDigest, `${tag}: planDigest mismatch`],
    [Boolean(exp.lockGraphSha256) && inv.lockGraphSha256 !== exp.lockGraphSha256,
      `${tag}: lockGraphSha256 mismatch`],
    [badHost, `${tag}: unauthorized or wrong host (${inv.host})`],
    [badReq, `${tag}: invalid requestId (${inv.requestId})`],
    [dupReq, `${tag}: duplicate requestId (${reqId})`],
    [replay, `${tag}: replayed historical requestId (${reqId})`],
  ]);
}
const isBadExitCode = (inv) => (inv.terminalState === STATE.BUSY ? inv.exitCode !== null :
  !Number.isInteger(inv.exitCode) || inv.exitCode < CFG.MIN_EXIT || inv.exitCode > CFG.MAX_EXIT);
const isBadBusyClosure = (inv) => inv.terminalState === STATE.BUSY &&
  (inv.retryable !== true || inv.workloadStarted !== false ||
    inv.executionScopeClosed !== true || inv.leaseReleased !== true);
function validateInvocationClosure(inv, tag) {
  return collectChecks([
    [!matchesRe(RE.UUID, inv.controllerGeneration), `${tag}: invalid controllerGeneration`],
    [!matchesRe(RE.UUID, inv.workerGeneration), `${tag}: invalid workerGeneration`],
    [!isText(inv.bootId), `${tag}: missing bootId`],
    [!matchesRe(RE.SHA256, inv.intentDigest), `${tag}: invalid intentDigest`],
    [inv.executionScopeClosed !== true || !VALID_STATES.has(inv.terminalState),
      `${tag}: ambiguous or unclosed execution (${inv.terminalState})`],
    [isBadExitCode(inv), `${tag}: invalid exitCode (${inv.exitCode})`],
    [isBadBusyClosure(inv), `${tag}: invalid BUSY non-start proof`],
    [inv.trackedClean !== true || inv.trackedMutationDetected === true,
      `${tag}: ${FLEET_REFUSAL_CODE.TRACKED_MUTATION}`],
    [inv.cleanupVerified !== true, `${tag}: cleanup not verified`],
  ]);
}
const isAllowedPriorAttempt = (prior, recByReq) => {
  if (prior.executionScopeClosed !== true || prior.retryable !== true) return false;
  const rec = recByReq.get(prior.requestId);
  return rec ? rec.executionScopeClosed === true && rec.retryable === true &&
    (rec.busyVerified === true || RETRY_CLASSES.has(rec.outcomeClass)) :
    prior.leaseReleased === true;
};
function isRetryableSuperseded(inv, idx, invocations) {
  const later = invocations.slice(idx + 1).filter(isPass);
  if (isText(inv.invocationId) && later.some((c) => c.invocationId === inv.invocationId)) {
    return true;
  }
  if (inv.stage !== STAGE.SHARD || !Array.isArray(inv.files) || inv.files.length === 0) {
    return false;
  }
  const covered = new Set(
    later.filter((cand) => cand.stage === STAGE.SHARD).flatMap((cand) => cand.files || []),
  );
  return inv.files.every((file) => covered.has(file));
}
function validateFailedInvocations(invocations) {
  const problems = [];
  for (const [idx, inv] of invocations.entries()) {
    if (isPass(inv)) continue;
    const id = inv.invocationId || CFG.UNKNOWN_INV;
    if (inv.retryable !== true) {
      problems.push(`non-retryable failed invocation (${id}, exit=${inv.exitCode})`);
    } else if (!isRetryableSuperseded(inv, idx, invocations)) {
      problems.push(`unrecovered retryable failure (${id})`);
    }
  }
  return problems;
}
function checkInvocationGroup(id, list, recByReq, problems, passingById) {
  let passCount = 0;
  for (const [idx, inv] of list.entries()) {
    if (inv.attemptNumber !== idx + 1) {
      problems.push(`${id}: non-contiguous attemptNumber (${inv.attemptNumber} !== ${idx + 1})`);
    }
    if (idx > 0 && isPass(list[idx - 1])) {
      problems.push(`${id}: retry after passing attempt ${list[idx - 1].attemptNumber}`);
    } else if (idx > 0 && !isAllowedPriorAttempt(list[idx - 1], recByReq)) {
      problems.push(`${id}: non-retryable retry on attempt ${inv.attemptNumber}`);
    }
    if (isPass(inv)) {
      passCount += 1;
      if (passCount > 1) problems.push(`${id}: duplicate passing invocation`);
      else passingById.set(id, inv);
    }
  }
}
function validateRetriesAndDuplicates(invocations, reconciliations) {
  const [problems, passingById, groups] = [
    validateFailedInvocations(invocations), new Map(), new Map(),
  ];
  const recByReq = new Map(
    reconciliations.filter((r) => isText(r.requestId)).map((r) => [r.requestId, r]),
  );
  for (const inv of invocations) {
    const id = inv.invocationId || CFG.UNKNOWN_INV;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(inv);
  }
  for (const [id, list] of groups.entries()) {
    checkInvocationGroup(id, list, recByReq, problems, passingById);
  }
  return {problems, passingById};
}
function normalizeExpectationSpec(raw, extraArtifacts) {
  if (!isObj(raw)) return {empty: true};
  const [prepushStages, manifestCommands, owedStaticLeaves] = [
    arrCopy(raw.prepushStages), arrCopy(raw.manifestCommands), arrCopy(raw.owedStaticLeaves),
  ];
  const expectedTests = [...new Set(arrCopy(raw.expectedTests))].sort();
  const [liveChecks, duplicationRequired] = [
    arrCopy(raw.liveChecks), raw.duplicationRequired === true,
  ];
  const invocations = new Map();
  for (const item of arrCopy(raw.invocations)) {
    const spec = typeof item === 'string' ? {invocationId: item} : item;
    if (!isText(spec?.invocationId)) continue;
    invocations.set(spec.invocationId, {
      invocationId: spec.invocationId, stage: spec.stage || null,
      commands: arrCopy(spec.commands), requiredArtifacts: arrCopy(spec.requiredArtifacts),
    });
  }
  const total = prepushStages.length + manifestCommands.length + owedStaticLeaves.length +
    expectedTests.length + liveChecks.length + invocations.size + (duplicationRequired ? 1 : 0);
  return {
    empty: total === 0, inert: raw.inert === true, prepushStages, manifestCommands,
    owedStaticLeaves, expectedTests, liveChecks, duplicationRequired, invocations,
    optionalInvocations: new Set(arrCopy(raw.optionalInvocations)),
    requiredArtifacts: {...objCopy(raw.requiredArtifacts), ...objCopy(extraArtifacts)},
  };
}
const buildAllowedInvocationIds = (spec) => new Set([
  ...spec.invocations.keys(), ...spec.prepushStages, ...spec.optionalInvocations,
  ...(spec.duplicationRequired ? [PREFIX.DUPLICATION] : []),
  ...spec.manifestCommands.filter((c) => c !== COMPOSITE_ID.STATIC && c !== COMPOSITE_ID.CHANGE)
    .flatMap((c) => [`${PREFIX.MANIFEST}${c}`, c]),
  ...spec.liveChecks.flatMap((c) => [`${PREFIX.CHANGE}${c}`, c]),
]);
const isExpectedDynamicInvocation = (inv, spec) => {
  const allowsStatic = spec.owedStaticLeaves.length > 0 ||
    spec.manifestCommands.includes(COMPOSITE_ID.STATIC);
  if (allowsStatic && (inv.stage === STAGE.STATIC || inv.stage === STAGE.STATIC_SERIAL)) {
    return true;
  }
  return spec.expectedTests.length > 0 && (inv.stage === STAGE.SHARD ||
    inv.stage === STAGE.PREDECESSOR || (Array.isArray(inv.files) && inv.files.length > 0));
};
function recordInvStaticLeaves(inv, covered) {
  if (inv.invocationId?.startsWith(PREFIX.STATIC)) {
    covered.add(inv.invocationId.slice(PREFIX.STATIC.length));
  }
  for (const cmd of inv.commands || []) {
    if (!isText(cmd.id) || !cmdPassedOnInv(cmd, inv)) continue;
    covered.add(cmd.id);
    const tail = cmd.id.split(CFG.COLON).slice(2).join(CFG.COLON);
    if (tail) covered.add(tail);
  }
}
function verifyStaticAndShardCoverage(spec, passingList, problems) {
  if (spec.owedStaticLeaves.length > 0) {
    const covered = new Set();
    for (const inv of passingList) {
      if (inv.stage === STAGE.STATIC || inv.stage === STAGE.STATIC_SERIAL) {
        recordInvStaticLeaves(inv, covered);
      }
    }
    problems.push(...spec.owedStaticLeaves.filter((l) => !covered.has(l))
      .map((l) => `missing passing static audit leaf: ${l}`));
  }
  const coveredFiles = new Set(passingList.flatMap((inv) => inv.files || []));
  const expectedSet = new Set(spec.expectedTests);
  problems.push(
    ...spec.expectedTests.filter((f) => !coveredFiles.has(f))
      .map((f) => `missing expected test shard file: ${f}`),
    ...[...coveredFiles].filter((f) => !expectedSet.has(f))
      .map((f) => `unexpected extra test shard file: ${f}`),
  );
}
function verifyNamedRequirements(spec, passingById, problems, outstanding) {
  const req = (id, label, alt = null) => {
    if (passingById.has(id) || (alt && passingById.has(alt))) return;
    outstanding.push(id);
    problems.push(`missing expected ${label}: ${id}`);
  };
  for (const s of spec.prepushStages) req(s, MSG.LBL_PREPUSH);
  for (const c of spec.manifestCommands.filter(
    (id) => id !== COMPOSITE_ID.STATIC && id !== COMPOSITE_ID.CHANGE,
  )) req(`${PREFIX.MANIFEST}${c}`, MSG.LBL_MANIFEST, c);
  if (spec.duplicationRequired) req(PREFIX.DUPLICATION, MSG.LBL_DUP);
  for (const c of spec.liveChecks) req(`${PREFIX.CHANGE}${c}`, MSG.LBL_LIVE, c);
}
function verifyInvocationSpecs(spec, passingById, problems, outstanding) {
  for (const s of spec.invocations.values()) {
    const passed = passingById.get(s.invocationId);
    if (!passed) {
      outstanding.push(s.invocationId);
      problems.push(`required invocation not passed: ${s.invocationId}`);
      continue;
    }
    if (s.stage && passed.stage !== s.stage) {
      problems.push(`${s.invocationId}: stage mismatch (${passed.stage})`);
    }
    const cmds = new Set(
      (passed.commands || []).filter((c) => cmdPassedOnInv(c, passed)).map((c) => c.id),
    );
    problems.push(...s.commands.filter((c) => !cmds.has(c))
      .map((c) => `${s.invocationId}: missing nested cmd ${c}`));
  }
}
function verifyExpectations(spec, invocations, passingById) {
  const [problems, outstanding, allowedIds] = [[], [], buildAllowedInvocationIds(spec)];
  for (const inv of invocations) {
    const id = inv.invocationId || CFG.UNKNOWN_INV;
    if (!allowedIds.has(id) && !isExpectedDynamicInvocation(inv, spec)) {
      problems.push(`unexpected invocation not in expectations: ${id}`);
    }
  }
  verifyNamedRequirements(spec, passingById, problems, outstanding);
  verifyInvocationSpecs(spec, passingById, problems, outstanding);
  verifyStaticAndShardCoverage(spec, [...passingById.values()], problems);
  const checkArt = (invId, rels) => {
    const inv = passingById.get(invId);
    if (!inv) return;
    problems.push(...(rels || []).filter((r) => !matchesRe(RE.SHA256, inv.artifactDigests?.[r]))
      .map((r) => `${invId}: missing verified artifact digest for ${r}`));
  };
  for (const [id, rels] of Object.entries(spec.requiredArtifacts)) checkArt(id, rels);
  for (const s of spec.invocations.values()) checkArt(s.invocationId, s.requiredArtifacts);
  return {problems, outstanding};
}
const readNativeJsonStrict = (filePath) => {
  try {
    const stat = fs.lstatSync(filePath);
    const parsed = !stat.isSymbolicLink() && stat.isFile() ?
      JSON.parse(fs.readFileSync(filePath, CFG.UTF8)) : null;
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
};
const nativeBindingMatches = (b, inv) => b.request?.requestId === inv.requestId &&
  b.request?.host === inv.host && b.request?.generation === inv.controllerGeneration &&
  b.worker === inv.workerGeneration && b.digest === inv.intentDigest;
const nativeTerminalBaseMatches = (t, inv) => (t.job_id ?? t.requestId) === inv.requestId &&
  t.host === inv.host && t.generation === inv.workerGeneration &&
  t.intentDigest === inv.intentDigest && t.execution_scope_closed === true &&
  t.lease_released === true;
const nativeBusyTerminalMatches = (t) => t.state === STATE.BUSY && t.exit_code === null &&
  t.retryable === true && t.workload_started === false &&
  t.source_execution_started === false && t.lease_acquired === false &&
  t.lease_released === true && t.execution_scope_closed === true;
function nativeTerminalMatches(t, inv) {
  if (!nativeTerminalBaseMatches(t, inv)) return false;
  if (inv.terminalState === STATE.BUSY) return nativeBusyTerminalMatches(t);
  const expectedState = isText(inv.terminalState) ?
    inv.terminalState : (inv.exitCode === 0 ? STATE.COMPLETE : null);
  if (expectedState === null || t.state !== expectedState) return false;
  return inv.exitCode !== 0 || (t.state === STATE.COMPLETE && t.exit_code === 0);
}
function verifySingleNativeBinding(inv, dir) {
  const [reqId, tag] = [inv.requestId, inv.invocationId || inv.requestId || CFG.UNKNOWN_INV];
  if (!matchesRe(RE.UUID, reqId)) return [];
  const b = readNativeJsonStrict(path.join(dir, `${reqId}${NATIVE_EXT.BINDING}`));
  if (!b) return [`${tag}: missing or unreadable native binding for ${reqId}`];
  const t = readNativeJsonStrict(path.join(dir, `${reqId}${NATIVE_EXT.TERMINAL}`));
  if (!t) return [`${tag}: missing or unreadable native terminal for ${reqId}`];
  const unres = isPass(inv) && fs.existsSync(path.join(dir, `${reqId}${NATIVE_EXT.UNRESOLVED}`));
  return collectChecks([
    [!nativeBindingMatches(b, inv), `${tag}: native binding mismatch for ${reqId}`],
    [!nativeTerminalMatches(t, inv), `${tag}: native terminal mismatch or unclosed for ${reqId}`],
    [unres, `${tag}: unresolved native marker present for passing ${reqId}`],
  ]);
}
function loadVerificationTarget(ledgerPath, ledger) {
  if (isText(ledgerPath)) {
    try {
      return {loaded: readFleetAccountingLedger(ledgerPath), loadError: null};
    } catch (error) {
      return {loaded: null, loadError: error.message};
    }
  }
  if (!isObj(ledger) || !Array.isArray(ledger.entries)) {
    return {loaded: null, loadError: `${FLEET_REFUSAL_CODE.ACCOUNTING_INVALID}: missing ledger`};
  }
  const chainProblems = verifyChainIntegrity(ledger.entries);
  const loaded = {...assembleLedgerFromEntries(ledger.entries), chainProblems};
  return {loaded: {...loaded, chainValid: chainProblems.length === 0}, loadError: null};
}
function verifyRecordsAndNative(loaded, expected, verifyNativeBindings, nativeStateDir) {
  const [problems, seenRequests] = [[], new Set()];
  for (const inv of loaded.invocations) {
    const tag = inv.invocationId || CFG.UNKNOWN_INV;
    problems.push(
      ...validateInvocationIdentity(inv, expected, seenRequests, tag),
      ...validateInvocationClosure(inv, tag),
    );
  }
  const retryCheck = validateRetriesAndDuplicates(loaded.invocations, loaded.reconciliations);
  problems.push(
    ...retryCheck.problems,
    ...loaded.reconciliations.filter((r) => r.executionScopeClosed !== true).map(
      (r) => `${FLEET_REFUSAL_CODE.UNRESOLVED_NATIVE_REQUEST}: ${r.host || CFG.UNKNOWN} ${r.requestId}`,
    ),
    ...loaded.outstanding.map(
      (i) => `recorded outstanding: ${typeof i === 'string' ? i : JSON.stringify(i)}`,
    ),
  );
  if (verifyNativeBindings === true) {
    const dir = isText(nativeStateDir) ?
      nativeStateDir : path.join(os.homedir(), ...NATIVE_DIR_REL);
    for (const inv of loaded.invocations) problems.push(...verifySingleNativeBinding(inv, dir));
  }
  return {problems, passingById: retryCheck.passingById, seenRequests};
}
function verifyFleetAccounting({
  ledgerPath = null, ledger = null, expectedHead, expectedTree, expectedBase = null,
  expectedAttemptId = null, expectedPlanDigest = null, expectedLockGraphSha256 = null,
  allowedHosts = null, expectations = null, requiredArtifacts = null, priorRequestIds = null,
  nativeStateDir = null, verifyNativeBindings = false,
} = {}) {
  const {loaded, loadError} = loadVerificationTarget(ledgerPath, ledger);
  if (!loaded) {
    return {ok: false, problems: [loadError], accounted: [], outstanding: [], requestIds: []};
  }
  const {allowedSet, problems: hostProblems} = resolveAllowedHostSet(
    allowedHosts, loaded.allowedHosts,
  );
  const hdrExp = {
    head: expectedHead, tree: expectedTree, base: expectedBase,
    attemptId: expectedAttemptId, planDigest: expectedPlanDigest,
  };
  const expected = {
    ...hdrExp, attemptId: expectedAttemptId || loaded.attemptId,
    planDigest: expectedPlanDigest || loaded.planDigest,
    lockGraphSha256: expectedLockGraphSha256, allowedSet,
    priorRequestIds: priorRequestIds ? new Set(priorRequestIds) : null,
  };
  const spec = normalizeExpectationSpec(expectations || loaded.expectations, requiredArtifacts);
  const rec = verifyRecordsAndNative(loaded, expected, verifyNativeBindings, nativeStateDir);
  const expCheck = spec.empty ? {problems: [MSG.EMPTY_EXP], outstanding: []} :
    verifyExpectations(spec, loaded.invocations, rec.passingById);
  const problems = [
    ...loaded.chainProblems, ...validateHeaderFields(loaded.header, hdrExp, hostProblems),
    ...rec.problems, ...expCheck.problems,
  ];
  return {
    ok: problems.length === 0, problems, accounted: [...rec.passingById.keys()].sort(),
    outstanding: expCheck.outstanding, requestIds: [...rec.seenRequests],
    invocationCount: loaded.invocations.length, reconciliationCount: loaded.reconciliations.length,
    workerCpuMs: loaded.invocations.reduce((sum, inv) => sum + (inv.workerCpuMs || 0), 0),
    firstFailure: loaded.firstFailure,
  };
}
const formatAccountingSummary = (result) => {
  const count = result?.invocationCount ?? result?.accounted?.length ?? 0;
  const problems = arrCopy(result?.problems);
  const line = `fleet-accounting: ${result?.ok ? CFG.PASS : CFG.FAIL} (${count} invocation(s), workerCpuMs=${result?.workerCpuMs ?? 0})`;
  return problems.length === 0 ? line : [line, ...problems.map((p) => `  - ${p}`)].join(CFG.NEWLINE);
};
const appendInvocationToEnvLedger = recordToEnvLedger;
export {
  FLEET_ACCOUNTING_ENV, FLEET_ACCOUNTING_SCHEMA, FLEET_ATTEMPT_ENV, FLEET_EXPECTATIONS_ENV,
  FLEET_PLAN_DIGEST_ENV, RECONCILE_PHASE_PROBE, STATE as FLEET_INVOCATION_STATE,
  appendInvocationToEnvLedger, appendReconciliationToEnvLedger, computeRecordDigest,
  createFleetAccountingLedger, formatAccountingSummary, readFleetAccountingLedger,
  recordFleetInvocation, recordToEnvLedger, sha256Hex, verifyFleetAccounting,
};
