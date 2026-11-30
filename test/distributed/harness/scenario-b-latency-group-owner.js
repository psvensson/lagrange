const arrayEvery = Function.call.bind(Array.prototype.every);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayPush = Function.call.bind(Array.prototype.push);
const arraySort = Function.call.bind(Array.prototype.sort);
const stringIncludes = Function.call.bind(String.prototype.includes);
const objectValues = Object.values;

export const SCENARIO_B_TOPOLOGY_PROFILE = Object.freeze({
  SINGLE_ZONE_RF3: 'single-zone-rf3',
  THREE_ISLAND_FIVE_NODE_RF3: 'three-island-five-node-rf3',
});

export const SCENARIO_B_COORDINATOR_PLACEMENT = Object.freeze({
  COLOCATED_LAGRANGE: 'colocated-lagrange',
  CENTRALIZED_TIDB_COORDINATOR: 'centralized-tidb-coordinator',
  DISTRIBUTED_ISLAND_TIDB_COORDINATORS: 'distributed-island-tidb-coordinators',
});

function resolveNodeGroup(nodes, nodeId) {
  if (nodes && typeof nodes === 'object') {
    if (nodes[nodeId]) {
      const entry = nodes[nodeId];
      return typeof entry === 'string' ? entry : (entry.latencyGroup || entry.group);
    }
    if (Array.isArray(nodes)) {
      const found = arrayFind(nodes, (n) => n.nodeId === nodeId || n.id === nodeId);
      if (found) return found.latencyGroup || found.group;
    }
  }
  throw new RangeError(`Unknown node: ${nodeId}`);
}

function resolveOneWayDelay(matrix, fromGroup, toGroup, intraDelay, interDelay) {
  const key = `${fromGroup}->${toGroup}`;
  if (matrix && typeof matrix === 'object') {
    if (matrix[key] && typeof matrix[key].oneWayDelayMs === 'number') {
      return matrix[key].oneWayDelayMs;
    }
    if (Array.isArray(matrix)) {
      const found = arrayFind(matrix, (l) => l.fromGroup === fromGroup && l.toGroup === toGroup);
      if (found && typeof found.oneWayDelayMs === 'number') return found.oneWayDelayMs;
    }
  }
  return fromGroup === toGroup ? intraDelay : interDelay;
}

function resolveTopologyOptions(options) {
  const topologyProfile = options.topologyProfile ||
    SCENARIO_B_TOPOLOGY_PROFILE.THREE_ISLAND_FIVE_NODE_RF3;
  if (!arrayIncludes(objectValues(SCENARIO_B_TOPOLOGY_PROFILE), topologyProfile)) {
    throw new RangeError(`Unknown topologyProfile: ${topologyProfile}`);
  }
  const coordinatorPlacement = options.coordinatorPlacement ||
    SCENARIO_B_COORDINATOR_PLACEMENT.DISTRIBUTED_ISLAND_TIDB_COORDINATORS;
  if (!arrayIncludes(objectValues(SCENARIO_B_COORDINATOR_PLACEMENT), coordinatorPlacement)) {
    throw new RangeError(`Unknown coordinatorPlacement: ${coordinatorPlacement}`);
  }

  const intraIslandRttMs = typeof options.intraIslandRttMs === 'number' ?
    options.intraIslandRttMs : 0.4;
  const interIslandRttMs = typeof options.interIslandRttMs === 'number' ?
    options.interIslandRttMs : 12;
  return {
    topologyProfile,
    coordinatorPlacement,
    intraIslandRttMs,
    interIslandRttMs,
    intraOneWay: intraIslandRttMs / 2,
    interOneWay: interIslandRttMs / 2,
    isSingleZone: topologyProfile === SCENARIO_B_TOPOLOGY_PROFILE.SINGLE_ZONE_RF3,
  };
}

