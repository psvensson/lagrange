/**
 * Controller-host access inspection, service-account UID resolution, and
 * strict CLI argument parsing for nightly coverage status and catch-up.
 */
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {NIGHTLY_ADMISSIONS_DIRECTORY} from '../nightly-lab-admission.js';
import {NIGHTLY_OBSERVATIONS_DIRECTORY} from '../nightly-lab-observation.js';
import {
  NIGHTLY_CONTROLLER_REASON, NIGHTLY_CONTROLLER_STATE, NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY,
} from './nightly-coverage-constants.js';
import {NIGHTLY_ACCOUNTS} from './nightly-evidence.js';

export {NIGHTLY_CONTROLLER_STATE as CONTROLLER_STATE} from './nightly-coverage-constants.js';

const ID_BINARY = '/usr/bin/id';
const ID_USER_FLAG = '-u';
const ID_SPAWN_OPTIONS = Object.freeze({
  encoding: 'utf8', stdio: Object.freeze(['ignore', 'pipe', 'ignore']),
});
const NEWLINE = '\n';
const COMMA_SPACE = ', ';
const DASH_PREFIX = '-';
const DOUBLE_DASH = '--';
const EQUALS_SIGN = '=';
const HELP_LONG_FLAG = '--help';
const HELP_SHORT_FLAG = '-h';
const JSON_FLAG = '--json';
const DRY_RUN_FLAG = '--dry-run';
const NO_ENTRY_CODES = Object.freeze(new Set(['ENOENT', 'ENOTDIR']));
const UNREADABLE_CODES = Object.freeze(new Set(['EACCES', 'EPERM']));
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/u;
const NON_NEGATIVE_INT_PATTERN = /^(?:0|[1-9]\d*)$/u;
const NO_VALUE = null;
const NO_ERROR = null;
const NO_ACCESS = null;
const NO_UID = null;
const NO_UIDS = Object.freeze({admissionUid: NO_UID, observerUid: NO_UID, evidenceUid: NO_UID});
const GETEUID_PROPERTY = 'geteuid';
const GETUID_PROPERTY = 'getuid';
const WRITER_UID_MISMATCH_CODE = 'nightly-catchup-writer-uid-mismatch';
const WRITER_UID_MISMATCH_REQUIRE = ': nightly catch-up mutations require effective UID ';
const WRITER_UID_MISMATCH_GOT = ' (got ';
const WRITER_UID_MISMATCH_SUFFIX = '); refusing before any lock or admission write';
const ACCESS_TEXT = Object.freeze({
  PRESENT: 'controller admission directory is present and readable',
  NOT_DIR: 'controller admission path is not a directory',
  ABSENT: 'admission directory absent on this host: ',
  UNREADABLE: 'admission directory unreadable: ',
  ACCOUNT_MISSING: 'controller service account(s) unavailable on this host: ',
});
const CLI_TEXT = Object.freeze({
  ERROR: 'error: ',
  HINT: 'hint: ',
  UNKNOWN: 'unknown option ',
  POSITIONAL: 'unexpected positional argument ',
  SEPARATOR: 'unexpected argument separator "--"',
  MISSING_VALUE: 'missing value for ',
  BOOL_VALUE: 'boolean flag does not take a value: ',
  DUPLICATE: 'duplicate option ',
  INVALID_INT: 'invalid integer value for ',
  NON_EMPTY_HINT: ' (expected a non-empty value not starting with "-")',
});
const VALUE_KIND = Object.freeze({
  STRING: 'string',
  POSITIVE_INT: 'positive-int',
  NON_NEGATIVE_INT: 'non-negative-int',
});
const CANONICAL_DEFAULT_DIRS = Object.freeze({
  admission: path.resolve(NIGHTLY_ADMISSIONS_DIRECTORY),
  observations: path.resolve(NIGHTLY_OBSERVATIONS_DIRECTORY),
  custody: path.resolve(NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY),
});
const ROLE_UID_SPECS = Object.freeze([
  Object.freeze({
    uidKey: 'admissionUid',
    pathKey: 'admissionDirectory',
    defaultKey: 'admission',
    canonicalDir: CANONICAL_DEFAULT_DIRS.admission,
    account: NIGHTLY_ACCOUNTS.admission,
  }),
  Object.freeze({
    uidKey: 'observerUid',
    pathKey: 'observationsDirectory',
    defaultKey: 'observations',
    canonicalDir: CANONICAL_DEFAULT_DIRS.observations,
    account: NIGHTLY_ACCOUNTS.observer,
  }),
  Object.freeze({
    uidKey: 'evidenceUid',
    pathKey: 'custodyDirectory',
    defaultKey: 'custody',
    canonicalDir: CANONICAL_DEFAULT_DIRS.custody,
    account: NIGHTLY_ACCOUNTS.evidence,
  }),
]);

