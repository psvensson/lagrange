// The runner's side of the execution report (scripts/test-execution-report.js):
// the environment envelope and the sections one run appends to the file its
// environment names. Holds describeEnvelope here (rather than in
// test-execution-retention.js) so the runner stays acyclic with the change
// selector and delta evaluator.

import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {MOVIELENS_DATA_RELATIVE_PATH} from './checks/change-selection-constants.js';
import {IMPORT_GRAPH_PATH} from './checks/impact-proof-cone-constants.js';
import {
  EXECUTION_SECTIONS_ENV, SECTION_KIND, appendExecutionSection, describeCheckout,
  fileResultRecord,
} from './test-execution-report.js';
import {
  buildInvocationIdentity, extractRunInvocationContext,
} from './test-execution-invocation-plan.js';

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const INSTALLED_LOCK = 'node_modules/.package-lock.json';
const DIGEST_ALGORITHM = 'sha256';
const DIGEST_ENCODING = 'hex';
// What the environment decides about a run's verdict. The in-run retry switch
// (LAGRANGE_RETRY_FAILED_ONCE) is not here: it only adds a recorded attempt,
// and the contract's retry policy reads the attempts, so the same unit reached
// through `npm run publish` and through `npm run check:daily` is one key.
const ENVELOPE_ENV = Object.freeze([
  'TAP_TIMEOUT', 'TAP_TIMEOUT_FLOOR', 'LAGRANGE_TEST_MACHINE_FACTOR',
  'LAGRANGE_TEST_MAX_OLD_SPACE_MB', 'NODE_OPTIONS', 'CI', 'GITHUB_ACTIONS',
]);
// Untracked inputs tests read, which the tree does not bind: the generated
// import graph and the digest-pinned dataset (absent is a value too).
const ENVELOPE_INPUTS = Object.freeze([IMPORT_GRAPH_PATH, MOVIELENS_DATA_RELATIVE_PATH]);
// The inputs a proof checkout's preparation generates from its commit
// (scripts/checks/proof-checkout-preparation.js): in an exact checkout
// prepared from the sha the key binds, that sha decides their bytes, and the
// controller's own copy says nothing about them.
const GENERATED_INPUTS = Object.freeze([IMPORT_GRAPH_PATH]);
const PREPARED_FROM_COMMIT = 'prepared-from-commit';

function fileDigest(file) {
  return fs.existsSync(file) ?
    createHash(DIGEST_ALGORITHM).update(fs.readFileSync(file)).digest(DIGEST_ENCODING) : null;
}

/**
 * What an execution ran in, beyond the tree: a runner records it in its start
 * section (each host its own) and the key binds the controller's, so evidence
 * never crosses an environment. A unit whose tests run in an exact checkout
 * the gate prepares from the commit (`prepared`) binds the inputs that
 * checkout will have: its generated inputs are the commit's, and the rest are
 * linked into it from checkoutRoot.
 * @param {string} checkoutRoot
 * @param {Object} [env]
 * @param {{prepared?: boolean}} [options]
 * @return {{node: string, host: string, lockInstalledDigest: string|null,
 *   inputs: Object, env: Object}}
 */
export function describeEnvelope(checkoutRoot, env = process.env, {prepared = false} = {}) {
  const variables = {};
  for (let index = 0; index < ENVELOPE_ENV.length; index += 1) {
    variables[ENVELOPE_ENV[index]] = env[ENVELOPE_ENV[index]] ?? null;
  }
  const inputs = {};
  for (let index = 0; index < ENVELOPE_INPUTS.length; index += 1) {
    const input = ENVELOPE_INPUTS[index];
    inputs[input] = prepared && arrayIncludes(GENERATED_INPUTS, input) ? PREPARED_FROM_COMMIT :
      fileDigest(path.join(checkoutRoot, input));
  }
  return {
    node: process.version,
    host: os.hostname(),
    lockInstalledDigest: fileDigest(path.join(checkoutRoot, INSTALLED_LOCK)),
    inputs,
    env: variables,
  };
}

/**
 * Normalize an execution envelope for cross-commit delta matching: keeps every
 * runtime invariant (node, host, lockfile, env, external dataset inputs) exact
 * while dropping commit-derived generated inputs (the sealed import graph,
 * which the delta evaluator independently verifies against the target commit's
 * seal).
 * @param {Object} envelope
 * @return {Object|null}
 */
export function envelopeForDeltaComparison(envelope) {
  if (!envelope || typeof envelope !== 'object') return null;
  const inputs = {};
  for (let index = 0; index < ENVELOPE_INPUTS.length; index += 1) {
    const input = ENVELOPE_INPUTS[index];
    if (!arrayIncludes(GENERATED_INPUTS, input)) {
      inputs[input] = envelope.inputs?.[input] ?? null;
    }
  }
  return {
    node: envelope.node ?? null,
    host: envelope.host ?? null,
    lockInstalledDigest: envelope.lockInstalledDigest ?? null,
    inputs,
    env: envelope.env ?? null,
  };
}

// The execution report's runner sections (scripts/test-execution-report.js):
// when the environment names a sections file, this run appends where it ran
// and what it was given before running anything, every file's verdict as it
// settles (including after each in-run retry so a kill mid-retry keeps the
// spent retry budget), and the end section after its last attempt.
export function executionSections(files, env = process.env, options = {}) {
  const file = env[EXECUTION_SECTIONS_ENV];
  if (!file) return {end: () => {}, settled: () => {}};
  const runId = randomUUID();
  const checkout = describeCheckout(process.cwd());
  const argv = Array.isArray(options.argv) ? [...options.argv] : process.argv.slice(2);
  const explicitContext = {};
  if (options.stage !== undefined) explicitContext.stage = options.stage;
  if (options.purpose !== undefined) explicitContext.purpose = options.purpose;
  if (options.repetition !== undefined) explicitContext.repetition = options.repetition;
  if (options.seed !== undefined) explicitContext.seed = options.seed;
  else if (env.LAGRANGE_TEST_SEED !== undefined) explicitContext.seed = env.LAGRANGE_TEST_SEED;
  const invocationContext = extractRunInvocationContext({argv, invocationContext: explicitContext});
  appendExecutionSection(file, {
    kind: SECTION_KIND.START,
    runId,
    argv,
    invocationContext,
    checkout,
    envelope: describeEnvelope(process.cwd(), env),
    planned: [...files],
  });
  const identityFor = (testFile) => buildInvocationIdentity({
    candidateSha: checkout.head,
    stage: invocationContext.stage,
    file: testFile,
    parameters: invocationContext.parameters,
    seed: invocationContext.seed,
    repetition: invocationContext.repetition,
    purpose: invocationContext.purpose,
  });
  return {
    // Each file's verdict is on disk as it settles (first attempt, and again
    // with both attempts after any in-run retry): a run cut short keeps them.
    settled(result, retry = null) {
      appendExecutionSection(file, {
        kind: SECTION_KIND.FILE,
        runId,
        result: fileResultRecord(result, retry, identityFor(result.file)),
      });
    },
    end(summary, retried, exitStatus) {
      appendExecutionSection(file, {
        kind: SECTION_KIND.END,
        runId,
        exitStatus,
        results: summary.results.map((result) =>
          fileResultRecord(result, retried.get(result.file) || null, identityFor(result.file))),
      });
    },
  };
}
