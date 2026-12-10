import {SQL_PARSE_CACHE} from './query-constants.js';
import {
  SQL_PARSE_MEMO_MAX_SQL_LENGTH,
  cloneAstValue,
  restoreRawSqlForWhitespaceVariant,
  trimAsciiSqlWhitespace,
} from './sql-parser-ast-memo.js';

const AST_TEMPLATE_KEY_SYMBOL = Symbol.for('lagrange.sqlParseCache.templateKey');
const PARSED_AST_CAPTURE_SYMBOL = Symbol.for(
  'lagrange.sqlQueryEngine.parsedAstCapture',
);
const MAX_CACHED_TEXT_LENGTH = SQL_PARSE_MEMO_MAX_SQL_LENGTH;
const SQL_PARSE_CACHE_DEFAULT_MAX_TOTAL_CHARS = 2 * 1024 * 1024;
const ZERO = 0;

function normalizeStatementText(text) {
  return trimAsciiSqlWhitespace(text);
}

function exceedsMaxTextLength(normalizedText) {
  return typeof normalizedText === 'string' &&
    normalizedText.length > MAX_CACHED_TEXT_LENGTH;
}

function attachTemplateKey(ast, key) {
  if (ast && typeof ast === 'object') {
    Object.defineProperty(ast, AST_TEMPLATE_KEY_SYMBOL, {
      value: key,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }
  return ast;
}

/**
 * LRU cache for parsed SQL ASTs keyed on normalized (trimmed sql, dialect)
 * with both entry-count and total-character budgets.
 * Uses Map insertion-order semantics for O(1) LRU eviction.
 */
class SqlParseCache {
  constructor(
    maxSize = SQL_PARSE_CACHE.DEFAULT_MAX_SIZE,
    maxTotalChars = SQL_PARSE_CACHE_DEFAULT_MAX_TOTAL_CHARS,
  ) {
    this.maxSize = maxSize;
    this.maxTotalChars = maxTotalChars;
    this.totalChars = ZERO;
    this.cache = new Map();
  }

  /**
   * Returns a deep clone of the cached AST for the given sql/dialect,
   * or null on cache miss. Promotes the entry to most-recently-used.
   */
  get(sql, dialect) {
    const normalizedText = normalizeStatementText(sql);
    if (exceedsMaxTextLength(normalizedText)) {
      return null;
    }
    const key = this.buildKey(normalizedText, dialect);
    const entry = this.cache.get(key);
    if (!entry) return null;
    // Move to end (most recently used)
    this.cache.delete(key);
    this.cache.set(key, entry);
    return restoreRawSqlForWhitespaceVariant(
      this.cloneAst(entry),
      sql,
      normalizedText,
    );
  }

  /**
   * Returns the cached AST without cloning for read-only callers (statement
   * admission and PG wire description), or null on cache miss.
   */
  peekReadOnly(statementText, dialect) {
    const normalizedText = normalizeStatementText(statementText);
    if (exceedsMaxTextLength(normalizedText)) {
      return null;
    }
    const key = this.buildKey(normalizedText, dialect);
    const entry = this.cache.get(key);
    if (!entry) return null;
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  /**
   * Stores an AST under the composite (trimmed sql, dialect) key.
   * Evicts least recently used entries whenever entry-count or char budgets
   * would be exceeded.
   */
  set(sql, dialect, ast) {
    const normalizedText = normalizeStatementText(sql);
    if (exceedsMaxTextLength(normalizedText)) {
      return;
    }
    const key = this.buildKey(normalizedText, dialect);
    const keyChars = typeof key === 'string' ? key.length : ZERO;
    if (this.maxSize <= ZERO || keyChars > this.maxTotalChars) {
      return;
    }
    if (this.cache.has(key)) {
      this.cache.delete(key);
      this.totalChars -= keyChars;
    }
    while (
      this.cache.size > ZERO &&
      (this.cache.size >= this.maxSize ||
        this.totalChars + keyChars > this.maxTotalChars)
    ) {
      const firstKey = this.cache.keys().next().value;
      this.cache.delete(firstKey);
      this.totalChars -= typeof firstKey === 'string' ? firstKey.length : ZERO;
    }
    this.cache.set(key, attachTemplateKey(ast, key));
    this.totalChars += keyChars;
  }

  /**
   * Builds a composite cache key from trimmed statement text and dialect.
   */
  buildKey(statementText, dialect) {
    const normalizedText = normalizeStatementText(statementText);
    return dialect ? `${dialect}:${normalizedText}` : normalizedText;
  }

  /**
   * Deep-clones an AST so callers can mutate freely.
   */
  cloneAst(ast) {
    const cloned = cloneAstValue(ast);
    const key = ast?.[AST_TEMPLATE_KEY_SYMBOL];
    return typeof key === 'string' ? attachTemplateKey(cloned, key) : cloned;
  }

  /**
   * Clear all cached AST entries on DDL / schema changes.
   */
  clear() {
    this.cache.clear();
    this.totalChars = ZERO;
  }
}

export {
  AST_TEMPLATE_KEY_SYMBOL,
  PARSED_AST_CAPTURE_SYMBOL,
  SQL_PARSE_CACHE_DEFAULT_MAX_TOTAL_CHARS,
  SqlParseCache,
};
