#!/usr/bin/env node

/**
 * Runnable proof harness for the Scenario B (`tidb-distributed-risk-decision`)
 * compiled risk-decision services.
 *
 * Compiles `examples/scenario-b-risk-decision/lagrange.service.js`, seeds
 * partitioned entity-event shards, executes all 4 canonical data-dependent
 * graph shapes (`local-only`, `one-remote-stage`, `sequential`, `fan-out`)
 * through the public HTTP request Cell and concurrent child fan-out bridge,
 * and verifies every decision against the independent Scenario B oracle.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

import {
  SCENARIO_B_GRAPH_SHAPE_LADDER,
  buildScenarioBWorkloadPlan,
  generateScenarioBRiskDataset,
} from '../../test/distributed/harness/scenario-b-risk-dataset.js';
import {
  evaluateScenarioBRequestOracle,
  verifyScenarioBDecisionResult,
} from '../../test/distributed/harness/scenario-b-risk-oracle.js';
import {
  createScenarioBCompiledServiceHarness,
} from '../../src/service/scenario-b-risk-decision-service.js';

async function runScenarioBRiskDecisionExample(options = {}) {
  const dataset = generateScenarioBRiskDataset({
    profileId: options.profileId || 'smoke',
    seed: options.seed ?? 20261030,
  });
  const plan = buildScenarioBWorkloadPlan({
    dataset,
    requestCount: options.requestCount ?? 8,
  });
  const harness = await createScenarioBCompiledServiceHarness({
    dataset,
    pageRowBound: options.pageRowBound ?? 8,
    shardCount: options.shardCount ?? 3,
    stageBarrierDelayMs: options.stageBarrierDelayMs ?? 15,
  });
  try {
    const health = await harness.checkHealth();
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);

    const decisions = [];
    const shapesObserved = new Set();
    for (const req of plan.requests) {
      const observed = await harness.executeDecision(req);
      const expected = evaluateScenarioBRequestOracle(dataset, req);
      verifyScenarioBDecisionResult(expected, observed);
      shapesObserved.add(observed.actualGraphShape);
      decisions.push(observed);
    }

    for (const shape of SCENARIO_B_GRAPH_SHAPE_LADDER) {
      assert.equal(
        shapesObserved.has(shape),
        true,
        `expected graph shape ${shape} to be exercised`,
      );
    }

    const report = Object.freeze({
      datasetSha256: dataset.datasetSha256,
      decisions,
      deployment: harness.getDeploymentMetadata(),
      passed: true,
      profileId: dataset.profileId,
      shapesObserved: Object.freeze([...shapesObserved]),
      workloadPlanSha256: plan.workloadPlanSha256,
    });
    if (options.print !== false) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    }
    return report;
  } finally {
    await harness.shutdown();
  }
}

const isDirectRun =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  runScenarioBRiskDecisionExample().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

export {runScenarioBRiskDecisionExample};