const STATUS_CLI_SPEC = Object.freeze({
  usage:
    'usage: node scripts/solve/nightly-coverage-status.js [--lookback <1..90>] ' +
    '[--since <YYYY-MM-DD>] [--admissions <dir>] [--observations <dir>] [--custody <dir>] ' +
    '[--repo <dir>] [--head <sha>] [--admission-uid <uid>] [--observer-uid <uid>] ' +
    '[--evidence-uid <uid>] [--json] [--help]',
  positionalHint: 'Pass named flags only; see --help for supported options.',
  dryRunHint: NO_VALUE,
  valueFlags: Object.freeze({
    '--since': Object.freeze({key: 'sinceDate', kind: VALUE_KIND.STRING}),
    '--lookback': Object.freeze({key: 'lookbackNights', kind: VALUE_KIND.POSITIVE_INT}),
    '--admissions': Object.freeze({key: 'admissionDirectory', kind: VALUE_KIND.STRING}),
    '--observations': Object.freeze({key: 'observationsDirectory', kind: VALUE_KIND.STRING}),
    '--custody': Object.freeze({key: 'custodyDirectory', kind: VALUE_KIND.STRING}),
    '--repo': Object.freeze({key: 'repoRoot', kind: VALUE_KIND.STRING}),
    '--head': Object.freeze({key: 'headSha', kind: VALUE_KIND.STRING}),
    '--admission-uid': Object.freeze({key: 'admissionUid', kind: VALUE_KIND.NON_NEGATIVE_INT}),
    '--observer-uid': Object.freeze({key: 'observerUid', kind: VALUE_KIND.NON_NEGATIVE_INT}),
    '--evidence-uid': Object.freeze({key: 'evidenceUid', kind: VALUE_KIND.NON_NEGATIVE_INT}),
  }),
});

const CATCHUP_CLI_SPEC = Object.freeze({
  usage:
    'usage: node scripts/lab/nightly-catchup.js [--admissions <dir>] [--observations <dir>] ' +
    '[--locks <dir>] [--approval <file>] [--date <YYYY-MM-DD>] [--json] [--help]',
  positionalHint: 'Pass named flags only; see --help for supported options.',
  dryRunHint:
    'nightly-catchup.js does not support --dry-run; use the read-only status reader instead: ' +
    'node scripts/solve/nightly-coverage-status.js --lookback 7',
  valueFlags: Object.freeze({
    '--admissions': Object.freeze({key: 'directory', kind: VALUE_KIND.STRING}),
    '--observations': Object.freeze({key: 'observationsDirectory', kind: VALUE_KIND.STRING}),
    '--locks': Object.freeze({key: 'lockDirectory', kind: VALUE_KIND.STRING}),
    '--approval': Object.freeze({key: 'approval', kind: VALUE_KIND.STRING}),
    '--date': Object.freeze({key: 'targetDate', kind: VALUE_KIND.STRING}),
  }),
});

const STATUS_HELP_LINES = Object.freeze([
  STATUS_CLI_SPEC.usage,
  '',
  'Read-only nightly coverage status reader across expected Europe/Stockholm nights.',
  'Distinguishes uncommissioned workstations from commissioned controllers with missed nights.',
  '',
  'Options:',
  '  --lookback <N>         Stockholm nights to inspect (1..90, default: 7)',
  '  --since <YYYY-MM-DD>   Start Stockholm date (overrides --lookback)',
  '  --admissions <dir>     Override controller admissions directory',
  '  --observations <dir>   Override controller observations directory',
  '  --custody <dir>        Override evidence custody directory',
  '  --repo <dir>           Git repository root for local proof refs and diff inspection',
  '  --head <sha>           Override target HEAD commit SHA',
  '  --admission-uid <uid>  Override expected owner UID for admission records',
  '  --observer-uid <uid>   Override expected owner UID for observation records',
  '  --evidence-uid <uid>   Override expected owner UID for custody/delivery records',
  '  --json                 Emit machine-readable JSON report',
  '  -h, --help             Show this help and exit 0 without touching disk or git',
]);

