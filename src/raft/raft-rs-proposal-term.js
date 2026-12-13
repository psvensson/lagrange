// A proposal enters the core only under the leadership it was submitted
// under. When the port is asked to propose, the proposal records the core's
// term as last announced - the status every consumer's leadership tenure is
// derived from; the propose step itself, after its turn's inbound drain,
// reads the core: a core that does not lead, or leads another term, never
// proposes. The proposal is answered with the port's one named refusal
// (RAFT_PROPOSAL_REFUSAL.SUBMITTING_LEADERSHIP_ENDED) and nothing enters the
// log. raft-rs 0.7 would otherwise forward a follower's proposal to the
// leader it knows (raft.rs step_follower, MsgPropose; the binding has no
// switch for it), where it commits under that leader's term after its
// term-start entry. Nothing in this system relies on that forwarding:
// partition writes, message groups and WASM services propose only while they
// lead and route to the leader themselves.

import {deepFreeze} from './raft-operation-port.js';
import {
  RAFT_OPERATION_OUTCOME,
  RAFT_PROPOSAL_REFUSAL,
} from './raft-operation-port-constants.js';
import {
  ROLE,
  ROLE_LEADER,
  RUNTIME_COMMAND,
} from './raft-rs-runtime-owner-constants.js';
import {
  continueTurn,
  pendingTurn,
  settledTurn,
} from './raft-rs-turn-answer.js';

// The runtime commands, and the core primitive, that propose an entry.
const PROPOSE_COMMAND = 'propose';
const PROPOSE_CONF_CHANGE_COMMAND = 'propose-conf-change';
const PROPOSAL_COMMANDS = new Set([
  PROPOSE_COMMAND,
  PROPOSE_CONF_CHANGE_COMMAND,
]);
const CORE_STATUS = 'status';
const NO_SUBMITTED_TERM = null;

/**
 * The port's one answer to a proposal whose submitting leadership does not
 * hold at its propose step. Nothing was proposed or forwarded: a definite
 * outcome (proposed: false), not a host failure, and not the core's dropped
 * proposal - so never a leadership-transfer deferral. The submission's
 * authority is gone: its submitter decides again under the leadership it
 * observes now and never re-sends this proposal on this answer
 * (retryable: false).
 * @param {Object} proposal - {submittedTerm}.
 * @param {Object} status - The core's status read at the propose step.
 * @return {Object} The core entry's {ok: false, result}.
 */
function submittingLeadershipEnded(proposal, status) {
  return {ok: false, result: deepFreeze({
    outcome: RAFT_OPERATION_OUTCOME.CORE_REFUSED,
    reason: RAFT_PROPOSAL_REFUSAL.SUBMITTING_LEADERSHIP_ENDED,
    phase: PROPOSE_COMMAND,
    proposed: false,
    retryable: false,
    recoveryRequired: false,
    submittedTerm: proposal.submittedTerm === NO_SUBMITTED_TERM ? null :
      Number(proposal.submittedTerm),
    term: Number(status.term),
    role: ROLE[status.raftState],
  })};
}

/**
 * A command as the port submits it: a proposal (ordinary or configuration
 * change) carries the term of the announced leadership it is submitted under
 * (none when the replica is not an announced leader); any other command is
 * unchanged.
 * @param {Object} group - The runtime group.
 * @param {Object} command - The runtime command.
 * @return {Object} The command to queue or perform.
 */
function withSubmittedTerm(group, command) {
  if (!PROPOSAL_COMMANDS.has(command.type)) return command;
  const status = group.lastStatus;
  return {...command, submittedTerm: status !== null &&
    ROLE[status.raftState] === ROLE_LEADER ? status.term : NO_SUBMITTED_TERM};
}

/**
 * Whether a configuration-change proposal's submitting leadership ended
 * before a leading core's step (a non-leading core is answered NOT_LEADER by
 * the conf-change admission).
 * @param {Object} status - The core's status read at the step.
 * @param {string|null} submittedTerm - The term recorded at submission.
 * @return {Object|null} The named refusal, or null.
 */
