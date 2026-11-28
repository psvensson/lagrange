// The one total description of a thrown value (src/raft/thrown-value-description.js):
// every value describes without ever throwing, with a bounded message and stack
// and an explicit typed stackState ('read', 'absent' or 'formatter_threw').
import assert from 'node:assert/strict';
import {test} from 'node:test';
import vm from 'node:vm';

import {
  THROWN_VALUE_MAX_MESSAGE_LENGTH,
  THROWN_VALUE_MAX_STACK_LENGTH,
  THROWN_VALUE_STACK_STATE,
  THROWN_VALUE_TRUNCATION_MARKER,
  describeThrownValue,
} from '../../src/raft/thrown-value-description.js';

const ABSENT = THROWN_VALUE_STACK_STATE.ABSENT;
const READ = THROWN_VALUE_STACK_STATE.READ;
const FORMATTER_THREW = THROWN_VALUE_STACK_STATE.FORMATTER_THREW;
const FIFTY_MIB = 50 * 1024 * 1024;

test('primitives describe by explicit conversion, symbols included, with stackState absent', () => {
  assert.deepEqual(describeThrownValue(null), {message: 'null', stackState: ABSENT});
  assert.deepEqual(describeThrownValue(undefined), {message: 'undefined', stackState: ABSENT});
  assert.deepEqual(describeThrownValue('plain text'), {message: 'plain text', stackState: ABSENT});
  assert.deepEqual(describeThrownValue(Symbol('thrown')),
    {message: 'Symbol(thrown)', stackState: ABSENT});
  assert.deepEqual(describeThrownValue(42), {message: '42', stackState: ABSENT});
  assert.deepEqual(describeThrownValue(7n), {message: '7', stackState: ABSENT});
  assert.equal(Object.isFrozen(describeThrownValue(null)), true);
});

test('an Error describes by its own message, string code, engine stack and stackState read', () => {
  const error = Object.assign(new Error('disk I/O error'), {code: 'SQLITE_IOERR_READ'});
  const described = describeThrownValue(error);
  assert.equal(described.message, 'disk I/O error');
  assert.equal(described.code, 'SQLITE_IOERR_READ');
  assert.equal(described.stackState, READ);
  assert.match(described.stack, /^Error: disk I\/O error/u);
  const numericCode = describeThrownValue(Object.assign(new Error('numeric code'), {code: 42}));
  assert.equal(numericCode.message, 'numeric code');
  assert.equal(numericCode.stackState, READ);
  assert.equal(Object.hasOwn(numericCode, 'code'), false, 'a non-string code is not reported');
});

test('objects with own accessors, proxies and custom stack getters describe without throwing', () => {
  let getterRuns = 0;
  const throwingGetters = {
    get message() {
      getterRuns += 1;
      throw new Error('message getter');
    },
    get code() {
      getterRuns += 1;
      throw new Error('code getter');
    },
  };
  assert.deepEqual(describeThrownValue(throwingGetters), {message: 'object', stackState: ABSENT});
  assert.deepEqual(describeThrownValue(Object.create(null)),
    {message: 'object', stackState: ABSENT});
  let trapRuns = 0;
  const proxy = new Proxy({}, {
    getOwnPropertyDescriptor() {
      trapRuns += 1;
      throw new Error('trap');
    },
  });
  assert.deepEqual(describeThrownValue(proxy), {message: 'proxy', stackState: ABSENT});
  class HostileStack extends Error {}
  const hostile = new HostileStack('hostile');
  Object.defineProperty(hostile, 'stack', {
    get() {
      getterRuns += 1;
      throw new Error('stack getter');
    },
  });
  assert.deepEqual(describeThrownValue(hostile), {message: 'hostile', stackState: ABSENT});
  assert.deepEqual(describeThrownValue(() => undefined),
    {message: 'function', stackState: ABSENT});
  assert.equal(getterRuns, 0, 'no own accessor or custom stack getter ran');
  assert.equal(trapRuns, 0, 'no proxy trap ran');
});

test('lazy V8 stack formatter throws are contained with stackState formatter_threw', (t) => {
  class ThrowingNameError extends Error {
    get name() {
      throw new Error('name getter ran');
    }
  }
  const withThrowingName = Object.assign(new ThrowingNameError('name failed'), {code: 'EIO'});
  assert.deepEqual(describeThrownValue(withThrowingName), {
    message: 'name failed',
    code: 'EIO',
    stackState: FORMATTER_THREW,
  });

  class ThrowingMessageError extends Error {
    get message() {
      throw new Error('message getter ran');
    }
  }
  assert.deepEqual(describeThrownValue(new ThrowingMessageError()), {
    message: 'object',
    stackState: FORMATTER_THREW,
  });

  const crossRealm = vm.runInNewContext(
    'class E extends Error { get name() { throw new Error("xr name"); } }; new E("cross-realm")');
  assert.deepEqual(describeThrownValue(crossRealm), {
    message: 'cross-realm',
    stackState: ABSENT,
  });

  const originalPrepare = Error.prepareStackTrace;
  t.after(() => {
    if (originalPrepare === undefined) {
      delete Error.prepareStackTrace;
    } else {
      Error.prepareStackTrace = originalPrepare;
    }
  });
  const withPrepareThrow = new Error('prepareStackTrace failed');
  Error.prepareStackTrace = () => {
    throw new Error('prepareStackTrace ran');
  };
  assert.deepEqual(describeThrownValue(withPrepareThrow), {
    message: 'prepareStackTrace failed',
    stackState: FORMATTER_THREW,
  });
});

test('oversized 50 MiB messages and stacks are cut at their named bounds with the truncation marker',
  () => {
    const hugeString = 'x'.repeat(FIFTY_MIB);
    const primitiveDescribed = describeThrownValue(hugeString);
    assert.equal(primitiveDescribed.stackState, ABSENT);
    assert.equal(primitiveDescribed.message.length,
      THROWN_VALUE_MAX_MESSAGE_LENGTH + THROWN_VALUE_TRUNCATION_MARKER.length);
    assert.equal(primitiveDescribed.message.endsWith(THROWN_VALUE_TRUNCATION_MARKER), true);

    const hugeError = new Error('y'.repeat(FIFTY_MIB));
    const errorDescribed = describeThrownValue(hugeError);
    assert.equal(errorDescribed.stackState, READ);
    assert.equal(errorDescribed.message.length,
      THROWN_VALUE_MAX_MESSAGE_LENGTH + THROWN_VALUE_TRUNCATION_MARKER.length);
    assert.equal(errorDescribed.message.endsWith(THROWN_VALUE_TRUNCATION_MARKER), true);
    assert.equal(errorDescribed.stack.length,
      THROWN_VALUE_MAX_STACK_LENGTH + THROWN_VALUE_TRUNCATION_MARKER.length);
    assert.equal(errorDescribed.stack.endsWith(THROWN_VALUE_TRUNCATION_MARKER), true);
  });
