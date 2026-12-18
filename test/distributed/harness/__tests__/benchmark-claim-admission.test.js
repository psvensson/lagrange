// Comparative benchmark chain: v2 record validation, claim admission through the
// real publication path (raw store -> admission -> matrix -> renderers), the
// append-only invalidation ledger and the offline recomputation check.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {execGit} from '../../../../scripts/checks/git-invocation.js';

import {
  ADMISSION_REASON,
  CELL_STATUS_MAPPING,
  CLAIM_CELL_STATUS,
  CLAIM_KIND,
  campaignOutcomeOfCells,
  checkSemanticGate,
  evaluateBenchmarkClaimAdmission,
} from '../benchmark-claim-admission.js';
import {appendInvalidationEntries} from '../benchmark-invalidation-ledger.js';
import {
  buildFixtureHeader,
  buildFixtureRun,
  composeFixtureRunFromDriverOutput,
  sealFixtureRun,
  setFixtureRequestOutcome,
  toNdjson,
} from '../comparative-benchmark-fixtures.js';
import {
  fixtureTargetCell,
  publishFixtureCampaign,
  writeFixtureRoot,
} from '../comparative-benchmark-publication-fixtures.js';
import {formatNum} from '../comparative-landing-svg-renderer.js';
import {computeV1PayloadDigest} from '../raw-observation-forensic-reader.js';
import {
  benchmarkDriverSourceIdentity,
  executeBenchmarkWorkload,
} from '../real-product-workload-drivers.js';
import {
  FAKE_PRODUCT_FAULT,
  createFakeOltpProduct,
} from './real-product-workload-driver-fake-product.js';
import {
  BENCHMARK_RESPONSE_EVIDENCE_ENCODING,
  FAILURE_CLASS,
  OPERATION_OUTCOME,
  retainBenchmarkResponseEvidence,
} from '../benchmark-operation-outcome.js';
import {
  BENCHMARK_RUN_STATUS,
  BENCHMARK_SCENARIO_A_ADAPTER_ID,
} from '../benchmark-scenario-a-run.js';
import {BENCHMARK_PROFILE_CLASS} from '../benchmark-workload-dispatch.js';
import {
  CANONICAL_SCENARIO_A_CASE_PROOF_IDS,
  CANONICAL_SCENARIO_A_PROOF_IDS,
  OLTP_SCENARIO_A_SEMANTIC_GATE_STATUS,
  hasCanonicalScenarioACaseProofIds,
  hasExactCanonicalScenarioAProofIdSet,
  isCanonicalScenarioAProofId,
} from '../oltp-scenario-a-semantic-gate.js';
import {
  OLTP_SCENARIO_A_SEMANTIC_PROFILES,
  hashScenarioASemanticProfile,
} from '../oltp-scenario-a-semantic-profile.js';
import {
  EXECUTION_TARGET,
  READINESS_STATE,
  RECORD_REJECTION,
  STORAGE_KIND,
  buildCanonicalSemanticGateCaseRecord,
  computeRunObservationsDigest,
  hasPositiveFaultTargetDeploymentJoin,
  validateCampaignHeader,
  validateCanonicalDurabilityCaseRecord,
  validateCanonicalSemanticGateCaseRecord,
  validateRawObservationRecord,
  validateRunRecord,
} from '../raw-observation-record.js';
import {SCENARIO_OUTCOME} from '../scenario-outcome.js';
import {ADVERSARIAL_CASES} from
  '../comparative-benchmark-adversarial-cases.js';
import {
  BENCHMARK_CORPUS_PATHS,
  BENCHMARK_PRODUCER_PATHSPECS,
  BENCHMARK_PUBLICATION_PRODUCER_PATHS,
  checkStagedBenchmarkInputsClean,
  resolveCheckTarget,
} from '../../../../scripts/checks/check-pushed-benchmark-freshness.js';
import {recomputeComparativeBenchmarks} from
  '../../../../scripts/checks/comparative-benchmark-recompute.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySome = Function.call.bind(Array.prototype.some);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringReplace = Function.call.bind(String.prototype.replace);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);

const LAGRANGE = 'lagrange';
// The smoke claim: its subkind names the smoke profile, whose class is smoke.
const SMOKE = Object.freeze({subkind: 'smoke'});
const TIDB = 'tidb-tikv';

function pair(options = {}) {
  return arrayMap([1, 2], (repetition) => buildFixtureRun({repetition, ...options}));
}

async function publish(rawRecords, invalidations = []) {
  const published = await publishFixtureCampaign({rawRecords, invalidations});
  fs.rmSync(published.root, {recursive: true, force: true});
  return published;
}

async function publishedLagrangeCell(mutate, options = {}) {
  const runs = pair(options);
  mutate(runs[0]);
  sealFixtureRun(runs[0], {keepFinalState: true});
  const {matrix, readme} = await publish([buildFixtureHeader({campaignId:
    'fixture-campaign', targetIds: [LAGRANGE]}), ...runs]);
  return {cell: fixtureTargetCell(matrix, LAGRANGE,
    options.subkind === SMOKE.subkind ? 'scenarioA/smoke' : 'scenarioA'), readme};
}

function assertRejected(run, code) {
  assert.throws(() => validateRunRecord(run), (err) => err.code === code);
}

describe('raw observation record v2 validator', () => {
  it('accepts a complete fixture run', () => {
    assert.doesNotThrow(() => validateRunRecord(buildFixtureRun()));
  });

  it('throws on non-finite or negative timings instead of coercing them', () => {
    const nan = buildFixtureRun();
    nan.observations.requests[0].attempts[0].endedMs = Number.NaN;
    assertRejected(nan, RECORD_REJECTION.INVALID_TIMING);
    const negative = buildFixtureRun();
    negative.observations.window.drainMs = -1;
    assertRejected(negative, RECORD_REJECTION.INVALID_TIMING);
    const text = buildFixtureRun();
    text.plan.offeredRatePerSec = '100';
    assertRejected(text, RECORD_REJECTION.INVALID_TIMING);
  });

  it('throws on duplicate opIds, missing fields and inconsistent counts', () => {
    const dup = buildFixtureRun();
    dup.observations.requests[1].opId = dup.observations.requests[0].opId;
    assertRejected(dup, RECORD_REJECTION.DUPLICATE_OP_ID);
    const missing = buildFixtureRun();
    delete missing.deployment.dataset.verification.expectedLogicalChecksum;
    assertRejected(missing, RECORD_REJECTION.INVALID_TEXT);
    const counts = buildFixtureRun();
    counts.observations.accounting.offered += 1;
    assertRejected(counts, RECORD_REJECTION.ACCOUNTING_MISMATCH);
    const contradiction = buildFixtureRun();
    contradiction.observations.requests[0].completedAtMs = null;
    assertRejected(contradiction, RECORD_REJECTION.ACCOUNTING_INVARIANT);
    const recount = buildFixtureRun();
    recount.observations.accounting.committed -= 1;
    recount.observations.accounting.unresolved += 1;
    assertRejected(recount, RECORD_REJECTION.ACCOUNTING_MISMATCH);
    const fraction = buildFixtureRun();
    fraction.deployment.dataset.verification.observedTableRows.warehouse = 0.5;
    assertRejected(fraction, RECORD_REJECTION.INVALID_COUNT);
    const transport = buildFixtureRun();
    setFixtureRequestOutcome(transport.observations.requests[0], OPERATION_OUTCOME.UNRESOLVED,
      FAILURE_CLASS.TRANSPORT_FAILURE);
    assertRejected(transport, RECORD_REJECTION.INVALID_ENUM);
    const watchdog = buildFixtureRun();
    setFixtureRequestOutcome(watchdog.observations.requests[0], OPERATION_OUTCOME.UNRESOLVED,
      FAILURE_CLASS.WATCHDOG_STOPPED);
    sealFixtureRun(watchdog);
    assert.doesNotThrow(() => validateRunRecord(watchdog));
    const unexplained = buildFixtureRun();
    setFixtureRequestOutcome(unexplained.observations.requests[0], OPERATION_OUTCOME.UNRESOLVED,
      null);
    assertRejected(unexplained, RECORD_REJECTION.INVALID_ENUM);
  });

  it('refuses an execution target outside lab and gcp', () => {
    const local = buildFixtureRun();
    local.executionTarget = 'local-js-oracle';
    assertRejected(local, RECORD_REJECTION.INVALID_ENUM);
  });
});

function clearFixtureGateCases(gate) {
  gate.passed = [];
  delete gate.cases;
  delete gate.proofs;
}

