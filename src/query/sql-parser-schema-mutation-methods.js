import {AST_TYPE, EXPR_TYPE, SQL_STORAGE_CLASS, isBuiltinCollation} from './parser-constants.js';
import {PG_ERROR_CODE} from '../runtime/pgwire-protocol-constants.js';
import {QUERY_ERROR_CODE, QUERY_ERROR_MSG} from './query-constants.js';
import {sameSqliteIdentifier} from './sqlite-identifier.js';
import {renderExpression} from './sql-statement-renderer.js';

const LOCAL_STR_ADD = 'add';
const LOCAL_STR_COLUMN_REF = 'column_ref';
const LOCAL_STR_EMPTY = '';
const LOCAL_STR_NUMBER = 'number';
const LOCAL_STR_RENAME = 'rename';
const LOCAL_STR_STRING = 'string';
const LOCAL_STR_UNARY_EXPR = 'unary_expr';
const LOCAL_STR_VALUE = 'value';
const STAR_VALUE = '*';
const LOCAL_STR_PRIMARY_KEY = 'PRIMARY_KEY';
const LOCAL_STR_UNIQUE = 'UNIQUE';
const SQL_SCHEMA_COLUMN = 'column';
const SQL_SCHEMA_CONSTRAINT = 'constraint';
const SQL_SCHEMA_PRIMARY_KEY = 'primary key';
const SQL_SCHEMA_UNIQUE = 'unique';
const SQL_SCHEMA_NOT_NULL = 'not null';
const SQL_SCHEMA_CHECK = 'check';
const CONSTRAINT_TYPE_CHECK = 'CHECK';
const UNSUPPORTED_FOREIGN_KEY_MESSAGE =
  'FOREIGN KEY / REFERENCES constraints are not supported across distributed partitions';
const UNSUPPORTED_ADDED_GENERATED_COLUMN_MESSAGE =
  'ALTER TABLE ADD COLUMN of a generated column is not supported: ' +
  'the table catalog cannot represent the generation';
const ERR_SUBQUERIES_IN_MUTATION = 'Subqueries in mutations are not supported';
const ERR_AGGREGATE_IN_MUTATION =
  'Aggregate functions in mutations are not supported';
const ERR_COLUMN_REF_IN_INSERT =
  'Column references in INSERT VALUES are not supported';
const INDEX_ACCESS_METHOD_BTREE = 'btree';
const ERR_CREATE_INDEX_CONCURRENTLY = 'CREATE INDEX CONCURRENTLY is not supported';
const ERR_INDEX_MUST_HAVE_ONE_COLUMN = 'Index must have at least one column';
const ERR_EXPRESSION_INDEXES_NOT_SUPPORTED = 'Expression indexes are not supported';
const ERR_UNSUPPORTED_COLLATION_PREFIX = 'Unsupported collation sequence: ';
const FK_KEYWORD_FOREIGN_KEY = 'FOREIGN KEY';
const FK_KEYWORD_REFERENCES = 'REFERENCES';
const SUBQUERY_MUTATION_TYPES = new Set([
  'subquery',
  'SUBQUERY',
  'exists',
  'EXISTS',
]);
const LITERAL_DEFAULT_TYPES = new Set([
  LOCAL_STR_NUMBER,
  'single_quote_string',
  LOCAL_STR_STRING,
  'bool',
  'null',
]);
const SIGN_MINUS = '-';
const UNARY_NUMERIC_OPERATORS = new Set(['+', SIGN_MINUS]);
const CREATE_TABLE_PREFIX_PATTERN = /^\s*CREATE\s+TABLE\b/iu;
const CREATE_TABLE_STORAGE_OPTIONS_PATTERN =
  /\s+WITH\s*\(\s*([^)]+)\s*\)\s*;?\s*$/iu;
const CREATE_TABLE_POLICY_ASSIGNMENT_PATTERN =
  /^(split_storage_threshold|split_traffic_threshold)\s*=\s*(\d+)$/iu;
