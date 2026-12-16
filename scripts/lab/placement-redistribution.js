// Per-file multi-peer redistribution with per-host batch coalescing,
// micro-shard suppression, and thermally supervised E-core controller overflow.

import {PLACEMENT_TEXT} from './placement-policy.js';

const CONTROLLER_OVERFLOW_JOBS_CAP = 1;
const CONTROLLER_OVERFLOW_SETUP_MS = 0;
const SOURCE_SEPARATOR = ', ';

function adjustQueuedLoad(queuedLoadByHost, host, deltaMs) {
  const next = (queuedLoadByHost.get(host) ?? 0) + deltaMs;
  if (next > 0) queuedLoadByHost.set(host, next);
  else queuedLoadByHost.delete(host);
}

const defaultCostOn = (machine, cost) => cost.ms * machine.speed;

function orderCostsLongestFirst(costs, referenceMs = null) {
  const weight = (cost) => (referenceMs ? referenceMs(cost) : cost.ms) / cost.jobs;
  return [...costs].sort((left, right) =>
    weight(right) - weight(left) || (left.file < right.file ? -1 : 1));
}

function pickPeerShardForCost(peerShards, cost, fits, jobsOn, costOn = defaultCostOn) {
  let best = null;
  let bestFinish = Infinity;
  let bestDelta = 0;
  for (const shard of peerShards) {
    if (!fits(shard.machine, cost)) continue;
    const jobs = jobsOn(shard.machine, cost);
    const delta = costOn(shard.machine, cost) / jobs;
    const openCost = shard.files.length === 0 ? shard.openSetupMs : 0;
    const finish = shard.loadMs + openCost + delta;
    const tie = finish === bestFinish && best && (
      shard.machine.speed < best.machine.speed ||
      (shard.machine.speed === best.machine.speed && shard.machine.name < best.machine.name)
    );
    if (!best || finish < bestFinish || tie) {
      best = shard;
      bestFinish = finish;
      bestDelta = delta;
    }
  }
  return {best, bestFinish, bestDelta};
}

function assignCostsToPeers(priced, peerShards, fits, jobsOn, costOn = defaultCostOn) {
  const unplaceable = [];
  for (const cost of priced) {
    const {best, bestFinish, bestDelta} = pickPeerShardForCost(
      peerShards, cost, fits, jobsOn, costOn,
    );
    if (!best) {
      unplaceable.push(cost.file);
      continue;
    }
    const openCost = best.files.length === 0 ? best.openSetupMs : 0;
    best.files.push(cost.file);
    best.loadMs = bestFinish;
    best.workMs += bestDelta;
    best.addedMs += openCost + bestDelta;
  }
  return unplaceable;
}

function buildPeerShards(peers, queuedLoadByHost, pendingByHost, setupMs) {
  return peers.map((machine) => {
    const queued = queuedLoadByHost?.get(machine.name) ?? 0;
    const alreadyPending = Boolean(pendingByHost?.has(machine.name));
    const openSetupMs = machine.controller ? CONTROLLER_OVERFLOW_SETUP_MS :
      (alreadyPending ? 0 : setupMs);
    return {
      machine, files: [], loadMs: queued, workMs: 0, addedMs: 0, openSetupMs,
    };
  });
}

function findMicroShardCandidate(activeShards, costByFile, fits) {
  const sorted = [...activeShards].sort((left, right) => left.workMs - right.workMs);
  for (const shard of sorted) {
    if (shard.machine.controller || shard.openSetupMs <= 0) continue;
    if (shard.workMs >= shard.openSetupMs) continue;
    const others = activeShards.filter((other) => other !== shard);
    const movable = shard.files.every((file) => {
      const cost = costByFile.get(file);
      return cost && others.some((other) => fits(other.machine, cost));
    });
    if (movable) return shard;
  }
  return null;
}

