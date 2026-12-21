// Pure, side-effect-free CLI argument validation and help text for change
// selection, push-gate change proof, and fast static entrypoints.
//
// Validates process.argv BEFORE any git invocation, range resolution,
// proof-scope mutation, predecessor extraction, or test dispatch so misspelled
// preview switches (such as --dry-run or --plan) fail closed with zero side
// effects and point directly to the real no-execution preview commands.

import {
  RESOURCE_CLASS_CPU_HEAVY,
  RESOURCE_CLASS_EXCLUSIVE,
  RESOURCE_CLASS_EXTERNAL_TOOLCHAIN,
  RESOURCE_CLASS_ORDINARY,
} from './test-resource-classification-constants.js';

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayJoin = Function.call.bind(Array.prototype.join);
const objectHasOwn = Object.hasOwn;
const regExpTest = Function.call.bind(RegExp.prototype.test);
const stringIndexOf = Function.call.bind(String.prototype.indexOf);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringToLowerCase = Function.call.bind(String.prototype.toLowerCase);
const stringTrim = Function.call.bind(String.prototype.trim);

const NEWLINE = '\n';
const DASH_PREFIX = '-';
const DOUBLE_DASH = '--';
const EQUALS_SIGN = '=';
const HELP_LONG_FLAG = '--help';
const HELP_SHORT_FLAG = '-h';
const HELP_KEY = 'help';
const BASE_FLAG = '--base';
const HEAD_FLAG = '--head';
const EXPLAIN_FLAG = '--explain';
const LIST_FLAG = '--list';
const PLAN_SUMMARY_FLAG = '--plan-summary';
const PLAN_JSON_FLAG = '--plan-json';
const NO_VALUE = null;
const PREVIEW_KEYWORD_PATTERN = /dry|plan|preview|explain|list|summary|json/iu;
const ERROR_PREFIX = 'error: ';
const UNKNOWN_FLAG_LABEL = 'unknown option ';
const POSITIONAL_ARG_LABEL = 'unexpected positional argument ';
const BARE_SEPARATOR_LABEL = 'unexpected argument separator "--"';
const MISSING_VALUE_LABEL = 'missing value for ';
const BOOLEAN_VALUE_LABEL = 'boolean flag does not take a value: ';
const DUPLICATE_FLAG_LABEL = 'duplicate option ';
const CONFLICT_LABEL = 'conflicting options: ';
const CONFLICT_JOINER = ' cannot be combined with ';
const NON_EMPTY_NON_FLAG_HINT = ' (expected a non-empty value not starting with "-")';
const HINT_PREFIX = 'hint: ';
const LANES_UNAVAILABLE_LABEL = 'unavailable';
const UNSUPPORTED_WRAPPER_FLAG_LABEL = 'unsupported option for wrapper ';
const UNKNOWN_WORKFLOW_MODE_LABEL = 'unknown check workflow mode ';
const WORKFLOW_MODE_HINT = ' (expected "developer" or "daily")';
const CHECK_WORKFLOW_USAGE =
  'usage: node scripts/checks/run-check-workflow.js <developer|daily> [--base <sha>] [--help]';

const CHECK_WORKFLOW_MODE = Object.freeze({
  DEVELOPER: 'developer',
  DAILY: 'daily',
});

const CLI_ENTRYPOINT = Object.freeze({
  SELECT_CHANGE_TESTS: 'select-change-tests',
  PUSH_GATE_CHANGE_PROOF: 'push-gate-change-proof',
  CHECK_DEVELOPER: CHECK_WORKFLOW_MODE.DEVELOPER,
  CHECK_DAILY: CHECK_WORKFLOW_MODE.DAILY,
});

const TRUTHY_ENV_FLAGS = Object.freeze(['true', '1', 'yes', 'on']);
const FALSY_ENV_FLAGS = Object.freeze(['false', '0', 'no', 'off']);
const NPM_DEFAULT_HEADING = 'npm';
const NPM_CONFIG_PARSEABLE_ENV = 'npm_config_parseable';
const NPM_CONFIG_LONG_ENV = 'npm_config_long';
const NPM_CONFIG_ALL_ENV = 'npm_config_all';
const NPM_CONFIG_HEADING_ENV = 'npm_config_heading';
const UNKNOWN_ENTRYPOINT_LABEL = 'unknown CLI entrypoint ';

