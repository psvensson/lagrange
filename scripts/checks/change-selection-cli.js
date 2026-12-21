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

const arrayJoin = Function.call.bind(Array.prototype.join);
const objectHasOwn = Object.hasOwn;
const regExpTest = Function.call.bind(RegExp.prototype.test);
const stringIndexOf = Function.call.bind(String.prototype.indexOf);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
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
  '  --explain       Print the push-gate decision summary without running tests (exits 1 if refused)',
  '  -h, --help      Show this help and exit 0 without running git or tests',
  '',
  'Environment:',
  '  LAGRANGE_CHECK_BASE=<sha>      Default base revision when --base is omitted',
  '  LAGRANGE_PUSH_FULL_CORPUS=1    Add full-corpus execution alongside the daily proof',
  '  LAGRANGE_PLACEMENT=<mode>      Placement override (default: auto)',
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

export function parseSelectChangeTestsArgs(argv = []) {
  return parseStrictCliArgs(argv, SELECT_CHANGE_TESTS_SPEC);
}

export function parsePushGateChangeProofArgs(argv = []) {
  return parseStrictCliArgs(argv, PUSH_GATE_CHANGE_PROOF_SPEC);
}

export function parseCheckFastStaticArgs(argv = []) {
  return parseStrictCliArgs(argv, CHECK_FAST_STATIC_SPEC);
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
