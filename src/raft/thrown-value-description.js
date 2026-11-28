// One total description of a thrown value, for a log line or a typed failure.
// Anything can be thrown, and reading `.message`, `.code` or `.stack` of an
// arbitrary value can itself throw (a getter, a proxy trap, a null-prototype
// object converted to a string, or V8's lazy stack formatter invoking `name`/
// `message` getters or an installed `Error.prepareStackTrace`). This module
// never throws: a primitive is converted explicitly (total for every
// primitive, symbols included), an object's `message` and `code` are read only
// from its own data properties, a proxy is not inspected at all, the engine's
// stack accessor is contained here with its outcome reported as a typed
// `stackState` (`read`, `absent` or `formatter_threw`), and `message` and
// `stack` are each bounded with an explicit truncation marker.
import {types as utilTypes} from 'node:util';

const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const reflectApply = Reflect.apply;
const stringOf = String;
const stringSlice = Function.call.bind(String.prototype.slice);
const {isProxy} = utilTypes;

const THROWN_VALUE_FIELD = objectFreeze({
  MESSAGE: 'message',
  CODE: 'code',
  STACK: 'stack',
});
// The types whose values carry properties (every other value is a primitive).
const THROWN_VALUE_TYPE = objectFreeze({
  OBJECT: 'object',
  FUNCTION: 'function',
});
// Whether a thrown value's stack was read, absent, or its lazy formatter threw.
const THROWN_VALUE_STACK_STATE = objectFreeze({
  READ: 'read',
  ABSENT: 'absent',
  FORMATTER_THREW: 'formatter_threw',
});
const THROWN_VALUE_MAX_MESSAGE_LENGTH = 4096;
const THROWN_VALUE_MAX_STACK_LENGTH = 16384;
const THROWN_VALUE_TRUNCATION_MARKER = '... [truncated]';
// The description of a proxy: its traps are never run to describe it.
const PROXY_DESCRIPTION = 'proxy';
// The engine's own stack accessor, installed on every Error it constructs.
const NATIVE_STACK_GETTER =
  objectGetOwnPropertyDescriptor(new Error(), THROWN_VALUE_FIELD.STACK)?.get;
const STACK_ABSENT = objectFreeze({
  stackState: THROWN_VALUE_STACK_STATE.ABSENT,
});
const STACK_FORMATTER_THREW = objectFreeze({
  stackState: THROWN_VALUE_STACK_STATE.FORMATTER_THREW,
});

function boundedText(text, maxLength) {
  return text.length > maxLength ?
    `${stringSlice(text, 0, maxLength)}${THROWN_VALUE_TRUNCATION_MARKER}` :
    text;
}

function ownDataString(value, key) {
  const descriptor = objectGetOwnPropertyDescriptor(value, key);
  return typeof descriptor?.value === 'string' ? descriptor.value : null;
}

function stackRead(stack) {
  return objectFreeze({
    stack: boundedText(stack, THROWN_VALUE_MAX_STACK_LENGTH),
    stackState: THROWN_VALUE_STACK_STATE.READ,
  });
}

function readStack(value) {
  const descriptor = objectGetOwnPropertyDescriptor(value, THROWN_VALUE_FIELD.STACK);
  if (NATIVE_STACK_GETTER === undefined || descriptor?.get !== NATIVE_STACK_GETTER) {
    const ownStack = typeof descriptor?.value === 'string' ? descriptor.value : null;
    return ownStack === null ? STACK_ABSENT : stackRead(ownStack);
  }
  let stack;
  try {
    stack = reflectApply(NATIVE_STACK_GETTER, value, []);
  } catch {
    return STACK_FORMATTER_THREW;
  }
  return typeof stack === 'string' ? stackRead(stack) : STACK_ABSENT;
}

/**
 * Describe any thrown value without ever throwing.
 * @param {*} value - Whatever was thrown.
 * @return {{message: string, code?: string, stack?: string, stackState: string}}
 *   Frozen bounded description: the own string message (else the value's
 *   type), the own string code and stack when read, and the typed stackState.
 */
function describeThrownValue(value) {
  const type = typeof value;
  if (value === null ||
      (type !== THROWN_VALUE_TYPE.OBJECT && type !== THROWN_VALUE_TYPE.FUNCTION)) {
    return objectFreeze({
      message: boundedText(stringOf(value), THROWN_VALUE_MAX_MESSAGE_LENGTH),
      ...STACK_ABSENT,
    });
  }
  if (isProxy(value)) {
    return objectFreeze({
      message: PROXY_DESCRIPTION,
      ...STACK_ABSENT,
    });
  }
  const message = ownDataString(value, THROWN_VALUE_FIELD.MESSAGE);
  const code = ownDataString(value, THROWN_VALUE_FIELD.CODE);
  return objectFreeze({
    message: message === null ?
      type :
      boundedText(message, THROWN_VALUE_MAX_MESSAGE_LENGTH),
    ...(code === null ? {} : {code}),
    ...readStack(value),
  });
}

export {
  THROWN_VALUE_MAX_MESSAGE_LENGTH,
  THROWN_VALUE_MAX_STACK_LENGTH,
  THROWN_VALUE_STACK_STATE,
  THROWN_VALUE_TRUNCATION_MARKER,
  describeThrownValue,
};
