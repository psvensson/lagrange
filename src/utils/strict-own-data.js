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
const objectValues = Object.values;
const reflectOwnKeys = Reflect.ownKeys;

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

function copyDenseOwnDataArray(value) {
  const length = readDenseArrayLength(value);
  if (length === null) {
    return null;
  }
  if (length === 0) {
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
  return objectValues(copy);
}

function isSupportedOwnDataDescriptor(key, descriptor) {
  return typeof key === 'string' &&
    descriptor?.enumerable === true &&
    objectHasOwn(descriptor, DESCRIPTOR_VALUE_FIELD);
}

function copyStrictOwnDataRecord(value) {
  if (!value ||
      typeof value !== 'object' ||
      isProxy(value) ||
      arrayIsArray(value)) {
    return null;
  }
  const prototype = objectGetPrototypeOf(value);
  if (prototype !== canonicalObjectPrototype && prototype !== null) {
    return null;
  }
  let keys;
  try {
    keys = reflectOwnKeys(value);
  } catch {
    return null;
  }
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

function copyDenseOwnDataRecordArray(value) {
  const length = readDenseArrayLength(value);
  if (length === null) {
    return null;
  }
  if (length === 0) {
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
  return objectValues(copies);
}

export {
  copyDenseOwnDataArray,
  copyDenseOwnDataRecordArray,
  copyStrictOwnDataRecord,
};
