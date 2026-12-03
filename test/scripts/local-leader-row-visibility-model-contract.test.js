import t from 'tap';

import {scaleByMachineFactor} from '../../scripts/test-machine-factor.js';
import {assertFreshModelTlcCases} from '../test-helpers/model-tlc-contract.js';

const FILE_TIMEOUT_MS = 120000;

const CASES = Object.freeze([
  Object.freeze({
    report: 'local-leader-row-visibility-fixed.model.report.json',
    converged: true,
    mode: 'local-leader-row-visibility-fixed',
  }),
  Object.freeze({
    report: 'local-leader-row-visibility-missing-seed.model.report.json',
    converged: false,
    mode: 'local-leader-row-visibility-missing-seed',
  }),
  Object.freeze({
    report: 'local-leader-row-visibility-stale-publish.model.report.json',
    converged: false,
    mode: 'local-leader-row-visibility-stale-publish',
  }),
  Object.freeze({
    report: 'local-leader-row-visibility-timestamp-bump.model.report.json',
    converged: false,
    mode: 'local-leader-row-visibility-timestamp-bump',
  }),
  Object.freeze({
    report: 'local-leader-row-visibility-demoted-replay.model.report.json',
    converged: false,
    mode: 'local-leader-row-visibility-demoted-replay',
  }),
]);

// The TLC route takes ~19s alone and 30s+ on a loaded machine; tap's
// default 30s budget (both the root file watchdog and the per-test
// timeout) is too tight for a model-checker-bound test. The inner
// spawn keeps its own 60s bound.
t.setTimeout(scaleByMachineFactor(FILE_TIMEOUT_MS));
t.test(
  'focused local leader-row TLC route and mutants meet their declared outcomes',
  {timeout: scaleByMachineFactor(FILE_TIMEOUT_MS)},
  (t) => {
    assertFreshModelTlcCases(t, CASES);
    t.end();
  },
);
