// Intrinsics-independent canonical JSON data: admission predicates, index-based
// collection processing, owned serialization, and content digests that stay
// correct when Object/Array/String prototypes or global intrinsics are
// polluted. Extracted from the opportunity-calculator input-integrity owner
// after fourteen independent verification rounds established the invariant:
// an accepted analytical input must be canonical JSON DATA (own enumerable
// data properties, dense standard arrays, canonical finite numbers), not
// merely JavaScript-coercible data, and no mutable host prototype method is a
// trustworthy validator or serializer. Any guard or contract module that
// admits hostile input should build on these primitives instead of re-deriving
// them per quest.

import {createHash} from 'node:crypto';
import {types} from 'node:util';

const arrayIsArray = Array.isArray;
const CanonicalInt32Array = Int32Array;
const isProxy = types.isProxy.bind(types);
const jsonStringify = JSON.stringify;
const numberIsFinite = Number.isFinite;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectValues = Object.values;
const reflectOwnKeys = Reflect.ownKeys;
const canonicalArrayPrototype = Array.prototype;
const canonicalObjectPrototype = Object.prototype;
const CanonicalWeakSet = WeakSet;
const weakSetAdd = Function.prototype.call.bind(WeakSet.prototype.add);
const weakSetDelete = Function.prototype.call.bind(WeakSet.prototype.delete);
const weakSetHas = Function.prototype.call.bind(WeakSet.prototype.has);

const SHA256 = Object.freeze({
  ALGORITHM: 'sha256',
  FIRST_HEX_LETTER: 'a',
  HEX_LENGTH: 64,
  LAST_HEX_LETTER: 'f',
  OUTPUT_ENCODING: 'hex',
  PREFIX: 'sha256:',
});
const WHITESPACE_CHARACTERS =
  '\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680' +
  '\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a' +
  '\u2028\u2029\u202f\u205f\u3000\ufeff';
const ARRAY_KEY_CHARACTER = Object.freeze({
  FIRST_DIGIT: '0',
  LAST_DIGIT: '9',
});
const DATA_PROPERTY = Object.freeze({
  LENGTH: 'length',
  VALUE: 'value',
});
const SERIALIZATION_OPTION = Object.freeze({
  SORT_KEYS: 'sortKeys',
  SPACING: 'spacing',
});
const SERIALIZATION_TEXT = Object.freeze({
  ARRAY_CLOSE: ']',
  ARRAY_EMPTY: '[]',
  ARRAY_OPEN: '[',
  ARRAY_OPEN_PRETTY: '[\n',
  BOOLEAN_FALSE: 'false',
  BOOLEAN_TRUE: 'true',
  COLON: ':',
  COLON_PRETTY: ': ',
  COMMA: ',',
  COMMA_PRETTY: ',\n',
  INDENTATION_CHARACTER: ' ',
  INVALID_DATA: 'canonical JSON data required',
  NEWLINE: '\n',
  NULL: 'null',
  OBJECT_CLOSE: '}',
  OBJECT_EMPTY: '{}',
  OBJECT_OPEN: '{',
  OBJECT_OPEN_PRETTY: '{\n',
});
const DEFAULT_SERIALIZATION_OPTIONS = objectFreeze({spacing: 0, sortKeys: false});
const DIGEST_SERIALIZATION_OPTIONS = objectFreeze({spacing: 0, sortKeys: true});
const COMPACT_RECORD_LAYOUT = objectFreeze({
  open: SERIALIZATION_TEXT.OBJECT_OPEN,
  separator: SERIALIZATION_TEXT.COMMA,
  indentation: '',
  colon: SERIALIZATION_TEXT.COLON,
});

class CanonicalJsonDataError extends TypeError {
  constructor() {
    super(SERIALIZATION_TEXT.INVALID_DATA);
  }
}

function isNonEmptyText(value) {
  if (typeof value !== 'string') return false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    let isWhitespace = false;
    for (
      let whitespaceIndex = 0;
      whitespaceIndex < WHITESPACE_CHARACTERS.length;
      whitespaceIndex += 1
    ) {
      if (character === WHITESPACE_CHARACTERS[whitespaceIndex]) {
        isWhitespace = true;
        break;
      }
    }
    if (!isWhitespace) return true;
  }
  return false;
}