function buildTopologyNodes(isSingleZone) {
  const latencyGroups = Object.freeze(
    isSingleZone ? ['island-a'] : ['island-a', 'island-b', 'island-c'],
  );
  const nodeDefs = isSingleZone ?
    [['node-1', 'island-a'], ['node-2', 'island-a'], ['node-3', 'island-a']] :
    [
      ['node-1', 'island-a'], ['node-2', 'island-a'],
      ['node-3', 'island-b'], ['node-4', 'island-b'], ['node-5', 'island-c'],
    ];

  const nodes = [];
  for (let i = 0; i < nodeDefs.length; i += 1) {
    const [nodeId, latencyGroup] = nodeDefs[i];
    const n = Object.freeze({nodeId, latencyGroup, group: latencyGroup});
    arrayPush(nodes, n);
    nodes[nodeId] = n;
  }
  return {latencyGroups, nodes: Object.freeze(nodes)};
}

function resolveCoordinatorNodes(coordinatorPlacement, isSingleZone, nodes) {
  if (coordinatorPlacement === SCENARIO_B_COORDINATOR_PLACEMENT.COLOCATED_LAGRANGE) {
    return {
      coordinatorNodes: Object.freeze(arrayMap(nodes, (n) => n.nodeId)),
      distributedCoordinatorFairnessSatisfied: true,
    };
  }
  if (
    coordinatorPlacement === SCENARIO_B_COORDINATOR_PLACEMENT.DISTRIBUTED_ISLAND_TIDB_COORDINATORS
  ) {
    return {
      coordinatorNodes: Object.freeze(isSingleZone ? ['node-1'] : ['node-1', 'node-3', 'node-5']),
      distributedCoordinatorFairnessSatisfied: true,
    };
  }
  return {
    coordinatorNodes: Object.freeze(['node-1']),
    distributedCoordinatorFairnessSatisfied: isSingleZone,
  };
}

function buildNetemLink(fromGroup, toGroup, delays) {
  const crossIsland = fromGroup !== toGroup;
  const oneWayDelayMs = crossIsland ? delays.interOneWay : delays.intraOneWay;
  const rttMs = crossIsland ? delays.interIslandRttMs : delays.intraIslandRttMs;
  const intraSpec = delays.intraIslandRttMs === 0.4 ? 'delay 0.2ms' : `delay ${delays.intraOneWay}ms`;
  const tcNetemSpec = crossIsland ? `delay ${delays.interOneWay}ms` : intraSpec;
  return Object.freeze({
    fromGroup, toGroup, crossIsland, oneWayDelayMs, rttMs, tcNetemSpec,
  });
}

function buildNetemMatrix(latencyGroups, delays) {
  const matrix = [];
  for (let i = 0; i < latencyGroups.length; i += 1) {
    for (let j = 0; j < latencyGroups.length; j += 1) {
      const fromGroup = latencyGroups[i];
      const toGroup = latencyGroups[j];
      const link = buildNetemLink(fromGroup, toGroup, delays);
      arrayPush(matrix, link);
      matrix[`${fromGroup}->${toGroup}`] = link;
    }
  }
  return Object.freeze(matrix);
}

export function buildScenarioBLatencyGroupTopology(options = {}) {
  const opts = resolveTopologyOptions(options);
  const {latencyGroups, nodes} = buildTopologyNodes(opts.isSingleZone);
  const {
    coordinatorNodes,
    distributedCoordinatorFairnessSatisfied,
  } = resolveCoordinatorNodes(opts.coordinatorPlacement, opts.isSingleZone, nodes);
  const netemLinkMatrix = buildNetemMatrix(latencyGroups, opts);

  return Object.freeze({
    topologyProfile: opts.topologyProfile,
    coordinatorPlacement: opts.coordinatorPlacement,
    replicationFactor: 3,
    nodeCount: nodes.length,
    latencyGroupCount: latencyGroups.length,
    latencyGroups,
    nodes,
    coordinatorNodes,
    distributedCoordinatorFairnessSatisfied,
    netemLinkMatrix,
    interGroupOneWayDelayMs: opts.isSingleZone ? 0 : opts.interOneWay,
    intraGroupOneWayDelayMs: opts.intraOneWay,
    intraIslandRttMs: opts.intraIslandRttMs,
    interIslandRttMs: opts.interIslandRttMs,
  });
}

export function createScenarioBEdgeAccountingWindow(options = {}) {
  const topology = options.topology;
  if (!topology || typeof topology !== 'object' || !topology.nodes || !topology.latencyGroups) {
    throw new TypeError('topology must be an object with nodes and latencyGroups');
  }
  return {
    windowId: options.windowId || 'scenario-b-measure-window-1',
    topology,
    startedAtMs: typeof options.startedAtMs === 'number' ? options.startedAtMs : 0,
    closed: false,
    transfers: [],
  };
}