describe('claim admission through the publication path', () => {
  it('admits a sufficient capacity run and renders its observed numbers', async () => {
    const {matrix, readme} = await publish([
      buildFixtureHeader({campaignId: 'fixture-campaign', targetIds: [LAGRANGE]}), ...pair()]);
    const cell = fixtureTargetCell(matrix, LAGRANGE);
    assert.equal(cell.status, CLAIM_CELL_STATUS.VALID_OBSERVED);
    assert.deepEqual(cell.reasons, []);
    assert.equal(cell.metrics.capacity.byRate[0].repetitions, 2);
    assert.equal(stringIncludes(readme, 'committed/s min'), true);
  });

  const invalidCases = [
    ['readiness exhausted', ADMISSION_REASON.READINESS_UNVERIFIED, (run) => {
      run.deployment.readiness.state = READINESS_STATE.EXHAUSTED;
    }],
    ['dataset snapshot mismatch', ADMISSION_REASON.DATASET_UNVERIFIED, (run) => {
      run.deployment.dataset.verification.observedTableRows.warehouse = 0;
    }],
    ['non-canonical retry policy', ADMISSION_REASON.NON_CANONICAL_WORKLOAD, (run) => {
      run.plan.retryPolicyId = 'exponential-backoff-v1';
    }],
    ['closed-loop profile', ADMISSION_REASON.NON_CANONICAL_WORKLOAD, (run) => {
      run.plan.openLoopProfileId = 'closed-loop-v1';
    }],
    ['semantic gate absent', ADMISSION_REASON.SEMANTIC_GATE_MISSING, (run) => {
      run.correctness.semanticGate = null;
    }],
    ['semantic gate incomplete', ADMISSION_REASON.SEMANTIC_GATE_NOT_PASSED, (run) => {
      run.correctness.semanticGate.status = 'incomplete';
      clearFixtureGateCases(run.correctness.semanticGate);
    }],
    ['final state absent', ADMISSION_REASON.FINAL_STATE_MISSING, (run) => {
      run.correctness.finalState = null;
    }],
    ['sentinel image identity', ADMISSION_REASON.IDENTITY_MISSING, (run) => {
      run.identity.products[1].imageId = 'mismatched';
      run.identity.productsAfterWindow[1].imageId = 'mismatched';
    }],
    ['product container not running', ADMISSION_REASON.IDENTITY_NOT_RUNNING, (run) => {
      run.deployment.roles = run.deployment.roles.slice(1);
    }],
    ['load generator on a product host', ADMISSION_REASON.LOAD_GENERATOR_ON_PRODUCT_HOST,
      (run) => {
        run.deployment.loadGenerator.host = run.deployment.roles[1].host;
      }],
    ['restart during the window', ADMISSION_REASON.RESTART_DURING_WINDOW, (run) => {
      run.deployment.events = [{kind: 'restart', at: '2026-11-01T12:01:00.000Z'}];
    }],
    ['teardown not closed', ADMISSION_REASON.CLOSURE_INCOMPLETE, (run) => {
      run.deployment.closure = {status: 'incomplete', unclosed: ['ctr-2']};
    }],
    ['collapsed topology', ADMISSION_REASON.TOPOLOGY_MISMATCH, (run) => {
      for (const h of run.deployment.hosts) h.bootId = 'same-machine';
    }],
    ['delay formula in the plan', ADMISSION_REASON.DELAY_OR_BYTE_FORMULA, (run) => {
      run.deployment.placement = {delayFormula: 'execMs + stages * 2 * oneWayMs'};
    }],
    ['executed warm-up differs from the plan', ADMISSION_REASON.WARMUP_PLAN_MISMATCH,
      (run) => {
        run.plan.warmup = {operations: 10, digest: `sha256:${'6'.repeat(64)}`};
      }],
    ['wrong dispatch family', ADMISSION_REASON.WRONG_DISPATCH_FAMILY, (run) => {
      run.scenario = 'scenarioC';
      run.claimKey = stringReplace(run.claimKey, '/scenarioA/', '/scenarioC/');
    }],
  ];
  for (const [label, reason, mutate] of invalidCases) {
    it(`refuses ${label} and prints the reason, never a number`, async () => {
      const {cell, readme} = await publishedLagrangeCell(mutate);
      assert.equal(cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT, label);
      assert.equal(arrayIncludes(cell.reasons, reason), true,
        `${label}: ${cell.reasons.join(', ')}`);
      assert.equal(cell.metrics, null);
      assert.equal(stringIncludes(readme, reason), true);
    });
  }

  it('a run with zero committed operations is a product failure with counts', async () => {
    const runs = arrayMap(pair(), (run) => {
      for (const r of run.observations.requests) {
        setFixtureRequestOutcome(r, OPERATION_OUTCOME.UNRESOLVED, FAILURE_CLASS.AMBIGUOUS_COMMIT);
      }
      return sealFixtureRun(run);
    });
    const {matrix, readme} = await publish([
      buildFixtureHeader({campaignId: 'fixture-campaign', targetIds: [LAGRANGE]}), ...runs]);
    const cell = fixtureTargetCell(matrix, LAGRANGE);
    assert.equal(cell.status, CLAIM_CELL_STATUS.PRODUCT_FAILURE);
    assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.NO_COMMITTED_OPERATIONS), true);
    assert.equal(cell.metrics.accounting.unresolved, 240);
    assert.equal(cell.metrics.capacity, null);
    assert.equal(stringIncludes(readme, 'unresolved 240'), true);
  });

  it('a run that issued nothing is not a measurement', async () => {
    // A completed window in which every planned request stayed unissued.
    const {cell} = await publishedLagrangeCell((run) => {
      for (const r of run.observations.requests) {
        Object.assign(r, {outcome: OPERATION_OUTCOME.UNISSUED, failureClass: null,
          attempts: [], issuedAtMs: null, executionStartedAtMs: null, completedAtMs: null,
          issueLagMs: null, queueDelayMs: null, latencyMs: null});
      }
      sealFixtureRun(run);
    });
    assert.equal(cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.NO_ISSUED_OPERATIONS), true);
  });

  it('a failed semantic gate is a visible product failure', async () => {
    const {cell} = await publishedLagrangeCell((run) => {
      run.correctness.semanticGate.status = 'failed';
      run.correctness.semanticGate.failed = ['visibility'];
      clearFixtureGateCases(run.correctness.semanticGate);
    });
    assert.equal(cell.status, CLAIM_CELL_STATUS.PRODUCT_FAILURE);
    assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.SEMANTIC_GATE_FAILED), true);
  });

  it('rejects a fixture-labelled passed gate that omits cases/proofs with passed: []', async () => {
    const stripped = buildFixtureRun();
    clearFixtureGateCases(stripped.correctness.semanticGate);
    sealFixtureRun(stripped, {keepFinalState: true});
    assertRejected(stripped, RECORD_REJECTION.MISSING_FIELD);
    assert.equal(arrayIncludes(checkSemanticGate(stripped),
      ADMISSION_REASON.SEMANTIC_GATE_NOT_PASSED), true);
    const {cell} = await publishedLagrangeCell((run) =>
      clearFixtureGateCases(run.correctness.semanticGate));
    assert.equal(cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.SEMANTIC_GATE_NOT_PASSED), true);
  });

  it('fewer than 100 committed per run publishes counts, not capacity', async () => {
    const {cell, readme} = await publishedLagrangeCell(() => {}, {requestCount: 40});
    assert.equal(cell.status, CLAIM_CELL_STATUS.VALID_OBSERVED);
    assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.INSUFFICIENT_SAMPLES), true);
    assert.equal(cell.metrics.capacity, null);
    assert.equal(stringIncludes(readme, 'committed/s'), false);
  });

  // Live campaign bench-live-20261101-b-r6: every lab run read as
  // topology-mismatch - admission joined roles (named by address, as every
  // deployer records them) to hosts by hostId (the lab inventory name).
  it('roles named by address join their lab hosts; no false topology mismatch', async () => {
    const {cell} = await publishedLagrangeCell(() => {}, SMOKE);
    assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.TOPOLOGY_MISMATCH), false,
      JSON.stringify(cell.reasons));
  });

  // Coordinator decision R09 (2026-11-02): scenario-a-retry-v2 and
  // scenario-a-semantic-v2 supersede v1; a record made under v1 is read under
  // v1 (the published r8 records), never re-labelled. An unregistered policy
  // or a profile paired with another profile's retry policy is not canonical.
  it('a run made under the superseded v1 profile and policy is still read under them',
    async () => {
      const v1 = OLTP_SCENARIO_A_SEMANTIC_PROFILES[0];
      const runs = pair(SMOKE);
      for (const run of runs) {
        run.plan.semanticProfileId = v1.id;
        run.plan.semanticProfileDigest = hashScenarioASemanticProfile(v1);
        run.plan.retryPolicyId = v1.retryPolicyId;
        sealFixtureRun(run, {keepFinalState: true});
      }
      const {matrix} = await publish([buildFixtureHeader({campaignId: 'fixture-campaign',
        targetIds: [LAGRANGE]}), ...runs]);
      const underV1 = fixtureTargetCell(matrix, LAGRANGE, 'scenarioA/smoke');
      assert.equal(underV1.status, CLAIM_CELL_STATUS.VALID_OBSERVED, underV1.reasons.join(', '));
      const unknown = await publishedLagrangeCell((run) => {
        run.plan.retryPolicyId = 'scenario-a-retry-v0';
      }, SMOKE);
      assert.equal(arrayIncludes(unknown.cell.reasons, ADMISSION_REASON.NON_CANONICAL_WORKLOAD),
        true);
      const crossed = await publishedLagrangeCell((run) => {
        run.plan.retryPolicyId = v1.retryPolicyId;
      }, SMOKE);
      assert.equal(arrayIncludes(crossed.cell.reasons, ADMISSION_REASON.NON_CANONICAL_WORKLOAD),
        true, 'the v2 profile names retry v2');
    });

  // Coordinator decision 1 (2026-11-02), acceptance case: every completed run
  // has a gate record, or its cell is unsupported naming the missing gate
  // client - never invalid-measurement (semantic-gate-missing) for a system
  // the chain has no gate client for (live campaign r8: TiDB).
  it('a completed run whose system has no gate client is unsupported, naming it', async () => {
    const runs = pair(SMOKE);
    for (const run of runs) {
      run.correctness.semanticGate = null;
      run.harnessEvents = [{kind: 'semantic-gate-not-run', at: '2026-11-02T00:00:00.000Z',
        missingClient: 'lagrange', reason: 'no semantic-gate client for lagrange'}];
      sealFixtureRun(run, {keepFinalState: true});
    }
    const {matrix, readme} = await publish([buildFixtureHeader({campaignId: 'fixture-campaign',
      targetIds: [LAGRANGE]}), ...runs]);
    const cell = fixtureTargetCell(matrix, LAGRANGE, 'scenarioA/smoke');
    assert.equal(cell.status, CLAIM_CELL_STATUS.UNSUPPORTED, cell.reasons.join(', '));
    assert.deepEqual(cell.reasons, ['semantic-gate-client-missing:lagrange']);
    assert.equal(stringIncludes(readme, 'unsupported (semantic-gate-client-missing:lagrange)'),
      true);
    const silent = pair(SMOKE);
    for (const run of silent) {
      run.correctness.semanticGate = null;
      sealFixtureRun(run, {keepFinalState: true});
    }
    const gone = await publish([buildFixtureHeader({campaignId: 'fixture-campaign',
      targetIds: [LAGRANGE]}), ...silent]);
    const missing = fixtureTargetCell(gone.matrix, LAGRANGE, 'scenarioA/smoke');
    assert.equal(missing.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.equal(arrayIncludes(missing.reasons, ADMISSION_REASON.SEMANTIC_GATE_MISSING), true);
  });

  it('a smoke profile never publishes a capacity figure', async () => {
    const {cell} = await publishedLagrangeCell(() => {},
      SMOKE);
    assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.SMOKE_PROFILE), true);
    assert.equal(cell.metrics.capacity, null);
    assert.equal('committedPerSec' in cell.metrics.runs[0], false);
  });

  it('a forensic v1 record is never admitted and a declared entry keeps its status',
    async () => {
      const payload = {completed: 160, latenciesMs: [5000]};
      const v1 = {schemaVersion: 'lagrange-raw-observation-v1',
        receiptId: 'receipt-tidb-tikv-scenario-a', rawObservationPayload: payload,
        rawObservationsDigest: computeV1PayloadDigest(payload)};
      const {matrix, readme} = await publish([
        {schemaVersion: 'lagrange-raw-observation-campaign-v1', recordType: 'campaign-header',
          gitCommit: 'f'.repeat(40)}, v1]);
      const cell = fixtureTargetCell(matrix, TIDB);
      assert.equal(cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
      assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.FORENSIC_RECORD), true);
      assert.equal(stringIncludes(readme, '5000'), false, 'forensic values never render');
      const blocked = fixtureTargetCell(matrix, LAGRANGE, 'scenarioB/one-remote-stage');
      assert.equal(blocked.status, CLAIM_CELL_STATUS.BLOCKED);
      assert.deepEqual(blocked.reasons, [ADMISSION_REASON.COMPILED_RISK_SERVICE_MISSING]);
      const absent = fixtureTargetCell(matrix, LAGRANGE);
      assert.equal(absent.status, CLAIM_CELL_STATUS.NOT_MEASURED);
    });
});