const CREATE_TABLE_POLICY_SEPARATOR = ',';
const CREATE_TABLE_POLICY_OPTION = Object.freeze({
  SPLIT_STORAGE_THRESHOLD: 'split_storage_threshold',
  SPLIT_TRAFFIC_THRESHOLD: 'split_traffic_threshold',
});
const CREATE_TABLE_POLICY_SAFE_INTEGER_ERR = Object.freeze({
  [CREATE_TABLE_POLICY_OPTION.SPLIT_STORAGE_THRESHOLD]:
    'split_storage_threshold must be a safe integer',
  [CREATE_TABLE_POLICY_OPTION.SPLIT_TRAFFIC_THRESHOLD]:
    'split_traffic_threshold must be a safe integer',
});

const CREATE_TABLE_POLICY_PROP = Object.freeze({
  [CREATE_TABLE_POLICY_OPTION.SPLIT_STORAGE_THRESHOLD]: 'splitStorageThreshold',
  [CREATE_TABLE_POLICY_OPTION.SPLIT_TRAFFIC_THRESHOLD]: 'splitTrafficThreshold',
});

function parseCreateTablePolicyAssignments(rawList) {
  const tablePolicy = {};
  const entries = rawList
    .split(CREATE_TABLE_POLICY_SEPARATOR)
    .map((item) => item.trim());
  for (const entry of entries) {
    const match = CREATE_TABLE_POLICY_ASSIGNMENT_PATTERN.exec(entry);
    if (!match) {
      return null;
    }
    const key = match[1].toLowerCase();
    const propName = CREATE_TABLE_POLICY_PROP[key];
    if (Object.prototype.hasOwnProperty.call(tablePolicy, propName)) {
      return null;
    }
    const numericValue = Number(match[2]);
    if (!Number.isSafeInteger(numericValue)) {
      throw new Error(CREATE_TABLE_POLICY_SAFE_INTEGER_ERR[key]);
    }
    tablePolicy[propName] = numericValue;
  }
  return Object.keys(tablePolicy).length > 0 ? tablePolicy : null;
}

function extractCreateTableStorageOptions(sql) {
  if (
    typeof sql !== LOCAL_STR_STRING ||
    !CREATE_TABLE_PREFIX_PATTERN.test(sql)
  ) {
    return {sql, options: null};
  }
  const match = CREATE_TABLE_STORAGE_OPTIONS_PATTERN.exec(sql);
  if (!match) {
    return {sql, options: null};
  }
  const tablePolicy = parseCreateTablePolicyAssignments(match[1]);
  if (!tablePolicy) {
    return {sql, options: null};
  }
  return {
    sql: sql.slice(0, match.index).trimEnd(),
    options: {tablePolicy},
  };
}

function isSignedNumberDefaultNode(valueNode) {
  return valueNode?.type === LOCAL_STR_UNARY_EXPR &&
    UNARY_NUMERIC_OPERATORS.has(valueNode.operator) &&
    valueNode.expr?.type === LOCAL_STR_NUMBER;
}

function throwNonLiteralDefaultError() {
  const error = new Error(QUERY_ERROR_MSG.NON_LITERAL_DEFAULT_UNSUPPORTED);
  error.code = QUERY_ERROR_CODE.UNSUPPORTED_SQL_FEATURE;
  throw error;
}

function applyNumericDefaultSign(operator, literalNode) {
  if (operator !== SIGN_MINUS) {
    return literalNode;
  }
  if (literalNode.sqlType === SQL_STORAGE_CLASS.REAL) {
    return {...literalNode, value: `${SIGN_MINUS}${literalNode.value}`};
  }
  const negated = literalNode.value === 0 ? 0 : -literalNode.value;
  return {...literalNode, value: negated};
}

function convertLiteralDefaultValueNode(parser, valueNode) {
  if (isSignedNumberDefaultNode(valueNode)) {
    return applyNumericDefaultSign(
      valueNode.operator,
      parser.convertValue(valueNode.expr),
    );
  }
  if (!LITERAL_DEFAULT_TYPES.has(valueNode?.type)) {
    throwNonLiteralDefaultError();
  }
  return parser.convertValue(valueNode);
}

