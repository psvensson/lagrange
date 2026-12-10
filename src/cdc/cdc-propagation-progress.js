// Canonical metadata for one captured propagation requirement. The source
// lane stores this between invocations; a direct caller's topology wave may
// store it only until that wave closes. There is no payload or timer here.
import {CDC_COMPLETION, CDC_COVERAGE_STATE, cdcCoverageState, completeCdcPropagation,
  emptyCdcCoverage, observeCdcCoverage, observeCdcDeliveryCoverage} from './cdc-delivery-outcome.js';
import {propagationPlanAtStamp} from '../topology/cdc-group-propagation-durable-plan.js';
import {
  collectKnownMessageGroupDomain,
  isPreActivationLatencyGroup,
  resolveLatencyGroupTargetCandidates,
} from '../topology/cdc-group-propagation-routing.js';

const OBSERVED_ROUTE_LIFETIME_FIELDS = Object.freeze([
  'serviceId', 'replicaId', 'serviceCreatedAt', 'createAttemptToken', 'nodeBootIncarnation',
]);

function observedRoute(target) {
  return Object.freeze({groupId: target.groupId, address: target.address,
    coordinatorNodeId: target.coordinatorNodeId,
    ...Object.fromEntries(OBSERVED_ROUTE_LIFETIME_FIELDS.map((field) =>
      [field, target[field] ?? null]))});
}

function sameObservedRoute(previous, target) {
  return previous.address === target.address &&
    previous.coordinatorNodeId === target.coordinatorNodeId &&
    OBSERVED_ROUTE_LIFETIME_FIELDS.every((field) =>
      target[field] === null || target[field] === undefined || previous[field] === target[field]);
}

// Every change of the progress's leaves, routes or coverage advances its
// revision. The plan re-observation is skipped only while neither the owner's
// plan nor this revision moved, when the re-observation would be a no-op.
function markProgressChanged(progress) {
  progress.revision += 1;
}

function discardProvisionalCoverage(progress) {
  if (progress.sourceCoverage.state === CDC_COVERAGE_STATE.PROVISIONAL) {
    progress.sourceCoverage = emptyCdcCoverage();
  }
  for (const leaf of progress.targets) {
    if (leaf.coverage.state === CDC_COVERAGE_STATE.PROVISIONAL) {
      leaf.coverage = emptyCdcCoverage();
    }
  }
  markProgressChanged(progress);
}

function hasRouteAddress(routeOrTarget) {
  return typeof routeOrTarget?.address === 'string' && routeOrTarget.address.length > 0;
}

function transferInvalidLatencyBindings(progress, targets) {
  const systemTableCache = progress.cache;
  if (
    progress.targets.length === 0 ||
    progress.targets.every((leaf) => hasRouteAddress(leaf.route))
  ) {
    return false;
  }
  const owner = progress.owner;
  const options = {
    systemTableCache,
    nodeId: owner.nodeId,
    messageGroupReplicaSuffix: owner.messageGroupReplicaSuffix ?? null,
  };
  const domain = collectKnownMessageGroupDomain(options);
  if (progress.targets.every((leaf) => domain.knownGroupIds.has(leaf.groupId))) {
    return false;
  }
  let changed = false;
  const retainedTargets = [];
  for (const leaf of progress.targets) {
    if (domain.knownGroupIds.has(leaf.groupId)) {
      retainedTargets.push(leaf);
      continue;
    }
    if (
      !hasRouteAddress(leaf.route) &&
      leaf.coverage.state === CDC_COVERAGE_STATE.UNCOVERED &&
      !targets.some((t) => t.groupId === leaf.groupId) &&
      isPreActivationLatencyGroup(leaf.groupId, systemTableCache, domain)
    ) {
      changed = true;
      continue;
    }
    const candidates = resolveLatencyGroupTargetCandidates(leaf.groupId, options, domain);
    if (candidates.length === 0 || (candidates.length === 1 && candidates[0] === leaf.groupId)) {
      retainedTargets.push(leaf);
      continue;
    }
    changed = true;
    for (const candidateGroupId of candidates) {
      const existing =
        retainedTargets.find((entry) => entry.groupId === candidateGroupId) ||
        progress.targets.find((entry) => entry.groupId === candidateGroupId);
      if (!existing) {
        const matchingTarget = targets.find((t) => t.groupId === candidateGroupId);
        retainedTargets.push({
          groupId: candidateGroupId,
          route: matchingTarget ?
            observedRoute(matchingTarget) :
            observedRoute({groupId: candidateGroupId, address: null}),
          coverage: emptyCdcCoverage(),
        });
      }
    }
  }
  if (changed) {
    progress.targets = retainedTargets;
  }
  return changed;
}

function refreshCdcPropagationRoutes(progress, targets) {
  let requirementsChanged = transferInvalidLatencyBindings(progress, targets);
  let routeReplaced = false;
  for (const target of targets) {
    const leaf = progress.targets.find((entry) => entry.groupId === target.groupId);
    if (!leaf) {
      progress.targets.push({groupId: target.groupId, route: observedRoute(target),
        coverage: emptyCdcCoverage()});
      requirementsChanged = true;
      continue;
    }
    if (!hasRouteAddress(target) && hasRouteAddress(leaf.route)) continue;
    if (sameObservedRoute(leaf.route, target)) continue;
    // Observed route replacement invalidates weak coverage. A native receipt
    // remains a fact of its captured group; omitted groups remain required.
    if (leaf.coverage.state === CDC_COVERAGE_STATE.PROVISIONAL) {
      leaf.coverage = emptyCdcCoverage();
    }
    leaf.route = observedRoute(target);
    routeReplaced = true;
  }
  // The existing topology owner has exposed a larger obligation set. Native
  // receipts remain facts, while weak coverage must be observed for this set.
  if (requirementsChanged) discardProvisionalCoverage(progress);
  else if (routeReplaced) markProgressChanged(progress);
}