/**
 * Partition demonstrably unfinished files per-file across all eligible healthy
 * peers (including optional cool controller overflow peer when >= 1 remote
 * peer survives), suppressing redundant micro-shards whose work < setupMs.
 * @param {string[]} unreported
 * @param {{machines: Object[], unhealthy: Set<string>, costs: Object[],
 *   fits: Function, jobsOn: Function, queuedLoadByHost?: Map<string, number>,
 *   pendingByHost?: Map<string, Object>, setupMs: number,
 *   controllerOverflow?: Object|null}} context
 * @return {{shards: Array<{machine: Object, files: string[], loadMs: number,
 *   workMs: number, openSetupMs: number, projectedFinishMs: number}>,
 *   unplaceable: string[]}}
 */
function planPeerRedistribution(unreported, {
  machines, unhealthy, costs, fits, jobsOn, queuedLoadByHost, pendingByHost,
  setupMs, controllerOverflow = null, costOn = defaultCostOn, referenceMs = null,
}) {
  const remotePeers = machines.filter((one) => !unhealthy.has(one.name));
  if (remotePeers.length === 0) return {shards: [], unplaceable: [...unreported]};
  const peers = controllerOverflow && !unhealthy.has(controllerOverflow.name) ?
    [...remotePeers, controllerOverflow] : remotePeers;
  const fileSet = new Set(unreported);
  const priced = orderCostsLongestFirst(
    costs.filter((cost) => fileSet.has(cost.file)), referenceMs,
  );
  const costByFile = new Map(priced.map((cost) => [cost.file, cost]));
  const unpriced = unreported.filter((file) => !costByFile.has(file));
  let survivingPeers = peers;
  let peerShards = buildPeerShards(survivingPeers, queuedLoadByHost, pendingByHost, setupMs);
  let unplaceable = [...unpriced, ...assignCostsToPeers(priced, peerShards, fits, jobsOn, costOn)];
  for (;;) {
    const active = peerShards.filter((shard) => shard.files.length > 0);
    if (active.length <= 1) break;
    const drop = findMicroShardCandidate(active, costByFile, fits);
    if (!drop) break;
    survivingPeers = survivingPeers.filter((machine) => machine.name !== drop.machine.name);
    peerShards = buildPeerShards(survivingPeers, queuedLoadByHost, pendingByHost, setupMs);
    unplaceable = [...unpriced, ...assignCostsToPeers(priced, peerShards, fits, jobsOn, costOn)];
  }
  return {
    shards: peerShards
      .filter((shard) => shard.files.length > 0)
      .map((shard) => ({
        machine: shard.machine,
        files: shard.files,
        loadMs: shard.addedMs,
        workMs: shard.workMs,
        openSetupMs: shard.openSetupMs,
        projectedFinishMs: shard.loadMs,
      })),
    unplaceable,
  };
}

/**
 * Serialize per-physical-host slot reservations so concurrent shards targeting
 * the same peer never contend on machine.lock or duplicate work.
 * @param {string} host
 * @param {Map<string, Promise>} activeByHost
 * @param {Set<string>} unhealthy
 * @return {Promise<{slot: Promise, releaseSlot: Function}|null>}
 */
async function reserveHostSlot(host, activeByHost, unhealthy) {
  for (;;) {
    if (unhealthy.has(host)) return null;
    const active = activeByHost?.get(host);
    if (!active) {
      let releaseSlot;
      const slot = new Promise((resolve) => {
        releaseSlot = resolve;
      });
      activeByHost?.set(host, slot);
      return {slot, releaseSlot};
    }
    await active.catch(() => {});
    if (activeByHost.get(host) === active) activeByHost.delete(host);
  }
}

function controllerOverflowPeer(context) {
  if (!context.controllerOverflow || typeof context.runLocalOverflow !== 'function') {
    return null;
  }
  const headroom = context.controllerHeadroom ? context.controllerHeadroom() : {fit: true};
  if (!headroom?.fit) return null;
  return {
    ...context.controllerOverflow,
    controller: true,
    overflow: true,
    laneJobsCap: CONTROLLER_OVERFLOW_JOBS_CAP,
  };
}