export function recordScenarioBShapedEdgeTransfer(windowState, transfer = {}) {
  if (!windowState || windowState.closed === true) {
    throw new Error('Accounting window is closed or invalid');
  }
  const fromGroup = resolveNodeGroup(windowState.topology.nodes, transfer.fromNodeId);
  const toGroup = resolveNodeGroup(windowState.topology.nodes, transfer.toNodeId);
  const crossIsland = fromGroup !== toGroup;
  const intraDelay = (windowState.topology.intraIslandRttMs || 0.4) / 2;
  const interDelay = (windowState.topology.interIslandRttMs || 12) / 2;
  const oneWayDelayMs = resolveOneWayDelay(
    windowState.topology.netemLinkMatrix, fromGroup, toGroup, intraDelay, interDelay,
  );

  const entry = Object.freeze({
    fromNodeId: transfer.fromNodeId, toNodeId: transfer.toNodeId,
    fromGroup, toGroup, directionKey: `${fromGroup}->${toGroup}`,
    crossIsland, packets: Number(transfer.packets ?? 1), bytes: Number(transfer.bytes ?? 0),
    oneWayDelayMs, phase: transfer.phase || 'stage-rpc',
  });
  arrayPush(windowState.transfers, entry);
  return entry;
}

function accumulateWindowTransfers(transfers) {
  let totalPackets = 0;
  let totalBytes = 0;
  let crossIslandPackets = 0;
  let crossIslandBytes = 0;
  let intraIslandPackets = 0;
  let intraIslandBytes = 0;
  const directionMap = Object.create(null);

  for (let i = 0; i < transfers.length; i += 1) {
    const t = transfers[i];
    const pkts = Number(t.packets) || 0;
    const b = Number(t.bytes) || 0;
    totalPackets += pkts;
    totalBytes += b;
    if (t.crossIsland) {
      crossIslandPackets += pkts;
      crossIslandBytes += b;
    } else {
      intraIslandPackets += pkts;
      intraIslandBytes += b;
    }
    const key = t.directionKey;
    if (!directionMap[key]) {
      directionMap[key] = {
        directionKey: key, fromGroup: t.fromGroup, toGroup: t.toGroup,
        crossIsland: t.crossIsland, packets: 0, bytes: 0,
      };
    }
    directionMap[key].packets += pkts;
    directionMap[key].bytes += b;
  }
  return {
    totalPackets, totalBytes, crossIslandPackets, crossIslandBytes,
    intraIslandPackets, intraIslandBytes, directionMap,
  };
}