const CATCHUP_HELP_LINES = Object.freeze([
  CATCHUP_CLI_SPEC.usage,
  '',
  'Bounded controller catch-up admission entrypoint for the 00:00-06:00 Stockholm window.',
  'Read-only inspection: node scripts/solve/nightly-coverage-status.js --lookback 7',
  '',
  'Options:',
  '  --admissions <dir>     Override controller admissions directory',
  '  --observations <dir>   Override controller observations directory',
  '  --locks <dir>          Override catch-up lock directory',
  '  --approval <file>      Override reviewed-main-sha approval file',
  '  --date <YYYY-MM-DD>    Target Stockholm date (must equal today inside window)',
  '  --json                 Emit machine-readable JSON result',
  '  -h, --help             Show this help and exit 0 without touching disk or locks',
]);

function isValidUid(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Resolve the running process's effective UID (`geteuid` when supported, else `getuid`).
 * @return {number|null}
 */
export function resolveEffectiveUid() {
  const getEuid = Reflect.get(process, GETEUID_PROPERTY);
  if (getEuid instanceof Function) return getEuid.call(process);
  const getUid = Reflect.get(process, GETUID_PROPERTY);
  return getUid instanceof Function ? getUid.call(process) : NO_UID;
}

/**
 * Refuse nightly catch-up mutations unless the running process's effective UID
 * matches the expected admission directory owner UID, preventing privileged or
 * mismatched callers from creating/unlinking locks or hard-linking admission
 * files owned by the wrong account.
 * @param {number} expectedOwnerUid
 * @param {number} [effectiveUid]
 */
export function assertEffectiveAdmissionWriterUid(
  expectedOwnerUid, effectiveUid = resolveEffectiveUid(),
) {
  if (!isValidUid(expectedOwnerUid) || !isValidUid(effectiveUid) ||
      effectiveUid !== expectedOwnerUid) {
    const err = new Error(
      `${WRITER_UID_MISMATCH_CODE}${WRITER_UID_MISMATCH_REQUIRE}${String(expectedOwnerUid)}` +
      `${WRITER_UID_MISMATCH_GOT}${String(effectiveUid)}${WRITER_UID_MISMATCH_SUFFIX}`,
    );
    throw Object.assign(err, {
      code: WRITER_UID_MISMATCH_CODE, expectedOwnerUid, effectiveUid,
    });
  }
}

function defaultLookupServiceAccountUid(accountName) {
  const result = spawnSync(ID_BINARY, [ID_USER_FLAG, accountName], ID_SPAWN_OPTIONS);
  if (result.status !== 0 || typeof result.stdout !== 'string') return NO_UID;
  const trimmed = result.stdout.trim();
  const parsed = NON_NEGATIVE_INT_PATTERN.test(trimmed) ? Number(trimmed) : NaN;
  return isValidUid(parsed) ? parsed : NO_UID;
}

function classifyDirectoryError(error, admissionDirectory) {
  const code = error?.code ?? '';
  if (NO_ENTRY_CODES.has(code)) {
    return {ok: false, state: NIGHTLY_CONTROLLER_STATE.UNCOMMISSIONED_HOST,
      reason: NIGHTLY_CONTROLLER_REASON.DIRECTORY_ABSENT,
      detail: `${ACCESS_TEXT.ABSENT}${admissionDirectory}`};
  }
  const suffix = UNREADABLE_CODES.has(code) ? `${admissionDirectory} (${code})` :
    `${admissionDirectory} (${error?.message ?? code})`;
  return {ok: false, state: NIGHTLY_CONTROLLER_STATE.UNREADABLE,
    reason: NIGHTLY_CONTROLLER_REASON.DIRECTORY_UNREADABLE,
    detail: `${ACCESS_TEXT.UNREADABLE}${suffix}`};
}

function probeAdmissionDirectory(admissionDirectory, statFn, accessFn) {
  let stat;
  try {
    stat = statFn(admissionDirectory);
  } catch (error) {
    return classifyDirectoryError(error, admissionDirectory);
  }
  if (!stat?.isDirectory?.()) {
    return {ok: false, state: NIGHTLY_CONTROLLER_STATE.UNREADABLE,
      reason: NIGHTLY_CONTROLLER_REASON.DIRECTORY_UNREADABLE,
      detail: `${ACCESS_TEXT.NOT_DIR}: ${admissionDirectory}`};
  }
  try {
    accessFn(admissionDirectory, fs.constants.R_OK | fs.constants.X_OK);
  } catch (error) {
    return classifyDirectoryError(error, admissionDirectory);
  }
  return {ok: true};
}

function normalizeDirectoryPath(candidatePath) {
  return typeof candidatePath === 'string' && candidatePath.length > 0 ?
    path.resolve(candidatePath) : candidatePath;
}

function isCanonicalDefaultPath(candidatePath, canonicalDir) {
  return typeof candidatePath === 'string' && candidatePath.length > 0 &&
    path.resolve(candidatePath) === canonicalDir;
}

function resolveEffectiveDirectories(options) {
  const rawAdmission = options.admissionDirectory === undefined ?
    NIGHTLY_ADMISSIONS_DIRECTORY : options.admissionDirectory;
  const rawObservations = options.observationsDirectory === undefined ?
    (options.observationDirectory ?? NIGHTLY_OBSERVATIONS_DIRECTORY) :
    options.observationsDirectory;
  const rawCustody = options.custodyDirectory === undefined ?
    NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY : options.custodyDirectory;
  return {
    admissionDirectory: normalizeDirectoryPath(rawAdmission),
    observationsDirectory: normalizeDirectoryPath(rawObservations),
    custodyDirectory: normalizeDirectoryPath(rawCustody),
  };
}

function resolveSingleRoleUid(spec, dirPath, provided, lookup, callerUid) {
  if (dirPath === null) {
    return {uid: isValidUid(provided) ? provided : NO_UID, usesDefault: false, missing: false};
  }
  const usesDefault = isCanonicalDefaultPath(dirPath, spec.canonicalDir);
  if (isValidUid(provided)) return {uid: provided, usesDefault, missing: false};
  if (!usesDefault) return {uid: callerUid, usesDefault, missing: false};
  const lookedUp = lookup(spec.account);
  return isValidUid(lookedUp) ?
    {uid: lookedUp, usesDefault, missing: false} :
    {uid: NO_UID, usesDefault, missing: true};
}

/**
 * Resolve expected owner UIDs for each nightly controller directory
 * independently from its normalized effective path. Canonical default
 * controller paths resolve their dedicated service-account UID (never
 * falling back to the caller UID); custom fixture paths default to the
 * caller UID unless an explicit UID override is provided.
 * @param {Object} [options]
 * @return {{ok: boolean, resolvedUids: Object, missingAccounts: string[],
 *   defaultPaths: Object, detail: string|null}}
 */
export function resolveNightlyRoleUids(options = {}) {
  const effectivePaths = resolveEffectiveDirectories(options);
  const lookup = options.lookupUid ?? defaultLookupServiceAccountUid;
  const callerUid = process.getuid();
  const resolvedUids = {...NO_UIDS};
  const defaultPaths = {admission: false, observations: false, custody: false};
  const missingAccounts = [];
  for (const spec of ROLE_UID_SPECS) {
    const resolved = resolveSingleRoleUid(
      spec, effectivePaths[spec.pathKey], options[spec.uidKey], lookup, callerUid,
    );
    resolvedUids[spec.uidKey] = resolved.uid;
    defaultPaths[spec.defaultKey] = resolved.usesDefault;
    if (resolved.missing) missingAccounts.push(spec.account);
  }
  const ok = missingAccounts.length === 0;
  return {
    ok,
    resolvedUids,
    missingAccounts,
    defaultPaths,
    detail: ok ? NO_ERROR : `${ACCESS_TEXT.ACCOUNT_MISSING}${missingAccounts.join(COMMA_SPACE)}`,
  };
}

function defaultPathFlags({admissionDirectory, observationsDirectory, custodyDirectory}) {
  return {
    admission: isCanonicalDefaultPath(admissionDirectory, CANONICAL_DEFAULT_DIRS.admission),
    observations: isCanonicalDefaultPath(
      observationsDirectory, CANONICAL_DEFAULT_DIRS.observations,
    ),
    custody: isCanonicalDefaultPath(custodyDirectory, CANONICAL_DEFAULT_DIRS.custody),
  };
}

function buildAccessRecord(base, state, reason, detail, resolvedUids) {
  return {state, reason, detail, ...base, resolvedUids};
}

function resolveInspectDirectories(options) {
  return {
    admissionDirectory: normalizeDirectoryPath(
      options.admissionDirectory ?? NIGHTLY_ADMISSIONS_DIRECTORY,
    ),
    observationsDirectory: normalizeDirectoryPath(
      options.observationsDirectory ?? options.observationDirectory ??
        NIGHTLY_OBSERVATIONS_DIRECTORY,
    ),
    custodyDirectory: normalizeDirectoryPath(
      options.custodyDirectory ?? NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY,
    ),
  };
}

export function inspectNightlyControllerAccess(options = {}) {
  const dirs = resolveInspectDirectories(options);
  const checkCustody = options.checkCustody !== false;
  const defaultPaths = defaultPathFlags(dirs);
  const usingDefaultPaths = defaultPaths.admission && defaultPaths.observations &&
    (!checkCustody || defaultPaths.custody);
  const base = {...dirs, usingDefaultPaths, defaultPaths};
  const probe = probeAdmissionDirectory(
    dirs.admissionDirectory, options.statFn ?? fs.lstatSync, options.accessFn ?? fs.accessSync,
  );
  if (!probe.ok) {
    return buildAccessRecord(base, probe.state, probe.reason, probe.detail, {...NO_UIDS});
  }
  const uidResolution = resolveNightlyRoleUids({
    ...dirs, custodyDirectory: checkCustody ? dirs.custodyDirectory : null,
    admissionUid: options.admissionUid, observerUid: options.observerUid,
    evidenceUid: options.evidenceUid,
    lookupUid: options.lookupUid ?? defaultLookupServiceAccountUid,
  });
  return uidResolution.ok ?
    buildAccessRecord(base, NIGHTLY_CONTROLLER_STATE.COMMISSIONED,
      NIGHTLY_CONTROLLER_REASON.DIRECTORY_PRESENT, ACCESS_TEXT.PRESENT,
      uidResolution.resolvedUids) :
    buildAccessRecord(base, NIGHTLY_CONTROLLER_STATE.UNREADABLE,
      NIGHTLY_CONTROLLER_REASON.ACCOUNT_UNAVAILABLE, uidResolution.detail, {...NO_UIDS});
}

export function applyControllerAccessOptions(options, merged, skipWhenAdmissionProvided = false) {
  const dirs = resolveInspectDirectories(merged);
  const controllerAccess = options.controllerAccess ?? (
    skipWhenAdmissionProvided && merged.admission ? NO_ACCESS : inspectNightlyControllerAccess({
      ...dirs,
      checkCustody: merged.checkCustody,
      admissionUid: options.admissionUid, observerUid: options.observerUid,
      evidenceUid: options.evidenceUid,
      statFn: options.statFn, accessFn: options.accessFn, lookupUid: options.lookupUid,
    }));
  const uids = controllerAccess?.state === NIGHTLY_CONTROLLER_STATE.COMMISSIONED ?
    controllerAccess.resolvedUids :
    resolveNightlyRoleUids({
      admissionDirectory: dirs.admissionDirectory,
      observationsDirectory: dirs.observationsDirectory,
      custodyDirectory: merged.checkCustody === false ? null : dirs.custodyDirectory,
      admissionUid: options.admissionUid, observerUid: options.observerUid,
      evidenceUid: options.evidenceUid, lookupUid: options.lookupUid,
    }).resolvedUids;
  return {
    ...merged,
    ...dirs,
    admissionUid: options.admissionUid ?? uids.admissionUid,
    observerUid: options.observerUid ?? uids.observerUid,
    evidenceUid: options.evidenceUid ?? uids.evidenceUid,
    controllerAccess,
  };
}

function failCli(lines) {
  return {ok: false, error: lines.join(NEWLINE)};
}

function splitOption(token) {
  const equalsIndex = token.indexOf(EQUALS_SIGN);
  return equalsIndex === -1 ? {rawFlag: token, hasEquals: false, inlineValue: NO_VALUE} :
    {rawFlag: token.slice(0, equalsIndex), hasEquals: true,
      inlineValue: token.slice(equalsIndex + 1)};
}

function coerceOptionValue(rawFlag, candidate, kind, usage) {
  if (typeof candidate !== 'string' || candidate.trim().length === 0 ||
      candidate.startsWith(DASH_PREFIX)) {
    return failCli([`${CLI_TEXT.ERROR}${CLI_TEXT.MISSING_VALUE}${rawFlag}${CLI_TEXT.NON_EMPTY_HINT}`,
      usage]);
  }
  if (kind === VALUE_KIND.STRING) return {ok: true, value: candidate};
  const pattern = kind === VALUE_KIND.POSITIVE_INT ?
    POSITIVE_INT_PATTERN : NON_NEGATIVE_INT_PATTERN;
  const numeric = pattern.test(candidate) ? Number(candidate) : NaN;
  if (!Number.isSafeInteger(numeric)) {
    return failCli([`${CLI_TEXT.ERROR}${CLI_TEXT.INVALID_INT}${rawFlag}: ` +
      `${JSON.stringify(candidate)}`, usage]);
  }
  return {ok: true, value: numeric};
}

function parseBoolOption(canonicalFlag, rawFlag, hasEquals, token, state) {
  if (hasEquals) {
    return failCli([`${CLI_TEXT.ERROR}${CLI_TEXT.BOOL_VALUE}${JSON.stringify(token)}`,
      state.spec.usage]);
  }
  if (state.seen.has(canonicalFlag)) {
    return failCli([`${CLI_TEXT.ERROR}${CLI_TEXT.DUPLICATE}${rawFlag}`, state.spec.usage]);
  }
  state.seen.add(canonicalFlag);
  if (canonicalFlag === HELP_LONG_FLAG) state.help = true;
  else state.json = true;
  return NO_ERROR;
}

function parseValueOption(rawFlag, hasEquals, inlineValue, argv, index, state) {
  if (state.seen.has(rawFlag)) {
    return {error: failCli([`${CLI_TEXT.ERROR}${CLI_TEXT.DUPLICATE}${rawFlag}`, state.spec.usage]),
      nextIndex: index};
  }
  const rawValue = hasEquals ? inlineValue :
    (index + 1 < argv.length ? argv[index + 1] : NO_VALUE);
  const flagSpec = state.spec.valueFlags[rawFlag];
  const checked = coerceOptionValue(rawFlag, rawValue, flagSpec.kind, state.spec.usage);
  if (!checked.ok) return {error: checked, nextIndex: index};
  state.seen.add(rawFlag);
  state.options[flagSpec.key] = checked.value;
  return {error: NO_ERROR, nextIndex: hasEquals ? index : index + 1};
}

function formatUnknownOption(rawFlag, spec) {
  const lines = [`${CLI_TEXT.ERROR}${CLI_TEXT.UNKNOWN}${JSON.stringify(rawFlag)}`];
  if (rawFlag === DRY_RUN_FLAG && spec.dryRunHint) lines.push(`${CLI_TEXT.HINT}${spec.dryRunHint}`);
  lines.push(spec.usage);
  return failCli(lines);
}

function parseOptionStep(token, argv, index, state) {
  const {rawFlag, hasEquals, inlineValue} = splitOption(token);
  if (rawFlag === HELP_LONG_FLAG || rawFlag === HELP_SHORT_FLAG) {
    return {error: parseBoolOption(HELP_LONG_FLAG, rawFlag, hasEquals, token, state),
      nextIndex: index};
  }
  if (rawFlag === JSON_FLAG) {
    return {error: parseBoolOption(JSON_FLAG, rawFlag, hasEquals, token, state), nextIndex: index};
  }
  if (Object.hasOwn(state.spec.valueFlags, rawFlag)) {
    return parseValueOption(rawFlag, hasEquals, inlineValue, argv, index, state);
  }
  return {error: formatUnknownOption(rawFlag, state.spec), nextIndex: index};
}

function parseStrictNightlyArgs(argv, spec) {
  const state = {seen: new Set(), help: false, json: false, options: {}, spec};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const isPositional = typeof token !== 'string' || token.length === 0 ||
      token === DASH_PREFIX || token === DOUBLE_DASH || !token.startsWith(DASH_PREFIX);
    if (isPositional) {
      const display = token === DOUBLE_DASH && index + 1 < argv.length ? argv[index + 1] : token;
      const detail = display === DOUBLE_DASH ? `${CLI_TEXT.ERROR}${CLI_TEXT.SEPARATOR}` :
        `${CLI_TEXT.ERROR}${CLI_TEXT.POSITIONAL}${JSON.stringify(display)}`;
      return failCli([detail, `${CLI_TEXT.HINT}${spec.positionalHint}`, spec.usage]);
    }
    const step = parseOptionStep(token, argv, index, state);
    if (step.error) return step.error;
    index = step.nextIndex;
  }
  return {ok: true, help: state.help, json: state.json, options: state.options};
}

export function parseNightlyCoverageStatusArgs(argv = []) {
  return parseStrictNightlyArgs(argv, STATUS_CLI_SPEC);
}

export function formatNightlyCoverageStatusHelp() {
  return STATUS_HELP_LINES.join(NEWLINE) + NEWLINE;
}

export function parseNightlyCatchUpArgs(argv = []) {
  return parseStrictNightlyArgs(argv, CATCHUP_CLI_SPEC);
}

export function formatNightlyCatchUpHelp() {
  return CATCHUP_HELP_LINES.join(NEWLINE) + NEWLINE;
}