function setupFailed(run, setup) {
  for (const r of run.observations.requests) {
    Object.assign(r, {outcome: OPERATION_OUTCOME.UNISSUED, failureClass: null, attempts: [],
      issuedAtMs: null, executionStartedAtMs: null, completedAtMs: null, issueLagMs: null,
      queueDelayMs: null, latencyMs: null});
  }
  run.observations.runStatus = BENCHMARK_RUN_STATUS.SETUP_FAILED;
  run.observations.setup = setup;
  delete run.observations.window;
  delete run.observations.executedOperationsDigest;
  run.correctness = {semanticGate: null, finalState: null};
  sealFixtureRun(run);
}

describe('harness identity across a multi-arm campaign', () => {
  const ARMS = Object.freeze(['lagrange-pgwire', 'tidb-mysql2', 'postgresql-pgwire']);

  async function publishWithHarness(runHarness, headerHarness) {
    const runs = arrayMap(pair(), (run) => {
      run.identity.harness = {...run.identity.harness, ...runHarness};
      return sealFixtureRun(run);
    });
    const header = buildFixtureHeader({campaignId: 'fixture-campaign', targetIds: [LAGRANGE]});
    header.harness = {...header.harness, ...headerHarness};
    const {matrix} = await publish([header, ...runs]);
    return fixtureTargetCell(matrix, LAGRANGE);
  }

  it('a run whose adapters are a subset of the campaign union is the same harness',
    async () => {
      const cell = await publishWithHarness({adapterIds: [ARMS[0]]}, {adapterIds: ARMS});
      assert.equal(cell.status, CLAIM_CELL_STATUS.VALID_OBSERVED, cell.reasons.join(', '));
    });

  it('an adapter outside the campaign union is a harness mismatch', async () => {
    const cell = await publishWithHarness({adapterIds: ['other-adapter']},
      {adapterIds: ARMS});
    assert.equal(cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.HARNESS_MISMATCH), true,
      cell.reasons.join(', '));
  });

  it('a different driver source digest or commit is a harness mismatch', async () => {
    for (const change of [{driverSourceSha256: 'e'.repeat(64)}, {gitCommit: 'c'.repeat(40)}]) {
      const cell = await publishWithHarness(change, {});
      assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.HARNESS_MISMATCH), true,
        cell.reasons.join(', '));
    }
  });

  it('a dirty checkout is a typed identity fact that refuses the cell', async () => {
    for (const [runDirty, headerDirty] of [[true, false], [false, true]]) {
      const cell = await publishWithHarness({checkoutDirty: runDirty},
        {checkoutDirty: headerDirty});
      assert.equal(cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
      assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.CHECKOUT_DIRTY), true,
        cell.reasons.join(', '));
    }
  });
});

describe('semantic gate by profile class and stopped runs', () => {
  const incomplete = (run) => {
    run.correctness.semanticGate.status = OLTP_SCENARIO_A_SEMANTIC_GATE_STATUS.INCOMPLETE;
    run.correctness.semanticGate.missing = ['durability'];
    clearFixtureGateCases(run.correctness.semanticGate);
  };

  it('a smoke run with an incomplete gate is admitted and says so', async () => {
    const {cell, readme} = await publishedLagrangeCell(incomplete, SMOKE);
    assert.equal(cell.status, CLAIM_CELL_STATUS.VALID_OBSERVED);
    assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.SEMANTIC_GATE_INCOMPLETE), true);
    assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.SMOKE_PROFILE), true);
    assert.equal(cell.metrics.capacity, null);
    assert.equal(stringIncludes(readme, ADMISSION_REASON.SEMANTIC_GATE_INCOMPLETE), true);
  });

  // Coordinator decision 4 (2026-11-02): the gate's per-case failure kinds are
  // visible in the cell; only a product anomaly fails it.
  it('the cell names each case and failure kind behind its gate status', async () => {
    const smoke = await publishedLagrangeCell((run) => {
      incomplete(run);
      run.correctness.semanticGate.failureKinds = [{caseId: 'durability',
        kind: 'probe_inapplicable', reasons: ['durability_requires_persistent_storage']}];
    }, SMOKE);
    assert.equal(smoke.cell.status, CLAIM_CELL_STATUS.VALID_OBSERVED);
    assert.equal(arrayIncludes(smoke.cell.reasons,
      'semantic-gate-incomplete:durability:probe_inapplicable'), true,
    smoke.cell.reasons.join(', '));
    const capacity = await publishedLagrangeCell((run) => {
      incomplete(run);
      run.correctness.semanticGate.failureKinds = [{caseId: 'durability',
        kind: 'evidence_insufficient', reasons: ['fault_incarnation_unchanged']}];
    });
    assert.equal(capacity.cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.equal(arrayIncludes(capacity.cell.reasons,
      'semantic-gate-incomplete:durability:evidence_insufficient'), true);
    const anomaly = await publishedLagrangeCell((run) => {
      run.correctness.semanticGate.status = 'failed';
      run.correctness.semanticGate.failed = ['forbidden:lost_successful_write'];
      run.correctness.semanticGate.failureKinds = [{caseId: 'retryable-conflict',
        kind: 'product_anomaly', reasons: ['lost_update']}];
      clearFixtureGateCases(run.correctness.semanticGate);
    }, SMOKE);
    assert.equal(anomaly.cell.status, CLAIM_CELL_STATUS.PRODUCT_FAILURE);
    assert.equal(arrayIncludes(anomaly.cell.reasons, 'semantic-gate-failed:retryable-conflict'),
      true, anomaly.cell.reasons.join(', '));
  });

  it('a capacity run with an incomplete gate is not admitted', async () => {
    const {cell} = await publishedLagrangeCell(incomplete);
    assert.equal(cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.SEMANTIC_GATE_NOT_PASSED), true);
  });

  it('a setup failure answered by the product (55P03) is a visible product failure',
    async () => {
      const {cell, readme} = await publishedLagrangeCell((run) => setupFailed(run, {
        failureClass: FAILURE_CLASS.PRODUCT_ERROR, sqlState: '55P03', code: '55P03',
        message: 'lock not available'}), SMOKE);
      assert.equal(cell.status, CLAIM_CELL_STATUS.PRODUCT_FAILURE, cell.reasons.join(', '));
      assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.DATASET_PREPARATION_FAILED),
        true);
      assert.equal(cell.metrics.setupFailures[0].sqlState, '55P03');
      assert.equal(stringIncludes(readme, ADMISSION_REASON.DATASET_PREPARATION_FAILED), true);
    });

  it('an exhausted deployment that never named its client endpoint is the ' +
    'readiness-exhausted product failure, every request unissued', async () => {
    const {cell} = await publishedLagrangeCell((run) => {
      run.deployment.readiness = {state: READINESS_STATE.EXHAUSTED,
        observedAt: run.deployment.readiness.observedAt, evidence: {polls: 120}};
      run.deployment.endpoint = null;
      setupFailed(run, {failureClass: FAILURE_CLASS.PRODUCT_ERROR, sqlState: null,
        code: 'readiness_exhausted', message: 'membership 1 of 3'});
    }, SMOKE);
    assert.equal(cell.status, CLAIM_CELL_STATUS.PRODUCT_FAILURE, cell.reasons.join(', '));
    assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.READINESS_EXHAUSTED), true);
    assert.equal(cell.metrics.runs[0].accounting.issued, 0);
  });

  it('a ready deployment without a client endpoint is a rejected record', async () => {
    const {cell} = await publishedLagrangeCell((run) => {
      run.deployment.endpoint = null;
      sealFixtureRun(run);
    });
    assert.equal(cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.equal(arrayIncludes(arrayMap(cell.reasons,
      (reason) => stringStartsWith(reason, 'record-rejected')), true), true,
    cell.reasons.join(', '));
  });

  it('a setup failure of the harness itself is not a product result', async () => {
    const {cell} = await publishedLagrangeCell((run) => setupFailed(run, {
      failureClass: FAILURE_CLASS.HARNESS_FAULT, sqlState: null, code: null, message: 'x'}),
    SMOKE);
    assert.equal(cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
    assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.SETUP_HARNESS_FAULT), true);
  });
});

const REPO_DATA_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname),
  '../../../../data');

// Every file under a directory with its size and modification time.
function directoryState(dir) {
  return arrayMap(fs.readdirSync(dir, {recursive: true}).sort(), (rel) => {
    const stat = fs.statSync(path.join(dir, rel));
    return `${rel}:${stat.size}:${stat.mtimeMs}`;
  });
}

