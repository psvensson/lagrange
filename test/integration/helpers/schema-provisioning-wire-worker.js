// This isolated process runs the ordinary embedded runtime. The barrier delays
// one table after the catalog commits, before its real partition provisioner.
// Only the first entry of this process into the held table's provisioner is
// held; a later entry (a successor owner on the same process) is not.
//
// The hold is observed and controlled only from the outside: whether this
// process or another owns the job when it completes is the product's decision
// (lease expiry hands a job to another owner), so no hook here reports a
// terminal transition. The test reads the durable job record instead.
import {AsyncLocalStorage} from 'node:async_hooks';
import {TableCreationService} from '../../../src/query/table-creation-service-class.js';
import {SchemaProvisioningJobOwner} from '../../../src/query/schema-provisioning-job-owner.js';
import {SCHEMA_PROVISIONING_DEFAULT} from '../../../src/query/schema-provisioning-job-constants.js';
import {registerEmbeddedWorkerOperations} from './embedded-node-worker.js';

const HEARTBEATS_PER_LEASE = 3;
const entered = Promise.withResolvers();
const release = Promise.withResolvers();
const heldRun = Promise.withResolvers();
const heldRunScope = new AsyncLocalStorage();
const hold = {tableName: null, heartbeat: true, taken: false, renewals: 0, refusal: null};

// The held owner keeps its lease the way a working owner does: through the
// ownership assertion the product hands the provisioner. Without it the held
// job is a stalled owner whose lease the product may hand to another owner.
function startHeartbeat(context) {
  const renew = () => context.assertProvisioningOwnership().then(
    () => {
      hold.renewals += 1;
    },
    (error) => {
      hold.refusal = error.code ?? error.message;
    },
  );
  const timer = setInterval(renew, SCHEMA_PROVISIONING_DEFAULT.LEASE_MS / HEARTBEATS_PER_LEASE);
  return {stop: () => clearInterval(timer), first: renew()};
}

const provision = TableCreationService.prototype.provisionInitialPartition;
TableCreationService.prototype.provisionInitialPartition = async function(context) {
  if (context.tableName === hold.tableName && !hold.taken) {
    hold.taken = true;
    const scope = heldRunScope.getStore();
    if (scope) scope.held = true;
    entered.resolve({jobId: context.schemaJobId, tableId: context.tableId});
    const heartbeat = hold.heartbeat ? startHeartbeat(context) : null;
    try {
      await release.promise;
    } finally {
      heartbeat?.stop();
    }
  }
  return provision.call(this, context);
};

// The run that was held ends when it returns or throws, whoever owns the job.
const run = SchemaProvisioningJobOwner.prototype.runJob;
SchemaProvisioningJobOwner.prototype.runJob = function(intent, ...args) {
  if (intent.tableName !== hold.tableName) return run.call(this, intent, ...args);
  const scope = {held: false};
  return heldRunScope.run(scope, async () => {
    try {
      const outcome = await run.call(this, intent, ...args);
      if (scope.held) heldRun.resolve({ended: 'returned', contractState: outcome?.contractState});
      return outcome;
    } catch (error) {
      if (scope.held) heldRun.resolve({ended: 'threw', code: error.code ?? error.message});
      throw error;
    }
  });
};

registerEmbeddedWorkerOperations({
  holdProvisioning: ({tableName, heartbeat}) => {
    Object.assign(hold, {tableName, heartbeat});
  },
  catalogCommitted: () => entered.promise,
  holdState: () => ({renewals: hold.renewals, refusal: hold.refusal}),
  releaseProvisioning: () => release.resolve(),
  heldRunEnded: () => heldRun.promise,
});