const NPM_STRIPPED_BOOLEAN_SIGNALS = Object.freeze([
  Object.freeze({envKey: 'npm_config_dry_run', flag: '--dry-run'}),
  Object.freeze({envKey: 'npm_config_preview', flag: '--preview'}),
  Object.freeze({envKey: 'npm_config_explain', flag: EXPLAIN_FLAG}),
  Object.freeze({envKey: 'npm_config_list', flag: LIST_FLAG}),
  Object.freeze({envKey: 'npm_config_plan_summary', flag: PLAN_SUMMARY_FLAG}),
  Object.freeze({envKey: 'npm_config_plan_json', flag: PLAN_JSON_FLAG}),
  Object.freeze({envKey: 'npm_config_help', flag: HELP_LONG_FLAG}),
]);

const NPM_STRIPPED_VALUE_SIGNALS = Object.freeze([
  Object.freeze({envKey: 'npm_config_plan', flag: '--plan'}),
  Object.freeze({envKey: 'npm_config_base', flag: BASE_FLAG}),
  Object.freeze({envKey: 'npm_config_head', flag: HEAD_FLAG}),
]);

const NPM_STRIPPED_PLAN_COMBO_SIGNAL = Object.freeze({
  envKey: 'npm_config_parseable+npm_config_long+npm_config_all',
  flag: '--plan',
});

const NPM_STRIPPED_HEADING_SIGNAL = Object.freeze({
  envKey: NPM_CONFIG_HEADING_ENV,
  flag: HEAD_FLAG,
});

const SELECT_CHANGE_TESTS_SPEC = Object.freeze({
  usage:
    'usage: node scripts/select-change-tests.js [--base <sha>] [--head <sha>] ' +
    '[--explain | --list] [--help]',
  positionalHint:
    'To run explicit test files, use: npm run test:file -- <file...>',
  previewHint:
    'Valid no-execution preview flags here: --explain, --list. ' +
    'For the effective daily gate preview (no tests), run: npm run test:plan ' +
    '(node scripts/checks/push-gate-change-proof.js --plan-summary)',
  valueFlags: Object.freeze({
    [BASE_FLAG]: 'base',
    [HEAD_FLAG]: 'head',
  }),
  booleanFlags: Object.freeze({
    [EXPLAIN_FLAG]: 'explain',
    [LIST_FLAG]: 'list',
  }),
  mutuallyExclusive: Object.freeze([
    Object.freeze([EXPLAIN_FLAG, LIST_FLAG]),
  ]),
  defaults: Object.freeze({
    help: false,
    base: NO_VALUE,
    head: NO_VALUE,
    explain: false,
    list: false,
  }),
});

const PUSH_GATE_CHANGE_PROOF_SPEC = Object.freeze({
  usage:
    'usage: node scripts/checks/push-gate-change-proof.js [--base <sha>] ' +
    '[--plan-summary | --plan-json | --explain] [--help]',
  positionalHint:
    'Pass no positional arguments; use --base <sha> or LAGRANGE_CHECK_BASE=<sha> ' +
    'to choose the proof range.',
  previewHint:
    'Valid no-execution preview flags: --plan-summary (npm run test:plan), ' +
    '--plan-json (npm run test:plan:json), or --explain.',
  valueFlags: Object.freeze({
    [BASE_FLAG]: 'base',
  }),
  booleanFlags: Object.freeze({
    [PLAN_SUMMARY_FLAG]: 'planSummary',
    [PLAN_JSON_FLAG]: 'planJson',
    [EXPLAIN_FLAG]: 'explain',
  }),
  mutuallyExclusive: Object.freeze([
    Object.freeze([PLAN_SUMMARY_FLAG, PLAN_JSON_FLAG]),
    Object.freeze([PLAN_SUMMARY_FLAG, EXPLAIN_FLAG]),
    Object.freeze([PLAN_JSON_FLAG, EXPLAIN_FLAG]),
  ]),
  defaults: Object.freeze({
    help: false,
    base: NO_VALUE,
    planSummary: false,
    planJson: false,
    explain: false,
  }),
});

