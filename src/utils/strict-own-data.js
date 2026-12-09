import {types} from 'node:util';

const ARRAY_LENGTH_FIELD = 'length';
const DESCRIPTOR_VALUE_FIELD = 'value';
const arrayIsArray = Array.isArray;
const canonicalArrayPrototype = Array.prototype;
const canonicalObjectPrototype = Object.prototype;
const isProxy = types.isProxy.bind(types);
const numberIsSafeInteger = Number.isSafeInteger;
const objectCreate = Object.create;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectIsFrozen = Object.isFrozen;
const objectValues = Object.values;
const reflectOwnKeys = Reflect.ownKeys;
const WeakMapConstructor = WeakMap;
const weakMapGet = Function.call.bind(WeakMap.prototype.get);
const weakMapSet = Function.call.bind(WeakMap.prototype.set);
const WeakSetConstructor = WeakSet;
const weakSetAdd = Function.call.bind(WeakSet.prototype.add);
const weakSetHas = Function.call.bind(WeakSet.prototype.has);

// Frozen non-Proxy containers validated once cannot gain accessors, symbols,
// holes, or prototype changes; skipping per-key descriptor allocation is exact.
const validatedFrozenRecordKeys = new WeakMapConstructor();
const validatedFrozenDenseArrays = new WeakSetConstructor();

function readDenseArrayLength(value) {
  if (isProxy(value) ||
      !arrayIsArray(value) ||
      objectGetPrototypeOf(value) !== canonicalArrayPrototype) {
    return null;
  }
  const lengthDescriptor = objectGetOwnPropertyDescriptor(
    value,
    ARRAY_LENGTH_FIELD,
  );
  const length = lengthDescriptor &&
    objectHasOwn(lengthDescriptor, DESCRIPTOR_VALUE_FIELD) ?
    lengthDescriptor.value :
    null;
  return numberIsSafeInteger(length) && length >= 0 ? length : null;
}

function copyValidatedFrozenDenseArray(value) {
  const length = value.length;
  if (length === 0) {
    return [];
  }
  const copy = objectCreate(null);
  for (let index = 0; index < length; index += 1) {
    copy[index] = value[index];
  }
  return objectValues(copy);
}

function copyDenseOwnDataArray(value) {
  if (value && typeof value === 'object' &&
      weakSetHas(validatedFrozenDenseArrays, value)) {
    return copyValidatedFrozenDenseArray(value);
  }
  const length = readDenseArrayLength(value);
  if (length === null) {
    return null;
  }
  if (length === 0) {
    if (objectIsFrozen(value)) {
      weakSetAdd(validatedFrozenDenseArrays, value);
    }
    return [];
  }
  const copy = objectCreate(null);
  for (let index = 0; index < length; index += 1) {
    const descriptor = objectGetOwnPropertyDescriptor(value, index);
    if (!descriptor ||
        !objectHasOwn(descriptor, DESCRIPTOR_VALUE_FIELD)) {
      return null;
    }
    copy[index] = descriptor.value;
  }
  if (objectIsFrozen(value)) {
    weakSetAdd(validatedFrozenDenseArrays, value);
  }
  return objectValues(copy);
}

function isSupportedOwnDataDescriptor(key, descriptor) {
  return typeof key === 'string' &&
    descriptor?.enumerable === true &&
    objectHasOwn(descriptor, DESCRIPTOR_VALUE_FIELD);
}

function copyCachedFrozenRecord(value, cachedKeys) {
  const copy = objectCreate(null);
  for (let index = 0; index < cachedKeys.length; index += 1) {
    const key = cachedKeys[index];
    copy[key] = value[key];
  }
  return copy;
}

function isPlainRecordContainer(value) {
  if (isProxy(value) || arrayIsArray(value)) {
    return false;
  }
  const prototype = objectGetPrototypeOf(value);
  return prototype === canonicalObjectPrototype || prototype === null;
}

function copyStrictOwnDataRecordEntries(value, keys) {
  const copy = objectCreate(null);
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    const descriptor = objectGetOwnPropertyDescriptor(value, key);
    if (!isSupportedOwnDataDescriptor(key, descriptor)) {
      return null;
    }
    copy[key] = descriptor.value;
  }
  return copy;
}

function copyStrictOwnDataRecord(value) {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const cachedKeys = weakMapGet(validatedFrozenRecordKeys, value);
  if (cachedKeys !== undefined) {
    return copyCachedFrozenRecord(value, cachedKeys);
  }
  if (!isPlainRecordContainer(value)) {
    return null;
  }
  let keys;
  try {
    keys = reflectOwnKeys(value);
  } catch {
    return null;
  }
  const copy = copyStrictOwnDataRecordEntries(value, keys);
  if (copy === null) {
    return null;
  }
  if (objectIsFrozen(value)) {
    weakMapSet(validatedFrozenRecordKeys, value, keys);
  }
  return copy;
}

function copyValidatedFrozenRecordArray(value) {
  const length = value.length;
  if (length === 0) {
    return [];
  }
  const copies = objectCreate(null);
  for (let index = 0; index < length; index += 1) {
    const copy = copyStrictOwnDataRecord(value[index]);
    if (copy === null) {
      return null;
    }
    copies[index] = copy;
  }
  return objectValues(copies);
}

function copyDenseOwnDataRecordArray(value) {
  if (value && typeof value === 'object' &&
      weakSetHas(validatedFrozenDenseArrays, value)) {
    return copyValidatedFrozenRecordArray(value);
  }
  const length = readDenseArrayLength(value);
  if (length === null) {
    return null;
  }
  if (length === 0) {
    if (objectIsFrozen(value)) {
      weakSetAdd(validatedFrozenDenseArrays, value);
    }
    return [];
  }
  const copies = objectCreate(null);
  for (let index = 0; index < length; index += 1) {
    const descriptor = objectGetOwnPropertyDescriptor(value, index);
    if (!descriptor ||
        !objectHasOwn(descriptor, DESCRIPTOR_VALUE_FIELD)) {
      return null;
    }
    const copy = copyStrictOwnDataRecord(descriptor.value);
    if (copy === null) {
      return null;
    }
    copies[index] = copy;
  }
  if (objectIsFrozen(value)) {
    weakSetAdd(validatedFrozenDenseArrays, value);
  }
  return objectValues(copies);
}

export {
  copyDenseOwnDataArray,
  copyDenseOwnDataRecordArray,
  copyStrictOwnDataRecord,
};