function retainedEvidence(output) {
  const out = [];
  for (const request of output.observations?.requests || []) {
    if (request.responseEvidence?.encoding === BENCHMARK_RESPONSE_EVIDENCE_ENCODING.RETAINED_FILE) {
      out.push(request.responseEvidence);
    }
  }
  return out;
}

// The evidence directory holds exactly the files the record references, each
// with the sha256 the record states.
function assertEvidenceFilesReferenced(output, evidenceDir) {
  const references = retainedEvidence(output);
  const written = fs.existsSync(evidenceDir) ? fs.readdirSync(evidenceDir).sort() : [];
  assert.deepEqual(written, arrayMap(references, (r) => path.basename(r.path)).sort(),
    'every written evidence file is referenced by a request record');
  for (const reference of references) {
    assert.equal(path.dirname(reference.path), evidenceDir);
    const bytes = fs.readFileSync(reference.path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), reference.sha256,
      `${reference.path} matches its recorded sha256`);
  }
}

describe('driver output through admission', () => {
  it('response evidence over the inline bound is a retained file the record references',
    async () => {
      const evidenceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-evidence-'));
      const dataBefore = directoryState(REPO_DATA_DIR);
      try {
        const runs = pair();
        const request = runs[0].observations.requests[0];
        const retained = retainBenchmarkResponseEvidence(request.attempts,
          {evidenceDir, inlineMaxBytes: 1});
        request.attempts = retained.attempts;
        request.responseEvidence = retained.responseEvidence;
        sealFixtureRun(runs[0]);
        assert.equal(request.responseEvidence.encoding,
          BENCHMARK_RESPONSE_EVIDENCE_ENCODING.RETAINED_FILE);
        assertEvidenceFilesReferenced(runs[0], evidenceDir);
        const header = buildFixtureHeader({campaignId: 'fixture-campaign', targetIds: [LAGRANGE]});
        const {matrix} = await publish([header, ...runs]);
        assert.equal(fixtureTargetCell(matrix, LAGRANGE).status,
          CLAIM_CELL_STATUS.VALID_OBSERVED);
        assert.deepEqual(directoryState(REPO_DATA_DIR), dataBefore,
          'nothing is written under the repository data/ directory');
      } finally {
        fs.rmSync(evidenceDir, {recursive: true, force: true});
      }
    });

  it('the Lagrange smoke record that ends setup-failed (55P03) is a product failure',
    async () => {
      const product = createFakeOltpProduct(FAKE_PRODUCT_FAULT.LOAD_LOCK_NOT_AVAILABLE);
      const endpoint = {host: '10.0.0.1', port: 5432};
      const evidenceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-evidence-'));
      const dataBefore = directoryState(REPO_DATA_DIR);
      let output;
      try {
        output = await executeBenchmarkWorkload({
          targetId: LAGRANGE, system: LAGRANGE, scenario: 'scenarioA', subkind: 'smoke',
          connection: {endpoint, credentials: {user: 'u', password: 'p', database: 'd'}},
          plan: {offeredRatePerSec: 50, repetition: 1, orderIndex: 0, sweepPlanSha256: null},
          drivers: {createPgClient: product.createPgClient,
            createMysqlConnection: product.createMysqlConnection},
          evidenceDir,
        });
        assertEvidenceFilesReferenced(output, evidenceDir);
        assert.deepEqual(directoryState(REPO_DATA_DIR), dataBefore,
          'the run writes nothing under the repository data/ directory');
      } finally {
        fs.rmSync(evidenceDir, {recursive: true, force: true});
      }
      assert.equal(output.observations.runStatus, BENCHMARK_RUN_STATUS.SETUP_FAILED);
      const base = buildFixtureRun({subkind: 'smoke', offeredRatePerSec: 50,
        profileClass: BENCHMARK_PROFILE_CLASS.SMOKE});
      const run = composeFixtureRunFromDriverOutput(base, output);
      // The campaign header carries the executed-driver digest from the driver's
      // own identity function and the adapter union over the three arms.
      const {driverSourceSha256} = await benchmarkDriverSourceIdentity();
      assert.equal(run.identity.harness.driverSourceSha256, driverSourceSha256);
      const header = buildFixtureHeader({campaignId: 'fixture-campaign',
        targetIds: [LAGRANGE]});
      header.harness = {...header.harness, driverSourceSha256,
        adapterIds: [...Object.values(BENCHMARK_SCENARIO_A_ADAPTER_ID)]};
      const {matrix, readme} = await publish([header, run]);
      const cell = fixtureTargetCell(matrix, LAGRANGE, 'scenarioA/smoke');
      assert.equal(cell.status, CLAIM_CELL_STATUS.PRODUCT_FAILURE, cell.reasons.join(', '));
      assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.DATASET_PREPARATION_FAILED),
        true);
      assert.equal(cell.metrics.setupFailures[0].sqlState, '55P03');
      assert.equal(cell.metrics.accounting.unissued, cell.metrics.accounting.offered);
      assert.equal(stringIncludes(readme, '55P03'), true, 'the 55P03 evidence is visible');
    });
});

