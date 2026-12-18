// Cryptographic execution-closure verifier for predecessor placed execution.
//
// Proves whether every file in the predecessor's execution, placement,
// reporting, checkout-preparation and dataset-provisioning closure - derived
// strictly from the extracted trusted predecessor `directory`, plus
// `scripts/lab/`, `package.json`, `package-lock.json`, `.taprc`,
// `dependency-cruiser.config.cjs` and `dependency-policy.json` - has the exact
// same git `mode:type:oid` in `base` and `sha`, with no files added under
// `scripts/lab/` in `sha`. Fails closed on any unreadable tree, missing file,
// directory/symlink escape, unsupported specifier or dynamic code loader.

import fs from 'node:fs';
import path from 'node:path';
import {parse as parseJavaScript} from 'espree';

import {spawnGit} from './git-invocation.js';
import {gitProcessEnvironment} from './git-process-environment.js';

const regExpTest = Function.call.bind(RegExp.prototype.test);
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const jsonParse = JSON.parse.bind(JSON);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayIsArray = Array.isArray;
const arraySort = Function.call.bind(Array.prototype.sort);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringIndexOf = Function.call.bind(String.prototype.indexOf);
const stringReplace = Function.call.bind(String.prototype.replace);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);

const UTF8 = 'utf8';
const EXIT_SUCCESS = 0;
const NUL = '\0';
const GIT_LIST_TREE_ENTRIES = Object.freeze(['ls-tree', '-r', '-z', '--end-of-options']);
const GIT_TREE_HEADER_FIELDS = 3;
const TOKEN = Object.freeze({
  TAB: '\t', SPACE: ' ', COLON: ':', SLASH: '/', BACKSLASH: '\\', OPTION: '-', DOT: '.',
  PARENT: '..', REL_DOT: './', REL_PARENT: '../', NODE: 'node:', SUBPATH: '#', QUERY: '?',
  PLUS: '+', CONST: 'const', RESOLVE: 'resolve', HREF: 'href', JOIN: 'join', FREEZE: 'freeze',
  OBJECT: 'Object', PATH_TO_FILE_URL: 'pathToFileURL', NODE_URL: 'node:url', NODE_PATH: 'node:path',
});
const SPECIFIER_QUERY_OR_HASH = /[?#].*$/u;
const URL_SCHEME_SPECIFIER = /^[a-z][a-z\d+.-]*:/iu;
const JS_MODULE_SUFFIXES = Object.freeze(['.js', '.mjs', '.cjs']);
const AST_SKIP_KEYS = Object.freeze(new Set(['loc', 'range', 'start', 'end']));
const AST_TYPE = Object.freeze({
  ARROW_FN: 'ArrowFunctionExpression', ASSIGN_PATTERN: 'AssignmentPattern',
  BINARY: 'BinaryExpression', BLOCK: 'BlockStatement', BREAK: 'BreakStatement',
  CALL: 'CallExpression', CATCH: 'CatchClause', CONTINUE: 'ContinueStatement',
  EXPORT_ALL: 'ExportAllDeclaration', EXPORT_NAMED: 'ExportNamedDeclaration',
  FN_DECL: 'FunctionDeclaration', FN_EXPR: 'FunctionExpression', IDENTIFIER: 'Identifier',
  IMPORT: 'ImportDeclaration', IMPORT_DEFAULT: 'ImportDefaultSpecifier',
  IMPORT_EXPR: 'ImportExpression', IMPORT_NS: 'ImportNamespaceSpecifier',
  IMPORT_SPEC: 'ImportSpecifier', LABELED: 'LabeledStatement', LITERAL: 'Literal',
  MEMBER: 'MemberExpression', OBJECT_EXPR: 'ObjectExpression', PROGRAM: 'Program',
  PROPERTY: 'Property', TEMPLATE: 'TemplateLiteral', VAR_DECL: 'VariableDeclaration',
  VAR_DECLARATOR: 'VariableDeclarator',
});
const LOADER = Object.freeze({REQUIRE: 'require', CREATE_REQUIRE: 'createRequire'});
const FORBIDDEN_DYNAMIC_CALLEES = Object.freeze(new Set([LOADER.REQUIRE, LOADER.CREATE_REQUIRE]));
const ESPREE_OPTIONS = Object.freeze({ecmaVersion: 'latest', sourceType: 'module'});
const CHECKOUT_PREPARATION = 'scripts/checks/proof-checkout-preparation.js';
const RESOURCE_CONSTANTS = 'scripts/checks/test-resource-classification-constants.js';
const PACKAGE_MANIFEST = 'package.json';
const LAB_TREE_PREFIX = 'scripts/lab/';
const EXECUTION_CLOSURE_ROOTS = Object.freeze([
  'scripts/run-classified-test-files.js',
  'scripts/run-test-files.js',
  'scripts/lab/probe.js',
  'scripts/lab/placement-worker.js',
  'scripts/lab/placement-execution-report-relay.js',
  'scripts/test-execution-report.js',
  CHECKOUT_PREPARATION,
  RESOURCE_CONSTANTS,
]);
// Progress persistence was introduced in Step 3 Stage 1; include it in the
// closure whenever present in the extracted base directory so older bases
// remain readable while Stage 1+ bases enforce its byte-identical closure.
const OPTIONAL_EXECUTION_CLOSURE_ROOTS = Object.freeze([
  'scripts/predecessor-progress-retention.js',
]);
const SPAWNED_ROOT_PROPERTIES = Object.freeze({
  [CHECKOUT_PREPARATION]: 'producer',
  [RESOURCE_CONSTANTS]: 'fetchScript',
});
const EXECUTION_CLOSURE_FIXED_PATHS = Object.freeze([
  PACKAGE_MANIFEST,
  'package-lock.json',
  '.taprc',
  'dependency-cruiser.config.cjs',
  'dependency-policy.json',
]);
const CLOSURE_REASON = Object.freeze({
  TREE_UNREADABLE: 'tree-unreadable',
  DIRECTORY_UNREADABLE: 'directory-unreadable',
  CLOSURE_CHANGED: 'closure-changed',
  DYNAMIC_IMPORT: 'dynamic-import',
  DYNAMIC_REQUIRE: 'dynamic-require',
  OUTSIDE_DIRECTORY: 'outside-directory',
  SPAWNED_ROOT_MISSING: 'spawned-root-missing',
  UNSUPPORTED_IMPORT: 'unsupported-import',
  UNREADABLE: 'unreadable',
  UNPARSEABLE: 'unparseable',
});

const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0;
const closureFail = (reason) => ({ok: false, reason});

function parseGitTreeEntry(record) {
  const tab = stringIndexOf(record, TOKEN.TAB);
  if (tab <= 0) return null;
  const parts = stringSplit(stringSlice(record, 0, tab), TOKEN.SPACE);
  const filePath = stringSlice(record, tab + 1);
  if (parts.length !== GIT_TREE_HEADER_FIELDS || filePath.length === 0) return null;
  return [filePath, `${parts[0]}${TOKEN.COLON}${parts[1]}${TOKEN.COLON}${parts[2]}`];
}

function parseGitTreeOutput(stdout) {
  const entries = new Map();
  for (const record of stringSplit(String(stdout ?? ''), NUL)) {
    if (record.length === 0) continue;
    const parsed = parseGitTreeEntry(record);
    if (!parsed) return null;
    entries.set(parsed[0], parsed[1]);
  }
  return entries;
}

function readGitTreeEntries(root, rev, gitFn) {
  if (!isNonEmptyString(root) || !isNonEmptyString(rev) || stringStartsWith(rev, TOKEN.OPTION)) {
    return null;
  }
  try {
    const result = gitFn([...GIT_LIST_TREE_ENTRIES, rev],
      {cwd: root, encoding: UTF8, env: gitProcessEnvironment()});
    return result?.status === EXIT_SUCCESS && !result.error ?
      parseGitTreeOutput(result.stdout) : null;
  } catch {
    return null;
  }
}

function isWithinDirectory(realDirectory, candidatePath) {
  const relative = path.relative(realDirectory, candidatePath);
  return relative.length > 0 && !stringStartsWith(relative, TOKEN.REL_PARENT) &&
    relative !== TOKEN.PARENT && !path.isAbsolute(relative);
}

function isSafeRelativePosix(relativePosix) {
  return isNonEmptyString(relativePosix) && !stringStartsWith(relativePosix, TOKEN.SLASH) &&
    !stringStartsWith(relativePosix, TOKEN.REL_PARENT) && relativePosix !== TOKEN.PARENT &&
    stringIndexOf(relativePosix, NUL) < 0 && stringIndexOf(relativePosix, TOKEN.BACKSLASH) < 0;
}

function resolveContainedFile(realDirectory, relativePosix) {
  const outside = () => closureFail(`${CLOSURE_REASON.OUTSIDE_DIRECTORY}: ${relativePosix}`);
  if (!isSafeRelativePosix(relativePosix)) return outside();
  const candidate = path.resolve(realDirectory, relativePosix);
  if (!isWithinDirectory(realDirectory, candidate)) return outside();
  try {
    const realFile = fs.realpathSync(candidate);
    return isWithinDirectory(realDirectory, realFile) ? {ok: true, path: realFile} : outside();
  } catch {
    return closureFail(`${CLOSURE_REASON.UNREADABLE}: ${relativePosix}`);
  }
}

function readPackageName(realDirectory) {
  const resolved = resolveContainedFile(realDirectory, PACKAGE_MANIFEST);
  if (!resolved.ok) return resolved;
  try {
    const manifest = jsonParse(fs.readFileSync(resolved.path, UTF8));
    return {ok: true, name: isNonEmptyString(manifest?.name) ? manifest.name : null};
  } catch {
    return closureFail(`${CLOSURE_REASON.UNREADABLE}: ${PACKAGE_MANIFEST}`);
  }
}

function staticStringNodeValue(node) {
  if (node?.type === AST_TYPE.LITERAL && typeof node.value === 'string') return node.value;
  if (node?.type === AST_TYPE.TEMPLATE && node.expressions.length === 0 &&
      typeof node.quasis?.[0]?.value?.cooked === 'string') {
    return node.quasis[0].value.cooked;
  }
  return null;
}

const isStaticModuleDeclaration = (node) =>
  node.type === AST_TYPE.IMPORT || node.type === AST_TYPE.EXPORT_NAMED ||
  node.type === AST_TYPE.EXPORT_ALL;

function memberPropertyName(member) {
  if (member?.type !== AST_TYPE.MEMBER) return null;
  if (member.computed) return staticStringNodeValue(member.property);
  return member.property?.type === AST_TYPE.IDENTIFIER ? member.property.name : null;
}

function dynamicLoaderCalleeName(callee) {
  const name = callee?.type === AST_TYPE.IDENTIFIER ? callee.name : memberPropertyName(callee);
  return name !== null && FORBIDDEN_DYNAMIC_CALLEES.has(name) ? name : null;
}

function pushChildNodes(stack, current, parent) {
  if (arrayIsArray(current)) {
    for (let idx = current.length - 1; idx >= 0; idx -= 1) stack.push([current[idx], parent]);
    return;
  }
  for (const key of objectKeys(current)) {
    if (!AST_SKIP_KEYS.has(key) && current[key] && typeof current[key] === 'object') {
      stack.push([current[key], current]);
    }
  }
}

function visitAstNodes(rootNode, visit) {
  const stack = [[rootNode, null]];
  while (stack.length > 0) {
    const [current, parent] = stack.pop();
    if (!current || typeof current !== 'object') continue;
    if (typeof current.type === 'string' && visit(current, parent) === false) return false;
    pushChildNodes(stack, current, parent);
  }
  return true;
}

function countPatternIdentifiers(root, counts) {
  if (!root) return;
  visitAstNodes(root, (node, parent) => {
    const ignoredKey = parent?.type === AST_TYPE.PROPERTY && parent.key === node &&
      !parent.shorthand;
    const ignoredDefault = parent?.type === AST_TYPE.ASSIGN_PATTERN && parent.right === node;
    if (node.type === AST_TYPE.IDENTIFIER && !ignoredKey && !ignoredDefault) {
      counts.set(node.name, (counts.get(node.name) ?? 0) + 1);
    }
    return true;
  });
}

function isFunctionNode(node) {
  return node.type === AST_TYPE.FN_DECL || node.type === AST_TYPE.FN_EXPR ||
    node.type === AST_TYPE.ARROW_FN;
}

function isImportBindingNode(node) {
  return node.type === AST_TYPE.IMPORT_SPEC || node.type === AST_TYPE.IMPORT_DEFAULT ||
    node.type === AST_TYPE.IMPORT_NS;
}

function recordNodeBindings(node, counts) {
  if (node.type === AST_TYPE.VAR_DECLARATOR) {
    countPatternIdentifiers(node.id, counts);
  } else if (isFunctionNode(node)) {
    countPatternIdentifiers(node.id, counts);
    for (const param of node.params) countPatternIdentifiers(param, counts);
  } else if (node.type === AST_TYPE.CATCH) {
    countPatternIdentifiers(node.param, counts);
  } else if (isImportBindingNode(node)) {
    countPatternIdentifiers(node.local, counts);
  }
}

function indexAst(ast) {
  const parents = new WeakMap();
  const counts = new Map();
  visitAstNodes(ast, (node, parent) => {
    parents.set(node, parent);
    recordNodeBindings(node, counts);
    return true;
  });
  return {parents, counts};
}

function collectTopLevelConstStrings(ast, counts) {
  const strings = new Map();
  for (const stmt of ast.body) {
    if (stmt.type !== AST_TYPE.VAR_DECL || stmt.kind !== TOKEN.CONST) continue;
    for (const decl of stmt.declarations) {
      const value = decl.id?.type === AST_TYPE.IDENTIFIER && counts.get(decl.id.name) === 1 ?
        staticStringNodeValue(decl.init) : null;
      if (value !== null) strings.set(decl.id.name, value);
    }
  }
  return strings;
}

const isResolveMember = (node, parent) =>
  parent?.type === AST_TYPE.MEMBER && parent.object === node && !parent.computed &&
  parent.property?.type === AST_TYPE.IDENTIFIER && parent.property.name === TOKEN.RESOLVE;

function isPropertyOrLabelParent(node, parent) {
  if (parent.type === AST_TYPE.MEMBER && !parent.computed && parent.property === node) return true;
  if (parent.type === AST_TYPE.PROPERTY && !parent.computed && !parent.shorthand &&
      parent.key === node) return true;
  return parent.type === AST_TYPE.LABELED || parent.type === AST_TYPE.BREAK ||
    parent.type === AST_TYPE.CONTINUE;
}

function isIdentifierRef(node, parent) {
  if (node.type !== AST_TYPE.IDENTIFIER || !parent) return false;
  if (parent.type === AST_TYPE.VAR_DECLARATOR && parent.id === node) return false;
  return !isPropertyOrLabelParent(node, parent);
}

function isResolveOnlyParam(fnDecl, paramIndex) {
  const param = fnDecl.params[paramIndex];
  if (param?.type !== AST_TYPE.IDENTIFIER || indexAst(fnDecl.body).counts.has(param.name)) {
    return false;
  }
  return visitAstNodes(fnDecl.body, (node, parent) => (
    isIdentifierRef(node, parent) && node.name === param.name ?
      isResolveMember(node, parent) : true
  ));
}

function collectResolveOnlyHelpers(ast, counts) {
  const helpers = new Map();
  for (const stmt of ast.body) {
    if (stmt.type !== AST_TYPE.FN_DECL || !stmt.id || counts.get(stmt.id.name) !== 1) continue;
    const indices = new Set();
    for (let idx = 0; idx < stmt.params.length; idx += 1) {
      if (isResolveOnlyParam(stmt, idx)) indices.add(idx);
    }
    if (indices.size > 0) helpers.set(stmt.id.name, indices);
  }
  return helpers;
}

function enclosingBlockOf(node, parents) {
  for (let cursor = node; cursor; cursor = parents.get(cursor)) {
    if (cursor.type === AST_TYPE.BLOCK || cursor.type === AST_TYPE.PROGRAM) return cursor;
  }
  return null;
}

function isSafeHelperArg(node, parent, helpers) {
  const indices = parent?.type === AST_TYPE.CALL && parent.callee?.type === AST_TYPE.IDENTIFIER ?
    helpers.get(parent.callee.name) : null;
  if (!indices) return false;
  for (let idx = 0; idx < parent.arguments.length; idx += 1) {
    if (parent.arguments[idx] === node && indices.has(idx)) return true;
  }
  return false;
}

function isResolveOnlyCreateRequire(callNode, parent, ctx) {
  const decl = parent?.type === AST_TYPE.VAR_DECLARATOR && parent.init === callNode &&
    parent.id?.type === AST_TYPE.IDENTIFIER ? ctx.parents.get(parent) : null;
  const scope = decl?.type === AST_TYPE.VAR_DECL && decl.kind === TOKEN.CONST ?
    enclosingBlockOf(decl, ctx.parents) : null;
  if (!scope) return false;
  const varName = parent.id.name;
  if (indexAst(scope).counts.get(varName) !== 1) return false;
  return visitAstNodes(scope, (node, nodeParent) => (
    isIdentifierRef(node, nodeParent) && node.name === varName ?
      (isResolveMember(node, nodeParent) || isSafeHelperArg(node, nodeParent, ctx.resolveHelpers)) :
      true
  ));
}

function matchesImportSpecifier(spec, localName, isDefault) {
  if (isDefault) return spec.type === AST_TYPE.IMPORT_DEFAULT && spec.local.name === localName;
  return spec.type === AST_TYPE.IMPORT_SPEC &&
    spec.imported?.name === localName && spec.local.name === localName;
}

function hasBuiltinImport(ast, counts, sourceName, localName, isDefault) {
  if (counts.get(localName) !== 1) return false;
  for (const stmt of ast.body) {
    if (stmt.type !== AST_TYPE.IMPORT || staticStringNodeValue(stmt.source) !== sourceName) {
      continue;
    }
    if (arrayFind(stmt.specifiers, (spec) => matchesImportSpecifier(spec, localName, isDefault))) {
      return true;
    }
  }
  return false;
}

function isQueryExpression(node) {
  const literal = staticStringNodeValue(node);
  if (literal !== null) return stringStartsWith(literal, TOKEN.QUERY);
  const cooked = node?.type === AST_TYPE.TEMPLATE ? node.quasis?.[0]?.value?.cooked : null;
  return typeof cooked === 'string' && stringStartsWith(cooked, TOKEN.QUERY);
}

function unwrapQueryBinary(node) {
  if (node?.type === AST_TYPE.BINARY && node.operator === TOKEN.PLUS &&
      isQueryExpression(node.right)) {
    return node.left;
  }
  return node;
}

function unwrapTemplateExpression(node) {
  if (node?.type !== AST_TYPE.TEMPLATE || node.expressions.length !== 1) return node;
  const head = node.quasis[0]?.value?.cooked;
  const tail = node.quasis[1]?.value?.cooked;
  const validTail = tail === '' || (typeof tail === 'string' && stringStartsWith(tail, TOKEN.QUERY));
  return head === '' && validTail ? node.expressions[0] : node;
}

function isPathToFileUrlCall(node, ctx) {
  return node?.type === AST_TYPE.CALL && node.callee?.type === AST_TYPE.IDENTIFIER &&
    node.callee.name === TOKEN.PATH_TO_FILE_URL && node.arguments.length === 1 &&
    hasBuiltinImport(ctx.ast, ctx.counts, TOKEN.NODE_URL, TOKEN.PATH_TO_FILE_URL, false);
}

function isNamedMemberAccess(node, propName) {
  return node?.type === AST_TYPE.MEMBER && !node.computed &&
    node.object?.type === AST_TYPE.IDENTIFIER && node.property?.name === propName;
}

function isPathJoinCall(node, ctx) {
  const hasTwoArgs = node?.type === AST_TYPE.CALL && node.arguments.length === 2 &&
    node.arguments[0]?.type === AST_TYPE.IDENTIFIER;
  return hasTwoArgs && isNamedMemberAccess(node.callee, TOKEN.JOIN) &&
    hasBuiltinImport(ctx.ast, ctx.counts, TOKEN.NODE_PATH, node.callee.object.name, true);
}

function extractFileUrlPathArg(init, ctx) {
  const expr = unwrapTemplateExpression(unwrapQueryBinary(init));
  if (expr?.type !== AST_TYPE.MEMBER || expr.computed || expr.property?.name !== TOKEN.HREF) {
    return null;
  }
  if (!isPathToFileUrlCall(expr.object, ctx)) return null;
  const joinCall = expr.object.arguments[0];
  return isPathJoinCall(joinCall, ctx) ? joinCall.arguments[1] : null;
}

function unwrapFrozenObject(init) {
  const callee = init?.type === AST_TYPE.CALL ? init.callee : null;
  const isFreeze = callee?.type === AST_TYPE.MEMBER && !callee.computed &&
    callee.object?.name === TOKEN.OBJECT && callee.property?.name === TOKEN.FREEZE;
  return isFreeze ? init.arguments[0] : init;
}

function readExportedObjectProperty(ast, exportName, propName) {
  for (const stmt of ast.body) {
    const decl = stmt.type === AST_TYPE.EXPORT_NAMED ? stmt.declaration : null;
    if (decl?.type !== AST_TYPE.VAR_DECL || decl.kind !== TOKEN.CONST) continue;
    const entry = arrayFind(decl.declarations, (item) => item.id?.name === exportName);
    if (!entry) continue;
    const obj = unwrapFrozenObject(entry.init);
    if (obj?.type !== AST_TYPE.OBJECT_EXPR) return null;
    const prop = arrayFind(obj.properties, (item) =>
      item.type === AST_TYPE.PROPERTY && !item.computed && item.key?.name === propName);
    return prop ? staticStringNodeValue(prop.value) : null;
  }
  return null;
}

function findImportedNamedBinding(ast, localName) {
  for (const stmt of ast.body) {
    if (stmt.type !== AST_TYPE.IMPORT) continue;
    const spec = arrayFind(stmt.specifiers, (item) =>
      item.type === AST_TYPE.IMPORT_SPEC && item.local.name === localName);
    if (spec) return {source: staticStringNodeValue(stmt.source), name: spec.imported.name};
  }
  return null;
}

function isStaticMemberIdentifier(expr) {
  return expr?.type === AST_TYPE.MEMBER && !expr.computed &&
    expr.object?.type === AST_TYPE.IDENTIFIER && expr.property?.type === AST_TYPE.IDENTIFIER;
}

function parseContainedModuleAst(realDirectory, relativePath) {
  const contained = resolveContainedFile(realDirectory, relativePath);
  if (!contained.ok) return null;
  try {
    return parseJavaScript(fs.readFileSync(contained.path, UTF8), ESPREE_OPTIONS);
  } catch {
    return null;
  }
}

function resolveImportedConstProp(expr, ctx) {
  if (!isStaticMemberIdentifier(expr)) return null;
  const binding = findImportedNamedBinding(ctx.ast, expr.object.name);
  if (!binding?.source) return null;
  const target = resolveImportTarget(ctx.relativePath, binding.source, ctx.packageName);
  if (!target.ok || !target.target) return null;
  const targetAst = parseContainedModuleAst(ctx.realDirectory, target.target);
  return targetAst ? readExportedObjectProperty(targetAst, binding.name, expr.property.name) : null;
}

function findBlockConstInit(scope, varName) {
  for (const stmt of scope.body) {
    if (stmt.type !== AST_TYPE.VAR_DECL || stmt.kind !== TOKEN.CONST) continue;
    const found = arrayFind(stmt.declarations, (decl) => decl.id?.name === varName);
    if (found) return found.init;
  }
  return null;
}

function resolveFileUrlImport(sourceNode, importNode, ctx) {
  if (sourceNode?.type !== AST_TYPE.IDENTIFIER || ctx.counts.get(sourceNode.name) !== 1) {
    return null;
  }
  const scope = enclosingBlockOf(importNode, ctx.parents);
  if (!scope || !arrayIsArray(scope.body)) return null;
  const init = findBlockConstInit(scope, sourceNode.name);
  const pathArg = init ? extractFileUrlPathArg(init, ctx) : null;
  return pathArg ?
    (staticStringNodeValue(pathArg) ?? resolveImportedConstProp(pathArg, ctx)) : null;
}

function inspectImportExpression(node, ctx) {
  const literal = staticStringNodeValue(node.source) ??
    (node.source?.type === AST_TYPE.IDENTIFIER ? ctx.constStrings.get(node.source.name) ?? null :
      null);
  if (literal !== null) {
    ctx.specifiers.push(literal);
    return null;
  }
  const repoTarget = resolveFileUrlImport(node.source, node, ctx);
  if (repoTarget !== null && isSafeRelativePosix(repoTarget)) {
    ctx.repoTargets.push(repoTarget);
    return null;
  }
  return `${CLOSURE_REASON.DYNAMIC_IMPORT}: ${ctx.relativePath}`;
}

function inspectCallExpression(node, parent, ctx) {
  const loader = dynamicLoaderCalleeName(node.callee);
  if (loader === LOADER.REQUIRE) return `${CLOSURE_REASON.DYNAMIC_REQUIRE}: ${ctx.relativePath}`;
  if (loader === LOADER.CREATE_REQUIRE && !isResolveOnlyCreateRequire(node, parent, ctx)) {
    return `${CLOSURE_REASON.DYNAMIC_REQUIRE}: ${ctx.relativePath}`;
  }
  return null;
}

function inspectSpawnedRootProperty(node, ctx) {
  const propKey = ctx.spawnedRootProperty;
  if (!propKey || node.type !== AST_TYPE.PROPERTY || node.computed ||
      node.key?.type !== AST_TYPE.IDENTIFIER || node.key.name !== propKey) {
    return null;
  }
  const literal = staticStringNodeValue(node.value);
  if (literal === null || !isSafeRelativePosix(literal)) {
    return `${CLOSURE_REASON.DYNAMIC_IMPORT}: ${ctx.relativePath}`;
  }
  ctx.repoTargets.push(literal);
  ctx.spawnedCount += 1;
  return null;
}

function inspectAstNode(node, parent, ctx) {
  if (isStaticModuleDeclaration(node)) {
    if (!node.source) return null;
    const literal = staticStringNodeValue(node.source);
    if (literal === null) return `${CLOSURE_REASON.DYNAMIC_IMPORT}: ${ctx.relativePath}`;
    ctx.specifiers.push(literal);
    return null;
  }
  if (node.type === AST_TYPE.IMPORT_EXPR) return inspectImportExpression(node, ctx);
  if (node.type === AST_TYPE.CALL) return inspectCallExpression(node, parent, ctx);
  return inspectSpawnedRootProperty(node, ctx);
}

function walkAstSpecifiers(ast, relativePath, realDirectory, packageName) {
  const {parents, counts} = indexAst(ast);
  const ctx = {
    ast, relativePath, realDirectory, packageName, parents, counts,
    constStrings: collectTopLevelConstStrings(ast, counts),
    resolveHelpers: collectResolveOnlyHelpers(ast, counts),
    spawnedRootProperty: objectHasOwn(SPAWNED_ROOT_PROPERTIES, relativePath) ?
      SPAWNED_ROOT_PROPERTIES[relativePath] : null,
    specifiers: [], repoTargets: [], spawnedCount: 0,
  };
  let violation = '';
  visitAstNodes(ast, (node, parent) => {
    const detected = inspectAstNode(node, parent, ctx);
    if (detected !== null) violation = detected;
    return detected === null;
  });
  if (violation.length > 0) return closureFail(violation);
  if (ctx.spawnedRootProperty && ctx.spawnedCount === 0) {
    return closureFail(`${CLOSURE_REASON.SPAWNED_ROOT_MISSING}: ${relativePath}`);
  }
  return {ok: true, specifiers: ctx.specifiers, repoTargets: ctx.repoTargets};
}

const isJsModulePath = (relativePath) =>
  arrayFind(JS_MODULE_SUFFIXES, (suffix) => stringEndsWith(relativePath, suffix)) !== undefined;

const isSelfPackageSpecifier = (specifier, packageName) =>
  packageName !== null &&
  (specifier === packageName || stringStartsWith(specifier, `${packageName}${TOKEN.SLASH}`));

const isUnsupportedSpecifier = (specifier, packageName) =>
  specifier.length === 0 || specifier === TOKEN.DOT || specifier === TOKEN.PARENT ||
  stringStartsWith(specifier, TOKEN.SLASH) || stringStartsWith(specifier, TOKEN.SUBPATH) ||
  regExpTest(URL_SCHEME_SPECIFIER, specifier) || isSelfPackageSpecifier(specifier, packageName);

function resolveRelativeSpecifier(fromPath, specifier) {
  const target = stringIndexOf(specifier, TOKEN.BACKSLASH) < 0 &&
    stringIndexOf(specifier, NUL) < 0 ?
    path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), specifier)) : '';
  return isSafeRelativePosix(target) ? {ok: true, target} :
    closureFail(`${CLOSURE_REASON.OUTSIDE_DIRECTORY}: ${fromPath}`);
}