function overflowVerdicts(shard, rawOutcome, context) {
  const status = typeof rawOutcome === 'number' ? rawOutcome : (rawOutcome?.status ?? 1);
  const log = typeof rawOutcome === 'object' && rawOutcome ? (rawOutcome.log ?? '') : '';
  if (!log || typeof context.parseVerdicts !== 'function') {
    return {status, greenCount: 0, redCount: 0, unreported: [...shard.files]};
  }
  const {green, red, unreported} = context.parseVerdicts(shard.files, log);
  return {status, greenCount: green.size, redCount: red.size, unreported};
}

async function runControllerOverflowShard(shard, context, releaseSlotOnce) {
  const host = shard.machine.name;
  const rawOutcome = await context.runLocalOverflow(shard.files);
  const {status, greenCount, redCount, unreported} = overflowVerdicts(shard, rawOutcome, context);
  if (status === 0) {
    releaseSlotOnce();
    return [{
      shard,
      controllerLocal: true,
      accounting: {
        host, assigned: shard.files.length, completed: shard.files.length,
        failed: 0, redistributed: 0, outstanding: 0,
      },
    }];
  }
  if (context.thermalExit !== undefined && status === context.thermalExit) {
    context.unhealthy.add(host);
    releaseSlotOnce();
    context.write(`${PLACEMENT_TEXT.PREFIX}${PLACEMENT_TEXT.THERMAL_UNFIT}${host}`);
    if (redCount > 0) context.statuses?.push(1);
    if (unreported.length === 0) {
      return [{
        shard,
        controllerLocal: true,
        accounting: {
          host, assigned: shard.files.length, completed: greenCount,
          failed: redCount, redistributed: 0, outstanding: 0,
        },
      }];
    }
    const moved = await runPeerRedistribution(
      unreported, host, PLACEMENT_TEXT.REFUSED_HOT, context,
    );
    const reportedFiles = shard.files.filter((file) => !unreported.includes(file));
    return [{
      shard: {...shard, files: reportedFiles},
      controllerLocal: true,
      accounting: {
        host, assigned: shard.files.length, completed: greenCount, failed: redCount,
        redistributed: moved.redistributedCount, outstanding: moved.outstandingCount,
      },
    }, ...moved.entries];
  }
  releaseSlotOnce();
  context.statuses?.push(status);
  const completed = greenCount > 0 || redCount > 0 ? greenCount : 0;
  const failed = greenCount > 0 || redCount > 0 ?
    redCount + unreported.length : shard.files.length;
  return [{
    shard,
    controllerLocal: true,
    accounting: {
      host, assigned: shard.files.length, completed, failed, redistributed: 0, outstanding: 0,
    },
  }];
}

function resolveBatchWaiters(batch, entries, unplaceableFiles) {
  const unplaceableSet = new Set(unplaceableFiles);
  batch.waiters.forEach((waiter, index) => {
    const waiterUnplaced = waiter.files.filter((file) => unplaceableSet.has(file));
    waiter.resolve({
      entries: index === 0 ? entries : [],
      placedCount: waiter.files.length - waiterUnplaced.length,
      unplaceableCount: waiterUnplaced.length,
      unplaceableFiles: waiterUnplaced,
    });
  });
}

