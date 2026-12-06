// What a test needs of the machine that runs it, beyond its resource class,
// and whether a machine's probe answer provides it.
//
// The need is derived from source, at run time, for exactly the files a stage
// selected: a spawn of a program of the one table (REQUIREMENT_PROGRAMS), a
// command run by an executed repository shell script or inline `sh -c`/`bash -c`
// (directly or through a local wrapper function), or a read of a path built
// from a dataset's mark, that the test REACHES. Unreadable files, unresolvable
// relative imports and lexically unparseable source fail closed with typed
// requirements, never `{}`.

import fs from 'node:fs';
import path from 'node:path';

import {
  REQUIRED_DATASETS,
  REQUIREMENT_DEFAULT_EXPORT,
  REQUIREMENT_MEMBER_EXEC,
  REQUIREMENT_OBSERVER_MODULES,
  REQUIREMENT_PROGRAMS,
  REQUIREMENT_READ_CALL_PATTERN,
  REQUIREMENT_SHELL_PROGRAMS,
  REQUIREMENT_SHELL_SCRIPT_SUFFIX,
  REQUIREMENT_SHELL_SPAWNS,
  REQUIREMENT_SOURCE_ROOTS,
  REQUIREMENT_SOURCE_SUFFIXES,
  REQUIREMENT_SPAWN_CALL_PATTERN,
  REQUIRES_DOCKER,
  REQUIRES_EXEC_PREFIX,
  REQUIRES_USERNS,
  RESOURCE_REQUIREMENT_SEPARATOR,
  UNPARSEABLE_REQUIREMENT_PREFIX,
  UNREADABLE_REQUIREMENT_PREFIX,
  UNRESOLVABLE_REQUIREMENT_PREFIX,
} from './test-resource-classification-constants.js';
import {
  addWrapperSites, isShellProgram, shellProgramNeeds, shellScriptSites,
  shellScriptsInText, shellTextFromExpression, shellTextRequirements,
  unquotedLiteral,
} from './test-resource-classification-shell.js';
import {
  bracketedAt, declaredNames, destructuredNames, expressionAt, lineAt,
  scanSource, topLevelStatements,
} from './test-resource-classification-source.js';

// Captured at module load so a poisoned prototype cannot reroute the census.
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringSplit = Function.call.bind(String.prototype.split);
const stringTrim = Function.call.bind(String.prototype.trim);
const stringMatchAll = Function.call.bind(String.prototype.matchAll);
const stringMatch = Function.call.bind(String.prototype.match);
const stringReplace = Function.call.bind(String.prototype.replace);
const stringLastIndexOf = Function.call.bind(String.prototype.lastIndexOf);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arraySome = Function.call.bind(Array.prototype.some);
const arrayEvery = Function.call.bind(Array.prototype.every);
const arrayPush = Function.call.bind(Array.prototype.push);
const arraySort = Function.call.bind(Array.prototype.sort);
const arrayPop = Function.call.bind(Array.prototype.pop);
const arraySlice = Function.call.bind(Array.prototype.slice);
const regExpExec = Function.call.bind(RegExp.prototype.exec);
const objectHasOwn = Object.hasOwn;

const UTF8 = 'utf8';
const NEWLINE = '\n';
const EMPTY = '';
const LIST_SEPARATOR = ' ';
const SITE_SEPARATOR = ':';
const KEY_SEPARATOR = '\u0000';
const COMMA = ',';
const RELATIVE_PREFIX = '.';
const PARENT_DIRECTORY = '..';
const PARENT_PREFIX = '../';
const BINDING_ROUNDS = 6;
const MODULE_BINDING_ROUNDS = 8;
const TEST_ROOT = 'test/';
const FIRST_LINE = 1;
const ALTERNATION = '|';
const UNICODE_FLAG = 'u';

const LOADED = '!';
const ENTRY = '>';
const EVERY_EXPORT = '*';