const CHECK_FAST_STATIC_SPEC = Object.freeze({
  usage: 'usage: node scripts/check-fast-static.js [--base <sha>] [--explain] [--help]',
  positionalHint:
    'Pass no positional arguments; use --base <sha> or LAGRANGE_CHECK_BASE=<sha> ' +
    'to choose the proof range.',
  previewHint:
    'Valid flags here: --base <sha>, --explain (prints per-check timing after running), ' +
    '--help. For the effective daily test-gate preview (no tests), run: npm run test:plan ' +
    '(node scripts/checks/push-gate-change-proof.js --plan-summary)',
  valueFlags: Object.freeze({
    [BASE_FLAG]: 'base',
  }),
  booleanFlags: Object.freeze({
    [EXPLAIN_FLAG]: 'explain',
  }),
  mutuallyExclusive: Object.freeze([]),
  defaults: Object.freeze({
    help: false,
    base: NO_VALUE,
    explain: false,
  }),
});

const CHECK_DEVELOPER_WORKFLOW_SPEC = Object.freeze({
  usage:
    'usage: npm run check [-- --base <sha>] [-- --help] ' +
    '(node scripts/checks/run-check-workflow.js developer [--base <sha>] [--help])',
  positionalHint:
    'Pass no positional arguments; use -- --base <sha> or LAGRANGE_CHECK_BASE=<sha> ' +
    'to choose one shared proof base, or npm run test:file -- <file...> to run specific tests.',
  previewHint:
    'npm run check executes fast static checks then developer tests and has no preview mode. ' +
    'For read-only previews (no tests), run: npm test -- --explain, npm test -- --list, ' +
    'npm run test:plan, or npm run test:plan:json',
  valueFlags: Object.freeze({
    [BASE_FLAG]: 'base',
  }),
  booleanFlags: Object.freeze({}),
  refusedFlags: Object.freeze({
    [EXPLAIN_FLAG]:
      'npm run check is a two-phase execution wrapper and does not accept --explain. ' +
      'Run read-only developer selection with: npm test -- --explain ' +
      '(or static timing with: node scripts/check-fast-static.js --explain).',
    [LIST_FLAG]:
      'npm run check is a two-phase execution wrapper and does not accept --list. ' +
      'Run read-only developer test listing with: npm test -- --list.',
    [HEAD_FLAG]:
      'npm run check pins both phases to one shared base against the working tree and does not accept --head. ' +
      'For explicit head selection, run: npm test -- --base <sha> --head <sha> [--explain | --list].',
    [PLAN_SUMMARY_FLAG]:
      'npm run check is a two-phase execution wrapper and does not accept --plan-summary. ' +
      'For the read-only daily gate preview (no tests), run: npm run test:plan.',
    [PLAN_JSON_FLAG]:
      'npm run check is a two-phase execution wrapper and does not accept --plan-json. ' +
      'For the machine-readable daily gate preview (no tests), run: npm run test:plan:json.',
  }),
  mutuallyExclusive: Object.freeze([]),
  defaults: Object.freeze({
    help: false,
    base: NO_VALUE,
  }),
});

const CHECK_DAILY_WORKFLOW_SPEC = Object.freeze({
  usage:
    'usage: npm run check:daily [-- --base <sha>] [-- --help] ' +
    '(node scripts/checks/run-check-workflow.js daily [--base <sha>] [--help])',
  positionalHint:
    'Pass no positional arguments; use -- --base <sha> or LAGRANGE_CHECK_BASE=<sha> ' +
    'to choose one shared proof base.',
  previewHint:
    'npm run check:daily executes fast static checks then the Tier 1 daily gate and has no preview mode. ' +
    'For read-only previews (no tests), run: npm run test:plan, npm run test:plan:json, ' +
    'or node scripts/checks/push-gate-change-proof.js --explain',
  valueFlags: Object.freeze({
    [BASE_FLAG]: 'base',
  }),
  booleanFlags: Object.freeze({}),
  refusedFlags: Object.freeze({
    [PLAN_SUMMARY_FLAG]:
      'npm run check:daily is a two-phase execution wrapper and does not accept --plan-summary. ' +
      'For the read-only daily gate preview (no tests), run: npm run test:plan.',
    [PLAN_JSON_FLAG]:
      'npm run check:daily is a two-phase execution wrapper and does not accept --plan-json. ' +
      'For the machine-readable daily gate preview (no tests), run: npm run test:plan:json.',
    [EXPLAIN_FLAG]:
      'npm run check:daily is a two-phase execution wrapper and does not accept --explain. ' +
      'Run the read-only daily gate explanation with: ' +
      'node scripts/checks/push-gate-change-proof.js --explain (or npm run test:plan).',
    [LIST_FLAG]:
      'npm run check:daily is the daily gate wrapper and does not accept --list. ' +
      'For developer test listing, run: npm test -- --list. ' +
      'For the read-only daily gate preview, run: npm run test:plan.',
    [HEAD_FLAG]:
      'npm run check:daily pins both phases to one shared base against the working tree and does not accept --head. ' +
      'For developer selection with --head, run: npm test -- --base <sha> --head <sha> [--explain | --list].',
  }),
  mutuallyExclusive: Object.freeze([]),
  defaults: Object.freeze({
    help: false,
    base: NO_VALUE,
  }),
});

