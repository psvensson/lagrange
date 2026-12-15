// Worker bootstrap for formation-placement-drain-scenario.js: reuses the
// parent thread's real measured runtimeBuildProvenance() via workerData so
// each worker isolate does not re-hash src/ and the Node binary.
import module from 'node:module';
import {workerData} from 'node:worker_threads';

const PROVENANCE_MODULE_SUFFIX = '/src/diagnostics/runtime-build-provenance.js';

if (workerData?.buildProvenance) {
  globalThis.__lagrangeSharedBuildProvenance = workerData.buildProvenance;
  module.registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith(PROVENANCE_MODULE_SUFFIX)) {
        return {
          format: 'module',
          shortCircuit: true,
          source: [
            'const RUNTIME_BUILD_STATE = Object.freeze(' +
              '{MEASURED: \'measured\', UNAVAILABLE: \'unavailable\'});',
            'const cached = Promise.resolve(globalThis.__lagrangeSharedBuildProvenance);',
            'function runtimeBuildProvenance() { return cached; }',
            'export {RUNTIME_BUILD_STATE, runtimeBuildProvenance};',
          ].join('\n'),
        };
      }
      return nextLoad(url, context);
    },
  });
}

await import('./formation-placement-drain-scenario.js');