function resolveImportTarget(fromPath, rawSpecifier, packageName) {
  const specifier = stringReplace(rawSpecifier, SPECIFIER_QUERY_OR_HASH, '');
  if (stringStartsWith(specifier, TOKEN.REL_DOT) || stringStartsWith(specifier, TOKEN.REL_PARENT)) {
    return resolveRelativeSpecifier(fromPath, specifier);
  }
  if (stringStartsWith(specifier, TOKEN.NODE)) return {ok: true, target: null};
  return isUnsupportedSpecifier(specifier, packageName) ?
    closureFail(`${CLOSURE_REASON.UNSUPPORTED_IMPORT}: ${fromPath}`) : {ok: true, target: null};
}

function readModuleSpecifiers(realDirectory, relativePath, packageName) {
  const resolved = resolveContainedFile(realDirectory, relativePath);
  if (!resolved.ok) return resolved;
  let source;
  try {
    source = fs.readFileSync(resolved.path, UTF8);
  } catch {
    return closureFail(`${CLOSURE_REASON.UNREADABLE}: ${relativePath}`);
  }
  if (!isJsModulePath(relativePath)) return {ok: true, specifiers: [], repoTargets: []};
  try {
    return walkAstSpecifiers(
      parseJavaScript(source, ESPREE_OPTIONS), relativePath, realDirectory, packageName);
  } catch {
    return closureFail(`${CLOSURE_REASON.UNPARSEABLE}: ${relativePath}`);
  }
}