function isSha256Digest(value) {
  if (
    typeof value !== 'string' ||
    value.length !== SHA256.PREFIX.length + SHA256.HEX_LENGTH
  ) {
    return false;
  }
  for (let index = 0; index < SHA256.PREFIX.length; index += 1) {
    if (value[index] !== SHA256.PREFIX[index]) return false;
  }
  for (let index = SHA256.PREFIX.length; index < value.length; index += 1) {
    const character = value[index];
    const isDigit = character >= ARRAY_KEY_CHARACTER.FIRST_DIGIT &&
      character <= ARRAY_KEY_CHARACTER.LAST_DIGIT;
    const isLowerHex = character >= SHA256.FIRST_HEX_LETTER &&
      character <= SHA256.LAST_HEX_LETTER;
    if (!isDigit && !isLowerHex) return false;
  }
  return true;
}

function isOwnEnumerableDataProperty(value, key) {
  const descriptor = objectGetOwnPropertyDescriptor(value, key);
  return descriptor?.enumerable === true &&
    objectHasOwn(descriptor, DATA_PROPERTY.VALUE);
}

function isRecord(value) {
  if (!value || typeof value !== 'object' || isProxy(value) || arrayIsArray(value)) {
    return false;
  }
  const prototype = objectGetPrototypeOf(value);
  if (prototype !== canonicalObjectPrototype && prototype !== null) {
    return false;
  }
  const keys = reflectOwnKeys(value);
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    if (typeof key !== 'string' ||
        !isOwnEnumerableDataProperty(value, key)) {
      return false;
    }
  }
  return true;
}

function isCanonicalArrayIndexKey(key, length) {
  if (typeof key !== 'string' || key.length === 0) return false;
  if (key.length > 1 && key[0] === ARRAY_KEY_CHARACTER.FIRST_DIGIT) {
    return false;
  }
  for (let index = 0; index < key.length; index += 1) {
    const character = key[index];
    if (character < ARRAY_KEY_CHARACTER.FIRST_DIGIT ||
        character > ARRAY_KEY_CHARACTER.LAST_DIGIT) {
      return false;
    }
  }
  return +key < length;
}

function hasCanonicalLength(value) {
  const descriptor = objectGetOwnPropertyDescriptor(
    value,
    DATA_PROPERTY.LENGTH,
  );
  return objectHasOwn(descriptor, DATA_PROPERTY.VALUE) &&
    descriptor.value === value.length;
}

function isDenseDataArray(value) {
  if (isProxy(value) || !arrayIsArray(value) ||
      objectGetPrototypeOf(value) !== canonicalArrayPrototype ||
      !hasCanonicalLength(value)) {
    return false;
  }
  const keys = reflectOwnKeys(value);
  if (keys.length !== value.length + 1) return false;
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    if (key === DATA_PROPERTY.LENGTH) continue;
    if (!isCanonicalArrayIndexKey(key, value.length) ||
        !isOwnEnumerableDataProperty(value, key)) {
      return false;
    }
  }
  return true;
}

function setOwnArrayValue(value, index, item) {
  objectDefineProperty(value, index, {
    configurable: true,
    enumerable: true,
    writable: true,
    value: item,
  });
}

function appendOwnArrayValue(value, item) {
  setOwnArrayValue(value, value.length, item);
}

function copyArrayByIndex(value, mapper = (item) => item) {
  const length = value.length;
  if (length === 0) return [];
  const copy = objectCreate(null);
  for (let index = 0; index < length; index += 1) {
    copy[index] = mapper(value[index], index);
  }
  return objectValues(copy);
}

function concatenateArraysByIndex(first, second) {
  const firstLength = first.length;
  const secondLength = second.length;
  if (firstLength === 0 && secondLength === 0) return [];
  const combined = objectCreate(null);
  for (let index = 0; index < firstLength; index += 1) {
    combined[index] = first[index];
  }
  for (let index = 0; index < secondLength; index += 1) {
    combined[firstLength + index] = second[index];
  }
  return objectValues(combined);
}

function joinArrayByIndex(value, separator) {
  let joined = '';
  for (let index = 0; index < value.length; index += 1) {
    if (index > 0) joined += separator;
    joined += value[index];
  }
  return joined;
}

