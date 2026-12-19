// Semantic invocation dispatch helper: parses, formats, and groups semantic
// invocation contexts (stage, purpose, seed, repetition, parameters) so
// continuation, classified runner, and push-gate dispatch actually execute the
// exact required seeded/parameterized invocations instead of dropping back to
// plain filenames.
// Leaf module: zero imports (pure JS), strictly acyclic and bare-CI safe.

function normalizeInvocationParameters(parameters) {
  if (!Array.isArray(parameters)) return [];
  const out = [];
  for (const item of parameters) {
    if (typeof item === 'string' && item.length > 0) out.push(item);
  }
  return out;
}

const DEFAULT_STAGE = 'test';
const DEFAULT_PURPOSE = 'verification';
const DEFAULT_REPETITION = 1;
const EQUALS_SIGN = '=';
const FLAG_PREFIX = '-';
const SEED_ENV_NAME = 'LAGRANGE_TEST_SEED';

const INVOCATION_CLI_FLAG = Object.freeze({
  PURPOSE: '--purpose',
  REPETITION: '--repetition',
  SEED: '--seed',
  STAGE: '--stage',
});

const CONTEXT_FIELD = Object.freeze({
  PURPOSE: 'purpose',
  REPETITION: 'repetition',
  SEED: 'seed',
  STAGE: 'stage',
});

const SEMANTIC_FLAG_MAP = Object.freeze({
  [INVOCATION_CLI_FLAG.PURPOSE]: CONTEXT_FIELD.PURPOSE,
  [INVOCATION_CLI_FLAG.REPETITION]: CONTEXT_FIELD.REPETITION,
  [INVOCATION_CLI_FLAG.SEED]: CONTEXT_FIELD.SEED,
  [INVOCATION_CLI_FLAG.STAGE]: CONTEXT_FIELD.STAGE,
});

function nonEmptyStringOr(value, fallback) {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function normalizeSeed(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text.length > 0 ? text : null;
}

function normalizeRepetition(value) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : DEFAULT_REPETITION;
}

function defaultInvocationContext() {
  return Object.freeze({
    parameters: Object.freeze([]),
    purpose: DEFAULT_PURPOSE,
    repetition: DEFAULT_REPETITION,
    seed: null,
    stage: DEFAULT_STAGE,
  });
}

function normalizeInvocationContext(input = null) {
  if (!input || typeof input !== 'object') return defaultInvocationContext();
  return Object.freeze({
    parameters: Object.freeze(normalizeInvocationParameters(input.parameters)),
    purpose: nonEmptyStringOr(input.purpose, DEFAULT_PURPOSE),
    repetition: normalizeRepetition(input.repetition),
    seed: normalizeSeed(input.seed),
    stage: nonEmptyStringOr(input.stage, DEFAULT_STAGE),
  });
}

function readFlagValue(argv, index, eqIndex, flagName) {
  if (eqIndex > 0) {
    const value = argv[index].slice(eqIndex + 1);
    if (value.trim().length === 0) throw new Error(`${flagName} requires a value`);
    return {nextIndex: index, value};
  }
  const value = argv[index + 1];
  if (typeof value !== 'string' || value.trim().length === 0 || value.startsWith(FLAG_PREFIX)) {
    throw new Error(`${flagName} requires a value`);
  }
  return {nextIndex: index + 1, value};
}

function applyParsedSemanticFlag(context, field, value, flagName) {
  const trimmed = value.trim();
  if (field === CONTEXT_FIELD.REPETITION) {
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(parsed) || parsed <= 0 || String(parsed) !== trimmed) {
      throw new Error(`${flagName} must be a positive integer: ${value}`);
    }
    context.repetition = parsed;
    return;
  }
  context[field] = field === CONTEXT_FIELD.SEED ? normalizeSeed(trimmed) : trimmed;
}

/**
 * Strip and parse semantic invocation CLI flags (`--seed`, `--stage`,
 * `--purpose`, `--repetition`) from an argv array, leaving all other flags and
 * positional paths intact.
 * @param {string[]} argv
 * @return {{context: Object, hasExplicitContext: boolean, restArgv: string[]}}
 */
export function parseInvocationCliFlags(argv) {
  const context = {
    parameters: [],
    purpose: DEFAULT_PURPOSE,
    repetition: DEFAULT_REPETITION,
    seed: null,
    stage: DEFAULT_STAGE,
  };
  const restArgv = [];
  let hasExplicitContext = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const eqIndex = token.indexOf(EQUALS_SIGN);
    const flagName = eqIndex > 0 ? token.slice(0, eqIndex) : token;
    const field = SEMANTIC_FLAG_MAP[flagName];
    if (!field) {
      restArgv.push(token);
      continue;
    }
    const {value, nextIndex} = readFlagValue(argv, index, eqIndex, flagName);
    applyParsedSemanticFlag(context, field, value, flagName);
    hasExplicitContext = true;
    index = nextIndex;
  }
  return {
    context: normalizeInvocationContext(context),
    hasExplicitContext,
    restArgv,
  };
}

