// Reader-first comparative benchmark overview (docs/benchmarks/README.md,
// docs/benchmarks/index.html, and docs/benchmarks/comparative-overview.svg):
// renders headline Scenario A & B comparisons (or honest empty states) at the
// top from the single shared view model, followed by smoke runs, phase timings,
// segregated research summaries, and the full 14-row admission status matrix.
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  BENCHMARK_OPERATION_FAMILY,
  BENCHMARK_WORKLOAD_PROFILE,
} from './benchmark-workload-dispatch.js';
import {SMOKE_TARGETS} from './comparative-coverage-manifest.js';
import {buildComparativeHeadlineViewModel} from './comparative-headline-view-model.js';
import {
  buildExperimentSection,
  buildMeasurementBreakdownTable,
  buildTargetSection,
  writeClaimPageArtifacts,
} from './comparative-landing-tables.js';
import {
  ALL_TARGET_IDS, OVERVIEW_COLUMNS, SCENARIO_LINKS, SMOKE_COLUMNS,
} from './comparative-page-columns.js';
import {renderScenarioSetupBreakdownSvg} from './scenario-setup-breakdown-renderer.js';

const arrayMap = Function.call.bind(Array.prototype.map);

const SMOKE_PROFILE_ID =
  BENCHMARK_WORKLOAD_PROFILE[BENCHMARK_OPERATION_FAMILY.SCENARIO_A_SMOKE].id;

const METHODOLOGY_LINKS = Object.freeze([
  ...SCENARIO_LINKS.slice(0, 3),
  Object.freeze({href: 'cloud-reproduction-guide.md', label: 'Reproduction guide'}),
]);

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
  const headlineViewModel = buildComparativeHeadlineViewModel(matrix);
  const allBreakdowns = buildMeasurementBreakdownTable(matrix, {
    heading: 'Latest comparative systems measurements (Scenario A)',
    description: `Admitted v2 measurements for ${SMOKE_PROFILE_ID} across the four comparative ` +
      'systems (per-request accounting and Scenario A semantic gate proof count).',
    targetIds: SMOKE_TARGETS,
    claimKey: 'scenarioA/smoke',
  });
  const smokeSection = buildTargetSection(matrix, {
    heading: 'Scenario A smoke runs',
    columns: SMOKE_COLUMNS,
    targetIds: SMOKE_TARGETS,
    description: `The named smoke profile ${SMOKE_PROFILE_ID}: the canonical workload ` +
      'executed end to end with per-request correctness and complete accounting. A smoke ' +
      'cell never carries throughput, latency quantiles or a ratio.',
  });
  const advertisedSection = buildTargetSection(matrix, {
    heading: 'Advertised configurations',
    columns: OVERVIEW_COLUMNS,
    targetIds: ALL_TARGET_IDS,
    description: 'Configuration labels describe what the deployer starts.',
  });
  const phaseSection = {
    ...buildExperimentSection(matrix, 'scenario-setup-breakdown',
      'Phase timings are admitted only from observed spans.'),
    figureHref: 'scenario-setup-time-breakdown.svg',
    figureAlt: 'Per-phase time breakdown',
  };
  return {
    title: 'Comparative benchmarks',
    intro: [
      'Reader-first summary of admitted comparative benchmarks derived strictly from retained ' +
        'raw observations and the invalidation ledger. Every headline number and directional ' +
        'ratio comes from an admitted, complete, cross-arm comparable capacity cohort; missing, ' +
        'withdrawn, or smoke-only cells render explicit non-numeric states.',
      'Detailed phase timings, smoke accounting, segregated research summaries, and the full ' +
        '14-configuration admission matrix appear below.',
    ],
    headlineViewModel,
    methodologyLinks: METHODOLOGY_LINKS,
    detailLeadSections: [smokeSection],
    admittedBreakdown: allBreakdowns.slice(0, 2),
    phaseSections: [phaseSection],
    researchBreakdown: allBreakdowns.slice(2),
    sections: [advertisedSection],
    svgSections: [smokeSection, advertisedSection],
    links: [...SCENARIO_LINKS.slice(0, 3), ...DETAIL_LINKS],
    sources: matrix.sources,
    withdrawal: matrix.withdrawal,
    svgHref: 'comparative-overview.svg',
    svgAlt: 'Comparative benchmark headline overview',
  };
}

async function writeComparativeLandingArtifacts({matrix, svgPath, setupBreakdownSvgPath,
  markdownPath, htmlPath}) {
  const page = buildComparativeLandingPage(matrix);
  const rendered = await writeClaimPageArtifacts(page, {svgPath, markdownPath, htmlPath});
  if (setupBreakdownSvgPath) {
    await fs.mkdir(path.dirname(setupBreakdownSvgPath), {recursive: true});
    await fs.writeFile(setupBreakdownSvgPath, renderScenarioSetupBreakdownSvg(matrix), 'utf8');
  }
  return rendered;
}

export {
  writeComparativeLandingArtifacts,
};
