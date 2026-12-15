// Publication-only witness. Scalar research fixtures are not product evidence.
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {CLAIM_CELL_STATUS} from '../benchmark-claim-admission.js';
import {buildMeasurementBreakdownTable, formatCell} from '../comparative-landing-tables.js';
import {arrayEvery, arrayMap} from '../real-product-captured-intrinsics.js';

const TARGET_LABEL = 'Lagrange (3 nodes)';
const RESEARCH_LABEL = 'Lagrange research (3 nodes, revision abc123)';
const OPTIONS = Object.freeze({
  heading: 'Comparative measurements', targetIds: ['lagrange'], claimKey: 'smoke',
});

function matrixWithResearch() {
  return {
    targets: [{
      targetId: 'lagrange', label: TARGET_LABEL,
      claims: {smoke: {status: CLAIM_CELL_STATUS.NOT_MEASURED, metrics: null}},
    }],
    gcpWarmSessions: {
      version: '0.4.2',
      latestGcpTrial1: {
        label: RESEARCH_LABEL,
        timingsSec: {totalScenarioSec: 12, workloadDrainSec: 4},
      },
      sessions: [{
        label: RESEARCH_LABEL, profileLabel: 'research', meanCommittedPerSec: 2,
        meanWorkloadDrainSec: 4, exactJoinedAttempts: null, totalClientAttempts: null,
      }],
    },
  };
}

test('a scalar research summary never grants valid-observed admission', () => {
  const tables = buildMeasurementBreakdownTable(matrixWithResearch(), OPTIONS);
  for (const table of tables) {
    for (const row of table.rows) {
      assert.notEqual(row.status, CLAIM_CELL_STATUS.VALID_OBSERVED,
        `${table.heading}: no admitted evidence exists in this fixture`);
    }
  }
});

test('admitted phase tables retain only their admission cells', () => {
  const tables = buildMeasurementBreakdownTable(matrixWithResearch(), OPTIONS);
  for (const table of tables.slice(0, 2)) {
    assert.deepEqual(arrayMap(table.rows, (row) => row.values[0]), [TARGET_LABEL]);
    assert.equal(table.rows[0].status, CLAIM_CELL_STATUS.NOT_MEASURED);
  }
});

test('research numbers retain explicit provenance and recorded topology labels', () => {
  const tables = buildMeasurementBreakdownTable(matrixWithResearch(), OPTIONS);
  const research = tables.slice(2);
  assert.equal(research.length, 3, 'separate research phases, parts and warm sessions');
  for (const table of research) {
    assert.match(table.heading, /research/i);
    assert.match(table.description, /not admitted/i);
    assert.equal(table.rows[0].values[0], RESEARCH_LABEL);
    assert.doesNotMatch(JSON.stringify(table), /5.node/i);
  }
});

test('absence of research leaves ordinary comparison rendering unchanged', () => {
  const matrix = matrixWithResearch();
  delete matrix.gcpWarmSessions;
  const tables = buildMeasurementBreakdownTable(matrix, OPTIONS);
  assert.equal(tables.length, 2);
  assert.ok(arrayEvery(tables, (table) => table.rows.length === 1));
});

test('Scenario B research sweep entries render as a segregated research-only table', () => {
  const matrix = matrixWithResearch();
  matrix.gcpWarmSessions.scenarioBSessions = [{
    label: RESEARCH_LABEL,
    profileLabel: 'fan-out w=16 @ 50 dec/s x 128 ops',
    committedPerSec: 12.909,
    execP50Ms: 1152.4,
    execP95Ms: 1576.6,
    queueDelayP50Ms: 3251.6,
    e2eP50Ms: 4178.2,
    e2eP95Ms: 7297.8,
    oracleVerifiedCount: 128,
    scheduledDecisions: 128,
    readyCellHits: 512,
    callCellInvocations: 512,
    partialBytesPerDecision: 792,
  }, {
    label: RESEARCH_LABEL,
    profileLabel: 'incomplete fixture',
    committedPerSec: 1,
    partialBytesPerDecision: Number.NaN,
  }];
  const tables = buildMeasurementBreakdownTable(matrix, OPTIONS);
  const research = tables.slice(2);
  assert.equal(research.length, 4);
  const scenarioBTable = research[3];
  assert.match(scenarioBTable.heading, /research.*Scenario B/i);
  assert.match(scenarioBTable.description, /not admitted/i);
  assert.equal(scenarioBTable.rows[0].status, 'research-only');
  assert.notEqual(scenarioBTable.rows[0].status, CLAIM_CELL_STATUS.VALID_OBSERVED);
  assert.equal(scenarioBTable.rows[0].values[2], '12.909 dec/s');
  assert.equal(scenarioBTable.rows[0].values[6], '128/128');
  assert.equal(scenarioBTable.rows[0].values[7], '512/512');
  assert.equal(scenarioBTable.rows[0].values[8], '792 B');
  assert.equal(scenarioBTable.rows[1].values[6], '-');
  assert.equal(scenarioBTable.rows[1].values[7], '-');
  assert.equal(scenarioBTable.rows[1].values[8], '-');
});