const CHECK_WORKFLOW_SPECS = Object.freeze({
  [CHECK_WORKFLOW_MODE.DEVELOPER]: CHECK_DEVELOPER_WORKFLOW_SPEC,
  [CHECK_WORKFLOW_MODE.DAILY]: CHECK_DAILY_WORKFLOW_SPEC,
});

const NPM_CONFIG_ENTRYPOINT_GUIDANCE = Object.freeze({
  [CLI_ENTRYPOINT.CHECK_DEVELOPER]: Object.freeze({
    command: 'npm run check',
    previewHint:
      'Pass flags after "--" so npm forwards them (for example: npm run check -- --base <sha>). ' +
      'For read-only previews (no tests), run: npm test -- --explain, npm test -- --list, ' +
      'or npm run test:plan.',
    usage: CHECK_DEVELOPER_WORKFLOW_SPEC.usage,
  }),
  [CLI_ENTRYPOINT.CHECK_DAILY]: Object.freeze({
    command: 'npm run check:daily',
    previewHint:
      'Pass flags after "--" so npm forwards them (for example: npm run check:daily -- --base <sha>). ' +
      'For read-only daily gate previews (no tests), run: npm run test:plan or npm run test:plan:json.',
    usage: CHECK_DAILY_WORKFLOW_SPEC.usage,
  }),
  [CLI_ENTRYPOINT.SELECT_CHANGE_TESTS]: Object.freeze({
    command: 'npm test',
    previewHint:
      'Pass flags after "--" so npm forwards them (for example: npm test -- --explain, ' +
      'npm test -- --list, or npm test -- --base <sha> --explain). ' +
      'For the effective daily gate preview (no tests), run: npm run test:plan.',
    usage: SELECT_CHANGE_TESTS_SPEC.usage,
  }),
  [CLI_ENTRYPOINT.PUSH_GATE_CHANGE_PROOF]: Object.freeze({
    command: 'npm run test:plan / push-gate-change-proof.js',
    previewHint:
      'Pass flags after "--" so npm forwards them (for example: npm run test:plan -- --base <sha>, ' +
      'npm run test:plan:json -- --base <sha>, or ' +
      'node scripts/checks/push-gate-change-proof.js --base <sha> --explain).',
    usage: PUSH_GATE_CHANGE_PROOF_SPEC.usage,
  }),
});

const SELECT_CHANGE_TESTS_HELP_LINES = Object.freeze([
  SELECT_CHANGE_TESTS_SPEC.usage,
  '',
  'Developer change-proof selector (`npm test`): runs the safety spine plus tests',
  'selected for the resolved git range and working tree. Distinct from the effective',
  'daily gate preview (`npm run test:plan` / `push-gate-change-proof.js --plan-summary`).',
  '',
  'Options:',
  '  --base <sha>   Base revision for the committed diff (default: LAGRANGE_CHECK_BASE or origin/main)',
  '  --head <sha>   Head revision for the committed diff (default: HEAD)',
  '  --explain      Print the selection breakdown without running tests (mutually exclusive with --list)',
  '  --list         Print selected test file paths without running tests (mutually exclusive with --explain)',
  '  -h, --help     Show this help and exit 0 without running git or tests',
  '',
  'Note: when invoking via `npm test`, put `--` before options (e.g. `npm test -- --explain`,',
  '`npm test -- --base <sha> --explain`); npm consumes options before `--` and silently drops',
  'unknown options that child scripts cannot see.',
  '',
  'Related commands:',
  '  npm run test:file -- <file...>   Run specific test files through the classified runner',
  '  npm run test:plan                Preview the effective daily push gate (no tests)',
  '  npm run test:plan:json           Emit the effective daily push gate plan as JSON (no tests)',
]);