// Coordinator decisions 1 and 2 (2026-11-02), from live campaign
// bench-live-20261101-b-r6: identity compares content (RootFS diff_ids) per
// role, never per-host image facts; an exhausted arm's unanswered version is
// null with its reason, admitted only on an exhausted or setup-failed run.
describe('content identity and the exhausted arm', () => {
  const EXHAUSTED_LAST = Object.freeze({ready: false, phase: 'DEGRADED', state: 'degraded',
    reasons: ['PRIORITY_CONTROL_PLANE_RECOVERY_PENDING']});

  async function exhaustedLagrangeRun() {
    const product = createFakeOltpProduct(FAKE_PRODUCT_FAULT.NONE);
    const evidenceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-evidence-'));
    let output;
    try {
      output = await executeBenchmarkWorkload({
        targetId: LAGRANGE, system: LAGRANGE, scenario: 'scenarioA', subkind: 'smoke',
        setupFailure: {failureClass: 'product_error', sqlState: null,
          code: 'readiness_exhausted',
          message: 'lagrange-node@10.0.0.2 did not report ready after 120 attempts'},
        plan: {offeredRatePerSec: 5, repetition: 1, orderIndex: 0, sweepPlanSha256: null},
        drivers: {createPgClient: product.createPgClient,
          createMysqlConnection: product.createMysqlConnection},
        evidenceDir,
      });
    } finally {
      fs.rmSync(evidenceDir, {recursive: true, force: true});
    }
    const base = buildFixtureRun({subkind: 'smoke', offeredRatePerSec: 5,
      profileClass: BENCHMARK_PROFILE_CLASS.SMOKE});
    const run = composeFixtureRunFromDriverOutput(base, output);
    run.deployment.endpoint = null;
    run.deployment.readiness = {state: 'exhausted', observedAt: run.deployment.readiness.observedAt,
      evidence: {failure: 'lagrange-node@10.0.0.2 did not report ready after 120 attempts',
        diagnostic: {component: 'lagrange-node@10.0.0.2', attempts: 120, elapsedMs: 166915,
          // The deployer's last readiness answer: the HTTP answer around the
          // product's own readiness body.
          last: {status: 503, body: JSON.stringify(EXHAUSTED_LAST), json: EXHAUSTED_LAST,
            error: null}}}};
    for (const key of ['products', 'productsAfterWindow']) {
      run.identity[key] = arrayMap(run.identity[key], (p) => ({...p, reportedVersion: null,
        reportedVersionError: 'management facts answered status 503 without release.version'}));
    }
    run.rawObservationsDigest = computeRunObservationsDigest(run);
    return {run, output};
  }

  it('a docker-loaded copy (no repo digest) of the pinned content is the same product', () => {
    const run = buildFixtureRun();
    run.identity.products[1] = {...run.identity.products[1], repoDigest: null,
      imageId: `sha256:${'9'.repeat(64)}`, provenance: `loaded:sha256:${'9'.repeat(64)}`};
    run.identity.productsAfterWindow[1] = {...run.identity.products[1]};
    sealFixtureRun(run);
    assert.doesNotThrow(() => validateRunRecord(run));
  });

  it('a malformed content identity is rejected; a missing one stays visible', () => {
    const run = buildFixtureRun();
    run.identity.products[0].contentIdentity = 'sha256:short';
    sealFixtureRun(run);
    assertRejected(run, 'invalid-text');
    const missing = buildFixtureRun();
    delete missing.identity.products[0].contentIdentity;
    sealFixtureRun(missing);
    assert.doesNotThrow(() => validateRunRecord(missing));
  });

  it('a null version is admitted only on an exhausted or setup-failed run', async () => {
    const {run} = await exhaustedLagrangeRun();
    assert.doesNotThrow(() => validateRunRecord(run));
    const ready = buildFixtureRun();
    ready.identity.products[0] = {...ready.identity.products[0], reportedVersion: null,
      reportedVersionError: 'x'};
    sealFixtureRun(ready);
    assertRejected(ready, 'invalid-text');
    const silent = buildFixtureRun();
    silent.identity.products[0] = {...silent.identity.products[0], reportedVersion: null};
    sealFixtureRun(silent);
    assertRejected(silent, 'invalid-text');
  });

  it('mixed image stores admit; different content is a mismatch; missing is unverified',
    async () => {
      const mixed = await publishedLagrangeCell((run) => {
        for (const key of ['products', 'productsAfterWindow']) {
          run.identity[key][1] = {...run.identity[key][1], repoDigest: null,
            imageId: `sha256:${'9'.repeat(64)}`, imageStore: 'overlay2',
            provenance: `loaded:sha256:${'9'.repeat(64)}`};
        }
      }, SMOKE);
      assert.equal(mixed.cell.status, CLAIM_CELL_STATUS.VALID_OBSERVED,
        mixed.cell.reasons.join(', '));
      const other = await publishedLagrangeCell((run) => {
        for (const key of ['products', 'productsAfterWindow']) {
          run.identity[key][0] = {...run.identity[key][0],
            contentIdentity: `sha256:${'8'.repeat(64)}`};
        }
      }, SMOKE);
      assert.equal(arrayIncludes(other.cell.reasons, ADMISSION_REASON.PRODUCT_IDENTITY_MISMATCH),
        true, other.cell.reasons.join(', '));
      const missing = await publishedLagrangeCell((run) => {
        for (const key of ['products', 'productsAfterWindow']) {
          delete run.identity[key][0].contentIdentity;
        }
      }, SMOKE);
      assert.equal(arrayIncludes(missing.cell.reasons,
        ADMISSION_REASON.PRODUCT_IDENTITY_UNVERIFIED), true, missing.cell.reasons.join(', '));
      const header = buildFixtureHeader({campaignId: 'fixture-campaign', targetIds: [LAGRANGE]});
      header.products[0] = {...header.products[0], contentIdentity: 'not-a-digest'};
      assert.throws(() => validateCampaignHeader(header), (err) => err.code === 'invalid-text');
    });

  // D35 (live campaign bench-live-20261101-b-r7): an arm that never became
  // ready never reached the proof journey, so it has no gate record; admission
  // read that as semantic-gate-missing before it read the readiness
  // exhaustion. A setup-failed or exhausted run is classified first.
  it('an exhausted arm without a gate record is product-failure (readiness-exhausted)',
    async () => {
      const {run} = await exhaustedLagrangeRun();
      run.correctness = {...run.correctness, semanticGate: null};
      run.rawObservationsDigest = computeRunObservationsDigest(run);
      const {driverSourceSha256} = await benchmarkDriverSourceIdentity();
      const header = buildFixtureHeader({campaignId: 'fixture-campaign', targetIds: [LAGRANGE]});
      header.harness = {...header.harness, driverSourceSha256,
        adapterIds: [...Object.values(BENCHMARK_SCENARIO_A_ADAPTER_ID)]};
      header.products[0] = {...header.products[0], reportedVersion: null,
        reportedVersionError: 'management facts answered status 503 without release.version'};
      const {matrix} = await publish([header, run]);
      const cell = fixtureTargetCell(matrix, LAGRANGE, 'scenarioA/smoke');
      assert.equal(cell.status, CLAIM_CELL_STATUS.PRODUCT_FAILURE, cell.reasons.join(', '));
      assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.READINESS_EXHAUSTED), true);
      assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.SEMANTIC_GATE_MISSING), false);
    });

  // D36 (live campaign bench-live-20261101-b-r8): the deployer stops starting
  // nodes at the first that never becomes ready, so an exhausted Lagrange arm
  // has roles on two of its three hosts; admission read that as
  // topology-mismatch before the readiness exhaustion. An arm that never
  // reached its topology is the readiness-exhausted product failure.
  it('an exhausted arm short of its planned topology is product-failure (readiness-exhausted)',
    async () => {
      const {run} = await exhaustedLagrangeRun();
      run.deployment.roles = run.deployment.roles.slice(0, 2);
      run.deployment.storage = run.deployment.storage.slice(0, 2);
      for (const key of ['products', 'productsAfterWindow']) {
        run.identity[key] = run.identity[key].slice(0, 2);
      }
      run.rawObservationsDigest = computeRunObservationsDigest(run);
      const {driverSourceSha256} = await benchmarkDriverSourceIdentity();
      const header = buildFixtureHeader({campaignId: 'fixture-campaign', targetIds: [LAGRANGE]});
      header.harness = {...header.harness, driverSourceSha256,
        adapterIds: [...Object.values(BENCHMARK_SCENARIO_A_ADAPTER_ID)]};
      header.products[0] = {...header.products[0], reportedVersion: null,
        reportedVersionError: 'management facts answered status 503 without release.version'};
      const {matrix} = await publish([header, run]);
      const cell = fixtureTargetCell(matrix, LAGRANGE, 'scenarioA/smoke');
      assert.equal(cell.status, CLAIM_CELL_STATUS.PRODUCT_FAILURE, cell.reasons.join(', '));
      assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.READINESS_EXHAUSTED), true);
      assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.TOPOLOGY_MISMATCH), false);
    });

  // Live campaign bench-live-20261101-b-r8: the deployer's last readiness
  // answer is the HTTP answer {status, body, json}; the product's own denial
  // is its json. The cell rendered `null (null), reasons none`.
  it('the readiness denial is read from the product\'s answer inside the HTTP answer',
    async () => {
      const {run} = await exhaustedLagrangeRun();
      run.deployment.readiness.evidence.diagnostic.last = {status: 503,
        body: JSON.stringify(EXHAUSTED_LAST), json: EXHAUSTED_LAST, error: null};
      run.rawObservationsDigest = computeRunObservationsDigest(run);
      const {driverSourceSha256} = await benchmarkDriverSourceIdentity();
      const header = buildFixtureHeader({campaignId: 'fixture-campaign', targetIds: [LAGRANGE]});
      header.harness = {...header.harness, driverSourceSha256,
        adapterIds: [...Object.values(BENCHMARK_SCENARIO_A_ADAPTER_ID)]};
      header.products[0] = {...header.products[0], reportedVersion: null,
        reportedVersionError: 'management facts answered status 503 without release.version'};
      const {matrix, readme} = await publish([header, run]);
      const cell = fixtureTargetCell(matrix, LAGRANGE, 'scenarioA/smoke');
      assert.deepEqual(cell.metrics.setupFailures[0].readinessDenial.reasons,
        ['PRIORITY_CONTROL_PLANE_RECOVERY_PENDING']);
      assert.equal(cell.metrics.setupFailures[0].readinessDenial.phase, 'DEGRADED');
      assert.equal(stringIncludes(readme, 'DEGRADED (degraded)'), true);
    });

  it('an exhausted arm publishes product-failure (readiness-exhausted) with its denial',
    async () => {
      const {run} = await exhaustedLagrangeRun();
      const {driverSourceSha256} = await benchmarkDriverSourceIdentity();
      const header = buildFixtureHeader({campaignId: 'fixture-campaign', targetIds: [LAGRANGE]});
      header.harness = {...header.harness, driverSourceSha256,
        adapterIds: [...Object.values(BENCHMARK_SCENARIO_A_ADAPTER_ID)]};
      header.products[0] = {...header.products[0], reportedVersion: null,
        reportedVersionError: 'management facts answered status 503 without release.version'};
      const {matrix, readme} = await publish([header, run]);
      const cell = fixtureTargetCell(matrix, LAGRANGE, 'scenarioA/smoke');
      assert.equal(cell.status, CLAIM_CELL_STATUS.PRODUCT_FAILURE, cell.reasons.join(', '));
      assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.READINESS_EXHAUSTED), true);
      assert.deepEqual(cell.metrics.setupFailures[0].readinessDenial.reasons,
        ['PRIORITY_CONTROL_PLANE_RECOVERY_PENDING']);
      assert.equal(stringIncludes(readme, 'PRIORITY_CONTROL_PLANE_RECOVERY_PENDING'), true);
      assert.equal(stringIncludes(readme, 'DEGRADED'), true);
    });
});

describe('status vocabulary and campaign outcome', () => {
  it('maps neighbouring vocabularies and never reads all-non-valid as passed', () => {
    assert.equal(CELL_STATUS_MAPPING.scenarioOutcome[SCENARIO_OUTCOME.REFUSED],
      CLAIM_CELL_STATUS.BLOCKED);
    assert.equal(CELL_STATUS_MAPPING.comparativeParityStatus.not_measured,
      CLAIM_CELL_STATUS.NOT_MEASURED);
    const cell = (status) => ({status});
    assert.equal(campaignOutcomeOfCells([cell(CLAIM_CELL_STATUS.NOT_MEASURED)]),
      SCENARIO_OUTCOME.REFUSED);
    assert.equal(campaignOutcomeOfCells([cell(CLAIM_CELL_STATUS.INVALID_MEASUREMENT),
      cell(CLAIM_CELL_STATUS.VALID_OBSERVED)]), SCENARIO_OUTCOME.FAILED);
    assert.equal(campaignOutcomeOfCells([cell(CLAIM_CELL_STATUS.VALID_OBSERVED),
      cell(CLAIM_CELL_STATUS.BLOCKED)]), SCENARIO_OUTCOME.PASSED);
  });

  it('formatNum never invents a number for a missing value', () => {
    assert.equal(formatNum(null), CLAIM_CELL_STATUS.NOT_MEASURED);
    assert.equal(formatNum(undefined), CLAIM_CELL_STATUS.NOT_MEASURED);
    assert.equal(formatNum(CLAIM_CELL_STATUS.BLOCKED), CLAIM_CELL_STATUS.BLOCKED);
    assert.equal(formatNum(0), '0.00', 'a real observed zero stays distinguishable');
  });
});

