/**
 * Public service entrypoint re-exporting Scenario B
 * (`tidb-distributed-risk-decision`) compiled risk-decision service
 * compilation and execution harness owners.
 */

export {
  SCENARIO_B_RISK_CALL_BINDINGS,
  SCENARIO_B_RISK_SERVICE_NAMES,
  compileScenarioBRiskDecisionService,
  createScenarioBCompiledServiceHarness,
} from '../../examples/scenario-b-risk-decision/scenario-b-service-harness.js';
