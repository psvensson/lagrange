// Bounded pure-function memo for converted SQL ASTs, keyed by `(dialect, sql)`.
// Each lookup returns an isolated deep clone so callers may annotate or
// transform their AST without affecting subsequent parses of the same SQL text.

const SQL_PARSE_MEMO_MAX_ENTRIES = 256;
const SQL_PARSE_MEMO_MAX_SQL_LENGTH = 65536;
const SQL_PARSE_MEMO_MAX_TOTAL_CHARS = 1024 * 1024;
const DIALECT_KEY_SEPARATOR = '\0';
// Matches sqlite3Isspace / SPAN_EDGE_WHITESPACE (sql-parser-source-text.js):
// only ASCII SQL edge whitespace is stripped so Unicode whitespace (\u00A0,
// \uFEFF) never diverges between cold parse and warm memo/cache lookup.
const SQL_ASCII_EDGE_WHITESPACE = /^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/gu;
const ZERO = 0;

function trimAsciiSqlWhitespace(text) {
  return typeof text === 'string' ?
    text.replace(SQL_ASCII_EDGE_WHITESPACE, '') :
    text;
}

function restoreRawSqlForWhitespaceVariant(cloned, rawSql, normalizedSql) {
  if (
    typeof rawSql === 'string' &&
    typeof cloned?.rawSql === 'string' &&
    cloned.rawSql !== rawSql &&
    trimAsciiSqlWhitespace(cloned.rawSql) === normalizedSql
  ) {
    cloned.rawSql = rawSql;
  }
  return cloned;
}

function cloneAstValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let index = 0; index < value.length; index += 1) {
      out[index] = cloneAstValue(value[index]);
    }
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return structuredClone(value);
  const out = proto === null ? Object.create(null) : {};
  for (const key of Object.keys(value)) {
    out[key] = cloneAstValue(value[key]);
  }
  return out;
}

class SqlAstParseMemo {
  #entries = new Map();
  #maxEntries;
  #maxTotalChars;
  #totalChars = ZERO;

  constructor(
    maxEntries = SQL_PARSE_MEMO_MAX_ENTRIES,
    maxTotalChars = SQL_PARSE_MEMO_MAX_TOTAL_CHARS,
  ) {
    this.#maxEntries = maxEntries;
    this.#maxTotalChars = maxTotalChars;
  }

  get size() {
    return this.#entries.size;
  }

  get totalChars() {
    return this.#totalChars;
  }

  clear() {
    this.#entries.clear();
    this.#totalChars = ZERO;
  }

  readClone(dialect, sql) {
    if (typeof sql !== 'string') {
      return null;
    }
    const normalizedSql = trimAsciiSqlWhitespace(sql);
    if (
      normalizedSql.length === ZERO ||
      normalizedSql.length > SQL_PARSE_MEMO_MAX_SQL_LENGTH
    ) {
      return null;
    }
    const key = `${dialect}${DIALECT_KEY_SEPARATOR}${normalizedSql}`;
    const stored = this.#entries.get(key);
    if (stored === undefined) return null;
    this.#entries.delete(key);
    this.#entries.set(key, stored);
    return restoreRawSqlForWhitespaceVariant(
      cloneAstValue(stored),
      sql,
      normalizedSql,
    );
  }

  recordClone(dialect, sql, ast) {
    if (typeof sql !== 'string') {
      return;
    }
    const normalizedSql = trimAsciiSqlWhitespace(sql);
    if (
      normalizedSql.length === ZERO ||
      normalizedSql.length > SQL_PARSE_MEMO_MAX_SQL_LENGTH
    ) {
      return;
    }
    const key = `${dialect}${DIALECT_KEY_SEPARATOR}${normalizedSql}`;
    if (this.#maxEntries <= ZERO || key.length > this.#maxTotalChars) {
      return;
    }
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
      this.#totalChars -= key.length;
    }
    while (
      this.#entries.size > ZERO &&
      (this.#entries.size >= this.#maxEntries ||
        this.#totalChars + key.length > this.#maxTotalChars)
    ) {
      const oldestKey = this.#entries.keys().next().value;
      this.#entries.delete(oldestKey);
      this.#totalChars -= oldestKey.length;
    }
    this.#entries.set(key, cloneAstValue(ast));
    this.#totalChars += key.length;
  }
}

const SHARED_SQL_AST_PARSE_MEMO = new SqlAstParseMemo();

export {
  SHARED_SQL_AST_PARSE_MEMO,
  SQL_PARSE_MEMO_MAX_SQL_LENGTH,
  SQL_PARSE_MEMO_MAX_TOTAL_CHARS,
  SqlAstParseMemo,
  cloneAstValue,
  restoreRawSqlForWhitespaceVariant,
  trimAsciiSqlWhitespace,
};
