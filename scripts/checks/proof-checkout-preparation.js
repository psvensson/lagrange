/**
 * The generated state a proof checkout must have before any test in it starts
 * (clean-worktree-generated-import-graph). A fresh checkout of a commit lacks
 * every gitignored artifact its tests read; CI makes them in "Prepare
 * generated test metadata", and every local proof checkout makes them here:
 * the push-gate materializer (scripts/checks/push-gate-corpus-worktree.js
 * --gate) prepares each exact checkout it proves a command in - the pre-push
 * gate, the publisher's local and post-merge corpus, the local release proof -
 * and the lab placement prepares its remote checkout from the same list.
 *
 * Preparation generates; it never changes what is proven. A producer that
 * rewrites a tracked file (the import graph seal of a commit whose committed
 * metadata is stale) refuses the checkout, as CI refuses stale generated test
 * metadata: the commit must carry its regenerated metadata. A producer that
 * fails, or is killed, refuses it too: no command runs without its generated
 * material or on bytes that are not the commit's.
 */

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {execGit} from './git-invocation.js';
import {loadSealedImporters} from './helper-import-closure.js';
import {
  FLEET_SESSION_CACHE_ENV,
  isFleetOnlyMode,
} from '../lab/fleet-policy.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const stringSplit = Function.call.bind(String.prototype.split);
const stringSlice = Function.call.bind(String.prototype.slice);

const UTF8 = 'utf8';
const NEWLINE = '\n';
const NUL = '\0';
const EMPTY = '';
const LIST_SEPARATOR = ', ';
const STATUS_PATH_COLUMN = 3;
// NUL-separated and unquoted: a path with spaces or non-ASCII bytes is named
// as it is.
const GIT_TRACKED_CHANGES = Object.freeze(
  ['status', '--porcelain', '-z', '--untracked-files=no']);
const FLEET_DISPATCH_PATH = fileURLToPath(
  new URL('../lab/fleet-gate-dispatch.js', import.meta.url),
);
const FLEET_PREP_FLAG = '--prepare-proof-checkout';
const FLEET_STDIO = Object.freeze(['ignore', 'pipe', 'inherit']);
const IMPORT_GRAPH_NAME = 'import-graph';

// The generated material, one producer each, in the order they run. The
// producer's own path and flag: a commit older than its producer has nothing
// of it to read.
const PROOF_CHECKOUT_GENERATORS = Object.freeze([
  Object.freeze({
    name: 'import-graph',
    producer: 'scripts/generate-global-owner-debt-inventory.js',
    args: Object.freeze(['--refresh-import-graph-only']),
  }),
]);

const TEXT = Object.freeze({
  PREFIX: '[proof-checkout] ',
  PREPARED: 'prepared ',
  ABSENT: ' not generated: this commit has no ',
  FAILED: ' could not be generated: ',
  EXIT: 'exit ',
  SIGNAL: 'killed by ',
  STALE: ': the commit\'s generated metadata is stale; regenerate and commit ',
  REFRESH: ' (npm run -s test:metadata:refresh)',
  FLEET_SEAL_MISSING: ': fleet relay did not produce a valid sealed import graph',
});

// The tracked paths whose bytes are no longer the commit's.
function trackedChanges(checkout) {
  const entries = stringSplit(String(execGit([...GIT_TRACKED_CHANGES],
    {cwd: checkout, encoding: UTF8})), NUL);
  return arrayMap(arrayFilter(entries, (entry) => entry !== EMPTY),
    (entry) => stringSlice(entry, STATUS_PATH_COLUMN));
}

function failureOf(result) {
  if (result.error) return result.error.message;
  if (result.signal) return `${TEXT.SIGNAL}${result.signal}`;
  return `${TEXT.EXIT}${result.status}`;
}

function refusal(generator, detail) {
  return {ok: false, problem: `${TEXT.PREFIX}${generator.name}${detail}`};
}

function prepareProofCheckoutOnFleet(checkout, {env, write}) {
  const generator = PROOF_CHECKOUT_GENERATORS[0];
  if (!fs.existsSync(path.join(checkout, generator.producer))) {
    write(`${TEXT.PREFIX}${generator.name}${TEXT.ABSENT}${generator.producer}`);
    return {ok: true, prepared: [], problem: null};
  }
  const existing = loadSealedImporters(checkout);
  if (existing.ok && trackedChanges(checkout).length === 0) {
    write(`${TEXT.PREFIX}${TEXT.PREPARED}${IMPORT_GRAPH_NAME}`);
    return {ok: true, prepared: [IMPORT_GRAPH_NAME], problem: null};
  }
  const sessionCachePath = env?.[FLEET_SESSION_CACHE_ENV] || null;
  const payload = sessionCachePath ?
    {root: checkout, sessionCachePath} : {root: checkout};
  const result = spawnSync(
    process.execPath,
    [FLEET_DISPATCH_PATH, FLEET_PREP_FLAG, JSON.stringify(payload)],
    {cwd: checkout, env, encoding: UTF8, stdio: FLEET_STDIO},
  );
  if (result.status !== 0) {
    return {...refusal(generator, `${TEXT.FAILED}${failureOf(result)}`), prepared: []};
  }
  const stale = trackedChanges(checkout);
  if (stale.length > 0) {
    return {
      ...refusal(generator, `${TEXT.STALE}${arrayJoin(stale, LIST_SEPARATOR)}${TEXT.REFRESH}`),
      prepared: [],
    };
  }
  if (!loadSealedImporters(checkout).ok) {
    return {...refusal(generator, TEXT.FLEET_SEAL_MISSING), prepared: []};
  }
  write(`${TEXT.PREFIX}${TEXT.PREPARED}${IMPORT_GRAPH_NAME}`);
  return {ok: true, prepared: [IMPORT_GRAPH_NAME], problem: null};
}

/**
 * Generate every artifact in PROOF_CHECKOUT_GENERATORS inside a clean exact
 * checkout, with the node running this process.
 * @param {string} checkout
 * @param {{run?: Function, env?: Object, write?: Function}} [options]
 * @return {{ok: boolean, prepared: string[], problem: string|null}}
 */
function prepareProofCheckout(checkout, {run = spawnSync, env = process.env,
  write = (line) => process.stdout.write(`${line}${NEWLINE}`)} = {}) {
  if (run === spawnSync && isFleetOnlyMode(env)) {
    return prepareProofCheckoutOnFleet(checkout, {env, write});
  }
  const prepared = [];
  for (const generator of PROOF_CHECKOUT_GENERATORS) {
    if (!fs.existsSync(path.join(checkout, generator.producer))) {
      write(`${TEXT.PREFIX}${generator.name}${TEXT.ABSENT}${generator.producer}`);
      continue;
    }
    const result = run(process.execPath, [generator.producer, ...generator.args],
      {cwd: checkout, env, encoding: UTF8, stdio: ['ignore', 'ignore', 'inherit']});
    if (result.status !== 0) {
      return {...refusal(generator, `${TEXT.FAILED}${failureOf(result)}`), prepared};
    }
    const stale = trackedChanges(checkout);
    if (stale.length > 0) {
      return {...refusal(generator,
        `${TEXT.STALE}${arrayJoin(stale, LIST_SEPARATOR)}${TEXT.REFRESH}`), prepared};
    }
    write(`${TEXT.PREFIX}${TEXT.PREPARED}${generator.name}`);
    prepared.push(generator.name);
  }
  return {ok: true, prepared, problem: null};
}

export {PROOF_CHECKOUT_GENERATORS, prepareProofCheckout};