const IDENTIFIER = /[A-Za-z_$][\w$]*/gu;
const REFERENCE = /(?<![\w$])(?<!(?:^|[^.])\.)[A-Za-z_$][\w$]*/gu;
const IMPORT_STATEMENT =
  /(?<!\.)\bimport\s*(?:(?<fallback>[A-Za-z_$][\w$]*)\s*,?\s*)?(?:\{(?<names>[^}]*)\}|\*\s*as\s+(?<namespace>[A-Za-z_$][\w$]*))?\s*(?:from\s*)?(?<spec>(?<quote>['"])[^'"]*\k<quote>)/gu;
const DYNAMIC_IMPORT =
  /(?<!\.)\bimport\s*\(\s*(?<spec>(?<quote>['"])[^'"]*\k<quote>)\s*\)/gu;
const EXPORT_FROM =
  /(?<!\.)\bexport\s*(?:\{(?<names>[^}]*)\}|\*(?:\s*as\s+(?<alias>[A-Za-z_$][\w$]*))?)\s*from\s*(?<spec>(?<quote>['"])[^'"]*\k<quote>)/gu;
const EXPORT_LIST = /^export\s*\{([^}]*)\}\s*;?$/u;
const AS_SEPARATOR = /\s+as\s+/u;
const IMPORT_OR_EXPORT_FROM = /^(?:import\b|export\s*(?:\{[^}]*\}|\*)\s*from\b)/u;
const VARIABLE_BINDING = /(?<![.\w$])([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/gu;
const PROPERTY_BINDING = /(?<![.\w$?])([A-Za-z_$][\w$]*)\s*:\s*(?=['"`])/gu;
const DESTRUCTURING_BINDING = /\{([^{}]*)\}\s*=(?![=>])\s*/gu;
const NAME_CHAIN = /^([A-Za-z_$][\w$]*)((?:\??\.[A-Za-z_$][\w$]*|\[[^\]]*\])*)\s*$/u;
const LAST_MEMBER = /\.([A-Za-z_$][\w$]*)$/u;
const PATH_BUILDER = /^(?:path\.(?:posix\.)?)?(?:resolve|join)\s*\(|^new\s+URL\s*\(/u;
const OBJECT_EXPRESSION = /^(?:Object\.freeze\s*\(\s*)?\{/u;
const IF_STATEMENT = /^if\s*\(/u;
const ENTRY_QUESTION = /process\.argv|import\.meta\.url/u;
const NODE_PROGRAM = /^(?:process\.execPath|(['"])node\1)$/u;
const EXECUTED_MODULE = /(['"`])((?:test|scripts|examples|src)\/[\w./-]+\.[mc]?js)\1/gu;
const STRICT_VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/u;
const SPECIFIER_QUERY_OR_HASH = /[?#].*$/u;
const NODE_WORD = 'node';

const DATASET_ENTRIES = Object.entries(REQUIRED_DATASETS);
const PROGRAM_OR_SHELL_WORD = new RegExp(
  `\\b(?:${arrayJoin([...Object.keys(REQUIREMENT_PROGRAMS), ...REQUIREMENT_SHELL_PROGRAMS,
    NODE_WORD], ALTERNATION)})\\b`, UNICODE_FLAG);
const PROGRAM_REQUIREMENTS = Object.freeze(Object.fromEntries(
  arrayMap(Object.values(REQUIREMENT_PROGRAMS), (requirement) => [requirement, true])));

const sourceRootOf = (modulePath) =>
  arraySome(REQUIREMENT_SOURCE_ROOTS, (prefix) => stringStartsWith(modulePath, prefix));
const hasJsSuffix = (modulePath) =>
  arraySome(REQUIREMENT_SOURCE_SUFFIXES, (suffix) => stringEndsWith(modulePath, suffix));
const namesSomething = (record) => regExpExec(PROGRAM_OR_SHELL_WORD, record.source) !== null ||
  stringIncludes(record.source, REQUIREMENT_SHELL_SCRIPT_SUFFIX) ||
  arraySome(DATASET_ENTRIES, ([, dataset]) => stringIncludes(record.source, dataset.mark));

function specifierFromMatch(code, match) {
  const {spec, quote} = match.groups;
  const specEnd = match.index + stringLastIndexOf(match[0], quote);
  const specStart = specEnd - spec.length + 1;
  return stringSlice(code, specStart + 1, specEnd);
}

function literalRequirements(body, denoted) {
  const requirement = REQUIREMENT_PROGRAMS[path.posix.basename(body)];
  if (requirement !== undefined) denoted.add(requirement);
  for (const [name, dataset] of DATASET_ENTRIES) {
    if (stringIncludes(body, dataset.mark)) denoted.add(name);
  }
}

function namesDataset(text, variables, requirement, dataset) {
  return stringIncludes(text, dataset.mark) ||
    arraySome(stringMatch(text, IDENTIFIER) ?? [],
      (identifier) => variables.get(identifier)?.has(requirement) === true);
}

function denotesChain(chain, variables, properties, denoted) {
  for (const requirement of variables.get(chain[1]) ?? []) denoted.add(requirement);
  const member = regExpExec(LAST_MEMBER, chain[2]);
  if (member === null) return;
  for (const requirement of properties.get(member[1]) ?? []) denoted.add(requirement);
}

function denotesDatasetContainer(trimmed, variables, denoted) {
  if (regExpExec(PATH_BUILDER, trimmed) === null &&
      regExpExec(OBJECT_EXPRESSION, trimmed) === null) {
    return;
  }
  for (const [name, dataset] of DATASET_ENTRIES) {
    if (namesDataset(trimmed, variables, name, dataset)) denoted.add(name);
  }
}

function denotesRequirements(text, variables, properties) {
  const denoted = new Set();
  const trimmed = stringTrim(text);
  const literal = unquotedLiteral(trimmed);
  if (literal !== null) {
    literalRequirements(literal, denoted);
    return denoted;
  }
  const chain = regExpExec(NAME_CHAIN, trimmed);
  if (chain !== null) denotesChain(chain, variables, properties, denoted);
  else denotesDatasetContainer(trimmed, variables, denoted);
  return denoted;
}

function literalValues({code, shape}, modulePath) {
  const values = new Map();
  const shellScripts = new Map();
  for (const match of stringMatchAll(shape, VARIABLE_BINDING)) {
    const value = stringTrim(expressionAt(code, match.index + match[0].length));
    if (!values.has(match[1]) &&
        (unquotedLiteral(value) !== null || regExpExec(NODE_PROGRAM, value) !== null)) {
      values.set(match[1], value);
    }
    if (!shellScripts.has(match[1])) {
      const scripts = shellScriptsInText(value, modulePath);
      if (scripts.length > 0) shellScripts.set(match[1], scripts[0]);
    }
  }
  return {values, shellScripts};
}

function bindInto(map, name, requirements) {
  if (!map.has(name)) map.set(name, new Set());
  const held = map.get(name);
  const before = held.size;
  for (const requirement of requirements) held.add(requirement);
  return held.size !== before;
}

function bindRound({code, shape}, bound) {
  const denotes = (match) => denotesRequirements(
    expressionAt(code, match.index + match[0].length), bound.variables, bound.properties);
  let changed = false;
  for (const match of stringMatchAll(shape, VARIABLE_BINDING)) {
    changed = bindInto(bound.variables, match[1], denotes(match)) || changed;
  }
  for (const match of stringMatchAll(shape, PROPERTY_BINDING)) {
    changed = bindInto(bound.properties, match[1], denotes(match)) || changed;
  }
  for (const match of stringMatchAll(shape, DESTRUCTURING_BINDING)) {
    const value = denotes(match);
    for (const name of value.size === 0 ? [] : destructuredNames(match[1])) {
      changed = bindInto(bound.variables, name, value) || changed;
    }
  }
  return changed;
}

function bindings(scanned, imported, importedScripts, modulePath) {
  const {values, shellScripts} = literalValues(scanned, modulePath);
  for (const [name, script] of importedScripts) {
    if (!shellScripts.has(name)) shellScripts.set(name, script);
  }
  const bound = {variables: new Map(imported), properties: new Map(), values, shellScripts};
  let round = 0;
  while (round < BINDING_ROUNDS && bindRound(scanned, bound)) round += 1;
  return bound;
}

function executedModules(call, bound, executable) {
  const named = [...arrayMap([...stringMatchAll(call, EXECUTED_MODULE)], (entry) => entry[2]),
    ...arrayMap(stringMatch(call, IDENTIFIER) ?? [], (name) =>
      unquotedLiteral(bound.values.get(name) ?? EMPTY))];
  return arrayFilter(named, (entry) => entry !== null && executable.has(entry));
}

function directProgramNeeds(first, bound) {
  const literal = unquotedLiteral(first);
  if (literal !== null) {
    const requirement = REQUIREMENT_PROGRAMS[path.posix.basename(literal)];
    return requirement === undefined ? [] : [requirement];
  }
  return arrayFilter([...denotesRequirements(first, bound.variables, bound.properties)],
    (requirement) => objectHasOwn(PROGRAM_REQUIREMENTS, requirement));
}

function spawnNeeds(match, code, bound, executable, modulePath) {
  const start = match.index + match[0].length;
  const first = stringTrim(expressionAt(code, start));
  const resolved = bound.values.get(first) ?? first;
  if (regExpExec(NODE_PROGRAM, resolved) !== null) {
    const executes = executedModules(bracketedAt(code, start), bound, executable);
    return {requirements: [], executes};
  }
  if (isShellProgram(resolved)) {
    return shellProgramNeeds(bracketedAt(code, start), bound, executable, modulePath);
  }
  if (arrayIncludes(REQUIREMENT_SHELL_SPAWNS, match[2])) {
    const text = shellTextFromExpression(first, bound);
    if (text !== null) return {executes: [], requirements: shellTextRequirements(text)};
  }
  return {executes: [], requirements: directProgramNeeds(first, bound)};
}

function sites(modulePath, {code, shape}, bound, executable) {
  const found = [];
  const executes = [];
  if (arrayIncludes(REQUIREMENT_OBSERVER_MODULES, modulePath)) return {found, executes};
  const add = (requirement, offset) => arrayPush(found,
    {requirement, offset, site: `${modulePath}${SITE_SEPARATOR}${lineAt(code, offset)}`});
  let sawSpawn = false;
  for (const match of stringMatchAll(shape, REQUIREMENT_SPAWN_CALL_PATTERN)) {
    if (match[1] === RELATIVE_PREFIX && match[2] === REQUIREMENT_MEMBER_EXEC) continue;
    sawSpawn = true;
    const needs = spawnNeeds(match, code, bound, executable, modulePath);
    for (const requirement of needs.requirements) add(requirement, match.index);
    for (const target of needs.executes) arrayPush(executes, {target, offset: match.index});
  }
  if (sawSpawn) addWrapperSites({code, shape}, bound, add);
  for (const match of stringMatchAll(shape, REQUIREMENT_READ_CALL_PATTERN)) {
    const argument = expressionAt(code, match.index + match[0].length);
    for (const [requirement, dataset] of DATASET_ENTRIES) {
      if (namesDataset(argument, bound.variables, requirement, dataset)) {
        add(requirement, match.index);
      }
    }
  }
  return {found, executes};
}

function entryGuard(statements) {
  const entryNames = new Set();
  for (const statement of statements) {
    if (regExpExec(ENTRY_QUESTION, statement.text) === null) continue;
    for (const name of declaredNames(statement.text).names) entryNames.add(name);
  }
  return (text) => {
    const head = regExpExec(IF_STATEMENT, text);
    if (head === null) return false;
    const condition = bracketedAt(text, head[0].length);
    return regExpExec(ENTRY_QUESTION, condition) !== null ||
      arraySome(stringMatch(condition, REFERENCE) ?? [], (name) => entryNames.has(name));
  };
}

function exportList(record, list) {
  for (const part of stringSplit(list, COMMA)) {
    const [name, exported = name] =
      arrayMap(stringSplit(stringTrim(part), AS_SEPARATOR), stringTrim);
    if (name) record.exports.set(exported, {local: name});
  }
}

function unitOf(record, shape, statement) {
  const within = (entry) => entry.offset >= statement.start && entry.offset < statement.end;
  return {
    needs: arrayFilter(record.found, within),
    references: new Set(stringMatch(stringSlice(shape, statement.start, statement.end),
      REFERENCE) ?? []),
    loads: arrayMap(arrayFilter(record.dynamic, within), (entry) => entry.target),
    executes: arrayMap(arrayFilter(record.executes, within), (entry) => entry.target),
  };
}

function mergedUnit(existing, unit) {
  if (existing === undefined) return unit;
  return {
    needs: [...existing.needs, ...unit.needs],
    references: new Set([...existing.references, ...unit.references]),
    loads: [...existing.loads, ...unit.loads],
    executes: [...existing.executes, ...unit.executes],
  };
}

function addUnit(record, statement, unit, isEntryGuard) {
  const declared = declaredNames(statement.text);
  const anonymous = isEntryGuard(statement.text) ? ENTRY : LOADED;
  for (const name of declared.names.length === 0 ? [anonymous] : declared.names) {
    record.units.set(name, mergedUnit(record.units.get(name), unit));
    if (declared.exported) {
      record.exports.set(declared.isDefault ? REQUIREMENT_DEFAULT_EXPORT : name, {local: name});
    }
  }
}

function attachLoadedNeeds(record, needs) {
  if (needs.length === 0) return;
  record.units.set(LOADED, mergedUnit(record.units.get(LOADED),
    {needs, references: new Set(), loads: [], executes: []}));
}

function buildUnits(record) {
  if (record.isShell) {
    attachLoadedNeeds(record, [...record.fileProblems, ...record.found]);
    return;
  }
  attachLoadedNeeds(record, record.fileProblems);
  if (record.scanned === null) return;
  const {shape} = record.scanned;
  const statements = topLevelStatements(shape);
  const isEntryGuard = entryGuard(statements);
  for (const statement of statements) {
    if (regExpExec(IMPORT_OR_EXPORT_FROM, statement.text) !== null) continue;
    const list = regExpExec(EXPORT_LIST, statement.text);
    if (list === null) addUnit(record, statement, unitOf(record, shape, statement), isEntryGuard);
    else exportList(record, list[1]);
  }
}

const namedPairs = (pairs) => arrayFilter(arrayMap(stringSplit(pairs, COMMA),
  (part) => arrayMap(stringSplit(stringTrim(part), AS_SEPARATOR), stringTrim)),
(pair) => pair[0].length > 0);

function pushFileProblem(record, code, requirement, offset) {
  arrayPush(record.fileProblems,
    {requirement, offset, site: `${record.path}${SITE_SEPARATOR}${lineAt(code, offset)}`});
}

function readImports(record, {code, shape}, resolve) {
  for (const match of stringMatchAll(shape, IMPORT_STATEMENT)) {
    const {target, problem} = resolve(specifierFromMatch(code, match));
    if (problem !== null) pushFileProblem(record, code, problem, match.index);
    if (target === null) continue;
    const {fallback, namespace, names = EMPTY} = match.groups;
    arrayPush(record.loads, target);
    if (fallback) {
      arrayPush(record.imports, {local: fallback, target, name: REQUIREMENT_DEFAULT_EXPORT});
    }
    if (namespace) arrayPush(record.imports, {local: namespace, target, name: EVERY_EXPORT});
    for (const [name, local = name] of namedPairs(names)) {
      arrayPush(record.imports, {local, target, name});
    }
  }
}

function readExportsFrom(record, {code, shape}, resolve) {
  for (const match of stringMatchAll(shape, EXPORT_FROM)) {
    const {target, problem} = resolve(specifierFromMatch(code, match));
    if (problem !== null) pushFileProblem(record, code, problem, match.index);
    if (target === null) continue;
    const {names, alias} = match.groups;
    arrayPush(record.loads, target);
    if (names !== undefined) {
      for (const [name, exported = name] of namedPairs(names)) {
        record.exports.set(exported, {target, name});
      }
    } else if (alias) {
      record.exports.set(alias, {target, name: EVERY_EXPORT});
    } else {
      arrayPush(record.stars, target);
    }
  }
}

function readDynamicImports(record, {code, shape}, resolve) {
  for (const match of stringMatchAll(shape, DYNAMIC_IMPORT)) {
    const {target, problem} = resolve(specifierFromMatch(code, match));
    if (problem !== null) {
      arrayPush(record.dynamicProblems,
        {requirement: problem, offset: match.index,
          site: `${record.path}${SITE_SEPARATOR}${lineAt(code, match.index)}`});
    }
    if (target !== null) arrayPush(record.dynamic, {target, offset: match.index});
  }
}

function readMentions(record, {code}, repositoryModule, repositoryShellScript) {
  if (!stringStartsWith(record.path, TEST_ROOT)) return;
  for (const match of stringMatchAll(code, EXECUTED_MODULE)) {
    if (match[2] !== record.path && repositoryModule(match[2])) {
      arrayPush(record.mentions, match[2]);
    }
  }
  for (const script of shellScriptsInText(code, record.path)) {
    if (repositoryShellScript(script)) arrayPush(record.mentions, script);
  }
}

function emptyRecord(modulePath) {
  return {path: modulePath, source: EMPTY, isShell: false, imports: [], loads: [],
    exports: new Map(), stars: [], dynamic: [], dynamicProblems: [], mentions: [],
    fileProblems: [], scanned: null, variables: new Map(), properties: new Map(),
    values: new Map(), shellScripts: new Map(), found: [], executes: [], units: new Map(),
    needing: false};
}

const bindingSize = (map) => {
  let size = 0;
  for (const value of map.values()) size += value.size;
  return size;
};

function statFile(root, relative) {
  try {
    return {
      stat: fs.statSync(path.join(root, relative), {throwIfNoEntry: false}),
      unreadable: false,
    };
  } catch (error) {
    return {stat: undefined, unreadable: error !== undefined};
  }
}

function createResolver(root, from) {
  return (specifier) => {
    if (!stringStartsWith(specifier, RELATIVE_PREFIX)) return {target: null, problem: null};
    const pathname = stringReplace(specifier, SPECIFIER_QUERY_OR_HASH, EMPTY);
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(from), pathname));
    if (resolved === PARENT_DIRECTORY || stringStartsWith(resolved, PARENT_PREFIX)) {
      return {target: null, problem: `${UNRESOLVABLE_REQUIREMENT_PREFIX}${specifier}`};
    }
    const {stat, unreadable} = statFile(root, resolved);
    if (unreadable) return {target: null, problem: `${UNREADABLE_REQUIREMENT_PREFIX}${resolved}`};
    if (stat === undefined || !stat.isFile()) {
      return {target: null, problem: `${UNRESOLVABLE_REQUIREMENT_PREFIX}${specifier}`};
    }
    return sourceRootOf(resolved) && hasJsSuffix(resolved) ?
      {target: resolved, problem: null} : {target: null, problem: null};
  };
}

function createDerivation(root) {
  const modules = new Map();
  const existingFile = (relative) => {
    const {stat} = statFile(root, relative);
    return stat !== undefined && stat.isFile();
  };
  const repositoryModule = (relative) =>
    sourceRootOf(relative) && hasJsSuffix(relative) && existingFile(relative);
  const repositoryShellScript = (relative) =>
    sourceRootOf(relative) && stringEndsWith(relative, REQUIREMENT_SHELL_SCRIPT_SUFFIX) &&
    existingFile(relative);

  function read(modulePath) {
    const record = emptyRecord(modulePath);
    record.isShell = stringEndsWith(modulePath, REQUIREMENT_SHELL_SCRIPT_SUFFIX);
    try {
      record.source = fs.readFileSync(path.join(root, modulePath), UTF8);
    } catch (error) {
      arrayPush(record.fileProblems, {requirement: `${UNREADABLE_REQUIREMENT_PREFIX}${modulePath}`,
        offset: 0, site: `${modulePath}${SITE_SEPARATOR}${FIRST_LINE}`, detail: error.code});
      return record;
    }
    if (record.isShell) return record;
    const scanned = scanSource(record.source);
    record.scanned = scanned;
    if (scanned.unparseable) {
      pushFileProblem(record, record.source,
        `${UNPARSEABLE_REQUIREMENT_PREFIX}${modulePath}`, scanned.errorOffset);
    }
    const resolve = createResolver(root, modulePath);
    readImports(record, scanned, resolve);
    readExportsFrom(record, scanned, resolve);
    readDynamicImports(record, scanned, resolve);
    readMentions(record, scanned, repositoryModule, repositoryShellScript);
    return record;
  }

  function collect(files) {
    const queue = [...files];
    while (queue.length > 0) {
      const modulePath = arrayPop(queue);
      if (modules.has(modulePath)) continue;
      const record = read(modulePath);
      modules.set(modulePath, record);
      arrayPush(queue, ...record.loads, ...arrayMap(record.dynamic, (entry) => entry.target),
        ...record.mentions);
    }
  }

  function importedFrom(record) {
    const imported = new Map();
    const scripts = new Map();
    for (const entry of record.imports) {
      const target = modules.get(entry.target);
      const bound = target?.variables.get(entry.name);
      if (bound !== undefined && bound.size > 0) imported.set(entry.local, new Set(bound));
      const script = target?.shellScripts.get(entry.name);
      if (script !== undefined) scripts.set(entry.local, script);
    }
    return {imported, scripts};
  }

  function rebind(record) {
    if (record.isShell || record.scanned === null) return false;
    const {imported, scripts} = importedFrom(record);
    if (!namesSomething(record) && imported.size === 0 && scripts.size === 0 &&
        record.mentions.length === 0) {
      return false;
    }
    const before = bindingSize(record.variables) + record.shellScripts.size;
    Object.assign(record, bindings(record.scanned, imported, scripts, record.path));
    return bindingSize(record.variables) + record.shellScripts.size !== before;
  }

  function bindAll() {
    for (let round = 0; round < MODULE_BINDING_ROUNDS; round += 1) {
      let changed = false;
      for (const record of modules.values()) changed = rebind(record) || changed;
      if (!changed) return;
    }
  }

  function mayHaveSites(record) {
    return namesSomething(record) || record.variables.size > 0 || record.properties.size > 0 ||
      record.shellScripts.size > 0 || record.mentions.length > 0;
  }

  function findAll() {
    for (const record of modules.values()) {
      if (record.isShell) {
        record.found = shellScriptSites(record.path, record.source);
      } else if (record.scanned !== null) {
        const discovered = mayHaveSites(record) ?
          sites(record.path, record.scanned, record, new Set(record.mentions)) :
          {found: [], executes: []};
        record.found = [...discovered.found, ...record.dynamicProblems];
        record.executes = discovered.executes;
      }
    }
  }

  function markNeeding() {
    const importers = new Map();
    const edge = (from, to) => {
      if (!importers.has(to)) importers.set(to, []);
      arrayPush(importers.get(to), from);
    };
    const frontier = [];
    for (const record of modules.values()) {
      for (const target of record.loads) edge(record.path, target);
      for (const entry of record.dynamic) edge(record.path, entry.target);
      for (const entry of record.executes) edge(record.path, entry.target);
      if (record.found.length > 0 || record.fileProblems.length > 0) {
        arrayPush(frontier, record.path);
      }
    }
    while (frontier.length > 0) {
      const record = modules.get(arrayPop(frontier));
      if (record.needing) continue;
      record.needing = true;
      arrayPush(frontier, ...(importers.get(record.path) ?? []));
    }
  }

  function unitsAll() {
    for (const record of modules.values()) {
      if (record.needing) buildUnits(record);
    }
  }

  function allExportNodes(record, target, into, seen) {
    for (const exported of record.exports.keys()) exportNodes(target, exported, into, seen);
    for (const star of record.stars) exportNodes(star, EVERY_EXPORT, into, seen);
  }

  function exportNodes(target, name, into, seen = new Set()) {
    const record = modules.get(target);
    const key = `${target}${KEY_SEPARATOR}${name}`;
    if (record === undefined || !record.needing || seen.has(key)) return;
    seen.add(key);
    if (name === EVERY_EXPORT) {
      allExportNodes(record, target, into, seen);
      return;
    }
    const entry = record.exports.get(name);
    if (entry?.local !== undefined) arrayPush(into, [target, entry.local]);
    else if (entry?.target !== undefined) exportNodes(entry.target, entry.name, into, seen);
    else for (const star of record.stars) exportNodes(star, name, into, seen);
  }

  function followUnit(walk, record, unitName, unit) {
    for (const site of unit.needs) {
      if (!objectHasOwn(walk.needs, site.requirement)) walk.needs[site.requirement] = site.site;
    }
    for (const target of unit.loads) {
      arrayPush(walk.frontier, [target, LOADED]);
      exportNodes(target, EVERY_EXPORT, walk.frontier);
    }
    for (const target of unit.executes) {
      arrayPush(walk.frontier, [target, LOADED], [target, ENTRY]);
    }
    for (const name of unit.references) {
      if (name !== unitName && record.units.has(name)) {
        arrayPush(walk.frontier, [record.path, name]);
      }
    }
    for (const entry of record.imports) {
      if (unit.references.has(entry.local)) exportNodes(entry.target, entry.name, walk.frontier);
    }
  }

  function visit(walk, modulePath, unitName) {
    const key = `${modulePath}${KEY_SEPARATOR}${unitName}`;
    if (walk.visited.has(key)) return;
    walk.visited.add(key);
    const record = modules.get(modulePath);
    if (record === undefined || !record.needing) return;
    if (unitName === LOADED) {
      for (const target of record.loads) arrayPush(walk.frontier, [target, LOADED]);
    }
    const unit = record.units.get(unitName);
    if (unit !== undefined) followUnit(walk, record, unitName, unit);
  }

  function needsOf(start) {
    const walk = {needs: {}, visited: new Set(), frontier: [[start, LOADED], [start, ENTRY]]};
    while (walk.frontier.length > 0) visit(walk, ...arrayPop(walk.frontier));
    return walk.needs;
  }

  return {
    derive(files) {
      collect(files);
      bindAll();
      findAll();
      markNeeding();
      unitsAll();
      return needsOf;
    },
  };
}

/**
 * What each selected file needs of its machine, derived from its source now:
 * file -> {requirement: the first place (module:line) that needs it}. A file
 * that needs nothing is absent. Unreadable files, unresolvable relative imports
 * and lexically broken files emit typed failure requirements.
 * @param {string} root
 * @param {string[]} files
 * @return {Object<string, Object<string, string>>}
 */
export function deriveTestRequirements(root, files) {
  const needsOf = createDerivation(root).derive(files);
  const derived = {};
  for (const file of arraySort([...files])) {
    const needs = needsOf(file);
    const names = arraySort(Object.keys(needs));
    if (names.length > 0) {
      derived[file] = Object.fromEntries(arrayMap(names, (name) => [name, needs[name]]));
    }
  }
  return derived;
}

/**
 * A node version as numbers, or null when it is not a strict version.
 * @param {*} text
 * @return {number[]|null}
 */
export function parseVersion(text) {
  const match = regExpExec(STRICT_VERSION, stringTrim(String(text || EMPTY)));
  return match ? arrayMap(arraySlice(match, 1), Number) : null;
}

/**
 * Whether a node version meets a minimum; an unreadable one never does.
 * @param {*} version
 * @param {*} minimum
 * @return {boolean}
 */
export function nodeAtLeast(version, minimum) {
  const have = parseVersion(version);
  const need = parseVersion(minimum);
  if (!have || !need) return false;
  for (let index = 0; index < need.length; index += 1) {
    const a = have[index] ?? 0;
    const b = need[index] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

function requirementMet(capability, requirement) {
  if (requirement === REQUIRES_USERNS) return capability?.usernsAvailable === true;
  if (requirement === REQUIRES_DOCKER) return capability?.dockerReachable === true;
  if (objectHasOwn(REQUIRED_DATASETS, requirement)) {
    const dataset = REQUIRED_DATASETS[requirement];
    return capability?.[dataset.probeKey] === dataset.sha256;
  }
  if (stringStartsWith(requirement, REQUIRES_EXEC_PREFIX)) {
    return capability?.tools?.[stringSlice(requirement, REQUIRES_EXEC_PREFIX.length)] === true;
  }
  return false;
}

/**
 * The requirements a probe answer does not satisfy, in the order given.
 * @param {Object|null} capability
 * @param {string[]} requires
 * @return {string[]}
 */
export function unmetRequirements(capability, requires) {
  return arrayFilter(requires, (requirement) => !requirementMet(capability, requirement));
}

export class PlacementRefusal extends Error {
  constructor(refusals) {
    super(arrayJoin(arrayMap(refusals,
      (refusal) => `${refusal.capability}: ${arrayJoin(refusal.files, LIST_SEPARATOR)}`),
    NEWLINE));
    this.refusals = refusals;
  }
}

function providesAll(machine, requires) {
  return unmetRequirements(machine.capability, requires).length === 0;
}

export function unplaceableRefusals(machines, costs) {
  const byCapability = new Map();
  for (const cost of costs) {
    const requires = cost.requires ?? [];
    const nowhere = arrayFilter(requires, (requirement) =>
      !arraySome(machines, (machine) => providesAll(machine, [requirement])));
    const capability = arrayJoin(nowhere.length > 0 ? nowhere : requires,
      RESOURCE_REQUIREMENT_SEPARATOR);
    if (!byCapability.has(capability)) byCapability.set(capability, []);
    arrayPush(byCapability.get(capability), cost.file);
  }
  return arrayMap(arraySort([...byCapability.keys()]),
    (capability) => ({capability, files: arraySort(byCapability.get(capability))}));
}

export function shardDroppable(shard, candidates, costs) {
  return arrayEvery(costs, (cost) => !arrayIncludes(shard.files, cost.file) ||
    arraySome(candidates, (machine) => machine !== shard.machine &&
      providesAll(machine, cost.requires ?? [])));
}