function resolveFirstAlterExpression(ast) {
  const expressions = Array.isArray(ast?.expr) ? ast.expr : [];
  return expressions[0] || null;
}

function normalizeAlterLabel(value) {
  return typeof value === LOCAL_STR_STRING ?
    value.toLowerCase() : LOCAL_STR_EMPTY;
}

function resolveOptionalAlterValue(value) {
  return value === undefined ? null : value;
}

function selectAlterColumnName(oldColumnName, columnName) {
  return oldColumnName || columnName;
}

function resolveRenamedColumnName(action, columnName) {
  return action === LOCAL_STR_RENAME ? columnName : null;
}

function resolveReturningColumnName(column) {
  const expression = column?.expr;
  if (expression?.type !== LOCAL_STR_COLUMN_REF) {
    return null;
  }
  const columnRef = expression.column;
  if (typeof columnRef === LOCAL_STR_STRING) {
    return columnRef;
  }
  return columnRef?.expr?.value || null;
}

function isReturningStar(columns) {
  return columns.length === 1 &&
    columns[0]?.expr?.type === LOCAL_STR_COLUMN_REF &&
    columns[0]?.expr?.column === STAR_VALUE;
}

function externalSchemaIdentifier(value) {
  if (typeof value === LOCAL_STR_STRING) return value;
  const candidate = value?.expr?.value ?? value?.value ?? value?.column;
  return typeof candidate === LOCAL_STR_STRING ?
    candidate :
    String(candidate || LOCAL_STR_EMPTY);
}

function throwUnsupportedFeature(
  message,
  sqlState = PG_ERROR_CODE.FEATURE_NOT_SUPPORTED,
) {
  const error = new Error(message);
  error.code = QUERY_ERROR_CODE.UNSUPPORTED_SQL_FEATURE;
  error.sqlState = sqlState;
  throw error;
}

function assertValidMutationNode(expr, allowColumns) {
  if (SUBQUERY_MUTATION_TYPES.has(expr.type)) {
    throwUnsupportedFeature(ERR_SUBQUERIES_IN_MUTATION);
  }
  if (expr.type === EXPR_TYPE.AGGREGATE) {
    throwUnsupportedFeature(ERR_AGGREGATE_IN_MUTATION);
  }
  if (!allowColumns && expr.type === EXPR_TYPE.COLUMN_REF) {
    throwUnsupportedFeature(ERR_COLUMN_REF_IN_INSERT);
  }
}

function collectMutationChildNodes(expr) {
  const children = [
    expr.left,
    expr.right,
    expr.operand,
    expr.expression,
    expr.expr,
    expr.elseExpr,
  ].filter(Boolean);
  if (Array.isArray(expr.args)) {
    children.push(...expr.args);
  } else if (expr.args) {
    children.push(expr.args);
  }
  for (const cond of expr.conditions || []) {
    if (cond?.when) children.push(cond.when);
    if (cond?.thenExpression) children.push(cond.thenExpression);
  }
  return children;
}

function isForeignKeyDefinition(def) {
  if (def?.reference_definition) return true;
  const cType = String(def?.constraint_type || LOCAL_STR_EMPTY).toUpperCase();
  return (
    cType.includes(FK_KEYWORD_FOREIGN_KEY) ||
    cType.includes(FK_KEYWORD_REFERENCES)
  );
}

// A CHECK expression goes through the one expression converter and the one
// renderer, so it is carried exactly (COLLATE, ESCAPE, literal classes) or
// refused.
function extractFirstCheckSql(parser, definitionList) {
  if (!Array.isArray(definitionList) || definitionList.length === 0) {
    return null;
  }
  return renderExpression(parser.convertExpression(definitionList[0]));
}

function columnCollation(def) {
  if (!def.collate) return null;
  const raw = def.collate.collate.name;
  const name = typeof raw === LOCAL_STR_STRING ? raw : raw.value;
  const upper = String(name).toUpperCase();
  if (!isBuiltinCollation(upper)) {
    throwUnsupportedFeature(ERR_UNSUPPORTED_COLLATION_PREFIX + String(name));
  }
  return upper;
}

