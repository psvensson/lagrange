import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {CREATE_ADMISSION_ERROR_CODE, ReplicaCreateAdmissionOwner} from
  '../../src/node/replica-create-admission-owner.js';
import {CREATE_ADMISSION_STATE} from '../../src/node/replica-create-admission-state.js';
import {OperationType} from '../../src/rebalancer/replica-status.js';

const APPLIED = Object.freeze({success: true, outcome: 'applied'});
const NO_OP = Object.freeze({success: true, outcome: 'no_op'});

function matches(row, where) {
  return Object.entries(where).every(([field, value]) => row?.[field] === value);
}

function fixture(options = {}) {
  const row = {
    operation_id: 'op-1',
    type: OperationType.ADD,
    entity_type: 'partition',
    entity_id: 'partition-1',
    partition_id: 'partition-1',
    replica_id: 'replica-1',
    target_node_id: 'node-1',
    workflow_step: 'SENDING',
    updated_at: 11,
    completed_at: options.completedAt ?? null,
    create_admission_state: null,
    create_admission_token: null,
    create_admission_replica_created_at: null,
    create_admission_attempt_token: null,
    create_admission_previous_attempt_token: null,
    create_admission_attempt_seq: null,
    create_admission_workflow_updated_at: null,
    create_admission_owner_incarnation: null,
  };
  let loseNextUpdateAnswer = false;
  let beforeNextUpdate = null;
  let bootIncarnation = options.bootIncarnation ?? 101;
  const gateway = {
    async readAuthoritativeRows(_table, sql, params) {
      if (sql.includes('FROM nodes')) {
        return {success: true, rows: [{
          node_id: params[0],
          boot_incarnation: bootIncarnation,
        }]};
      }
      if (sql.includes('WHERE operation_id = ?')) {
        return {success: true, rows: row.operation_id === params[0] ? [row] : []};
      }
      return {
        success: true,
        rows: row.replica_id === params[0] && row.target_node_id === params[1] ?
          [row] : [],
      };
    },
    async updateSystemTableRow(_table, where, data) {
      if (beforeNextUpdate) {
        const action = beforeNextUpdate;
        beforeNextUpdate = null;
        action(row);
      }
      if (!matches(row, where)) return NO_OP;
      Object.assign(row, data);
      if (loseNextUpdateAnswer) {
        loseNextUpdateAnswer = false;
        throw new Error('answer lost after apply');
      }
      return APPLIED;
    },
  };
  const request = {
    operationId: 'op-1',
    operationType: OperationType.ADD,
    entityType: 'partition',
    entityId: 'partition-1',
    partitionId: 'partition-1',
    replicaId: 'replica-1',
    admissionToken: 'admission-1',
    attemptToken: 'attempt-1',
    attemptSeq: 1,
    workflowUpdatedAt: 11,
  };
  return {
    gateway,
    request,
    row,
    loseNextUpdateAnswer() {
      loseNextUpdateAnswer = true;
    },
    beforeNextUpdate(action) {
      beforeNextUpdate = action;
    },
    setBootIncarnation(value) {
      bootIncarnation = value;
    },
  };
}

// The commit's boot reads: the claim revalidation's, then its own boot fence.
const COMMIT_FENCE_BOOT_READ = 2;

async function claimedInstall(f, {materialized = false} = {}) {
  const owner = new ReplicaCreateAdmissionOwner({gateway: f.gateway,
    nodeId: 'node-1', ownerIncarnation: 101, now: () => 20});
  const admitted = await owner.claim(f.request);
  const evidence = materialized ? await owner.markMaterialized(admitted) :
    admitted;
  const physicalClaim = await owner.claimPhysicalWorker(evidence);
  assert.ok(physicalClaim);
  return {owner, physicalClaim, evidence};
}

/** Boot 102 starts while the old boot's commit row read is in flight:
 * `act(newOwner)` runs before that read executes; result() answers it. */
function newBootDuringRowRead(f, oldOwner, act) {
  const owner = new ReplicaCreateAdmissionOwner({gateway: f.gateway,
    nodeId: 'node-1', ownerIncarnation: 102, now: () => 30});
  const originalRead = oldOwner.readOperation.bind(oldOwner);
  let started = false;
  let result;
  oldOwner.readOperation = async (operationId) => {
    if (!started) {
      started = true;
      f.setBootIncarnation(102);
      result = await act(owner);
    }
    return {...await originalRead(operationId)};
  };
  return {owner, result: () => result};
}

/** Records the commit's durable reads in order; each row read returns a copy
 * (a real read's snapshot), and onBoot(n) runs as the n-th boot read starts. */
function traceCommitReads(owner, onBoot = () => {}) {
  const trace = [];
  const originalRead = owner.readOperation.bind(owner);
  const originalRequire = owner.requireCurrentBootIncarnation.bind(owner);
  owner.readOperation = async (operationId) => {
    const row = {...await originalRead(operationId)};
    trace.push('row');
    return row;
  };
  owner.requireCurrentBootIncarnation = async () => {
    onBoot(trace.filter((read) => read === 'boot').length + 1);
    const current = await originalRequire();
    trace.push('boot');
    return current;
  };
  return trace;
}

