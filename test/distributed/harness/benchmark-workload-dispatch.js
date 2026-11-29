// Owner of comparative-benchmark dispatch: which business-operation family a
// (scenario, subkind) runs, which named workload profile it uses, and the
// typed non-executions. Every family is enumerated; anything else is a typed
// refusal, never a substitute statement.
import {
  OLTP_SCENARIO_A_SYSTEM,
} from './oltp-scenario-a-comparison-systems.js';
import {
  SCENARIO_B_GRAPH_SHAPE_LADDER,
} from './scenario-b-risk-dataset.js';
import {
  isKnownScenarioBEngineSystem,
  isKnownScenarioBTargetId,
} from './scenario-b-configuration-registry.js';

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);

const FAMILY = Object.freeze({
  SCENARIO_A_OLTP: 'scenario-a-oltp',
  SCENARIO_A_SMOKE: 'scenario-a-smoke',
  SCENARIO_A_RESEARCH: 'scenario-a-research',
  SCENARIO_B_RISK_DECISION: 'scenario-b-risk-decision',
  SCENARIO_B_SMOKE: 'scenario-b-smoke',
  SCENARIO_B_RESEARCH: 'scenario-b-research',
  SCENARIO_C_STREAMING_FEATURE: 'scenario-c-streaming-feature',
});

const DISPATCH_STATUS = Object.freeze({
  EXECUTED: 'executed',
  BLOCKED: 'blocked',
  UNSUPPORTED: 'unsupported',
});

const DISPATCH_REFUSED_CODE = 'BENCHMARK_DISPATCH_REFUSED';

const NON_EXECUTION_REASON = Object.freeze({
  LAGRANGE_RISK_SERVICE_MISSING: 'missing-compiled-risk-decision-service-journey',
  RISK_COMPARATOR_JOURNEY_MISSING: 'comparator-risk-decision-journey-not-implemented',
  PHASE_BREAKDOWN_NOT_WORKLOAD: 'phase-breakdown-requires-observed-spans',
  STREAMING_INGESTION_MISSING: 'event-ingestion-and-freshness-contract-not-implemented',
});

const PUBLICATION = Object.freeze({
  SMOKE: 'smoke',
  SCENARIO_A: 'scenario-a',
  SCENARIO_B: 'scenario-b',
  RESEARCH: 'research',
});

const PROFILE_CLASS = Object.freeze({
  SMOKE: 'smoke',
  CAPACITY: 'capacity',
  RESEARCH: 'research',
});

const DEFAULT_SCENARIO_B_SMOKE_WORKLOAD = Object.freeze({
  profileId: 'smoke',
  seed: 20261030,
  workers: 2,
  warmupOperationsPerWorker: 2,
  measurementOperationsPerWorker: 8,
  targetGraphShape: 'aggregate-mix',
});

const DEFAULT_SCENARIO_B_CAPACITY_WORKLOAD = Object.freeze({
  profileId: 'risk',
  seed: 20261030,
  workers: 2,
  warmupOperationsPerWorker: 4,
  measurementOperationsPerWorker: 50,
  targetGraphShape: 'aggregate-mix',
});