describe('invalidation ledger and offline recomputation', () => {
  it('the ledger writer appends and refuses to rewrite an entry', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-'));
    try {
      const file = path.join(dir, 'invalidations.ndjson');
      const entry = {id: 'inv-0001', recordedAt: '2026-11-01T00:00:00.000Z',
        scope: {file: 'x', campaignGitCommit: null, receiptIds: 'all'},
        reasons: [ADMISSION_REASON.EMULATED_PRODUCT], defectIds: ['D06'], note: 'n',
        recordedBy: 'test'};
      appendInvalidationEntries(file, [entry]);
      const before = fs.readFileSync(file, 'utf8');
      assert.throws(() => appendInvalidationEntries(file, [{...entry, note: 'changed'}]),
        /refusing to rewrite/u);
      assert.throws(() => appendInvalidationEntries(file, [{...entry, id: 'inv-0002',
        reasons: ['made-up-reason']}]), /unknown code/u);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it('fails when a raw file is missing, a forensic record is corrupt or uncovered',
    async () => {
      const payload = {completed: 1};
      const v1 = {schemaVersion: 'lagrange-raw-observation-v1', receiptId: 'receipt-x',
        rawObservationPayload: payload, rawObservationsDigest: computeV1PayloadDigest(payload)};
      const header = {schemaVersion: 'lagrange-raw-observation-campaign-v1',
        recordType: 'campaign-header', gitCommit: 'f'};
      const {root} = await publishFixtureCampaign({rawRecords: [header, v1]});
      try {
        const uncovered = await recomputeComparativeBenchmarks(root);
        assert.match(uncovered.difference, /receipt-x has no ledger entry/u);
        const rawPath = path.join(root, 'data/tidb-comparison/raw-observations.ndjson');
        fs.writeFileSync(rawPath, toNdjson([header, {...v1, rawObservationPayload: {
          completed: 2}}]));
        const corrupt = await recomputeComparativeBenchmarks(root);
        assert.match(corrupt.difference, /digest-mismatch/u);
        fs.rmSync(rawPath);
        const missing = await recomputeComparativeBenchmarks(root);
        assert.match(missing.difference, /raw-observations\.ndjson/u);
      } finally {
        fs.rmSync(root, {recursive: true, force: true});
      }
    });

  it('a generated artifact edited by hand fails recomputation', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recompute-'));
    try {
      writeFixtureRoot(root, {rawRecords: [buildFixtureHeader({campaignId: 'c', targetIds: [LAGRANGE],
        executionTarget: EXECUTION_TARGET.LAB})]});
      const {regenerateAllBenchmarkArtifactsFromAdmitted} = await import(
        '../raw-observation-campaign-specs.js');
      await regenerateAllBenchmarkArtifactsFromAdmitted(root);
      assert.equal((await recomputeComparativeBenchmarks(root)).ok, true);
      const matrixPath = path.join(root, 'data/tidb-comparison/multi-system-matrix.json');
      fs.appendFileSync(matrixPath, ' ');
      const edited = await recomputeComparativeBenchmarks(root);
      assert.match(edited.difference, /multi-system-matrix\.json differs/u);
    } finally {
      fs.rmSync(root, {recursive: true, force: true});
    }
  });
});

describe('adversarial acceptance cases (J9, J10, J12, J13)', () => {
  for (const [name, run] of Object.entries(ADVERSARIAL_CASES)) {
    it(name, run);
  }
});

// The publication path (regeneration, store, matrix, renderers) must not reach the
// forensic v1 reader, and no publication module may know the v1 schema names.
const PUBLICATION_ENTRY_MODULES = Object.freeze([
  'raw-observation-campaign-specs.js', 'raw-observation-store.js',
  'comparative-matrix-runner.js', 'scaleout-series-experiments.js',
  'comparative-landing-page.js', 'oltp-comparison-static-web.js',
]);
const FORENSIC_READER = 'raw-observation-forensic-reader.js';
const IMPORT_PATTERN =
  /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/gu;

function publicationImportGraph() {
  const harnessDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const seen = new Set();
  const pending = arrayMap(PUBLICATION_ENTRY_MODULES, (name) => path.join(harnessDir, name));
  while (pending.length > 0) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of fs.readFileSync(file, 'utf8').matchAll(IMPORT_PATTERN)) {
      const specifier = match[1] || match[2];
      if (stringStartsWith(specifier, '.')) pending.push(path.resolve(path.dirname(file), specifier));
    }
  }
  return seen;
}

describe('the forensic reader is outside the publication path', () => {
  it('no publication module imports the v1 reader or names a v1 schema', () => {
    const graph = publicationImportGraph();
    assert.ok(graph.size > PUBLICATION_ENTRY_MODULES.length, 'the walk follows imports');
    for (const file of graph) {
      assert.notEqual(path.basename(file), FORENSIC_READER, `${file} is publication`);
      assert.equal(stringIncludes(fs.readFileSync(file, 'utf8'), 'lagrange-raw-observation-v1'),
        false, `${file} names a v1 schema`);
    }
  });
});

describe('readinessDenialOf structured extraction', () => {
  it('decodes cluster-readiness denials, containerExited, and lastProbeError alongside /readyz',
    async () => {
      const {readinessDenialOf} = await import('../benchmark-readiness-denial.js');
      const wrap = (diagnostic) => ({deployment: {readiness: {evidence: {diagnostic}}}});
      const readyzDenial = readinessDenialOf(wrap({
        component: 'lagrange-node@10.0.0.1', attempts: 4, elapsedMs: 1200,
        last: {status: 503, json: {phase: 'joining', state: 'waiting', reasons: ['quorum']}},
      }));
      assert.deepEqual(readyzDenial, {
        component: 'lagrange-node@10.0.0.1', attempts: 4, elapsedMs: 1200,
        phase: 'joining', state: 'waiting', reasons: ['quorum'],
      });
      const sysDenial = readinessDenialOf(wrap({
        component: 'lagrange-system-tables', attempts: 28, elapsedMs: 420000,
        lastCompletedObservation: {denials: ['partition_under_replicated:tables-p1']},
        lastProbeError: {error: 'readiness probe formation deadline expired'},
      }));
      assert.deepEqual(sysDenial, {
        component: 'lagrange-system-tables', attempts: 28, elapsedMs: 420000,
        phase: 'cluster-readiness', state: 'denied',
        reasons: ['partition_under_replicated:tables-p1'],
        lastProbeError: 'readiness probe formation deadline expired',
      });
      const exitedDenial = readinessDenialOf(wrap({
        component: 'lagrange-system-tables', attempts: 3, elapsedMs: 5000,
        lastObservation: {
          containerExited: true, role: 'lagrange-node', status: 'exited', exitCode: 137,
        },
      }));
      assert.equal(exitedDenial.phase, 'container-exited');
      assert.equal(exitedDenial.state, 'exited');
      assert.deepEqual(exitedDenial.reasons, ['container_exited:lagrange-node:137']);
      const sshErr = 'ssh: connect to host 10.0.0.1 port 22: Connection timed out';
      const postReadyProbeFailure = readinessDenialOf(wrap({
        component: 'lagrange-system-tables', attempts: 3, elapsedMs: 4000,
        lastCompletedReady: true, lastCompletedObservation: {denials: []},
        lastObservation: {error: sshErr}, lastProbeError: {error: sshErr},
      }));
      assert.deepEqual(postReadyProbeFailure, {
        component: 'lagrange-system-tables', attempts: 3, elapsedMs: 4000,
        phase: null, state: 'probe-failed', reasons: [sshErr], lastProbeError: sshErr,
      });
      const postReadyJsonDeadline = readinessDenialOf(wrap({
        component: 'lagrange-node@10.0.0.1', attempts: 2, elapsedMs: 420000,
        deadlineExpired: true, lastCompletedReady: true,
        last: {status: 200, json: {ready: true, phase: 'ready', state: 'ready', reasons: []}},
      }));
      assert.deepEqual(postReadyJsonDeadline, {
        component: 'lagrange-node@10.0.0.1', attempts: 2, elapsedMs: 420000,
        phase: null, state: 'deadline-expired', reasons: ['formation_deadline_expired'],
      });
    });
});

const CANONICAL_NINE_CASE_IDS = Object.freeze([
  'new-order-contention', 'visibility', 'payment', 'order-status', 'delivery',
  'stock-level', 'failure-atomicity', 'retryable-conflict', 'durability',
]);

const PHYSICAL_TARGET_SPECS = Object.freeze({
  [LAGRANGE]: Object.freeze({
    system: LAGRANGE, role: 'lagrange-node', imageRef: 'psvensson/lagrange:0.4.0',
    repoDigest: `psvensson/lagrange@sha256:${'a'.repeat(64)}`, version: '0.4.0',
  }),
  [TIDB]: Object.freeze({
    system: TIDB, role: 'tikv', imageRef: 'pingcap/tikv:v8.5.8',
    repoDigest: `pingcap/tikv@sha256:${'b'.repeat(64)}`, version: '8.5.8',
  }),
});

function buildPhysicalRunAndHeader({
  targetId = LAGRANGE, executionTarget = EXECUTION_TARGET.GCP, repetition = 1,
} = {}) {
  const spec = PHYSICAL_TARGET_SPECS[targetId];
  const campaignId = `physical-camp-${targetId}-${executionTarget}-20261124`;
  const header = buildFixtureHeader({campaignId, targetIds: [targetId], executionTarget});
  header.products[0] = {
    ...header.products[0], role: spec.role, reportedVersion: spec.version,
    images: [{...header.products[0].images[0], repoDigest: spec.repoDigest,
      provenance: `registry:${spec.repoDigest}`}],
  };
  const run = buildFixtureRun({campaignId, targetId, repetition});
  run.executionTarget = executionTarget;
  for (const key of ['products', 'productsAfterWindow']) {
    run.identity[key] = arrayMap(run.identity[key], (p) => ({
      ...p, role: spec.role, imageRef: spec.imageRef, repoDigest: spec.repoDigest,
      provenance: `registry:${spec.repoDigest}`, reportedVersion: spec.version,
    }));
  }
  run.deployment.roles = arrayMap(run.deployment.roles, (r) => ({...r, role: spec.role}));
  run.deployment.products = arrayMap(run.identity.products, (p) => ({...p}));
  run.deployment.storage = arrayMap(run.deployment.roles, (r) => ({
    role: r.role, host: r.host, containerId: r.containerId,
    mount: '/data', kind: STORAGE_KIND.HOST_VOLUME,
  }));
  const binding = {
    campaignId, containerId: run.deployment.endpoint.containerId,
    imageId: run.identity.products[0].imageId,
    endpoint: `${run.deployment.endpoint.host}:${run.deployment.endpoint.port}`,
  };
  const targetRole = run.deployment.roles[1];
  const faultEvidence = {
    containerId: targetRole.containerId, host: targetRole.host,
    faultTarget: {
      nodeId: targetRole.containerId, role: targetRole.role, host: targetRole.host,
      isDataReplica: true, pgHostOnly: false,
    },
    startedAtBefore: '2026-11-24T10:00:00.000Z', startedAtAfter: '2026-11-24T10:01:00.000Z',
    beforeIncarnation: `${targetRole.containerId}:2026-11-24T10:00:00.000Z`,
    afterIncarnation: `${targetRole.containerId}:2026-11-24T10:01:00.000Z`,
    storageContinuity: 'preserved',
    retainedObligations: ['committed_payment_rows', 'full_oltp_state_sha256'],
  };
  const cases = JSON.parse(JSON.stringify(arrayMap(CANONICAL_NINE_CASE_IDS, (caseId) => {
    const proofIds = [...CANONICAL_SCENARIO_A_CASE_PROOF_IDS[caseId]];
    return buildCanonicalSemanticGateCaseRecord({
      proofCase: {id: caseId, proofIds}, binding, evaluation: {passed: true, failures: []},
      proofRecord: {evidenceId: `${spec.system}-${caseId}`, system: spec.system,
        status: 'passed', artifactSha256: 'e'.repeat(64), proofIds},
      ...(caseId === 'durability' ? {faultEvidence} : {}),
    });
  })));
  run.correctness.semanticGate = {
    system: spec.system, status: OLTP_SCENARIO_A_SEMANTIC_GATE_STATUS.PASSED,
    passed: [...CANONICAL_SCENARIO_A_PROOF_IDS], failed: [], missing: [],
    passedCount: CANONICAL_SCENARIO_A_PROOF_IDS.length, failedCount: 0, missingCount: 0,
    binding, bindings: [binding], cases, proofs: arrayMap(cases, (c) => c.proofRecord),
  };
  sealFixtureRun(run, {keepFinalState: true});
  return {campaignId, header, run};
}

