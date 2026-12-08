import {test} from '../../src/test-helpers/tap.js';
import {
  buildOperationDispatchCompletionBaseline,
  collectOperationDispatchCompletionViolations,
  loadSourceByPath,
} from '../../scripts/check-operation-dispatch-completion-owner.js';

const DISPATCH_PATH =
  'src/rebalancer/operation-workflow-dispatch-response-reconcile.js';
const OWNER_PATH =
  'src/rebalancer/operation-workflow-observed-progress-retention.js';
const RECOVERY_PATH =
  'src/rebalancer/operation-workflow-recovery-status-reconcile.js';
const TRANSITION_PATH =
  'src/rebalancer/operation-workflow-transition-persistence.js';
const CLEANUP_RELEASE_PATH =
  'src/rebalancer/operation-workflow-terminal-transition-repair.js';
const CLEANUP_CLAIM_PATH =
  'src/rebalancer/operation-workflow-replace-terminal-admission.js';

const CENSUS_TIMEOUT_MS = 90000;

let sharedCensusFixturePromise = null;

function getSharedCensusFixture() {
  if (!sharedCensusFixturePromise) {
    sharedCensusFixturePromise = loadSourceByPath().then((sourceByPath) =>
      Object.freeze({
        sourceByPath,
        baseline: buildOperationDispatchCompletionBaseline(sourceByPath),
      }),
    );
  }
  return sharedCensusFixturePromise;
}

function mutateSource(sourceByPath, filePath, mutate) {
  const mutated = new Map(sourceByPath);
  const source = mutated.get(filePath);
  const nextSource = mutate(source);
  if (nextSource === source) {
    throw new Error(`mutation did not change ${filePath}`);
  }
  mutated.set(filePath, nextSource);
  return mutated;
}

function violationKinds(sourceByPath, baseline = null) {
  return new Set(
    collectOperationDispatchCompletionViolations(sourceByPath, baseline)
      .map((violation) => violation.kind),
  );
}

// Harness watchdog, not a latency contract, and it applies to every test in
// this file: run-test-files.js lifts TAP_TIMEOUT to the largest {timeout: ...}
// declared anywhere in the file, and TAP_TIMEOUT is the only thing that raises
// tap's silent 30s per-test cap. Declaring nothing left all ten census tests on
// that cap while this file's healthy execution is ~10s, so a contended 2-vCPU
// runner reached 34.9-47.1s and the cap expired mid-file. Because the cap kills
// whichever subtest is merely in flight at that instant, the reported failure
// moved between runs ("missing REPLACE target-active cleanup", "weak REPLACE
// target-active cleanup", "a parallel delivered-create registry") and looked
// like nondeterminism; it is not. These are pure AST/source censuses over fixed
// inputs, so 90000 leaves a genuine hang detectable with ample slow-machine room.
test('operation dispatch completion owner census is green on source',
  {timeout: CENSUS_TIMEOUT_MS},
  async (t) => {
    const {sourceByPath, baseline} = await getSharedCensusFixture();
    t.same(
      collectOperationDispatchCompletionViolations(sourceByPath),
      [],
      'the checked-in owner cutover has zero structural violations',
    );
    t.same(
      collectOperationDispatchCompletionViolations(sourceByPath, baseline),
      [],
      'the cached baseline produces the same empty violation set',
    );
  });

test('census rejects a delivered success that skips owner retention',
  async (t) => {
    const {sourceByPath, baseline} = await getSharedCensusFixture();
    const mutated = mutateSource(sourceByPath, DISPATCH_PATH, (source) =>
      source.replace(
        'this.retainDeliveredCreateProgress',
        'this.ownerRetentionRemoved',
      ),
    );
    const kinds = violationKinds(mutated, baseline);
    t.ok(kinds.has('delivered_create_owner_submission_census'));
    t.ok(kinds.has('delivered_create_owner_dominance'));
  });

test('census rejects a caller-local target-progress scheduler', async (t) => {
  const {sourceByPath, baseline} = await getSharedCensusFixture();
  const mutated = mutateSource(sourceByPath, DISPATCH_PATH, (source) =>
    `${source}\nservice.scheduleRuntimeTargetProgressDispatchVerification();\n`,
  );
  t.ok(
    violationKinds(mutated, baseline).has('caller_local_retention_site'),
    'a caller-local scheduler must increase the metric',
  );
});

test('census rejects create-success response coverage drift', async (t) => {
  const {sourceByPath, baseline} = await getSharedCensusFixture();
  const mutated = mutateSource(sourceByPath, OWNER_PATH, (source) =>
    source.replace(
      'ReplicaOperationResponseStatus.COMPLETED,',
      'ReplicaOperationResponseStatus.ERROR,',
    ),
  );
  t.ok(
    violationKinds(mutated, baseline).has('create_success_status_coverage'),
    'status-table drift must increase the metric',
  );
});

test('census rejects missing terminal cleanup', async (t) => {
  const {sourceByPath, baseline} = await getSharedCensusFixture();
  const mutated = mutateSource(sourceByPath, TRANSITION_PATH, (source) =>
    source.replaceAll(
      '    this.clearObservedProgressRetry(operation?.operationId, {\n' +
      '      includeDeliveredCreateProgress: true,\n' +
      '    });\n',
      '',
    ),
  );
  t.ok(
    violationKinds(mutated, baseline).has('terminal_retention_cleanup'),
    'terminal cleanup removal must increase the metric',
  );
});