async function executeCoalescedBatch(batch, context) {
  const host = batch.machine.name;
  const reserved = await reserveHostSlot(host, context.activeByHost, context.unhealthy);
  if (context.pendingByHost.get(host) === batch) context.pendingByHost.delete(host);
  const totalQueuedMs = batch.openSetupMs + batch.workMs;
  const sourceLabel = [...batch.sources].join(SOURCE_SEPARATOR);
  const shard = {
    machine: batch.machine,
    files: [...batch.files],
    loadMs: totalQueuedMs,
  };
  let released = false;
  const release = (slot, releaseSlot) => {
    if (released) return;
    released = true;
    if (context.activeByHost.get(host) === slot) context.activeByHost.delete(host);
    adjustQueuedLoad(context.queuedLoadByHost, host, -totalQueuedMs);
    releaseSlot();
  };
  if (!reserved) {
    adjustQueuedLoad(context.queuedLoadByHost, host, -totalQueuedMs);
    const fallback = await runPeerRedistribution(
      shard.files, sourceLabel, batch.reason, context,
    );
    resolveBatchWaiters(batch, fallback.entries, fallback.unplaceableFiles);
    return;
  }
  const {slot, releaseSlot} = reserved;
  const releaseOnce = () => release(slot, releaseSlot);
  context.write(`${PLACEMENT_TEXT.PREFIX}${host}: ${shard.files.length} files, ` +
    `~${context.minutes(shard.loadMs)} min${PLACEMENT_TEXT.MOVED_FROM}${sourceLabel}` +
    `${PLACEMENT_TEXT.MOVED_CLOSE}`);
  try {
    const entries = batch.machine.controller ?
      await runControllerOverflowShard(shard, context, releaseOnce) :
      await startAndFollowRemote(shard, context, releaseOnce);
    resolveBatchWaiters(batch, entries, []);
  } catch (error) {
    releaseOnce();
    for (const waiter of batch.waiters) waiter.reject(error);
  }
}

async function startAndFollowRemote(shard, context, onDone) {
  let moved;
  try {
    moved = await context.startShard(shard);
  } catch (error) {
    onDone();
    throw error;
  }
  context.runs.push(moved);
  moved.done.finally(onDone);
  return context.followShard(shard, moved);
}

function enqueueCoalescedShard(next, sourceName, reason, context) {
  const host = next.machine.name;
  const pendingByHost = context.pendingByHost;
  let batch = pendingByHost.get(host);
  const promise = new Promise((resolve, reject) => {
    if (batch) {
      const existing = new Set(batch.files);
      const addedFiles = next.files.filter((file) => !existing.has(file));
      batch.files.push(...addedFiles);
      batch.sources.add(sourceName);
      batch.workMs += next.workMs;
      adjustQueuedLoad(context.queuedLoadByHost, host, next.workMs);
      batch.waiters.push({files: next.files, resolve, reject});
      return;
    }
    const openSetupMs = next.machine.controller ? CONTROLLER_OVERFLOW_SETUP_MS : context.setupMs;
    batch = {
      machine: next.machine,
      files: [...next.files],
      sources: new Set([sourceName]),
      reason,
      openSetupMs,
      workMs: next.workMs,
      waiters: [{files: next.files, resolve, reject}],
    };
    pendingByHost.set(host, batch);
    adjustQueuedLoad(context.queuedLoadByHost, host, openSetupMs + next.workMs);
    executeCoalescedBatch(batch, context);
  });
  return promise;
}

/**
 * Partition demonstrably unfinished files across eligible healthy peers (and
 * optionally the cool E-core controller at jobs=1 when >= 1 remote peer
 * survives), coalescing queued work per host so busy peers execute one merged
 * batch rather than repeated micro-shards.
 * @param {string[]} unreported
 * @param {string} sourceName
 * @param {string} reason
 * @param {Object} context
 * @return {Promise<{entries: Object[], redistributedCount: number,
 *   outstandingCount: number, unplaceableFiles: string[]}>}
 */
async function runPeerRedistribution(unreported, sourceName, reason, context) {
  const pendingByHost = context.pendingByHost ?? new Map();
  context.pendingByHost = pendingByHost;
  const plan = planPeerRedistribution(unreported, {
    machines: context.machines,
    unhealthy: context.unhealthy,
    costs: context.costs,
    fits: context.fits,
    jobsOn: context.jobsOn,
    queuedLoadByHost: context.queuedLoadByHost,
    pendingByHost,
    setupMs: context.setupMs,
    controllerOverflow: controllerOverflowPeer(context),
    costOn: context.costOn,
    referenceMs: context.referenceMs,
  });
  if (plan.unplaceable.length > 0) {
    context.write(`${PLACEMENT_TEXT.PREFIX}${sourceName}: ${plan.unplaceable.length}` +
      `${PLACEMENT_TEXT.UNREPORTED}${reason}${PLACEMENT_TEXT.NO_NEXT_HOST}`);
    context.leftover.push(...plan.unplaceable);
  }
  if (plan.shards.length === 0) {
    return {
      entries: [],
      redistributedCount: 0,
      outstandingCount: plan.unplaceable.length,
      unplaceableFiles: plan.unplaceable,
    };
  }
  const outcomes = await Promise.all(
    plan.shards.map((next) => enqueueCoalescedShard(next, sourceName, reason, context)),
  );
  return {
    entries: outcomes.flatMap((one) => one.entries),
    redistributedCount: outcomes.reduce((sum, one) => sum + one.placedCount, 0),
    outstandingCount: plan.unplaceable.length +
      outcomes.reduce((sum, one) => sum + one.unplaceableCount, 0),
    unplaceableFiles: [
      ...plan.unplaceable,
      ...outcomes.flatMap((one) => one.unplaceableFiles ?? []),
    ],
  };
}