const WORKLOAD_PROFILE = Object.freeze({
  [FAMILY.SCENARIO_A_SMOKE]: Object.freeze({
    id: 'scenario-a-smoke-v1',
    publication: PUBLICATION.SMOKE,
    profileClass: PROFILE_CLASS.SMOKE,
    ownsWorkload: true,
    workload: Object.freeze({
      seed: 0x5eed5eed,
      workers: 2,
      warmupOperationsPerWorker: 5,
      measurementOperationsPerWorker: 50,
      warehouseCount: 1,
      districtsPerWarehouse: 2,
      customersPerDistrict: 30,
      itemCount: 200,
    }),
  }),
  [FAMILY.SCENARIO_A_RESEARCH]: Object.freeze({
    id: 'scenario-a-research-v1',
    publication: PUBLICATION.RESEARCH,
    profileClass: PROFILE_CLASS.RESEARCH,
    ownsWorkload: false,
    workload: null,
  }),
  [FAMILY.SCENARIO_A_OLTP]: Object.freeze({
    id: 'scenario-a-oltp-baseline-v1',
    publication: PUBLICATION.SCENARIO_A,
    profileClass: PROFILE_CLASS.CAPACITY,
    ownsWorkload: false,
    workload: null,
  }),
  [FAMILY.SCENARIO_B_SMOKE]: Object.freeze({
    id: 'scenario-b-smoke-v1',
    publication: PUBLICATION.SMOKE,
    profileClass: PROFILE_CLASS.SMOKE,
    ownsWorkload: true,
    workload: DEFAULT_SCENARIO_B_SMOKE_WORKLOAD,
  }),
  [FAMILY.SCENARIO_B_RESEARCH]: Object.freeze({
    id: 'scenario-b-research-v1',
    publication: PUBLICATION.RESEARCH,
    profileClass: PROFILE_CLASS.RESEARCH,
    ownsWorkload: false,
    workload: null,
  }),
  [FAMILY.SCENARIO_B_RISK_DECISION]: Object.freeze({
    id: 'scenario-b-risk-decision-v1',
    publication: PUBLICATION.SCENARIO_B,
    profileClass: PROFILE_CLASS.CAPACITY,
    ownsWorkload: false,
    workload: DEFAULT_SCENARIO_B_CAPACITY_WORKLOAD,
  }),
});

const SCENARIO = Object.freeze({
  A: 'scenarioA',
  B: 'scenarioB',
  C: 'scenarioC',
});

const SCENARIO_A_SUBKIND = Object.freeze({
  MAIN: 'main',
  SMOKE: 'smoke',
  RESEARCH: 'research',
});

const EXECUTABLE_SCENARIO_B_SUBKINDS = Object.freeze([
  ...SCENARIO_B_GRAPH_SHAPE_LADDER,
  'aggregate-mix',
  'main',
  'smoke',
  'research',
  'heavy-working-set',
  'rtt-0.2ms',
  'rtt-2ms',
  'rtt-10ms',
  'rtt-30ms',
  'move-during',
  'move-post',
]);

const SYSTEMS = Object.freeze(Object.values(OLTP_SCENARIO_A_SYSTEM));

function refuse(message, details) {
  const error = new Error(message);
  error.name = 'BenchmarkDispatchRefusedError';
  error.code = DISPATCH_REFUSED_CODE;
  error.dispatch = Object.freeze({...details});
  return error;
}

function requireSystem(system, targetId, details) {
  if (arrayIncludes(SYSTEMS, system)) return system;
  if (isKnownScenarioBEngineSystem(system)) return system;
  if (isKnownScenarioBTargetId(targetId)) return system || targetId;
  throw refuse(`benchmark dispatch does not know system ${system}`, details);
}

const SCENARIO_A_FAMILY_BY_SUBKIND = Object.freeze({
  [SCENARIO_A_SUBKIND.MAIN]: FAMILY.SCENARIO_A_OLTP,
  [SCENARIO_A_SUBKIND.SMOKE]: FAMILY.SCENARIO_A_SMOKE,
  [SCENARIO_A_SUBKIND.RESEARCH]: FAMILY.SCENARIO_A_RESEARCH,
});

function hasNonEmptySubkind(subkind) {
  return typeof subkind === 'string' && subkind !== '';
}

function familyOf(scenario, subkind, details) {
  if (scenario === SCENARIO.A && Object.hasOwn(SCENARIO_A_FAMILY_BY_SUBKIND, subkind)) {
    return SCENARIO_A_FAMILY_BY_SUBKIND[subkind];
  }
  if (scenario === SCENARIO.B && hasNonEmptySubkind(subkind)) {
    if (subkind === SCENARIO_A_SUBKIND.SMOKE) return FAMILY.SCENARIO_B_SMOKE;
    if (subkind === SCENARIO_A_SUBKIND.RESEARCH) return FAMILY.SCENARIO_B_RESEARCH;
    return FAMILY.SCENARIO_B_RISK_DECISION;
  }
  if (scenario === SCENARIO.C && hasNonEmptySubkind(subkind)) {
    return FAMILY.SCENARIO_C_STREAMING_FEATURE;
  }
  throw refuse(
    `benchmark dispatch has no business-operation family for ${scenario}/${subkind}`,
    details,
  );
}

