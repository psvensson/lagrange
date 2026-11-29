// Publication-only witness. Scalar research fixtures are not product evidence.
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {CLAIM_CELL_STATUS} from '../benchmark-claim-admission.js';
import {buildMeasurementBreakdownTable} from '../comparative-landing-tables.js';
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