const PUSH_GATE_CHANGE_PROOF_HELP_LINES = Object.freeze([
  PUSH_GATE_CHANGE_PROOF_SPEC.usage,
  '',
  'Effective Tier 1 daily push gate (`npm run test:plan` for read-only preview).',
  'Distinct from developer selection (`npm test` / `scripts/select-change-tests.js`).',
  '',
  'Options:',
  '  --base <sha>    Base revision for the proof range (overrides LAGRANGE_CHECK_BASE and origin/main)',
  '  --plan-summary  Print human-readable effective gate preview without running tests (npm run test:plan)',
  '  --plan-json     Print machine-readable effective gate plan as JSON without running tests (npm run test:plan:json)',
  '  --explain       Print the effective push-gate decision, route, lanes, and refusals without running tests (exits 1 if refused)',
  '  -h, --help      Show this help and exit 0 without running git or tests',
  '',
  'Note: when invoking via `npm run test:plan` or `npm run test:plan:json`, put `--` before',
  'options (e.g. `npm run test:plan -- --base <sha>`); npm consumes options before `--` and',
  'silently drops unknown options that child scripts cannot see.',
  '',
  'Environment:',
  '  LAGRANGE_CHECK_BASE=<sha>      Default base revision when --base is omitted',
  '  LAGRANGE_PUSH_FULL_CORPUS=1    Add full-corpus execution alongside the daily proof',
  '  LAGRANGE_PLACEMENT=<mode>      Requested placement mode (default: auto; actual per-batch placement is decided at dispatch)',
]);

const CHECK_FAST_STATIC_HELP_LINES = Object.freeze([
  CHECK_FAST_STATIC_SPEC.usage,
  '',
  'Read-only fast static verification layer for ordinary development (`npm run check`).',
  '',
  'Options:',
  '  --base <sha>  Base revision for changed-path static checks (overrides LAGRANGE_CHECK_BASE)',
  '  --explain     Print per-check timing breakdown after static checks finish',
  '  -h, --help    Show this help and exit 0 without running git or static checks',
  '',
  'Related commands:',
  '  npm run test:plan  Preview the effective daily test gate without running tests',
]);

const CHECK_DEVELOPER_WORKFLOW_HELP_LINES = Object.freeze([
  CHECK_DEVELOPER_WORKFLOW_SPEC.usage,
  '',
  'Two-phase developer check (`npm run check`): runs fast static checks then developer',
  'change-proof selection (`select-change-tests.js`) against one shared base.',
  'Distinct from the Tier 1 daily gate (`npm run check:daily` / `npm run test:plan`).',
  '',
  'Options:',
  '  --base <sha>  Shared base revision for both fast static checks and developer tests',
  '  -h, --help    Show this help and exit 0 without running git, static checks, or tests',
  '',
  'Note: put `--` before options when invoking via npm (e.g. `npm run check -- --base <sha>`);',
  'npm consumes options before `--` and silently drops unknown options that child scripts cannot see.',
  '',
  'Read-only previews (no tests):',
  '  npm test -- --explain   Explain developer selection for the current change',
  '  npm test -- --list      List developer-selected test file paths',
  '  npm run test:plan       Preview the effective Tier 1 daily push gate',
  '  npm run test:plan:json  Emit the effective Tier 1 daily push gate plan as JSON',
]);

const CHECK_DAILY_WORKFLOW_HELP_LINES = Object.freeze([
  CHECK_DAILY_WORKFLOW_SPEC.usage,
  '',
  'Two-phase Tier 1 daily gate (`npm run check:daily`): runs fast static checks then',
  'the push-gate change proof (`push-gate-change-proof.js`) against one shared base.',
  'Distinct from developer selection (`npm run check` / `npm test`).',
  '',
  'Options:',
  '  --base <sha>  Shared base revision for both fast static checks and the daily gate',
  '  -h, --help    Show this help and exit 0 without running git, static checks, or tests',
  '',
  'Note: put `--` before options when invoking via npm (e.g. `npm run check:daily -- --base <sha>`);',
  'npm consumes options before `--` and silently drops unknown options that child scripts cannot see.',
  '',
  'Read-only previews (no tests):',
  '  npm run test:plan                                        Preview the effective daily push gate',
  '  npm run test:plan:json                                   Emit the effective daily push gate plan as JSON',
  '  node scripts/checks/push-gate-change-proof.js --explain  Explain the effective daily gate decision',
]);