function evaluatePhysicalRunPair(mutateRun, options = {}) {
  const {targetId = LAGRANGE, executionTarget = EXECUTION_TARGET.GCP} = options;
  const first = buildPhysicalRunAndHeader({targetId, executionTarget, repetition: 1});
  const second = buildPhysicalRunAndHeader({targetId, executionTarget, repetition: 2});
  mutateRun(first.run, first.header);
  mutateRun(second.run, second.header);
  first.run.rawObservationsDigest = computeRunObservationsDigest(first.run);
  second.run.rawObservationsDigest = computeRunObservationsDigest(second.run);
  const claim = {claimKey: `${targetId}/scenarioA/main`, claimKind: CLAIM_KIND.THROUGHPUT,
    targetId, scenario: 'scenarioA', subkind: 'main', minDistinctHosts: 3, forensicReceiptIds: []};
  const file = 'data/tidb-comparison/raw-observations.ndjson';
  return {
    firstRun: first.run,
    cell: evaluateBenchmarkClaimAdmission({
      claim, runs: [{file, run: first.run}, {file, run: second.run}],
      campaignHeaders: new Map([[first.campaignId, first.header]]),
      retainedReferences: [], invalidations: [],
    }),
  };
}

function assignGhostDurabilityFaultTarget(run, ghostId, host = null) {
  const durCase = arrayFind(run.correctness.semanticGate.cases, (c) => c.caseId === 'durability');
  const targetHost = host ?? durCase.faultEvidence.host;
  durCase.faultEvidence = {
    ...durCase.faultEvidence, containerId: ghostId, host: targetHost,
    faultTarget: {...durCase.faultEvidence.faultTarget, nodeId: ghostId, host: targetHost},
    beforeIncarnation: `${ghostId}:2026-11-24T10:00:00.000Z`,
    afterIncarnation: `${ghostId}:2026-11-24T10:01:00.000Z`,
  };
}

describe('Finding 5: positive fault-target deployment join and canonical proof-ID set membership',
  () => {
    it('admits a valid physical run with positive deployment join and all 33 canonical proof IDs',
      () => {
        for (const executionTarget of [EXECUTION_TARGET.GCP, EXECUTION_TARGET.LAB]) {
          for (const targetId of [LAGRANGE, TIDB]) {
            const {firstRun, cell} = evaluatePhysicalRunPair(() => {}, {targetId, executionTarget});
            assert.doesNotThrow(() => validateRawObservationRecord(firstRun));
            assert.equal(
              hasExactCanonicalScenarioAProofIdSet(firstRun.correctness.semanticGate.passed), true,
            );
            const durCase = arrayFind(
              firstRun.correctness.semanticGate.cases, (c) => c.caseId === 'durability',
            );
            assert.equal(hasPositiveFaultTargetDeploymentJoin(durCase, firstRun), true);
            assert.equal(validateCanonicalDurabilityCaseRecord(durCase, firstRun).valid, true);
            assert.equal(cell.status, CLAIM_CELL_STATUS.VALID_OBSERVED, cell.reasons.join(', '));
          }
        }
      });

    it('negative control 1: mutating faultEvidence.containerId to a nonexistent container ID ' +
      'on a genuine deployed host with recomputed rawObservationsDigest is rejected for both ' +
      'physical lab (tidb-tikv and lagrange) and gcp records', () => {
      const ghostContainerId = 'deadbeef'.repeat(8);
      for (const executionTarget of [EXECUTION_TARGET.GCP, EXECUTION_TARGET.LAB]) {
        for (const targetId of [LAGRANGE, TIDB]) {
          const {firstRun, cell} = evaluatePhysicalRunPair(
            (run) => assignGhostDurabilityFaultTarget(run, ghostContainerId),
            {targetId, executionTarget},
          );
          const durCase = arrayFind(
            firstRun.correctness.semanticGate.cases, (c) => c.caseId === 'durability',
          );
          assert.equal(hasPositiveFaultTargetDeploymentJoin(durCase, firstRun), false);
          assert.equal(validateCanonicalDurabilityCaseRecord(durCase, firstRun).valid, false);
          assert.throws(() => validateRawObservationRecord(firstRun),
            (err) => err.code === RECORD_REJECTION.UNBOUND_FAULT_TARGET);
          assert.equal(cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
          assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.RAW_DIGEST_MISMATCH), false);
          assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.SEMANTIC_GATE_UNBOUND), true);
          assert.equal(
            arrayIncludes(cell.reasons, ADMISSION_REASON.SEMANTIC_GATE_NOT_PASSED), true,
          );
        }
      }
      const tidbEndpointHex = '7'.repeat(64);
      const companionGhostHex = '2'.repeat(64);
      const legacyBypassAttempt = evaluatePhysicalRunPair((run, header) => {
        header.products[0].role = 'tidb-tikv-node';
        run.deployment.endpoint.containerId = tidbEndpointHex;
        run.deployment.roles[0] = {
          ...run.deployment.roles[0], role: 'tidb-tikv-node', containerId: tidbEndpointHex,
        };
        run.deployment.storage[0] = {
          ...run.deployment.storage[0], role: 'tidb-tikv-node', containerId: tidbEndpointHex,
        };
        for (const key of ['products', 'productsAfterWindow']) {
          run.identity[key] = arrayMap(run.identity[key], (p, i) => ({
            ...p, role: 'tidb-tikv-node', containerId: i === 0 ? tidbEndpointHex : p.containerId,
          }));
        }
        run.deployment.products = arrayMap(run.identity.products, (p) => ({...p}));
        run.correctness.semanticGate.binding.containerId = tidbEndpointHex;
        run.correctness.semanticGate.bindings[0].containerId = tidbEndpointHex;
        for (const c of run.correctness.semanticGate.cases) {
          c.binding.containerId = tidbEndpointHex;
        }
        assignGhostDurabilityFaultTarget(run, companionGhostHex, run.deployment.roles[0].host);
      }, {targetId: TIDB, executionTarget: EXECUTION_TARGET.LAB});
      assert.throws(() => validateRawObservationRecord(legacyBypassAttempt.firstRun),
        (err) => err.code === RECORD_REJECTION.UNBOUND_FAULT_TARGET);
      assert.equal(legacyBypassAttempt.cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
      assert.equal(
        arrayIncludes(legacyBypassAttempt.cell.reasons, ADMISSION_REASON.SEMANTIC_GATE_UNBOUND),
        true,
      );
      for (const dropTable of [
        (run) => {
          run.deployment.storage = arrayFilter(
            run.deployment.storage, (s) => s.containerId !== 'ctr-2',
          );
        },
        (run) => {
          run.deployment.products = arrayFilter(
            run.deployment.products, (p) => p.containerId !== 'ctr-2',
          );
          run.identity.products = arrayFilter(
            run.identity.products, (p) => p.containerId !== 'ctr-2',
          );
        },
        (run) => {
          run.deployment.roles = arrayFilter(
            run.deployment.roles, (r) => r.containerId !== 'ctr-2',
          );
        },
      ]) {
        const partial = evaluatePhysicalRunPair(dropTable);
        assert.throws(() => validateRawObservationRecord(partial.firstRun));
        assert.equal(partial.cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
        assert.equal(
          arrayIncludes(partial.cell.reasons, ADMISSION_REASON.SEMANTIC_GATE_UNBOUND), true,
        );
      }
    });

    it('negative control 2: replacing one non-durability proof ID consistently across ' +
      'gate.passed, case, and proofs (preserving count 33) with recomputed ' +
      'rawObservationsDigest is rejected by both record validation and claim admission', () => {
      const originalId = 'isolation:readYourOwnWritesRequired';
      const substitutedId = 'isolation:readYourOwnWritesSubstituted';
      assert.equal(isCanonicalScenarioAProofId(originalId), true);
      assert.equal(isCanonicalScenarioAProofId(substitutedId), false);
      const {firstRun, cell} = evaluatePhysicalRunPair((run) => {
        const gate = run.correctness.semanticGate;
        gate.passed = arrayMap(
          gate.passed, (id) => (id === originalId ? substitutedId : id),
        ).sort();
        const visCase = arrayFind(gate.cases, (c) => c.caseId === 'visibility');
        visCase.proofIds = arrayMap(visCase.proofIds,
          (id) => (id === originalId ? substitutedId : id)).sort();
        visCase.proofRecord = {...visCase.proofRecord, proofIds: [...visCase.proofIds]};
        gate.proofs = arrayMap(gate.proofs, (p) => (p.evidenceId === 'lagrange-visibility' ?
          {...p, proofIds: [...visCase.proofIds]} : p));
      });
      assert.equal(firstRun.correctness.semanticGate.passed.length,
        CANONICAL_SCENARIO_A_PROOF_IDS.length);
      const visCase = arrayFind(firstRun.correctness.semanticGate.cases,
        (c) => c.caseId === 'visibility');
      assert.equal(hasCanonicalScenarioACaseProofIds('visibility', visCase.proofIds), false);
      assert.equal(validateCanonicalSemanticGateCaseRecord(visCase, firstRun).valid, false);
      assert.throws(() => validateRawObservationRecord(firstRun),
        (err) => err.code === RECORD_REJECTION.NON_CANONICAL_PROOF_IDS);
      assert.equal(
        arrayIncludes(checkSemanticGate(firstRun), ADMISSION_REASON.SEMANTIC_GATE_NOT_PASSED), true,
      );
      assert.equal(cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
      assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.RAW_DIGEST_MISMATCH), false);
      assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.SEMANTIC_GATE_NOT_PASSED), true);
      assert.equal(arrayIncludes(cell.reasons, ADMISSION_REASON.SEMANTIC_GATE_INCOMPLETE), true);
      const countMismatch = evaluatePhysicalRunPair((run) => {
        run.correctness.semanticGate.passedCount = 32;
      });
      assert.equal(countMismatch.cell.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
      assert.equal(
        arrayIncludes(countMismatch.cell.reasons, ADMISSION_REASON.SEMANTIC_GATE_NOT_PASSED), true,
      );
    });
  });

