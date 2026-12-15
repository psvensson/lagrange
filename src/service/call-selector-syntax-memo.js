/**
 * Owner-held, bounded LRU memo for pure SQL selector syntax artifacts
 * (placeholder structure and deeply frozen SELECT ASTs). Holds zero
 * routing, schema, or authorization state, and never caches parse failures.
 */

const MAX_SELECTOR_SYNTAX_MEMO_ENTRIES = 512;
const SELECTOR_SYNTAX_MEMO_SYMBOL = Symbol('callSelectorSyntaxMemo');

class SelectorSyntaxMemo {
  constructor(maxEntries = MAX_SELECTOR_SYNTAX_MEMO_ENTRIES) {
    this._maxEntries = maxEntries;
    this._astEntriesByParser = new WeakMap();
    this._dollarAstEntries = new Map();
    this._placeholderEntries = new Map();
    this._schemaMeta = new WeakMap();
  }

  getSchemaMeta(schema) {
    return schema && typeof schema === 'object' ? this._schemaMeta.get(schema) || null : null;
  }

  setSchemaMeta(schema, meta) {
    if (schema && typeof schema === 'object') {
      this._schemaMeta.set(schema, meta);
    }
    return meta;
  }

  _readEntry(store, key) {
    if (!store.has(key)) return undefined;
    const value = store.get(key);
    store.delete(key);
    store.set(key, value);
    return value;
  }

  _writeEntry(store, key, value) {
    if (store.has(key)) store.delete(key);
    else if (store.size >= this._maxEntries) store.delete(store.keys().next().value);
    store.set(key, value);
    return value;
  }

  _resolveParserAstStore(parser, createIfMissing) {
    if (!parser || (typeof parser !== 'object' && typeof parser !== 'function')) {
      return null;
    }
    let store = this._astEntriesByParser.get(parser);
    if (!store && createIfMissing) {
      store = new Map();
      this._astEntriesByParser.set(parser, store);
    }
    return store || null;
  }

  getOrComputePlaceholderInfo(statementText, compute) {
    const hit = this._readEntry(this._placeholderEntries, statementText);
    if (hit !== undefined) return hit;
    return this._writeEntry(this._placeholderEntries, statementText, compute());
  }

  getOrComputeAst(parser, statementText, compute, isDollar = false) {
    const existingStore = isDollar ?
      this._dollarAstEntries :
      this._resolveParserAstStore(parser, false);
    if (existingStore) {
      const hit = this._readEntry(existingStore, statementText);
      if (hit !== undefined) return hit;
    }
    const computed = compute();
    const targetStore = isDollar ?
      this._dollarAstEntries :
      this._resolveParserAstStore(parser, true);
    return targetStore ? this._writeEntry(targetStore, statementText, computed) : computed;
  }
}

function resolveOwnerSyntaxMemo(owner, explicitMemo) {
  if (explicitMemo instanceof SelectorSyntaxMemo) return explicitMemo;
  if (!owner || (typeof owner !== 'object' && typeof owner !== 'function')) {
    return null;
  }
  if (Object.hasOwn(owner, SELECTOR_SYNTAX_MEMO_SYMBOL)) {
    return owner[SELECTOR_SYNTAX_MEMO_SYMBOL];
  }
  if (!Object.isExtensible(owner)) return null;
  const memo = new SelectorSyntaxMemo();
  Object.defineProperty(owner, SELECTOR_SYNTAX_MEMO_SYMBOL, {
    configurable: false,
    enumerable: false,
    value: memo,
    writable: false,
  });
  return memo;
}

function resolveOrComputeSelectorAst(
  owner,
  explicitMemo,
  statementText,
  compute,
  isDollar = false,
) {
  const memo = resolveOwnerSyntaxMemo(owner, explicitMemo);
  return memo ? memo.getOrComputeAst(owner, statementText, compute, isDollar) : compute();
}

export {
  SelectorSyntaxMemo,
  resolveOrComputeSelectorAst,
  resolveOwnerSyntaxMemo,
};
