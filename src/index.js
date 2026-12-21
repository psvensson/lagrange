/**
 * Daemon-only process adapter. Reusable startup lives in
 * `lagrange-runtime-startup.js` and owns no process lifecycle policy.
 */
import './boot/load-env.js';
import {assertSupportedNodeRuntime} from './boot/node-runtime-support.js';
import {EventLoopGapWatchdog} from './diagnostics/event-loop-gap-watchdog.js';
import {checkVersionFlag} from './entrypoint-runtime-options.js';
import {
  ENTRYPOINT_TEXT,
  ENTRYPOINT_VERSION,
} from './constants/entrypoint.js';

function snapshotProcessEnvironment() {
  const snapshot = Object.create(null);
  for (const [key, value] of Object.entries(process.env)) {
    snapshot[key] = value;
  }
  return Object.freeze(snapshot);
}

const COORDINATOR_MERGE_WORKER_FLAG = '--lagrange-coordinator-merge-worker';
const SHUTDOWN_FAILURE_MESSAGE = 'Failed to shutdown Lagrange runtime cleanly';

async function main() {
  if (process.argv.includes(COORDINATOR_MERGE_WORKER_FLAG)) {
    assertSupportedNodeRuntime();
    await import('./query/distributed/coordinator-merge-process.js');
    return;
  }
  if (checkVersionFlag(ENTRYPOINT_VERSION)) return;
  assertSupportedNodeRuntime();

  const [
    {
      createShutdownSignalHandler,
      parseCommandLineArgs,
      registerProcessLifecycleDiagnostics,
      registerShutdownSignalHandlers,
      scheduleStartupLivenessPulse,
    },
    {startLagrangeRuntime},
  ] = await Promise.all([
    import('./entrypoint-runtime-helpers.js'),
    import('./lagrange-runtime-startup.js'),
  ]);

  const cliArgs = parseCommandLineArgs();
  const environment = snapshotProcessEnvironment();
  const eventLoopGapWatchdog = new EventLoopGapWatchdog();
  eventLoopGapWatchdog.start();

  const runtime = await startLagrangeRuntime({
    cliArgs,
    configuration: Object.freeze(Object.create(null)),
    environment,
  });
  if (runtime.dryRun === true) {
    // The dry run's own verdict decides the exit; nothing else runs after it.
    process.exitCode = runtime.exitCode;
    return;
  }

  registerProcessLifecycleDiagnostics(runtime.logger, () => ({
    nodeId: runtime.nodeId,
    pid: process.pid,
  }));
  scheduleStartupLivenessPulse(runtime);
  const handleShutdownSignal = createShutdownSignalHandler({
    failureMessage: SHUTDOWN_FAILURE_MESSAGE,
    logger: runtime.logger,
    shutdownRuntime: runtime.shutdownRuntime,
  });
  registerShutdownSignalHandlers(handleShutdownSignal);
}

main().catch((error) => {
  console.error(`${ENTRYPOINT_TEXT.FATAL_ERROR_PREFIX}`, error);
  process.exit(1);
});