test('census rejects weak terminal cleanup', async (t) => {
  const {sourceByPath, baseline} = await getSharedCensusFixture();
  const mutated = mutateSource(sourceByPath, TRANSITION_PATH, (source) =>
    source.replaceAll(
      'includeDeliveredCreateProgress: true',
      'includeDeliveredCreateProgress: false',
    ),
  );
  t.ok(
    violationKinds(mutated, baseline).has('terminal_retention_cleanup'),
    'terminal cleanup must explicitly consume delivered-create retention',
  );
});

test('census rejects missing REPLACE target-active cleanup', async (t) => {
  const {sourceByPath, baseline} = await getSharedCensusFixture();
  const mutated = mutateSource(sourceByPath, RECOVERY_PATH, (source) =>
    source.replace(
      '        this.clearObservedProgressRetry(operation.operationId, {\n' +
      '          includeDeliveredCreateProgress: true,\n' +
      '        });\n',
      '',
    ),
  );
  t.ok(
    violationKinds(mutated, baseline).has(
      'replace_target_active_retention_cleanup',
    ),
    'durable REPLACE target progress must consume owner retention',
  );
});

test('census rejects weak REPLACE target-active cleanup', async (t) => {
  const {sourceByPath, baseline} = await getSharedCensusFixture();
  const mutated = mutateSource(sourceByPath, RECOVERY_PATH, (source) =>
    source.replace(
      'includeDeliveredCreateProgress: true',
      'includeDeliveredCreateProgress: false',
    ),
  );
  t.ok(
    violationKinds(mutated, baseline).has(
      'replace_target_active_retention_cleanup',
    ),
    'REPLACE target completion must explicitly consume delivered-create retention',
  );
});

test('census rejects an unauthorized fourth delivery sink', async (t) => {
  const {sourceByPath, baseline} = await getSharedCensusFixture();
  const mutated = mutateSource(sourceByPath, CLEANUP_CLAIM_PATH, (source) =>
    `${source}\nowner.deliverReplicaOperationRequest();\n`,
  );
  t.ok(
    violationKinds(mutated, baseline).has('create_delivery_sink_census'),
    'an unauthorized transport sink must increase the metric',
  );
});

test('census rejects cleanup release sending CREATE_REPLICA', async (t) => {
  const {sourceByPath, baseline} = await getSharedCensusFixture();
  const mutated = mutateSource(sourceByPath, CLEANUP_RELEASE_PATH, (source) =>
    source.replace(
      'ReplicaOperationMessageType.REMOVE_REPLICA',
      'ReplicaOperationMessageType.CREATE_REPLICA',
    ),
  );
  t.ok(
    violationKinds(mutated, baseline).has('cleanup_release_delivery_shape'),
    'a cleanup release sending CREATE_REPLICA must fail closed',
  );
});

test('census rejects cleanup release without an exact create attempt',
  async (t) => {
    const {sourceByPath, baseline} = await getSharedCensusFixture();
    const mutated = mutateSource(
      sourceByPath,
      CLEANUP_RELEASE_PATH,
      (source) => source.replace(
        'typeof precondition?.create_attempt_token === \'string\'',
        'typeof precondition?.cleanup_token === \'string\'',
      ),
    );
    t.ok(
      violationKinds(mutated, baseline).has('cleanup_release_delivery_shape'),
      'a release without exact attempt identity must increase the metric',
    );
  });

test('census rejects cleanup claim sending CREATE_REPLICA', async (t) => {
  const {sourceByPath, baseline} = await getSharedCensusFixture();
  const mutated = mutateSource(sourceByPath, CLEANUP_CLAIM_PATH, (source) =>
    source.replace(
      'ReplicaOperationMessageType.CLAIM_FAILED_CREATE_CLEANUP',
      'ReplicaOperationMessageType.CREATE_REPLICA',
    ),
  );
  t.ok(
    violationKinds(mutated, baseline).has('cleanup_claim_delivery_shape'),
    'a cleanup claim sending CREATE_REPLICA must fail closed',
  );
});

test('census rejects cleanup claim without an exact create attempt',
  async (t) => {
    const {sourceByPath, baseline} = await getSharedCensusFixture();
    const mutatedField = mutateSource(
      sourceByPath,
      CLEANUP_CLAIM_PATH,
      (source) => source.replace(
        'observation.lifecyclePrecondition.create_attempt_token',
        'observation.lifecyclePrecondition.cleanup_token',
      ),
    );
    t.ok(
      violationKinds(mutatedField, baseline).has('cleanup_claim_delivery_shape'),
      'a cleanup claim without exact attempt identity must fail closed',
    );
    const mutatedMatcher = mutateSource(
      sourceByPath,
      CLEANUP_CLAIM_PATH,
      (source) => source.replaceAll(
        'matchesTerminalFailedCreateAttemptToken',
        'matchesUnverifiedAttemptToken',
      ),
    );
    t.ok(
      violationKinds(mutatedMatcher, baseline).has('cleanup_claim_delivery_shape'),
      'a cleanup claim without the canonical attempt matcher must fail closed',
    );
  });

test('census rejects a parallel delivered-create registry', async (t) => {
  const {sourceByPath, baseline} = await getSharedCensusFixture();
  const mutated = mutateSource(sourceByPath, OWNER_PATH, (source) =>
    `${source}\nthis.operationDeliveredCreateProgress = new Map();\n`,
  );
  t.ok(
    violationKinds(mutated, baseline).has('parallel_retention_registry'),
    'a parallel map must increase the metric',
  );
});