/**
 * Render non-default semantic invocation fields into canonical CLI flags.
 * @param {Object|null} input
 * @return {string[]}
 */
export function invocationContextToCliArgs(input) {
  const ctx = normalizeInvocationContext(input);
  const args = [];
  if (ctx.stage !== DEFAULT_STAGE) args.push(`${INVOCATION_CLI_FLAG.STAGE}=${ctx.stage}`);
  if (ctx.purpose !== DEFAULT_PURPOSE) args.push(`${INVOCATION_CLI_FLAG.PURPOSE}=${ctx.purpose}`);
  if (ctx.seed !== null) args.push(`${INVOCATION_CLI_FLAG.SEED}=${ctx.seed}`);
  if (ctx.repetition !== DEFAULT_REPETITION) {
    args.push(`${INVOCATION_CLI_FLAG.REPETITION}=${ctx.repetition}`);
  }
  for (const param of ctx.parameters) args.push(param);
  return args;
}

/**
 * Derive child runner environment for one semantic invocation context, setting
 * or clearing `LAGRANGE_TEST_SEED` so unseeded groups never inherit stale seeds.
 * @param {Object} env
 * @param {Object|null} input
 * @return {Object}
 */
export function applyInvocationSeedEnv(env, invocationContext) {
  if (!invocationContext) return env;
  if (invocationContext.seed) env[SEED_ENV_NAME] = invocationContext.seed;
  else delete env[SEED_ENV_NAME];
  return env;
}

export function invocationContextEnv(env, input) {
  const ctx = normalizeInvocationContext(input);
  const next = {...(env ?? process.env)};
  if (ctx.seed !== null) {
    next[SEED_ENV_NAME] = ctx.seed;
  } else {
    delete next[SEED_ENV_NAME];
  }
  return next;
}

function semanticContextKey(ctx) {
  return JSON.stringify([ctx.stage, ctx.purpose, ctx.seed, ctx.repetition, ctx.parameters]);
}

function normalizeInvocationEntry(entry) {
  if (typeof entry === 'string' && entry.length > 0) {
    return {context: defaultInvocationContext(), file: entry};
  }
  if (!entry || typeof entry !== 'object' || typeof entry.file !== 'string' ||
      entry.file.length === 0) {
    return null;
  }
  return {context: normalizeInvocationContext(entry), file: entry.file};
}

/**
 * Group semantic invocation descriptors by their exact semantic context so
 * runners dispatch each distinct seed/stage/purpose/repetition/parameters set
 * with distinct CLI flags and environment while keeping plain unseeded runs as
 * a single zero-flag group.
 * @param {Array|null} invocations
 * @param {string[]} [fallbackFiles]
 * @return {Array<{cliArgs: string[], context: Object, files: string[]}>}
 */
export function groupInvocationsBySemanticContext(invocations, fallbackFiles = []) {
  if (!Array.isArray(invocations) || invocations.length === 0) {
    const context = defaultInvocationContext();
    return [{cliArgs: [], context, files: [...fallbackFiles]}];
  }
  const groups = new Map();
  for (const raw of invocations) {
    const entry = normalizeInvocationEntry(raw);
    if (!entry) continue;
    const key = semanticContextKey(entry.context);
    if (!groups.has(key)) {
      groups.set(key, {
        cliArgs: invocationContextToCliArgs(entry.context),
        context: entry.context,
        files: [],
        seen: new Set(),
      });
    }
    const group = groups.get(key);
    if (!group.seen.has(entry.file)) {
      group.seen.add(entry.file);
      group.files.push(entry.file);
    }
  }
  if (groups.size === 0) {
    const context = defaultInvocationContext();
    return [{cliArgs: [], context, files: [...fallbackFiles]}];
  }
  return [...groups.values()].map(({cliArgs, context, files}) => ({cliArgs, context, files}));
}

export function resolveSemanticGroups(inputFiles, options = {}) {
  if (Array.isArray(options.invocations) && options.invocations.length > 0) {
    return groupInvocationsBySemanticContext(options.invocations, inputFiles);
  }
  if (options.invocationContext) {
    return [{
      cliArgs: invocationContextToCliArgs(options.invocationContext),
      context: options.invocationContext,
      files: [...inputFiles],
    }];
  }
  return null;
}

export function requiresSemanticLocalDispatch(groups) {
  return groups !== null &&
    (groups.length > 1 || groups.some((group) => group.cliArgs.length > 0));
}

export {INVOCATION_CLI_FLAG, SEED_ENV_NAME};