function replaceExactSuffixByIndex(value, suffix, replacement) {
  const prefixLength = value.length - suffix.length;
  if (prefixLength < 0) return value;
  for (let index = 0; index < suffix.length; index += 1) {
    if (value[prefixLength + index] !== suffix[index]) return value;
  }
  let result = '';
  for (let index = 0; index < prefixLength; index += 1) {
    result += value[index];
  }
  return result + replacement;
}

function buildIndentation(spacing, depth) {
  let indentation = '';
  const length = spacing * depth;
  for (let index = 0; index < length; index += 1) {
    indentation += SERIALIZATION_TEXT.INDENTATION_CHARACTER;
  }
  return indentation;
}

function readOwnRecordPropertyValue(value, key) {
  if (typeof key !== 'string') throw new CanonicalJsonDataError();
  const descriptor = objectGetOwnPropertyDescriptor(value, key);
  if (descriptor?.enumerable !== true ||
      !objectHasOwn(descriptor, DATA_PROPERTY.VALUE)) {
    throw new CanonicalJsonDataError();
  }
  return descriptor.value;
}

function readOwnRecordValues(value, keys) {
  const values = objectCreate(null);
  for (let index = 0; index < keys.length; index += 1) {
    values[index] = readOwnRecordPropertyValue(value, keys[index]);
  }
  return values;
}

function sortEntryIndices(keys) {
  const length = keys.length;
  const order = new CanonicalInt32Array(length);
  for (let index = 0; index < length; index += 1) {
    let pos = index;
    const key = keys[index];
    while (pos > 0 && keys[order[pos - 1]] > key) {
      order[pos] = order[pos - 1];
      pos -= 1;
    }
    order[pos] = index;
  }
  return order;
}

function readDenseArrayValues(value) {
  if (objectGetPrototypeOf(value) !== canonicalArrayPrototype ||
      !hasCanonicalLength(value)) {
    throw new CanonicalJsonDataError();
  }
  const length = value.length;
  const keys = reflectOwnKeys(value);
  if (keys.length !== length + 1) throw new CanonicalJsonDataError();
  const items = objectCreate(null);
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    if (key === DATA_PROPERTY.LENGTH) continue;
    if (!isCanonicalArrayIndexKey(key, length)) {
      throw new CanonicalJsonDataError();
    }
    const descriptor = objectGetOwnPropertyDescriptor(value, key);
    if (descriptor?.enumerable !== true ||
        !objectHasOwn(descriptor, DATA_PROPERTY.VALUE)) {
      throw new CanonicalJsonDataError();
    }
    items[+key] = descriptor.value;
  }
  return {items, length};
}

function serializeArrayData(value, options, depth, ancestors) {
  const {items, length} = readDenseArrayValues(value);
  if (length === 0) return SERIALIZATION_TEXT.ARRAY_EMPTY;
  const pretty = options.spacing > 0;
  const separator = pretty ?
    SERIALIZATION_TEXT.COMMA_PRETTY :
    SERIALIZATION_TEXT.COMMA;
  const indentation = pretty ?
    buildIndentation(options.spacing, depth + 1) :
    '';
  let serialized = pretty ?
    SERIALIZATION_TEXT.ARRAY_OPEN_PRETTY :
    SERIALIZATION_TEXT.ARRAY_OPEN;
  for (let index = 0; index < length; index += 1) {
    if (index > 0) serialized += separator;
    serialized += indentation +
      serializeDataValue(items[index], options, depth + 1, ancestors);
  }
  if (!pretty) return serialized + SERIALIZATION_TEXT.ARRAY_CLOSE;
  return serialized + SERIALIZATION_TEXT.NEWLINE +
    buildIndentation(options.spacing, depth) +
    SERIALIZATION_TEXT.ARRAY_CLOSE;
}

function serializeSortedRecordEntries(
  value,
  keys,
  options,
  depth,
  ancestors,
  layout,
) {
  const values = readOwnRecordValues(value, keys);
  const order = sortEntryIndices(keys);
  let serialized = layout.open;
  for (let index = 0; index < keys.length; index += 1) {
    if (index > 0) serialized += layout.separator;
    const entryIndex = order[index];
    serialized += layout.indentation + jsonStringify(keys[entryIndex]) +
      layout.colon +
      serializeDataValue(values[entryIndex], options, depth + 1, ancestors);
  }
  return serialized;
}