describe('ReplicaCreateAdmissionOwner', () => {
  it('settles a rejected lane tail and admits the next same-operation work', async () => {
    const owner = new ReplicaCreateAdmissionOwner();
    await assert.rejects(
      owner.runExclusive('op-1', async () => {
        throw new Error('expected');
      }),
      /expected/,
    );
    assert.equal(await owner.runExclusive('op-1', async () => 'next'), 'next');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(owner.laneTailByOperationId.size, 0);
  });

  it('linearizes terminal-first before any CREATE admission', async () => {
    const f = fixture({completedAt: 12});
    const owner = new ReplicaCreateAdmissionOwner({
      gateway: f.gateway,
      nodeId: 'node-1',
      ownerIncarnation: 101,
      now: () => 20,
    });
    await assert.rejects(
      owner.claim(f.request),
      {code: CREATE_ADMISSION_ERROR_CODE.REFUSED_TERMINAL},
    );
    assert.equal(f.row.create_admission_state, null);
  });

  it('adopts an applied claim after its mutation answer is lost', async () => {
    const f = fixture();
    f.loseNextUpdateAnswer();
    const owner = new ReplicaCreateAdmissionOwner({
      gateway: f.gateway,
      nodeId: 'node-1',
      ownerIncarnation: 101,
      now: () => 20,
    });
    const evidence = await owner.claim(f.request);
    assert.equal(evidence.admissionState, CREATE_ADMISSION_STATE.ADMITTED);
    assert.equal(evidence.replicaCreatedAt, f.row.create_admission_replica_created_at);
  });

  it('withholds physical-work evidence when boot authority changes during claim',
    async () => {
      const f = fixture();
      f.beforeNextUpdate(() => f.setBootIncarnation(102));
      const staleBoot = new ReplicaCreateAdmissionOwner({
        gateway: f.gateway,
        nodeId: 'node-1',
        ownerIncarnation: 101,
        now: () => 20,
      });
      await assert.rejects(
        staleBoot.claim(f.request),
        {code: CREATE_ADMISSION_ERROR_CODE.DEFERRED},
      );
      assert.equal(
        f.row.create_admission_state,
        CREATE_ADMISSION_STATE.ADMITTED,
        'the applied row remains durable for current-boot takeover',
      );
      assert.equal(staleBoot.activePhysicalWorkerOperationIds.size, 0);
    });

  it('shares one same-boot lane and grants one physical worker', async () => {
    const f = fixture();
    const first = ReplicaCreateAdmissionOwner.acquire({
      gateway: f.gateway, nodeId: 'node-1', ownerIncarnation: 101, now: () => 20,
    });
    const second = ReplicaCreateAdmissionOwner.acquire({
      gateway: f.gateway, nodeId: 'node-1', ownerIncarnation: 101, now: () => 21,
    });
    const firstEvidence = await first.claim(f.request);
    const secondEvidence = await second.claim(f.request);
    assert.equal(first, second);
    const firstClaim = await first.claimPhysicalWorker(firstEvidence);
    assert.ok(firstClaim);
    assert.equal(await second.claimPhysicalWorker(secondEvidence), false);
    const materialized = await first.markMaterialized(firstEvidence);
    assert.equal(materialized.admissionState, CREATE_ADMISSION_STATE.MATERIALIZED);
    first.releasePhysicalWorker(firstClaim);
    ReplicaCreateAdmissionOwner.release(first);
    ReplicaCreateAdmissionOwner.release(second);
  });

  it('keeps lifecycle cleanup outside an active exact physical worker',
    async () => {
      const f = fixture();
      const owner = new ReplicaCreateAdmissionOwner({gateway: f.gateway,
        nodeId: 'node-1', ownerIncarnation: 101, now: () => 20});
      const evidence = await owner.claim(f.request);
      const physicalClaim = await owner.claimPhysicalWorker(evidence);
      assert.ok(physicalClaim);
      assert.equal(await owner.closeForLifecycle({
        serviceId: evidence.replicaId,
        createdAt: evidence.replicaCreatedAt,
        createAttemptToken: evidence.attemptToken,
      }), false, 'cleanup cannot close the generation during physical work');
      assert.equal(f.row.create_admission_state,
        CREATE_ADMISSION_STATE.ADMITTED);
      owner.releasePhysicalWorker(physicalClaim);
      assert.equal(await owner.closeForLifecycle({
        serviceId: evidence.replicaId,
        createdAt: evidence.replicaCreatedAt,
        createAttemptToken: evidence.attemptToken,
      }), true, 'cleanup may close after the physical claim is released');
    });

  it('cannot commit after release wins during authoritative revalidation',
    async () => {
      const f = fixture();
      const owner = new ReplicaCreateAdmissionOwner({gateway: f.gateway,
        nodeId: 'node-1', ownerIncarnation: 101, now: () => 20});
      const evidence = await owner.claim(f.request);
      const physicalClaim = await owner.claimPhysicalWorker(evidence);
      assert.ok(physicalClaim);
      const originalRead = owner.readOperation.bind(owner);
      let releaseRead;
      const readStarted = new Promise((resolve) => {
        releaseRead = resolve;
      });
      let resumeRead;
      const readBarrier = new Promise((resolve) => {
        resumeRead = resolve;
      });
      owner.readOperation = async (operationId) => {
        const row = await originalRead(operationId);
        releaseRead();
        await readBarrier;
        return row;
      };
      let mutated = false;
      const committing = owner.commitSnapshotInstall(physicalClaim, () => {
        mutated = true;
        return true;
      });
      await readStarted;
      assert.equal(owner.releasePhysicalWorker(physicalClaim), true);
      resumeRead();
      assert.equal(await committing, false);
      assert.equal(mutated, false,
        'released physical authority reaches no filesystem mutation');
    });

  it('cannot substitute a reclaimed worker for a delayed commit claim',
    async () => {
      const f = fixture();
      const owner = new ReplicaCreateAdmissionOwner({gateway: f.gateway,
        nodeId: 'node-1', ownerIncarnation: 101, now: () => 20});
      const evidence = await owner.claim(f.request);
      const oldClaim = await owner.claimPhysicalWorker(evidence);
      assert.ok(oldClaim);
      const originalRead = owner.readOperation.bind(owner);
      let announceRead;
      const readStarted = new Promise((resolve) => {
        announceRead = resolve;
      });
      let resumeRead;
      const readBarrier = new Promise((resolve) => {
        resumeRead = resolve;
      });
      owner.readOperation = async (operationId) => {
        const row = await originalRead(operationId);
        announceRead();
        await readBarrier;
        return row;
      };
      let mutated = false;
      const committing = owner.commitSnapshotInstall(oldClaim, () => {
        mutated = true;
        return true;
      });
      await readStarted;
      assert.equal(owner.releasePhysicalWorker(oldClaim), true);
      owner.readOperation = originalRead;
      const replacementClaim = await owner.claimPhysicalWorker(evidence);
      assert.ok(replacementClaim);
      assert.notEqual(replacementClaim, oldClaim);
      resumeRead();
      assert.equal(await committing, false);
      assert.equal(mutated, false,
        'a new claim for the same operation cannot revive old work');
    });

  it('grants one claim when same-operation acquisitions overlap', async () => {
    const f = fixture();
    const owner = new ReplicaCreateAdmissionOwner({gateway: f.gateway,
      nodeId: 'node-1', ownerIncarnation: 101, now: () => 20});
    const evidence = await owner.claim(f.request);
    const [first, second] = await Promise.all([
      owner.claimPhysicalWorker(evidence),
      owner.claimPhysicalWorker(evidence),
    ]);
    assert.equal([first, second].filter(Boolean).length, 1);
  });

  it('refuses unsealed physical-worker evidence', async () => {
    const f = fixture();
    const owner = new ReplicaCreateAdmissionOwner({gateway: f.gateway,
      nodeId: 'node-1', ownerIncarnation: 101, now: () => 20});
    const evidence = await owner.claim(f.request);
    assert.equal(await owner.claimPhysicalWorker({...evidence}), false,
      'matching fields cannot forge the CREATE owner evidence capability');
    assert.equal(owner.activePhysicalWorkerOperationIds.size, 0);
  });

  it('rechecks current boot after the durable physical-claim read', async () => {
    const f = fixture();
    const owner = new ReplicaCreateAdmissionOwner({gateway: f.gateway,
      nodeId: 'node-1', ownerIncarnation: 101, now: () => 20});
    const evidence = await owner.claim(f.request);
    const originalRead = owner.readOperation.bind(owner);
    owner.readOperation = async (operationId) => {
      const row = await originalRead(operationId);
      f.setBootIncarnation(102);
      return row;
    };
    await assert.rejects(owner.claimPhysicalWorker(evidence),
      {code: CREATE_ADMISSION_ERROR_CODE.DEFERRED});
    assert.equal(owner.activePhysicalWorkerOperationIds.size, 0,
      'a boot lost during the row read grants no physical claim');
  });

  it('holds exact physical ownership across the durable-row await', async () => {
    const f = fixture();
    const owner = new ReplicaCreateAdmissionOwner({gateway: f.gateway,
      nodeId: 'node-1', ownerIncarnation: 101, now: () => 20});
    const admitted = await owner.claim(f.request);
    const materialized = await owner.markMaterialized(admitted);
    const failed = await owner.markProgress(
      materialized, CREATE_ADMISSION_STATE.FAILED);
    const originalRead = owner.readOperation.bind(owner);
    let announceRead;
    const rowRead = new Promise((resolve) => {
      announceRead = resolve;
    });
    let resumeRead;
    const rowBarrier = new Promise((resolve) => {
      resumeRead = resolve;
    });
    let held = false;
    owner.readOperation = async (operationId) => {
      if (!held) {
        held = true;
        announceRead();
        await rowBarrier;
      }
      return originalRead(operationId);
    };
    const acquisition = owner.claimPhysicalWorker(failed);
    await rowRead;
    await assert.rejects(owner.beginFailedAttemptRotation(failed),
      {code: CREATE_ADMISSION_ERROR_CODE.DEFERRED});
    resumeRead();
    const physicalClaim = await acquisition;
    assert.ok(physicalClaim,
      'the pending exact claim survives its authoritative row await');
    assert.equal(f.row.create_admission_attempt_token, failed.attemptToken,
      'attempt rotation cannot cross the durable-row await');
  });

  it('does not lend a rotated physical claim to stale attempt evidence',
    async () => {
      const f = fixture();
      const owner = new ReplicaCreateAdmissionOwner({gateway: f.gateway,
        nodeId: 'node-1', ownerIncarnation: 101, now: () => 20});
      const admitted = await owner.claim(f.request);
      const materialized = await owner.markMaterialized(admitted);
      const failed = await owner.markProgress(
        materialized, CREATE_ADMISSION_STATE.FAILED);
      const physicalClaim = await owner.claimPhysicalWorker(failed);
      assert.ok(physicalClaim);
      const rotating = await owner.beginFailedAttemptRotation(
        failed, physicalClaim);
      const restarted = await owner.finishFailedAttemptRotation(
        rotating, physicalClaim);
      assert.equal(restarted.attemptSeq, failed.attemptSeq + 1);
      assert.equal(await owner.revalidatePhysicalWorker(
        physicalClaim, failed), false,
      'the same opaque claim cannot authorize its superseded attempt');
      assert.equal(owner.snapshotInstallAuthority(physicalClaim, failed), false,
        'stale evidence cannot borrow the claim current attempt');
    });

  it('notices attempt rotation while physical revalidation awaits boot',
    async () => {
      const f = fixture();
      const owner = new ReplicaCreateAdmissionOwner({gateway: f.gateway,
        nodeId: 'node-1', ownerIncarnation: 101, now: () => 20});
      const admitted = await owner.claim(f.request);
      const materialized = await owner.markMaterialized(admitted);
      const failed = await owner.markProgress(
        materialized, CREATE_ADMISSION_STATE.FAILED);
      const physicalClaim = await owner.claimPhysicalWorker(failed);
      assert.ok(physicalClaim);
      const originalRequire = owner.requireCurrentBootIncarnation.bind(owner);
      let announceBootRead;
      const bootRead = new Promise((resolve) => {
        announceBootRead = resolve;
      });
      let resumeBootRead;
      const bootBarrier = new Promise((resolve) => {
        resumeBootRead = resolve;
      });
      let held = false;
      owner.requireCurrentBootIncarnation = async () => {
        if (!held) {
          held = true;
          announceBootRead();
          await bootBarrier;
        }
        return originalRequire();
      };
      const revalidation = owner.revalidatePhysicalWorker(
        physicalClaim, failed);
      await bootRead;
      const rotating = await owner.beginFailedAttemptRotation(
        failed, physicalClaim);
      resumeBootRead();
      assert.equal(await revalidation, false,
        'an await cannot convert old-attempt validation into new authority');
      assert.equal(rotating.attemptSeq, failed.attemptSeq + 1);
    });

  it('refuses an async install mutation before it can run', async () => {
    const f = fixture();
    const owner = new ReplicaCreateAdmissionOwner({gateway: f.gateway,
      nodeId: 'node-1', ownerIncarnation: 101, now: () => 20});
    const evidence = await owner.claim(f.request);
    const physicalClaim = await owner.claimPhysicalWorker(evidence);
    assert.ok(physicalClaim);
    let mutated = false;
    assert.equal(await owner.commitSnapshotInstall(physicalClaim, async () => {
      mutated = true;
      return true;
    }), false);
    assert.equal(mutated, false,
      'async callback shape is rejected before any filesystem effect');
  });

  it('refuses an install mutation that does not answer a boolean',
    async () => {
      for (const answer of [undefined, 1, Promise.resolve(true)]) {
        const f = fixture();
        const owner = new ReplicaCreateAdmissionOwner({gateway: f.gateway,
          nodeId: 'node-1', ownerIncarnation: 101, now: () => 20});
        const evidence = await owner.claim(f.request);
        const physicalClaim = await owner.claimPhysicalWorker(evidence);
        assert.ok(physicalClaim);
        await assert.rejects(
          owner.commitSnapshotInstall(physicalClaim, () => answer),
          /snapshot install mutation must answer a boolean synchronously/u);
        assert.equal(owner.releasePhysicalWorker(physicalClaim), true,
          'a refused effect releases its exact claim');
      }
    });

  it('holds the exact claim through the synchronous install effect',
    async () => {
      const f = fixture();
      const owner = new ReplicaCreateAdmissionOwner({gateway: f.gateway,
        nodeId: 'node-1', ownerIncarnation: 101, now: () => 20});
      const evidence = await owner.claim(f.request);
      const physicalClaim = await owner.claimPhysicalWorker(evidence);
      assert.ok(physicalClaim);
      assert.equal(await owner.commitSnapshotInstall(physicalClaim, () => {
        assert.equal(owner.releasePhysicalWorker(physicalClaim), false,
          'the executing effect retains its claim');
        return true;
      }), true);
      assert.equal(owner.releasePhysicalWorker(physicalClaim), true);
    });

  it('blocks failed-attempt rotation until physical ownership releases',
    async () => {
      const f = fixture();
      const owner = new ReplicaCreateAdmissionOwner({gateway: f.gateway,
        nodeId: 'node-1', ownerIncarnation: 101, now: () => 20});
      const admitted = await owner.claim(f.request);
      const physicalClaim = await owner.claimPhysicalWorker(admitted);
      const materialized = await owner.markMaterialized(admitted);
      const failed = await owner.markProgress(
        materialized, CREATE_ADMISSION_STATE.FAILED);
      await assert.rejects(owner.beginFailedAttemptRotation(failed),
        {code: CREATE_ADMISSION_ERROR_CODE.DEFERRED});
      assert.equal(owner.releasePhysicalWorker(physicalClaim), true);
      const rotating = await owner.beginFailedAttemptRotation(failed);
      assert.equal(rotating.admissionState, CREATE_ADMISSION_STATE.ROTATING);
    });

  // The install commit reads its boot fence BEFORE the durable row, so that
  // row read is the last await before the effect (FreshMG CREATE B2, 2026-10-11;
  // it superseded the boot-after-row order): a boot replaced at the fence read
  // still refuses. A newer boot acts on the admission only after its takeover
  // rewrites the row's owner incarnation, which that row read requires; so a
  // takeover during it refuses, and a bare boot change leaves the old effect
  // the sole worker.
  it('cannot commit after boot ownership changes before durable reread',
    async () => {
      const f = fixture();
      const {owner, physicalClaim} = await claimedInstall(f);
      traceCommitReads(owner, (bootRead) => {
        if (bootRead === COMMIT_FENCE_BOOT_READ) f.setBootIncarnation(102);
      });
      let mutated = false;
      await assert.rejects(
        owner.commitSnapshotInstall(physicalClaim, () => {
          mutated = true;
          return true;
        }),
        {code: CREATE_ADMISSION_ERROR_CODE.DEFERRED},
      );
      assert.equal(mutated, false,
        'old boot performs no filesystem effect after its boot fence');
    });

  it('reads the durable row last, after the boot fence, before the effect',
    async () => {
      const f = fixture();
      const {owner, physicalClaim} = await claimedInstall(f);
      const trace = traceCommitReads(owner);
      assert.equal(await owner.commitSnapshotInstall(physicalClaim, () => {
        trace.push('effect');
        return true;
      }), true);
      assert.deepEqual(trace.slice(-3), ['boot', 'row', 'effect'],
        'no await separates the authoritative row read from the effect');
    });

  it('sees an operation change recorded while its boot fence read is in flight',
    async () => {
      const f = fixture();
      const {owner, physicalClaim} = await claimedInstall(f);
      traceCommitReads(owner, (bootRead) => {
        if (bootRead === COMMIT_FENCE_BOOT_READ) {
          f.row.create_admission_token = 'admission-superseded';
        }
      });
      let mutated = false;
      assert.equal(await owner.commitSnapshotInstall(physicalClaim, () => {
        mutated = true;
        return true;
      }), false);
      assert.equal(mutated, false,
        'a change recorded before the last pre-effect read defeats the effect');
    });

  it('refuses the effect when a newer boot takes the admission over during ' +
    'the durable reread; the newer boot\'s worker is the sole one', async () => {
    const f = fixture();
    const {owner, physicalClaim} = await claimedInstall(f, {materialized: true});
    const newBoot = newBootDuringRowRead(f, owner, async (newOwner) => {
      const adopted = await newOwner.takeoverRetained({...f.row});
      assert.ok(adopted, 'the newer boot takes the retained admission over');
      return newOwner.claimPhysicalWorker(adopted);
    });
    let oldEffect = false;
    assert.equal(await owner.commitSnapshotInstall(physicalClaim, () => {
      oldEffect = true;
      return true;
    }), false, 'a takeover recorded during the durable reread refuses the old commit');
    assert.equal(oldEffect, false, 'the old boot performs no effect');
    assert.equal(f.row.create_admission_owner_incarnation, 102);
    assert.ok(newBoot.result(), 'the newer boot holds the worker');
    let newEffect = false;
    assert.equal(await newBoot.owner.commitSnapshotInstall(newBoot.result(), () => {
      newEffect = true;
      return true;
    }), true);
    assert.equal(newEffect, true, 'the newer boot\'s worker is the one that commits');
  });

  it('keeps the old effect the sole worker when the boot changes without a ' +
    'takeover during the durable reread', async () => {
    const f = fixture();
    const {owner, physicalClaim, evidence} =
      await claimedInstall(f, {materialized: true});
    const newBoot = newBootDuringRowRead(f, owner, (newOwner) =>
      newOwner.claimPhysicalWorker(evidence));
    let oldEffect = false;
    assert.equal(await owner.commitSnapshotInstall(physicalClaim, () => {
      oldEffect = true;
      return true;
    }), true, 'without a takeover the old boot still owns the admission');
    assert.equal(oldEffect, true);
    assert.equal(newBoot.result(), false,
      'a newer boot without the takeover gets no worker for it');
    assert.equal(f.row.create_admission_owner_incarnation, 101);
  });

  it('fences a claimed old boot before physical grant and durable progress',
    async () => {
      const f = fixture();
      const owner = new ReplicaCreateAdmissionOwner({
        gateway: f.gateway, nodeId: 'node-1', ownerIncarnation: 101,
        now: () => 20,
      });
      const evidence = await owner.claim(f.request);
      let releaseHeldWork;
      const heldWork = new Promise((resolve) => {
        releaseHeldWork = resolve;
      }).then(() => owner.claimPhysicalWorker(evidence));
      f.setBootIncarnation(102);
      releaseHeldWork();
      await assert.rejects(
        heldWork,
        {code: CREATE_ADMISSION_ERROR_CODE.DEFERRED},
      );
      await assert.rejects(
        owner.markMaterialized(evidence),
        {code: CREATE_ADMISSION_ERROR_CODE.DEFERRED},
      );
      assert.equal(owner.activePhysicalWorkerOperationIds.size, 0);
      assert.equal(f.row.create_admission_state, CREATE_ADMISSION_STATE.ADMITTED);
    });

  it('revalidates boot after physical grant and fences the old worker',
    async () => {
      const f = fixture();
      const owner = new ReplicaCreateAdmissionOwner({
        gateway: f.gateway, nodeId: 'node-1', ownerIncarnation: 101,
        now: () => 20,
      });
      const evidence = await owner.claim(f.request);
      const physicalClaim = await owner.claimPhysicalWorker(evidence);
      assert.ok(physicalClaim);
      f.setBootIncarnation(102);
      await assert.rejects(
        owner.revalidatePhysicalWorker(physicalClaim),
        {code: CREATE_ADMISSION_ERROR_CODE.DEFERRED},
      );
      await assert.rejects(
        owner.markMaterialized(evidence),
        {code: CREATE_ADMISSION_ERROR_CODE.DEFERRED},
      );
      assert.equal(f.row.create_admission_state, CREATE_ADMISSION_STATE.ADMITTED);
    });

  it('recovers the operation-row half of attempt rotation from the old request', async () => {
    const f = fixture();
    const owner = new ReplicaCreateAdmissionOwner({
      gateway: f.gateway, nodeId: 'node-1', ownerIncarnation: 101, now: () => 20,
    });
    const admitted = await owner.claim(f.request);
    const materialized = await owner.markMaterialized(admitted);
    const failed = await owner.markProgress(
      materialized,
      CREATE_ADMISSION_STATE.FAILED,
    );
    const rotating = await owner.beginFailedAttemptRotation(failed);
    assert.equal(rotating.admissionState, CREATE_ADMISSION_STATE.ROTATING);
    assert.equal(rotating.previousAttemptToken, f.request.attemptToken);
    assert.equal(rotating.attemptSeq, 2);
    await assert.rejects(
      owner.claim(f.request),
      {code: CREATE_ADMISSION_ERROR_CODE.STALE},
    );
  });

  it('cannot rotate after terminal wins between read and exact CAS', async () => {
    const f = fixture();
    const owner = new ReplicaCreateAdmissionOwner({
      gateway: f.gateway, nodeId: 'node-1', ownerIncarnation: 101, now: () => 20,
    });
    const admitted = await owner.claim(f.request);
    const materialized = await owner.markMaterialized(admitted);
    const failed = await owner.markProgress(
      materialized,
      CREATE_ADMISSION_STATE.FAILED,
    );
    f.beforeNextUpdate((row) => {
      row.completed_at = 30;
    });
    await assert.rejects(
      owner.beginFailedAttemptRotation(failed),
      {code: CREATE_ADMISSION_ERROR_CODE.DEFERRED},
    );
    assert.equal(f.row.create_admission_state, CREATE_ADMISSION_STATE.FAILED);
    assert.equal(f.row.create_admission_attempt_token, failed.attemptToken);
  });

  it('closes an exact materialized lifecycle before removal', async () => {
    const f = fixture();
    const owner = new ReplicaCreateAdmissionOwner({
      gateway: f.gateway, nodeId: 'node-1', ownerIncarnation: 101, now: () => 20,
    });
    const admitted = await owner.claim(f.request);
    const materialized = await owner.markMaterialized(admitted);
    assert.equal(await owner.closeForLifecycle({
      replicaId: 'replica-1',
      createdAt: materialized.replicaCreatedAt,
      createAttemptToken: materialized.attemptToken,
    }), true);
    assert.equal(f.row.create_admission_state, CREATE_ADMISSION_STATE.CLOSED);
  });

  it('blocks removal across a same-incarnation attempt rotation', async () => {
    const f = fixture();
    const owner = new ReplicaCreateAdmissionOwner({
      gateway: f.gateway,
      nodeId: 'node-1',
      ownerIncarnation: 101,
      now: () => 20,
    });
    const admitted = await owner.claim(f.request);
    const materialized = await owner.markMaterialized(admitted);
    const failed = await owner.markProgress(
      materialized,
      CREATE_ADMISSION_STATE.FAILED,
    );
    const rotating = await owner.beginFailedAttemptRotation(failed);
    assert.equal(await owner.closeForLifecycle({
      replicaId: 'replica-1',
      createdAt: rotating.replicaCreatedAt,
      createAttemptToken: rotating.previousAttemptToken,
    }), false);
    assert.equal(f.row.create_admission_state, CREATE_ADMISSION_STATE.ROTATING);
  });

  it('lets only the authoritative newer boot take over retained work', async () => {
    const f = fixture();
    const oldBoot = new ReplicaCreateAdmissionOwner({
      gateway: f.gateway, nodeId: 'node-1', ownerIncarnation: 101, now: () => 20,
    });
    const oldEvidence = await oldBoot.claim(f.request);
    f.setBootIncarnation(102);
    const newBoot = new ReplicaCreateAdmissionOwner({
      gateway: f.gateway, nodeId: 'node-1', ownerIncarnation: 102, now: () => 30,
    });
    const takeover = await newBoot.takeoverRetained({...f.row});
    assert.equal(takeover.ownerIncarnation, 102);
    await assert.rejects(
      oldBoot.markMaterialized(oldEvidence),
      {code: CREATE_ADMISSION_ERROR_CODE.DEFERRED},
    );
    assert.equal(
      (await newBoot.markMaterialized(takeover)).admissionState,
      CREATE_ADMISSION_STATE.MATERIALIZED,
    );
    assert.equal(await oldBoot.takeoverRetained({...f.row}), null);
  });

  it('isolates concurrent markProgress observations without shared lastAdvanceRow cross-talk', async () => {
    const rowsByOpId = new Map([
      ['op-stale', {
        operation_id: 'op-stale',
        type: OperationType.ADD,
        entity_type: 'partition',
        entity_id: 'partition-1',
        partition_id: 'partition-1',
        replica_id: 'replica-1',
        target_node_id: 'node-1',
        workflow_step: 'SENDING',
        updated_at: 11,
        completed_at: 99,
        create_admission_state: CREATE_ADMISSION_STATE.CLOSED,
        create_admission_token: 'admission-stale',
        create_admission_replica_created_at: 20,
        create_admission_attempt_token: 'attempt-stale',
        create_admission_previous_attempt_token: null,
        create_admission_attempt_seq: 1,
        create_admission_workflow_updated_at: 11,
        create_admission_owner_incarnation: 101,
      }],
      ['op-active', {
        operation_id: 'op-active',
        type: OperationType.ADD,
        entity_type: 'partition',
        entity_id: 'partition-2',
        partition_id: 'partition-2',
        replica_id: 'replica-2',
        target_node_id: 'node-1',
        workflow_step: 'SENDING',
        updated_at: 11,
        completed_at: null,
        create_admission_state: CREATE_ADMISSION_STATE.MATERIALIZED,
        create_admission_token: 'admission-active',
        create_admission_replica_created_at: 20,
        create_admission_attempt_token: 'attempt-active',
        create_admission_previous_attempt_token: null,
        create_admission_attempt_seq: 1,
        create_admission_workflow_updated_at: 11,
        create_admission_owner_incarnation: 101,
      }],
    ]);
    let releaseStaleRead;
    const staleReadGate = new Promise((resolve) => {
      releaseStaleRead = resolve;
    });
    const gateway = {
      async readAuthoritativeRows(_table, sql, params) {
        if (sql.includes('FROM nodes')) {
          return {
            success: true,
            rows: [{node_id: params[0], boot_incarnation: 101}],
          };
        }
        if (sql.includes('WHERE operation_id = ?')) {
          const opId = params[0];
          if (opId === 'op-stale') {
            await staleReadGate;
          }
          const row = rowsByOpId.get(opId);
          return {success: true, rows: row ? [{...row}] : []};
        }
        return {success: true, rows: []};
      },
      async updateSystemTableRow(_table, where, data) {
        const row = rowsByOpId.get(where.operation_id);
        if (!row || !matches(row, where)) return NO_OP;
        Object.assign(row, data);
        return APPLIED;
      },
    };
    const owner = new ReplicaCreateAdmissionOwner({
      gateway,
      nodeId: 'node-1',
      ownerIncarnation: 101,
      now: () => 20,
    });
    const staleEvidence = {
      operationId: 'op-stale',
      operationType: OperationType.ADD,
      entityType: 'partition',
      entityId: 'partition-1',
      partitionId: 'partition-1',
      replicaId: 'replica-1',
      targetNodeId: 'node-1',
      admissionState: CREATE_ADMISSION_STATE.MATERIALIZED,
      admissionToken: 'admission-stale',
      replicaCreatedAt: 20,
      attemptToken: 'attempt-stale',
      previousAttemptToken: null,
      attemptSeq: 1,
      workflowUpdatedAt: 11,
      ownerIncarnation: 101,
    };
    const activeEvidence = {
      operationId: 'op-active',
      operationType: OperationType.ADD,
      entityType: 'partition',
      entityId: 'partition-2',
      partitionId: 'partition-2',
      replicaId: 'replica-2',
      targetNodeId: 'node-1',
      admissionState: CREATE_ADMISSION_STATE.MATERIALIZED,
      admissionToken: 'admission-active',
      replicaCreatedAt: 20,
      attemptToken: 'attempt-active',
      previousAttemptToken: null,
      attemptSeq: 1,
      workflowUpdatedAt: 11,
      ownerIncarnation: 101,
    };
    const stalePromise = owner.markProgress(
      staleEvidence,
      CREATE_ADMISSION_STATE.ACTIVE,
    );
    const activeResult = await owner.markProgress(
      activeEvidence,
      CREATE_ADMISSION_STATE.ACTIVE,
    );
    assert.equal(activeResult.admissionState, CREATE_ADMISSION_STATE.ACTIVE);
    releaseStaleRead();
    await assert.rejects(
      stalePromise,
      {code: CREATE_ADMISSION_ERROR_CODE.STALE},
    );
  });

  it('serializes closeForLifecycle with concurrent runExclusive ' +
    'claimPhysicalWorker and revokes CLOSED worker revalidation', async () => {
    const f = fixture();
    const owner = new ReplicaCreateAdmissionOwner({
      gateway: f.gateway,
      nodeId: 'node-1',
      ownerIncarnation: 101,
      now: () => 20,
    });
    const admitted = await owner.claim(f.request);
    const materialized = await owner.markMaterialized(admitted);

    let concurrentWorkerPromise = null;
    f.beforeNextUpdate((row) => {
      if (row.operation_id === f.request.operationId) {
        concurrentWorkerPromise = owner.runExclusive(
          f.request.operationId,
          () => owner.claimPhysicalWorker(materialized),
        );
      }
    });

    const closed = await owner.closeForLifecycle({
      replicaId: materialized.replicaId,
      createdAt: materialized.replicaCreatedAt,
      createAttemptToken: materialized.attemptToken,
    });
    const claim = await concurrentWorkerPromise;

    assert.equal(closed, true, 'closeForLifecycle closes the admission row');
    assert.equal(f.row.create_admission_state, CREATE_ADMISSION_STATE.CLOSED);
    assert.equal(claim, false,
      'queued physical worker claim observes CLOSED and is refused');
    assert.equal(
      owner.activePhysicalWorkerOperationIds.has(f.request.operationId),
      false,
      'no active physical worker survives lifecycle close',
    );
  });

  it('defers closeForLifecycle when claimPhysicalWorker wins the ' +
    'per-operation lane first, and revokes any held claim once CLOSED',
  async () => {
    const f = fixture();
    const owner = new ReplicaCreateAdmissionOwner({
      gateway: f.gateway,
      nodeId: 'node-1',
      ownerIncarnation: 101,
      now: () => 20,
    });
    const admitted = await owner.claim(f.request);
    const materialized = await owner.markMaterialized(admitted);

    let releaseLane;
    const laneEntered = new Promise((resolve) => {
      releaseLane = resolve;
    });
    let resumeLane;
    const laneBarrier = new Promise((resolve) => {
      resumeLane = resolve;
    });
    const claimInLane = owner.runExclusive(f.request.operationId, async () => {
      releaseLane();
      await laneBarrier;
      return owner.claimPhysicalWorker(materialized);
    });
    await laneEntered;

    const closePromise = owner.closeForLifecycle({
      replicaId: materialized.replicaId,
      createdAt: materialized.replicaCreatedAt,
      createAttemptToken: materialized.attemptToken,
    });
    await new Promise((resolve) => setImmediate(resolve));
    resumeLane();

    const claim = await claimInLane;
    assert.ok(claim, 'the lane winner claims physical worker execution');
    assert.equal(await closePromise, false,
      'closeForLifecycle rechecks active worker inside the lane and defers');
    assert.equal(
      f.row.create_admission_state,
      CREATE_ADMISSION_STATE.MATERIALIZED,
    );

    f.row.create_admission_state = CREATE_ADMISSION_STATE.CLOSED;
    assert.equal(
      await owner.revalidatePhysicalWorker(claim, materialized),
      false,
      'revalidatePhysicalWorker rejects a durably CLOSED admission row',
    );
    assert.equal(
      owner.activePhysicalWorkerOperationIds.has(f.request.operationId),
      false,
      'revalidatePhysicalWorker releases the stale physical worker claim',
    );
  });

  it('prioritizes evidence.admissionState in markProgress and close while preserving post-CAS reads and fallback states', async () => {
    const f = fixture();
    const owner = new ReplicaCreateAdmissionOwner({
      gateway: f.gateway,
      nodeId: 'node-1',
      ownerIncarnation: 101,
      now: () => 20,
    });
    const admitted = await owner.claim(f.request);
    const materialized = await owner.markMaterialized(admitted);

    const casStates = [];
    const origUpdate = f.gateway.updateSystemTableRow.bind(f.gateway);
    f.gateway.updateSystemTableRow = async (table, where, values, options) => {
      casStates.push(where.create_admission_state);
      return origUpdate(table, where, values, options);
    };
    let postCasReadCount = 0;
    const origRead = owner.readOperation.bind(owner);
    owner.readOperation = async (operationId) => {
      postCasReadCount += 1;
      return origRead(operationId);
    };

    const active = await owner.markProgress(materialized, CREATE_ADMISSION_STATE.ACTIVE);
    assert.equal(active.admissionState, CREATE_ADMISSION_STATE.ACTIVE);
    assert.deepEqual(casStates, [CREATE_ADMISSION_STATE.MATERIALIZED],
      'markProgress tries MATERIALIZED first instead of doomed ADMITTED');
    assert.equal(postCasReadCount, 1, 'post-CAS authoritative readOperation remains intact');

    casStates.length = 0;
    const closed = await owner.close(active);
    assert.equal(closed.admissionState, CREATE_ADMISSION_STATE.CLOSED);
    assert.deepEqual(casStates, [CREATE_ADMISSION_STATE.ACTIVE],
      'close tries ACTIVE first instead of ADMITTED/MATERIALIZED/ROTATING');

    // Negative/concurrency witness: stale ADMITTED evidence still falls through to MATERIALIZED.
    const f2 = fixture();
    const owner2 = new ReplicaCreateAdmissionOwner({
      gateway: f2.gateway,
      nodeId: 'node-1',
      ownerIncarnation: 101,
      now: () => 20,
    });
    const staleAdmitted = await owner2.claim(f2.request);
    await owner2.markMaterialized(staleAdmitted);
    const fallbackStates = [];
    const origUpdate2 = f2.gateway.updateSystemTableRow.bind(f2.gateway);
    f2.gateway.updateSystemTableRow = async (table, where, values, options) => {
      fallbackStates.push(where.create_admission_state);
      return origUpdate2(table, where, values, options);
    };
    const activeFromStale = await owner2.markProgress(
      staleAdmitted,
      CREATE_ADMISSION_STATE.ACTIVE,
    );
    assert.equal(activeFromStale.admissionState, CREATE_ADMISSION_STATE.ACTIVE);
    assert.deepEqual(fallbackStates, [
      CREATE_ADMISSION_STATE.ADMITTED,
      CREATE_ADMISSION_STATE.MATERIALIZED,
    ]);
  });

  it('refuses same-incarnation takeoverRetained when durable row became CLOSED after snapshot', async () => {
    const f = fixture();
    const owner = new ReplicaCreateAdmissionOwner({
      gateway: f.gateway,
      nodeId: 'node-1',
      ownerIncarnation: 101,
      now: () => 20,
    });
    const admitted = await owner.claim(f.request);
    await owner.markMaterialized(admitted);
    const snapshotRow = {...f.row};
    f.row.create_admission_state = CREATE_ADMISSION_STATE.CLOSED;
    assert.equal(
      await owner.takeoverRetained(snapshotRow),
      null,
      'takeoverRetained must return null when current row is CLOSED on the same boot incarnation',
    );
  });

  it('closes terminal FAILED ROTATING and post-markProgress FAILED admissions via previousAttemptToken with exact CAS', async () => {
    for (const advanceToFailed of [false, true]) {
      const f = fixture();
      const owner = new ReplicaCreateAdmissionOwner({
        gateway: f.gateway,
        nodeId: 'node-1',
        ownerIncarnation: 101,
        now: () => 20,
      });
      const admitted = await owner.claim(f.request);
      const materialized = await owner.markMaterialized(admitted);
      const failed = await owner.markProgress(materialized, CREATE_ADMISSION_STATE.FAILED);
      const rotating = await owner.beginFailedAttemptRotation(failed);
      if (advanceToFailed) {
        await owner.markProgress(rotating, CREATE_ADMISSION_STATE.FAILED);
      }
      f.row.status = 'failed';
      f.row.workflow_step = 'FAILED';
      f.row.completed_at = 35;

      const observedWhere = [];
      const origUpdate = f.gateway.updateSystemTableRow.bind(f.gateway);
      f.gateway.updateSystemTableRow = async (table, where, values, options) => {
        observedWhere.push({...where});
        return origUpdate(table, where, values, options);
      };

      assert.equal(await owner.closeForLifecycle({
        replicaId: 'replica-1',
        createdAt: rotating.replicaCreatedAt,
        createAttemptToken: rotating.previousAttemptToken,
      }), true, `expected terminal FAILED (${advanceToFailed ? 'FAILED' : 'ROTATING'}) abandoned rotation to close via previousAttemptToken`);
      assert.equal(f.row.create_admission_state, CREATE_ADMISSION_STATE.CLOSED);
      assert.equal(observedWhere.length, 1);
      assert.equal(observedWhere[0].create_admission_attempt_token, rotating.attemptToken);
      assert.equal(
        observedWhere[0].create_admission_previous_attempt_token,
        rotating.previousAttemptToken,
      );
      assert.equal(observedWhere[0].workflow_step, 'FAILED');
      assert.equal(observedWhere[0].status, 'failed');
      assert.equal(observedWhere[0].completed_at, 35);
    }
  });

  it('refuses previousAttemptToken close on terminal ACTIVE ROTATING, finished rotation, or held rotated physical worker', async () => {
    const fActive = fixture();
    const ownerActive = new ReplicaCreateAdmissionOwner({
      gateway: fActive.gateway, nodeId: 'node-1', ownerIncarnation: 101, now: () => 20,
    });
    const rotActive = await ownerActive.beginFailedAttemptRotation(
      await ownerActive.markProgress(
        await ownerActive.markMaterialized(await ownerActive.claim(fActive.request)),
        CREATE_ADMISSION_STATE.FAILED,
      ),
    );
    fActive.row.status = 'active';
    fActive.row.workflow_step = 'ACTIVE';
    fActive.row.completed_at = 35;
    assert.equal(await ownerActive.closeForLifecycle({
      replicaId: 'replica-1',
      createdAt: rotActive.replicaCreatedAt,
      createAttemptToken: rotActive.previousAttemptToken,
    }), false, 'terminal ACTIVE ROTATING row must not close via previousAttemptToken');
    assert.equal(fActive.row.create_admission_state, CREATE_ADMISSION_STATE.ROTATING);

    const fFinished = fixture();
    const ownerFinished = new ReplicaCreateAdmissionOwner({
      gateway: fFinished.gateway, nodeId: 'node-1', ownerIncarnation: 101, now: () => 20,
    });
    const rotFinished = await ownerFinished.beginFailedAttemptRotation(
      await ownerFinished.markProgress(
        await ownerFinished.markMaterialized(await ownerFinished.claim(fFinished.request)),
        CREATE_ADMISSION_STATE.FAILED,
      ),
    );
    const mat2 = await ownerFinished.finishFailedAttemptRotation(rotFinished);
    await ownerFinished.markProgress(mat2, CREATE_ADMISSION_STATE.FAILED);
    fFinished.row.status = 'failed';
    fFinished.row.workflow_step = 'FAILED';
    fFinished.row.completed_at = 40;
    assert.equal(await ownerFinished.closeForLifecycle({
      replicaId: 'replica-1',
      createdAt: rotFinished.replicaCreatedAt,
      createAttemptToken: rotFinished.previousAttemptToken,
    }), false, 'finished rotation (previousAttemptToken cleared) must not close via T1');
    assert.equal(fFinished.row.create_admission_state, CREATE_ADMISSION_STATE.FAILED);

    const fHeld = fixture();
    const ownerHeld = new ReplicaCreateAdmissionOwner({
      gateway: fHeld.gateway, nodeId: 'node-1', ownerIncarnation: 101, now: () => 20,
    });
    const mHeld = await ownerHeld.markMaterialized(await ownerHeld.claim(fHeld.request));
    const failedHeld = await ownerHeld.markProgress(mHeld, CREATE_ADMISSION_STATE.FAILED);
    const workerClaim = await ownerHeld.claimPhysicalWorker(failedHeld);
    const rotHeld = await ownerHeld.beginFailedAttemptRotation(failedHeld, workerClaim);
    fHeld.row.status = 'failed';
    fHeld.row.workflow_step = 'FAILED';
    fHeld.row.completed_at = 45;
    assert.equal(await ownerHeld.closeForLifecycle({
      replicaId: 'replica-1',
      createdAt: rotHeld.replicaCreatedAt,
      createAttemptToken: rotHeld.previousAttemptToken,
    }), false, 'active physical worker holding rotated evidence must block closeForLifecycle(T1)');
    ownerHeld.releasePhysicalWorker(workerClaim);
  });

  it('refuses beginFailedAttemptRotation with STALE when terminal completion lands between CAS and readback', async () => {
    const f = fixture();
    const owner = new ReplicaCreateAdmissionOwner({
      gateway: f.gateway, nodeId: 'node-1', ownerIncarnation: 101, now: () => 20,
    });
    const failed = await owner.markProgress(
      await owner.markMaterialized(await owner.claim(f.request)),
      CREATE_ADMISSION_STATE.FAILED,
    );
    const origUpdate = f.gateway.updateSystemTableRow.bind(f.gateway);
    f.gateway.updateSystemTableRow = async (table, where, values, options) => {
      const res = await origUpdate(table, where, values, options);
      if (values.create_admission_state === CREATE_ADMISSION_STATE.ROTATING) {
        f.row.status = 'failed';
        f.row.workflow_step = 'FAILED';
        f.row.completed_at = 55;
      }
      return res;
    };
    await assert.rejects(
      owner.beginFailedAttemptRotation(failed),
      {code: CREATE_ADMISSION_ERROR_CODE.STALE},
    );
  });
});
