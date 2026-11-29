// Comparative benchmark overview (docs/benchmarks/README.md, index.html and the
// overview SVG): one admission cell per advertised configuration and scenario,
// with links to the detail pages. No winner, ranking or numeric default.
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  buildExperimentSection,
  buildMeasurementBreakdownTable,
  buildTargetSection,
  writeClaimPageArtifacts,
} from './comparative-landing-tables.js';
import {
  BENCHMARK_OPERATION_FAMILY,
  BENCHMARK_WORKLOAD_PROFILE,
} from './benchmark-workload-dispatch.js';
import {SMOKE_TARGETS} from './comparative-coverage-manifest.js';
import {
  ALL_TARGET_IDS, OVERVIEW_COLUMNS, SCENARIO_LINKS, SMOKE_COLUMNS,
} from './comparative-page-columns.js';
import {renderScenarioSetupBreakdownSvg} from './scenario-setup-breakdown-renderer.js';

const arrayMap = Function.call.bind(Array.prototype.map);

const SMOKE_PROFILE_ID =
  BENCHMARK_WORKLOAD_PROFILE[BENCHMARK_OPERATION_FAMILY.SCENARIO_A_SMOKE].id;

const DETAIL_LINKS = Object.freeze(arrayMap([
  ['tidb-comparison-progress.md', 'TiDB comparison history (forensic records)'],
  ['postgresql-comparison-progress.md', 'PostgreSQL comparison'],
  ['citus-comparison-progress.md', 'Citus comparison'],
  ['yugabyte-ignite-comparison-progress.md', 'YugabyteDB and Apache Ignite comparison'],
  ['scenario-c-feature-store-progress.md', 'Scenario C: streaming feature store'],
  ['scaleout-3to5-node-rf3-progress.md', 'Three-to-five-node scale-out'],
  ['partition-granularity-sweep-progress.md', 'Partition granularity sweep'],
  ['scenario-b-rtt-working-set-crossover.md', 'Scenario B under network delay'],
  ['movement-and-scenario-c-scaling-progress.md', 'Partition movement and Scenario C at scale'],
  ['lagrange-metrics-evolution.md', 'Lagrange milestones'],
  ['cloud-reproduction-guide.md', 'Reproduction guide'],
  ['scenario-setup-time-breakdown.svg', 'Per-phase time breakdown'],
], ([href, label]) => Object.freeze({href, label})));

function buildComparativeLandingPage(matrix) {
  return {
    title: 'Comparative benchmarks',
    intro: [
      'This page lists every comparative claim the benchmark pages have advertised, one cell ' +
        'per configuration and scenario. A cell shows the admission status the evidence ' +
        'supports and the reason codes behind it; a number appears only for a cell admitted ' +
        'from retained observations. Separately labelled research tables report experimental ' +
        'summaries that are not admitted comparative evidence.',
      'Scenario definitions and the Scenario A semantic gate are contracts, not results: see ' +
        'the related pages below.',
    ],
    measurementBreakdown: buildMeasurementBreakdownTable(matrix, {
      heading: 'Latest comparative systems measurements (Scenario A)',
      description: `Admitted v2 measurements for ${SMOKE_PROFILE_ID} across the four comparative ` +
        'systems (per-request accounting and Scenario A semantic gate proof count).',
      targetIds: SMOKE_TARGETS,
      claimKey: 'scenarioA/smoke',
    }),
    sections: [
      buildTargetSection(matrix, {heading: 'Scenario A smoke runs', columns: SMOKE_COLUMNS,
        targetIds: SMOKE_TARGETS,
        description: `The named smoke profile ${SMOKE_PROFILE_ID}: the canonical workload ` +
          'executed end to end with per-request correctness and complete accounting. A smoke ' +
          'cell never carries throughput, latency quantiles or a ratio.'}),
      buildTargetSection(matrix, {heading: 'Advertised configurations', columns: OVERVIEW_COLUMNS,
        targetIds: ALL_TARGET_IDS,
        description: 'Configuration labels describe what the deployer starts.'}),
      buildExperimentSection(matrix, 'scenario-setup-breakdown',
        'Phase timings are admitted only from observed spans.'),
    ],
    links: [...SCENARIO_LINKS.slice(0, 3), ...DETAIL_LINKS],
    sources: matrix.sources, withdrawal: matrix.withdrawal,
    svgHref: 'comparative-overview.svg',
  };
}

async function writeComparativeLandingArtifacts({matrix, svgPath, setupBreakdownSvgPath,
  markdownPath, htmlPath}) {
  const page = buildComparativeLandingPage(matrix);
  const rendered = await writeClaimPageArtifacts(
    {...page, sections: page.sections.slice(0, 2)}, {svgPath});
  await writeClaimPageArtifacts(page, {markdownPath, htmlPath});
  if (setupBreakdownSvgPath) {
    await fs.mkdir(path.dirname(setupBreakdownSvgPath), {recursive: true});
    await fs.writeFile(setupBreakdownSvgPath, renderScenarioSetupBreakdownSvg(matrix), 'utf8');
  }
  return rendered;
}

export {
  writeComparativeLandingArtifacts,
};
