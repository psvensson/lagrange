// Characterization of the answer a distributed write gives when its one
// participant's INSERT throws: which of the thrown failure's fields name the
// participant's error code and failed table, and that a lock refusal's own
// code and message are the answer's code and message.
import {test} from '../../src/test-helpers/tap.js';
import {DistributedWriteCoordinator} from '../../src/query/distributed/distributed-write-coordinator.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';

const config = ConfigurationManager.getInstance();
if (!config.isInitialized()) {
  config.initialize();
}

const PARTITION_ID = 'p1';
const INSERT_SQL = 'INSERT INTO users (id, name) VALUES (?, ?)';
const PARAMS = ['alice', 'Alice'];

function coordinatorWhoseInsertThrows(thrown) {
  const throwing = async () => {
    throw thrown;
  };
  return new DistributedWriteCoordinator({
    partitionResolver: {resolvePartitionForKey: () => PARTITION_ID},
    queryExecutor: {executeInsert: throwing, executeUpdate: throwing, executeDelete: throwing},
    getTablePartitions: () => [
      {partition_id: PARTITION_ID, partition_key_start: null, partition_key_end: null},
    ],
    getTableInfo: () => ({primaryKey: 'id'}),
  });
}

async function answerWhenInsertThrows(thrown) {
  const coordinator = coordinatorWhoseInsertThrows(thrown);
  const plan = coordinator.createWritePlan(new SQLParser(INSERT_SQL).parse(), PARAMS,
    {sessionId: 's1'});
  return coordinator.executePlan(plan, PARAMS);
}

test('a thrown participant failure names its code before its errorCode, ' +
  'and its failed table before its table', async (t) => {
  const answer = await answerWhenInsertThrows(Object.assign(new Error('refused'), {
    code: 'E_CODE', errorCode: 'E_ERROR_CODE', failedTable: 'users_failed', tableName: 'users',
  }));
  t.equal(answer.success, false);
  t.equal(answer.participantResults.length, 1);
  t.equal(answer.participantResults[0].errorCode, 'E_CODE', 'code wins over errorCode');
  t.equal(answer.participantResults[0].failedTable, 'users_failed',
    'failed table wins over table');
  t.end();
});

test('without a usable code or failed table the participant names its errorCode and its table',
  async (t) => {
    const answer = await answerWhenInsertThrows(Object.assign(new Error('refused'), {
      code: '', errorCode: 'E_ERROR_CODE', failedTable: 7, tableName: 'users',
    }));
    t.equal(answer.participantResults[0].errorCode, 'E_ERROR_CODE');
    t.equal(answer.participantResults[0].failedTable, 'users');
    t.end();
  });

test('a lock refusal of the one participant is the answer\'s code and message', async (t) => {
  const answer = await answerWhenInsertThrows(Object.assign(new Error('row is locked'), {
    code: QUERY_ERROR_CODE.LOCK_NOT_AVAILABLE, sqlState: '55P03',
  }));
  t.equal(answer.success, false);
  t.equal(answer.errorCode, QUERY_ERROR_CODE.LOCK_NOT_AVAILABLE,
    'the lock refusal overrides the generic participant failure code');
  t.equal(answer.error, 'row is locked', 'the lock refusal overrides the generic message');
  t.equal(answer.sqlState, '55P03');
  t.end();
});