const CHECK_WORKFLOW_HELP_LINES = Object.freeze({
  [CHECK_WORKFLOW_MODE.DEVELOPER]: CHECK_DEVELOPER_WORKFLOW_HELP_LINES,
  [CHECK_WORKFLOW_MODE.DAILY]: CHECK_DAILY_WORKFLOW_HELP_LINES,
});

function formatError(lines) {
  return arrayJoin(lines, NEWLINE);
}

function fail(lines) {
  return {ok: false, error: formatError(lines)};
}

function isHelpFlag(flag) {
  return flag === HELP_LONG_FLAG || flag === HELP_SHORT_FLAG;
}

function isValidOptionValue(candidate) {
  return typeof candidate === 'string' &&
    stringTrim(candidate).length > 0 &&
    !stringStartsWith(candidate, DASH_PREFIX);
}

function formatPositionalFailure(token, spec) {
  const detail = token === DOUBLE_DASH ?
    `${ERROR_PREFIX}${BARE_SEPARATOR_LABEL}` :
    `${ERROR_PREFIX}${POSITIONAL_ARG_LABEL}${JSON.stringify(token)}`;
  return fail([detail, `${HINT_PREFIX}${spec.positionalHint}`, spec.usage]);
}

function formatUnknownFlagFailure(rawFlag, spec) {
  if (spec.refusedFlags && objectHasOwn(spec.refusedFlags, rawFlag)) {
    return fail([
      `${ERROR_PREFIX}${UNSUPPORTED_WRAPPER_FLAG_LABEL}${JSON.stringify(rawFlag)}`,
      `${HINT_PREFIX}${spec.refusedFlags[rawFlag]}`,
      spec.usage,
    ]);
  }
  const lines = [`${ERROR_PREFIX}${UNKNOWN_FLAG_LABEL}${JSON.stringify(rawFlag)}`];
  if (regExpTest(PREVIEW_KEYWORD_PATTERN, rawFlag)) {
    lines.push(`${HINT_PREFIX}${spec.previewHint}`);
  }
  lines.push(spec.usage);
  return fail(lines);
}

function splitOptionToken(token) {
  const equalsIndex = stringIndexOf(token, EQUALS_SIGN);
  if (equalsIndex === -1) return {rawFlag: token, hasEquals: false, inlineValue: NO_VALUE};
  return {
    rawFlag: stringSlice(token, 0, equalsIndex),
    hasEquals: true,
    inlineValue: stringSlice(token, equalsIndex + 1),
  };
}

function handleBooleanOption(canonicalFlag, rawFlag, hasEquals, token, targetKey, state) {
  if (hasEquals) {
    return fail([`${ERROR_PREFIX}${BOOLEAN_VALUE_LABEL}${JSON.stringify(token)}`, state.spec.usage]);
  }
  if (state.seen.has(canonicalFlag)) {
    return fail([`${ERROR_PREFIX}${DUPLICATE_FLAG_LABEL}${rawFlag}`, state.spec.usage]);
  }
  state.seen.add(canonicalFlag);
  state.values[targetKey] = true;
  return null;
}

function handleValueOption(rawFlag, hasEquals, inlineValue, argv, index, state) {
  if (state.seen.has(rawFlag)) {
    return {
      error: fail([`${ERROR_PREFIX}${DUPLICATE_FLAG_LABEL}${rawFlag}`, state.spec.usage]),
      nextIndex: index,
    };
  }
  const hasNext = index + 1 < argv.length;
  const candidate = hasEquals ? inlineValue : (hasNext ? argv[index + 1] : NO_VALUE);
  if (!isValidOptionValue(candidate)) {
    return {
      error: fail([
        `${ERROR_PREFIX}${MISSING_VALUE_LABEL}${rawFlag}${NON_EMPTY_NON_FLAG_HINT}`,
        state.spec.usage,
      ]),
      nextIndex: index,
    };
  }
  state.seen.add(rawFlag);
  state.values[state.spec.valueFlags[rawFlag]] = candidate;
  return {error: null, nextIndex: hasEquals ? index : index + 1};
}