function enqueueModuleTargets(current, extracted, packageName, visited, queue) {
  for (const rawSpecifier of extracted.specifiers) {
    const resolved = resolveImportTarget(current, rawSpecifier, packageName);
    if (!resolved.ok) return resolved;
    if (resolved.target !== null && !visited.has(resolved.target)) queue.push(resolved.target);
  }
  for (const repoTarget of extracted.repoTargets) {
    if (!visited.has(repoTarget)) queue.push(repoTarget);
  }
  return {ok: true};
}

function collectExecutionClosure(directory) {
  let realDirectory;
  try {
    realDirectory = fs.realpathSync(directory);
  } catch {
    return closureFail(CLOSURE_REASON.DIRECTORY_UNREADABLE);
  }
  const manifest = readPackageName(realDirectory);
  if (!manifest.ok) return manifest;
  const visited = new Set();
  const queue = [...EXECUTION_CLOSURE_ROOTS];
  for (const optionalRoot of OPTIONAL_EXECUTION_CLOSURE_ROOTS) {
    if (fs.existsSync(path.join(realDirectory, optionalRoot))) queue.push(optionalRoot);
  }
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor];
    if (visited.has(current)) continue;
    visited.add(current);
    const extracted = readModuleSpecifiers(realDirectory, current, manifest.name);
    if (!extracted.ok) return extracted;
    const queued = enqueueModuleTargets(current, extracted, manifest.name, visited, queue);
    if (!queued.ok) return queued;
  }
  return {ok: true, files: visited};
}

