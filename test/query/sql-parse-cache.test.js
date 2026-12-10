import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {
  SQL_PARSE_CACHE_DEFAULT_MAX_TOTAL_CHARS,
  SqlParseCache,
} from '../../src/query/sql-parse-cache.js';
import {
  SHARED_SQL_AST_PARSE_MEMO,
  SQL_PARSE_MEMO_MAX_SQL_LENGTH,
  SQL_PARSE_MEMO_MAX_TOTAL_CHARS,
  SqlAstParseMemo,
} from '../../src/query/sql-parser-ast-memo.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {SQL_PARSE_CACHE, QUERY_ERROR_CODE} from '../../src/query/query-constants.js';

describe('SqlParseCache', () => {
  describe('constructor', () => {
    it('should use default max size from constants', () => {
      const cache = new SqlParseCache();
      assert.equal(cache.maxSize, SQL_PARSE_CACHE.DEFAULT_MAX_SIZE);
    });

    it('should accept custom max size', () => {
      const cache = new SqlParseCache(5);
      assert.equal(cache.maxSize, 5);
    });
  });

  describe('get/set round-trip', () => {
    it('should return null on cache miss', () => {
      const cache = new SqlParseCache();
      assert.equal(cache.get('SELECT 1', undefined), null);
    });

    it('should return cached AST on hit', () => {
      const cache = new SqlParseCache();
      const ast = {type: 'select', columns: ['*']};
      cache.set('SELECT *', undefined, ast);
      const result = cache.get('SELECT *', undefined);
      assert.deepStrictEqual(result, ast);
    });

    it('should return a deep clone, not the same reference', () => {
      const cache = new SqlParseCache();
      const ast = {type: 'select', columns: ['a', 'b']};
      cache.set('SELECT a, b', undefined, ast);
      const clone1 = cache.get('SELECT a, b', undefined);
      const clone2 = cache.get('SELECT a, b', undefined);
      assert.notEqual(clone1, clone2);
      assert.notEqual(clone1, ast);
    });

    it('should preserve _paramMapping in cloned PG dialect AST', () => {
      const cache = new SqlParseCache();
      const ast = {
        type: 'select',
        where: {column: 'id', value: '?'},
        _paramMapping: [2, 0, 1],
      };
      cache.set('SELECT * FROM t WHERE id = $1', 'postgresql', ast);
      const result = cache.get(
        'SELECT * FROM t WHERE id = $1', 'postgresql',
      );
      assert.deepStrictEqual(result._paramMapping, [2, 0, 1]);
    });

    it('should not be affected by mutations to returned clone', () => {
      const cache = new SqlParseCache();
      const ast = {type: 'insert', table: 'users'};
      cache.set('INSERT INTO users', undefined, ast);
      const clone = cache.get('INSERT INTO users', undefined);
      clone.type = 'MUTATED';
      const fresh = cache.get('INSERT INTO users', undefined);
      assert.equal(fresh.type, 'insert');
    });
  });

  describe('buildKey', () => {
    it('should use sql alone when no dialect', () => {
      const cache = new SqlParseCache();
      assert.equal(cache.buildKey('SELECT 1', undefined), 'SELECT 1');
      assert.equal(cache.buildKey('SELECT 1', null), 'SELECT 1');
      assert.equal(cache.buildKey('SELECT 1', ''), 'SELECT 1');
    });

    it('should prefix with dialect when provided', () => {
      const cache = new SqlParseCache();
      assert.equal(
        cache.buildKey('SELECT 1', 'postgresql'),
        'postgresql:SELECT 1',
      );
    });

    it('should separate entries by dialect', () => {
      const cache = new SqlParseCache();
      const sqliteAst = {type: 'select', dialect: 'sqlite'};
      const pgAst = {type: 'select', dialect: 'pg'};
      cache.set('SELECT 1', undefined, sqliteAst);
      cache.set('SELECT 1', 'postgresql', pgAst);
      assert.deepStrictEqual(
        cache.get('SELECT 1', undefined),
        sqliteAst,
      );
      assert.deepStrictEqual(
        cache.get('SELECT 1', 'postgresql'),
        pgAst,
      );
    });
  });

  describe('LRU eviction', () => {
    it('should evict least recently used entry at capacity', () => {
      const cache = new SqlParseCache(2);
      cache.set('q1', undefined, {id: 1});
      cache.set('q2', undefined, {id: 2});
      // q1 is LRU, adding q3 should evict q1
      cache.set('q3', undefined, {id: 3});
      assert.equal(cache.get('q1', undefined), null);
      assert.deepStrictEqual(cache.get('q2', undefined), {id: 2});
      assert.deepStrictEqual(cache.get('q3', undefined), {id: 3});
    });

    it('should promote accessed entry so it is not evicted', () => {
      const cache = new SqlParseCache(2);
      cache.set('q1', undefined, {id: 1});
      cache.set('q2', undefined, {id: 2});
      // Access q1 to promote it; q2 is now LRU
      cache.get('q1', undefined);
      cache.set('q3', undefined, {id: 3});
      assert.deepStrictEqual(cache.get('q1', undefined), {id: 1});
      assert.equal(cache.get('q2', undefined), null);
    });

    it('should never exceed max size', () => {
      const cache = new SqlParseCache(3);
      for (let i = 0; i < 10; i++) {
        cache.set(`q${i}`, undefined, {id: i});
      }
      assert.equal(cache.cache.size, 3);
    });

    it('should update existing entry without growing size', () => {
      const cache = new SqlParseCache(2);
      cache.set('q1', undefined, {v: 'old'});
      cache.set('q2', undefined, {v: 2});
      cache.set('q1', undefined, {v: 'new'});
      assert.equal(cache.cache.size, 2);
      assert.deepStrictEqual(cache.get('q1', undefined), {v: 'new'});
    });
  });

  describe('64 KiB length cap, whitespace key parity, and byte-budget LRU', () => {
    it('supports 64 KiB SQL text and normalizes surrounding whitespace', () => {
      assert.equal(SQL_PARSE_MEMO_MAX_SQL_LENGTH, 65536);
      const cache = new SqlParseCache();
      const baseSql = `SELECT '${'a'.repeat(16_000)}'`;
      const ast = {type: 'SELECT', rawSql: baseSql};

      cache.set(`  \n${baseSql}\t  `, 'postgresql', ast);
      assert.equal(cache.cache.size, 1);

      const hitTrimmed = cache.get(baseSql, 'postgresql');
      assert.equal(hitTrimmed.type, 'SELECT');
      assert.equal(hitTrimmed.rawSql, baseSql);

      const spacedLookup = `\t ${baseSql} \n`;
      const hitSpaced = cache.get(spacedLookup, 'postgresql');
      assert.equal(hitSpaced.type, 'SELECT');
      assert.equal(hitSpaced.rawSql, spacedLookup);

      const peeked = cache.peekReadOnly(`   ${baseSql}   `, 'postgresql');
      assert.ok(peeked !== null);
      assert.equal(cache.buildKey(`  ${baseSql}  `, 'postgresql'), `postgresql:${baseSql}`);

      const oversized = `SELECT '${'x'.repeat(SQL_PARSE_MEMO_MAX_SQL_LENGTH + 1)}'`;
      cache.set(oversized, 'postgresql', {type: 'SELECT'});
      assert.equal(cache.get(oversized, 'postgresql'), null);
      assert.equal(cache.peekReadOnly(oversized, 'postgresql'), null);
    });

    it('enforces the 2 MiB totalChars LRU budget on SqlParseCache under distinct 40 KiB queries', () => {
      assert.equal(SQL_PARSE_CACHE_DEFAULT_MAX_TOTAL_CHARS, 2 * 1024 * 1024);
      const cache = new SqlParseCache();
      const payload = 'p'.repeat(40_900);
      const queryAt = (idx) => `SELECT '${String(idx).padStart(4, '0')}:${payload}'`;

      for (let i = 0; i < 70; i += 1) {
        cache.set(queryAt(i), 'postgresql', {type: 'SELECT', idx: i});
        assert.ok(
          cache.totalChars <= cache.maxTotalChars,
          `totalChars ${cache.totalChars} exceeded ${cache.maxTotalChars} at i=${i}`,
        );
      }

      // Oldest 40 KiB entries were evicted; most recent remain cached.
      assert.equal(cache.get(queryAt(0), 'postgresql'), null);
      assert.equal(cache.get(queryAt(10), 'postgresql'), null);
      assert.equal(cache.get(queryAt(69), 'postgresql')?.idx, 69);
      assert.ok(cache.cache.size <= 51 && cache.cache.size >= 45);

      // Re-inserting an existing key keeps totalChars accurate; clear() resets it to 0.
      const beforeUpdate = cache.totalChars;
      cache.set(queryAt(69), 'postgresql', {type: 'SELECT', idx: 690});
      assert.equal(cache.totalChars, beforeUpdate);
      assert.equal(cache.get(queryAt(69), 'postgresql')?.idx, 690);
      cache.clear();
      assert.equal(cache.totalChars, 0);
      assert.equal(cache.cache.size, 0);

      // An entry larger than a custom maxTotalChars is never admitted.
      const tiny = new SqlParseCache(10, 32);
      tiny.set('SELECT 123456789012345678901234567890', 'postgresql', {type: 'SELECT'});
      assert.equal(tiny.cache.size, 0);
      assert.equal(tiny.totalChars, 0);
    });

    it('enforces the 1 MiB totalChars LRU budget and whitespace parity on SqlAstParseMemo', () => {
      assert.equal(SQL_PARSE_MEMO_MAX_TOTAL_CHARS, 1024 * 1024);
      const memo = new SqlAstParseMemo();
      const payload = 'm'.repeat(40_900);
      const queryAt = (idx) => `INSERT INTO t VALUES (${idx}, '${payload}')`;

      memo.recordClone('postgresql', `  ${queryAt(0)}  `, {
        type: 'INSERT',
        idx: 0,
        rawSql: `  ${queryAt(0)}  `,
      });
      const parityHit = memo.readClone('postgresql', queryAt(0));
      assert.equal(parityHit?.idx, 0);
      assert.equal(parityHit?.rawSql, queryAt(0));

      for (let i = 1; i < 40; i += 1) {
        memo.recordClone('postgresql', queryAt(i), {type: 'INSERT', idx: i});
        assert.ok(
          memo.totalChars <= SQL_PARSE_MEMO_MAX_TOTAL_CHARS,
          `memo totalChars ${memo.totalChars} exceeded 1 MiB at i=${i}`,
        );
      }

      assert.equal(memo.readClone('postgresql', queryAt(0)), null);
      assert.equal(memo.readClone('postgresql', queryAt(39))?.idx, 39);
      assert.ok(memo.size <= 25 && memo.size >= 20);
      memo.clear();
      assert.equal(memo.totalChars, 0);
      assert.equal(memo.size, 0);
    });

    it('restricts key whitespace trimming to ASCII SQL whitespace so Unicode whitespace never diverges between cold and warm cache', () => {
      const cache = new SqlParseCache();
      const memo = new SqlAstParseMemo();
      const baseSql = 'SELECT 1';
      const nbspLead = '\u00A0SELECT 1';
      const nbspTrail = 'SELECT 1\u00A0';
      const bomLead = '\uFEFFSELECT 1';

      // Cache & memo normalize ASCII SQL edge whitespace only:
      cache.set(` \t\n\v\f\r${baseSql}\r\f\v\n\t `, 'sqlite', {type: 'SELECT', marker: 'ascii'});
      assert.equal(cache.get(baseSql, 'sqlite')?.marker, 'ascii');
      assert.equal(cache.get(nbspLead, 'sqlite'), null);
      assert.equal(cache.get(nbspTrail, 'sqlite'), null);
      assert.equal(cache.get(bomLead, 'sqlite'), null);

      memo.recordClone('sqlite', baseSql, {type: 'SELECT', marker: 'ascii'});
      assert.equal(memo.readClone('sqlite', `  \t${baseSql}\r\n  `)?.marker, 'ascii');
      assert.equal(memo.readClone('sqlite', nbspLead), null);
      assert.equal(memo.readClone('sqlite', nbspTrail), null);
      assert.equal(memo.readClone('sqlite', bomLead), null);

      // End-to-end SQLParser cold vs warm parity on NBSP leading/trailing SQL:
      SHARED_SQL_AST_PARSE_MEMO.clear();
      let coldLeadErr = null;
      try {
        new SQLParser(nbspLead).parse();
      } catch (err) {
        coldLeadErr = err;
      }
      assert.equal(coldLeadErr?.code, QUERY_ERROR_CODE.UNSUPPORTED_SQL_FEATURE);

      const coldTrailAst = new SQLParser(nbspTrail).parse();
      assert.equal(coldTrailAst.columns[0].span, '1\u00A0');

      // Warm 'SELECT 1' into SHARED_SQL_AST_PARSE_MEMO:
      SHARED_SQL_AST_PARSE_MEMO.clear();
      const warmBaseAst = new SQLParser(baseSql).parse();
      assert.equal(warmBaseAst.columns[0].span, '1');

      // Warm '\u00A0SELECT 1' MUST still fail identically with UNSUPPORTED_SQL_FEATURE:
      let warmLeadErr = null;
      try {
        new SQLParser(nbspLead).parse();
      } catch (err) {
        warmLeadErr = err;
      }
      assert.equal(warmLeadErr?.code, coldLeadErr?.code);

      // Warm 'SELECT 1\u00A0' MUST preserve exact '1\u00A0' span instead of colliding with 'SELECT 1':
      const warmTrailAst = new SQLParser(nbspTrail).parse();
      assert.equal(warmTrailAst.columns[0].span, coldTrailAst.columns[0].span);
    });
  });
});