function checkMutuallyExclusive(seen, spec) {
  for (let index = 0; index < spec.mutuallyExclusive.length; index += 1) {
    const pair = spec.mutuallyExclusive[index];
    if (seen.has(pair[0]) && seen.has(pair[1])) {
      return fail([
        `${ERROR_PREFIX}${CONFLICT_LABEL}${pair[0]}${CONFLICT_JOINER}${pair[1]}`,
        spec.usage,
      ]);
    }
  }
  return null;
}

function parseOptionToken(token, argv, index, state) {
  const {rawFlag, hasEquals, inlineValue} = splitOptionToken(token);
  if (isHelpFlag(rawFlag)) {
    const error = handleBooleanOption(HELP_LONG_FLAG, rawFlag, hasEquals, token, HELP_KEY, state);
    return {error, nextIndex: index};
  }
  if (objectHasOwn(state.spec.booleanFlags, rawFlag)) {
    const key = state.spec.booleanFlags[rawFlag];
    const error = handleBooleanOption(rawFlag, rawFlag, hasEquals, token, key, state);
    return {error, nextIndex: index};
  }
  if (objectHasOwn(state.spec.valueFlags, rawFlag)) {
    return handleValueOption(rawFlag, hasEquals, inlineValue, argv, index, state);
  }
  return {error: formatUnknownFlagFailure(rawFlag, state.spec), nextIndex: index};
}

function parseStrictCliArgs(argv, spec) {
  const state = {seen: new Set(), values: {...spec.defaults}, spec};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const isPositional = typeof token !== 'string' || token.length === 0 ||
      token === DASH_PREFIX || token === DOUBLE_DASH || !stringStartsWith(token, DASH_PREFIX);
    if (isPositional) {
      const displayToken = token === DOUBLE_DASH && index + 1 < argv.length ?
        argv[index + 1] : token;
      return formatPositionalFailure(displayToken, spec);
    }
    const step = parseOptionToken(token, argv, index, state);
    if (step.error) return step.error;
    index = step.nextIndex;
  }
  const conflict = checkMutuallyExclusive(state.seen, spec);
  if (conflict) return conflict;
  return {ok: true, ...state.values};
}

function ownEnvValue(env, key) {
  if (!env || typeof env !== 'object' || !objectHasOwn(env, key)) return undefined;
  return env[key];
}

function isNonEmptyEnvString(value) {
  return typeof value === 'string' && stringTrim(value).length > 0;
}

function isTruthyEnvFlag(value) {
  return typeof value === 'string' &&
    arrayIncludes(TRUTHY_ENV_FLAGS, stringToLowerCase(stringTrim(value)));
}

function isActiveNpmFlag(value) {
  if (!isNonEmptyEnvString(value)) return false;
  return !arrayIncludes(FALSY_ENV_FLAGS, stringToLowerCase(stringTrim(value)));
}

function findStrippedNpmConfigSignal(env) {
  for (let index = 0; index < NPM_STRIPPED_BOOLEAN_SIGNALS.length; index += 1) {
    const entry = NPM_STRIPPED_BOOLEAN_SIGNALS[index];
    if (isActiveNpmFlag(ownEnvValue(env, entry.envKey))) return entry;
  }
  for (let index = 0; index < NPM_STRIPPED_VALUE_SIGNALS.length; index += 1) {
    const entry = NPM_STRIPPED_VALUE_SIGNALS[index];
    if (isNonEmptyEnvString(ownEnvValue(env, entry.envKey))) return entry;
  }
  if (isTruthyEnvFlag(ownEnvValue(env, NPM_CONFIG_PARSEABLE_ENV)) &&
      isTruthyEnvFlag(ownEnvValue(env, NPM_CONFIG_LONG_ENV)) &&
      isTruthyEnvFlag(ownEnvValue(env, NPM_CONFIG_ALL_ENV))) {
    return NPM_STRIPPED_PLAN_COMBO_SIGNAL;
  }
  const heading = ownEnvValue(env, NPM_CONFIG_HEADING_ENV);
  if (isNonEmptyEnvString(heading) && stringTrim(heading) !== NPM_DEFAULT_HEADING) {
    return NPM_STRIPPED_HEADING_SIGNAL;
  }
  return null;
}