function compareClosureTrees(baseTree, shaTree, closureFiles) {
  const required = new Set([...closureFiles, ...EXECUTION_CLOSURE_FIXED_PATHS]);
  for (const file of baseTree.keys()) {
    if (stringStartsWith(file, LAB_TREE_PREFIX)) required.add(file);
  }
  for (const file of arraySort([...required])) {
    const baseEntry = baseTree.get(file);
    if (!baseEntry || baseEntry !== shaTree.get(file)) {
      return {identical: false, reason: `${CLOSURE_REASON.CLOSURE_CHANGED}: ${file}`};
    }
  }
  const addedLab = arraySort(arrayFilter([...shaTree.keys()],
    (file) => stringStartsWith(file, LAB_TREE_PREFIX) && !baseTree.has(file)));
  return addedLab.length > 0 ?
    {identical: false, reason: `${CLOSURE_REASON.CLOSURE_CHANGED}: ${addedLab[0]}`} :
    {identical: true};
}

/**
 * Whether every file in the predecessor's execution, placement, reporting,
 * checkout-preparation and dataset-provisioning closure - derived strictly
 * from the extracted predecessor `directory`, plus `scripts/lab/`,
 * `package.json`, `package-lock.json`, `.taprc`,
 * `dependency-cruiser.config.cjs` and `dependency-policy.json` - has the exact
 * same `mode:type:oid` in `base` and `sha` (with no files added under
 * `scripts/lab/` in `sha`).
 * Fails closed on any unreadable tree, missing file, escape or dynamic loader.
 * @param {{directory: string, root: string, base: string, sha: string,
 *   git?: Function}} input
 * @return {{identical: true}|{identical: false, reason: string}}
 */
export function predecessorExecutionClosureIdentical({
  directory, root, base, sha, git: gitFn = spawnGit,
}) {
  let result;
  if (!isNonEmptyString(directory)) {
    result = {identical: false, reason: CLOSURE_REASON.DIRECTORY_UNREADABLE};
  } else {
    const baseTree = readGitTreeEntries(root, base, gitFn);
    const shaTree = readGitTreeEntries(root, sha, gitFn);
    if (!baseTree || !shaTree) {
      result = {identical: false, reason: CLOSURE_REASON.TREE_UNREADABLE};
    } else {
      const collected = collectExecutionClosure(directory);
      result = collected.ok ? compareClosureTrees(baseTree, shaTree, collected.files) :
        {identical: false, reason: collected.reason};
    }
  }
  return result;
}