function isLagrangeSystem(system, targetId) {
  return system === OLTP_SCENARIO_A_SYSTEM.LAGRANGE ||
    stringStartsWith(String(targetId || ''), 'lagrange');
}

function nonExecution(family, system, targetId, subkind) {
  if (
    family === FAMILY.SCENARIO_B_RISK_DECISION ||
    family === FAMILY.SCENARIO_B_SMOKE ||
    family === FAMILY.SCENARIO_B_RESEARCH
  ) {
    if (subkind === 'phase-breakdown') {
      return {
        status: DISPATCH_STATUS.UNSUPPORTED,
        reason: NON_EXECUTION_REASON.PHASE_BREAKDOWN_NOT_WORKLOAD,
      };
    }
    if (!arrayIncludes(EXECUTABLE_SCENARIO_B_SUBKINDS, subkind)) {
      return isLagrangeSystem(system, targetId) ?
        {
          status: DISPATCH_STATUS.BLOCKED,
          reason: NON_EXECUTION_REASON.LAGRANGE_RISK_SERVICE_MISSING,
        } :
        {
          status: DISPATCH_STATUS.UNSUPPORTED,
          reason: NON_EXECUTION_REASON.RISK_COMPARATOR_JOURNEY_MISSING,
        };
    }
    return null;
  }
  if (family === FAMILY.SCENARIO_C_STREAMING_FEATURE) {
    return {
      status: DISPATCH_STATUS.UNSUPPORTED,
      reason: NON_EXECUTION_REASON.STREAMING_INGESTION_MISSING,
    };
  }
  return null;
}

function resolveBenchmarkDispatch({targetId, system, scenario, subkind}) {
  const details = {targetId, system, scenario, subkind};
  const resolvedSystem = requireSystem(system, targetId, details);
  const family = familyOf(scenario, subkind, details);
  const blocked = nonExecution(family, resolvedSystem, targetId, subkind);
  return Object.freeze({
    targetId,
    system: resolvedSystem,
    scenario,
    subkind,
    family,
    status: blocked ? blocked.status : DISPATCH_STATUS.EXECUTED,
    reason: blocked ? blocked.reason : null,
    profile: blocked ? null : WORKLOAD_PROFILE[family],
  });
}

/**
 * The named workload profile a (scenario, subkind) runs, for a reader that
 * holds a run record (admission): the same family resolution as the dispatch,
 * without a system. A family without an executed profile and an unknown family
 * are typed refusals.
 * @param {{scenario: string, subkind: string}} claim
 * @return {Object} the workload profile
 */
function resolveBenchmarkWorkloadProfile({scenario, subkind}) {
  const details = {scenario, subkind};
  const family = familyOf(scenario, subkind, details);
  if (scenario === SCENARIO.B && !arrayIncludes(EXECUTABLE_SCENARIO_B_SUBKINDS, subkind)) {
    throw refuse(`benchmark family of ${scenario}/${subkind} executes no workload profile`,
      details);
  }
  const profile = WORKLOAD_PROFILE[family];
  if (!profile) {
    throw refuse(`benchmark family of ${scenario}/${subkind} executes no workload profile`,
      details);
  }
  return profile;
}

function isBenchmarkDispatchRefusal(error) {
  return error?.code === DISPATCH_REFUSED_CODE && stringStartsWith(String(error.name),
    'BenchmarkDispatch');
}

export {
  DEFAULT_SCENARIO_B_CAPACITY_WORKLOAD,
  DEFAULT_SCENARIO_B_SMOKE_WORKLOAD,
  DISPATCH_REFUSED_CODE as BENCHMARK_DISPATCH_REFUSED_CODE,
  DISPATCH_STATUS as BENCHMARK_DISPATCH_STATUS,
  EXECUTABLE_SCENARIO_B_SUBKINDS,
  FAMILY as BENCHMARK_OPERATION_FAMILY,
  PROFILE_CLASS as BENCHMARK_PROFILE_CLASS,
  PUBLICATION as BENCHMARK_PUBLICATION_CLASS,
  WORKLOAD_PROFILE as BENCHMARK_WORKLOAD_PROFILE,
  isBenchmarkDispatchRefusal,
  resolveBenchmarkDispatch,
  resolveBenchmarkWorkloadProfile,
};