function trackInitialRemoteShards(remote, started, context) {
  remote.forEach((shard, index) => {
    const done = started[index].done;
    context.activeByHost.set(shard.machine.name, done);
    adjustQueuedLoad(context.queuedLoadByHost, shard.machine.name, shard.loadMs);
    done.finally(() => {
      if (context.activeByHost.get(shard.machine.name) === done) {
        context.activeByHost.delete(shard.machine.name);
      }
      adjustQueuedLoad(context.queuedLoadByHost, shard.machine.name, -shard.loadMs);
    });
  });
}

function createLocalOverflowRunner(runHere, write, newline) {
  return async (planned) => {
    const lines = [];
    const onLine = (_stream, line) => {
      lines.push(line);
      write(line);
    };
    const status = await runHere(planned,
      {laneJobsCap: CONTROLLER_OVERFLOW_JOBS_CAP, pinEfficiencyCores: true, onLine});
    return {status, log: lines.join(newline)};
  };
}

function startAndTrackInitialRemote(remote, startShard, context) {
  return Promise.all(remote.map(async (shard) => {
    const one = await startShard(shard, context);
    context.runs.push(one);
    return one;
  })).then((started) => {
    trackInitialRemoteShards(remote, started, context);
    return started;
  });
}

function trackControllerActive(name, done, activeByHost) {
  if (!done) return;
  activeByHost.set(name, done);
  done.finally(() => {
    if (activeByHost.get(name) === done) activeByHost.delete(name);
  });
}

function createPlacementContext({
  deps, sha, forward, costs, write, executionReportFile, machines, thermalExit,
  parseVerdicts, controller, runHere, newline, costOn = defaultCostOn, referenceMs = null,
}) {
  const exitCodes = [];
  return {
    deps, sha, forward, costs, write, executionReportFile, machines,
    unhealthy: new Set(), activeByHost: new Map(), pendingByHost: new Map(),
    queuedLoadByHost: new Map(), runs: [], leftover: [], unsettled: [], statuses: exitCodes,
    thermalExit, parseVerdicts, costOn, referenceMs,
    controllerOverflow: deps.controllerHeadroom && deps.runLocalChild ? controller : null,
    controllerHeadroom: deps.controllerHeadroom,
    runLocalOverflow: createLocalOverflowRunner(runHere, write, newline),
  };
}

function reportPlacement({files, shards, headroom, aloneMs, write, controllerName, minutes}) {
  if (!headroom.fit) write(`${PLACEMENT_TEXT.PREFIX}${controllerName}: ${headroom.reason}`);
  write(`${PLACEMENT_TEXT.PREFIX}${files.length} files over ${shards.length} machines, ` +
    `~${minutes(Math.max(...shards.map((shard) => shard.loadMs)))} min ` +
    `(controller alone ~${minutes(aloneMs)} min)`);
  for (const shard of shards) {
    write(`${PLACEMENT_TEXT.PREFIX}${shard.machine.name}: ${shard.files.length} files, ` +
      `~${minutes(shard.loadMs)} min`);
  }
}

export {
  createPlacementContext,
  planPeerRedistribution,
  reportPlacement,
  reserveHostSlot,
  runPeerRedistribution,
  startAndTrackInitialRemote,
  trackControllerActive,
};