function confChangeTermRefusal(status, submittedTerm) {
  return ROLE[status.raftState] === ROLE_LEADER &&
      status.term !== submittedTerm ?
    submittingLeadershipEnded({submittedTerm}, status).result : null;
}

/**
 * Propose one submitted proposal through the core, in the turn's own core
 * entry, or refuse it by name.
 * @param {Function} core - (operation, ...args): the runtime owner's core
 *   entry for this group and generation.
 * @param {Object} proposal - {bytes, submittedTerm}.
 * @return {Object} The core entry's {ok, value|result}.
 */
function proposeUnderSubmittedTerm(core, proposal) {
  const status = core(CORE_STATUS);
  if (!status.ok) return status;
  if (ROLE[status.value.raftState] !== ROLE_LEADER ||
      status.value.term !== proposal.submittedTerm) {
    return submittingLeadershipEnded(proposal, status.value);
  }
  return core(PROPOSE_COMMAND, proposal.bytes);
}

function stampProposalBatch(group, command) {
  const first = withSubmittedTerm(group, {type: PROPOSE_COMMAND, bytes: command.bytes});
  const rest = command.extraBatch.map((item) => ({
    ...withSubmittedTerm(group, {type: PROPOSE_COMMAND, bytes: item.bytes}),
    deferred: item.deferred,
  }));
  return {first, rest};
}

function finishBatchedPropose({
  firstInvoked, extraBatch, invokeProposal, answerRefused, drainReady,
}) {
  let anyAccepted = firstInvoked.ok;
  const extraResults = extraBatch.map((item) => {
    const res = invokeProposal(item);
    if (res.ok) anyAccepted = true;
    return res;
  });
  const settleExtras = (readyOutcome) => {
    for (let i = 0; i < extraBatch.length; i += 1) {
      const res = extraResults[i];
      extraBatch[i].deferred.resolve(res.ok ? readyOutcome : answerRefused(res.result));
    }
    return firstInvoked.ok ? readyOutcome : answerRefused(firstInvoked.result);
  };
  return anyAccepted ?
    continueTurn(drainReady(), (readyOutcome) => settledTurn(settleExtras(readyOutcome))) :
    settledTurn(settleExtras(null));
}

function executeProposalBatch({
  values, encodeProposal, executeTurn, protocolTurn, dispatcher,
}) {
  if (!Array.isArray(values) || values.length === 0) return [];
  if (values.length === 1) {
    return [executeTurn({type: PROPOSE_COMMAND, bytes: encodeProposal(values[0])})];
  }
  const bytesList = values.map((value) => encodeProposal(value));
  const extras = [];
  for (let i = 1; i < bytesList.length; i += 1) {
    extras.push({bytes: bytesList[i], deferred: Promise.withResolvers()});
  }
  let dispatched = false;
  const firstTurn = protocolTurn(() => {
    dispatched = true;
    return dispatcher.execute({
      type: RUNTIME_COMMAND.PROPOSE_BATCH,
      bytes: bytesList[0],
      extraBatch: extras,
    });
  });
  if (!dispatched) {
    return bytesList.map(() => firstTurn);
  }
  if (firstTurn.settled) {
    for (const item of extras) item.deferred.resolve(firstTurn.result);
    return [firstTurn, ...extras.map((item) => pendingTurn(item.deferred.promise))];
  }
  return [firstTurn, ...extras.map((item) =>
    pendingTurn(item.deferred.promise.then(undefined, () => firstTurn.pending)))];
}

export {
  PROPOSE_COMMAND,
  confChangeTermRefusal,
  executeProposalBatch,
  finishBatchedPropose,
  proposeUnderSubmittedTerm,
  stampProposalBatch,
  withSubmittedTerm,
};