function createCdcPropagationProgress(owner, source, targets) {
  const progress = {owner, source, lifetime: owner.durablePropagationLifetime,
    cache: owner.systemTableCache, tree: owner.latencyTreeService, router: owner.messageRouter,
    port: source.raft, sourceLifetime: source.cdcCommitLifetime,
    sourceGroupId: source.groupId, sourceCoverage: emptyCdcCoverage(), targets: [], nextLeaf: 0,
    revision: 0, observedPlan: null, observedRevision: null,
    cachedCoverageRevision: -1, cachedCoverageBinding: null, cachedCoverageState: null};
  refreshCdcPropagationRoutes(progress, targets);
  return progress;
}

// The topology owner answers the same plan object while that plan's stamp is
// unchanged (cdc-group-propagation-durable-plan.js). Against the plan this
// progress last observed, with the progress itself unchanged since, the route
// refresh is a no-op; it runs whenever either moved.
function observePlan(progress, plan) {
  if (progress.observedPlan === plan && progress.observedRevision === progress.revision) return;
  refreshCdcPropagationRoutes(progress, plan.targets);
  progress.observedPlan = plan;
  progress.observedRevision = progress.revision;
}

function cdcPropagationProgressCurrent(progress) {
  const {owner, lifetime, source, port, sourceLifetime, sourceGroupId} = progress;
  const current = owner.durablePropagationLifetime === lifetime && !owner.isPropagationStopped() &&
    owner.systemTableCache === progress.cache && owner.latencyTreeService === progress.tree &&
    owner.messageRouter === progress.router &&
    !source.isShutdown && source.initialized !== false && source.raft === port &&
    source.cdcCommitLifetime === sourceLifetime &&
    source.groupId === sourceGroupId;
  if (!current) return false;
  const plan = propagationPlanAtStamp(owner, source);
  if (plan.sourceMismatch) return false;
  observePlan(progress, plan);
  return true;
}

function cdcPropagationCoverage(progress, binding) {
  const revision = progress.revision;
  if (
    Number.isInteger(revision) &&
    progress.cachedCoverageRevision === revision &&
    progress.cachedCoverageBinding === binding
  ) {
    return progress.cachedCoverageState;
  }
  const state = cdcCoverageState([progress.sourceCoverage,
    ...progress.targets.map((leaf) => leaf.coverage)], binding);
  if (Number.isInteger(revision)) {
    progress.cachedCoverageRevision = revision;
    progress.cachedCoverageBinding = binding;
    progress.cachedCoverageState = state;
  }
  return state;
}

function nextUncoveredLeaf(progress, passState) {
  const count = progress.targets.length + 1;
  while (passState.inspected < count) {
    const index = progress.nextLeaf % count;
    progress.nextLeaf = (index + 1) % count;
    passState.inspected += 1;
    const leaf = index === 0 ? progress : progress.targets[index - 1];
    const coverage = index === 0 ? progress.sourceCoverage : leaf.coverage;
    if (coverage.state === CDC_COVERAGE_STATE.UNCOVERED) {
      return Object.freeze({target: leaf, route: index === 0 ? null : leaf.route});
    }
  }
  return null;
}

function bindCdcPropagationProgress(context, progress, events) {
  const passState = {inspected: 0};
  const assertCurrent = () => {
    context.assertCurrent();
    if (!cdcPropagationProgressCurrent(progress)) {
      throw Object.assign(new Error(CDC_COMPLETION.UNKNOWN), {deferRetry: true});
    }
  };
  return Object.freeze({
    leafCount: () => {
      passState.inspected = 0;
      return progress.targets.length + 1;
    },
    next: () => {
      assertCurrent();
      return nextUncoveredLeaf(progress, passState);
    },
    isSource: (dispatch) => dispatch.target === progress,
    // The source leaf observes its local answer; a target leaf observes its
    // delivery envelope, or null when it was not sent (uncovered).
    observe: (dispatch, observed) => {
      assertCurrent();
      const leaf = dispatch.target;
      if (leaf === progress) {
        progress.sourceCoverage = observeCdcCoverage(observed, events, progress.sourceGroupId);
        markProgressChanged(progress);
      } else if (progress.targets.includes(leaf)) {
        const coverage = observed === null ? emptyCdcCoverage() :
          observeCdcDeliveryCoverage(observed, events, leaf.groupId);
        // A native receipt remains a fact of the captured group. Weak ingress
        // from a replaced route cannot cover the newly selected route.
        if (coverage.state === CDC_COVERAGE_STATE.COMMITTED || leaf.route === dispatch.route) {
          leaf.coverage = coverage;
          markProgressChanged(progress);
        }
      } else {
        throw Object.assign(new Error(CDC_COMPLETION.INVALID), {deferRetry: true});
      }
    },
    result: () => {
      assertCurrent();
      return completeCdcPropagation(events, progress.sourceCoverage,
        progress.targets.map((leaf) => leaf.coverage), progress.sourceGroupId,
        progress.source.resolveStrictCdcForwardRetryAfterMs());
    },
    failedTargetGroupIds: () => progress.targets
      .filter((leaf) => leaf.coverage.state === CDC_COVERAGE_STATE.UNCOVERED)
      .map((leaf) => leaf.groupId),
  });
}

export {bindCdcPropagationProgress, cdcPropagationCoverage, cdcPropagationProgressCurrent,
  createCdcPropagationProgress, refreshCdcPropagationRoutes};