function buildCreateTableColumn(parser, def) {
  if (isForeignKeyDefinition(def)) {
    throwUnsupportedFeature(UNSUPPORTED_FOREIGN_KEY_MESSAGE);
  }
  return {
    name: externalSchemaIdentifier(def.column.column),
    // A column declared without a type has no dataType (schema derivation
    // records the type of the same affinity).
    dataType: def.definition ? {
      name: def.definition.dataType,
      length: def.definition.length || null,
      precision: null,
      scale: null,
    } : null,
    collation: columnCollation(def),
    primaryKey: !!def.primary_key,
    notNull: def.nullable?.type === SQL_SCHEMA_NOT_NULL,
    unique: !!def.unique,
    checkSql: extractFirstCheckSql(parser, def.check?.definition),
    defaultValue: parser.convertColumnDefaultLiteral(def.default_val),
  };
}

// An added column's definition in CREATE TABLE's column shape. A generated
// column is refused: the catalog has no field for its generation, so a
// partition founded from the catalog would hold a plain writable column.
function buildAddedColumnDefinition(parser, expression) {
  if (expression?.generated) {
    throwUnsupportedFeature(UNSUPPORTED_ADDED_GENERATED_COLUMN_MESSAGE);
  }
  return buildCreateTableColumn(parser, expression);
}

function applyCreateTableConstraint(parser, def, tableConstraints) {
  if (isForeignKeyDefinition(def)) {
    throwUnsupportedFeature(UNSUPPORTED_FOREIGN_KEY_MESSAGE);
  }
  const cType = String(def.constraint_type || LOCAL_STR_EMPTY).toLowerCase();
  if (cType === SQL_SCHEMA_PRIMARY_KEY) {
    const pkColumns = def.definition.map((d) =>
      externalSchemaIdentifier(d.column),
    );
    tableConstraints.push({type: LOCAL_STR_PRIMARY_KEY, columns: pkColumns});
    return pkColumns;
  }
  if (cType === SQL_SCHEMA_UNIQUE) {
    const uniqueColumns = def.definition.map((d) =>
      externalSchemaIdentifier(d.column),
    );
    tableConstraints.push({type: LOCAL_STR_UNIQUE, columns: uniqueColumns});
    return null;
  }
  if (cType === SQL_SCHEMA_CHECK) {
    const checkSql = extractFirstCheckSql(parser, def.definition);
    if (checkSql) {
      tableConstraints.push({type: CONSTRAINT_TYPE_CHECK, checkSql});
    }
  }
  return null;
}

function markSinglePrimaryKeyColumn(columns, primaryKey) {
  if (!Array.isArray(primaryKey) || primaryKey.length !== 1) {
    return;
  }
  const col = columns.find((c) => sameSqliteIdentifier(c.name, primaryKey[0]));
  if (col) {
    col.primaryKey = true;
  }
}

function validateIndexTypeEntry(t) {
  if (typeof t === LOCAL_STR_STRING &&
      ![SQL_SCHEMA_UNIQUE, INDEX_ACCESS_METHOD_BTREE].includes(t.toLowerCase())) {
    throwUnsupportedFeature(`Index access method '${t}' is not supported`);
  }
}

function validateIndexType(indexType) {
  if (typeof indexType === LOCAL_STR_STRING) {
    validateIndexTypeEntry(indexType);
  } else if (Array.isArray(indexType)) {
    for (const t of indexType) {
      validateIndexTypeEntry(t);
    }
  }
}

function validateCreateIndexMethod(ast, sql) {
  const usingMethod = ast.index_using?.type ||
    (typeof ast.index_using === LOCAL_STR_STRING ? ast.index_using : null);
  if (usingMethod && usingMethod.toLowerCase() !== INDEX_ACCESS_METHOD_BTREE) {
    throwUnsupportedFeature(`Index access method '${usingMethod}' is not supported`);
  }
  validateIndexType(ast.index_type);
  if (typeof sql === LOCAL_STR_STRING) {
    const match = /\bUSING\s+([a-zA-Z0-9_]+)\b/iu.exec(sql);
    if (match && match[1].toLowerCase() !== INDEX_ACCESS_METHOD_BTREE) {
      throwUnsupportedFeature(`Index access method '${match[1]}' is not supported`);
    }
  }
}

