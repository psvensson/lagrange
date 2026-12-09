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
const MapConstructor = Map;
const mapForEach = Function.call.bind(Map.prototype.forEach);
const mapGet = Function.call.bind(Map.prototype.get);
const mapHas = Function.call.bind(Map.prototype.has);
const mapSet = Function.call.bind(Map.prototype.set);
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIsFrozen = Object.isFrozen;
const reflectOwnKeys = Reflect.ownKeys;
const SetConstructor = Set;
const setAdd = Function.call.bind(Set.prototype.add);
const setForEach = Function.call.bind(Set.prototype.forEach);
const setHas = Function.call.bind(Set.prototype.has);
const WeakSetConstructor = WeakSet;
const weakSetAdd = Function.call.bind(WeakSet.prototype.add);
const weakSetHas = Function.call.bind(WeakSet.prototype.has);

// Plain containers already proved frozen with zero unfrozen plain descendants.
// Frozenness of every own data property is permanent, so subsequent checks are O(1).
const verifiedImmutablePlainContainers = new WeakSetConstructor();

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
  if (weakSetHas(verifiedImmutablePlainContainers, value)) {
    return false;
  }
  if (isProxy(value) || !isOwnPlainDataContainer(value)) {
    return false;
  }
  if (!objectIsFrozen(value)) {
    return true;
  }
  if (setHas(visited, value)) {
    return false;
  }
  setAdd(visited, value);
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

function markVerifiedContainer(container) {
  weakSetAdd(verifiedImmutablePlainContainers, container);
}

function isRecursivelyFrozenPlainContainer(value) {
  if (weakSetHas(verifiedImmutablePlainContainers, value)) {
    return true;
  }
  const visited = new SetConstructor();
  if (hasUnfrozenPlainDescendant(value, visited)) {
    return false;
  }
  setForEach(visited, markVerifiedContainer);
  return true;
}

function markSeenContainersFrozen(seen) {
  mapForEach(seen, markVerifiedContainer);
}

function cloneAndFreezePlainValue(value, seen) {
  const isArr = arrayIsArray(value);
  const clone = isArr ?
    new Array(value.length) :
    (objectGetPrototypeOf(value) === null ? objectCreate(null) : {});
  mapSet(seen, value, clone);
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
  if (weakSetHas(verifiedImmutablePlainContainers, value)) {
    return value;
  }
  if (isProxy(value) || !isOwnPlainDataContainer(value)) {
    return value;
  }
  if (mapHas(seen, value)) {
    return mapGet(seen, value);
  }
  if (objectIsFrozen(value) && isRecursivelyFrozenPlainContainer(value)) {
    return value;
  }
  return cloneAndFreezePlainValue(value, seen);
}

function freezeUnfrozenRoot(root, seen) {
  mapSet(seen, root, root);
  const keys = reflectOwnKeys(root);
  let allChildrenFrozen = true;
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    const descriptor = objectGetOwnPropertyDescriptor(root, key);
    if (!descriptor || !objectHasOwn(descriptor, DESCRIPTOR_VALUE_FIELD)) {
      continue;
    }
    const frozenChild = freezeImmutableOwnDataChild(descriptor.value, seen);
    if (frozenChild !== descriptor.value) {
      if (descriptor.writable) {
        root[key] = frozenChild;
      } else {
        allChildrenFrozen = false;
      }
    }
  }
  objectFreeze(root);
  if (allChildrenFrozen) {
    markSeenContainersFrozen(seen);
  }
  return root;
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
  if (weakSetHas(verifiedImmutablePlainContainers, root)) {
    return root;
  }
  if (isProxy(root) || !isOwnPlainDataContainer(root)) {
    return root;
  }
  const seen = new MapConstructor();
  if (!objectIsFrozen(root)) {
    return freezeUnfrozenRoot(root, seen);
  }
  if (isRecursivelyFrozenPlainContainer(root)) {
    return root;
  }
  const cloned = cloneAndFreezePlainValue(root, seen);
  markSeenContainersFrozen(seen);
  return cloned;
}

export {deepFreeze, freezeImmutableOwnData};