function serializeUnsortedRecordEntries(
  value,
  keys,
  options,
  depth,
  ancestors,
  layout,
) {
  let serialized = layout.open;
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    const propertyValue = readOwnRecordPropertyValue(value, key);
    if (index > 0) serialized += layout.separator;
    serialized += layout.indentation + jsonStringify(key) + layout.colon +
      serializeDataValue(propertyValue, options, depth + 1, ancestors);
  }
  return serialized;
}

function serializeRecordData(value, options, depth, ancestors) {
  const prototype = objectGetPrototypeOf(value);
  if (prototype !== canonicalObjectPrototype && prototype !== null) {
    throw new CanonicalJsonDataError();
  }
  const keys = reflectOwnKeys(value);
  if (keys.length === 0) return SERIALIZATION_TEXT.OBJECT_EMPTY;
  const pretty = options.spacing > 0;
  const layout = pretty ? {
    open: SERIALIZATION_TEXT.OBJECT_OPEN_PRETTY,
    separator: SERIALIZATION_TEXT.COMMA_PRETTY,
    indentation: buildIndentation(options.spacing, depth + 1),
    colon: SERIALIZATION_TEXT.COLON_PRETTY,
  } : COMPACT_RECORD_LAYOUT;
  const serialized = options.sortKeys ?
    serializeSortedRecordEntries(value, keys, options, depth, ancestors, layout) :
    serializeUnsortedRecordEntries(value, keys, options, depth, ancestors, layout);
  if (!pretty) return serialized + SERIALIZATION_TEXT.OBJECT_CLOSE;
  return serialized + SERIALIZATION_TEXT.NEWLINE +
    buildIndentation(options.spacing, depth) +
    SERIALIZATION_TEXT.OBJECT_CLOSE;
}

function serializeDataValue(value, options, depth, ancestors) {
  if (value === null) return SERIALIZATION_TEXT.NULL;
  if (typeof value === 'string') return jsonStringify(value);
  if (typeof value === 'boolean') {
    return value ?
      SERIALIZATION_TEXT.BOOLEAN_TRUE :
      SERIALIZATION_TEXT.BOOLEAN_FALSE;
  }
  if (typeof value === 'number' && numberIsFinite(value)) return `${value}`;
  // Reject before Array.isArray or reflection, including revoked proxies and
  // nested arrays reached by a direct serializer/digest caller.
  if (typeof value !== 'object' || isProxy(value) || weakSetHas(ancestors, value)) {
    throw new CanonicalJsonDataError();
  }
  weakSetAdd(ancestors, value);
  try {
    if (arrayIsArray(value)) return serializeArrayData(value, options, depth, ancestors);
    return serializeRecordData(value, options, depth, ancestors);
  } finally {
    weakSetDelete(ancestors, value);
  }
}

function serializeJsonData(value, options = DEFAULT_SERIALIZATION_OPTIONS) {
  if (!isRecord(options)) throw new CanonicalJsonDataError();
  const spacing = objectGetOwnPropertyDescriptor(
    options,
    SERIALIZATION_OPTION.SPACING,
  )?.value === 2 ? 2 : 0;
  return serializeDataValue(
    value,
    {
      sortKeys: objectGetOwnPropertyDescriptor(
        options,
        SERIALIZATION_OPTION.SORT_KEYS,
      )?.value === true,
      spacing,
    },
    0,
    new CanonicalWeakSet(),
  );
}

function digest(value) {
  const bytes = serializeDataValue(
    value,
    DIGEST_SERIALIZATION_OPTIONS,
    0,
    new CanonicalWeakSet(),
  );
  return SHA256.PREFIX + createHash(SHA256.ALGORITHM)
    .update(bytes)
    .digest(SHA256.OUTPUT_ENCODING);
}

export {
  appendOwnArrayValue,
  concatenateArraysByIndex,
  copyArrayByIndex,
  digest,
  isDenseDataArray,
  isNonEmptyText,
  isRecord,
  isSha256Digest,
  joinArrayByIndex,
  replaceExactSuffixByIndex,
  serializeJsonData,
};