export function validateNpmConfigEnv(entrypoint, env = {}) {
  if (typeof entrypoint !== 'string' ||
      !objectHasOwn(NPM_CONFIG_ENTRYPOINT_GUIDANCE, entrypoint)) {
    return fail([`${ERROR_PREFIX}${UNKNOWN_ENTRYPOINT_LABEL}${JSON.stringify(entrypoint ?? null)}`]);
  }
  const stripped = findStrippedNpmConfigSignal(env);
  if (stripped === null) return {ok: true};
  const guidance = NPM_CONFIG_ENTRYPOINT_GUIDANCE[entrypoint];
  return fail([
    `${ERROR_PREFIX}${stripped.envKey} (${stripped.flag}) is refused: ` +
      `npm consumed ${stripped.flag} before "--" instead of forwarding it to ${guidance.command}`,
    `${HINT_PREFIX}${guidance.previewHint}`,
    guidance.usage,
  ]);
}

export function parseSelectChangeTestsArgs(argv = []) {
  return parseStrictCliArgs(argv, SELECT_CHANGE_TESTS_SPEC);
}

export function parsePushGateChangeProofArgs(argv = []) {
  return parseStrictCliArgs(argv, PUSH_GATE_CHANGE_PROOF_SPEC);
}

export function parseCheckFastStaticArgs(argv = []) {
  return parseStrictCliArgs(argv, CHECK_FAST_STATIC_SPEC);
}

export function parseCheckWorkflowArgs(mode, argv = []) {
  if (typeof mode !== 'string' || !objectHasOwn(CHECK_WORKFLOW_SPECS, mode)) {
    return fail([
      `${ERROR_PREFIX}${UNKNOWN_WORKFLOW_MODE_LABEL}${JSON.stringify(mode ?? null)}${WORKFLOW_MODE_HINT}`,
      CHECK_WORKFLOW_USAGE,
    ]);
  }
  const parsed = parseStrictCliArgs(argv, CHECK_WORKFLOW_SPECS[mode]);
  if (!parsed.ok) return parsed;
  return {...parsed, mode};
}

export function formatSelectChangeTestsHelp() {
  return arrayJoin(SELECT_CHANGE_TESTS_HELP_LINES, NEWLINE) + NEWLINE;
}

export function formatPushGateChangeProofHelp() {
  return arrayJoin(PUSH_GATE_CHANGE_PROOF_HELP_LINES, NEWLINE) + NEWLINE;
}

export function formatCheckFastStaticHelp() {
  return arrayJoin(CHECK_FAST_STATIC_HELP_LINES, NEWLINE) + NEWLINE;
}

export function formatCheckWorkflowHelp(mode) {
  const lines = objectHasOwn(CHECK_WORKFLOW_HELP_LINES, mode) ?
    CHECK_WORKFLOW_HELP_LINES[mode] :
    [CHECK_WORKFLOW_USAGE];
  return arrayJoin(lines, NEWLINE) + NEWLINE;
}

export function formatResourceLaneSummary(testPaths, resourceClasses) {
  if (!resourceClasses || typeof resourceClasses !== 'object') {
    return LANES_UNAVAILABLE_LABEL;
  }
  const counts = {
    [RESOURCE_CLASS_ORDINARY]: 0,
    [RESOURCE_CLASS_CPU_HEAVY]: 0,
    [RESOURCE_CLASS_EXTERNAL_TOOLCHAIN]: 0,
    [RESOURCE_CLASS_EXCLUSIVE]: 0,
  };
  for (let index = 0; index < testPaths.length; index += 1) {
    const file = testPaths[index];
    const resourceClass = objectHasOwn(resourceClasses, file) ?
      resourceClasses[file] : RESOURCE_CLASS_ORDINARY;
    if (objectHasOwn(counts, resourceClass)) counts[resourceClass] += 1;
  }
  return `${RESOURCE_CLASS_EXCLUSIVE}=${counts[RESOURCE_CLASS_EXCLUSIVE]}, ` +
    `${RESOURCE_CLASS_EXTERNAL_TOOLCHAIN}=${counts[RESOURCE_CLASS_EXTERNAL_TOOLCHAIN]}, ` +
    `${RESOURCE_CLASS_CPU_HEAVY}=${counts[RESOURCE_CLASS_CPU_HEAVY]}, ` +
    `${RESOURCE_CLASS_ORDINARY}=${counts[RESOURCE_CLASS_ORDINARY]}`;
}