export function closeScenarioBEdgeAccountingWindow(windowState, options = {}) {
  windowState.closed = true;
  const endedAtMs = typeof options.endedAtMs === 'number' && Number.isFinite(options.endedAtMs) ?
    options.endedAtMs :
    windowState.startedAtMs;
  const completedRequests =
    typeof options.completedRequests === 'number' &&
    Number.isFinite(options.completedRequests) &&
    options.completedRequests >= 0 ?
      options.completedRequests :
      0;

  const {
    totalPackets, totalBytes, crossIslandPackets, crossIslandBytes,
    intraIslandPackets, intraIslandBytes, directionMap,
  } = accumulateWindowTransfers(windowState.transfers || []);

  const crossIslandBytesPerRequest = completedRequests > 0 ?
    crossIslandBytes / completedRequests : null;
  const crossIslandPacketsPerRequest = completedRequests > 0 ?
    crossIslandPackets / completedRequests : null;

  const dirKeys = Object.keys(directionMap);
  arraySort(dirKeys, (a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
  const byDirection = Object.freeze(arrayMap(dirKeys, (k) => Object.freeze(directionMap[k])));

  return Object.freeze({
    windowId: windowState.windowId,
    durationMs: Math.max(0, endedAtMs - windowState.startedAtMs),
    completedRequests, totalPackets, totalBytes,
    crossIslandPackets, crossIslandBytes, intraIslandPackets, intraIslandBytes,
    crossIslandBytesPerRequest, crossIslandPacketsPerRequest, byDirection,
  });
}

function resolveDecisionCostParams(options) {
  const topology = options.topology;
  if (!topology || typeof topology !== 'object') {
    throw new TypeError('options.topology is required');
  }
  const topologyProfile = topology.topologyProfile;
  if (!arrayIncludes(objectValues(SCENARIO_B_TOPOLOGY_PROFILE), topologyProfile)) {
    throw new RangeError(`Unknown topologyProfile: ${topologyProfile}`);
  }
  const coordinatorPlacement = topology.coordinatorPlacement;
  if (!arrayIncludes(objectValues(SCENARIO_B_COORDINATOR_PLACEMENT), coordinatorPlacement)) {
    throw new RangeError(`Unknown coordinatorPlacement: ${coordinatorPlacement}`);
  }

  const shape = options.shape || 'sequential';
  const stageCount = typeof options.stageCount === 'number' ? options.stageCount : 3;
  const candidateRowsPerStage = typeof options.candidateRowsPerStage === 'number' ?
    options.candidateRowsPerStage : 16;
  const rowBytes = typeof options.rowBytes === 'number' ? options.rowBytes : 256;
  const decisionPayloadBytes = typeof options.decisionPayloadBytes === 'number' ?
    options.decisionPayloadBytes : 384;
  const isSingleZone = topologyProfile === SCENARIO_B_TOPOLOGY_PROFILE.SINGLE_ZONE_RF3;

  return {
    topology,
    topologyProfile,
    coordinatorPlacement,
    shape,
    stageCount,
    candidateRowsPerStage,
    rowBytes,
    decisionPayloadBytes,
    isSingleZone,
  };
}

function resolveOneWayDelayMs(topology, isSingleZone) {
  if (typeof topology.interGroupOneWayDelayMs === 'number' && !isSingleZone) {
    return topology.interGroupOneWayDelayMs;
  }
  return (topology.interIslandRttMs || 12) / 2;
}

function resolveRemoteStages(shape, stageCount) {
  if (shape === 'local-only') return 0;
  if (shape === 'one-remote-stage') return 1;
  return Math.max(1, stageCount - 1);
}

function computePlacementCost(placement, shape, remoteStages, context) {
  const {candidateRowsPerStage, rowBytes, decisionPayloadBytes, oneWayDelayMs} = context;
  if (placement === SCENARIO_B_COORDINATOR_PLACEMENT.COLOCATED_LAGRANGE) {
    if (shape === 'local-only') return {hops: 0, bytes: 0, delayMs: 0};
    const hops = remoteStages;
    return {hops, bytes: remoteStages * 96, delayMs: hops * oneWayDelayMs};
  }
  if (placement === SCENARIO_B_COORDINATOR_PLACEMENT.DISTRIBUTED_ISLAND_TIDB_COORDINATORS) {
    if (shape === 'local-only') return {hops: 0, bytes: 0, delayMs: 0};
    const hops = remoteStages * 2;
    const bytes = remoteStages * (candidateRowsPerStage * rowBytes);
    return {hops, bytes, delayMs: hops * oneWayDelayMs};
  }
  if (placement === SCENARIO_B_COORDINATOR_PLACEMENT.CENTRALIZED_TIDB_COORDINATOR) {
    if (shape === 'local-only') {
      return {hops: 1, bytes: decisionPayloadBytes, delayMs: oneWayDelayMs};
    }
    const hops = remoteStages * 2 + 1;
    const stageBatchBytes = remoteStages * (candidateRowsPerStage * rowBytes);
    const bytes = stageBatchBytes + decisionPayloadBytes;
    return {hops, bytes, delayMs: hops * oneWayDelayMs};
  }
  return {hops: 0, bytes: 0, delayMs: 0};
}

function computeCrossIslandDecisionCost(params, remoteStages, oneWayDelayMs) {
  if (params.isSingleZone) {
    return {crossIslandHops: 0, crossIslandBytesTransferred: 0, estimatedNetworkDelayMs: 0};
  }
  const cost = computePlacementCost(params.coordinatorPlacement, params.shape, remoteStages, {
    candidateRowsPerStage: params.candidateRowsPerStage,
    rowBytes: params.rowBytes,
    decisionPayloadBytes: params.decisionPayloadBytes,
    oneWayDelayMs,
  });
  return {
    crossIslandHops: cost.hops,
    crossIslandBytesTransferred: cost.bytes,
    estimatedNetworkDelayMs: cost.delayMs,
  };
}

export function evaluateScenarioBLatencyGroupDecisionCost(options = {}) {
  const params = resolveDecisionCostParams(options);
  const oneWayDelayMs = resolveOneWayDelayMs(params.topology, params.isSingleZone);
  const remoteStages = resolveRemoteStages(params.shape, params.stageCount);
  const cost = computeCrossIslandDecisionCost(params, remoteStages, oneWayDelayMs);

  return Object.freeze({
    topologyProfile: params.topologyProfile,
    coordinatorPlacement: params.coordinatorPlacement,
    shape: params.shape,
    distributedCoordinatorFairnessSatisfied:
      params.topology.distributedCoordinatorFairnessSatisfied,
    crossIslandHops: cost.crossIslandHops,
    crossIslandBytesTransferred: cost.crossIslandBytesTransferred,
    estimatedNetworkDelayMs: cost.estimatedNetworkDelayMs,
    compactFinalDecisionBytes: params.decisionPayloadBytes,
  });
}

function resolveHostIface(hostMetaByIp, host) {
  const meta = hostMetaByIp instanceof Map ? hostMetaByIp.get(host) : hostMetaByIp?.[host];
  const iface = meta?.primaryIface;
  if (typeof iface !== 'string' || iface === '') {
    throw new Error(`No primary interface recorded for host ${host}`);
  }
  return iface;
}

export async function restoreScenarioBLatencyGroupImpairment({
  hosts,
  hostMetaByIp,
  sshRun,
  opts = {},
}) {
  const uniqueHosts = [...new Set(hosts || [])];
  const outcomes = [];
  for (let i = 0; i < uniqueHosts.length; i += 1) {
    const host = uniqueHosts[i];
    const iface = resolveHostIface(hostMetaByIp, host);
    await sshRun(host, opts, `sudo -n tc qdisc del dev ${iface} root`);
    const qdisc = String(await sshRun(host, opts, `tc qdisc show dev ${iface}`));
    const removed = !stringIncludes(qdisc, 'netem');
    arrayPush(outcomes, Object.freeze({host, iface, removed, qdisc}));
  }
  return Object.freeze({
    restored: arrayEvery(outcomes, (o) => o.removed),
    hosts: Object.freeze(outcomes),
  });
}

function collectDistinctTopologyHosts(nodes, hostByNodeId) {
  const hosts = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const nodeId = nodes[i].nodeId;
    const host = hostByNodeId instanceof Map ?
      hostByNodeId.get(nodeId) : hostByNodeId?.[nodeId];
    if (typeof host === 'string' && host !== '' && !arrayIncludes(hosts, host)) {
      arrayPush(hosts, host);
    }
  }
  return hosts;
}

async function applyNetemOnSingleHost({host, hostMetaByIp, sshRun, opts, oneWayDelayMs}) {
  const iface = resolveHostIface(hostMetaByIp, host);
  await sshRun(
    host,
    opts,
    `sudo -n tc qdisc replace dev ${iface} root netem delay ${oneWayDelayMs}ms`,
  );
  const qdisc = String(await sshRun(host, opts, `tc qdisc show dev ${iface}`));
  if (!stringIncludes(qdisc, 'netem')) {
    throw new Error(`tc qdisc show on ${host} (${iface}) did not confirm netem: ${qdisc}`);
  }
  return Object.freeze({host, iface, oneWayDelayMs, qdisc});
}

export async function applyScenarioBLatencyGroupImpairment({
  topology,
  hostByNodeId,
  hostMetaByIp,
  sshRun,
  opts = {},
}) {
  if (!topology || typeof topology !== 'object') {
    throw new TypeError('topology is required');
  }
  const hosts = collectDistinctTopologyHosts(topology.nodes || [], hostByNodeId);
  const oneWayDelayMs = Number(topology.interGroupOneWayDelayMs || 0);
  if (oneWayDelayMs <= 0 || hosts.length < 2) {
    return Object.freeze({
      applied: false,
      oneWayDelayMs: 0,
      hosts: Object.freeze(hosts),
      verified: Object.freeze([]),
    });
  }
  const verified = [];
  try {
    for (let i = 0; i < hosts.length; i += 1) {
      arrayPush(
        verified,
        await applyNetemOnSingleHost({
          host: hosts[i],
          hostMetaByIp,
          sshRun,
          opts,
          oneWayDelayMs,
        }),
      );
    }
    return Object.freeze({
      applied: true,
      oneWayDelayMs,
      rttMs: topology.interIslandRttMs,
      hosts: Object.freeze(hosts),
      verified: Object.freeze(verified),
    });
  } catch (error) {
    await restoreScenarioBLatencyGroupImpairment({hosts, hostMetaByIp, sshRun, opts});
    throw error;
  }
}

function computeEdgeCounterDelta(afterEntry, prevEntry) {
  const deltaPackets = Math.max(
    0, Number(afterEntry.packets || 0) - Number(prevEntry?.packets || 0),
  );
  const deltaBytes = Math.max(0, Number(afterEntry.bytes || 0) - Number(prevEntry?.bytes || 0));
  return {deltaPackets, deltaBytes};
}

export function diffScenarioBEdgeCountersIntoWindow(
  windowState,
  beforeCounters = [],
  afterCounters = [],
) {
  const beforeByEdge = new Map();
  for (let i = 0; i < beforeCounters.length; i += 1) {
    const b = beforeCounters[i];
    beforeByEdge.set(`${b.fromNodeId}->${b.toNodeId}`, b);
  }
  const recorded = [];
  for (let i = 0; i < afterCounters.length; i += 1) {
    const a = afterCounters[i];
    const prev = beforeByEdge.get(`${a.fromNodeId}->${a.toNodeId}`);
    const {deltaPackets, deltaBytes} = computeEdgeCounterDelta(a, prev);
    if (deltaBytes > 0 || deltaPackets > 0) {
      arrayPush(
        recorded,
        recordScenarioBShapedEdgeTransfer(windowState, {
          fromNodeId: a.fromNodeId,
          toNodeId: a.toNodeId,
          packets: deltaPackets,
          bytes: deltaBytes,
          phase: a.phase || 'stage-rpc',
        }),
      );
    }
  }
  return Object.freeze(recorded);
}

export async function withScenarioBLatencyGroupImpairment(options, runUnderImpairment) {
  const {
    topology,
    hostByNodeId,
    hostMetaByIp,
    sshRun,
    opts = {},
    readEdgeCounters = null,
    windowId = 'scenario-b-impaired-window',
  } = options;
  const impairment = await applyScenarioBLatencyGroupImpairment({
    topology,
    hostByNodeId,
    hostMetaByIp,
    sshRun,
    opts,
  });
  const windowState = createScenarioBEdgeAccountingWindow({
    topology,
    windowId,
    startedAtMs: 0,
  });
  let restoration = null;
  let primaryError = null;
  let runOutcome = null;
  let edgeSummary = null;
  try {
    const beforeCounters = typeof readEdgeCounters === 'function' ?
      await readEdgeCounters() : [];
    const startNs = process.hrtime.bigint();
    runOutcome = await runUnderImpairment({impairment, windowState});
    const durationMs = Math.max(1, Number(process.hrtime.bigint() - startNs) / 1e6);
    const afterCounters = typeof readEdgeCounters === 'function' ?
      await readEdgeCounters() : [];
    diffScenarioBEdgeCountersIntoWindow(windowState, beforeCounters, afterCounters);
    const completedRequests = Number(runOutcome?.completedRequests ?? 1);
    edgeSummary = closeScenarioBEdgeAccountingWindow(windowState, {
      endedAtMs: durationMs,
      completedRequests,
    });
  } catch (err) {
    primaryError = err;
  } finally {
    if (impairment.applied) {
      restoration = await restoreScenarioBLatencyGroupImpairment({
        hosts: impairment.hosts,
        hostMetaByIp,
        sshRun,
        opts,
      });
    } else {
      restoration = Object.freeze({restored: true, hosts: Object.freeze([])});
    }
  }
  if (primaryError) {
    primaryError.restoration = restoration;
    throw primaryError;
  }
  return Object.freeze({
    impairment,
    restoration,
    edgeSummary,
    runOutcome,
  });
}