function validateCreateIndexFeatures(ast, sql) {
  if (ast.concurrently || (typeof sql === LOCAL_STR_STRING && /\bCONCURRENTLY\b/iu.test(sql))) {
    throwUnsupportedFeature(ERR_CREATE_INDEX_CONCURRENTLY);
  }
  validateCreateIndexMethod(ast, sql);
}

function extractCreateIndexColumns(indexColumns) {
  if (!Array.isArray(indexColumns) || indexColumns.length === 0) {
    throwUnsupportedFeature(ERR_INDEX_MUST_HAVE_ONE_COLUMN);
  }
  const columns = [];
  for (const c of indexColumns) {
    let colName = null;
    if (c && c.type === LOCAL_STR_COLUMN_REF) {
      if (typeof c.column === LOCAL_STR_STRING) {
        colName = c.column;
      } else if (typeof c.column?.expr?.value === LOCAL_STR_STRING) {
        colName = c.column.expr.value;
      }
    }
    if (!colName) {
      throwUnsupportedFeature(ERR_EXPRESSION_INDEXES_NOT_SUPPORTED);
    }
    columns.push(colName);
  }
  return columns;
}

function resolveCreateIndexUniqueness(ast, sql) {
  return Boolean(
    (typeof ast.index_type === LOCAL_STR_STRING &&
      ast.index_type.toLowerCase() === SQL_SCHEMA_UNIQUE) ||
    (Array.isArray(ast.index_type) &&
      ast.index_type.some((t) => String(t).toLowerCase() === SQL_SCHEMA_UNIQUE)) ||
    (typeof sql === LOCAL_STR_STRING && /\bCREATE\s+UNIQUE\s+INDEX\b/iu.test(sql)),
  );
}

