/**
 * Idempotent deep-freeze for JSON-shaped cache rows.
 *
 * Why (saturation-relief, rolling-restart PASS blocker): the system-table cache
 * deep-CLONES every row on every read for mutation isolation, and the V8
 * profiler pinned that clone (`fastJsonClone`) as the #1 self-time frame on the
 * CPU-pegged slow rejoiner. For read-only hot paths (the priority-recovery
 * snapshot construction) the isolation can instead be provided by freezing the
 * STORED row once and sharing the reference: O(size) once, amortized across all
 * subsequent reads, vs. O(size) per read for the clone.
 *
 * The cache never mutates a stored row in place — every write replaces the row
 * wholesale via `table.set(key, deepClone(...))` — so freezing a stored row is
 * safe for the cache, and any latent consumer that DOES mutate a shared row
 * fails loudly (frozen) rather than silently corrupting cache state.
 *
 * The top-level `Object.isFrozen` short-circuit makes re-freezing a row already
 * deep-frozen O(1): we only ever deep-freeze fully, so a frozen top object
 * implies its descendants are frozen too.
 */

import {types} from 'node:util';

const TYPE_OBJECT = 'object';
const DESCRIPTOR_VALUE_FIELD = 'value';
const arrayIsArray = Array.isArray;
const canonicalArrayPrototype = Array.prototype;
const canonicalObjectPrototype = Object.prototype;
const isProxy = types.isProxy.bind(types);
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIsFrozen = Object.isFrozen;
const reflectOwnKeys = Reflect.ownKeys;

/**
 * @param {*} value - JSON-shaped value to freeze in place.
 * @return {*} The same value, deep-frozen.
 */
function deepFreeze(value) {
  if (value === null || typeof value !== TYPE_OBJECT || objectIsFrozen(value)) {
    return value;
  }
  objectFreeze(value);
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return value;
}

function isOwnPlainDataContainer(value) {
  const prototype = objectGetPrototypeOf(value);
  return prototype === canonicalObjectPrototype || prototype === null ||
    (arrayIsArray(value) && prototype === canonicalArrayPrototype);
}

function hasUnfrozenPlainDescendant(value, visited) {
  if (value === null || typeof value !== TYPE_OBJECT) {
    return false;
  }
  if (isProxy(value) || !isOwnPlainDataContainer(value)) {
    return false;
  }
  if (!objectIsFrozen(value)) {
    return true;
  }
  if (visited.has(value)) {
    return false;
  }
  visited.add(value);
  const keys = reflectOwnKeys(value);
  for (let index = 0; index < keys.length; index += 1) {
    const descriptor = objectGetOwnPropertyDescriptor(value, keys[index]);
    if (!descriptor || !objectHasOwn(descriptor, DESCRIPTOR_VALUE_FIELD)) {
      continue;
    }
    if (hasUnfrozenPlainDescendant(descriptor.value, visited)) {
      return true;
    }
  }
  return false;
}

function cloneAndFreezePlainValue(value, seen) {
  const isArr = arrayIsArray(value);
  const clone = isArr ?
    new Array(value.length) :
    (objectGetPrototypeOf(value) === null ? objectCreate(null) : {});
  seen.set(value, clone);
  if (isArr) {
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = objectGetOwnPropertyDescriptor(value, index);
      if (!descriptor || !objectHasOwn(descriptor, DESCRIPTOR_VALUE_FIELD)) {
        continue;
      }
      clone[index] = freezeImmutableOwnDataChild(descriptor.value, seen);
    }
  } else {
    const keys = reflectOwnKeys(value);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      const descriptor = objectGetOwnPropertyDescriptor(value, key);
      if (!descriptor || !objectHasOwn(descriptor, DESCRIPTOR_VALUE_FIELD)) {
        continue;
      }
      objectDefineProperty(clone, key, {
        configurable: false,
        enumerable: descriptor.enumerable,
        value: freezeImmutableOwnDataChild(descriptor.value, seen),
        writable: false,
      });
    }
  }
  return objectFreeze(clone);
}

function freezeImmutableOwnDataChild(value, seen) {
  if (value === null || typeof value !== TYPE_OBJECT) {
    return value;
  }
  if (isProxy(value) || !isOwnPlainDataContainer(value)) {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value);
  }
  if (objectIsFrozen(value) && !hasUnfrozenPlainDescendant(value, new Set())) {
    return value;
  }
  return cloneAndFreezePlainValue(value, seen);
}

/**
 * Recursively freeze a newly constructed plain own-data root container so
 * `isRecursivelyImmutableOwnData(root)` returns true and WeakMap caches keyed
 * on frozen identity hit. Unfrozen nested caller-owned plain objects/arrays
 * (including those inside a shallow-frozen container) are cloned before
 * freezing so mutable caller inputs are never frozen in place; already
 * recursively frozen plain objects preserve their reference identity.
 * @param {*} root
 * @return {*}
 */
function freezeImmutableOwnData(root) {
  if (root === null || typeof root !== TYPE_OBJECT) {
    return root;
  }
  if (isProxy(root) || !isOwnPlainDataContainer(root)) {
    return root;
  }
  const seen = new Map();
  if (objectIsFrozen(root)) {
    if (!hasUnfrozenPlainDescendant(root, new Set())) {
      return root;
    }
    return cloneAndFreezePlainValue(root, seen);
  }
  seen.set(root, root);
  const keys = reflectOwnKeys(root);
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    const descriptor = objectGetOwnPropertyDescriptor(root, key);
    if (!descriptor || !objectHasOwn(descriptor, DESCRIPTOR_VALUE_FIELD)) {
      continue;
    }
    const frozenChild = freezeImmutableOwnDataChild(descriptor.value, seen);
    if (frozenChild !== descriptor.value && descriptor.writable) {
      root[key] = frozenChild;
    }
  }
  return objectFreeze(root);
}

export {deepFreeze, freezeImmutableOwnData};