test('Scenario B v3 7-VM crossover sweep renders as a segregated research-only table', () => {
  const matrix = matrixWithResearch();
  const tidbLabel = 'TiDB + TiKV v8.5.8 @ 8b857efa (GCP Scenario B v3 research sweep, ' +
    'harness 7b1541c9d)';
  matrix.gcpWarmSessions.scenarioBv3CrossoverSessions = [{
    label: tidbLabel,
    topologyLabel: '7 data VMs + 1 client VM, e2-standard-4, 100GB pd-ssd, RF=3',
    datasetLabel: 'b1-primary-v3 (1.0059 GiB, 1,245,184 rows)',
    profileLabel: 'aggregate-mix w=8 @ 10 dec/s x 64 ops (fresh dataset load + verify)',
    datasetLoadAndVerifySec: 111.409,
    committedPerSec: 10,
    e2eP50Ms: 43.226,
    e2eP95Ms: 72.246,
    e2eP99Ms: 89.271,
    oracleVerifiedCount: 64,
    scheduledDecisions: 64,
  }, {
    label: tidbLabel,
    profileLabel: 'incomplete fixture',
    committedPerSec: 1,
  }];
  const tables = buildMeasurementBreakdownTable(matrix, OPTIONS);
  const research = tables.slice(2);
  assert.equal(research.length, 4);
  const crossoverTable = research[3];
  assert.match(crossoverTable.heading, /research.*Scenario B v3/i);
  assert.match(crossoverTable.description, /not admitted/i);
  assert.match(crossoverTable.description, /pending/i);
  assert.equal(crossoverTable.rows[0].status, 'research-only');
  assert.notEqual(crossoverTable.rows[0].status, CLAIM_CELL_STATUS.VALID_OBSERVED);
  assert.equal(crossoverTable.rows[0].values[0], tidbLabel);
  assert.match(crossoverTable.rows[0].values[1], /7 data VMs.*b1-primary-v3/);
  assert.equal(crossoverTable.rows[0].values[3], '111.409 s');
  assert.equal(crossoverTable.rows[0].values[4], '10.000 dec/s');
  assert.equal(crossoverTable.rows[0].values[5], '43.2 / 72.2 / 89.3 ms');
  assert.equal(crossoverTable.rows[0].values[6], '64/64');
  assert.equal(crossoverTable.rows[1].values[1], '-');
  assert.equal(crossoverTable.rows[1].values[3], '-');
  assert.equal(crossoverTable.rows[1].values[6], '-');

  matrix.gcpWarmSessions.scenarioBv3CrossoverSessions.push({
    label: 'Lagrange 0.4.5-rc @ bc31330a0 (GCP Scenario B v3 research sweep, harness bc31330a0)',
    topologyLabel: '7 data VMs + 1 client VM, e2-standard-4, 100GB pd-ssd, RF=3',
    datasetLabel: 'b1-primary-v3 (1.0059 GiB, 1,245,184 rows)',
    profileLabel: 'aggregate-mix w=8 @ 10 dec/s x 64 ops (fresh dataset load + verify)',
    datasetLoadAndVerifySec: 840.925,
    committedPerSec: 3.552,
    e2eP50Ms: 2978.5,
    e2eP95Ms: 11736.8,
    e2eP99Ms: 11891.6,
    oracleVerifiedCount: 64,
    scheduledDecisions: 64,
  });
  const pairedTables = buildMeasurementBreakdownTable(matrix, OPTIONS);
  const pairedCrossover = pairedTables[5];
  assert.match(pairedCrossover.description, /not admitted/i);
  assert.doesNotMatch(pairedCrossover.description, /pending/i);
  assert.match(pairedCrossover.description, /Lagrange 7-node b1-primary-v3 observations recorded/i);
});

test('capacity cell rendering separates committed throughput, terminal completion rate, ' +
  'conflict-exhausted rate, and drain time', () => {
  const rendered = formatCell({
    status: CLAIM_CELL_STATUS.VALID_OBSERVED,
    reasons: [],
    metrics: {
      profileClass: 'capacity',
      accounting: {
        offered: 200,
        issued: 200,
        committed: 190,
        conflictExhausted: 10,
        terminalFailures: {
          product_error: 0,
          correctness_failure: 0,
          transport_failure: 0,
          harness_fault: 0,
        },
        unresolved: 0,
        unissued: 0,
      },
      setupFailures: [],
      runs: [
        {runId: 'run-1', latencyMs: {p99: 42.5}},
        {runId: 'run-2', latencyMs: {p99: 45.25}},
      ],
      capacity: {
        byRate: [{
          offeredRatePerSec: 5,
          repetitions: 2,
          committedPerSec: {min: 1.575, max: 1.575, mean: 1.575},
          terminalCompletedPerSec: {min: 1.658, max: 1.658, mean: 1.658},
          conflictExhaustedPerSec: {min: 0.083, max: 0.083, mean: 0.083},
          conflictExhaustedRate: {min: 0.05, max: 0.05, mean: 0.05},
          drainMs: {min: 60330.15, max: 60330.15, mean: 60330.15},
        }],
      },
    },
  });
  assert.match(rendered, /committed\/s min 1\.57 max 1\.57 mean 1\.57/u);
  assert.match(rendered, /terminal\/s min 1\.66 max 1\.66 mean 1\.66/u);
  assert.match(rendered, /conflict-exhausted\/s mean 0\.08 \(conflict-exhausted rate 0\.050\)/u);
  assert.match(rendered, /drain min 60330\.15 max 60330\.15 mean 60330\.15 ms/u);
});
