// Feed one batch at a time to each machine in the existing cost plan.
// Starting a remote batch also pays for checkout and graph preparation.
import {measuredAbort} from '../test-execution-thermal.js';
import {THERMAL_REFUSAL_EXIT} from '../checks/wait-for-thermal-headroom.js';
import {DEFAULT_MAX_FILES_PER_BATCH, estimateShardWallMs} from './placement-scheduler.js';

const MAX_FILES = DEFAULT_MAX_FILES_PER_BATCH;
const STARTED = /^(?:placement-pid=|__lagrange_exec_report__:)/mu;
const POLLED = /^thermal: thermal-headroom-exhausted - still over the hold threshold after /u;

function refusedForHeat(outcome, lines, started) {
  return outcome.status === THERMAL_REFUSAL_EXIT && !outcome.reason &&
    lines.some((line) => measuredAbort(line) || (!started && POLLED.test(line)));
}

function workerStarted(outcome, reported) {
  return reported || STARTED.test(outcome.log);
}

async function finishLocally(files, run, cancelled) {
  for (let at = 0; at < files.length && !cancelled(); at += MAX_FILES) {
    if (!await run(files.slice(at, at + MAX_FILES))) return;
  }
}

const SENSITIVE = new Set([
  // Needs host ownership of /tmp (unmapped in a private worker namespace).
  'test/scripts/proof-authority.test.js',
  // Wall-clock and progress controls which failed under paced remote runs.
  'test/partition/partition-cdc-owed-admission-native.test.js',
  'test/partition/learner-promoted-pending-admission-settlement.test.js',
  'test/node/lost-joiner-write-pause-bounded.test.js',
  'test/partition/participant-release-protocol.test.js',
]);

function needsController(file) {
  return SENSITIVE.has(file);
}

function collectShardRequirements(fileCosts) {
  const required = new Set();
  for (const cost of fileCosts) {
    if (!Array.isArray(cost?.requires)) continue;
    for (const item of cost.requires) {
      if (typeof item === 'string' && item.length > 0) required.add(item);
    }
  }
  return [...required].sort();
}

function splitPlan(shards, costs, setupMs, jobsOn) {
  const batches = [];
  for (const {machine, files} of shards) {
    for (let offset = 0; offset < files.length; offset += MAX_FILES) {
      const group = files.slice(offset, offset + MAX_FILES);
      batches.push({machine, files: group});
    }
  }
  function assign(machine, files) {
    const fileCosts = files.map((file) => costs.get(file) ?? {file, jobs: 1, unknown: true});
    const loadMs = estimateShardWallMs(machine, fileCosts, {jobsOn, coldSetupMs: setupMs});
    return {machine, files, loadMs, requires: collectShardRequirements(fileCosts)};
  }
  return {batches, assign};
}

// A synchronous claim removes a batch before yielding to a worker. Prefer
// the host's priced share, then help another free host with matching inputs.
// Refused hosts take no more work. No dispatch after caller cancellation.
async function runBatches({shards, costs, fits, jobsOn, setupMs, run, cancelled}) {
  const byFile = new Map(costs.map((cost) => [cost.file, cost]));
  const {batches, assign} = splitPlan(shards, byFile, setupMs, jobsOn);
  const claim = (machine) => {
    let index = batches.findIndex((batch) => batch.machine === machine);
    if (index < 0 && !machine.tier) {
      index = batches.findIndex((batch) => batch.files.every((file) =>
        fits(machine, byFile.get(file))));
    }
    if (index < 0) return null;
    return assign(machine, batches.splice(index, 1)[0].files);
  };
  const drain = async (machine) => {
    while (!cancelled()) {
      const next = claim(machine);
      if (!next || !await run(next)) return;
    }
  };
  await Promise.all(shards.map(({machine}) => drain(machine)));
  return batches.flatMap((batch) => batch.files);
}

export {
  collectShardRequirements, finishLocally, needsController, refusedForHeat, runBatches,
  workerStarted,
};