const REPO_ROOT_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../..');
const PRODUCER_GRAPH_ROOTS = Object.freeze([
  'docs/benchmarks/cloud/recompute-comparative-from-raw.mjs',
  'docs/benchmarks/cloud/run-comparative-benchmarks.mjs',
  'scripts/checks/check-pushed-benchmark-freshness.js',
  'scripts/checks/comparative-benchmark-recompute.js',
  'scripts/checks/check-benchmark-history-append-only.js',
  'test/distributed/harness/raw-observation-campaign-specs.js',
  'test/distributed/harness/comparative-landing-tables.js',
]);
const PRODUCER_SCOPE_PREFIXES = Object.freeze([
  'src/', 'test/distributed/', 'docs/benchmarks/', 'scripts/',
]);

function collectImportedProducerFilesFromRoots() {
  const visited = new Set();
  const pending = arrayFilter(
    arrayMap(PRODUCER_GRAPH_ROOTS, (r) => path.join(REPO_ROOT_DIR, r)),
    (abs) => fs.existsSync(abs),
  );
  while (pending.length > 0) {
    const current = pending.pop();
    if (visited.has(current)) continue;
    visited.add(current);
    for (const match of fs.readFileSync(current, 'utf8').matchAll(IMPORT_PATTERN)) {
      const specifier = match[1] || match[2];
      if (!stringStartsWith(specifier, '.')) continue;
      const target = path.resolve(path.dirname(current), specifier);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) continue;
      const rel = path.relative(REPO_ROOT_DIR, target);
      if (arraySome(PRODUCER_SCOPE_PREFIXES, (p) => stringStartsWith(rel, p))) pending.push(target);
    }
  }
  return arrayMap([...visited], (absPath) => path.relative(REPO_ROOT_DIR, absPath)).sort();
}

function gitInTempRepo(repoDir, args) {
  return stringTrim(String(execGit(args, {cwd: repoDir, encoding: 'utf8'})));
}

describe('Finding 6: canonical benchmark producer dependency set and snapshot-fenced hooks', () => {
  it('every transitive src/**, test/distributed/**, docs/benchmarks/**, and scripts/checks/** ' +
    'module in the benchmark publication/freshness import graph is in ' +
    'BENCHMARK_PUBLICATION_PRODUCER_PATHS and changing only an imported src/ dependency triggers ' +
    'freshness verification and --check-staged-clean fencing', () => {
    const producerSet = new Set(BENCHMARK_PUBLICATION_PRODUCER_PATHS);
    const importedFiles = collectImportedProducerFilesFromRoots();
    const importedSrcFiles = arrayFilter(importedFiles, (f) => stringStartsWith(f, 'src/'));
    assert.ok(importedFiles.length > 50, 'import graph traversal must discover producer closure');
    assert.ok(importedSrcFiles.length > 0, 'import graph traversal must include imported src/ files');
    for (const requiredProducer of [
      'src/utils/canonical-json-data.js', 'src/diagnostics/source-fingerprint.js',
      'test/distributed/harness/oltp-scenario-a-semantic-profile.js',
      'test/distributed/harness/benchmark-workload-dispatch.js',
      'test/distributed/harness/benchmark-oltp-state-reconciliation.js',
      'test/distributed/harness/comparative-landing-tables.js',
      'test/distributed/harness/benchmark-claim-admission.js',
      'test/distributed/harness/raw-observation-record.js',
      'test/distributed/harness/oltp-scenario-a-semantic-gate.js',
      'scripts/checks/check-pushed-benchmark-freshness.js',
      'scripts/checks/comparative-benchmark-recompute.js',
      'scripts/checks/check-benchmark-history-append-only.js',
      'scripts/lab/probe.js', 'scripts/lab/state.js', 'scripts/solve/store.js',
    ]) {
      assert.equal(producerSet.has(requiredProducer), true, `missing ${requiredProducer}`);
      assert.equal(arrayIncludes(importedFiles, requiredProducer), true, `graph ${requiredProducer}`);
    }
    const missingFromCanonicalSet = arrayFilter(importedFiles, (file) => !producerSet.has(file));
    assert.deepEqual(missingFromCanonicalSet, [],
      `missing from producer set: ${missingFromCanonicalSet.join(', ')}`);
    for (const corpusPath of BENCHMARK_CORPUS_PATHS) {
      assert.equal(arrayIncludes(BENCHMARK_PRODUCER_PATHSPECS, corpusPath), true);
    }
    const importedSrcDep = 'src/utils/canonical-json-data.js';
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-src-dep-fence-'));
    try {
      gitInTempRepo(tmpRepo, ['init', '-q']);
      gitInTempRepo(tmpRepo, ['config', 'user.email', 'test@example.com']);
      gitInTempRepo(tmpRepo, ['config', 'user.name', 'Test']);
      const rawObsFile = path.join(tmpRepo, 'data/tidb-comparison/raw-observations.ndjson');
      const entryFile = path.join(tmpRepo, 'docs/benchmarks/cloud/recompute-comparative-from-raw.mjs');
      const srcDepFile = path.join(tmpRepo, importedSrcDep);
      fs.mkdirSync(path.dirname(rawObsFile), {recursive: true});
      fs.mkdirSync(path.dirname(entryFile), {recursive: true});
      fs.mkdirSync(path.dirname(srcDepFile), {recursive: true});
      fs.writeFileSync(rawObsFile, '{}\n', 'utf8');
      fs.writeFileSync(entryFile, `import '../../../${importedSrcDep}';\n`, 'utf8');
      fs.writeFileSync(srcDepFile, 'export const v = 1;\n', 'utf8');
      gitInTempRepo(tmpRepo, ['add', '.']);
      gitInTempRepo(tmpRepo, ['commit', '-q', '-m', 'base']);
      const baseSha = gitInTempRepo(tmpRepo, ['rev-parse', 'HEAD']);
      assert.equal(checkStagedBenchmarkInputsClean(tmpRepo), 0);
      fs.writeFileSync(srcDepFile, 'export const v = 2;\n', 'utf8');
      const dirtyLines = [];
      assert.equal(checkStagedBenchmarkInputsClean(tmpRepo, (line) => dirtyLines.push(line)), 1);
      assert.equal(stringIncludes(arrayJoin(dirtyLines, ''), importedSrcDep), true);
      gitInTempRepo(tmpRepo, ['add', importedSrcDep]);
      gitInTempRepo(tmpRepo, ['commit', '-q', '-m', 'touch imported src dep']);
      const srcChangedSha = gitInTempRepo(tmpRepo, ['rev-parse', 'HEAD']);
      assert.equal(checkStagedBenchmarkInputsClean(tmpRepo), 0);
      const target = resolveCheckTarget(tmpRepo, {
        localRef: 'refs/heads/work/test', localSha: srcChangedSha,
        remoteRef: 'refs/heads/work/test', remoteSha: baseSha,
      });
      assert.ok(target, 'modifying an imported src/ dependency must trigger freshness check');
      assert.equal(target.commitSha, srcChangedSha);
    } finally {
      fs.rmSync(tmpRepo, {recursive: true, force: true});
    }
  });

  it('pre-commit, pre-push, and push-gate-corpus-worktree consume the canonical producer set ' +
    'and fail closed without existence bypasses', () => {
    const preCommit = fs.readFileSync(path.join(REPO_ROOT_DIR, '.githooks/pre-commit'), 'utf8');
    assert.equal(stringIncludes(preCommit, 'check-pushed-benchmark-freshness.js --list-producers'),
      true, 'pre-commit must consume --list-producers from check-pushed-benchmark-freshness.js');
    assert.equal(stringIncludes(preCommit, 'check-pushed-benchmark-freshness.js --check-staged-clean'),
      true, 'pre-commit must enforce --check-staged-clean before regenerating benchmark artifacts');
    assert.equal(stringIncludes(preCommit, ':(glob)test/distributed/harness/comparative-*.js'),
      false, 'pre-commit must not retain a duplicate hardcoded glob producer list');

    const prePush = fs.readFileSync(path.join(REPO_ROOT_DIR, '.githooks/pre-push'), 'utf8');
    assert.equal(stringIncludes(prePush, 'if [ ! -f "scripts/checks/check-pushed-benchmark-freshness.js" ]'),
      true, 'pre-push must fail closed if scripts/checks/check-pushed-benchmark-freshness.js is missing');
    assert.equal(stringIncludes(prePush, 'if [ -f "scripts/checks/check-pushed-benchmark-freshness.js" ]'),
      false, 'pre-push must not skip benchmark freshness when check-pushed-benchmark-freshness.js is absent');

    const corpusWorktree = fs.readFileSync(
      path.join(REPO_ROOT_DIR, 'scripts/checks/push-gate-corpus-worktree.js'), 'utf8');
    assert.equal(stringIncludes(corpusWorktree, 'if (!fs.existsSync(rawObservationsPath))'),
      true, 'push-gate-corpus-worktree.js must fail closed when raw-observations.ndjson is missing');
  });
});
