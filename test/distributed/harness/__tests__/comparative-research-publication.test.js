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