const sqlParserSchemaMutationMethods = {
  convertMutationValue(val, {allowColumns = false} = {}) {
    if (!val) {
      return {type: EXPR_TYPE.LITERAL, value: null, sqlType: SQL_STORAGE_CLASS.NULL};
    }
    const converted = this.convertExpression(val);
    this.validateMutationExpression(converted, {allowColumns});
    return converted;
  },

  validateMutationExpression(expr, {allowColumns = false} = {}) {
    if (!expr) return;
    if (Array.isArray(expr)) {
      for (const item of expr) {
        this.validateMutationExpression(item, {allowColumns});
      }
      return;
    }
    assertValidMutationNode(expr, allowColumns);
    for (const child of collectMutationChildNodes(expr)) {
      this.validateMutationExpression(child, {allowColumns});
    }
  },

  hasForeignKeyConstraint(ast) {
    if ((ast.create_definitions || []).some(isForeignKeyDefinition)) {
      return true;
    }
    if (typeof this.sql !== LOCAL_STR_STRING) {
      return false;
    }
    const unquoted = this.sql.replace(/'[^']*'/g, LOCAL_STR_EMPTY)
      .replace(/"[^"]*"/g, LOCAL_STR_EMPTY);
    return /\bREFERENCES\b/iu.test(unquoted) ||
      /\bFOREIGN\s+KEY\b/iu.test(unquoted);
  },

  convertCreateTable(ast) {
    if (this.hasForeignKeyConstraint(ast)) {
      throwUnsupportedFeature(UNSUPPORTED_FOREIGN_KEY_MESSAGE);
    }
    const tableName = ast.table[0].table;
    const columns = [];
    const tableConstraints = [];
    let primaryKey = null;

    for (const def of ast.create_definitions || []) {
      if (def.resource === SQL_SCHEMA_COLUMN) {
        const column = buildCreateTableColumn(this, def);
        columns.push(column);
        if (column.primaryKey && !primaryKey) {
          primaryKey = [column.name];
        }
      } else if (def.resource === SQL_SCHEMA_CONSTRAINT) {
        const pkOverride = applyCreateTableConstraint(
          this,
          def,
          tableConstraints,
        );
        if (pkOverride) {
          primaryKey = pkOverride;
        }
      }
    }

    markSinglePrimaryKeyColumn(columns, primaryKey);
    columns.tableConstraints = tableConstraints;
    columns.primaryKey = primaryKey;

    return {
      type: AST_TYPE.CREATE_TABLE,
      tableName,
      ifNotExists: !!ast.if_not_exists,
      columns,
      tableConstraints,
      primaryKey,
    };
  },
  /**
   * Convert a RETURNING clause from node-sql-parser AST.
   * Handles both SQLite and PG mode AST shapes.
   * @param {Object|null} returning - Raw returning clause from parser AST.
   * @return {string[]|string|null} Column names, '*', or null.
   * @private
   */
  convertReturning(returning) {
    const columns = Array.isArray(returning?.columns) ?
      returning.columns : [];
    if (columns.length === 0) {
      return null;
    }
    if (isReturningStar(columns)) {
      return STAR_VALUE;
    }
    const names = columns.map(resolveReturningColumnName);
    if (names.some((name) => typeof name !== LOCAL_STR_STRING)) {
      // A RETURNING expression this AST cannot carry: refused, never
      // dropped (a dropped clause would read as no RETURNING at all).
      const error = new Error(QUERY_ERROR_MSG.RETURNING_UNSUPPORTED);
      error.code = QUERY_ERROR_CODE.UNSUPPORTED_SQL_FEATURE;
      throw error;
    }
    return names;
  },

  convertAlter(ast) {
    const expression = resolveFirstAlterExpression(ast);
    const action = normalizeAlterLabel(expression?.action);
    const columnName = this.resolveAlterColumnName(expression?.column);
    const oldColumnName = this.resolveAlterColumnName(expression?.old_column);
    return {
      type: AST_TYPE.ALTER_TABLE,
      table: resolveOptionalAlterValue(ast.table?.[0]?.table),
      operation: {
        action,
        resource: normalizeAlterLabel(expression?.resource),
        columnName: selectAlterColumnName(oldColumnName, columnName),
        newColumnName: resolveRenamedColumnName(action, columnName),
        dataType: resolveOptionalAlterValue(
          expression?.definition?.dataType,
        ),
        // An added column's definition in CREATE TABLE's column shape (the
        // ALTER expression is a column definition), for the one builder.
        columnDefinition: action === LOCAL_STR_ADD ?
          buildAddedColumnDefinition(this, expression) : null,
        keyword: resolveOptionalAlterValue(expression?.keyword),
      },
    };
  },

  resolveAlterColumnName(columnRef) {
    if (typeof columnRef?.column === LOCAL_STR_STRING) {
      return columnRef.column;
    }
    return columnRef?.column?.expr?.value || null;
  },

  convertColumnDefaultLiteral(defaultNode) {
    if (!Object.prototype.hasOwnProperty.call(
      defaultNode || {},
      LOCAL_STR_VALUE,
    )) {
      return null;
    }
    return convertLiteralDefaultValueNode(this, defaultNode.value);
  },

  convertCreateIndex(ast) {
    validateCreateIndexFeatures(ast, this.sql);
    const columns = extractCreateIndexColumns(ast.index_columns);
    const indexName = typeof ast.index === 'string' ?
      ast.index :
      (ast.index?.name ?? String(ast.index || ''));
    const tableName = typeof ast.table === 'string' ?
      ast.table :
      (ast.table?.table ?? ast.table?.name ?? null);
    const isUnique = resolveCreateIndexUniqueness(ast, this.sql);

    return {
      type: AST_TYPE.CREATE_INDEX,
      indexName,
      tableName,
      columns,
      unique: isUnique,
      ifNotExists: Boolean(ast.if_not_exists),
      indexType: 'btree',
      rawSql: this.sql,
    };
  },
};

export {extractCreateTableStorageOptions, sqlParserSchemaMutationMethods};
